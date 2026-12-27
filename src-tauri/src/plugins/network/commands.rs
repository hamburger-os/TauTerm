//! Network Debug application-layer connector and IPC commands.

use chrono::Local;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::app_error::{AppError, PERMISSION_DENIED};
use crate::kernel::charset::transcode_utf8_to_encoding;
use crate::kernel::log_engine::{try_send_session_log, DataDirection, DataLogEntry};
use crate::kernel::plugin_adapter::ProtocolAdapter;
use crate::kernel::session_store::SessionCreateOptions;
use crate::plugin_application::{ConnectSessionRequest, SessionConnectFuture};
use crate::session::SessionError;
use crate::transport::TransportErrorKind;
use crate::AppState;

pub(crate) fn session_connector(
    app: AppHandle,
    request: ConnectSessionRequest,
) -> SessionConnectFuture {
    Box::pin(async move {
        let state: State<'_, AppState> = app.state();
        connect_session(app.clone(), state, request).await
    })
}

// ── 网络调试会话命令 ────────────────────────────────

/// 获取网络调试会话的对端列表（自定义视图初始化用）
#[derive(serde::Serialize)]
pub struct NetworkPeerSnapshot {
    runtime_id: crate::session::RuntimeId,
    peers: Vec<crate::plugins::network::NetworkPeerInfo>,
}

#[tauri::command]
pub fn list_network_peers(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<NetworkPeerSnapshot>, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let Some(identity) = store
        .runtime_identity(&session_id)
        .filter(|identity| store.runtime_is_connected(identity))
    else {
        return Ok(None);
    };
    let peers = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .list_peers(&session_id);
    Ok(Some(NetworkPeerSnapshot {
        runtime_id: identity.runtime_id,
        peers,
    }))
}

/// 关闭单个对端（网络调试）。
///
/// 与 `close_channel` 不同：关闭对端不级联断开父会话（监听器保持监听）。
#[tauri::command]
pub async fn close_network_peer(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    // 两段式：锁内信号 + 移除，锁外 join（同 close_channel）。
    // Network 插件自己的 peer 历史在 I/O 自然断开后继续保留；只有显式
    // 关闭/清除命令完成资源回收后才删除元数据。
    let (parent_id, cleanup) = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let parent_id = store.find_parent_of_channel(&session_id).ok_or_else(|| {
            AppError::new(
                "network_peer_not_found",
                format!("network peer {session_id} was not found"),
            )
        })?;
        let (_is_last, cleanup) = store
            .close_sub_connection(&parent_id, &session_id)
            .map_err(|detail| AppError::new("network_peer_close_failed", detail))?;
        (parent_id, cleanup)
    };
    tauri::async_runtime::spawn_blocking(move || cleanup.join())
        .await
        .map_err(|error| {
            AppError::new(
                "network_peer_close_failed",
                format!("waiting for network peer cleanup failed: {error}"),
            )
        })?;
    if let Some(runtime) = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .runtime(&parent_id)
    {
        runtime.remove_peer(&session_id);
    }
    Ok(())
}

/// Attach the endpoint that the localized sentence interpolates. `local` selects the listener
/// endpoint (bind failures); remote resolve/connect failures use the configured remote endpoint.
fn with_network_endpoint(error: AppError, params: &Value, local: bool) -> AppError {
    let (host_key, default_host, port_key) = if local {
        ("local_host", "0.0.0.0", "local_port")
    } else {
        ("remote_host", "127.0.0.1", "remote_port")
    };
    let host = params
        .get(host_key)
        .and_then(Value::as_str)
        .unwrap_or(default_host);
    let port = params.get(port_key).and_then(Value::as_u64).unwrap_or(0);
    error.with_params([("host", host.to_string()), ("port", port.to_string())])
}

/// Classify a network connect failure by its structured cause (never by message text). Transport
/// operation/kind come from `TransportError`; the remaining fallback maps shared session errors.
fn network_connect_error(error: SessionError, params: &Value) -> AppError {
    if let SessionError::Transport(transport) = &error {
        let detail = error.to_string();
        let bind = matches!(transport.operation, "tcp_bind" | "udp_bind");
        if transport.kind == TransportErrorKind::PermissionDenied {
            return AppError::new(PERMISSION_DENIED, detail);
        }
        let code = if bind {
            "network_bind_failed"
        } else if transport.kind == TransportErrorKind::Resolve
            || matches!(transport.operation, "tcp_resolve" | "udp_resolve")
        {
            "network_resolve_failed"
        } else if transport.kind == TransportErrorKind::Timeout {
            "network_connect_timeout"
        } else {
            "network_connect_failed"
        };
        return with_network_endpoint(AppError::new(code, detail), params, bind);
    }
    if let SessionError::InvalidParameter(detail) = &error {
        return AppError::new("network_invalid_config", detail.clone());
    }
    if let SessionError::Io(io) = &error {
        if io.kind() == std::io::ErrorKind::PermissionDenied {
            return AppError::new(PERMISSION_DENIED, error.to_string());
        }
    }
    crate::plugin_application::session_error_to_app_error(error, "network_connect_failed")
}

