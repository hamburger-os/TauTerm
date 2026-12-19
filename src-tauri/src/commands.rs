//! Tauri 命令处理模块
//!
//! 所有面向前端的 Tauri 命令。
//! 通过协议 Adapter + SessionStore + DataPlane/SessionIo 架构管理会话。

pub(crate) mod config;
pub(crate) mod files;
pub(crate) mod platform;
pub(crate) mod session_library;

use crate::app_error::AppError;
use crate::kernel::log_engine::{
    try_send_system_event, LogConfigResponse, LogConfigUpdate, LogEntry, LogHealth, LogStatus,
};
use crate::kernel::plugin_adapter::{ChannelOpenMode, PluginId, TransferProtocolType};
use crate::kernel::script_engine::codegen::{hex_to_bytes, interpret_escape_sequences};
use crate::kernel::script_engine::sandbox::create_sandboxed_lua;
use crate::kernel::session_store::{
    InstanceSource, PendingExitCleanup, RuntimeGuardSummary, SessionCleanup, SessionState,
    ShutdownAllOutcome, ShutdownFailure,
};
use crate::plugin_application::{ConnectSessionRequest, SessionConnectHandler};
use crate::security::credential_store::CredentialStoreError;
use crate::session::{DisconnectInfo, RuntimeId, RuntimeIdentity};
use crate::AppState;
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;

// ── 数据结构 ────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionTypeInfo {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub description: String,
    pub icon: String,
    pub content_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointItem {
    pub name: String,
    pub description: String,
    pub connection_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub runtime_id: crate::session::RuntimeId,
    pub id: String,
    pub name: String,
    pub connection_type: String,
    pub endpoint: String,
    pub state: String,
    pub plugin_id: String,
    pub send_bar_enabled: bool,
    pub transfer_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_index: Option<u32>,
    #[serde(default)]
    pub elevated: bool,
    #[serde(default)]
    pub is_container: bool,
    /// Saved Session Library asset this tab is bound to (`null` for temporary instances). New
    /// fields stay snake_case on the wire while the pre-existing fields above remain camelCase.
    #[serde(rename = "saved_session_id")]
    pub saved_session_id: Option<String>,
    /// Captured engineering-definition revision of the instance (0 when it has none).
    #[serde(rename = "definition_revision")]
    pub definition_revision: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTransferSendRequest {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub protocol_options: crate::transfer::config::SendProtocolOptions,
    pub file_paths: Vec<String>,
    pub remote_dir: Option<String>,
    pub overwrite_policy: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTransferReceiveRequest {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub protocol_options: crate::transfer::config::ReceiveProtocolOptions,
    pub download_dir: String,
    pub remote_paths: Vec<String>,
    pub destination_paths: Option<Vec<String>>,
    pub overwrite_policy: Option<String>,
}

/// Parse a plugin id supplied over IPC. The raw value is kept as a parameter for the localized
/// "unknown plugin" sentence; the parser's own message stays technical detail.
fn parse_plugin_id(raw: &str) -> Result<PluginId, AppError> {
    PluginId::parse(raw).map_err(|error| {
        AppError::new("plugin_invalid_id", format!("invalid plugin id: {error}"))
            .param("plugin_id", raw)
    })
}

// ── 命令：连接类型 ──────────────────────────────────

#[tauri::command]
pub fn get_connection_types(state: State<'_, AppState>) -> Vec<ConnectionTypeInfo> {
    state
        .plugins
        .manifests()
        .into_iter()
        .map(|plugin| ConnectionTypeInfo {
            id: plugin.id.to_string(),
            label: plugin.name.clone(),
            available: true,
            description: plugin.description.clone(),
            icon: plugin.icon.clone(),
            content_type: plugin.content_type.clone(),
        })
        .collect()
}

// ── 命令：端点枚举 ──────────────────────────────────

#[tauri::command]
pub async fn enumerate_endpoints(
    state: State<'_, AppState>,
    plugin_id: String,
) -> Result<Vec<EndpointItem>, AppError> {
    let plugin_id = parse_plugin_id(&plugin_id)?;
    let adapter = state.plugins.adapter(&plugin_id).ok_or_else(|| {
        AppError::new(
            "plugin_adapter_unavailable",
            format!("plugin '{plugin_id}' does not provide a ProtocolAdapter"),
        )
        .param("plugin_id", plugin_id.to_string())
    })?;

    // 端点发现可能触发驱动枚举、平台命令或未来的网络发现；统一放入 blocking worker，
    // 公共命令不再猜测哪些具体协议会阻塞。
    let endpoints = tauri::async_runtime::spawn_blocking(move || adapter.discover_endpoints())
        .await
        .map_err(|error| {
            AppError::internal(format!("endpoint discovery worker task failed: {error}"))
        })?
        .map_err(|error| {
            crate::plugin_application::session_error_to_app_error(
                error,
                "plugin_endpoint_discovery_failed",
            )
            .param("plugin_id", plugin_id.to_string())
        })?;

    Ok(endpoints
        .into_iter()
        .map(|endpoint| EndpointItem {
            name: endpoint.name,
            description: endpoint.description,
            connection_type: plugin_id.to_string(),
            params: endpoint.params,
        })
        .collect())
}

// ── 命令：会话连接 ──────────────────────────────────

/// 连接会话。前端参数收束为请求结构体，保持 IPC 契约清晰。
#[tauri::command]
pub async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    // Resolution is the single place that decides between a preserved instance snapshot, the
    // latest saved asset configuration, or a temporary request (and never infers a saved link
    // from request fields). No runtime handle exists for the new generation yet.
    let (request, saved_session_id) = session_library::resolve_connect_request(&state, request)?;
    let runtime_session_id = request.session_id.clone().ok_or_else(|| {
        AppError::internal("connect resolver did not assign a runtime session id")
    })?;
    // `resolve_connect_request` pins the credential generations under the same SessionStore lock
    // it used to resolve them. Release that pin on every early error before the common handler
    // outcome cleanup below; a pin must never outlive a connect attempt that did not start.
    let clear_pending_pin = || {
        if let Ok(mut store) = state.session_store.lock() {
            store.clear_pending_instance_source(&runtime_session_id);
        }
    };
    let plugin_id = match parse_plugin_id(&request.plugin_id) {
        Ok(plugin_id) => plugin_id,
        Err(error) => {
            clear_pending_pin();
            return Err(error);
        }
    };
    let handler = match state
        .plugins
        .contribution::<SessionConnectHandler>(&plugin_id)
    {
        Some(handler) => handler,
        None => {
            clear_pending_pin();
            return Err(AppError::new(
                "plugin_connector_unavailable",
                format!("plugin '{plugin_id}' has no registered Session connect handler"),
            )
            .param("plugin_id", plugin_id.to_string()));
        }
    };

    // Record the saved-asset link and engineering definition this runtime generation must capture.
    // The connector keeps its own option struct; the pending source is consumed by the next
    // `create_*` for this runtime SessionId.
    {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let source = InstanceSource {
            saved_session_id: saved_session_id.clone(),
            definition: request.definition.clone().unwrap_or(Value::Null),
            definition_revision: request.definition_revision.unwrap_or(0),
        };
        if let Err(error) = store.prepare_instance_source(&runtime_session_id, source) {
            let still_active = store
                .get_session(&runtime_session_id)
                .is_some_and(|handle| handle.state != SessionState::Disconnected);
            store.clear_pending_instance_source(&runtime_session_id);
            return Err(if still_active {
                AppError::new("session_already_connected", error)
            } else {
                AppError::new("session_runtime_changed", error)
            });
        }
    }

    match (handler.as_ref())(app.clone(), request).await {
        Ok(session_id) => {
            if let Err(error) =
                session_library::mark_connected_session_used(&app, &state, &session_id)
            {
                log::warn!("记录已保存会话最近使用失败: {}", error.detail);
            }
            if let Ok(mut store) = state.session_store.lock() {
                store.clear_pending_instance_source(&runtime_session_id);
            }
            Ok(session_id)
        }
        Err(error) => {
            // Failed connect attempts (including a failed publish/callback) must not leave a
            // prepared binding behind for a later generation that reuses the runtime SessionId.
            if let Ok(mut store) = state.session_store.lock() {
                store.clear_pending_instance_source(&runtime_session_id);
            }
            Err(error)
        }
    }
}
// ── 命令：会话断开 ──────────────────────────────────

#[tauri::command]
pub async fn disconnect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    stop_active_work: Option<bool>,
    guard_revision: Option<u64>,
) -> Result<crate::session::RuntimeIdentity, AppError> {
    let (session_name, plugin_id) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?;
        (handle.name.clone(), handle.plugin_id.clone())
    };
    let identity = crate::session::RuntimeIdentity {
        session_id: session_id.clone(),
        runtime_id,
    };
    let authorization =
        close_authorization_for_disconnect(stop_active_work.unwrap_or(false), guard_revision)?;
    let outcome = drain_and_close_root(&state, &identity, authorization, false).await?;
    let mut cleanup = outcome
        .cleanup
        .ok_or_else(|| AppError::internal("root close succeeded without a cleanup owner"))?;
    let identity = cleanup.identity().clone();
    let cleanup_result = cleanup.finish_retryable().await;

    log::info!("会话已断开: {} ({})", session_name, plugin_id);
    let info = DisconnectInfo::user_requested();
    let _ = app.emit(
        "session-disconnected",
        serde_json::json!({
            "session_id": session_id,
            "runtime_id": identity.runtime_id,
            "reason": &info.reason,
            "disconnect_info": &info,
        }),
    );
    if let Err(error) = cleanup_result {
        // The root is already closed, but its detached resources are still unfinished. Park the
        // cleanup handle in the store so a later exit shutdown retries it instead of forgetting it.
        let parked = if let Ok(mut store) = state.session_store.lock() {
            store.park_pending_exit_cleanup(PendingExitCleanup::new(cleanup));
            true
        } else {
            false
        };
        if !parked {
            log::error!("会话清理失败且无法保留待重试句柄: {error}");
        }
        return Err(AppError::new("session_cleanup_failed", error));
    }
    Ok(identity)
}

