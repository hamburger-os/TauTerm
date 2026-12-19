//! SSH application-layer connector and SSH-only IPC commands.

use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::app_error::AppError;
use crate::kernel::session_store::{
    ContainerSessionCreateOptions, ContainerSessionRuntime, SessionState,
};
use crate::plugin_application::{
    create_terminal_sub_channel, terminal_sub_channel_connected_payload, ConnectSessionRequest,
    SessionConnectFuture,
};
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

/// SSH 会话连接（新架构：SshAdapter::connect → ProtocolConnection → SessionStore）
async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        mut params,
        name,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        session_id,
        saved_session_id,
        initial_channel_index,
        ..
    } = request;

    let effective_session_id = session_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    // A saved asset uses its already-persisted canonical config and credential reference. Saving
    // and credential rotation belong to the Session Library write flow; connecting must neither
    // mint a new reference nor commit transient credentials.
    //
    // A temporary instance may carry plaintext input once: it becomes an in-memory pending
    // credential for this connection only and is stripped before params are published or stored
    // in the runtime handle. Nothing is written to the CredentialStore.
    let ssh_config = if saved_session_id.is_some() {
        crate::plugins::ssh::application::strip_secret_fields(&mut params)
            .map_err(|error| AppError::new("ssh_config_invalid", error))?;
        crate::plugins::ssh::application::hydrate_config(&state.credential_store, &params)
            .map_err(|error| AppError::new("ssh_config_invalid", error))?
    } else {
        let pending = crate::plugins::ssh::application::prepare_ephemeral_session_params(
            &effective_session_id,
            &mut params,
        )
        .map_err(|error| AppError::new("ssh_config_invalid", error))?;
        let Some(pending) = pending else {
            return Err(AppError::new(
                "ssh_config_invalid",
                "SSH temporary session requires a password or private key; enter credentials and retry",
            ));
        };
        crate::plugins::ssh::application::hydrate_config_with_pending(
            &state.credential_store,
            &params,
            Some(&pending),
        )
        .map_err(|error| AppError::new("ssh_config_invalid", error))?
    };
    let journald_enabled_val = params
        .get("journald_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let file_service_enabled_val = params
        .get("file_service_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let default_session_name = format!("{}@{}", ssh_config.username, ssh_config.host);

    // SSH 插件自己持有 known-host 验证状态；AppState 只通过 PluginRuntime 取得 contribution。
    // 运行时认证秘密直接 move 给连接流程，避免为了会话名称再复制一份密码/私钥。
    let ssh_adapter =
        state.plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID);
    let conn = ssh_adapter
        .connect_with_config(ssh_config, app.clone())
        .await
        .map_err(ssh_connect_error)?;

    let session_name = name.unwrap_or(default_session_name);
    let transfer_enabled_val = transfer_enabled.unwrap_or(true);
    let transfer_protocol_val = transfer_protocol.unwrap_or_else(|| "sftp".into());
    let send_bar_enabled_val = send_bar_enabled.unwrap_or(true);

    let teardown_delay = conn.teardown_delay;
    let service = conn.service;
    let file_transfer = conn.file_transfer;
    let channel_factory = conn.channel_factory;
    let attachment = conn.on_attached;
    // 第一个 SSH PTY 已由 transport async bridge 收敛为普通 DataPlaneRuntime。
    let channel_for_ch0 = conn.data_plane.ok_or_else(|| {
        AppError::new("ssh_connect_failed", "SSH connection returned no DataPlane")
    })?;

    // 1. 创建容器父 session（无 I/O loop）
    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;

        store
            .create_container_session(
                ContainerSessionCreateOptions {
                    name: session_name.clone(),
                    plugin_id: "ssh".into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: transfer_enabled_val,
                    transfer_protocol: Some(transfer_protocol_val.clone()),
                    send_bar_enabled: send_bar_enabled_val,
                    id_override: Some(effective_session_id.clone()),
                },
                ContainerSessionRuntime {
                    service,
                    file_transfer,
                    channel_factory,
                    io: None,
                    automation_io: None,
                    attachment,
                    teardown_delay,
                },
            )
            .map_err(|error| AppError::new("ssh_session_create_failed", error))?
    };
    let parent_id = runtime_identity.session_id.clone();

    // 2. 建立首个 PTY、验证运行态并激活 DataPlane。父 Session 创建后到公告前，
    // 任意失败都统一回滚父 Session，避免分散的半连接清理分支。
    let setup_result: Result<_, AppError> = async {
        let ssh_runtime =
            crate::plugin_application::capture_session_runtime(&state, &runtime_identity, || {
                state
                    .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
                    .runtime(&parent_id)
            })?;
        let host_key_fingerprint = ssh_runtime.host_key_fingerprint.clone();
        if let Some(ref fp) = host_key_fingerprint {
            log::info!("SSH 主机密钥指纹: {}", fp);
        }

        let channel0_id = create_terminal_sub_channel(
            &app,
            &state,
            &runtime_identity,
            channel_for_ch0,
            false,
            false,
            initial_channel_index,
        )
        .await?;

        let (actual_name, actual_params) = {
            let store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            let handle = store.get_session(&parent_id).ok_or_else(|| {
                AppError::new(
                    "ssh_session_unavailable",
                    format!("SSH parent session {parent_id} closed before connect completed"),
                )
            })?;
            if handle.state != SessionState::Connected {
                return Err(AppError::new(
                    "ssh_session_unavailable",
                    format!("SSH parent session {parent_id} disconnected before connect completed"),
                ));
            }
            (handle.name.clone(), handle.params.clone())
        };

        let channel0_connected =
            terminal_sub_channel_connected_payload(&state, &parent_id, &channel0_id)?;

        Ok((
            host_key_fingerprint,
            channel0_id,
            actual_name,
            actual_params,
            channel0_connected,
        ))
    }
    .await;

    let (host_key_fingerprint, channel0_id, actual_name, actual_params, channel0_connected) =
        match setup_result {
            Ok(value) => value,
            Err(error) => {
                log::error!("SSH 连接事务失败，回滚父会话 {}: {}", parent_id, error);
                if let Ok(mut store) = state.session_store.lock() {
                    if let Err(cleanup_error) = store
                        .close_if_current(&runtime_identity)
                        .map(|cleanup| cleanup.schedule())
                    {
                        log::warn!(
                            "SSH 连接事务回滚父会话失败 {}: {}",
                            parent_id,
                            cleanup_error
                        );
                    }
                }
                return Err(error);
            }
        };

    let connected_at = Some(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    );

    log::info!(
        "SSH 会话已连接: {} @ {} (parent: {}, channel_0: {})",
        actual_name,
        endpoint,
        parent_id,
        channel0_id
    );

    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "endpoint": endpoint,
            "name": actual_name,
            "params": actual_params,
            "connected_at": connected_at,
            "transfer_enabled": transfer_enabled_val,
            "transfer_protocol": transfer_protocol_val,
            "send_bar_enabled": send_bar_enabled_val,
            "file_service_enabled": file_service_enabled_val,
            "journald_enabled": journald_enabled_val,
            "host_key_fingerprint": host_key_fingerprint,
            "is_container": true,
        }),
    )?;
    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity.for_session(channel0_id.clone()),
        channel0_connected,
    )?;

    Ok(parent_id)
}

