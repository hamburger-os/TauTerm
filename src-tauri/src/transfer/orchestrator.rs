//! 传输编排器 — 策略隔离与统一任务生命周期。
//!
//! 所有策略遵守同一启动契约：validate/setup → reserve/register task → emit started
//! → return TransferStartAck。实际传输始终在后台任务中执行，终态只通过
//! `file-transfer:finished` 表达。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use async_trait::async_trait;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};

use crate::app_error::AppError;
use crate::kernel::file_transfer::{
    FileTransfer, FileTransferError, FileTransferOptions, UnifiedProgress,
};
use crate::kernel::plugin_adapter::TransferProtocolType;
use crate::kernel::session_store::SessionState;
use crate::session::{RuntimeId, RuntimeIdentity};
use crate::transfer::config::{ReceiveProtocolOptions, SendProtocolOptions};
use crate::transfer::panic_guard::PanicGuard;
use crate::transfer::protocol::SerialTransferProtocol;
use crate::transfer::serial_transfer::SerialFileTransfer;
use crate::transfer::types::{BatchFileResult, BatchFileStatus, FileInfo};
use crate::AppState;

pub struct SendContext {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub files: Vec<FileInfo>,
    pub remote_dir: Option<String>,
    pub options: FileTransferOptions,
    pub progress_tx: UnboundedSender<UnifiedProgress>,
    pub progress_rx: UnboundedReceiver<UnifiedProgress>,
    pub protocol_options: SendProtocolOptions,
}

pub struct ReceiveContext {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub download_dir: String,
    pub remote_paths: Vec<String>,
    pub options: FileTransferOptions,
    pub progress_tx: UnboundedSender<UnifiedProgress>,
    pub progress_rx: UnboundedReceiver<UnifiedProgress>,
    pub protocol_options: ReceiveProtocolOptions,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferStartAck {
    pub runtime_id: RuntimeId,
    pub transfer_id: String,
}

#[async_trait]
pub trait TransferOrchestrator: Send + Sync {
    async fn execute_send(
        &self,
        app: AppHandle,
        ctx: SendContext,
        client_session_id: String,
    ) -> Result<TransferStartAck, String>;

    async fn execute_receive(
        &self,
        app: AppHandle,
        ctx: ReceiveContext,
        client_session_id: String,
    ) -> Result<TransferStartAck, String>;
}

/// 根据传输子系统实际实现的 provider 创建执行编排器。
///
/// Kernel 只携带不透明协议 ID；具体协议与执行策略在这里收敛，新增 provider 时只修改
/// transfer 模块，不修改插件 API 或 Session Kernel。
pub fn create_orchestrator(
    protocol_type: &TransferProtocolType,
) -> Result<Box<dyn TransferOrchestrator>, String> {
    match protocol_type.as_str() {
        "xmodem" | "ymodem" | "zmodem" => Ok(Box::new(InlineTransferOrchestrator {
            pt: protocol_type.clone(),
        })),
        "auxiliary" => Ok(Box::new(AuxiliaryTransferOrchestrator)),
        _ => Err(format!("不支持的传输协议: '{}'", protocol_type)),
    }
}

pub fn spawn_progress_broadcaster(
    app: AppHandle,
    mut rx: UnboundedReceiver<UnifiedProgress>,
    session_id: String,
    transfer_id: String,
    runtime_id: RuntimeId,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(mut progress) = rx.recv().await {
            progress.session_id = session_id.clone();
            progress.transfer_id = transfer_id.clone();
            progress.runtime_id = runtime_id;
            let _ = app.emit("file-transfer:progress", &progress);
        }
    })
}

fn release_transfer_slot(
    app: &AppHandle,
    session_id: &str,
    transfer_id: &str,
    runtime_id: RuntimeId,
) {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(mut store) = state.session_store.lock() {
            store.transfer_done(
                &RuntimeIdentity {
                    session_id: session_id.into(),
                    runtime_id,
                },
                Some(transfer_id),
            );
        }
    }
}