/// How a root close was authorized.
///
/// A stop confirmation is bound to the guard revision the user saw (`guardRevision` from
/// `get_runtime_guard_summary`). The backend rejects a stale snapshot instead of applying a
/// boolean "stop" to work that appeared after the confirmation. Unconfirmed closes need no token,
/// but still refuse active work and, for the last-terminal path, any remaining live child channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAuthorization {
    Unconfirmed {
        guard_revision: Option<u64>,
    },
    Confirmed {
        guard_revision: u64,
    },
    /// Continuation of an exit shutdown that already checked the caller's snapshot and marked
    /// every confirmed live root draining in the same critical section.
    ExitDraining,
    /// Continuation of a clean exit shutdown whose snapshot was already checked.
    ExitClean,
}

impl CloseAuthorization {
    fn stop_active_work(self) -> bool {
        matches!(self, Self::Confirmed { .. } | Self::ExitDraining)
    }
}

fn stale_guard_error() -> AppError {
    AppError::new(
        "session_guard_stale",
        "runtime activity changed after the confirmation snapshot; re-check active work before closing",
    )
}

fn work_active_error(active: usize) -> AppError {
    AppError::new(
        "session_work_active",
        format!("session {active} active work item(s) require explicit stop confirmation"),
    )
}

/// Build the authorization for an interactive root disconnect. A stop confirmation always needs
/// the guard revision the user saw; an unconfirmed close may omit it (active work is still
/// rejected separately).
fn close_authorization_for_disconnect(
    stop_active_work: bool,
    guard_revision: Option<u64>,
) -> Result<CloseAuthorization, AppError> {
    if stop_active_work {
        let guard_revision = guard_revision.ok_or_else(stale_guard_error)?;
        Ok(CloseAuthorization::Confirmed { guard_revision })
    } else {
        Ok(CloseAuthorization::Unconfirmed { guard_revision })
    }
}

/// Validate the exit snapshot before any root is closed. A stop confirmation (`true`) always needs
/// a token; a clean pass (`false`) may omit it for legacy callers, but still re-checks active work.
fn verify_exit_guard_snapshot(
    store: &crate::kernel::session_store::SessionStore,
    stop_active_work: bool,
    guard_revision: Option<u64>,
) -> Result<(), AppError> {
    match guard_revision {
        Some(expected) if expected != store.guard_revision() => Err(stale_guard_error()),
        None if stop_active_work => Err(stale_guard_error()),
        _ => Ok(()),
    }
}

/// Reject a close whose confirmation token no longer matches the authoritative snapshot.
///
/// This runs while the SessionStore lock is held and in the same critical section as the
/// active-work decision, so work registered after the summary can never be stopped by an older
/// confirmation.
fn verify_close_authorization(
    store: &crate::kernel::session_store::SessionStore,
    authorization: CloseAuthorization,
) -> Result<(), AppError> {
    let expected = match authorization {
        CloseAuthorization::Unconfirmed {
            guard_revision: Some(expected),
        }
        | CloseAuthorization::Confirmed {
            guard_revision: expected,
        } => Some(expected),
        CloseAuthorization::Unconfirmed {
            guard_revision: None,
        }
        | CloseAuthorization::ExitDraining
        | CloseAuthorization::ExitClean => None,
    };
    if expected.is_some_and(|expected| expected != store.guard_revision()) {
        return Err(stale_guard_error());
    }
    Ok(())
}

/// Result of an orderly root-close attempt. `cleanup: None` means the root was deliberately kept
/// open because another live child channel remains, a non-terminal usage holder (an expanded SFTP
/// browser or a running session data log) still uses it, or active work is still running (D22).
pub(crate) struct RootCloseOutcome {
    pub(crate) cleanup: Option<SessionCleanup>,
    pub(crate) active_work_count: usize,
    pub(crate) live_child_count: usize,
    pub(crate) usage_holder_count: usize,
}

/// Backend-authoritative orderly close. Active work without an explicit stop confirmation is
/// rejected (or, for the last-terminal path, keeps the root open); with confirmation the root
/// enters draining, rejects all new work, cancels tasks and waits (bounded) for every
/// lease/transfer/script to stop. A timeout keeps ownership of the open, draining root and
/// reports a stable error so the caller can reconcile and retry.
async fn drain_and_close_root(
    state: &AppState,
    identity: &RuntimeIdentity,
    authorization: CloseAuthorization,
    require_no_live_children: bool,
) -> Result<RootCloseOutcome, AppError> {
    const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
    const DRAIN_POLL: std::time::Duration = std::time::Duration::from_millis(20);
    let stop_active_work = authorization.stop_active_work();
    let (active, callbacks) = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.matches_runtime(identity) {
            return Err(AppError::new(
                "session_runtime_changed",
                "session runtime has changed; refusing to close a stale connection",
            ));
        }
        verify_close_authorization(&store, authorization)?;
        if require_no_live_children {
            // D22: a root with active work, another live child channel or a non-terminal usage
            // holder stays open. The decision is evaluated in the same critical section that
            // would commit the close.
            if let Some((active, live_children, usage_holders)) = store
                .last_terminal_close_blockers(identity)
                .map_err(|error| AppError::new("session_runtime_changed", error))?
            {
                return Ok(RootCloseOutcome {
                    cleanup: None,
                    active_work_count: active,
                    live_child_count: live_children,
                    usage_holder_count: usage_holders,
                });
            }
        }
        let active = store
            .active_work_count(identity)
            .map_err(|error| AppError::new("session_runtime_changed", error))?;
        if active == 0 {
            let cleanup = store
                .close_if_current(identity)
                .map_err(|error| AppError::new("session_close_failed", error))?;
            store.reset_child_counter(&identity.session_id);
            return Ok(RootCloseOutcome {
                cleanup: Some(cleanup),
                active_work_count: 0,
                live_child_count: 0,
                usage_holder_count: 0,
            });
        }
        if !stop_active_work {
            return Err(work_active_error(active));
        }
        let callbacks = store.mark_draining(identity).map_err(|error| {
            if store.matches_runtime(identity) {
                AppError::new("session_close_failed", error)
            } else {
                AppError::new("session_runtime_changed", error)
            }
        })?;
        (active, callbacks)
    };
    // The timeout budget includes cancellation callbacks. Plugin callbacks must signal/return
    // promptly; waiting for worker exit is done by the bounded poll below.
    let deadline = tokio::time::Instant::now() + DRAIN_TIMEOUT;
    if active > 0 {
        for cancel in callbacks {
            cancel();
        }
    }
    loop {
        let remaining = {
            let mut store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            let remaining = store
                .active_work_count(identity)
                .map_err(|error| AppError::new("session_runtime_changed", error))?;
            if remaining == 0 {
                let cleanup = store.close_if_current(identity).map_err(|error| {
                    if store.matches_runtime(identity) {
                        AppError::new("session_close_failed", error)
                    } else {
                        AppError::new("session_runtime_changed", error)
                    }
                })?;
                store.reset_child_counter(&identity.session_id);
                return Ok(RootCloseOutcome {
                    cleanup: Some(cleanup),
                    active_work_count: 0,
                    live_child_count: 0,
                    usage_holder_count: 0,
                });
            }
            remaining
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(AppError::new(
                "session_drain_timeout",
                format!(
                    "session did not stop {remaining} active work item(s) before the drain timeout; \
                     the root remains open in draining state"
                ),
            ));
        }
        tokio::time::sleep(DRAIN_POLL).await;
    }
}