/// 把 SSH 连接期的强类型 `SessionError` 映射为稳定 code；`detail` 保留技术原因。
fn ssh_connect_error(error: crate::session::SessionError) -> AppError {
    use crate::session::SessionError;
    match error {
        SessionError::AuthFailed { reason } => AppError::new("ssh_auth_failed", reason),
        SessionError::InvalidParameter(reason)
        | SessionError::Config(reason)
        | SessionError::Serialization(reason) => AppError::new("ssh_config_invalid", reason),
        other => AppError::new("ssh_connect_failed", other.to_string()),
    }
}

// ── 命令：SSH 主机密钥确认 ────────────────────────────

/// 用户确认或拒绝 SSH 主机密钥。
///
/// SSH 连接过程中，`build_connection_with_config` 发现新主机密钥时
/// 通过 `ssh-host-key-verify` 事件将指纹发送到前端。
/// 前端展示确认对话框后调用此命令，由 `HostKeyVerifier` 将用户决策
/// 回传给正在阻塞等待的 `build_connection_with_config`。
#[tauri::command]
pub async fn confirm_host_key(
    state: tauri::State<'_, AppState>,
    request_id: String,
    accepted: bool,
) -> Result<(), AppError> {
    let ok = state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .respond_to_host_key_verification(&request_id, accepted)
        .await
        .map_err(|error| {
            AppError::new(
                "ssh_host_key_confirm_failed",
                format!("SSH host key confirmation failed: {error}"),
            )
        })?;
    if !ok {
        return Err(AppError::new(
            "ssh_host_key_request_stale",
            format!("SSH host key verification request '{request_id}' is missing or expired"),
        ));
    }
    log::info!(
        "SSH 主机密钥请求 {}: {}",
        if accepted {
            "已接受并记住"
        } else {
            "已拒绝"
        },
        &request_id[..request_id.len().min(16)]
    );
    Ok(())
}

