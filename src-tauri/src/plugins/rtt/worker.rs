use super::backend::{open_backend, RttBackend};
use super::config::RttConfig;
use super::error::{RttError, RttErrorCode};
use super::model::{RttChannelInfo, RttChunkDto, RttPhase, RttReadChunk, StoredRttChunk};
use super::runtime::RttShared;
#[cfg(not(test))]
use super::systemview::{SystemViewPresentation, SystemViewPresenter};
use crate::embedded_debug::observation::now_ms;
use crate::embedded_debug::runtime::EmbeddedDebugManager;
use crate::kernel::log_engine::{
    session_log_is_active, try_send_session_log, DataDirection, DataLogEntry, LogEntry,
};
use crate::AppState;
use chrono::{Local, TimeZone};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

const PRESENTATION_FLUSH_INTERVAL: Duration = Duration::from_millis(25);
const SNAPSHOT_INTERVAL: Duration = Duration::from_secs(1);
const PRESENTATION_QUEUE_MAX_BYTES: usize = 256 * 1024;
const MAX_COMMANDS_PER_TICK: usize = 8;
const MAX_PENDING_WRITES: usize = 32;
const WRITE_QUANTUM_BYTES: usize = 4 * 1024;

pub(super) enum WorkerCommand {
    Write {
        channel_index: u32,
        data: Vec<u8>,
        reply: mpsc::SyncSender<Result<usize, RttError>>,
    },
    RefreshChannels {
        reply: mpsc::SyncSender<Result<Vec<RttChannelInfo>, RttError>>,
    },
    Shutdown {
        reply: mpsc::SyncSender<()>,
    },
}

#[cfg(not(test))]
pub(super) fn systemview_presenter(app: AppHandle, session_id: String) -> SystemViewPresenter {
    Arc::new(move |presentation| match presentation {
        SystemViewPresentation::Batch { events, snapshot } => {
            let _ = app.emit(
                "rtt-systemview-event",
                json!({
                    "kind": "batch",
                    "session_id": session_id,
                    "generation": snapshot.generation,
                    "channel_index": snapshot.channel_index,
                    "events": events,
                    "snapshot": snapshot,
                }),
            );
        }
        SystemViewPresentation::Snapshot { snapshot } => {
            let _ = app.emit(
                "rtt-systemview-event",
                json!({
                    "kind": "snapshot",
                    "session_id": session_id,
                    "generation": snapshot.generation,
                    "channel_index": snapshot.channel_index,
                    "snapshot": snapshot,
                }),
            );
        }
    })
}

pub(super) struct WorkerContext {
    pub config: RttConfig,
    pub embedded_debug: Arc<EmbeddedDebugManager>,
    pub app: AppHandle,
    pub identity: crate::session::RuntimeIdentity,
    pub shared: Arc<RttShared>,
    pub shutting_down: Arc<AtomicBool>,
    pub worker_exited: Arc<AtomicBool>,
}

struct PendingWrite {
    channel_index: u32,
    data: Vec<u8>,
    offset: usize,
    deadline: Instant,
    reply: mpsc::SyncSender<Result<usize, RttError>>,
}