/// Close the owning root after its last terminal channel closed (D22).
///
/// The root goes through the same authoritative guard/drain decision as an interactive close: it
/// is only closed while this generation is still current, no live child channel or non-terminal
/// usage holder remains and no active work (transfer, script, registered plugin activity) still
/// uses it. Otherwise the root is kept open and `cleanup` is `None`; the caller reports the
/// remaining users instead of silently destroying them.
pub(crate) async fn close_root_after_last_terminal(
    state: &AppState,
    identity: &RuntimeIdentity,
) -> Result<RootCloseOutcome, AppError> {
    drain_and_close_root(
        state,
        identity,
        CloseAuthorization::Unconfirmed {
            guard_revision: None,
        },
        true,
    )
    .await
}

/// 切换活跃标签页
#[tauri::command]
pub fn switch_active_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    store
        .switch_active(&session_id)
        .map_err(|error| AppError::new("session_not_found", error))?;
    let _ = app.emit(
        "session-switched",
        serde_json::json!({
            "session_id": session_id,
        }),
    );
    Ok(())
}

/// 标签页重排序
#[tauri::command]
pub fn reorder_tabs(state: State<'_, AppState>, session_ids: Vec<String>) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    store
        .reorder_tabs(session_ids)
        .map_err(|error| AppError::new("session_not_found", error))?;
    Ok(())
}

/// 获取所有标签页信息（含子连接）
#[tauri::command]
pub fn get_tabs(state: State<'_, AppState>) -> Result<Vec<TabInfo>, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let mut tabs: Vec<TabInfo> = store
        .tab_ids()
        .iter()
        .filter_map(|id| {
            store.get_session(id).map(|h| TabInfo {
                runtime_id: h.runtime_id,
                id: id.clone(),
                name: h.name.clone(),
                connection_type: h.plugin_id.clone(),
                endpoint: h.endpoint.clone(),
                state: match h.state {
                    SessionState::Connected => "connected".into(),
                    SessionState::Connecting => "connecting".into(),
                    SessionState::Disconnected => "disconnected".into(),
                },
                plugin_id: h.plugin_id.clone(),
                send_bar_enabled: h.send_bar_enabled,
                transfer_enabled: h.transfer_enabled,
                parent_id: None,
                channel_index: None,
                elevated: false,
                is_container: h.channel_factory.is_some(),
                saved_session_id: h.saved_session_id.clone(),
                definition_revision: h.definition_revision,
            })
        })
        .collect();
    // 添加子连接
    for id in store.tab_ids() {
        if let Some(h) = store.get_session(&id) {
            for sub in &h.sub_connections {
                if sub.state == SessionState::Disconnected {
                    continue; // 跳过已断开的子连接，等待 channel-closed 事件触发 REMOVE_CHILD
                }
                if !sub.visible_in_workspace {
                    continue; // 插件后台子连接不直接占用 Workspace 标签页
                }
                tabs.push(TabInfo {
                    runtime_id: sub.runtime_id,
                    id: sub.id.clone(),
                    name: sub.name.clone(),
                    connection_type: h.plugin_id.clone(),
                    endpoint: h.endpoint.clone(),
                    state: match sub.state {
                        SessionState::Connected => "connected".into(),
                        SessionState::Connecting => "connecting".into(),
                        SessionState::Disconnected => "disconnected".into(),
                    },
                    plugin_id: h.plugin_id.clone(),
                    send_bar_enabled: h.send_bar_enabled,
                    transfer_enabled: h.transfer_enabled,
                    parent_id: Some(h.id.clone()),
                    channel_index: Some(sub.channel_index),
                    elevated: sub.elevated,
                    is_container: false,
                    saved_session_id: h.saved_session_id.clone(),
                    definition_revision: h.definition_revision,
                });
            }
        }
    }
    Ok(tabs)
}

// ── 运行任务摘要与退出统一关闭（D24/D25/D51）──────────

/// Read-only snapshot of unfinished runtime activity per root instance (pending transfers,
/// running scripts, child channels). Derived entirely from in-memory SessionStore state: it never
/// reads or writes the Session Library and emits no library event. Used by disconnect/exit
/// preflight surfaces; the frontend decides whether confirmation is needed.
#[tauri::command]
pub fn get_runtime_guard_summary(
    state: State<'_, AppState>,
) -> Result<RuntimeGuardSummary, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    Ok(store.runtime_guard_summary())
}

/// Acquire a non-terminal usage holder for the exact live root generation (for example an open
/// SFTP browser view). A holder keeps the root alive after its last terminal closes, but unlike
/// registered work it does not require a disconnect/exit confirmation. Returns an opaque lease id.
#[tauri::command]
pub fn acquire_usage_holder(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    kind: String,
    label: Option<String>,
) -> Result<u64, AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let identity = crate::session::RuntimeIdentity {
        session_id,
        runtime_id,
    };
    store
        .acquire_usage_holder(&identity, &kind, label)
        .map(|lease| lease.0)
        .map_err(|detail| AppError::new("session_busy", detail))
}

/// Release a usage holder. Stale/duplicate releases are harmless no-ops; an explicit disconnect
/// or exit invalidates all holders with the root generation.
#[tauri::command]
pub fn release_usage_holder(state: State<'_, AppState>, holder_id: u64) -> Result<bool, AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    Ok(store.release_usage_holder(crate::kernel::session_store::UsageHolderLease(holder_id)))
}

/// Result of the exit shutdown: number of roots that were successfully closed in the store, and
/// per-session close/cleanup failures. Failures never abort the remaining teardown.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownAllResult {
    pub closed_roots: usize,
    pub failed: Vec<ShutdownFailure>,
}

/// Complete detached cleanups outside the SessionStore lock. Every cleanup that did not finish
/// (including entries left pending by an earlier call) stays in `pending` so the next exit call can
/// retry it; `failed` reports one entry per unfinished cleanup this pass. Kept as a pure async
/// helper so tests can drive it without Tauri state.
async fn finish_shutdown_cleanups(
    pending: &mut Vec<PendingExitCleanup>,
    outcome: ShutdownAllOutcome,
) -> ShutdownAllResult {
    let ShutdownAllOutcome {
        closed_roots,
        cleanups,
        mut failed,
    } = outcome;
    let mut queue: Vec<PendingExitCleanup> = std::mem::take(pending);
    queue.extend(cleanups.into_iter().map(PendingExitCleanup::new));
    let mut still_pending = Vec::new();
    for mut item in queue {
        if let Err(message) = item.attempt().await {
            failed.push(ShutdownFailure {
                session_id: item.session_id().to_string(),
                message: format!(
                    "cleanup pending after attempt {}: {message}",
                    item.attempts()
                ),
            });
            still_pending.push(item);
        }
    }
    *pending = still_pending;
    ShutdownAllResult {
        closed_roots,
        failed,
    }
}

