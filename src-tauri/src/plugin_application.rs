//! Application-layer plugin contributions.
//!
//! Kernel contracts deliberately stay unaware of credentials, UI commands, and other host services.
//! This module defines the small host-application extension points that need those services while
//! still being registered through the canonical `PluginRuntime`.

use chrono::Local;
use serde::Deserialize;
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::app_error::{AppError, PERMISSION_DENIED};
use crate::kernel::log_engine::{try_send_session_log, DataDirection, DataLogEntry, LogEntry};
use crate::kernel::session_library::SessionDetail;
use crate::kernel::session_store::{SessionCreateOptions, SessionState, SessionStore};
use crate::security::credential_store::CredentialStore;
use crate::session::{DisconnectInfo, RuntimeIdentity, SessionDataPlane, SessionError, SessionIo};
use crate::transport::{DataPlaneRuntime, TransportErrorKind};
use crate::AppState;

pub(crate) struct SessionConfigServices<'a> {
    pub credential_store: &'a CredentialStore,
    /// Committed asset row when editing an existing asset. Plugins derive old credential
    /// references and compare the target/auth scope against this authoritative snapshot, never
    /// against caller-supplied draft fields.
    pub previous: Option<&'a SessionDetail>,
}

/// Credential side of an asset write: stage new material before the database commit, retire old
/// references only after commit, and remove staged material if the database write fails.
type StageCredential = Box<dyn FnOnce(&CredentialStore) -> Result<(), String> + Send>;
type CommitCredential =
    Box<dyn FnOnce(&CredentialStore, &Mutex<SessionStore>) -> Result<(), String> + Send>;
type AbortCredential = Box<dyn FnOnce(&CredentialStore) + Send>;

/// Plugin-prepared credential work for one library write.
#[derive(Default)]
pub(crate) struct PreparedSessionConfig {
    stage: Option<StageCredential>,
    commit: Option<CommitCredential>,
    abort: Option<AbortCredential>,
}

impl PreparedSessionConfig {
    pub(crate) fn unchanged() -> Self {
        Self::default()
    }

    pub(crate) fn staged<S, C, A>(stage: S, commit: C, abort: A) -> Self
    where
        S: FnOnce(&CredentialStore) -> Result<(), String> + Send + 'static,
        C: FnOnce(&CredentialStore, &Mutex<SessionStore>) -> Result<(), String> + Send + 'static,
        A: FnOnce(&CredentialStore) + Send + 'static,
    {
        Self {
            stage: Some(Box::new(stage)),
            commit: Some(Box::new(commit)),
            abort: Some(Box::new(abort)),
        }
    }

    /// Write staged credentials before the library transaction. On error the caller must still
    /// invoke [`abort`](Self::abort) to remove any partially written material.
    pub(crate) fn stage(&mut self, credential_store: &CredentialStore) -> Result<(), String> {
        match self.stage.take() {
            Some(stage) => stage(credential_store),
            None => Ok(()),
        }
    }

    /// Retire old credential references after the library transaction committed. Failures are
    /// cleanup warnings (orphans are swept later); they must never roll back or fail the write.
    pub(crate) fn commit(
        self,
        credential_store: &CredentialStore,
        session_store: &Mutex<SessionStore>,
    ) -> Result<(), String> {
        match self.commit {
            Some(commit) => commit(credential_store, session_store),
            None => Ok(()),
        }
    }

    /// Remove staged new material after a failed library write. Best effort: leftovers are
    /// discovered by the startup orphan sweep.
    pub(crate) fn abort(self, credential_store: &CredentialStore) {
        if let Some(abort) = self.abort {
            abort(credential_store);
        }
    }
}

pub(crate) type ValidateSessionConfig = fn(&Value) -> Result<(), String>;
pub(crate) type ValidateSessionDefinition = fn(&Value) -> Result<(), String>;
pub(crate) type PrepareSessionConfig = fn(
    services: &SessionConfigServices<'_>,
    session_id: &str,
    params: &mut Value,
) -> Result<PreparedSessionConfig, String>;
pub(crate) type DefaultSessionName = fn(&Value, &str) -> Result<String, String>;
pub(crate) type DeleteSessionConfig = fn(&CredentialStore, &SessionDetail) -> Result<(), String>;
pub(crate) type ProjectSessionAsset = fn(&Value, &Value) -> Result<ProjectedSessionAsset, String>;

/// The explicitly declared reusable projection of an asset for copy, template and exchange.
/// Credential references/secrets must never appear here; the host never copies raw fields.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ProjectedSessionAsset {
    pub params: Value,
    pub definition: Value,
}