pub(super) fn run(
    context: WorkerContext,
    command_rx: mpsc::Receiver<WorkerCommand>,
    startup_tx: mpsc::SyncSender<Result<(), RttError>>,
) {
    let WorkerContext {
        config,
        embedded_debug,
        app,
        identity,
        shared,
        shutting_down,
        worker_exited,
    } = context;
    let session_id = identity.session_id.clone();

    shared.set_phase(RttPhase::OpeningBackend);
    log::info!(
        "RTT connect start: session={}, backend={}, probe={}, target={}, wire={}, speed_khz={}, core={}, firmware={}, locator={}",
        session_id,
        config.backend.as_str(),
        config.probe_selector.as_deref().unwrap_or("auto"),
        config.target.as_deref().unwrap_or("-"),
        config.wire_protocol.as_str(),
        config
            .speed_khz
            .map(|value| value.to_string())
            .unwrap_or_else(|| "auto".to_string()),
        config.core_index,
        config.firmware_path.as_deref().unwrap_or("-"),
        config.locator.kind()
    );
    let mut backend = match open_backend(&config, &embedded_debug, &session_id) {
        Ok(backend) => backend,
        Err(error) => {
            shared.set_error(error.clone());
            worker_exited.store(true, Ordering::Release);
            let _ = startup_tx.send(Err(error));
            return;
        }
    };
    let descriptor = backend.descriptor();
    let channels = backend.channels().to_vec();
    log::info!(
        "RTT connected: session={}, backend={}, probe={}, target={}, control_block={}, channels={}",
        session_id,
        descriptor.kind,
        descriptor.probe.as_deref().unwrap_or("-"),
        descriptor.target.as_deref().unwrap_or("-"),
        descriptor.control_block_address.as_deref().unwrap_or("-"),
        channels.len()
    );
    shared.set_running(descriptor, channels);
    let _ = emit_snapshot(&app, &session_id, &shared);
    if startup_tx.send(Ok(())).is_err() {
        backend.shutdown();
        worker_exited.store(true, Ordering::Release);
        return;
    }

    let log_tx = app
        .state::<AppState>()
        .log_engine
        .lock()
        .ok()
        .map(|engine| engine.sender());
    let mut presentation = VecDeque::<StoredRttChunk>::new();
    let mut presentation_bytes = 0usize;
    let mut writes = VecDeque::<PendingWrite>::new();
    let mut last_flush = Instant::now();
    let mut last_snapshot = Instant::now();
    let mut fatal_error: Option<RttError> = None;
    let mut shutdown_reply: Option<mpsc::SyncSender<()>> = None;

    'worker: loop {
        for _ in 0..MAX_COMMANDS_PER_TICK {
            match command_rx.try_recv() {
                Ok(WorkerCommand::Write {
                    channel_index,
                    data,
                    reply,
                }) => {
                    if writes.len() >= MAX_PENDING_WRITES {
                        let _ = reply.send(Err(RttError::new(
                            RttErrorCode::RttWriteQueueFull,
                            "RTT 写入队列繁忙，请降低发送速率",
                        )));
                    } else {
                        writes.push_back(PendingWrite {
                            channel_index,
                            data,
                            offset: 0,
                            deadline: Instant::now() + config.write_timeout,
                            reply,
                        });
                    }
                }
                Ok(WorkerCommand::RefreshChannels { reply }) => {
                    let result = backend.refresh_channels();
                    match result.as_ref() {
                        Ok(channels) => {
                            log::info!(
                                "RTT channels refreshed: session={}, channels={}",
                                session_id,
                                channels.len()
                            );
                            shared.set_running(backend.descriptor(), channels.clone());
                            let _ = emit_snapshot(&app, &session_id, &shared);
                        }
                        Err(error) => {
                            log::warn!(
                                "RTT channel refresh failed: session={}, code={}, message={}",
                                session_id,
                                error.code.as_str(),
                                error.message
                            );
                        }
                    }
                    let _ = reply.send(result);
                }
                Ok(WorkerCommand::Shutdown { reply }) => {
                    shutdown_reply = Some(reply);
                    break 'worker;
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => break 'worker,
            }
        }

        let mut reads = Vec::<RttReadChunk>::new();
        if let Err(error) = backend.poll(&mut reads) {
            if error.is_transient_runtime_pressure() {
                shared.record_runtime_pressure();
            } else {
                fatal_error = Some(error);
                break;
            }
        }
        let had_reads = !reads.is_empty();
        for read in reads {
            let chunk = shared.record_rx(read.channel_index, read.data);
            let app_state = app.state::<AppState>();
            app_state.evidence_capture.record_external_bytes_if_active(
                &session_id,
                identity.runtime_id,
                false,
                chunk.data.clone(),
                Some(format!("RTT:{}", chunk.channel_index)),
                None,
            );
            // Forward only the selected RTT source channel so multi-channel streams never interleave.
            let signal_channel = shared.snapshot().automation_source_channel.unwrap_or(0);
            if chunk.channel_index == signal_channel {
                app_state.signal_pipeline.push_external_bytes_if_active(
                    &session_id,
                    identity.runtime_id,
                    chunk.channel_index,
                    &chunk.data,
                );
            }
            if let Some(sender) = log_tx.as_ref() {
                log_rtt_data(
                    sender,
                    &session_id,
                    DataDirection::RX,
                    chunk.channel_index,
                    &chunk.data,
                    chunk.timestamp_ms,
                );
            }
            presentation_bytes = presentation_bytes.saturating_add(chunk.data.len());
            presentation.push_back(chunk);
            while presentation_bytes > PRESENTATION_QUEUE_MAX_BYTES {
                let Some(dropped) = presentation.pop_front() else {
                    break;
                };
                presentation_bytes = presentation_bytes.saturating_sub(dropped.data.len());
                shared.record_presentation_drop(dropped.data.len());
            }
        }

        if let Some(error) = service_one_write(
            backend.as_mut(),
            &shared,
            &mut writes,
            log_tx.as_ref(),
            Some(&app),
            &session_id,
            identity.runtime_id,
        ) {
            fatal_error = Some(error);
            break;
        }

        if !presentation.is_empty() && last_flush.elapsed() >= PRESENTATION_FLUSH_INTERVAL {
            emit_presentation_batch(
                &app,
                &session_id,
                &shared,
                &mut presentation,
                &mut presentation_bytes,
            );
            last_flush = Instant::now();
        }
        if last_snapshot.elapsed() >= SNAPSHOT_INTERVAL {
            let _ = emit_snapshot(&app, &session_id, &shared);
            last_snapshot = Instant::now();
        }

        if had_reads {
            // A non-empty RTT poll means the target may already be refilling its small ring buffer.
            // Keep draining immediately; each backend poll is independently bounded and commands /
            // writes are serviced before the next poll. The shared debug-target scheduler remains
            // round-robin across services, while yield_now prevents this worker from monopolizing
            // its host thread. The configured poll interval is therefore an idle backoff only.
            std::thread::yield_now();
        } else {
            std::thread::sleep(config.poll_interval);
        }
    }

    emit_presentation_batch(
        &app,
        &session_id,
        &shared,
        &mut presentation,
        &mut presentation_bytes,
    );
    cancel_pending_writes(&mut writes);
    backend.shutdown();

    if let Some(error) = fatal_error {
        log::error!(
            "RTT runtime fault: session={}, code={}, message={}",
            session_id,
            error.code.as_str(),
            error.message
        );
        shared.set_error(error.clone());
        let _ = emit_snapshot(&app, &session_id, &shared);
        if !shutting_down.load(Ordering::Acquire) {
            notify_unexpected_disconnect(app, identity, error);
        }
    } else {
        shared.set_stopped();
        let _ = emit_snapshot(&app, &session_id, &shared);
        log::info!("RTT worker stopped: session={}", session_id);
    }

    worker_exited.store(true, Ordering::Release);
    if let Some(reply) = shutdown_reply {
        let _ = reply.send(());
    }
}