/// Ordered shutdown of every live root (and its children) for application exit (D25/D51).
///
/// The confirmation is bound to `guard_revision` from `get_runtime_guard_summary`: the revision
/// check, the clean-pass active-work check and the draining transition of every confirmed live
/// root happen in one SessionStore critical section, so work registered after the summary cannot
/// be stopped by the older confirmation. Clean exits use this same path without stop confirmation
/// (`stop_active_work = false`); they still validate the snapshot and refuse active work.
///
/// The store lock is held only while each live root is closed through `close_if_current` and its
/// cleanup resources are detached. All data planes/scripts/transfers/services are then finished
/// outside the lock. Cleanup failures (including a transfer join timeout) leave their handles in
/// the store's pending set, so a later call retries them before it can report success. Closed
/// handles are skipped on repeat calls, so the command is idempotent. Session Library
/// assets/folders/tags/definitions are never modified and no library events are emitted. The
/// `RunEvent::Exit` fallback remains in place for exits that bypass the confirmation flow.
#[tauri::command]
pub async fn shutdown_all_sessions_for_exit(
    state: State<'_, AppState>,
    stop_active_work: Option<bool>,
    guard_revision: Option<u64>,
) -> Result<ShutdownAllResult, AppError> {
    let stop_active_work = stop_active_work.unwrap_or(false);
    // Validate the confirmation snapshot and lock out new work before closing anything.
    let confirmed_roots: std::collections::HashSet<RuntimeIdentity> = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        verify_exit_guard_snapshot(&store, stop_active_work, guard_revision)?;
        let roots = store.live_root_identities();
        if stop_active_work {
            // Enter draining for every confirmed live root in the same critical section as the
            // revision check: no new transfer/script/lease/child channel is admitted afterwards.
            for identity in &roots {
                let _ = store.mark_draining(identity);
            }
        } else {
            for identity in &roots {
                let active = store
                    .active_work_count(identity)
                    .map_err(|error| AppError::new("session_runtime_changed", error))?;
                if active > 0 {
                    return Err(AppError::new(
                        "session_work_active",
                        format!(
                            "exit refused without explicit confirmation: session {} has {active} active work item(s)",
                            identity.session_id
                        ),
                    ));
                }
            }
        }
        roots.into_iter().collect()
    };
    let mut outcome = ShutdownAllOutcome {
        closed_roots: 0,
        cleanups: Vec::new(),
        failed: Vec::new(),
    };
    let mut failed_sessions: std::collections::HashSet<String> = std::collections::HashSet::new();
    loop {
        // Re-scan after every pass: a connect that was already in flight when exit started may
        // publish a live root after the previous snapshot. Roots that failed to drain stay open
        // for the caller to retry and are not processed twice in this invocation.
        let pending_roots: Vec<RuntimeIdentity> = {
            let store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            store
                .live_root_identities()
                .into_iter()
                .filter(|identity| !failed_sessions.contains(&identity.session_id))
                .collect()
        };
        if pending_roots.is_empty() {
            break;
        }
        let mut progressed = false;
        for identity in pending_roots {
            if stop_active_work && !confirmed_roots.contains(&identity) {
                // A root/runtime generation created after the confirmation snapshot must not be
                // silently drained by the earlier confirmation.
                progressed = true;
                failed_sessions.insert(identity.session_id.clone());
                outcome.failed.push(ShutdownFailure {
                    session_id: identity.session_id,
                    message: "[session_guard_stale] runtime state changed after confirmation; review active work before retrying exit".to_string(),
                });
                continue;
            }
            let authorization = if stop_active_work {
                CloseAuthorization::ExitDraining
            } else {
                CloseAuthorization::ExitClean
            };
            match drain_and_close_root(&state, &identity, authorization, false).await {
                Ok(root_outcome) => {
                    if let Some(cleanup) = root_outcome.cleanup {
                        progressed = true;
                        outcome.closed_roots += 1;
                        outcome.cleanups.push(cleanup);
                    }
                }
                Err(error) if error.code == "session_runtime_changed" => {
                    // Another close path retired this generation, or a reconnect replaced it.
                    // Re-scan so a replacement generation is drained before exit reports success.
                    progressed = true;
                }
                Err(error) => {
                    progressed = true;
                    failed_sessions.insert(identity.session_id.clone());
                    outcome.failed.push(ShutdownFailure {
                        session_id: identity.session_id,
                        message: format!("[{}] {}", error.code, error.detail),
                    });
                }
            }
        }
        if !progressed {
            break;
        }
    }
    // Previously-parked cleanup handles are retried in this pass; unfinished entries are restored
    // so a later call can try again instead of forgetting an already-closed root.
    let mut pending = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store.take_pending_exit_cleanups()
    };
    let result = finish_shutdown_cleanups(&mut pending, outcome).await;
    {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store.restore_pending_exit_cleanups(pending);
    }
    Ok(result)
}

// ── SSH 子通道创建（共享逻辑）───────────────────────
// ── 多终端通道命令 ─────────────────────────────────

/// 在支持子终端工厂的父会话上打开新的终端 channel。
///
/// `channel_index` 是 Workspace 保存的逻辑槽位：恢复连接组时显式传入剩余保存槽位；
/// 普通“新建终端”不传，由父会话的 `next_child_index` 顺序分配。
#[tauri::command]
pub async fn open_channel(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    elevated: Option<bool>,
    channel_index: Option<u32>,
) -> Result<String, AppError> {
    let mode = if elevated.unwrap_or(false) {
        ChannelOpenMode::Elevated
    } else {
        ChannelOpenMode::Standard
    };
    let (factory, parent_identity) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?;
        if store.draining_root_for(&session_id).is_some() {
            return Err(AppError::new(
                "session_busy",
                "session runtime is draining; new channels are not admitted",
            ));
        }
        if handle.state != SessionState::Connected || handle.runtime_id != runtime_id {
            return Err(AppError::new(
                "session_not_connected",
                "parent session is not connected to the requested runtime",
            ));
        }
        if channel_index.is_some() {
            let used_slots: Vec<u32> = handle
                .sub_connections
                .iter()
                .map(|sub| sub.channel_index)
                .collect();
            crate::plugin_application::resolve_terminal_channel_slot(
                channel_index,
                handle.next_child_index,
                &used_slots,
            )?;
        }
        let factory = handle
            .channel_factory
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "session_channels_unsupported",
                    "this session does not support multiple terminal channels",
                )
            })?
            .clone();
        if !factory.supports_mode(mode) {
            return Err(AppError::new(
                "session_elevation_unsupported",
                "this session's shell does not support elevated channels",
            ));
        }
        (
            factory,
            crate::session::RuntimeIdentity {
                session_id: session_id.clone(),
                runtime_id: handle.runtime_id,
            },
        )
    };

    let channel = factory.open_channel(mode).await.map_err(|error| {
        crate::plugin_application::session_error_to_app_error(error, "session_channel_open_failed")
    })?;
    let channel_id = crate::plugin_application::create_terminal_sub_channel(
        &app,
        &state,
        &parent_identity,
        channel,
        mode == ChannelOpenMode::Elevated,
        true,
        channel_index,
    )
    .await?;

    log::info!("子终端已打开: {} (parent: {})", channel_id, session_id);
    Ok(channel_id)
}

// ── 凭据存储状态 ────────────────────────────────────

#[tauri::command]
pub async fn credential_storage_status(
    state: State<'_, AppState>,
) -> Result<crate::security::credential_store::CredentialStorageStatus, AppError> {
    Ok(state.credential_store.status())
}

#[tauri::command]
pub async fn unlock_credential_vault(
    state: State<'_, AppState>,
    master_password: String,
) -> Result<(), AppError> {
    let master_password = zeroize::Zeroizing::new(master_password);
    state
        .credential_store
        .unlock_fallback(&master_password)
        .map_err(|error| match error {
            CredentialStoreError::InvalidMasterPassword => {
                AppError::new("credential_invalid_password", error.to_string())
            }
            CredentialStoreError::LockError => {
                AppError::internal(format!("credential store lock poisoned: {error}"))
            }
            other => AppError::new("credential_unlock_failed", other.to_string()),
        })?;
    // Startup reconciliation runs before the fallback vault can be unlocked on headless hosts.
    // Retry the same idempotent orphan sweep as soon as credentials become readable.
    crate::commands::session_library::sweep_orphan_credentials(&state);
    Ok(())
}

#[tauri::command]
pub async fn lock_credential_vault(state: State<'_, AppState>) -> Result<(), AppError> {
    state.credential_store.lock_fallback();
    Ok(())
}

// ── 日志引擎命令 ────────────────────────────────────