/// 响应一次由后端实际观察到的 Host Key Changed 事件。
///
/// 连接本身始终先被拒绝；只有仍有效的 mismatch request 可以修改对应 endpoint/algorithm
/// 的信任记录。更新成功后用户需要重新发起连接。
#[tauri::command]
pub fn confirm_host_key_change(
    state: tauri::State<'_, AppState>,
    request_id: String,
    accepted: bool,
) -> Result<(), AppError> {
    let ok = state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .respond_to_host_key_change(&request_id, accepted)
        .map_err(|error| {
            AppError::new(
                "ssh_host_key_confirm_failed",
                format!("SSH host key change confirmation failed: {error}"),
            )
        })?;
    if !ok {
        return Err(AppError::new(
            "ssh_host_key_request_stale",
            format!("SSH host key change request '{request_id}' is missing or expired"),
        ));
    }
    log::warn!(
        "SSH 主机密钥变化请求 {}: {}",
        &request_id[..request_id.len().min(16)],
        if accepted {
            "已显式更新信任"
        } else {
            "已拒绝"
        }
    );
    Ok(())
}

/// 列出当前 SSH 受信主机。只包含公开的 endpoint / host-key 元数据。
#[tauri::command]
pub fn list_ssh_known_hosts(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<super::known_hosts::KnownHostRecord>, AppError> {
    state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .known_hosts()
        .map_err(|error| AppError::new("ssh_known_hosts_unavailable", error))
}

/// 删除一个 endpoint 的全部 SSH 主机信任。后续连接会重新进入首次验证。
#[tauri::command]
pub fn forget_ssh_known_host(
    state: tauri::State<'_, AppState>,
    host: String,
    port: u16,
) -> Result<(), AppError> {
    if host.trim().is_empty() || port == 0 {
        return Err(AppError::new(
            "ssh_known_host_invalid",
            format!("invalid SSH known host arguments: host={host:?}, port={port}"),
        ));
    }
    let removed = state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .forget_known_host(&host, port)
        .map_err(|error| AppError::new("ssh_known_hosts_unavailable", error))?;
    if !removed {
        return Err(AppError::new(
            "ssh_known_host_not_found",
            format!("SSH known host {host}:{port} not found"),
        )
        .param("host", host.clone())
        .param("port", port.to_string()));
    }
    log::warn!("SSH 主机信任已由用户删除: {}:{}", host, port);
    Ok(())
}

/// 显式重置整个 SSH 主机信任库。
///
/// 仅用于信任库损坏/不兼容而被 fail-closed 阻止后的恢复流程；不会由连接逻辑自动调用。
#[tauri::command]
pub fn reset_ssh_known_hosts(state: tauri::State<'_, AppState>) -> Result<(), AppError> {
    state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .reset_known_hosts()
        .map_err(|error| AppError::new("ssh_known_hosts_reset_failed", error))?;
    log::warn!("SSH 主机信任库已由用户显式重置");
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournaldStreamRequest {
    pub session_id: String,
    pub runtime_id: crate::session::RuntimeId,
    pub level: Option<String>,
    pub keyword: Option<String>,
    pub unit: Option<String>,
    pub kernel_only: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournaldQueryRequest {
    pub session_id: String,
    pub runtime_id: crate::session::RuntimeId,
    pub level: Option<String>,
    pub keyword: Option<String>,
    pub unit: Option<String>,
    pub kernel_only: Option<bool>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournaldExportRequest {
    pub session_id: String,
    pub runtime_id: crate::session::RuntimeId,
    pub file_path: String,
    pub level: Option<String>,
    pub keyword: Option<String>,
    pub unit: Option<String>,
    pub kernel_only: Option<bool>,
    pub since: Option<String>,
    pub until: Option<String>,
}

// ── 命令：SSH 文件服务（SFTP）────────────────────

use crate::plugins::ssh::sftp::attrs::{ResolvedEntry, SftpEntry};
use crate::plugins::ssh::sftp::document::{
    RemoteDocumentEncodeRequest, RemoteDocumentEncodeResult, RemoteDocumentReadResult,
    RemoteDocumentSaveRequest, RemoteDocumentSaveResult, DOCUMENT_HEX_LIMIT,
};
use crate::plugins::ssh::sftp::error::SftpError;
use crate::plugins::ssh::sftp::service::{
    sftp_chmod, sftp_delete, sftp_delete_batch, sftp_delete_recursive, sftp_mkdir, sftp_new_file,
    sftp_rename, sftp_resolve_entry, sftp_stat,
};
use crate::plugins::ssh::SshRuntime;

/// 解析父 Session 后从 SSH 插件自己的 typed registry 获取 runtime。
fn get_ssh_runtime(
    state: &State<'_, AppState>,
    session_id: &str,
) -> Result<std::sync::Arc<SshRuntime>, AppError> {
    capture_ssh_runtime(state, session_id, None)
}

fn capture_ssh_runtime(
    state: &State<'_, AppState>,
    session_id: &str,
    expected: Option<crate::session::RuntimeId>,
) -> Result<std::sync::Arc<SshRuntime>, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let identity = store.runtime_identity(session_id).ok_or_else(|| {
        AppError::new(
            "ssh_session_not_found",
            format!("SSH session '{session_id}' was not found"),
        )
    })?;
    if expected.is_some_and(|id| id != identity.runtime_id)
        || !store.runtime_is_connected(&identity)
    {
        return Err(AppError::new(
            "ssh_session_unavailable",
            format!("SSH session '{session_id}' runtime changed or is disconnected"),
        ));
    }
    let parent_id = store.resolve_parent_id(session_id).ok_or_else(|| {
        AppError::new(
            "ssh_session_not_found",
            format!("SSH session '{session_id}' has no parent session"),
        )
    })?;
    if store
        .get_session(&parent_id)
        .is_some_and(|h| h.state == SessionState::Disconnected)
    {
        return Err(AppError::new(
            "ssh_session_unavailable",
            format!("SSH parent session '{parent_id}' is disconnected"),
        ));
    }
    state
        .plugin::<crate::plugins::ssh::SshAdapter>(crate::plugins::ssh::PLUGIN_ID)
        .runtime(&parent_id)
        .ok_or_else(|| {
            AppError::new(
                "ssh_runtime_unavailable",
                format!("session '{parent_id}' has no SSH runtime"),
            )
        })
}

/// SFTP 命令错误的统一出口：AppError code 来自结构化分类，技术细节进入 detail；
/// 单路径操作把 `path` 作为本地化句子参数附上。
fn sftp_command_error(error: SftpError, path: Option<&str>) -> AppError {
    let error = AppError::from(error);
    match path.filter(|value| !value.is_empty()) {
        Some(path) => error.param("path", path),
        None => error,
    }
}

/// SFTP 打开远程目录。
///
/// `remote_path` 为空表示起始目录（SFTP realpath 解析）。返回规范化路径与目录项，
/// 前端不需要单独调用 "get home" 再拼路径。
#[tauri::command]
pub async fn sftp_list_dir_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: Option<String>,
) -> Result<crate::plugins::ssh::sftp::service::SftpListing, AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    crate::plugins::ssh::sftp::service::sftp_open_directory(
        &ssh_runtime.sftp(),
        remote_path.as_deref(),
    )
    .await
    .map_err(|error| sftp_command_error(error, remote_path.as_deref()))
}

/// SFTP 获取文件信息
#[tauri::command]
pub async fn sftp_stat_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<SftpEntry, AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_stat(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 解析目录项的跟随信息（符号链接目标原文 / 真实路径 / 目标类型）。
///
/// 文件管理器只在用户显式激活或查询链接时调用，列表浏览保持单次往返。
#[tauri::command]
pub async fn sftp_resolve_entry_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<ResolvedEntry, AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_resolve_entry(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 修改文件权限
#[tauri::command]
pub async fn sftp_chmod_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    mode: u32,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_chmod(&ssh_runtime.sftp(), &remote_path, mode)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 删除文件或目录
#[tauri::command]
pub async fn sftp_delete_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_delete(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 重命名/移动文件或目录
#[tauri::command]
pub async fn sftp_rename_cmd(
    state: State<'_, AppState>,
    session_id: String,
    from_path: String,
    to_path: String,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_rename(&ssh_runtime.sftp(), &from_path, &to_path)
        .await
        .map_err(|error| AppError::from(error).with_params([("from", from_path), ("to", to_path)]))
}

/// SFTP 创建目录
#[tauri::command]
pub async fn sftp_mkdir_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_mkdir(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 创建空文件
#[tauri::command]
pub async fn sftp_new_file_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_new_file(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 批量删除
#[tauri::command]
pub async fn sftp_delete_batch_cmd(
    state: State<'_, AppState>,
    session_id: String,
    paths: Vec<String>,
) -> Result<Vec<String>, AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    let count = paths.len().to_string();
    sftp_delete_batch(&ssh_runtime.sftp(), &paths)
        .await
        .map_err(|error| AppError::from(error).param("count", count))
}

/// SFTP 递归删除目录（包括子内容）
#[tauri::command]
pub async fn sftp_delete_recursive_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<(), AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    sftp_delete_recursive(&ssh_runtime.sftp(), &remote_path)
        .await
        .map_err(|error| sftp_command_error(error, Some(&remote_path)))
}

/// SFTP 能力探测。
///
/// 确定性结果按连接缓存；`refresh` 为 true 时丢弃缓存重新探测（前端“重试”）。
/// 文件面板据此显示 “不可用 + 原因”，而不是在第一次操作时抛原始传输错误。
#[tauri::command]
pub async fn ssh_sftp_availability_cmd(
    state: State<'_, AppState>,
    session_id: String,
    refresh: Option<bool>,
) -> Result<crate::plugins::ssh::SftpAvailability, AppError> {
    let ssh_runtime = get_ssh_runtime(&state, &session_id)?;
    Ok(ssh_runtime
        .sftp_availability(refresh.unwrap_or(false))
        .await)
}
// ── 命令：SSH 远程文档（Remote Document）──────────

/// 读取远程文档（预览 / 完整打开）。
#[tauri::command]
pub async fn sftp_read_document_cmd(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    full: bool,
) -> Result<RemoteDocumentReadResult, AppError> {
    let runtime = get_ssh_runtime(&state, &session_id)?;
    let cap = runtime.sftp();
    match crate::plugins::ssh::sftp::document::read_document(&cap, &remote_path, full).await {
        Ok(document) => Ok(document),
        Err(error) => {
            cap.invalidate_if_broken(&error).await;
            Err(sftp_command_error(error, Some(&remote_path)))
        }
    }
}

/// 预览待保存文本按目标格式序列化后的字节（HEX 视图数据源）。
#[tauri::command]
pub async fn remote_document_encode_preview_cmd(
    request: RemoteDocumentEncodeRequest,
) -> Result<RemoteDocumentEncodeResult, AppError> {
    let bytes =
        crate::plugins::ssh::sftp::document::serialize_text(&request.text, &request.format)?;
    let total_size = bytes.len() as u64;
    let visible = bytes.len().min(DOCUMENT_HEX_LIMIT);
    Ok(RemoteDocumentEncodeResult {
        data: bytes[..visible].to_vec(),
        total_size,
        truncated: visible < bytes.len(),
    })
}

/// 保存远程文档（严格序列化 + 版本校验 + 临时文件提交）。
#[tauri::command]
pub async fn sftp_save_document_cmd(
    state: State<'_, AppState>,
    request: RemoteDocumentSaveRequest,
) -> Result<RemoteDocumentSaveResult, AppError> {
    let identity = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let identity = store.runtime_identity(&request.session_id).ok_or_else(|| {
            AppError::new(
                "ssh_session_not_found",
                format!("SSH session '{}' was not found", request.session_id),
            )
        })?;
        if !store.runtime_is_connected(&identity) {
            return Err(AppError::new(
                "ssh_session_unavailable",
                format!(
                    "SSH session '{}' runtime changed or is disconnected",
                    request.session_id
                ),
            ));
        }
        identity
    };
    let runtime = get_ssh_runtime(&state, &request.session_id)?;
    let cap = runtime.sftp();
    let remote_path = request.remote_path.clone();
    // Writing a remote document through a temp-file commit is real in-progress work: a
    // disconnect/exit confirmation must not silently kill it. The lease is generation-fenced to
    // the runtime captured above; it is released only after the save future settles.
    let lease = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .begin_activity_for(
                &identity,
                "sftp_save",
                Some(remote_path.clone()),
                None,
                None,
            )
            .map_err(|detail| AppError::new("session_busy", detail))?
    };
    let result = crate::plugins::ssh::sftp::document::save_document(&cap, request).await;
    if let Ok(mut store) = state.session_store.lock() {
        store.end_activity(lease);
    }
    match result {
        Ok(result) => Ok(result),
        Err(error) => {
            cap.invalidate_if_broken(&error).await;
            Err(sftp_command_error(error, Some(&remote_path)))
        }
    }
}

// ── Journald 日志查看器命令 ──────────────────────────

fn begin_journald_activity(
    state: &State<'_, AppState>,
    identity: &crate::session::RuntimeIdentity,
    label: &str,
    runtime: &crate::plugins::ssh::journald::JournaldRuntime,
) -> Result<
    (
        crate::kernel::session_store::ActivityLease,
        crate::plugins::ssh::journald::JournaldActivityHandle,
    ),
    AppError,
> {
    let handle = runtime.activity_handle();
    let cancel_handle = handle.clone();
    let done_handle = handle.clone();
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let lease = store
        .begin_activity_for(
            identity,
            "journald",
            Some(label.to_string()),
            Some(std::sync::Arc::new(move || cancel_handle.cancel_running())),
            Some(std::sync::Arc::new(move || done_handle.is_completed())),
        )
        .map_err(|detail| AppError::new("session_busy", detail))?;
    Ok((lease, handle))
}

fn finish_journald_activity(
    state: &State<'_, AppState>,
    lease: crate::kernel::session_store::ActivityLease,
) {
    if let Ok(mut store) = state.session_store.lock() {
        store.end_activity(lease);
    }
}

/// 启动 journald 实时流式追踪
///
/// 在远程 SSH 会话上打开 exec 通道，执行 `journalctl -o json -f`，
/// spawn tokio task 读取并批量发布 `journald:batch` 事件。
#[tauri::command]
pub async fn start_journald_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    request: JournaldStreamRequest,
) -> Result<(), AppError> {
    let JournaldStreamRequest {
        session_id,
        runtime_id,
        level,
        keyword,
        unit,
        kernel_only,
    } = request;
    let ssh_runtime = capture_ssh_runtime(&state, &session_id, Some(runtime_id))?;
    let filters = crate::plugins::ssh::journald::JournaldQueryFilters {
        level,
        keyword,
        unit,
        kernel_only: kernel_only.unwrap_or(false),
        since: None,
        until: None,
    };
    let (lease, activity) = begin_journald_activity(
        &state,
        &crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        },
        "journald stream",
        &ssh_runtime.journald,
    )?;
    let completion = activity.completion_flag();
    let result = crate::plugins::ssh::journald::start_journald_stream(
        &ssh_runtime.journald,
        &ssh_runtime.handle(),
        app,
        crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        },
        &filters,
        Some(completion),
    )
    .await;
    if result.is_ok() && activity.is_cancelled() {
        crate::plugins::ssh::journald::stop_journald_stream_confirm(
            &ssh_runtime.journald,
            &session_id,
        )
        .await;
        finish_journald_activity(&state, lease);
        return Err(AppError::new(
            "session_busy",
            "journald stream was cancelled while the session was draining",
        ));
    }
    if result.is_err() {
        finish_journald_activity(&state, lease);
    }
    result
}