#[derive(Clone, Copy)]
pub(crate) struct SessionConfigHandler {
    pub validate: Option<ValidateSessionConfig>,
    pub validate_definition: Option<ValidateSessionDefinition>,
    pub prepare: PrepareSessionConfig,
    pub default_name: Option<DefaultSessionName>,
    pub project_asset: Option<ProjectSessionAsset>,
    pub delete: Option<DeleteSessionConfig>,
}

pub(crate) fn unchanged_session_config(
    _services: &SessionConfigServices<'_>,
    _session_id: &str,
    _params: &mut Value,
) -> Result<PreparedSessionConfig, String> {
    Ok(PreparedSessionConfig::unchanged())
}

/// Definition guard for plugins that do not own an engineering definition.
pub(crate) fn reject_session_definition(definition: &Value) -> Result<(), String> {
    if definition.is_null() {
        Ok(())
    } else {
        Err("this plugin does not store an engineering definition".to_string())
    }
}

/// Reusable projection for plugins whose persisted params contain only non-secret connection
/// configuration and no engineering definition. Such plugins still declare this hook explicitly.
pub(crate) fn project_plain_session_asset(
    params: &Value,
    definition: &Value,
) -> Result<ProjectedSessionAsset, String> {
    if !params.is_object() {
        return Err("session params must be a JSON object".to_string());
    }
    if !definition.is_null() {
        return Err("this plugin does not store an engineering definition".to_string());
    }
    Ok(ProjectedSessionAsset {
        params: params.clone(),
        definition: Value::Null,
    })
}

/// Handler for plugins with only non-secret connection params and no engineering definition.
pub(crate) fn plain_session_config_handler(
    validate: Option<ValidateSessionConfig>,
    default_name: Option<DefaultSessionName>,
) -> SessionConfigHandler {
    SessionConfigHandler {
        validate,
        validate_definition: Some(reject_session_definition),
        prepare: unchanged_session_config,
        default_name,
        project_asset: Some(project_plain_session_asset),
        delete: None,
    }
}

/// The single fail-closed validation rule for a saveable Session asset.
///
/// A plugin must have a registered asset policy. Its declared `validate` callback is the
/// parameter authority; a plugin without one gets only the object-shape check (never a blanket
/// skip). A non-null engineering definition must be accepted by the plugin's declared
/// definition validator. Import preview/apply, create and update all call this rule, so a new
/// save path cannot silently bypass plugin validation or save an unknown plugin id.
pub(crate) fn validate_session_asset(
    plugin_id: &str,
    handler: Option<&SessionConfigHandler>,
    params: &Value,
    definition: &Value,
) -> Result<(), String> {
    let handler = handler
        .ok_or_else(|| format!("plugin '{plugin_id}' does not declare a session asset policy"))?;
    if let Some(validate) = handler.validate {
        validate(params)?;
    } else if !params.is_object() {
        return Err("session params must be a JSON object".to_string());
    }
    if definition.is_null() {
        return Ok(());
    }
    match handler.validate_definition {
        Some(validate) => validate(definition),
        None => Err(format!(
            "plugin '{plugin_id}' does not store an engineering definition"
        )),
    }
}

// ── Session connection application contract ─────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectSessionRequest {
    pub endpoint: String,
    pub params: Value,
    pub name: Option<String>,
    pub plugin_id: String,
    pub transfer_enabled: Option<bool>,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: Option<bool>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub initial_elevated: bool,
    /// Lowest restored Workspace channel slot to create as this connection's first terminal
    /// channel. `None` keeps the historical auto-allocation starting at 0; SSH and Local Shell
    /// use an explicit slot when materializing a restored connection group.
    #[serde(default)]
    pub initial_channel_index: Option<u32>,
    /// Saved Session Library asset this connect originates from. Filled by the command layer from
    /// the persisted asset; it is never the runtime SessionId. `None` means a temporary instance
    /// (or an old caller that does not use the Session Library).
    pub saved_session_id: Option<String>,
    /// When reconnecting an existing runtime instance, reuse the config it captured at connect
    /// instead of applying a newer saved asset configuration. Filled by the command layer.
    #[serde(default)]
    pub preserve_captured: bool,
    /// Captured plugin definition (TRDP workspace / Modbus watch+server model) for this instance.
    #[serde(default)]
    pub definition: Option<Value>,
    /// Revision of `definition` captured at connect; children inherit the root value.
    #[serde(default)]
    pub definition_revision: Option<u64>,
}

pub(crate) type SessionConnectFuture =
    Pin<Box<dyn Future<Output = Result<String, AppError>> + Send + 'static>>;
pub(crate) type SessionConnectHandler =
    fn(AppHandle, ConnectSessionRequest) -> SessionConnectFuture;