/// 启动会话数据日志记录
///
/// 锁顺序：session_store → log_engine（与 write_data 保持一致，避免死锁）
#[tauri::command]
pub async fn start_session_log(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, AppError> {
    // 先锁定 session_store 读取会话信息（锁在块结束时释放）
    let (identity, session_name, port_name, data_mode) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        // 解析子连接 ID → 父会话（子连接不在 HashMap 中）
        let resolved_id = store
            .resolve_parent_id(&session_id)
            .unwrap_or(session_id.clone());
        let handle = store.get_session(&resolved_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&resolved_id))
        })?;
        let identity = store.runtime_identity(&resolved_id).ok_or_else(|| {
            AppError::new(
                "session_not_connected",
                "the logged session has no live runtime",
            )
        })?;
        (
            identity,
            handle.name.clone(),
            handle.endpoint.clone(),
            handle
                .params
                .get("data_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string(),
        )
    };

    // 只在短临界区读取配置并克隆 sender；ACK 等待不得持有 LogEngine 锁。
    let log_sender = {
        let log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        let config = log_engine
            .get_config()
            .map_err(|error| AppError::new("log_config_read_failed", error))?;
        if !config.session_enabled {
            return Err(AppError::new(
                "log_session_disabled",
                "Session Data Log is disabled in Settings",
            ));
        }
        log_engine.sender()
    };

    let (response_tx, response_rx) = std::sync::mpsc::sync_channel(1);
    let cmd = LogEntry::Command(crate::kernel::log_engine::LogCommand::StartSession {
        session_id: session_id.clone(),
        session_name,
        port_name,
        data_mode,
        response: response_tx,
    });

    log_sender.try_send(cmd).map_err(|error| {
        AppError::new(
            "log_control_busy",
            format!("log control queue rejected the start request: {error}"),
        )
    })?;

    let result = tauri::async_runtime::spawn_blocking(move || {
        response_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .map_err(|error| match error {
                std::sync::mpsc::RecvTimeoutError::Timeout => AppError::new(
                    "log_control_timeout",
                    "timed out waiting for the log engine to confirm start",
                )
                .param("timeout_secs", "3"),
                std::sync::mpsc::RecvTimeoutError::Disconnected => AppError::new(
                    "log_control_unavailable",
                    "log engine dropped the start confirmation channel",
                ),
            })
    })
    .await
    .map_err(|error| {
        AppError::internal(format!(
            "log start confirmation worker task failed: {error}"
        ))
    })??;

    match result {
        Ok(_status) => {
            // The session data log is a non-terminal user of the root: keep the connection alive
            // after the last terminal closes, but do not turn a deliberate disconnect/exit into a
            // work-loss confirmation. The holder is acquired only after the log engine actually
            // confirmed the start, so a failed start never pins the root. The identity captured
            // before the log started keeps a reconnect during the ACK wait from attaching the
            // holder to the new generation. The active check after acquiring closes the
            // concurrent-start/stop window: a stop that won the race cannot leave a fresh holder.
            let registered = (|| -> Result<(), AppError> {
                let mut store = state.session_store.lock().map_err(|error| {
                    AppError::internal(format!("session store lock poisoned: {error}"))
                })?;
                if !crate::kernel::log_engine::session_log_is_active(&session_id) {
                    return Err(AppError::new(
                        "log_start_failed",
                        "session log stopped before its runtime holder could be registered",
                    ));
                }
                let holder = store
                    .acquire_usage_holder(&identity, "session_log", Some(session_id.clone()))
                    .map_err(|detail| AppError::new("session_busy", detail))?;
                if !crate::kernel::log_engine::session_log_is_active(&session_id) {
                    store.release_usage_holder(holder);
                    return Err(AppError::new(
                        "log_start_failed",
                        "session log stopped before its runtime holder could be registered",
                    ));
                }
                Ok(())
            })();
            if let Err(error) = registered {
                // The log started (or was stopping concurrently) but no holder can be kept.
                // Queue a best-effort stop so the log does not outlive the session; this path also
                // covers a poisoned SessionStore lock and a runtime replaced during the ACK wait.
                let _ = log_sender.try_send(LogEntry::Command(
                    crate::kernel::log_engine::LogCommand::StopSession {
                        session_id: session_id.clone(),
                        response: None,
                    },
                ));
                return Err(error);
            }
            Ok(session_id)
        }
        Err(error) => Err(AppError::new("log_start_failed", error)),
    }
}

/// 停止会话数据日志记录
#[tauri::command]
pub async fn stop_session_log(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let log_sender = {
        let log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        log_engine.sender()
    };
    let (response_tx, response_rx) = std::sync::mpsc::sync_channel(1);
    let cmd = LogEntry::Command(crate::kernel::log_engine::LogCommand::StopSession {
        session_id: session_id.clone(),
        response: Some(response_tx),
    });
    log_sender.try_send(cmd).map_err(|error| {
        AppError::new(
            "log_control_busy",
            format!("log control queue rejected the stop request: {error}"),
        )
    })?;

    // Wait until the engine has flushed and removed the writer before dropping the holder. If
    // the stop confirmation is lost, keep the holder so the root cannot lose a log that is still
    // running; the caller can retry or explicitly disconnect.
    tauri::async_runtime::spawn_blocking(move || {
        response_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .map_err(|error| match error {
                std::sync::mpsc::RecvTimeoutError::Timeout => AppError::new(
                    "log_control_timeout",
                    "timed out waiting for the log engine to confirm stop",
                )
                .param("timeout_secs", "3"),
                std::sync::mpsc::RecvTimeoutError::Disconnected => AppError::new(
                    "log_control_unavailable",
                    "log engine dropped the stop confirmation channel",
                ),
            })
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("log stop confirmation worker task failed: {error}"))
    })??;

    // Release only this log target's holder, after the engine confirmed the stop. If the logged
    // child was removed before this command ran, the labelled fallback still drops its holder.
    if let Ok(mut store) = state.session_store.lock() {
        store.release_usage_holders_of_kind_label(
            &session_id,
            "session_log",
            Some(session_id.as_str()),
        );
    }

    Ok(())
}

/// 前端用户操作/事件日志
#[tauri::command]
pub fn log_event(
    state: State<'_, AppState>,
    level: String,
    message: String,
) -> Result<(), AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;

    try_send_system_event(&log_engine.sender(), level, message, Local::now());

    Ok(())
}

/// 获取当前活跃日志状态
#[tauri::command]
pub fn get_log_status(state: State<'_, AppState>) -> Result<Vec<LogStatus>, AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    Ok(log_engine.get_active_logs())
}

#[tauri::command]
pub fn get_log_health(state: State<'_, AppState>) -> Result<LogHealth, AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    Ok(log_engine.get_health())
}

/// 更新系统日志配置（启用/禁用 + 最低日志级别）
#[tauri::command]
pub async fn set_system_log_config(
    state: State<'_, AppState>,
    enabled: bool,
    level: String,
) -> Result<(), AppError> {
    let _log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    let (previous_enabled, previous_level) = crate::kernel::log_engine::system_log_config_checked()
        .map_err(|error| AppError::internal(format!("system log config lock poisoned: {error}")))?;
    state
        .config_store
        .set_batch(&[
            ("logging.system_enabled", serde_json::json!(enabled)),
            ("logging.system_level", serde_json::json!(level.clone())),
        ])
        .map_err(|error| config::config_store_error(error, "config_write_failed"))?;

    if let Err(apply_error) = crate::kernel::log_engine::set_system_log_config(enabled, &level) {
        let rollback = state.config_store.set_batch(&[
            (
                "logging.system_enabled",
                serde_json::json!(previous_enabled),
            ),
            ("logging.system_level", serde_json::json!(previous_level)),
        ]);
        let detail = match rollback {
            Ok(()) => apply_error,
            Err(rollback_error) => format!(
                "{}; ConfigStore rollback failed: {}",
                apply_error, rollback_error
            ),
        };
        return Err(AppError::new("log_config_apply_failed", detail));
    }
    Ok(())
}

/// 获取日志目录路径
#[tauri::command]
pub fn get_log_dir(state: State<'_, AppState>) -> Result<String, AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    let config = log_engine
        .get_config()
        .map_err(|error| AppError::new("log_config_read_failed", error))?;
    Ok(config.log_dir.to_string_lossy().to_string())
}

/// 获取完整日志配置（供前端设置页面初始加载）
///
/// 返回前端友好的 `LogConfigResponse`（PathBuf 已转为字符串）。
/// 前端调用此命令获取 Rust 端的当前配置，确保 UI 显示与后端一致。
#[tauri::command]
pub fn get_log_config(state: State<'_, AppState>) -> Result<LogConfigResponse, AppError> {
    if !state.config_store.persistence_ready() {
        return Err(AppError::new(
            "config_store_unavailable",
            "ConfigStore persistence is unavailable",
        ));
    }
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    log_engine
        .get_config_response()
        .map_err(|error| AppError::new("log_config_read_failed", error))
}

/// 在系统文件管理器中打开日志目录
#[tauri::command]
pub async fn open_log_dir(state: State<'_, AppState>) -> Result<(), AppError> {
    let path = {
        let log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        log_engine
            .get_config()
            .map_err(|error| AppError::new("log_config_read_failed", error))?
            .log_dir
    };
    tauri::async_runtime::spawn_blocking(move || {
        let path_label = path.display().to_string();
        std::fs::create_dir_all(&path).map_err(|error| {
            AppError::new(
                "log_dir_create_failed",
                format!("create log directory {path_label} failed: {error}"),
            )
            .param("path", path_label.clone())
        })?;

        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer") // visible-launcher: the user asked to open a folder in the OS file manager
                .arg(&path)
                .spawn()
                .map_err(|error| {
                    AppError::new(
                        "log_dir_open_failed",
                        format!("open log directory {path_label} failed: {error}"),
                    )
                    .param("path", path_label.clone())
                })?;
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open") // visible-launcher: the user asked to open a folder in the OS file manager
                .arg(&path)
                .spawn()
                .map_err(|error| {
                    AppError::new(
                        "log_dir_open_failed",
                        format!("open log directory {path_label} failed: {error}"),
                    )
                    .param("path", path_label.clone())
                })?;
        }
        #[cfg(target_os = "linux")]
        {
            std::process::Command::new("xdg-open") // visible-launcher: the user asked to open a folder in the OS file manager
                .arg(&path)
                .spawn()
                .map_err(|error| {
                    AppError::new(
                        "log_dir_open_failed",
                        format!("open log directory {path_label} failed: {error}"),
                    )
                    .param("path", path_label.clone())
                })?;
        }
        Ok::<(), AppError>(())
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("open log directory worker task failed: {error}"))
    })?
}

