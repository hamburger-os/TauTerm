use super::*;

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

    // 构建 FileInfo 列表（在 blocking worker 执行磁盘 stat，避免阻塞 Tokio worker）。
    // 任一输入无效就拒绝整个批次，避免用户选择的目录/文件被静默丢弃后仍启动“部分上传”。
    let files: Vec<crate::transfer::types::FileInfo> =
        tauri::async_runtime::spawn_blocking(move || {
            file_paths
                .into_iter()
                .map(|path| {
                    crate::transfer::types::FileInfo::from_path(&path).map_err(|error| {
                        AppError::new(
                            "transfer_source_unreadable",
                            format!("cannot read transfer source '{path}': {error}"),
                        )
                        .param("path", path)
                    })
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .await
        .map_err(|error| {
            AppError::internal(format!("transfer metadata worker panicked: {error}"))
        })??;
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