/// Wrap an IPC error as an I/O cause so a [`SessionChannelFactory`] implementation, whose trait
/// contract can only return [`SessionError`], can preserve its stable code instead of flattening
/// it into a message string. `session_error_to_app_error` unwraps this cause unchanged.
///
/// [`SessionChannelFactory`]: crate::kernel::plugin_adapter::SessionChannelFactory
pub(crate) fn session_io_error(error: AppError) -> std::io::Error {
    std::io::Error::other(error)
}

fn embedded_app_error(error: &(dyn std::error::Error + 'static)) -> Option<AppError> {
    if let Some(app) = error.downcast_ref::<AppError>() {
        return Some(app.clone());
    }
    if let Some(io) = error.downcast_ref::<std::io::Error>() {
        if let Some(inner) = io.get_ref() {
            if let Some(app) = inner.downcast_ref::<AppError>() {
                return Some(app.clone());
            }
        }
    }
    let mut source = error.source();
    while let Some(cause) = source {
        if let Some(app) = embedded_app_error(cause) {
            return Some(app);
        }
        source = cause.source();
    }
    None
}

/// Convert a plugin `SessionError` crossing the application boundary into the IPC envelope.
///
/// A code-carrying [`AppError`] wrapped with [`session_io_error`] wins over the generic
/// classification; otherwise typed [`SessionError`] variants map to shared session codes and
/// `fallback_code` names the operation that failed (for example `session_channel_open_failed`).
pub(crate) fn session_error_to_app_error(
    error: SessionError,
    fallback_code: &'static str,
) -> AppError {
    if let Some(app) = embedded_app_error(&error) {
        return app;
    }
    let detail = error.to_string();
    match &error {
        SessionError::Timeout => AppError::new("session_timeout", detail),
        SessionError::Transport(transport) => match transport.kind {
            TransportErrorKind::PermissionDenied => AppError::new(PERMISSION_DENIED, detail),
            TransportErrorKind::Timeout => AppError::new("session_timeout", detail),
            TransportErrorKind::Unsupported => AppError::new("session_unsupported", detail),
            TransportErrorKind::Cancelled => AppError::new("session_cancelled", detail),
            TransportErrorKind::DeviceBusy | TransportErrorKind::Busy => {
                AppError::new("session_busy", detail)
            }
            _ => AppError::new(fallback_code, detail),
        },
        SessionError::Io(io) if io.kind() == std::io::ErrorKind::PermissionDenied => {
            AppError::new(PERMISSION_DENIED, detail)
        }
        SessionError::Io(io) if io.kind() == std::io::ErrorKind::TimedOut => {
            AppError::new("session_timeout", detail)
        }
        SessionError::AuthFailed { .. } => AppError::new("session_auth_failed", detail),
        SessionError::CapabilityDenied { .. } => AppError::new("session_capability_denied", detail),
        SessionError::InvalidParameter(_) | SessionError::Config(_) => {
            AppError::new("session_invalid_input", detail)
        }
        SessionError::PluginNotFound(_) => AppError::new("plugin_not_found", detail),
        SessionError::Serialization(_) => AppError::internal(detail),
        _ => AppError::new(fallback_code, detail),
    }
}

/// One publication boundary for plugin-produced connected metadata and Session-owned identity.
/// Publish before releasing the root/child data gate, without holding the store lock across `emit`.
pub(crate) fn publish_session_connected(
    app: &AppHandle,
    identity: &RuntimeIdentity,
    mut payload: Value,
) -> Result<(), AppError> {
    let state = app.state::<AppState>();
    let (plugin_id, saved_session_id) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let owner = store.connected_runtime_owner(identity).ok_or_else(|| {
            AppError::new(
                "session_runtime_changed",
                "session runtime is no longer current; refusing to publish a stale connection",
            )
        })?;
        // Children inherit their root instance's saved-asset binding. The value is published as
        // `null` for temporary instances so the frontend can distinguish "no asset" from a missing
        // field.
        (owner.plugin_id.clone(), owner.saved_session_id.clone())
    };
    let object = payload.as_object_mut().ok_or_else(|| {
        AppError::internal("session-connected event payload must be a JSON object")
    })?;
    object.insert("plugin_id".into(), Value::String(plugin_id));
    object.insert(
        "session_id".into(),
        serde_json::to_value(&identity.session_id)?,
    );
    object.insert(
        "runtime_id".into(),
        serde_json::to_value(identity.runtime_id)?,
    );
    object.insert(
        "saved_session_id".into(),
        serde_json::to_value(saved_session_id)?,
    );
    app.emit("session-connected", payload).map_err(|error| {
        AppError::new(
            "session_event_emit_failed",
            format!("emit session-connected failed: {error}"),
        )
    })?;
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let activation = store.activate_data_plane(identity);
    activation.map_err(|error| AppError::new("session_runtime_changed", error))
}