/// 更新日志引擎运行时配置（由前端设置页调用）
///
/// 消费者线程下次循环自动读取新配置，无需重启。
#[tauri::command]
pub async fn update_log_config(
    state: State<'_, AppState>,
    config: LogConfigUpdate,
) -> Result<(), AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
    let current = log_engine
        .get_config()
        .map_err(|error| AppError::new("log_config_read_failed", error))?;
    let next_session_enabled = config.session_enabled.unwrap_or(current.session_enabled);
    let next_file_max_size = config.file_max_size.unwrap_or(current.file_max_size);
    let next_buffer_size = config.buffer_size.unwrap_or(current.buffer_size);
    let next_flush_interval_ms = config
        .flush_interval_ms
        .unwrap_or(current.flush_interval_ms);
    let next_retention_days = config.retention_days.unwrap_or(current.retention_days);

    state
        .config_store
        .set_batch(&[
            (
                "logging.session_enabled",
                serde_json::json!(next_session_enabled),
            ),
            (
                "logging.file_max_size",
                serde_json::json!(next_file_max_size),
            ),
            ("logging.buffer_size", serde_json::json!(next_buffer_size)),
            (
                "logging.flush_interval_ms",
                serde_json::json!(next_flush_interval_ms),
            ),
            (
                "logging.retention_days",
                serde_json::json!(next_retention_days),
            ),
        ])
        .map_err(|error| config::config_store_error(error, "config_write_failed"))?;

    if let Err(apply_error) = log_engine.update_config(config) {
        let rollback = state.config_store.set_batch(&[
            (
                "logging.session_enabled",
                serde_json::json!(current.session_enabled),
            ),
            (
                "logging.file_max_size",
                serde_json::json!(current.file_max_size),
            ),
            (
                "logging.buffer_size",
                serde_json::json!(current.buffer_size),
            ),
            (
                "logging.flush_interval_ms",
                serde_json::json!(current.flush_interval_ms),
            ),
            (
                "logging.retention_days",
                serde_json::json!(current.retention_days),
            ),
        ]);
        let detail = match rollback {
            Ok(()) => apply_error,
            Err(rollback_error) => format!(
                "{}; ConfigStore rollback failed: {}",
                apply_error, rollback_error
            ),
        };
        return Err(AppError::new("log_config_apply_failed", detail));
    }
    Ok(())
}

/// 清除所有日志文件
#[tauri::command]
pub async fn clear_all_logs(state: State<'_, AppState>) -> Result<(), AppError> {
    let log_sender = {
        let log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        log_engine.sender()
    };
    let (response_tx, response_rx) = std::sync::mpsc::sync_channel(1);
    log_sender
        .try_send(LogEntry::Command(
            crate::kernel::log_engine::LogCommand::ClearAll {
                response: response_tx,
            },
        ))
        .map_err(|error| {
            AppError::new(
                "log_control_busy",
                format!("log control queue rejected the clear request: {error}"),
            )
        })?;

    let result = tauri::async_runtime::spawn_blocking(move || {
        response_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|error| match error {
                std::sync::mpsc::RecvTimeoutError::Timeout => AppError::new(
                    "log_control_timeout",
                    "timed out waiting for the log engine to confirm clear",
                )
                .param("timeout_secs", "5"),
                std::sync::mpsc::RecvTimeoutError::Disconnected => AppError::new(
                    "log_control_unavailable",
                    "log engine dropped the clear confirmation channel",
                ),
            })
    })
    .await
    .map_err(|error| {
        AppError::internal(format!(
            "log clear confirmation worker task failed: {error}"
        ))
    })??;
    result.map_err(|error| AppError::new("log_clear_failed", error))
}

// ── 脚本引擎命令 ────────────────────────────────────

/// 启动会话脚本。Lua 加载结果和终态由 script-run-state 发出。
#[tauri::command]
pub fn start_script_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    run_id: String,
    code: String,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let identity = crate::session::RuntimeIdentity {
        session_id,
        runtime_id,
    };
    if !store.runtime_is_connected(&identity) {
        return Err(AppError::new(
            "session_not_connected",
            "session runtime has changed or disconnected",
        ));
    }
    store
        .start_script(&identity.session_id, run_id, code, app)
        .map_err(|error| AppError::new("script_start_failed", error))
}

#[tauri::command]
pub fn stop_script_engine(
    state: State<'_, AppState>,
    session_id: String,
    run_id: String,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    store
        .cancel_script(&session_id, &run_id)
        .map_err(|error| AppError::new("session_not_found", error))
}

/// 将自动应答规则列表编译为 Lua 脚本代码。
#[tauri::command]
pub async fn rules_to_script(
    rules: Vec<crate::kernel::script_engine::codegen::AutoReplyRule>,
    name: String,
    match_strategy: String,
    framing: String,
) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::kernel::script_engine::codegen::compile_rules(
            &rules,
            &name,
            &match_strategy,
            &framing,
        )
    })
    .await
    .map_err(|error| AppError::internal(format!("rule compilation worker task failed: {error}")))?
    .map_err(|error| AppError::new("script_invalid_rules", error))
}

#[tauri::command]
pub async fn preview_auto_reply(
    rules: Vec<crate::kernel::script_engine::codegen::AutoReplyRule>,
    match_strategy: String,
    framing: String,
    input: String,
    hex: bool,
) -> Result<crate::kernel::script_engine::preview::ReplyPreview, AppError> {
    if input.len() > 65536 {
        return Err(AppError::new(
            "script_preview_too_large",
            format!(
                "auto-reply preview input is {} bytes; the limit is 65536",
                input.len()
            ),
        )
        .param("max_bytes", "65536"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = if hex {
            hex_to_bytes(&input).map_err(|error| AppError::new("script_invalid_input", error))?
        } else {
            interpret_escape_sequences(&input).into_bytes()
        };
        let code = crate::kernel::script_engine::codegen::compile_rules(
            &rules,
            "Preview",
            &match_strategy,
            &framing,
        )
        .map_err(|error| AppError::new("script_invalid_rules", error))?;
        crate::kernel::script_engine::preview::preview(&code, &[bytes])
            .map_err(|error| AppError::new("script_preview_failed", error.to_string()))
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("auto-reply preview worker task failed: {error}"))
    })?
}

#[tauri::command]
pub async fn check_lua_syntax(code: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lua = create_sandboxed_lua()
            .map_err(|error| AppError::new("script_engine_unavailable", error.to_string()))?;
        lua.load(&code)
            .set_name("script")
            .into_function()
            .map(|_| ())
            .map_err(|error| AppError::new("script_syntax_error", error.to_string()))
    })
    .await
    .map_err(|error| AppError::internal(format!("Lua syntax check worker task failed: {error}")))?
}

// ── 统一文件传输命令（协议无关）────────────────────────────

/// 统一文件传输发送命令（协议无关）
///
/// 前端统一入口。通过 TransferOrchestrator 策略模式分发到
/// Inline（串口 X/Y/ZModem）或辅助传输（SSH SFTP）策略。
#[tauri::command]
pub async fn file_transfer_send(
    app: AppHandle,
    state: State<'_, AppState>,
    request: FileTransferSendRequest,
) -> Result<crate::transfer::orchestrator::TransferStartAck, AppError> {
    let FileTransferSendRequest {
        session_id,
        runtime_id,
        protocol_options,
        file_paths,
        remote_dir,
        overwrite_policy,
    } = request;
    protocol_options
        .validate()
        .map_err(|error| AppError::new("transfer_invalid_options", error))?;
    let protocol = protocol_options.protocol().to_string();
    // 解析子通道 ID → 父会话 ID（SSH 多连接支持）。
    let internal_id = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        }) {
            return Err(AppError::new(
                "session_not_connected",
                "the session that owns this transfer has changed runtime or disconnected",
            ));
        }
        store.resolve_parent_id(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?
    };

    let pt: TransferProtocolType = protocol.parse().map_err(|error| {
        AppError::new(
            "transfer_unsupported_protocol",
            format!("invalid transfer protocol: {error}"),
        )
        .param("protocol", protocol.clone())
    })?;

    // 构建 FileInfo 列表。任一输入无效就拒绝整个批次，避免用户选择的目录/
    // 文件被静默丢弃后仍启动“部分上传”。
    let files: Vec<crate::transfer::types::FileInfo> = file_paths
        .iter()
        .map(|path| {
            crate::transfer::types::FileInfo::from_path(path).map_err(|error| {
                AppError::new(
                    "transfer_source_unreadable",
                    format!("cannot read transfer source '{path}': {error}"),
                )
                .param("path", path.clone())
            })
        })
        .collect::<Result<_, _>>()?;
    if files.is_empty() {
        return Err(AppError::new(
            "transfer_no_files",
            "no readable files were selected for transfer",
        ));
    }

    // 创建进度通道
    let (progress_tx, progress_rx) = mpsc::unbounded_channel();

    log::info!(
        "文件传输发送: protocol={}, client={}→internal={}, files={}",
        pt,
        session_id,
        internal_id,
        files.len()
    );

    let overwrite_policy = crate::kernel::file_transfer::OverwritePolicy::parse(
        overwrite_policy.as_deref().or(if protocol == "auxiliary" {
            Some("skip")
        } else {
            None
        }),
    )
    .map_err(|error| AppError::new("transfer_invalid_options", error))?;
    let orch = crate::transfer::orchestrator::create_orchestrator(&pt).map_err(|error| {
        AppError::new("transfer_unsupported_protocol", error).param("protocol", protocol.clone())
    })?;
    orch.execute_send(
        app,
        crate::transfer::orchestrator::SendContext {
            session_id: internal_id,
            runtime_id,
            files,
            remote_dir,
            options: crate::kernel::file_transfer::FileTransferOptions {
                overwrite_policy,
                destination_paths: Vec::new(),
            },
            progress_tx,
            progress_rx,
            protocol_options,
        },
        session_id, // client_session_id — 前端原始 ID，用于事件回传
    )
    .await
    .map_err(|error| AppError::new("transfer_start_failed", error).param("protocol", protocol))
}