/// Map a transfer-level failure to the event error envelope.
///
/// Cancellation keeps its own code (and the `cancelled` flag stays set) so the UI can never turn
/// a user cancel into a generic failure sentence. `detail` keeps the technical protocol/I/O text.
fn transfer_failure(error: &FileTransferError) -> AppError {
    match error {
        FileTransferError::Cancelled => {
            AppError::new("transfer_cancelled", "transfer cancelled by user")
        }
        FileTransferError::Protocol(detail) => {
            AppError::new("transfer_failed", format!("protocol error: {detail}"))
        }
        FileTransferError::Io(detail) if detail.kind() == std::io::ErrorKind::PermissionDenied => {
            AppError::new("permission_denied", detail.to_string())
        }
        FileTransferError::Io(detail) => {
            AppError::new("transfer_failed", format!("i/o error: {detail}"))
        }
        FileTransferError::Session(detail) => {
            AppError::new("transfer_failed", format!("session error: {detail}"))
        }
        FileTransferError::Other(detail) => AppError::new("transfer_failed", detail.clone()),
    }
}

fn transfer_terminal_summary(
    result: &Result<Vec<BatchFileResult>, FileTransferError>,
) -> (bool, bool, Option<AppError>) {
    match result {
        Ok(results) => {
            let failed = results
                .iter()
                .filter(|item| item.status == "failed")
                .count();
            if failed == 0 {
                (true, false, None)
            } else {
                let first_error = results
                    .iter()
                    .filter(|item| item.status == "failed")
                    .filter_map(|item| item.error.as_deref())
                    .next()
                    .unwrap_or("no per-file detail was reported");
                let detail = format!(
                    "{failed} of {} files failed; first failure: {first_error}",
                    results.len()
                );
                (
                    false,
                    false,
                    Some(
                        AppError::new("transfer_partial_failure", detail)
                            .param("failed", failed.to_string()),
                    ),
                )
            }
        }
        Err(error @ FileTransferError::Cancelled) => (false, true, Some(transfer_failure(error))),
        Err(error) => (false, false, Some(transfer_failure(error))),
    }
}

/// Per-file result as emitted inside `file-transfer:finished.results`.
///
/// The field set is unchanged from `BatchFileResult`; only `error` becomes an `AppError` envelope.
#[derive(Debug, Clone, Serialize)]
struct TransferFinishedResult {
    file_name: String,
    status: BatchFileStatus,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<AppError>,
}

fn finished_results(results: &[BatchFileResult]) -> Vec<TransferFinishedResult> {
    results
        .iter()
        .map(|item| TransferFinishedResult {
            file_name: item.file_name.clone(),
            status: item.status,
            size: item.size,
            error: item.error.as_deref().map(|detail| {
                AppError::new("transfer_file_failed", detail).param("file", item.file_name.clone())
            }),
        })
        .collect()
}

fn emit_transfer_finished(
    app: &AppHandle,
    client_session_id: &str,
    transfer_id: &str,
    protocol: &str,
    runtime_id: RuntimeId,
    result: &Result<Vec<BatchFileResult>, FileTransferError>,
) {
    let (success, cancelled, error) = transfer_terminal_summary(result);
    let results = result.as_ref().ok().map(|items| finished_results(items));
    let _ = app.emit(
        "file-transfer:finished",
        serde_json::json!({
            "session_id": client_session_id,
            "runtime_id": runtime_id,
            "transfer_id": transfer_id,
            "protocol": protocol,
            "success": success,
            "cancelled": cancelled,
            "error": error,
            "results": results,
        }),
    );
}

fn emit_transfer_started(
    app: &AppHandle,
    client_session_id: &str,
    transfer_id: &str,
    protocol: &str,
    direction: &str,
    runtime_id: RuntimeId,
) {
    let _ = app.emit(
        "file-transfer:started",
        serde_json::json!({
            "session_id": client_session_id,
            "runtime_id": runtime_id,
            "transfer_id": transfer_id,
            "protocol": protocol,
            "direction": direction,
        }),
    );
}