fn rollback_startup_session(
    state: &State<'_, AppState>,
    identity: &crate::session::RuntimeIdentity,
    cause: &str,
) {
    let session_id = identity.session_id.as_str();
    match state.session_store.lock() {
        Ok(mut store) => {
            if let Err(cleanup_error) = store
                .close_if_current(identity)
                .map(|cleanup| cleanup.schedule())
            {
                log::warn!(
                    "网络调试启动失败后的会话清理也失败 (session={}): {}；原始错误: {}",
                    session_id,
                    cleanup_error,
                    cause
                );
            }
        }
        Err(error) => {
            log::warn!(
                "网络调试启动失败后无法锁定 SessionStore 清理会话 {}: {}；原始错误: {}",
                session_id,
                error,
                cause
            );
        }
    }
}

/// 网络调试会话连接（根会话 + NetworkRuntime）。
///
/// 根 Session 先以 paused DataPlane 注册，NetworkRuntime 完成监听/peer 启动并发布
/// `session-connected` 后再 activate。任何启动阶段错误都会回滚已创建的 Session 资源，
/// 避免返回连接失败时留下不可见的活动 runtime。
async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        params,
        name,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        session_id,
        ..
    } = request;
    let conn = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .connect(&endpoint, &params)
        .await
        .map_err(|error| network_connect_error(error, &params))?;

    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_session(
                SessionCreateOptions {
                    name: name.unwrap_or_else(|| "网络调试".to_string()),
                    plugin_id: "network".into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: transfer_enabled.unwrap_or(false),
                    transfer_protocol,
                    send_bar_enabled: send_bar_enabled.unwrap_or(true),
                    id_override: session_id,
                },
                conn,
                Box::new(|_, _| {}),
                Box::new(|_, _| {}),
                app.clone(),
            )
            .map_err(|error| AppError::new("network_session_create_failed", error))?
    };
    let sid = runtime_identity.session_id.clone();

    // attach 后从 Network 插件 typed registry 获取 runtime，再启动监听/接收线程。
    let network_runtime =
        match crate::plugin_application::capture_session_runtime(&state, &runtime_identity, || {
            state
                .plugin::<crate::plugins::network::NetworkAdapter>(
                    crate::plugins::network::PLUGIN_ID,
                )
                .runtime(&sid)
        }) {
            Ok(runtime) => runtime,
            Err(error) => {
                rollback_startup_session(&state, &runtime_identity, &error.to_string());
                return Err(error);
            }
        };
    if let Err(error) = network_runtime.start(app.clone(), &runtime_identity) {
        let cause = error.to_string();
        rollback_startup_session(&state, &runtime_identity, &cause);
        return Err(error);
    }

    // 与其它协议一致：emit session-connected（网络调试容器会话本身是根标签页）。
    // 前端据此把 tab 状态从 connecting 置为 connected 并回填配置。
    let (actual_name, connected_at) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session(&sid).ok_or_else(|| {
            AppError::new(
                "network_session_create_failed",
                format!("network session {sid} was not found after creation"),
            )
        })?;
        (handle.name.clone(), handle.connected_at)
    };
    // UDP Client 本地绑定地址（前端展示本机 ip:port 用；其它角色为 null）
    let udp_local_addr = network_runtime
        .udp_client_local_addr()
        .map(|address| address.to_string());

    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "endpoint": endpoint,
            "name": actual_name,
            "params": params,
            "connected_at": connected_at,
            "transfer_enabled": false,
            "transfer_protocol": Value::Null,
            "send_bar_enabled": send_bar_enabled.unwrap_or(true),
            "local_addr": udp_local_addr,
        }),
    )?;
    Ok(sid)
}