/// Match and clone a plugin-owned runtime atomically with the SessionStore identity check.
/// Resolve never performs I/O; work after this boundary uses only the captured instance.
pub(crate) fn capture_session_runtime<T>(
    state: &AppState,
    identity: &RuntimeIdentity,
    resolve: impl FnOnce() -> Option<Arc<T>>,
) -> Result<Arc<T>, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    if !store.runtime_is_connected(identity) {
        return Err(AppError::new(
            "session_runtime_changed",
            "session runtime is no longer current; refusing to operate on a stale connection",
        ));
    }
    resolve().ok_or_else(|| {
        AppError::new(
            "session_runtime_unavailable",
            "plugin runtime was not registered for the connected session",
        )
    })
}

/// 创建共享 on_data 回调（DataBatcher + 日志记录）。
///
/// DataBatcher 的所有权被移入回调闭包（通过 `batcher.push()` 消费数据），
/// 因此只返回 `Box<dyn Fn>`；`DataBatcher::Drop` 在会话断开时自动 flush + 清理。
/// 展示链路不丢字节：队列满时 push 阻塞该会话的接收 pump，而不是丢弃显示块；
/// 持续堵住超过订阅队列容量时订阅者被摘除，表现为该会话显式断开（见
/// `kernel::data_batcher`）。虚拟串口不经过 UI 回调旁路，而是直接订阅 DataPlane。
pub(crate) fn create_on_data_callback(
    app: &AppHandle,
    log_tx: std::sync::mpsc::SyncSender<LogEntry>,
    data_mode: String,
    encoding: String,
) -> Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send> {
    let app_clone = app.clone();
    let batcher = crate::kernel::data_batcher::DataBatcher::new(move |batched| {
        let _ = app_clone.emit(
            "session-data",
            serde_json::json!({
                "session_id": batched.identity.session_id,
                "runtime_id": batched.identity.runtime_id,
                "data_b64": batched.data_b64,
            }),
        );
    });

    Box::new(move |identity, data| {
        let data_for_log = if crate::kernel::log_engine::session_log_is_active(&identity.session_id)
        {
            Some(data.clone())
        } else {
            None
        };
        batcher.push(identity.clone(), data);
        if let Some(payload) = data_for_log {
            try_send_session_log(
                &log_tx,
                DataLogEntry {
                    session_id: identity.session_id,
                    direction: DataDirection::RX,
                    stream: None,
                    data_mode: data_mode.clone(),
                    encoding: encoding.clone(),
                    payload,
                    timestamp: Local::now(),
                },
            );
        }
    })
}

/// 简单根终端会话的共享连接流程。
///
/// Serial 的虚拟端口、SSH 与 Local Shell 的多终端容器需要专属 orchestration；
/// 当前由 Telnet 复用这里的日志、SessionStore 和事件语义。
pub(crate) fn connect_simple_terminal_session(
    app: AppHandle,
    state: &State<'_, AppState>,
    request: ConnectSessionRequest,
    plugin_id: &'static str,
    display_name: &'static str,
    default_send_bar_enabled: bool,
    conn: crate::kernel::plugin_adapter::ProtocolConnection,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        params,
        name,
        send_bar_enabled,
        session_id,
        ..
    } = request;
    let session_name = name.unwrap_or_else(|| format!("{display_name} {endpoint}"));
    let log_tx = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?
        .sender();
    let data_mode = params
        .get("data_mode")
        .and_then(Value::as_str)
        .unwrap_or("text")
        .to_string();
    let encoding = params
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("utf-8")
        .to_string();
    let on_data = create_on_data_callback(&app, log_tx, data_mode, encoding);

    let app_disconnect = app.clone();
    let on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send> =
        Box::new(move |identity, info| {
            let app_state: State<'_, AppState> = app_disconnect.state();
            let cleanup = app_state
                .session_store
                .lock()
                .ok()
                .and_then(|mut store| store.mark_disconnected(&identity));
            let Some(cleanup) = cleanup else {
                return;
            };
            cleanup.schedule();
            let _ = app_disconnect.emit(
                "session-disconnected",
                serde_json::json!({
                    "session_id": identity.session_id,
                    "runtime_id": identity.runtime_id,
                    "reason": info.reason,
                    "disconnect_info": info,
                }),
            );
        });

    let send_bar_enabled = send_bar_enabled.unwrap_or(default_send_bar_enabled);
    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_session(
                SessionCreateOptions {
                    name: session_name.clone(),
                    plugin_id: plugin_id.into(),
                    endpoint: endpoint.clone(),
                    params,
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled,
                    id_override: session_id,
                },
                conn,
                on_data,
                on_disconnect,
                app.clone(),
            )
            .map_err(|error| AppError::new("session_create_failed", error))?
    };
    let session_id = runtime_identity.session_id.clone();

    let (actual_name, actual_params, connected_at) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .get_session(&session_id)
            .map(|handle| {
                (
                    handle.name.clone(),
                    handle.params.clone(),
                    handle.connected_at,
                )
            })
            .unwrap_or((session_name, Value::Null, None))
    };
    log::info!("{display_name} session connected: {actual_name} @ {endpoint}");
    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "endpoint": endpoint,
            "name": actual_name,
            "params": actual_params,
            "connected_at": connected_at,
            "transfer_enabled": false,
            "send_bar_enabled": send_bar_enabled,
        }),
    )?;
    Ok(session_id)
}