struct InlineTransferLease {
    io: Box<dyn crate::transfer::protocol::TransferIo>,
    cancel: Arc<AtomicBool>,
    runtime_id: RuntimeId,
}

pub struct InlineTransferOrchestrator {
    pt: TransferProtocolType,
}

impl InlineTransferOrchestrator {
    fn create_send_protocol_handler(
        &self,
        options: &SendProtocolOptions,
    ) -> Result<Box<dyn SerialTransferProtocol>, String> {
        match options {
            SendProtocolOptions::Ymodem { block_size } => {
                Ok(Box::new(crate::transfer::ymodem::YModem {
                    block_size: *block_size,
                }))
            }
            SendProtocolOptions::Xmodem { block_size } => Ok(Box::new(
                crate::transfer::xmodem::XModem::sender(*block_size),
            )),
            SendProtocolOptions::Zmodem {
                crc_policy,
                max_block_size,
            } => Ok(Box::new(crate::transfer::zmodem::ZModem::sender(
                *crc_policy,
                *max_block_size,
            ))),
            SendProtocolOptions::Auxiliary { .. } => Err("辅助传输不使用串口 I/O".into()),
        }
    }

    fn create_receive_protocol_handler(
        &self,
        options: &ReceiveProtocolOptions,
    ) -> Result<Box<dyn SerialTransferProtocol>, String> {
        match options {
            ReceiveProtocolOptions::Ymodem => {
                Ok(Box::new(crate::transfer::ymodem::YModem::default()))
            }
            ReceiveProtocolOptions::Xmodem { check_mode } => Ok(Box::new(
                crate::transfer::xmodem::XModem::receiver(*check_mode),
            )),
            ReceiveProtocolOptions::Zmodem { crc_capability } => Ok(Box::new(
                crate::transfer::zmodem::ZModem::receiver(*crc_capability),
            )),
            ReceiveProtocolOptions::Auxiliary { .. } => Err("辅助传输不使用串口 I/O".into()),
        }
    }

    fn acquire_exclusive_io(
        &self,
        app: &AppHandle,
        session_id: &str,
        transfer_id: &str,
        expected_runtime_id: RuntimeId,
    ) -> Result<InlineTransferLease, String> {
        let (io, cancel, runtime_id) = {
            let app_state = app.try_state::<AppState>().ok_or("无法获取应用状态")?;
            let mut store = app_state.session_store.lock().map_err(|e| e.to_string())?;
            let not_found = store.session_not_found(session_id);
            let io = {
                let handle = store.get_session(session_id).ok_or(not_found)?;
                if handle.state != SessionState::Connected
                    || handle.runtime_id != expected_runtime_id
                {
                    return Err("会话未连接".into());
                }
                handle
                    .io
                    .as_ref()
                    .cloned()
                    .ok_or("当前会话没有可独占的数据面")?
            };
            let cancel = store.reserve_inline_transfer(session_id, transfer_id)?;
            let runtime_id = store
                .runtime_identity(session_id)
                .ok_or("会话不存在")?
                .runtime_id;
            (io, cancel, runtime_id)
        };

        match io.acquire_exclusive(format!("file-transfer:{transfer_id}")) {
            Ok(lease) => Ok(InlineTransferLease {
                io: Box::new(lease),
                cancel,
                runtime_id,
            }),
            Err(error) => {
                release_transfer_slot(app, session_id, transfer_id, runtime_id);
                Err(format!("无法获取文件传输独占 I/O: {error}"))
            }
        }
    }
}