/// UDP 发送公共实现：解析侧通道 + 文本转码 + 发送 + TX 日志。
/// `target` 为 `Some` 时按目标地址 `send_to`（server 手动/广播/组播），
/// 为 `None` 时按固定远端 `send_to`（client，不 connect）。
/// 返回实际写入的字节（文本路径为按会话编码转码后的字节），供前端 TX 显示。
fn udp_send_impl(
    state: &State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    data: Vec<u8>,
    target: Option<&str>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    // 锁内：取侧通道 Arc + 会话编码/数据模式（转码 + TX 日志用），随后立即释放锁
    let (encoding, data_mode, net) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        }) {
            return Err(AppError::new(
                "network_session_unavailable",
                "the network session runtime has changed or disconnected",
            ));
        }
        let net = state
            .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
            .runtime(&session_id)
            .ok_or_else(|| {
                AppError::new(
                    "network_session_unavailable",
                    format!("session {session_id} is not a network-debug session"),
                )
            })?;
        let handle = store.get_session(&session_id);
        let encoding = handle
            .and_then(|h| h.params.get("encoding"))
            .and_then(|v| v.as_str())
            .unwrap_or("utf-8")
            .to_string();
        let data_mode = handle
            .and_then(|h| h.params.get("data_mode"))
            .and_then(|v| v.as_str())
            .unwrap_or("dual")
            .to_string();
        (encoding, data_mode, net)
    };
    // 文本路径：UTF-8 → 会话编码转码（与 write_data 的 SessionIo::send_text 一致）；
    // 字节路径（HEX 发送）原样透传
    let out = if transcode {
        if encoding.eq_ignore_ascii_case("utf-8") {
            data
        } else {
            transcode_utf8_to_encoding(&data, &encoding).unwrap_or(data)
        }
    } else {
        data
    };
    match target {
        Some(addr) => net
            .udp_send_to(addr, &out)
            .map_err(|detail| AppError::new("network_udp_send_failed", detail))?,
        None => net
            .udp_send(&out)
            .map_err(|detail| AppError::new("network_udp_send_failed", detail))?,
    }
    // TX 证据抓包（若该会话正在抓包，按 runtime_id 精确写入 TX 帧）
    state.evidence_capture.record_external_bytes_if_active(
        &session_id,
        runtime_id,
        true,
        out.clone(),
        None,
        target.map(str::to_string),
    );
    // TX 数据日志（非阻塞，best-effort：失败不影响主流程），
    // 记录实际写入设备的字节（转码后），与 send_data 命令的 TX 记账保持同一模式
    if let Ok(log_engine) = state.log_engine.lock() {
        try_send_session_log(
            &log_engine.sender(),
            DataLogEntry {
                session_id,
                direction: DataDirection::TX,
                stream: None,
                data_mode,
                encoding,
                payload: out.clone(),
                timestamp: Local::now(),
            },
        );
    }
    Ok(out)
}

/// UDP 手动目标发送（指定任意目标地址，含广播地址）
#[tauri::command]
pub fn network_udp_send_to(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    target_addr: String,
    data: Vec<u8>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    udp_send_impl(
        &state,
        session_id,
        runtime_id,
        data,
        Some(&target_addr),
        transcode,
    )
}

/// UDP 固定远端发送（client：不 connect，按记录的固定远端 `send_to`）
#[tauri::command]
pub fn network_udp_send(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    data: Vec<u8>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    udp_send_impl(&state, session_id, runtime_id, data, None, transcode)
}

/// 同步网络调试会话的「当前发送目标」到后端脚本引擎。
///
/// 前端 TargetBar 变化时调用：UDP server 传手动地址字符串；TCP server 传
/// 对端 id 或 `__all__`（全部客户端）；其余场景传 null（引擎走会话自然对端）。
#[tauri::command]
pub fn set_network_send_target(
    state: State<'_, AppState>,
    session_id: String,
    target: Option<String>,
) -> Result<(), AppError> {
    let net = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .runtime(&session_id)
        .ok_or_else(|| {
            AppError::new(
                "network_session_unavailable",
                format!("session {session_id} is not a network-debug session"),
            )
        })?;
    net.set_send_target(target);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::TransportError;

    fn transport_error(kind: TransportErrorKind, operation: &'static str) -> SessionError {
        SessionError::Transport(TransportError::new(
            kind,
            operation,
            "simulated transport failure",
        ))
    }

    #[test]
    fn bind_failures_map_to_network_bind_failed_with_local_endpoint_params() {
        let params = serde_json::json!({
            "transport": "tcp",
            "role": "server",
            "local_host": "127.0.0.1",
            "local_port": 9000,
        });
        let error =
            network_connect_error(transport_error(TransportErrorKind::Io, "tcp_bind"), &params);
        assert_eq!(error.code, "network_bind_failed");
        assert_eq!(
            error.params.get("host").map(String::as_str),
            Some("127.0.0.1")
        );
        assert_eq!(error.params.get("port").map(String::as_str), Some("9000"));
    }

    #[test]
    fn connect_and_resolve_failures_use_remote_endpoint_params() {
        let params = serde_json::json!({
            "transport": "tcp",
            "role": "client",
            "remote_host": "example.invalid",
            "remote_port": 502,
        });
        let connect = network_connect_error(
            transport_error(TransportErrorKind::Io, "tcp_connect"),
            &params,
        );
        assert_eq!(connect.code, "network_connect_failed");
        assert_eq!(
            connect.params.get("host").map(String::as_str),
            Some("example.invalid")
        );
        assert_eq!(connect.params.get("port").map(String::as_str), Some("502"));

        let resolve = network_connect_error(
            transport_error(TransportErrorKind::Resolve, "tcp_resolve"),
            &params,
        );
        assert_eq!(resolve.code, "network_resolve_failed");
    }

    #[test]
    fn permission_and_invalid_configuration_keep_shared_or_config_codes() {
        let params = serde_json::json!({});
        let denied = network_connect_error(
            transport_error(TransportErrorKind::PermissionDenied, "udp_bind"),
            &params,
        );
        assert_eq!(denied.code, PERMISSION_DENIED);

        let invalid = network_connect_error(
            SessionError::InvalidParameter("unsupported transport/role".into()),
            &params,
        );
        assert_eq!(invalid.code, "network_invalid_config");
    }
}