use crate::kernel::session_store::MAX_ACTIVE_TERMINAL_CHANNELS;

fn used_channel_slots(handle: &crate::kernel::session_store::ActiveSessionHandle) -> Vec<u32> {
    handle
        .sub_connections
        .iter()
        .map(|child| child.channel_index)
        .collect()
}

/// Resolve the logical channel slot of a new terminal child.
///
/// - `Some(slot)` is a Workspace-owned saved slot: it is rejected when another child (including
///   a disconnected retained channel that has not been removed yet) already occupies it.
/// - `None` allocates monotonically from `next_child_index`.
///
/// In both cases the returned `next_child_index` is strictly above every used slot so a later
/// auto-allocated channel can never collide with a restored gap such as `[2, 5]`.
pub(crate) fn resolve_terminal_channel_slot(
    requested_channel_index: Option<u32>,
    next_child_index: u32,
    used_slots: &[u32],
) -> Result<(u32, u32), AppError> {
    use crate::kernel::session_store::{allocate_terminal_channel_slot, TerminalChannelSlotError};
    match allocate_terminal_channel_slot(requested_channel_index, next_child_index, used_slots) {
        Ok(resolved) => Ok(resolved),
        Err(TerminalChannelSlotError::Duplicate(slot)) => Err(AppError::new(
            "session_channel_open_failed",
            format!("terminal channel slot {slot} is already in use"),
        )
        .param("channel_index", slot.to_string())),
        Err(TerminalChannelSlotError::Exhausted) => Err(AppError::new(
            "session_channel_open_failed",
            "terminal channel slot space is exhausted",
        )),
    }
}