#[async_trait]
impl TransferOrchestrator for InlineTransferOrchestrator {
    async fn execute_send(
        &self,
        app: AppHandle,
        ctx: SendContext,
        client_id: String,
    ) -> Result<TransferStartAck, String> {
        if ctx.files.iter().any(|file| file.is_dir) {
            return Err(format!("传输协议 '{}' 只支持普通文件", self.pt));
        }
        let transfer_id = uuid::Uuid::new_v4().to_string();
        let InlineTransferLease {
            io,
            cancel,
            runtime_id,
        } = self.acquire_exclusive_io(&app, &ctx.session_id, &transfer_id, ctx.runtime_id)?;
        let protocol_handler = match self.create_send_protocol_handler(&ctx.protocol_options) {
            Ok(handler) => handler,
            Err(error) => {
                drop(io);
                release_transfer_slot(&app, &ctx.session_id, &transfer_id, runtime_id);
                return Err(error);
            }
        };
        let transfer = SerialFileTransfer::new(self.pt.clone(), protocol_handler, io);
        let ack = TransferStartAck {
            runtime_id,
            transfer_id: transfer_id.clone(),
        };
        let broadcaster = spawn_progress_broadcaster(
            app.clone(),
            ctx.progress_rx,
            client_id.clone(),
            transfer_id.clone(),
            runtime_id,
        );
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();

        let task_app = app.clone();
        let task_sid = ctx.session_id.clone();
        let task_client_id = client_id.clone();
        let task_transfer_id = transfer_id.clone();
        let task_protocol = self.pt.clone();
        let task_files = ctx.files;
        let task_options = ctx.options;
        let progress_tx = ctx.progress_tx;
        let handle = tokio::spawn(async move {
            if start_rx.await.is_err() {
                drop(progress_tx);
                let _ = broadcaster.await;
                drop(transfer);
                release_transfer_slot(&task_app, &task_sid, &task_transfer_id, runtime_id);
                return;
            }
            let mut guard = PanicGuard::new(
                task_app.clone(),
                task_sid,
                task_client_id.clone(),
                task_protocol.as_str().to_owned(),
                task_transfer_id.clone(),
                runtime_id,
            );
            let result = transfer
                .send(
                    &task_files,
                    None,
                    &task_options,
                    progress_tx.clone(),
                    cancel,
                )
                .await;
            drop(progress_tx);
            let _ = broadcaster.await;
            drop(transfer);
            guard.complete();
            emit_transfer_finished(
                &task_app,
                &task_client_id,
                &task_transfer_id,
                task_protocol.as_str(),
                runtime_id,
                &result,
            );
        });

        let state = app.try_state::<AppState>().ok_or("无法获取应用状态")?;
        {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            store.register_transfer_task(
                &RuntimeIdentity {
                    session_id: ctx.session_id.clone(),
                    runtime_id,
                },
                handle,
            )?;
        }
        emit_transfer_started(
            &app,
            &client_id,
            &transfer_id,
            self.pt.as_str(),
            "send",
            runtime_id,
        );
        let _ = start_tx.send(());
        Ok(ack)
    }