/// 停止 journald 实时追踪
///
/// 设置对应 session 的 cancel 标志，使 tokio 流式循环优雅退出。
#[tauri::command]
pub async fn stop_journald_stream(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
) -> Result<(), AppError> {
    // 确认式停止：等待后端任务真正退出并释放注册表，
    // 保证返回后前端可立即重新开始（消除"已在运行中"窗口期）
    let runtime = capture_ssh_runtime(&state, &session_id, Some(runtime_id))?;
    crate::plugins::ssh::journald::stop_journald_stream_confirm(&runtime.journald, &session_id)
        .await;
    Ok(())
}

/// 查询 journald 历史日志（单次请求，支持游标分页）
#[tauri::command]
pub async fn journald_query_cmd(
    state: State<'_, AppState>,
    request: JournaldQueryRequest,
) -> Result<crate::plugins::ssh::journald::JournaldQueryResponse, AppError> {
    let JournaldQueryRequest {
        session_id,
        runtime_id,
        level,
        keyword,
        unit,
        kernel_only,
        since,
        until,
        cursor,
        limit,
    } = request;
    let ssh_runtime = capture_ssh_runtime(&state, &session_id, Some(runtime_id))?;
    let filters = crate::plugins::ssh::journald::JournaldQueryFilters {
        level,
        keyword,
        unit,
        kernel_only: kernel_only.unwrap_or(false),
        since,
        until,
    };
    let limit = limit.unwrap_or(100);
    crate::plugins::ssh::journald::journald_query(
        &ssh_runtime.handle(),
        &filters,
        cursor.as_deref(),
        limit,
    )
    .await
}