fn service_one_write(
    backend: &mut dyn RttBackend,
    shared: &Arc<RttShared>,
    writes: &mut VecDeque<PendingWrite>,
    log_tx: Option<&mpsc::SyncSender<LogEntry>>,
    app: Option<&AppHandle>,
    session_id: &str,
    runtime_id: crate::session::RuntimeId,
) -> Option<RttError> {
    let mut pending = writes.pop_front()?;

    if Instant::now() >= pending.deadline {
        let _ = pending.reply.send(Err(write_timeout(&pending)));
        return None;
    }

    let end = pending
        .offset
        .saturating_add(WRITE_QUANTUM_BYTES)
        .min(pending.data.len());
    match backend.write(pending.channel_index, &pending.data[pending.offset..end]) {
        Ok(count) => {
            let count = count.min(end.saturating_sub(pending.offset));
            if count > 0 {
                let written = &pending.data[pending.offset..pending.offset + count];
                if let Some(app_handle) = app {
                    app_handle
                        .state::<AppState>()
                        .evidence_capture
                        .record_external_bytes_if_active(
                            session_id,
                            runtime_id,
                            true,
                            written.to_vec(),
                            Some(format!("RTT:{}", pending.channel_index)),
                            None,
                        );
                }
                if let Some(sender) = log_tx {
                    log_rtt_data(
                        sender,
                        session_id,
                        DataDirection::TX,
                        pending.channel_index,
                        written,
                        now_ms(),
                    );
                }
            }
            pending.offset = pending.offset.saturating_add(count);
            shared.record_tx(count);
            if pending.offset >= pending.data.len() {
                let total = pending.data.len();
                let _ = pending.reply.send(Ok(total));
            } else if Instant::now() >= pending.deadline {
                let _ = pending.reply.send(Err(write_timeout(&pending)));
            } else {
                writes.push_back(pending);
            }
        }
        Err(error) => {
            let fatal = error.has_indeterminate_outcome();
            let _ = pending.reply.send(Err(error.clone()));
            if fatal {
                return Some(error);
            }
        }
    }
    None
}