    async fn execute_receive(
        &self,
        app: AppHandle,
        ctx: ReceiveContext,
        client_id: String,
    ) -> Result<TransferStartAck, String> {
        let transfer_id = uuid::Uuid::new_v4().to_string();
        let InlineTransferLease {
            io,
            cancel,
            runtime_id,
        } = self.acquire_exclusive_io(&app, &ctx.session_id, &transfer_id, ctx.runtime_id)?;
        let protocol_handler = match self.create_receive_protocol_handler(&ctx.protocol_options) {
            Ok(handler) => handler,
            Err(error) => {
                drop(io);
                release_transfer_slot(&app, &ctx.session_id, &transfer_id, runtime_id);
                return Err(error);
            }
        };
        let transfer = SerialFileTransfer::new(self.pt.clone(), protocol_handler, io);
        let ack = TransferStartAck {
            runtime_id,
            transfer_id: transfer_id.clone(),
        };
        let broadcaster = spawn_progress_broadcaster(
            app.clone(),
            ctx.progress_rx,
            client_id.clone(),
            transfer_id.clone(),
            runtime_id,
        );
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();

        let task_app = app.clone();
        let task_sid = ctx.session_id.clone();
        let task_client_id = client_id.clone();
        let task_transfer_id = transfer_id.clone();
        let task_protocol = self.pt.clone();
        let download_dir = ctx.download_dir;
        let task_options = ctx.options;
        let progress_tx = ctx.progress_tx;
        let handle = tokio::spawn(async move {
            if start_rx.await.is_err() {
                drop(progress_tx);
                let _ = broadcaster.await;
                drop(transfer);
                release_transfer_slot(&task_app, &task_sid, &task_transfer_id, runtime_id);
                return;
            }
            let mut guard = PanicGuard::new(
                task_app.clone(),
                task_sid,
                task_client_id.clone(),
                task_protocol.as_str().to_owned(),
                task_transfer_id.clone(),
                runtime_id,
            );
            let result = transfer
                .receive(
                    &download_dir,
                    &[],
                    &task_options,
                    progress_tx.clone(),
                    cancel,
                )
                .await;
            drop(progress_tx);
            let _ = broadcaster.await;
            drop(transfer);
            guard.complete();
            emit_transfer_finished(
                &task_app,
                &task_client_id,
                &task_transfer_id,
                task_protocol.as_str(),
                runtime_id,
                &result,
            );
        });

        let state = app.try_state::<AppState>().ok_or("无法获取应用状态")?;
        {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            store.register_transfer_task(
                &RuntimeIdentity {
                    session_id: ctx.session_id.clone(),
                    runtime_id,
                },
                handle,
            )?;
        }
        emit_transfer_started(
            &app,
            &client_id,
            &transfer_id,
            self.pt.as_str(),
            "receive",
            runtime_id,
        );
        let _ = start_tx.send(());
        Ok(ack)
    }
}

pub struct AuxiliaryTransferOrchestrator;

#[async_trait]
impl TransferOrchestrator for AuxiliaryTransferOrchestrator {
    async fn execute_send(
        &self,
        app: AppHandle,
        ctx: SendContext,
        client_id: String,
    ) -> Result<TransferStartAck, String> {
        let SendProtocolOptions::Auxiliary { provider_id } = &ctx.protocol_options else {
            return Err("侧通道文件传输需要 Auxiliary 设置".into());
        };
        let state = app.try_state::<AppState>().ok_or("无法获取应用状态")?;
        let internal_id = ctx.session_id.clone();
        let transfer_id = uuid::Uuid::new_v4().to_string();
        let (ft, cancel_flag, runtime_id) = {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            let not_found = store.session_not_found(&internal_id);
            let handle = store.get_session_mut(&internal_id).ok_or(not_found)?;
            if handle.state != SessionState::Connected || handle.runtime_id != ctx.runtime_id {
                return Err("会话未连接".into());
            }
            let ft = handle
                .file_transfer
                .clone()
                .ok_or_else(|| "此会话不支持侧通道文件传输".to_string())?;
            if ft.provider_id() != provider_id.as_deref() {
                return Err("文件传输连接已变化，请刷新远端目录".into());
            }
            let runtime_id = handle.runtime_id;
            let cancel_flag = store.transfer_start(&internal_id, &transfer_id)?;
            (ft, cancel_flag, runtime_id)
        };
        let protocol = ft.protocol().to_string();
        let ack = TransferStartAck {
            runtime_id,
            transfer_id: transfer_id.clone(),
        };
        let broadcaster = spawn_progress_broadcaster(
            app.clone(),
            ctx.progress_rx,
            client_id.clone(),
            transfer_id.clone(),
            runtime_id,
        );
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();

        let task_app = app.clone();
        let task_internal_id = internal_id.clone();
        let task_client_id = client_id.clone();
        let task_protocol = protocol.clone();
        let task_transfer_id = transfer_id.clone();
        let files = ctx.files;
        let remote_dir = ctx.remote_dir;
        let options = ctx.options;
        let progress_tx = ctx.progress_tx;
        let handle = tokio::spawn(async move {
            if start_rx.await.is_err() {
                drop(progress_tx);
                let _ = broadcaster.await;
                release_transfer_slot(&task_app, &task_internal_id, &task_transfer_id, runtime_id);
                return;
            }
            let mut guard = PanicGuard::new(
                task_app.clone(),
                task_internal_id,
                task_client_id.clone(),
                task_protocol.clone(),
                task_transfer_id.clone(),
                runtime_id,
            );
            let result = ft
                .send(
                    &files,
                    remote_dir.as_deref(),
                    &options,
                    progress_tx.clone(),
                    cancel_flag,
                )
                .await;
            drop(progress_tx);
            let _ = broadcaster.await;
            guard.complete();
            emit_transfer_finished(
                &task_app,
                &task_client_id,
                &task_transfer_id,
                &task_protocol,
                runtime_id,
                &result,
            );
        });

        {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            store.register_transfer_task(
                &RuntimeIdentity {
                    session_id: internal_id.clone(),
                    runtime_id,
                },
                handle,
            )?;
        }
        emit_transfer_started(
            &app,
            &client_id,
            &transfer_id,
            &protocol,
            "send",
            runtime_id,
        );
        let _ = start_tx.send(());
        Ok(ack)
    }