/// 统一文件传输接收命令（协议无关）
///
/// 通过 TransferOrchestrator 策略模式分发到
/// Inline（串口 X/Y/ZModem）或辅助传输（SSH SFTP）策略。
#[tauri::command]
pub async fn file_transfer_receive(
    app: AppHandle,
    state: State<'_, AppState>,
    request: FileTransferReceiveRequest,
) -> Result<crate::transfer::orchestrator::TransferStartAck, AppError> {
    let FileTransferReceiveRequest {
        session_id,
        runtime_id,
        protocol_options,
        download_dir,
        remote_paths,
        destination_paths,
        overwrite_policy,
    } = request;
    let protocol = protocol_options.protocol().to_string();
    // 解析子通道 ID → 父会话 ID（SSH 多连接支持）。
    let internal_id = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        }) {
            return Err(AppError::new(
                "session_not_connected",
                "the session that owns this transfer has changed runtime or disconnected",
            ));
        }
        store.resolve_parent_id(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?
    };

    let pt: TransferProtocolType = protocol.parse().map_err(|error| {
        AppError::new(
            "transfer_unsupported_protocol",
            format!("invalid transfer protocol: {error}"),
        )
        .param("protocol", protocol.clone())
    })?;

    let (progress_tx, progress_rx) = mpsc::unbounded_channel();

    log::info!(
        "文件传输接收: protocol={}, client={}→internal={}, download_dir={}, remote_paths=[{}]({} files)",
        pt, session_id, internal_id, download_dir,
        remote_paths.iter().take(5).map(|s| s.as_str()).collect::<Vec<_>>().join(", "),
        remote_paths.len()
    );

    let overwrite_policy =
        crate::kernel::file_transfer::OverwritePolicy::parse(overwrite_policy.as_deref())
            .map_err(|error| AppError::new("transfer_invalid_options", error))?;
    let orch = crate::transfer::orchestrator::create_orchestrator(&pt).map_err(|error| {
        AppError::new("transfer_unsupported_protocol", error).param("protocol", protocol.clone())
    })?;
    orch.execute_receive(
        app,
        crate::transfer::orchestrator::ReceiveContext {
            session_id: internal_id,
            runtime_id,
            download_dir,
            remote_paths,
            options: crate::kernel::file_transfer::FileTransferOptions {
                overwrite_policy,
                destination_paths: destination_paths.unwrap_or_default(),
            },
            progress_tx,
            progress_rx,
            protocol_options,
        },
        session_id, // client_session_id — 前端原始 ID，用于事件回传
    )
    .await
    .map_err(|error| AppError::new("transfer_start_failed", error).param("protocol", protocol))
}

/// 统一文件传输取消命令（协议无关）
#[tauri::command]
pub fn file_transfer_cancel(
    state: State<'_, AppState>,
    session_id: String,
    transfer_id: Option<String>,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    // 解析子通道 ID → 父会话 ID（SSH 多连接支持）
    let resolved_id = store
        .resolve_parent_id(&session_id)
        .ok_or_else(|| AppError::new("session_not_found", store.session_not_found(&session_id)))?;

    log::info!("请求取消传输: session={}", resolved_id);
    store
        .cancel_scheduled_transfer(&resolved_id, transfer_id.as_deref())
        .map(|_| {
            log::info!("传输取消已接受: session={}", resolved_id);
        })
        .map_err(|error| AppError::new("transfer_cancel_failed", error))
}

#[cfg(test)]
mod command_security_tests {
    use super::*;

    #[test]
    fn invalid_plugin_id_is_a_coded_user_error() {
        let error = parse_plugin_id("Bad Id").expect_err("invalid plugin id must be rejected");
        assert_eq!(error.code, "plugin_invalid_id");
        assert_eq!(
            error.params.get("plugin_id").map(String::as_str),
            Some("Bad Id")
        );
        assert!(error.detail.contains("Bad Id"));
    }

    #[test]
    fn valid_plugin_id_parses_without_mutating_it() {
        assert_eq!(
            parse_plugin_id("local-shell").unwrap().as_str(),
            "local-shell"
        );
    }
}

#[cfg(test)]
mod runtime_guard_command_tests {
    use super::*;
    use crate::kernel::session_store::{
        ContainerSessionCreateOptions, ContainerSessionRuntime, RuntimeGuardActivity,
        RuntimeGuardRoot, RuntimeGuardSummary, SessionStore,
    };
    use crate::session::RuntimeId;

    fn create_exit_root(store: &mut SessionStore, id: &str) {
        store
            .create_container_session(
                ContainerSessionCreateOptions {
                    name: "exit-root".into(),
                    plugin_id: "dummy".into(),
                    endpoint: "loopback".into(),
                    params: serde_json::json!({}),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    id_override: Some(id.to_string()),
                },
                ContainerSessionRuntime::default(),
            )
            .unwrap();
    }

    fn empty_outcome() -> ShutdownAllOutcome {
        ShutdownAllOutcome {
            closed_roots: 0,
            cleanups: Vec::new(),
            failed: Vec::new(),
        }
    }

