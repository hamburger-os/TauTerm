//! Tauri 命令处理模块
//!
//! 所有面向前端的 Tauri 命令。
//! 通过协议 Adapter + SessionStore + DataPlane/SessionIo 架构管理会话。

pub(crate) mod config;
pub(crate) mod files;
pub(crate) mod platform;

use crate::app_error::AppError;
use crate::kernel::log_engine::{
    try_send_system_event, LogConfigResponse, LogConfigUpdate, LogEntry, LogHealth, LogStatus,
};
use crate::kernel::plugin_adapter::{ChannelOpenMode, PluginId, TransferProtocolType};
use crate::kernel::script_engine::codegen::{hex_to_bytes, interpret_escape_sequences};
use crate::kernel::script_engine::sandbox::create_sandboxed_lua;
use crate::kernel::session_store::{SessionState, SessionStore};
use crate::plugin_application::{
    ConnectSessionRequest, SessionConfigHandler, SessionConfigServices, SessionConnectHandler,
};
use crate::security::credential_store::CredentialStoreError;
use crate::session::{DisconnectInfo, RuntimeId, RuntimeIdentity};
use crate::AppState;
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedSessionInfo {
    pub id: String,
    pub name: String,
    pub connection_type: String,
    pub endpoint: String,
    pub params: Value,
    pub timestamp: u64,
    pub plugin_id: String,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSessionConfigRequest {
    pub endpoint: String,
    pub params: Value,
    pub name: Option<String>,
    pub plugin_id: String,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub session_id: Option<String>,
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
    let plugin_id = parse_plugin_id(&request.plugin_id)?;
    let handler = state
        .plugins
        .contribution::<SessionConnectHandler>(&plugin_id)
        .ok_or_else(|| {
            AppError::new(
                "plugin_connector_unavailable",
                format!("plugin '{plugin_id}' has no registered Session connect handler"),
            )
            .param("plugin_id", plugin_id.to_string())
        })?;

    (handler.as_ref())(app, request).await
}
// ── 命令：会话断开 ──────────────────────────────────

#[tauri::command]
pub async fn disconnect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
) -> Result<crate::session::RuntimeIdentity, AppError> {
    let (session_name, plugin_id, identity, cleanup) = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?;
        let snapshot = (handle.name.clone(), handle.plugin_id.clone());
        let identity = crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        };
        let cleanup = store.close_if_current(&identity).map_err(|error| {
            if store.matches_runtime(&identity) {
                AppError::new("session_close_failed", error)
            } else {
                AppError::new(
                    "session_runtime_changed",
                    "session runtime has changed; refusing to close a stale connection",
                )
            }
        })?;
        let identity = cleanup.identity().clone();
        store.reset_child_counter(&session_id);
        (snapshot.0, snapshot.1, identity, cleanup)
    };
    let cleanup_result = cleanup.finish().await;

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
    cleanup_result.map_err(|error| AppError::new("session_cleanup_failed", error))?;
    Ok(identity)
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

/// 重命名会话
#[tauri::command]
pub async fn rename_session(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    new_name: String,
) -> Result<(), AppError> {
    SessionStore::rename_config_on_disk_transactional(&app, &session_id, &new_name, || {
        let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
        if store.get_session(&session_id).is_some() {
            store.rename_session(&session_id, &new_name)?;
        }
        Ok(())
    })
    .map_err(|error| AppError::new("session_rename_failed", error))?;

    let _ = app.emit(
        "session-renamed",
        serde_json::json!({
            "session_id": session_id,
            "name": new_name,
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
                });
            }
        }
    }
    Ok(tabs)
}

// ── SSH 子通道创建（共享逻辑）───────────────────────
// ── 多终端通道命令 ─────────────────────────────────

/// 在支持子终端工厂的父会话上打开新的终端 channel。
#[tauri::command]
pub async fn open_channel(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    elevated: Option<bool>,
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
        if handle.state != SessionState::Connected || handle.runtime_id != runtime_id {
            return Err(AppError::new(
                "session_not_connected",
                "parent session is not connected to the requested runtime",
            ));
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
    )
    .await?;

    log::info!("子终端已打开: {} (parent: {})", channel_id, session_id);
    Ok(channel_id)
}

// ── 会话持久化命令 ─────────────────────────────────