    async fn execute_receive(
        &self,
        app: AppHandle,
        ctx: ReceiveContext,
        client_id: String,
    ) -> Result<TransferStartAck, String> {
        let ReceiveProtocolOptions::Auxiliary { provider_id } = &ctx.protocol_options else {
            return Err("侧通道文件传输需要 Auxiliary 设置".into());
        };
        let state = app.try_state::<AppState>().ok_or("无法获取应用状态")?;
        let internal_id = ctx.session_id.clone();
        let transfer_id = uuid::Uuid::new_v4().to_string();
        let (ft, cancel_flag, runtime_id) = {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            let not_found = store.session_not_found(&internal_id);
            let handle = store.get_session_mut(&internal_id).ok_or(not_found)?;
            if handle.state != SessionState::Connected || handle.runtime_id != ctx.runtime_id {
                return Err("会话未连接".into());
            }
            let ft = handle
                .file_transfer
                .clone()
                .ok_or_else(|| "此会话不支持侧通道文件传输".to_string())?;
            if ft.provider_id() != provider_id.as_deref() {
                return Err("文件传输连接已变化，请刷新远端目录".into());
            }
            let runtime_id = handle.runtime_id;
            let cancel_flag = store.transfer_start(&internal_id, &transfer_id)?;
            (ft, cancel_flag, runtime_id)
        };
        let protocol = ft.protocol().to_string();
        let ack = TransferStartAck {
            runtime_id,
            transfer_id: transfer_id.clone(),
        };
        let broadcaster = spawn_progress_broadcaster(
            app.clone(),
            ctx.progress_rx,
            client_id.clone(),
            transfer_id.clone(),
            runtime_id,
        );
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();

        let task_app = app.clone();
        let task_internal_id = internal_id.clone();
        let task_client_id = client_id.clone();
        let task_protocol = protocol.clone();
        let task_transfer_id = transfer_id.clone();
        let download_dir = ctx.download_dir;
        let remote_paths = ctx.remote_paths;
        let options = ctx.options;
        let progress_tx = ctx.progress_tx;
        let handle = tokio::spawn(async move {
            if start_rx.await.is_err() {
                drop(progress_tx);
                let _ = broadcaster.await;
                release_transfer_slot(&task_app, &task_internal_id, &task_transfer_id, runtime_id);
                return;
            }
            let mut guard = PanicGuard::new(
                task_app.clone(),
                task_internal_id,
                task_client_id.clone(),
                task_protocol.clone(),
                task_transfer_id.clone(),
                runtime_id,
            );
            let result = ft
                .receive(
                    &download_dir,
                    &remote_paths,
                    &options,
                    progress_tx.clone(),
                    cancel_flag,
                )
                .await;
            drop(progress_tx);
            let _ = broadcaster.await;
            guard.complete();
            emit_transfer_finished(
                &task_app,
                &task_client_id,
                &task_transfer_id,
                &task_protocol,
                runtime_id,
                &result,
            );
        });

        {
            let mut store = state.session_store.lock().map_err(|e| e.to_string())?;
            store.register_transfer_task(
                &RuntimeIdentity {
                    session_id: internal_id.clone(),
                    runtime_id,
                },
                handle,
            )?;
        }
        emit_transfer_started(
            &app,
            &client_id,
            &transfer_id,
            &protocol,
            "receive",
            runtime_id,
        );
        let _ = start_tx.send(());
        Ok(ack)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed_result(name: &str, detail: &str) -> BatchFileResult {
        BatchFileResult {
            file_name: name.into(),
            status: BatchFileStatus::Failed,
            size: 0,
            error: Some(detail.into()),
        }
    }

    fn completed_result(name: &str) -> BatchFileResult {
        BatchFileResult {
            file_name: name.into(),
            status: BatchFileStatus::Completed,
            size: 8,
            error: None,
        }
    }

    #[test]
    fn partial_failure_summary_carries_failed_count_and_first_detail() {
        let result = Ok(vec![
            completed_result("ok.bin"),
            failed_result("bad.bin", "remote closed the connection"),
        ]);
        let (success, cancelled, error) = transfer_terminal_summary(&result);
        assert!(!success);
        assert!(!cancelled);
        let error = error.expect("partial failure must carry an error envelope");
        assert_eq!(error.code, "transfer_partial_failure");
        assert_eq!(error.params.get("failed").map(String::as_str), Some("1"));
        assert!(error
            .detail
            .contains("first failure: remote closed the connection"));
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "code": "transfer_partial_failure",
                "params": { "failed": "1" },
                "detail": error.detail,
            })
        );
    }

    #[test]
    fn successful_batch_has_no_error_envelope() {
        let result = Ok(vec![completed_result("ok.bin")]);
        assert_eq!(transfer_terminal_summary(&result), (true, false, None));
    }

    #[test]
    fn cancelled_transfer_keeps_a_dedicated_code_and_the_cancelled_flag() {
        let result: Result<Vec<BatchFileResult>, FileTransferError> =
            Err(FileTransferError::Cancelled);
        let (success, cancelled, error) = transfer_terminal_summary(&result);
        assert!(!success);
        assert!(cancelled);
        let error = error.expect("cancelled transfer must carry an error envelope");
        assert_eq!(error.code, "transfer_cancelled");
        assert!(!error.code.contains("failed"));
    }

    #[test]
    fn protocol_and_io_failures_use_transfer_failed_or_permission_denied() {
        let protocol: Result<Vec<BatchFileResult>, FileTransferError> =
            Err(FileTransferError::Protocol("checksum mismatch".into()));
        let (_, cancelled, error) = transfer_terminal_summary(&protocol);
        assert!(!cancelled);
        let error = error.unwrap();
        assert_eq!(error.code, "transfer_failed");
        assert!(error.detail.contains("checksum mismatch"));

        let denied: Result<Vec<BatchFileResult>, FileTransferError> = Err(FileTransferError::Io(
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "access denied"),
        ));
        let (_, _, error) = transfer_terminal_summary(&denied);
        assert_eq!(error.unwrap().code, "permission_denied");
    }

    #[test]
    fn finished_results_project_per_file_errors_to_envelopes_without_changing_fields() {
        let results = vec![
            completed_result("ok.bin"),
            failed_result("bad.bin", "disk full"),
            BatchFileResult {
                file_name: "skip.bin".into(),
                status: BatchFileStatus::Skipped,
                size: 0,
                error: None,
            },
        ];
        let value = serde_json::to_value(finished_results(&results)).unwrap();
        assert_eq!(
            value,
            serde_json::json!([
                { "file_name": "ok.bin", "status": "completed", "size": 8 },
                {
                    "file_name": "bad.bin",
                    "status": "failed",
                    "size": 0,
                    "error": {
                        "code": "transfer_file_failed",
                        "params": { "file": "bad.bin" },
                        "detail": "disk full",
                    },
                },
                { "file_name": "skip.bin", "status": "skipped", "size": 0 },
            ])
        );
    }
}