    #[test]
    fn runtime_guard_summary_wire_shape_is_camel_case_and_nullable() {
        let summary = RuntimeGuardSummary {
            active_root_count: 1,
            active_task_count: 3,
            guard_revision: 9,
            roots: vec![RuntimeGuardRoot {
                session_id: "root-1".into(),
                runtime_id: RuntimeId(7),
                name: "Root one".into(),
                plugin_id: "ssh".into(),
                saved_session_id: None,
                state: "connected".into(),
                transfer_active: true,
                pending_transfer_count: 1,
                running_scripts: 2,
                child_count: 2,
                activities: vec![
                    RuntimeGuardActivity {
                        kind: "transfer".into(),
                        label: None,
                        count: 1,
                    },
                    RuntimeGuardActivity {
                        kind: "script".into(),
                        label: None,
                        count: 2,
                    },
                ],
                draining: false,
            }],
        };
        let wire = serde_json::to_value(&summary).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({
                "activeRootCount": 1,
                "activeTaskCount": 3,
                "guardRevision": 9,
                "roots": [{
                    "sessionId": "root-1",
                    "runtimeId": "7",
                    "name": "Root one",
                    "pluginId": "ssh",
                    "savedSessionId": null,
                    "state": "connected",
                    "transferActive": true,
                    "pendingTransferCount": 1,
                    "runningScripts": 2,
                    "childCount": 2,
                    "activities": [
                        { "kind": "transfer", "count": 1 },
                        { "kind": "script", "count": 2 }
                    ]
                }]
            })
        );
        let empty = RuntimeGuardSummary::default();
        assert_eq!(
            serde_json::to_value(&empty).unwrap(),
            serde_json::json!({
                "activeRootCount": 0,
                "activeTaskCount": 0,
                "guardRevision": 0,
                "roots": []
            })
        );
    }

    #[test]
    fn finish_shutdown_cleanups_closes_real_roots_and_preserves_failures() {
        let mut store = SessionStore::new();
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        for id in [&first, &second] {
            create_exit_root(&mut store, id);
        }
        let outcome = store.shutdown_all_sessions();
        assert_eq!(outcome.closed_roots, 2);
        assert!(outcome.failed.is_empty());
        let mut pending = Vec::new();
        let result =
            tauri::async_runtime::block_on(finish_shutdown_cleanups(&mut pending, outcome));
        assert!(pending.is_empty());
        assert_eq!(
            result,
            ShutdownAllResult {
                closed_roots: 2,
                failed: Vec::new(),
            }
        );
        assert_eq!(
            store.session_state(&first),
            Some(SessionState::Disconnected)
        );
        assert_eq!(
            store.session_state(&second),
            Some(SessionState::Disconnected)
        );
        assert_eq!(store.runtime_guard_summary().roots.len(), 0);

        // Repeating the shutdown helper is a no-op.
        let again = store.shutdown_all_sessions();
        let mut pending = Vec::new();
        let again_result =
            tauri::async_runtime::block_on(finish_shutdown_cleanups(&mut pending, again));
        assert!(pending.is_empty());
        assert_eq!(
            again_result,
            ShutdownAllResult {
                closed_roots: 0,
                failed: Vec::new(),
            }
        );

        // Close failures reported by the store survive cleanup completion unchanged.
        let close_failure = ShutdownFailure {
            session_id: "root-x".into(),
            message: "close failed".into(),
        };
        let outcome = ShutdownAllOutcome {
            closed_roots: 1,
            cleanups: Vec::new(),
            failed: vec![close_failure.clone()],
        };
        let mut pending = Vec::new();
        let result =
            tauri::async_runtime::block_on(finish_shutdown_cleanups(&mut pending, outcome));
        assert!(pending.is_empty());
        assert_eq!(result.closed_roots, 1);
        assert_eq!(result.failed, vec![close_failure]);
        let wire = serde_json::to_value(&result).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({
                "closedRoots": 1,
                "failed": [{ "sessionId": "root-x", "message": "close failed" }]
            })
        );
    }

    #[test]
    fn close_authorization_rejects_a_stale_guard_snapshot() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        create_exit_root(&mut store, &id);
        let base = store.guard_revision();
        assert!(
            verify_close_authorization(
                &store,
                CloseAuthorization::Confirmed {
                    guard_revision: base
                }
            )
            .is_ok(),
            "the snapshot just read is accepted"
        );
        assert!(verify_close_authorization(
            &store,
            CloseAuthorization::Unconfirmed {
                guard_revision: Some(base)
            }
        )
        .is_ok());

        // New work appears after the user saw the summary: the old confirmation is stale and must
        // be rejected before drain/cancel logic runs, so newer work is never silently stopped.
        let lease = store
            .begin_activity(&id, "modbus_watch", Some("Holdings".into()), None, None)
            .unwrap();
        let after_work = store.guard_revision();
        assert!(after_work > base);
        let stale = verify_close_authorization(
            &store,
            CloseAuthorization::Confirmed {
                guard_revision: base,
            },
        )
        .expect_err("work appearing after the snapshot must invalidate the confirmation");
        assert_eq!(stale.code, "session_guard_stale");
        assert!(stale.detail.contains("confirmation"));
        let stale_unconfirmed = verify_close_authorization(
            &store,
            CloseAuthorization::Unconfirmed {
                guard_revision: Some(base),
            },
        )
        .expect_err("a no-prompt close bound to a stale snapshot is rejected too");
        assert_eq!(stale_unconfirmed.code, "session_guard_stale");
        assert!(verify_close_authorization(
            &store,
            CloseAuthorization::Confirmed {
                guard_revision: after_work
            }
        )
        .is_ok());

        // Work finishing also moves the revision: the caller re-reads and confirms the fresh state.
        store.end_activity(lease);
        let stale_after_finish = verify_close_authorization(
            &store,
            CloseAuthorization::Confirmed {
                guard_revision: after_work,
            },
        )
        .expect_err("a snapshot whose work set changed is stale");
        assert_eq!(stale_after_finish.code, "session_guard_stale");

        // Unbound legacy closes still carry the independent active-work safety check.
        assert!(verify_close_authorization(
            &store,
            CloseAuthorization::Unconfirmed {
                guard_revision: None
            }
        )
        .is_ok());
    }

    #[test]
    fn stop_confirmation_requires_a_token_and_clean_exit_can_bind_one() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        create_exit_root(&mut store, &id);
        let revision = store.guard_revision();

        let missing = close_authorization_for_disconnect(true, None)
            .expect_err("stop authorization without a snapshot token is rejected");
        assert_eq!(missing.code, "session_guard_stale");
        assert!(matches!(
            close_authorization_for_disconnect(true, Some(revision)).unwrap(),
            CloseAuthorization::Confirmed {
                guard_revision
            } if guard_revision == revision
        ));
        assert!(matches!(
            close_authorization_for_disconnect(false, Some(revision)).unwrap(),
            CloseAuthorization::Unconfirmed {
                guard_revision: Some(_)
            }
        ));

        assert!(verify_exit_guard_snapshot(&store, true, None).is_err());
        assert!(verify_exit_guard_snapshot(&store, true, Some(revision)).is_ok());
        assert!(verify_exit_guard_snapshot(&store, false, Some(revision)).is_ok());
        assert!(verify_exit_guard_snapshot(&store, false, None).is_ok());
        // Any guard-visible change invalidates both confirmed and clean snapshots.
        let lease = store
            .begin_activity(&id, "journald", None, None, None)
            .unwrap();
        let stale = verify_exit_guard_snapshot(&store, true, Some(revision)).unwrap_err();
        assert_eq!(stale.code, "session_guard_stale");
        assert!(verify_exit_guard_snapshot(&store, false, Some(revision)).is_err());
        store.end_activity(lease);
    }

    #[test]
    fn transfer_join_timeout_stays_pending_and_succeeds_only_after_retry_completes() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        create_exit_root(&mut store, &id);
        let identity = store.runtime_identity(&id).unwrap();
        store.reserve_inline_transfer(&id, "exit-transfer").unwrap();

        let transfer_runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("transfer test runtime");
        let task = transfer_runtime.spawn(std::future::pending::<()>());
        let abort = task.abort_handle();
        store
            .get_session_mut(&id)
            .unwrap()
            .transfer_tasks
            .push(task);

        let outcome = store.shutdown_all_sessions();
        assert_eq!(outcome.closed_roots, 1);
        let mut cleanups = outcome.cleanups;
        assert_eq!(cleanups.len(), 1);
        let mut cleanup = cleanups.remove(0);
        cleanup.set_transfer_join_timeout(std::time::Duration::from_millis(30));

        // First attempt: the never-ending transfer times out. That is a cleanup FAILURE, not Ok,
        // and the handle must remain owned instead of being detached by dropping it.
        let mut pending = vec![PendingExitCleanup::new(cleanup)];
        let first = tauri::async_runtime::block_on(finish_shutdown_cleanups(
            &mut pending,
            ShutdownAllOutcome {
                closed_roots: 1,
                cleanups: Vec::new(),
                failed: Vec::new(),
            },
        ));
        assert_eq!(first.closed_roots, 1);
        assert_eq!(
            first.failed.len(),
            1,
            "timeout must be reported as a failure"
        );
        assert_eq!(first.failed[0].session_id, id);
        assert!(
            first.failed[0].message.contains("join 超时"),
            "failure names the transfer join timeout: {}",
            first.failed[0].message
        );
        assert_eq!(pending.len(), 1, "unfinished cleanup stays pending");
        assert_eq!(pending[0].attempts(), 1);

        // Keep it in the store between calls and verify the closed root is still visible as having
        // unfinished work in the authoritative guard summary.
        store.restore_pending_exit_cleanups(pending);
        assert_eq!(store.pending_exit_cleanup_count(), 1);
        let lingering = store.runtime_guard_summary();
        assert_eq!(lingering.roots.len(), 1);
        assert_eq!(lingering.roots[0].state, "disconnected");
        assert_eq!(lingering.roots[0].pending_transfer_count, 1);

        // Let the transfer actually end, release its scheduler reservation like the orchestrator
        // guard does, and retry through the next exit call. Only now is cleanup a success.
        abort.abort();
        store.transfer_done(&identity, Some("exit-transfer"));
        let mut pending = store.take_pending_exit_cleanups();
        let second =
            tauri::async_runtime::block_on(finish_shutdown_cleanups(&mut pending, empty_outcome()));
        assert_eq!(
            second,
            ShutdownAllResult {
                closed_roots: 0,
                failed: Vec::new(),
            }
        );
        assert!(
            pending.is_empty(),
            "completed cleanup is removed from pending"
        );
        store.restore_pending_exit_cleanups(pending);
        assert_eq!(store.pending_exit_cleanup_count(), 0);
        assert!(store.runtime_guard_summary().roots.is_empty());
        transfer_runtime.shutdown_background();
    }
}
