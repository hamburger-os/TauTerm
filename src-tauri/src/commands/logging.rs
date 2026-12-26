use super::*;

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
    app: AppHandle,
    enabled: bool,
    level: String,
) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        let (previous_enabled, previous_level) =
            crate::kernel::log_engine::system_log_config_checked().map_err(|error| {
                AppError::internal(format!("system log config lock poisoned: {error}"))
            })?;
        state
            .config_store
            .set_batch(&[
                ("logging.system_enabled", serde_json::json!(enabled)),
                ("logging.system_level", serde_json::json!(level.clone())),
            ])
            .map_err(|error| config::config_store_error(error, "config_write_failed"))?;

        if let Err(apply_error) = crate::kernel::log_engine::set_system_log_config(enabled, &level)
        {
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
    })
    .await
    .map_err(|error| AppError::internal(format!("log config worker panicked: {error}")))?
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
pub async fn update_log_config(app: AppHandle, config: LogConfigUpdate) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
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
    })
    .await
    .map_err(|error| AppError::internal(format!("log config worker panicked: {error}")))?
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