fn write_timeout(pending: &PendingWrite) -> RttError {
    RttError::new(
        RttErrorCode::RttWriteTimeout,
        format!(
            "RTT Down Channel {} 写入超时（{}/{} bytes）",
            pending.channel_index,
            pending.offset,
            pending.data.len()
        ),
    )
}

fn cancel_pending_writes(writes: &mut VecDeque<PendingWrite>) {
    for pending in writes.drain(..) {
        let _ = pending.reply.send(Err(RttError::new(
            RttErrorCode::Cancelled,
            "RTT 会话正在关闭，未完成的写入已取消",
        )));
    }
}

fn log_rtt_data(
    sender: &mpsc::SyncSender<LogEntry>,
    session_id: &str,
    direction: DataDirection,
    channel_index: u32,
    payload: &[u8],
    timestamp_ms: u64,
) {
    if !session_log_is_active(session_id) {
        return;
    }
    let timestamp = Local
        .timestamp_millis_opt(timestamp_ms as i64)
        .single()
        .unwrap_or_else(Local::now);
    try_send_session_log(
        sender,
        DataLogEntry {
            session_id: session_id.to_string(),
            direction,
            stream: Some(format!("RTT:{channel_index}")),
            // The active Session Log writer owns the user's text/hex/dual rendering mode.
            data_mode: "raw".to_string(),
            encoding: "utf-8".to_string(),
            payload: payload.to_vec(),
            timestamp,
        },
    );
}

fn emit_presentation_batch(
    app: &AppHandle,
    session_id: &str,
    shared: &Arc<RttShared>,
    presentation: &mut VecDeque<StoredRttChunk>,
    presentation_bytes: &mut usize,
) {
    if presentation.is_empty() {
        return;
    }
    let batch_chunks = presentation.len();
    let batch_bytes = *presentation_bytes;
    let chunks = presentation
        .drain(..)
        .map(|chunk| RttChunkDto::from_stored(&chunk))
        .collect::<Vec<_>>();
    *presentation_bytes = 0;
    let generation = chunks.first().map_or(0, |chunk| chunk.generation);
    if app
        .emit(
            "rtt-event",
            json!({
                "kind": "batch",
                "session_id": session_id,
                "generation": generation,
                "chunks": chunks,
            }),
        )
        .is_err()
    {
        shared.record_presentation_drop_batch(batch_chunks, batch_bytes);
    }
}

