//! Frontend IPC boundary for transport-sensitive commands.
//!
//! Confirmed transport I/O may wait for the transport actor/physical driver. Tauri synchronous
//! commands execute on the application main thread, so WebView-facing write/resize paths live here
//! as async commands. SessionStore locks are released before awaiting transport acknowledgements.

use crate::app_error::AppError;
use crate::kernel::log_engine::{
    session_log_is_active, try_send_session_log, DataDirection, DataLogEntry,
};
use crate::session::{DisconnectInfo, RuntimeId, RuntimeIdentity, SessionIoError};
use crate::AppState;
use base64::Engine as _;
use chrono::Local;
use tauri::{AppHandle, Emitter, State};

fn send_error(error: SessionIoError) -> AppError {
    match error {
        SessionIoError::NoPrimaryDataPlane => {
            AppError::new("session_io_unavailable", error.to_string())
        }
        other => AppError::new("session_write_failed", other.to_string()),
    }
}

fn resize_error(error: SessionIoError) -> AppError {
    match error {
        SessionIoError::NoPrimaryDataPlane => {
            AppError::new("session_io_unavailable", error.to_string())
        }
        other => AppError::new("session_resize_failed", other.to_string()),
    }
}

fn session_not_connected() -> AppError {
    AppError::new(
        "session_not_connected",
        "session runtime has changed or disconnected",
    )
}

/// Resolve the current I/O capability of a connected runtime, distinguishing a stale session from
/// a connected session that simply has no data plane.
fn current_io(
    store: &crate::kernel::session_store::SessionStore,
    identity: &RuntimeIdentity,
) -> Result<std::sync::Arc<crate::session::SessionIo>, AppError> {
    if !store.runtime_is_connected(identity) {
        return Err(session_not_connected());
    }
    store
        .io_for_runtime(identity)
        .map_err(|error| AppError::new("session_io_unavailable", error))
}

/// Write bytes to a session and resolve only after the transport actor confirms the physical write.
///
/// Text payloads are encoded by SessionIo before dispatch. The exact wire bytes are returned so TX
/// rendering and logging remain truthful while the ACK wait stays off the Tauri main thread.
///
/// Both directions use base64 rather than a JSON number array: a number array is ~5 bytes of JSON
/// per payload byte and blocked the WebView main thread for seconds on multi-megabyte pastes.
#[tauri::command]
pub async fn write_data(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    data: String,
    transcode: bool,
) -> Result<String, AppError> {
    let data = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|error| {
            AppError::new(
                "ipc_invalid_base64",
                format!("invalid base64 payload: {error}"),
            )
        })?;
    let identity = RuntimeIdentity {
        session_id: session_id.clone(),
        runtime_id,
    };
    let (encoding, data_mode, io) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let io = current_io(&store, &identity)?;
        let resolved_id = store
            .resolve_parent_id(&session_id)
            .unwrap_or_else(|| session_id.clone());
        let handle = store.get_session(&resolved_id);
        let encoding = handle
            .and_then(|h| h.params.get("encoding"))
            .and_then(|v| v.as_str())
            .unwrap_or("utf-8")
            .to_string();
        let data_mode = handle
            .and_then(|h| h.params.get("data_mode"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| "text".to_string());
        (encoding, data_mode, io)
    };

    let data_out = if transcode {
        io.send_text_async(&data).await.map_err(send_error)?
    } else {
        io.send_async(data.clone()).await.map_err(send_error)?;
        data
    };

    // Metadata may come from a parent Session, but log ownership remains the concrete Session/channel
    // id. StartSession and RX logging use the same identity, so TX must not silently switch owners.
    // Skip the payload copy entirely unless this exact Session is actively being recorded.
    let current = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?
        .runtime_is_connected(&identity);
    if current && session_log_is_active(&session_id) {
        if let Ok(log_engine) = state.log_engine.lock() {
            try_send_session_log(
                &log_engine.sender(),
                DataLogEntry {
                    session_id,
                    direction: DataDirection::TX,
                    stream: None,
                    data_mode,
                    encoding,
                    payload: data_out.clone(),
                    timestamp: Local::now(),
                },
            );
        }
    }
    Ok(base64::engine::general_purpose::STANDARD.encode(&data_out))
}