/// 在父配置上注册一个协议无关的终端子会话。
///
/// 供 [`connect_session_ssh`]（channel-0）和 [`open_channel`]（channel-1+）共用。
/// 所有配置均从父 [`ActiveSessionHandle`] 统一读取，确保所有通道行为完全一致。
/// 通道名称按 `channel_index + 1` 生成为 `"Channel N"`。
///
/// `channel_index` 是 Workspace 拥有的逻辑槽位：恢复连接组时按保存的
/// channelIndex 显式创建；`None` 才从父会话的 `next_child_index` 顺序分配。
/// 显式槽位不得与现有子通道冲突，且分配后 `next_child_index` 必须高于所有已用槽位，
/// 使之后新建的通道落在恢复出的空洞之上。重复槽位由第一次 Store 锁校验快速拒绝，
/// 提交时再次校验以覆盖并发创建。
pub(crate) async fn create_terminal_sub_channel(
    app: &tauri::AppHandle,
    app_state: &AppState,
    parent_identity: &RuntimeIdentity,
    runtime: DataPlaneRuntime,
    elevated: bool,
    announce_connected: bool,
    channel_index: Option<u32>,
) -> Result<String, AppError> {
    let parent_id = parent_identity.session_id.as_str();
    let (endpoint, params, data_mode, encoding, send_bar_enabled_val) = {
        let mut store = app_state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session_mut(parent_id).ok_or_else(|| {
            AppError::new(
                "session_not_found",
                format!("parent session {parent_id} does not exist"),
            )
        })?;
        if handle.state != SessionState::Connected
            || handle.runtime_id != parent_identity.runtime_id
        {
            return Err(AppError::new(
                "session_not_connected",
                "parent session is disconnected or its runtime changed; cannot create a child channel",
            ));
        }
        let active_children = handle
            .sub_connections
            .iter()
            .filter(|child| child.state != SessionState::Disconnected)
            .count();
        if active_children >= MAX_ACTIVE_TERMINAL_CHANNELS {
            return Err(AppError::new(
                "session_channel_limit_reached",
                "parent session already has the maximum of 32 active terminal channels",
            )
            .param("max_channels", "32"));
        }
        if let Some(requested) = channel_index {
            let used_slots = used_channel_slots(handle);
            resolve_terminal_channel_slot(Some(requested), handle.next_child_index, &used_slots)?;
        }
        (
            handle.endpoint.clone(),
            handle.params.clone(),
            handle
                .params
                .get("data_mode")
                .and_then(Value::as_str)
                .unwrap_or("text")
                .to_string(),
            handle
                .params
                .get("encoding")
                .and_then(Value::as_str)
                .unwrap_or("utf-8")
                .to_string(),
            handle.send_bar_enabled,
        )
    };

    let channel_id = uuid::Uuid::new_v4().to_string();
    let child_identity = parent_identity.for_session(channel_id.clone());
    let log_tx = app_state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?
        .sender();
    let on_data = create_on_data_callback(app, log_tx, data_mode, encoding.clone());

    let app_disconnect = app.clone();
    let pid = parent_id.to_string();
    let parent_for_disconnect = parent_identity.clone();
    let on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send> =
        Box::new(move |identity, info| {
            let channel_id = identity.session_id;
            let (parent_disconnected, retain_history) = {
                if let Ok(mut store) = app_disconnect.state::<AppState>().session_store.lock() {
                    if !store.mark_sub_disconnected(
                        &parent_for_disconnect,
                        &channel_id,
                        info.retain_terminal,
                    ) {
                        return;
                    }
                    let (no_live_children, has_other_history) = store
                        .get_session(&pid)
                        .map(|handle| {
                            let no_live = handle.channel_factory.is_some()
                                && handle
                                    .sub_connections
                                    .iter()
                                    .all(|child| child.state == SessionState::Disconnected);
                            let history = handle.sub_connections.iter().any(|child| {
                                child.id != channel_id
                                    && child.state == SessionState::Disconnected
                                    && child.retain_terminal
                            });
                            (no_live, history)
                        })
                        .unwrap_or((false, false));
                    let retain = info.retain_terminal || has_other_history;
                    // D22: the last terminal closing is not the same as every real user leaving.
                    // Keep the root connected while registered active work (or another live child)
                    // still needs it; the explicit disconnect/exit path remains the only way to
                    // stop that work through confirmation.
                    let can_close_root = no_live_children
                        && store
                            .last_terminal_close_blockers(&parent_for_disconnect)
                            .is_ok_and(|blockers| blockers.is_none());
                    if can_close_root {
                        let _ = store
                            .close_if_current(&parent_for_disconnect)
                            .map(|cleanup| cleanup.schedule());
                        if !retain {
                            store.reset_child_counter(&pid);
                        }
                    }
                    (can_close_root, retain)
                } else {
                    (false, info.retain_terminal)
                }
            };
            let _ = app_disconnect.emit(
                "channel-closed",
                serde_json::json!({
                    "channel_id": channel_id,
                    "runtime_id": identity.runtime_id,
                    "parent_id": pid,
                    "disconnect_info": &info,
                }),
            );
            if parent_disconnected {
                let parent_info = if retain_history {
                    DisconnectInfo::remote_eof("所有活动终端已关闭")
                } else {
                    info.clone()
                };
                let _ = app_disconnect.emit(
                    "session-disconnected",
                    serde_json::json!({
                        "session_id": pid,
                        "runtime_id": parent_for_disconnect.runtime_id,
                        "reason": &parent_info.reason,
                        "disconnect_info": &parent_info,
                    }),
                );
            }
        });

    let io = Arc::new(SessionIo::new(Some(runtime.handle.clone()), None, encoding));
    let data_plane =
        SessionDataPlane::attach_paused(runtime, child_identity.clone(), on_data, on_disconnect)
            .map_err(|error| AppError::new("session_channel_open_failed", error.to_string()))?;
    let stats_cancel_flag = Arc::new(AtomicBool::new(false));
    let connected_at = Some(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    );
    SessionStore::spawn_stats_collector(
        app.clone(),
        child_identity.clone(),
        io.clone(),
        connected_at,
        stats_cancel_flag.clone(),
    );

    let mut sub = crate::kernel::session_store::SubConnection::new(
        channel_id.clone(),
        String::new(),
        data_plane,
        io,
        0,
        elevated,
    );
    sub.connected_at = connected_at;
    sub.stats_cancel_flag = Some(stats_cancel_flag);
    // Admission, slot allocation, append and guard-revision advance happen in one SessionStore
    // critical section. A confirmed disconnect/exit marks the root draining under that same lock,
    // so this child is rejected instead of appearing after the user's confirmed snapshot.
    let admission = {
        let mut store = app_state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        match store.admit_terminal_sub_connection(parent_identity, sub, channel_index) {
            Ok(admission) => admission,
            Err(error) => {
                drop(store);
                if let Some(flag) = &error.sub.stats_cancel_flag {
                    flag.store(true, Ordering::SeqCst);
                }
                let mut app_error = AppError::new(error.code, error.message);
                if let Some((key, value)) = error.param {
                    app_error = app_error.param(key, value);
                }
                drop(error.sub);
                return Err(app_error);
            }
        }
    };
    let actual_index = admission.channel_index;
    let channel_name = admission.name;

    if announce_connected {
        crate::plugin_application::publish_session_connected(
            app,
            &child_identity,
            serde_json::json!({
                "endpoint": endpoint,
                "name": channel_name,
                "params": params,
                "connected_at": connected_at,
                "transfer_enabled": false,
                "send_bar_enabled": send_bar_enabled_val,
                "parent_id": parent_id,
                "channel_index": actual_index,
                "elevated": elevated,
            }),
        )?;
    }
    Ok(channel_id)
}