/// 启动 journald 日志导出
///
/// 在远程 SSH 会话上循环分页拉取所有匹配过滤条件的日志条目，
/// 序列化为 JSON 后写入指定文件路径。spawn tokio task 异步执行，
/// 通过事件 `journald:export-progress` / `journald:export-complete` /
/// `journald:export-error` 向前端报告进度。
#[tauri::command]
pub async fn start_journald_export(
    app: AppHandle,
    state: State<'_, AppState>,
    request: JournaldExportRequest,
) -> Result<(), AppError> {
    let JournaldExportRequest {
        session_id,
        runtime_id,
        file_path,
        level,
        keyword,
        unit,
        kernel_only,
        since,
        until,
    } = request;
    let ssh_runtime = capture_ssh_runtime(&state, &session_id, Some(runtime_id))?;
    let filters = crate::plugins::ssh::journald::JournaldQueryFilters {
        level,
        keyword,
        unit,
        kernel_only: kernel_only.unwrap_or(false),
        since,
        until,
    };
    let (lease, activity) = begin_journald_activity(
        &state,
        &crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        },
        "journald export",
        &ssh_runtime.journald,
    )?;
    let completion = activity.completion_flag();
    let result = crate::plugins::ssh::journald::start_journald_export(
        &ssh_runtime.journald,
        &ssh_runtime.handle(),
        app,
        crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        },
        &filters,
        file_path,
        Some(completion),
    )
    .await;
    if result.is_ok() && activity.is_cancelled() {
        crate::plugins::ssh::journald::stop_journald_export(&ssh_runtime.journald, &session_id);
        return Err(AppError::new(
            "session_busy",
            "journald export was cancelled while the session was draining",
        ));
    }
    if result.is_err() {
        finish_journald_activity(&state, lease);
    }
    result
}