fn emit_snapshot(app: &AppHandle, session_id: &str, shared: &Arc<RttShared>) -> Result<(), ()> {
    app.emit(
        "rtt-event",
        json!({
            "kind": "snapshot",
            "session_id": session_id,
            "generation": shared.generation(),
            "snapshot": shared.snapshot(),
        }),
    )
    .map_err(|_| ())
}

fn notify_unexpected_disconnect(
    app: AppHandle,
    identity: crate::session::RuntimeIdentity,
    error: RttError,
) {
    std::thread::spawn(move || {
        let state: State<'_, AppState> = app.state();
        state
            .evidence_capture
            .stop_for_session_with_reason(&identity.session_id, "session_closed");
        state
            .signal_pipeline
            .stop_live_nonblocking(&identity.session_id);
        let cleanup = state
            .session_store
            .lock()
            .ok()
            .and_then(|mut store| store.mark_disconnected(&identity));
        let Some(cleanup) = cleanup else {
            return;
        };
        cleanup.schedule();
        let _ = app.emit(
            "session-disconnected",
            json!({
                "session_id": identity.session_id,
                "runtime_id": identity.runtime_id,
                "reason": error.message,
                "disconnect_info": {
                    "kind": "io_error",
                    "reason": error.message,
                    "retain_terminal": true,
                    "plugin_error_code": error.code.as_str(),
                }
            }),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::rtt::model::{
        RttBackendCapabilities, RttBackendDescriptor, RttChannelInfo, RttSnapshot,
    };

    struct PartialWriteBackend {
        channels: Vec<RttChannelInfo>,
        max_write: usize,
        written: Vec<u8>,
    }

    impl RttBackend for PartialWriteBackend {
        fn descriptor(&self) -> RttBackendDescriptor {
            RttBackendDescriptor {
                kind: "mock".into(),
                display_name: "Mock".into(),
                target: None,
                probe: None,
                control_block_address: None,
                capabilities: RttBackendCapabilities::default(),
            }
        }

        fn channels(&self) -> &[RttChannelInfo] {
            &self.channels
        }

        fn poll(&mut self, _output: &mut Vec<RttReadChunk>) -> Result<(), RttError> {
            Ok(())
        }

        fn write(&mut self, _channel_index: u32, data: &[u8]) -> Result<usize, RttError> {
            let count = data.len().min(self.max_write);
            self.written.extend_from_slice(&data[..count]);
            Ok(count)
        }

        fn refresh_channels(&mut self) -> Result<Vec<RttChannelInfo>, RttError> {
            Ok(self.channels.clone())
        }
    }

    #[test]
    fn write_scheduler_handles_partial_backend_writes_without_busy_loop() {
        let mut backend = PartialWriteBackend {
            channels: Vec::new(),
            max_write: 2,
            written: Vec::new(),
        };
        let shared = Arc::new(RttShared::new());
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let payload = b"partial RTT write".to_vec();
        let mut writes = VecDeque::from([PendingWrite {
            channel_index: 0,
            data: payload.clone(),
            offset: 0,
            deadline: Instant::now() + Duration::from_secs(1),
            reply: reply_tx,
        }]);

        while !writes.is_empty() {
            assert!(service_one_write(
                &mut backend,
                &shared,
                &mut writes,
                None,
                None,
                "test",
                crate::session::RuntimeId(1),
            )
            .is_none());
        }

        assert_eq!(reply_rx.recv().unwrap().unwrap(), payload.len());
        assert_eq!(backend.written, payload);
        let snapshot: RttSnapshot = shared.snapshot();
        assert_eq!(snapshot.tx_bytes, payload.len() as u64);
    }

    #[test]
    fn presentation_drop_is_not_counted_as_history_loss() {
        let shared = RttShared::new();
        shared.record_presentation_drop(12);
        let snapshot = shared.snapshot();
        assert_eq!(snapshot.dropped_presentation_chunks, 1);
        assert_eq!(snapshot.dropped_presentation_bytes, 12);
        assert_eq!(snapshot.evicted_history_chunks, 0);
    }
}