pub(crate) fn terminal_sub_channel_connected_payload(
    app_state: &AppState,
    parent_id: &str,
    channel_id: &str,
) -> Result<serde_json::Value, AppError> {
    let (
        endpoint,
        params,
        send_bar_enabled,
        channel_name,
        connected_at,
        channel_index,
        elevated,
        saved_session_id,
    ) = {
        let store = app_state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let parent = store.get_session(parent_id).ok_or_else(|| {
            AppError::new(
                "session_not_found",
                format!("parent session {parent_id} closed before the connection completed"),
            )
        })?;
        if parent.state != SessionState::Connected {
            return Err(AppError::new(
                "session_not_connected",
                "parent session disconnected before the connection completed",
            ));
        }
        let child = parent
            .sub_connections
            .iter()
            .find(|child| child.id == channel_id && child.state == SessionState::Connected)
            .ok_or_else(|| {
                AppError::new(
                    "session_not_found",
                    format!("terminal child {channel_id} closed before the connection completed"),
                )
            })?;
        (
            parent.endpoint.clone(),
            parent.params.clone(),
            parent.send_bar_enabled,
            child.name.clone(),
            child.connected_at,
            child.channel_index,
            child.elevated,
            parent.saved_session_id.clone(),
        )
    };

    Ok(serde_json::json!({
        "endpoint": endpoint,
        "name": channel_name,
        "params": params,
        "connected_at": connected_at,
        "transfer_enabled": false,
        "send_bar_enabled": send_bar_enabled,
        "parent_id": parent_id,
        "channel_index": channel_index,
        "elevated": elevated,
        "saved_session_id": saved_session_id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coded_channel_factory_errors_survive_the_session_error_boundary() {
        let coded = AppError::new(
            "localshell_uac_cancelled",
            "user cancelled the UAC elevation prompt",
        )
        .param("reason", "cancelled");
        let error = SessionError::Io(session_io_error(coded.clone()));
        assert_eq!(
            session_error_to_app_error(error, "session_channel_open_failed"),
            coded
        );
    }

    #[test]
    fn typed_session_errors_map_to_shared_codes() {
        let timeout =
            session_error_to_app_error(SessionError::Timeout, "session_channel_open_failed");
        assert_eq!(timeout.code, "session_timeout");

        let permission = session_error_to_app_error(
            SessionError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "denied",
            )),
            "session_channel_open_failed",
        );
        assert_eq!(permission.code, PERMISSION_DENIED);

        let capability = session_error_to_app_error(
            SessionError::CapabilityDenied {
                capability: "elevated_shell".into(),
            },
            "session_channel_open_failed",
        );
        assert_eq!(capability.code, "session_capability_denied");
        assert!(capability.detail.contains("elevated_shell"));

        let fallback = session_error_to_app_error(
            SessionError::Other("backend fault".into()),
            "session_channel_open_failed",
        );
        assert_eq!(fallback.code, "session_channel_open_failed");
        assert_eq!(fallback.detail, "backend fault");
    }

    #[test]
    fn connect_request_defaults_runtime_source_fields() {
        let request: ConnectSessionRequest = serde_json::from_value(serde_json::json!({
            "endpoint": "127.0.0.1:22",
            "params": {},
            "pluginId": "ssh"
        }))
        .expect("minimal connect request remains valid");
        assert!(request.session_id.is_none());
        assert!(request.saved_session_id.is_none());
        assert!(!request.preserve_captured);
        assert!(request.definition.is_none());
        assert!(request.definition_revision.is_none());
        assert!(request.initial_channel_index.is_none());

        let bound: ConnectSessionRequest = serde_json::from_value(serde_json::json!({
            "endpoint": "127.0.0.1:22",
            "params": {},
            "pluginId": "ssh",
            "initialChannelIndex": 2,
            "savedSessionId": "saved-asset-a",
            "preserveCaptured": true,
            "definition": { "format": "tauterm-trdp-workspace/v2" },
            "definitionRevision": 9
        }))
        .expect("saved-asset connect request");
        assert_eq!(bound.saved_session_id.as_deref(), Some("saved-asset-a"));
        assert!(bound.preserve_captured);
        assert_eq!(
            bound
                .definition
                .as_ref()
                .and_then(|value| value.get("format")),
            Some(&serde_json::json!("tauterm-trdp-workspace/v2"))
        );
        assert_eq!(bound.definition_revision, Some(9));
        assert_eq!(
            bound.initial_channel_index,
            Some(2),
            "restored group connects carry the lowest saved Workspace channel slot"
        );
    }

    #[test]
    fn channel_slot_allocation_is_monotonic_and_honors_explicit_slots() {
        // Fresh/auto allocation keeps the historical sequence from next_child_index.
        assert_eq!(resolve_terminal_channel_slot(None, 0, &[]).unwrap(), (0, 1));
        assert_eq!(
            resolve_terminal_channel_slot(None, 3, &[2, 0, 1]).unwrap(),
            (3, 4)
        );

        // Workspace-owned slots may be restored with gaps; the counter advances past every
        // used slot so the next auto channel never reuses 3 or 5.
        assert_eq!(
            resolve_terminal_channel_slot(Some(2), 0, &[]).unwrap(),
            (2, 3)
        );
        assert_eq!(
            resolve_terminal_channel_slot(Some(5), 3, &[2]).unwrap(),
            (5, 6)
        );
        assert_eq!(
            resolve_terminal_channel_slot(Some(2), 6, &[5]).unwrap(),
            (2, 6),
            "an explicit lower saved slot keeps a higher high-water counter"
        );
        assert_eq!(
            resolve_terminal_channel_slot(None, 1, &[5, 2]).unwrap(),
            (6, 7),
            "auto allocation never collides with an out-of-order existing slot"
        );
        assert_eq!(
            resolve_terminal_channel_slot(None, 0, &[0, 2]).unwrap(),
            (3, 4),
            "a lagging counter advances above every used slot instead of filling a gap"
        );
    }

    #[test]
    fn explicit_channel_slot_conflicts_are_rejected() {
        let duplicate = resolve_terminal_channel_slot(Some(2), 3, &[0, 2]).unwrap_err();
        assert_eq!(duplicate.code, "session_channel_open_failed");
        assert!(duplicate.detail.contains("slot 2"));
        assert_eq!(
            duplicate.params.get("channel_index").map(String::as_str),
            Some("2")
        );

        let exhausted = resolve_terminal_channel_slot(Some(u32::MAX), 0, &[]).unwrap_err();
        assert_eq!(exhausted.code, "session_channel_open_failed");
        assert!(exhausted.detail.contains("exhausted"));

        let auto_exhausted =
            resolve_terminal_channel_slot(None, u32::MAX, &[u32::MAX - 1]).unwrap_err();
        assert_eq!(auto_exhausted.code, "session_channel_open_failed");
    }

    #[test]
    fn session_asset_validation_is_fail_closed_and_shared() {
        let params = serde_json::json!({ "host": "example" });
        let rejection = validate_session_asset("missing", None, &params, &Value::Null)
            .expect_err("an unregistered plugin policy must not fall through");
        assert!(rejection.contains("does not declare a session asset policy"));

        let plain = plain_session_config_handler(None, None);
        validate_session_asset("plain", Some(&plain), &params, &Value::Null)
            .expect("object params are accepted without a custom validator");
        let shape = validate_session_asset(
            "plain",
            Some(&plain),
            &serde_json::json!("not-an-object"),
            &Value::Null,
        )
        .expect_err("the no-validator fallback is still fail-closed on shape");
        assert!(shape.contains("JSON object"));
        assert!(validate_session_asset(
            "plain",
            Some(&plain),
            &params,
            &serde_json::json!({ "unexpected": true })
        )
        .is_err());

        fn reject_params(_: &Value) -> Result<(), String> {
            Err("host is invalid".to_string())
        }
        fn accept_definition(_: &Value) -> Result<(), String> {
            Ok(())
        }
        let strict = SessionConfigHandler {
            validate: Some(reject_params),
            validate_definition: Some(reject_session_definition),
            prepare: unchanged_session_config,
            default_name: None,
            project_asset: Some(project_plain_session_asset),
            delete: None,
        };
        let invalid = validate_session_asset("strict", Some(&strict), &params, &Value::Null)
            .expect_err("declared validator owns parameter semantics");
        assert_eq!(invalid, "host is invalid");
        let definition_only = SessionConfigHandler {
            validate: None,
            validate_definition: Some(accept_definition),
            prepare: unchanged_session_config,
            default_name: None,
            project_asset: Some(project_plain_session_asset),
            delete: None,
        };
        validate_session_asset(
            "definition-only",
            Some(&definition_only),
            &params,
            &serde_json::json!({ "definition": 1 }),
        )
        .expect("declared definition validator is honored");
    }
}