/// 停止 journald 日志导出
///
/// 设置对应 session 的 cancel 标志，使导出循循环优雅退出。
#[tauri::command]
pub fn stop_journald_export(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
) -> Result<(), AppError> {
    let runtime = capture_ssh_runtime(&state, &session_id, Some(runtime_id))?;
    crate::plugins::ssh::journald::stop_journald_export(&runtime.journald, &session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::SessionError;

    #[test]
    fn ssh_connect_errors_keep_stable_codes_and_technical_detail() {
        let auth = ssh_connect_error(SessionError::AuthFailed {
            reason: "password rejected".into(),
        });
        assert_eq!(auth.code, "ssh_auth_failed");
        assert_eq!(auth.detail, "password rejected");

        let network = ssh_connect_error(SessionError::ConnectionFailed {
            reason: "connection refused".into(),
        });
        assert_eq!(network.code, "ssh_connect_failed");
        assert_eq!(network.detail, "connection refused");

        let config = ssh_connect_error(SessionError::InvalidParameter("port is 0".into()));
        assert_eq!(config.code, "ssh_config_invalid");
        assert_eq!(config.detail, "port is 0");
    }

    #[test]
    fn sftp_command_errors_are_app_errors_with_path_params() {
        let error = sftp_command_error(
            crate::plugins::ssh::sftp::error::SftpError::new(
                crate::plugins::ssh::sftp::error::SftpErrorCode::NotFound,
                "读取目录 '/missing' 失败: No such file",
            ),
            Some("/missing"),
        );
        assert_eq!(error.code, "sftp_not_found");
        assert_eq!(
            error.params.get("path").map(String::as_str),
            Some("/missing")
        );
        assert_eq!(error.detail, "读取目录 '/missing' 失败: No such file");

        let without_path = sftp_command_error(
            crate::plugins::ssh::sftp::error::SftpError::closed("channel closed"),
            None,
        );
        assert_eq!(without_path.code, "sftp_closed");
        assert!(without_path.params.is_empty());

        let empty_path = sftp_command_error(
            crate::plugins::ssh::sftp::error::SftpError::closed("channel closed"),
            Some(""),
        );
        assert!(empty_path.params.is_empty());
    }
}