#[tauri::command]
pub async fn load_sessions(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<SavedSessionInfo>, AppError> {
    let path = SessionStore::sessions_file_path(&app)
        .map_err(|error| AppError::new("session_load_failed", error))?;
    let mut saved = SessionStore::load_from_disk(&path)
        .map_err(|error| AppError::new("session_load_failed", error))?;
    let mut changed = false;
    for session in &mut saved {
        if let Some(handler) = state
            .plugins
            .contribution_by_str::<SessionConfigHandler>(&session.plugin_id)
        {
            if let Some(sanitize) = handler.sanitize_saved {
                changed |= sanitize(session)
                    .map_err(|error| AppError::new("session_load_failed", error))?;
            }
        }
    }
    if changed {
        SessionStore::replace_saved_sessions(&path, &saved)
            .map_err(|error| AppError::new("session_save_failed", error))?;
    }

    Ok(saved
        .into_iter()
        .map(|s| SavedSessionInfo {
            id: s.id,
            name: s.name,
            connection_type: s.plugin_id.clone(),
            endpoint: s.endpoint,
            params: s.params,
            timestamp: s.timestamp,
            plugin_id: s.plugin_id,
            transfer_enabled: s.transfer_enabled,
            transfer_protocol: s.transfer_protocol,
            send_bar_enabled: s.send_bar_enabled,
        })
        .collect())
}

// ── 会话配置命令 ─────────────────────────────────────

#[tauri::command]
pub async fn save_session_config(
    app: AppHandle,
    request: SaveSessionConfigRequest,
) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || save_session_config_blocking(&app, request))
        .await
        .map_err(|error| {
            AppError::internal(format!("save session config worker task failed: {error}"))
        })?
}

fn save_session_config_blocking(
    app: &AppHandle,
    request: SaveSessionConfigRequest,
) -> Result<String, AppError> {
    let state = app.state::<AppState>();
    let SaveSessionConfigRequest {
        endpoint,
        mut params,
        name,
        plugin_id,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        session_id,
    } = request;
    let pid = plugin_id;
    let id = if let Some(ref raw) = session_id {
        if uuid::Uuid::parse_str(raw).is_err() {
            return Err(AppError::new(
                "session_invalid_id",
                format!("invalid session_id format: {raw}"),
            ));
        }
        raw.clone()
    } else {
        uuid::Uuid::new_v4().to_string()
    };

    let handler = state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(&pid);
    if let Some(validate) = handler.as_deref().and_then(|handler| handler.validate) {
        validate(&params).map_err(|error| AppError::new("session_config_invalid", error))?;
    }
    let services = SessionConfigServices {
        credential_store: &state.credential_store,
        session_store: &state.session_store,
    };
    let prepared = if let Some(handler) = handler.as_deref() {
        (handler.prepare)(&services, &id, &mut params)
            .map_err(|error| AppError::new("session_config_prepare_failed", error))?
    } else {
        crate::plugin_application::unchanged_session_config(&services, &id, &mut params)
            .map_err(|error| AppError::new("session_config_prepare_failed", error))?
    };

    let session_name = if let Some(name) = name.filter(|value| !value.trim().is_empty()) {
        name
    } else if let Some(default_name) = handler.as_deref().and_then(|handler| handler.default_name) {
        default_name(&params, &endpoint)
            .map_err(|error| AppError::new("session_config_invalid", error))?
    } else {
        format!("{} @ {}", pid, endpoint)
    };
    let saved = crate::kernel::session_store::SavedSession {
        id: id.clone(),
        name: session_name,
        plugin_id: pid,
        endpoint,
        params,
        timestamp: chrono::Utc::now().timestamp_millis() as u64,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
    };
    SessionStore::save_config_to_disk_transactional(app, saved, || {
        prepared.commit(&state.credential_store)
    })
    .map_err(|error| AppError::new("session_save_failed", error))?;
    Ok(id)
}

/// 删除会话配置（从 sessions.json 中移除指定会话）
#[tauri::command]
pub async fn delete_session_config(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    SessionStore::delete_config_from_disk_transactional(&app, &session_id, |deleted_session| {
        if let Some(saved) = deleted_session {
            if let Some(handler) = state
                .plugins
                .contribution_by_str::<SessionConfigHandler>(&saved.plugin_id)
            {
                if let Some(delete) = handler.delete {
                    delete(&state.credential_store, saved)?;
                }
            }
        }
        Ok(())
    })
    .map_err(|error| AppError::new("session_delete_failed", error))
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
        })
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
    let (session_name, port_name, data_mode) = {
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
        (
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
        Ok(_status) => Ok(session_id),
        Err(error) => Err(AppError::new("log_start_failed", error)),
    }
}

/// 停止会话数据日志记录
#[tauri::command]
pub fn stop_session_log(state: State<'_, AppState>, session_id: String) -> Result<(), AppError> {
    let log_engine = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;

    let cmd = LogEntry::Command(crate::kernel::log_engine::LogCommand::StopSession { session_id });

    log_engine.sender().try_send(cmd).map_err(|error| {
        AppError::new(
            "log_control_busy",
            format!("log control queue rejected the stop request: {error}"),
        )
    })?;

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