/// Resize a terminal-capable DataPlane without blocking the application main thread.
///
/// 没有终端几何能力的数据面（串口、网络调试、RTT 等原始字节流）把这次通知当作
/// 无操作的成功：它们没有 PTY 尺寸可同步，"不支持终端控制"是正常回答而不是故障，
/// 不能让前端的通用终端适配层在每个此类 Session 上记一条错误日志。
#[tauri::command]
pub async fn resize_pty(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    cols: u32,
    rows: u32,
) -> Result<(), AppError> {
    let io = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        current_io(
            &store,
            &RuntimeIdentity {
                session_id,
                runtime_id,
            },
        )?
    };
    if !io.supports_terminal_control() {
        return Ok(());
    }
    io.resize_terminal_async(cols, rows)
        .await
        .map_err(resize_error)
}

/// Close one terminal child. Blocking thread joins are explicitly offloaded after the SessionStore
/// lock is released so teardown cannot occupy a Tauri async-runtime worker.
#[tauri::command]
pub async fn close_channel(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    parent_id: Option<String>,
    reset_counter: Option<bool>,
) -> Result<(), AppError> {
    let (parent_id, identity, is_last, retain_history, cleanup, parent_cleanup) = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let pid = store
            .find_parent_of_channel(&session_id)
            .or(parent_id)
            .ok_or_else(|| {
                AppError::new(
                    "session_not_found",
                    format!("child channel {session_id} was not found"),
                )
            })?;
        let identity = store.runtime_identity(&pid).ok_or_else(|| {
            AppError::new(
                "session_not_found",
                format!("parent session {pid} does not exist"),
            )
        })?;
        if identity.runtime_id != runtime_id {
            return Err(AppError::new(
                "session_runtime_changed",
                "session runtime has changed; refusing to close a stale child channel",
            ));
        }
        let result = store.close_sub_connection(&pid, &session_id);
        let (last, cleanup) = match result {
            Ok(result) => result,
            Err(_) => {
                if reset_counter.unwrap_or(false) {
                    store.reset_child_counter(&pid);
                }
                return Ok(());
            }
        };
        let retain_history = store
            .get_session(&pid)
            .map(|handle| {
                handle.sub_connections.iter().any(|child| {
                    child.state == crate::kernel::session_store::SessionState::Disconnected
                        && child.retain_terminal
                })
            })
            .unwrap_or(false);
        let parent_cleanup = if last {
            let cleanup = store
                .close_session(&pid)
                .map_err(|error| AppError::new("session_close_failed", error))?;
            if reset_counter.unwrap_or(false) {
                store.reset_child_counter(&pid);
            }
            Some(cleanup)
        } else {
            None
        };
        (pid, identity, last, retain_history, cleanup, parent_cleanup)
    };

    tauri::async_runtime::spawn_blocking(move || cleanup.join())
        .await
        .map_err(|error| {
            AppError::new(
                "session_cleanup_failed",
                format!("terminal child channel cleanup worker failed: {error}"),
            )
        })?;
    if let Some(cleanup) = parent_cleanup {
        cleanup
            .finish()
            .await
            .map_err(|error| AppError::new("session_cleanup_failed", error))?;
    }

    if is_last {
        let info = if retain_history {
            DisconnectInfo::remote_eof("所有活动终端已关闭")
        } else {
            DisconnectInfo::user_requested()
        };
        let _ = app.emit(
            "session-disconnected",
            serde_json::json!({
                "session_id": parent_id,
                "runtime_id": identity.runtime_id,
                "reason": "所有终端已关闭",
                "disconnect_info": info,
            }),
        );
    }

    log::info!("终端子连接已关闭: {}", session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn send_failures_map_to_session_write_codes() {
        let unavailable = send_error(SessionIoError::NoPrimaryDataPlane);
        assert_eq!(unavailable.code, "session_io_unavailable");

        let failed = send_error(SessionIoError::Send("broken pipe".into()));
        assert_eq!(failed.code, "session_write_failed");
        assert!(failed.detail.contains("broken pipe"));
        assert!(failed.params.is_empty());
    }

    #[test]
    fn resize_failures_map_to_session_resize_codes() {
        let unavailable = resize_error(SessionIoError::NoPrimaryDataPlane);
        assert_eq!(unavailable.code, "session_io_unavailable");

        let failed = resize_error(SessionIoError::Send("not a terminal".into()));
        assert_eq!(failed.code, "session_resize_failed");
        assert!(failed.detail.contains("not a terminal"));
    }
}
