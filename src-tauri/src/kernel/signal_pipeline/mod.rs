//! Shared Rust Signal Pipeline: Framing -> Signal Extractor -> 10k Ring Buffer -> 20 Hz Push.
//!
//! Protocol-agnostic kernel service reused by live DataPlane sessions, RTT multi-channel streams,
//! Modbus Watch structured points, and offline `.tauterm-capture.jsonl` replay analysis.

pub mod extractor;
pub mod framing;
pub mod model;
pub mod ring;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::session::RuntimeId;
use crate::transport::{ClockDomain, DataPlaneEvent, DataPlaneSubscription, EventTimestamp};

use extractor::CompiledExtractor;
use framing::ByteFramer;
use model::{ExtractorConfig, FramingMode, SignalBatchPayload};
use ring::SignalStore;

pub use model::{LIVE_ENVELOPE_POINTS, LIVE_PUSH_INTERVAL_MS};

pub const LIVE_PUSH_INTERVAL: Duration = Duration::from_millis(LIVE_PUSH_INTERVAL_MS); // 20 Hz
const SIDE_CHANNEL_CAPACITY: usize = 2048;
const MAX_RETAINED_STORES: usize = 16;

enum PipelineSideMessage {
    RawBytes {
        t_ms: f64,
        bytes: Vec<u8>,
        gap_epoch: u64,
        source_channel: u32,
    },
    StructuredSample {
        t_ms: f64,
        channel: String,
        value: f64,
        gap_epoch: u64,
    },
    /// A structured source (for example a Modbus Watch poll) failed: the channel timeline gets an
    /// explicit gap instead of a silent hole or a stale repeated value.
    StructuredGap {
        t_ms: f64,
        channel: String,
        gap_epoch: u64,
    },
    Clear,
}

/// Ordered offline input for the canonical signal pipeline. A gap is a first-class discontinuity:
/// it discards any partial frame and contributes to dropped-frame accounting.
#[derive(Debug, Clone)]
pub enum SignalInputEvent {
    Data {
        mono_ns: u64,
        bytes: Vec<u8>,
    },
    Gap {
        mono_ns: u64,
        dropped_events: u64,
        dropped_bytes: u64,
    },
}

/// Ordered offline replay input tagged with the logical RX channel that produced it.
/// `Gap` events are channel-agnostic discontinuities; they apply to the selected logical stream.
#[derive(Debug, Clone)]
pub struct SignalReplayInput {
    pub channel: Option<String>,
    pub event: SignalInputEvent,
}

/// Why an offline replay could not be mapped to exactly one logical signal stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignalReplayError {
    InvalidConfig(String),
    /// The archive carries more than one named RX channel and none was selected.
    ChannelRequired {
        channels: Vec<String>,
    },
    /// The requested channel is not one of the archive's named RX channels.
    ChannelNotFound {
        requested: String,
        channels: Vec<String>,
    },
}

impl SignalReplayError {
    pub fn detail(&self) -> String {
        match self {
            Self::InvalidConfig(detail) => detail.clone(),
            Self::ChannelRequired { channels } => format!(
                "replay contains multiple RX channels ({}) and no channel was selected",
                channels.join(", ")
            ),
            Self::ChannelNotFound {
                requested,
                channels,
            } => {
                if channels.is_empty() {
                    format!(
                        "replay RX channel '{requested}' was not found; the archive has no named RX channels"
                    )
                } else {
                    format!(
                        "replay RX channel '{requested}' was not found (available: {})",
                        channels.join(", ")
                    )
                }
            }
        }
    }
}

impl std::fmt::Display for SignalReplayError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail())
    }
}

/// Resolve an optional requested channel against the archive's named RX channels.
///
/// A single-stream archive (`<= 1` named channel) always maps to one logical stream; a
/// multi-channel archive must name the selected channel explicitly. An empty/whitespace request
/// counts as "not selected".
pub fn resolve_replay_channel(
    rx_channels: &[String],
    requested: Option<&str>,
) -> Result<Option<String>, SignalReplayError> {
    let requested = requested.filter(|channel| !channel.trim().is_empty());
    match requested {
        Some(channel) => {
            if rx_channels.iter().any(|candidate| candidate == channel) {
                Ok(Some(channel.to_string()))
            } else {
                Err(SignalReplayError::ChannelNotFound {
                    requested: channel.to_string(),
                    channels: rx_channels.to_vec(),
                })
            }
        }
        None if rx_channels.len() > 1 => Err(SignalReplayError::ChannelRequired {
            channels: rx_channels.to_vec(),
        }),
        None => Ok(None),
    }
}

struct ActivePipeline {
    pipeline_id: u64,
    session_id: String,
    runtime_id: RuntimeId,
    started_at: Instant,
    /// Host monotonic clock (`EventTimestamp::now_host().mono_ns`) captured when the pipeline
    /// start begins, before any previous pipeline is stopped. Live sample timestamps are event
    /// timestamps relative to this base, never the worker's processing time, so a delivery backlog
    /// (including bytes queued while an older pipeline drains) cannot collapse the time axis or
    /// inflate Hz.
    mono_base_ns: u64,
    stop_flag: Arc<AtomicBool>,
    side_tx: mpsc::SyncSender<PipelineSideMessage>,
    store: Arc<Mutex<SignalStore>>,
    framer_drops: Arc<AtomicU64>,
    gap_drops: Arc<AtomicU64>,
    side_gap_bytes: Arc<AtomicU64>,
    side_gap_epoch: Arc<AtomicU64>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

/// Convert a DataPlane event timestamp into pipeline-relative milliseconds.
///
/// Host monotonic timestamps are the authoritative stream clock: they are captured when the
/// transport receives the bytes, so a slow consumer or subscription backlog changes only when the
/// event is processed, never its sample time. Non-host clock domains (for example target cycles)
/// have no shared epoch with the host, so only those fall back to wall-clock elapsed time.
fn sample_time_ms(timestamp: EventTimestamp, mono_base_ns: u64, started_at: Instant) -> f64 {
    match timestamp.clock_domain {
        ClockDomain::HostMonotonic => {
            timestamp.mono_ns.saturating_sub(mono_base_ns) as f64 / 1_000_000.0
        }
        ClockDomain::TargetCycles => started_at.elapsed().as_secs_f64() * 1000.0,
    }
}

/// Feed one completed frame through the compiled extractor into the store.
///
/// A frame that fails strict extraction increments `parse_errors` and contributes no samples.
fn ingest_frame(
    store: &mut SignalStore,
    extractor: &CompiledExtractor,
    extracted: &mut Vec<(String, f64)>,
    t_ms: f64,
    frame: &[u8],
) {
    store.total_frames = store.total_frames.saturating_add(1);
    if extractor.extract(frame, extracted).is_ok() {
        for (channel, value) in extracted.iter() {
            store.push_sample(t_ms, channel, *value);
        }
    } else {
        store.parse_errors = store.parse_errors.saturating_add(1);
    }
}

/// Detect a side-channel gap epoch advance and return the loss it represents.
///
/// Every side message carries the producer's gap epoch. When an overflow drops an item, the
/// producer advances the epoch and accumulates dropped bytes; the worker detects the epoch change
/// and resets the framer before processing the first post-gap item, so partial pre-gap frames are
/// never stitched with data after the drop. The event count is the epoch delta; the byte count is
/// the matching delta of the producer's dropped-byte counter.
fn apply_side_gap_epoch(
    framer: &mut ByteFramer,
    last_epoch: &mut u64,
    incoming_epoch: u64,
    framer_drops: &AtomicU64,
    total_gap_bytes: u64,
    last_gap_bytes: &mut u64,
) -> Option<(u64, u64)> {
    if incoming_epoch <= *last_epoch {
        return None;
    }
    let dropped_events = incoming_epoch - *last_epoch;
    *last_epoch = incoming_epoch;
    let dropped_bytes = total_gap_bytes.saturating_sub(*last_gap_bytes);
    *last_gap_bytes = total_gap_bytes;
    framer.reset_on_gap();
    framer_drops.store(framer.dropped_frames(), Ordering::Relaxed);
    Some((dropped_events, dropped_bytes))
}

/// Reset framing when a multiplexed source (for example an RTT automation receive channel)
/// switches to a different channel. Bytes from two channels must never be joined into one frame.
fn apply_source_channel_switch(
    framer: &mut ByteFramer,
    last_source: &mut Option<u32>,
    incoming_source: u32,
    framer_drops: &AtomicU64,
) -> bool {
    if last_source.is_some_and(|previous| previous == incoming_source) {
        return false;
    }
    let switched = last_source.replace(incoming_source).is_some();
    if !switched {
        return false;
    }
    framer.reset_on_gap();
    framer_drops.store(framer.dropped_frames(), Ordering::Relaxed);
    true
}

/// Account one item dropped because the bounded side-channel queue was full.
fn note_side_queue_drop(
    gap_drops: &AtomicU64,
    side_gap_bytes: &AtomicU64,
    side_gap_epoch: &AtomicU64,
    dropped_bytes: u64,
) {
    gap_drops.fetch_add(1, Ordering::Relaxed);
    side_gap_bytes.fetch_add(dropped_bytes, Ordering::Relaxed);
    side_gap_epoch.fetch_add(1, Ordering::AcqRel);
}

/// Mutable state owned by a live signal worker. Keeping the side-channel, DataPlane, and
/// structured paths in one state machine guarantees they share one framer, store, and gap clock.
struct WorkerState {
    framer: ByteFramer,
    extractor: CompiledExtractor,
    store: Arc<Mutex<SignalStore>>,
    framer_drops: Arc<AtomicU64>,
    gap_drops: Arc<AtomicU64>,
    side_gap_epoch: Arc<AtomicU64>,
    side_gap_bytes: Arc<AtomicU64>,
    extracted: Vec<(String, f64)>,
    last_source_channel: Option<u32>,
    last_side_gap_epoch: u64,
    last_side_gap_bytes: u64,
    dirty: bool,
}

impl WorkerState {
    fn new(
        framer: ByteFramer,
        extractor: CompiledExtractor,
        store: Arc<Mutex<SignalStore>>,
        framer_drops: Arc<AtomicU64>,
        gap_drops: Arc<AtomicU64>,
        side_gap_epoch: Arc<AtomicU64>,
        side_gap_bytes: Arc<AtomicU64>,
    ) -> Self {
        Self {
            framer,
            extractor,
            store,
            framer_drops,
            gap_drops,
            side_gap_epoch,
            side_gap_bytes,
            extracted: Vec::with_capacity(8),
            last_source_channel: None,
            last_side_gap_epoch: 0,
            last_side_gap_bytes: 0,
            dirty: false,
        }
    }

    fn process_bytes(&mut self, t_ms: f64, bytes: &[u8]) {
        let framer = &mut self.framer;
        let previous_drops = framer.dropped_frames();
        let mut saw_frame = false;
        if let Ok(mut guard) = self.store.lock() {
            let extractor = &self.extractor;
            let extracted = &mut self.extracted;
            framer.push(bytes, |frame| {
                ingest_frame(&mut guard, extractor, extracted, t_ms, frame);
                saw_frame = true;
            });
        }
        if saw_frame {
            self.dirty = true;
        }
        let current_drops = framer.dropped_frames();
        if current_drops != previous_drops {
            self.framer_drops.store(current_drops, Ordering::Relaxed);
            self.dirty = true;
        }
    }

    fn record_gap_all_channels(&mut self, t_ms: f64, dropped_events: u64, dropped_bytes: u64) {
        if !t_ms.is_finite() {
            return;
        }
        if let Ok(mut guard) = self.store.lock() {
            guard.record_gap(t_ms, dropped_events, dropped_bytes);
            self.dirty = true;
        }
    }

    fn record_channel_gap(
        &mut self,
        t_ms: f64,
        channel: &str,
        dropped_events: u64,
        dropped_bytes: u64,
    ) {
        if !t_ms.is_finite() || channel.trim().is_empty() {
            return;
        }
        if let Ok(mut guard) = self.store.lock() {
            guard.record_channel_gap(t_ms, channel, dropped_events, dropped_bytes);
            self.dirty = true;
        }
    }

    fn handle_side_gap_epoch(&mut self, t_ms: f64, incoming_epoch: u64) -> bool {
        let total_gap_bytes = self.side_gap_bytes.load(Ordering::Acquire);
        let Some((dropped_events, dropped_bytes)) = apply_side_gap_epoch(
            &mut self.framer,
            &mut self.last_side_gap_epoch,
            incoming_epoch,
            &self.framer_drops,
            total_gap_bytes,
            &mut self.last_side_gap_bytes,
        ) else {
            return false;
        };
        self.record_gap_all_channels(t_ms, dropped_events, dropped_bytes);
        true
    }

    fn handle_side_message(&mut self, message: PipelineSideMessage) {
        match message {
            PipelineSideMessage::RawBytes {
                t_ms,
                bytes,
                gap_epoch,
                source_channel,
            } => {
                if apply_source_channel_switch(
                    &mut self.framer,
                    &mut self.last_source_channel,
                    source_channel,
                    &self.framer_drops,
                ) {
                    // Switching the selected RTT source changes the logical stream: mark the
                    // boundary so the plot never connects samples from two different channels.
                    self.record_gap_all_channels(t_ms, 0, 0);
                }
                self.handle_side_gap_epoch(t_ms, gap_epoch);
                self.process_bytes(t_ms, &bytes);
            }
            PipelineSideMessage::StructuredSample {
                t_ms,
                channel,
                value,
                gap_epoch,
            } => {
                self.handle_side_gap_epoch(t_ms, gap_epoch);
                if let Ok(mut guard) = self.store.lock() {
                    guard.total_frames = guard.total_frames.saturating_add(1);
                    guard.push_sample(t_ms, &channel, value);
                    self.dirty = true;
                }
            }
            PipelineSideMessage::StructuredGap {
                t_ms,
                channel,
                gap_epoch,
            } => {
                self.handle_side_gap_epoch(t_ms, gap_epoch);
                // One expected poll sample was lost: mark a gap for that row only.
                self.record_channel_gap(t_ms, &channel, 1, 0);
            }
            PipelineSideMessage::Clear => {
                self.framer.clear();
                self.framer_drops.store(0, Ordering::Relaxed);
                self.gap_drops.store(0, Ordering::Relaxed);
                if let Ok(mut guard) = self.store.lock() {
                    guard.clear();
                    self.dirty = true;
                }
                self.last_source_channel = None;
                self.last_side_gap_epoch = self.side_gap_epoch.load(Ordering::Acquire);
                self.last_side_gap_bytes = self.side_gap_bytes.load(Ordering::Acquire);
            }
        }
    }

    /// Returns `true` when the DataPlane subscription closed and the worker must finish.
    fn handle_data_plane_event(
        &mut self,
        event: DataPlaneEvent,
        mono_base_ns: u64,
        started_at: Instant,
    ) -> bool {
        match event {
            DataPlaneEvent::Data { payload, timestamp } => {
                let t_ms = sample_time_ms(timestamp, mono_base_ns, started_at);
                self.process_bytes(t_ms, payload.as_ref());
                false
            }
            DataPlaneEvent::Gap {
                dropped_events,
                dropped_bytes,
                timestamp,
                ..
            } => {
                self.gap_drops.fetch_add(dropped_events, Ordering::Relaxed);
                let t_ms = sample_time_ms(timestamp, mono_base_ns, started_at);
                self.framer.reset_on_gap();
                self.framer_drops
                    .store(self.framer.dropped_frames(), Ordering::Relaxed);
                self.record_gap_all_channels(t_ms, dropped_events, dropped_bytes);
                self.dirty = true;
                false
            }
            DataPlaneEvent::Tx { .. } => false,
            DataPlaneEvent::Closed(_) => true,
        }
    }
}

impl ActivePipeline {
    fn dropped_total(&self) -> u64 {
        self.framer_drops
            .load(Ordering::Relaxed)
            .saturating_add(self.gap_drops.load(Ordering::Relaxed))
    }

    fn snapshot(&self, max_points: usize, active: bool) -> SignalBatchPayload {
        let (parse_errors, total_frames, dropped_channel_samples, channels) = self
            .store
            .lock()
            .map(|store| {
                (
                    store.parse_errors,
                    store.total_frames,
                    store.dropped_channel_samples,
                    store.snapshots(max_points),
                )
            })
            .unwrap_or_default();
        SignalBatchPayload {
            session_id: self.session_id.clone(),
            runtime_id: self.runtime_id,
            active,
            parse_errors,
            dropped_frames: self.dropped_total(),
            dropped_channel_samples,
            total_frames,
            channels,
        }
    }
}

pub type BatchEmitHook = Box<dyn Fn(SignalBatchPayload) + Send>;

struct RetainedEntry {
    order: u64,
    store: Arc<Mutex<SignalStore>>,
}

pub struct SignalPipelineManager {
    active: Arc<Mutex<HashMap<String, Arc<ActivePipeline>>>>,
    retained: Arc<Mutex<HashMap<String, RetainedEntry>>>,
    next_id: AtomicU64,
    /// Serializes start/stop for the manager so concurrent starts cannot overwrite and orphan a
    /// live pipeline entry (and its DataPlane subscription).
    lifecycle: Mutex<()>,
}

impl Default for SignalPipelineManager {
    fn default() -> Self {
        Self::new()
    }
}

fn retain_store(
    retained: &Mutex<HashMap<String, RetainedEntry>>,
    session_id: &str,
    order: u64,
    store: Arc<Mutex<SignalStore>>,
) {
    if let Ok(mut map) = retained.lock() {
        while map.len() >= MAX_RETAINED_STORES && !map.contains_key(session_id) {
            let oldest = map
                .iter()
                .min_by_key(|(_, entry)| entry.order)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(key) => {
                    map.remove(&key);
                }
                None => break,
            }
        }
        map.insert(session_id.to_string(), RetainedEntry { order, store });
    }
}

impl SignalPipelineManager {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            retained: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            lifecycle: Mutex::new(()),
        }
    }

    /// Start (or replace) a live signal extraction pipeline for `(session_id, runtime_id)`.
    /// Blocking stop of any prior pipeline on the same session happens outside the lock.
    pub fn start_live(
        &self,
        session_id: String,
        runtime_id: RuntimeId,
        framing: FramingMode,
        extractor: ExtractorConfig,
        subscription: Option<DataPlaneSubscription>,
        on_batch: BatchEmitHook,
    ) -> Result<SignalBatchPayload, String> {
        let framer = ByteFramer::new(&framing)?;
        let compiled_extractor = CompiledExtractor::compile(&extractor)?;
        // Capture the event-time origin before the lifecycle lock: bytes accepted by the new
        // subscription while an older pipeline is being stopped still carry the same host
        // monotonic clock and must keep their real spacing once the worker catches up.
        let started_at = Instant::now();
        let mono_base_ns = EventTimestamp::now_host().mono_ns;

        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Stop any existing pipeline on the same session cleanly before starting the new one.
        let _ = self.stop_live_locked(&session_id, None);
        self.drop_retained(&session_id);

        let pipeline_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (side_tx, side_rx) = mpsc::sync_channel(SIDE_CHANNEL_CAPACITY);
        let store = Arc::new(Mutex::new(SignalStore::default()));
        let framer_drops = Arc::new(AtomicU64::new(0));
        let gap_drops = Arc::new(AtomicU64::new(0));
        let side_gap_bytes = Arc::new(AtomicU64::new(0));
        let side_gap_epoch = Arc::new(AtomicU64::new(0));

        let entry = Arc::new(ActivePipeline {
            pipeline_id,
            session_id: session_id.clone(),
            runtime_id,
            started_at,
            mono_base_ns,
            stop_flag: stop_flag.clone(),
            side_tx,
            store: store.clone(),
            framer_drops: framer_drops.clone(),
            gap_drops: gap_drops.clone(),
            side_gap_bytes: side_gap_bytes.clone(),
            side_gap_epoch: side_gap_epoch.clone(),
            join_handle: Mutex::new(None),
        });

        {
            let mut active = self
                .active
                .lock()
                .map_err(|error| format!("signal pipeline lock poisoned: {error}"))?;
            active.insert(session_id.clone(), entry.clone());
        }

        let worker_sid = session_id.clone();
        let worker_stop = stop_flag.clone();
        let worker_store = store.clone();
        let worker_framer_drops = framer_drops.clone();
        let worker_gap_drops = gap_drops.clone();
        let worker_side_gap_bytes = side_gap_bytes.clone();
        let worker_side_gap_epoch = side_gap_epoch.clone();
        let active_map = Arc::clone(&self.active);
        let retained_map = Arc::clone(&self.retained);
        let handle = std::thread::Builder::new()
            .name(format!(
                "tauterm-sig-{}",
                &session_id[..session_id.len().min(8)]
            ))
            .spawn(move || {
                let mut state = WorkerState::new(
                    framer,
                    compiled_extractor,
                    worker_store.clone(),
                    worker_framer_drops.clone(),
                    worker_gap_drops.clone(),
                    worker_side_gap_epoch,
                    worker_side_gap_bytes,
                );
                let mut last_push = Instant::now();

                loop {
                    while let Ok(message) = side_rx.try_recv() {
                        state.handle_side_message(message);
                    }

                    if worker_stop.load(Ordering::Acquire) {
                        break;
                    }

                    if let Some(subscription) = subscription.as_ref() {
                        match subscription.recv_timeout(Duration::from_millis(15)) {
                            Ok(event) => {
                                if state.handle_data_plane_event(event, mono_base_ns, started_at) {
                                    break;
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    } else {
                        match side_rx.recv_timeout(Duration::from_millis(15)) {
                            Ok(message) => state.handle_side_message(message),
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }

                    if state.dirty && last_push.elapsed() >= LIVE_PUSH_INTERVAL {
                        if let Ok(guard) = state.store.lock() {
                            let dropped_frames = state
                                .framer_drops
                                .load(Ordering::Relaxed)
                                .saturating_add(state.gap_drops.load(Ordering::Relaxed));
                            on_batch(SignalBatchPayload {
                                session_id: worker_sid.clone(),
                                runtime_id,
                                active: true,
                                parse_errors: guard.parse_errors,
                                dropped_frames,
                                dropped_channel_samples: guard.dropped_channel_samples,
                                total_frames: guard.total_frames,
                                channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                            });
                        }
                        state.dirty = false;
                        last_push = Instant::now();
                    }
                }

                // Mark inactive, preserve samples for post-stop CSV export, and evict from `active`.
                worker_stop.store(true, Ordering::Release);
                if let Some((events, bytes)) = subscription
                    .as_ref()
                    .and_then(|sub| sub.disconnect_reason())
                    .map(|reason| reason.unreported_gap_counts())
                    .filter(|(events, _)| *events > 0)
                {
                    // The transport detached this subscriber while its queue was full; the
                    // unreported dropped events are still real acquisition loss.
                    worker_gap_drops.fetch_add(events, Ordering::Relaxed);
                    let t_ms = sample_time_ms(EventTimestamp::now_host(), mono_base_ns, started_at);
                    state.record_gap_all_channels(t_ms, events, bytes);
                }
                retain_store(
                    &retained_map,
                    &worker_sid,
                    pipeline_id,
                    Arc::clone(&worker_store),
                );
                if let Ok(mut map) = active_map.lock() {
                    if map
                        .get(&worker_sid)
                        .is_some_and(|cur| cur.pipeline_id == pipeline_id)
                    {
                        map.remove(&worker_sid);
                    }
                }

                if let Ok(guard) = state.store.lock() {
                    let dropped_frames = state
                        .framer_drops
                        .load(Ordering::Relaxed)
                        .saturating_add(state.gap_drops.load(Ordering::Relaxed));
                    on_batch(SignalBatchPayload {
                        session_id: worker_sid.clone(),
                        runtime_id,
                        active: false,
                        parse_errors: guard.parse_errors,
                        dropped_frames,
                        dropped_channel_samples: guard.dropped_channel_samples,
                        total_frames: guard.total_frames,
                        channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                    });
                };
            })
            .map_err(|error| {
                if let Ok(mut active) = self.active.lock() {
                    if active
                        .get(&entry.session_id)
                        .is_some_and(|cur| cur.pipeline_id == pipeline_id)
                    {
                        active.remove(&entry.session_id);
                    }
                }
                format!("spawn signal pipeline worker failed: {error}")
            })?;

        if let Ok(mut slot) = entry.join_handle.lock() {
            *slot = Some(handle);
        }

        Ok(entry.snapshot(LIVE_ENVELOPE_POINTS, true))
    }

    pub fn stop_live(&self, session_id: &str, expected_runtime_id: Option<RuntimeId>) -> bool {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.stop_live_locked(session_id, expected_runtime_id)
    }

    fn stop_live_locked(&self, session_id: &str, expected_runtime_id: Option<RuntimeId>) -> bool {
        let entry = {
            let Ok(mut active) = self.active.lock() else {
                return false;
            };
            if let Some(expected) = expected_runtime_id {
                if active
                    .get(session_id)
                    .is_some_and(|cur| cur.runtime_id != expected)
                {
                    return false;
                }
            }
            active.remove(session_id)
        };
        let Some(entry) = entry else {
            return false;
        };
        retain_store(
            &self.retained,
            session_id,
            entry.pipeline_id,
            Arc::clone(&entry.store),
        );
        entry.stop_flag.store(true, Ordering::Release);
        let join = entry
            .join_handle
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(handle) = join {
            let _ = handle.join();
        }
        true
    }

    /// Non-blocking signal for disconnect paths so RTT/Modbus workers exit promptly.
    pub fn stop_live_nonblocking(&self, session_id: &str) {
        if let Ok(active) = self.active.lock() {
            if let Some(entry) = active.get(session_id) {
                entry.stop_flag.store(true, Ordering::Release);
            }
        }
    }

    /// Signal and join all live workers (called from `RunEvent::Exit`).
    pub fn shutdown_all(&self) {
        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entries: Vec<Arc<ActivePipeline>> = {
            let Ok(mut active) = self.active.lock() else {
                return;
            };
            active.drain().map(|(_, entry)| entry).collect()
        };
        for entry in &entries {
            entry.stop_flag.store(true, Ordering::Release);
        }
        for entry in entries {
            let join = entry
                .join_handle
                .lock()
                .ok()
                .and_then(|mut slot| slot.take());
            if let Some(handle) = join {
                let _ = handle.join();
            }
        }
        if let Ok(mut retained) = self.retained.lock() {
            retained.clear();
        }
    }

    pub fn drop_retained(&self, session_id: &str) {
        if let Ok(mut retained) = self.retained.lock() {
            retained.remove(session_id);
        }
    }

    pub fn clear_live(&self, session_id: &str, expected_runtime_id: Option<RuntimeId>) -> bool {
        let side_tx = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if expected_runtime_id.is_some_and(|rid| entry.runtime_id != rid) {
                return None;
            }
            Some(entry.side_tx.clone())
        });
        if let Some(tx) = side_tx {
            let _ = tx.try_send(PipelineSideMessage::Clear);
            return true;
        }
        self.drop_retained(session_id);
        false
    }

    pub fn get_snapshot(
        &self,
        session_id: &str,
        expected_runtime_id: Option<RuntimeId>,
        max_points: usize,
    ) -> Option<SignalBatchPayload> {
        let entry = self.active.lock().ok().and_then(|active| {
            let item = active.get(session_id)?;
            if expected_runtime_id.is_some_and(|rid| item.runtime_id != rid) {
                return None;
            }
            Some(item.clone())
        })?;
        let is_active = !entry.stop_flag.load(Ordering::Acquire);
        Some(entry.snapshot(max_points, is_active))
    }

    pub fn export_live_csv(&self, session_id: &str, dest: &Path) -> Result<usize, String> {
        let store_arc = self
            .active
            .lock()
            .ok()
            .and_then(|active| active.get(session_id).map(|e| Arc::clone(&e.store)))
            .or_else(|| {
                self.retained
                    .lock()
                    .ok()
                    .and_then(|map| map.get(session_id).map(|e| Arc::clone(&e.store)))
            })
            .ok_or_else(|| "no signal samples available for this session".to_string())?;
        let store = store_arc
            .lock()
            .map_err(|error| format!("signal store lock poisoned: {error}"))?;
        store.export_csv(dest)
    }

    /// Best-effort side-channel hook for RTT RX bytes when a live plotter is attached to `runtime_id`.
    pub fn push_external_bytes_if_active(
        &self,
        session_id: &str,
        runtime_id: RuntimeId,
        source_channel: u32,
        bytes: &[u8],
    ) {
        if bytes.is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if entry.runtime_id != runtime_id || entry.stop_flag.load(Ordering::Acquire) {
                return None;
            }
            Some((
                entry.side_tx.clone(),
                entry.started_at,
                entry.mono_base_ns,
                entry.gap_drops.clone(),
                entry.side_gap_bytes.clone(),
                entry.side_gap_epoch.clone(),
            ))
        });
        if let Some((tx, started_at, mono_base_ns, gap_drops, side_gap_bytes, side_gap_epoch)) =
            target
        {
            let t_ms = sample_time_ms(EventTimestamp::now_host(), mono_base_ns, started_at);
            let gap_epoch = side_gap_epoch.load(Ordering::Acquire);
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(PipelineSideMessage::RawBytes {
                t_ms,
                bytes: bytes.to_vec(),
                gap_epoch,
                source_channel,
            }) {
                note_side_queue_drop(
                    &gap_drops,
                    &side_gap_bytes,
                    &side_gap_epoch,
                    bytes.len() as u64,
                );
            }
        }
    }

    /// Best-effort structured sample hook for Modbus Watch rows (skips Framing).
    pub fn push_structured_sample_if_active(
        &self,
        session_id: &str,
        runtime_id: RuntimeId,
        channel: &str,
        value: f64,
    ) {
        if !value.is_finite() || channel.trim().is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if entry.runtime_id != runtime_id || entry.stop_flag.load(Ordering::Acquire) {
                return None;
            }
            Some((
                entry.side_tx.clone(),
                entry.started_at,
                entry.mono_base_ns,
                entry.gap_drops.clone(),
                entry.side_gap_bytes.clone(),
                entry.side_gap_epoch.clone(),
            ))
        });
        if let Some((tx, started_at, mono_base_ns, gap_drops, side_gap_bytes, side_gap_epoch)) =
            target
        {
            let t_ms = sample_time_ms(EventTimestamp::now_host(), mono_base_ns, started_at);
            let gap_epoch = side_gap_epoch.load(Ordering::Acquire);
            if let Err(mpsc::TrySendError::Full(_)) =
                tx.try_send(PipelineSideMessage::StructuredSample {
                    t_ms,
                    channel: channel.to_string(),
                    value,
                    gap_epoch,
                })
            {
                note_side_queue_drop(&gap_drops, &side_gap_bytes, &side_gap_epoch, 0);
            }
        }
    }

    /// Best-effort failure hook for a structured source (for example a Modbus Watch poll that did
    /// not succeed). The channel receives an explicit gap marker at the failure time; a channel
    /// that has not produced a sample yet is created as a gap-only placeholder so the failure is
    /// visible instead of silent.
    pub fn push_structured_gap_if_active(
        &self,
        session_id: &str,
        runtime_id: RuntimeId,
        channel: &str,
    ) {
        if channel.trim().is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if entry.runtime_id != runtime_id || entry.stop_flag.load(Ordering::Acquire) {
                return None;
            }
            Some((
                entry.side_tx.clone(),
                entry.started_at,
                entry.mono_base_ns,
                entry.gap_drops.clone(),
                entry.side_gap_bytes.clone(),
                entry.side_gap_epoch.clone(),
            ))
        });
        if let Some((tx, started_at, mono_base_ns, gap_drops, side_gap_bytes, side_gap_epoch)) =
            target
        {
            let t_ms = sample_time_ms(EventTimestamp::now_host(), mono_base_ns, started_at);
            let gap_epoch = side_gap_epoch.load(Ordering::Acquire);
            if let Err(mpsc::TrySendError::Full(_)) =
                tx.try_send(PipelineSideMessage::StructuredGap {
                    t_ms,
                    channel: channel.to_string(),
                    gap_epoch,
                })
            {
                note_side_queue_drop(&gap_drops, &side_gap_bytes, &side_gap_epoch, 0);
            }
        }
    }

    /// Run the canonical Framing + Extractor pipeline offline over ordered RX data and gaps.
    pub fn analyze_offline(
        source_id: &str,
        events: impl IntoIterator<Item = SignalInputEvent>,
        framing: &FramingMode,
        extractor: &ExtractorConfig,
        max_points: usize,
    ) -> Result<(SignalBatchPayload, SignalStore), String> {
        let inputs = events.into_iter().map(|event| SignalReplayInput {
            channel: None,
            event,
        });
        Self::analyze_replay(source_id, inputs, framing, extractor, max_points, None).map_err(
            |error| match error {
                SignalReplayError::InvalidConfig(detail) => detail,
                other => other.detail(),
            },
        )
    }

    /// Run the canonical Framing + Extractor pipeline over ordered replay input.
    ///
    /// `selected_channel` restricts extraction to one logical RX channel: data from every other
    /// channel is ignored (never stitched into the selected stream), and every explicit Gap is
    /// retained as a discontinuity for the selected stream. Without a selection, a replay that
    /// carries more than one named RX channel is rejected instead of merging channels, while
    /// channel-less and single-channel archives map to one logical stream.
    pub fn analyze_replay(
        source_id: &str,
        events: impl IntoIterator<Item = SignalReplayInput>,
        framing: &FramingMode,
        extractor: &ExtractorConfig,
        max_points: usize,
        selected_channel: Option<&str>,
    ) -> Result<(SignalBatchPayload, SignalStore), SignalReplayError> {
        let mut framer = ByteFramer::new(framing).map_err(SignalReplayError::InvalidConfig)?;
        let compiled_extractor =
            CompiledExtractor::compile(extractor).map_err(SignalReplayError::InvalidConfig)?;
        let mut store = SignalStore::default();
        let mut extracted = Vec::<(String, f64)>::with_capacity(8);
        let mut gap_drops = 0_u64;
        let mut base_mono: Option<u64> = None;
        let mut named_channels: Vec<String> = Vec::new();
        let selected_channel = selected_channel.filter(|channel| !channel.trim().is_empty());

        for input in events {
            let mono_ns = match &input.event {
                SignalInputEvent::Data { mono_ns, .. } => *mono_ns,
                SignalInputEvent::Gap { mono_ns, .. } => *mono_ns,
            };
            let base = *base_mono.get_or_insert(mono_ns);
            let t_ms = mono_ns.saturating_sub(base) as f64 / 1_000_000.0;
            match input.event {
                SignalInputEvent::Data { bytes, .. } => {
                    let channel = input.channel.filter(|name| !name.is_empty());
                    if let Some(name) = channel.as_ref() {
                        if !named_channels.iter().any(|existing| existing == name) {
                            named_channels.push(name.clone());
                        }
                    }
                    if let Some(selected) = selected_channel {
                        if channel.as_deref() != Some(selected) {
                            continue;
                        }
                    }
                    framer.push(&bytes, |frame| {
                        ingest_frame(&mut store, &compiled_extractor, &mut extracted, t_ms, frame);
                    });
                }
                SignalInputEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    ..
                } => {
                    gap_drops = gap_drops.saturating_add(dropped_events);
                    framer.reset_on_gap();
                    // Gaps are channel-agnostic in the replay stream, so they apply to the
                    // selected logical channel (and to the only stream when none is selected).
                    store.record_gap(t_ms, dropped_events, dropped_bytes);
                }
            }
        }

        if selected_channel.is_none() && named_channels.len() > 1 {
            return Err(SignalReplayError::ChannelRequired {
                channels: named_channels,
            });
        }

        let payload = SignalBatchPayload {
            session_id: source_id.to_string(),
            runtime_id: RuntimeId(0),
            active: false,
            parse_errors: store.parse_errors,
            dropped_frames: framer.dropped_frames().saturating_add(gap_drops),
            dropped_channel_samples: store.dropped_channel_samples,
            total_frames: store.total_frames,
            channels: store.snapshots(max_points),
        };
        Ok((payload, store))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{
        BlockingByteStream, DataPlaneRuntime, ReadStatus, SubscriptionFilter, TransportError,
    };
    use model::{
        BinaryDataType, BinaryEndian, BinaryFieldSpec, CsvColumnSpec, JsonFieldSpec,
        RegexChannelSpec, SignalGap, SignalPoint, MAX_RING_POINTS_PER_CHANNEL, MAX_SIGNAL_CHANNELS,
    };
    use std::collections::BTreeSet;
    use uuid::Uuid;

    struct ControlledRxStream {
        rx: mpsc::Receiver<Vec<u8>>,
    }

    impl BlockingByteStream for ControlledRxStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            match self.rx.recv_timeout(Duration::from_millis(2)) {
                Ok(data) => {
                    let n = data.len().min(buf.len());
                    buf[..n].copy_from_slice(&data[..n]);
                    Ok(ReadStatus::Data(n))
                }
                Err(_) => Ok(ReadStatus::Idle),
            }
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    fn analyze_frames(
        source_id: &str,
        frames: &[(u64, Vec<u8>)],
        framing: &FramingMode,
        extractor: &ExtractorConfig,
        max_points: usize,
    ) -> Result<(SignalBatchPayload, SignalStore), String> {
        let events: Vec<SignalInputEvent> = frames
            .iter()
            .cloned()
            .map(|(mono_ns, bytes)| SignalInputEvent::Data { mono_ns, bytes })
            .collect();
        SignalPipelineManager::analyze_offline(source_id, events, framing, extractor, max_points)
    }

    #[test]
    fn line_and_key_value_extracts_auto_discovered_channels() {
        let frames = vec![
            (1_000_000_000, b"temp=24.5, rpm:1200\r\n".to_vec()),
            (1_100_000_000, b"temp=25.0, rpm:1250\r\n".to_vec()),
            (1_200_000_000, b"noise line\r\n".to_vec()),
        ];
        let (batch, _) = analyze_frames(
            "replay-1",
            &frames,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: vec![],
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 3);
        assert_eq!(batch.parse_errors, 1);
        assert_eq!(batch.channels.len(), 2);
        assert_eq!(batch.channels[0].name, "temp");
        assert_eq!(batch.channels[0].latest, 25.0);
        assert_eq!(batch.channels[1].name, "rpm");
        assert_eq!(batch.channels[1].max, 1250.0);
    }

    #[test]
    fn oversized_single_chunk_line_and_tsv_leading_empty_column_handled_correctly() {
        // Oversized line in single chunk must be dropped and counted.
        let mut oversized = vec![b'A'; 64];
        oversized.push(b'\n');
        let (over_batch, _) = analyze_frames(
            "over",
            &[(0, oversized)],
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 32,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: vec![],
            },
            100,
        )
        .unwrap();
        assert_eq!(over_batch.dropped_frames, 1);
        assert_eq!(over_batch.total_frames, 0);

        // TSV with leading empty column must preserve column index 1.
        let (tsv_batch, _) = analyze_frames(
            "tsv",
            &[(0, b"\t12.5\t34.0\r\n".to_vec())],
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::Csv {
                delimiter: "\t".into(),
                columns: vec![CsvColumnSpec {
                    index: 1,
                    name: "col1".into(),
                    scale: 1.0,
                    offset: 0.0,
                }],
            },
            100,
        )
        .unwrap();
        assert_eq!(tsv_batch.channels.len(), 1);
        assert!((tsv_batch.channels[0].latest - 12.5).abs() < 1e-9);
    }

    #[test]
    fn csv_json_regex_and_binary_extractors_apply_scale_and_offset() {
        let csv_frames = vec![(0, b"10,20,30\n".to_vec())];
        let (csv_batch, _) = analyze_frames(
            "csv",
            &csv_frames,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::Csv {
                delimiter: ",".into(),
                columns: vec![CsvColumnSpec {
                    index: 1,
                    name: "v".into(),
                    scale: 0.1,
                    offset: 1.5,
                }],
            },
            100,
        )
        .unwrap();
        assert!((csv_batch.channels[0].latest - 3.5).abs() < 1e-9);

        let json_frames = vec![(0, br#"{"sensor":{"temp":42.25}}"#.to_vec())];
        let (json_batch, _) = analyze_frames(
            "json",
            &json_frames,
            &FramingMode::PassThrough,
            &ExtractorConfig::Json {
                fields: vec![JsonFieldSpec {
                    path: "sensor.temp".into(),
                    name: "temp".into(),
                    scale: 1.0,
                    offset: 0.0,
                }],
            },
            100,
        )
        .unwrap();
        assert!((json_batch.channels[0].latest - 42.25).abs() < 1e-9);

        let rx_frames = vec![(0, b"ADC[0]=3300mV\n".to_vec())];
        let (rx_batch, _) = analyze_frames(
            "rx",
            &rx_frames,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::Regex {
                pattern: r"ADC\[0\]=(\d+)mV".into(),
                channels: vec![RegexChannelSpec {
                    group: 1,
                    name: "mv".into(),
                    scale: 0.001,
                    offset: 0.0,
                }],
            },
            100,
        )
        .unwrap();
        assert!((rx_batch.channels[0].latest - 3.3).abs() < 1e-9);

        let mut raw = vec![0xAA, 0x55];
        raw.extend_from_slice(&(-1234i16).to_le_bytes());
        raw.extend_from_slice(&[0x0D, 0x0A]);
        let bin_frames = vec![(0, raw)];
        let (bin_batch, _) = analyze_frames(
            "bin",
            &bin_frames,
            &FramingMode::Delimiter {
                start_hex: Some("AA 55".into()),
                end_hex: "0D 0A".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::BinaryOffset {
                fields: vec![BinaryFieldSpec {
                    offset: 0,
                    data_type: BinaryDataType::I16,
                    endian: BinaryEndian::Little,
                    name: "current".into(),
                    scale: 0.01,
                    offset_value: 0.0,
                }],
            },
            100,
        )
        .unwrap();
        assert!((bin_batch.channels[0].latest - (-12.34)).abs() < 1e-9);
    }

    #[test]
    fn fixed_length_sync_and_ring_buffer_bound_plus_envelope_and_csv() {
        let mut store = SignalStore::default();
        for i in 0..(MAX_RING_POINTS_PER_CHANNEL + 500) {
            let v = if i == 5000 { 999.0 } else { (i % 10) as f64 };
            store.push_sample(i as f64, "ch1", v);
        }
        let snaps = store.snapshots(200);
        assert_eq!(snaps.len(), 1);
        assert_eq!(
            snaps[0].sample_count,
            (MAX_RING_POINTS_PER_CHANNEL + 500) as u64
        );
        assert!(snaps[0].points.len() <= 202);
        assert!(snaps[0]
            .points
            .iter()
            .any(|p| (p.value - 999.0).abs() < 1e-9));

        let path = std::env::temp_dir().join(format!("tauterm-sig-{}.csv", Uuid::new_v4()));
        let rows = store.export_csv(&path).unwrap();
        assert_eq!(rows, MAX_RING_POINTS_PER_CHANNEL);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn offline_gap_discards_partial_fixed_length_frame_instead_of_stitching_bytes() {
        let events = vec![
            SignalInputEvent::Data {
                mono_ns: 0,
                bytes: vec![0x01],
            },
            SignalInputEvent::Gap {
                mono_ns: 1,
                dropped_events: 1,
                dropped_bytes: 0,
            },
            SignalInputEvent::Data {
                mono_ns: 2,
                bytes: vec![0x02, 0x03],
            },
        ];
        let (batch, _) = SignalPipelineManager::analyze_offline(
            "gap-fixed",
            events,
            &FramingMode::FixedLength {
                length: 2,
                sync_header_hex: None,
            },
            &ExtractorConfig::BinaryOffset {
                fields: vec![BinaryFieldSpec {
                    offset: 0,
                    data_type: BinaryDataType::I16,
                    endian: BinaryEndian::Little,
                    name: "v".into(),
                    scale: 1.0,
                    offset_value: 0.0,
                }],
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 1);
        assert_eq!(batch.channels.len(), 1);
        assert!(
            (batch.channels[0].latest - 0x0302 as f64).abs() < 1e-9,
            "gap must prevent 0x01/0x02 from becoming a bogus frame"
        );
        assert_eq!(
            batch.dropped_frames, 2,
            "one partial frame + one transport gap event"
        );
    }

    #[test]
    fn offline_line_gap_never_joins_the_previous_partial_line() {
        let events = vec![
            SignalInputEvent::Data {
                mono_ns: 0,
                bytes: b"temp=1".to_vec(),
            },
            SignalInputEvent::Gap {
                mono_ns: 1,
                dropped_events: 0,
                dropped_bytes: 0,
            },
            SignalInputEvent::Data {
                mono_ns: 2,
                bytes: b"temp=2\n".to_vec(),
            },
        ];
        let (batch, _) = SignalPipelineManager::analyze_offline(
            "gap-line",
            events,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: vec![],
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 1);
        assert_eq!(batch.parse_errors, 0);
        assert_eq!(batch.channels[0].latest, 2.0);
        assert_eq!(batch.dropped_frames, 1);
    }

    #[test]
    fn side_channel_gap_epoch_discards_partial_frame_before_post_gap_bytes() {
        let mut framer = ByteFramer::new(&FramingMode::FixedLength {
            length: 2,
            sync_header_hex: None,
        })
        .unwrap();
        let framer_drops = AtomicU64::new(0);
        let mut last_epoch = 0_u64;
        let mut last_gap_bytes = 0_u64;
        framer.push(&[0x01], |_| {});
        assert_eq!(
            apply_side_gap_epoch(
                &mut framer,
                &mut last_epoch,
                0,
                &framer_drops,
                0,
                &mut last_gap_bytes
            ),
            None
        );
        assert_eq!(
            apply_side_gap_epoch(
                &mut framer,
                &mut last_epoch,
                1,
                &framer_drops,
                7,
                &mut last_gap_bytes
            ),
            Some((1, 7))
        );
        let mut frames = Vec::new();
        framer.push(&[0x02, 0x03], |frame| frames.push(frame.to_vec()));
        assert_eq!(
            frames,
            vec![vec![0x02, 0x03]],
            "post-gap bytes must not stitch onto the discarded pre-gap partial frame"
        );
        assert!(framer_drops.load(Ordering::Relaxed) >= 1);
    }

    #[test]
    fn rtt_source_channel_switch_discards_partial_frame_before_new_channel_bytes() {
        let mut framer = ByteFramer::new(&FramingMode::FixedLength {
            length: 2,
            sync_header_hex: None,
        })
        .unwrap();
        let framer_drops = AtomicU64::new(0);
        let mut last_source = None;

        assert!(!apply_source_channel_switch(
            &mut framer,
            &mut last_source,
            0,
            &framer_drops
        ));
        framer.push(&[0x01], |_| {});
        assert!(!apply_source_channel_switch(
            &mut framer,
            &mut last_source,
            0,
            &framer_drops
        ));
        assert!(apply_source_channel_switch(
            &mut framer,
            &mut last_source,
            1,
            &framer_drops
        ));
        assert!(framer_drops.load(Ordering::Relaxed) >= 1);

        let mut frames = Vec::new();
        framer.push(&[0x02, 0x03], |frame| frames.push(frame.to_vec()));
        assert_eq!(
            frames,
            vec![vec![0x02, 0x03]],
            "channel 1 bytes must not complete a channel 0 partial frame"
        );
    }

    #[test]
    fn concurrent_start_live_never_orphans_a_worker_or_subscription() {
        for round in 0..8 {
            let (data_tx, data_rx) = mpsc::channel::<Vec<u8>>();
            let runtime = DataPlaneRuntime::spawn(Box::new(ControlledRxStream { rx: data_rx }));
            let subscriptions: Vec<_> = (0..2)
                .map(|_| {
                    runtime
                        .handle
                        .subscribe_with_filter(
                            format!("concurrent-start-{round}"),
                            8,
                            SubscriptionFilter::signal_rx(),
                        )
                        .unwrap()
                })
                .collect();
            let manager = Arc::new(SignalPipelineManager::new());
            let (batch_tx, batch_rx) = mpsc::channel::<(u64, SignalBatchPayload)>();
            let barrier = Arc::new(std::sync::Barrier::new(3));
            let mut handles = Vec::new();
            for (tag, subscription) in subscriptions.into_iter().enumerate() {
                let manager = Arc::clone(&manager);
                let barrier = Arc::clone(&barrier);
                let batch_tx = batch_tx.clone();
                let session_id = format!("concurrent-{round}");
                handles.push(std::thread::spawn(move || {
                    let on_batch: BatchEmitHook = Box::new(move |payload| {
                        let _ = batch_tx.send((tag as u64, payload));
                    });
                    barrier.wait();
                    manager.start_live(
                        session_id,
                        RuntimeId(1),
                        FramingMode::PassThrough,
                        ExtractorConfig::KeyValue {
                            auto_discover: true,
                            keys: Vec::new(),
                        },
                        Some(subscription),
                        on_batch,
                    )
                }));
            }
            barrier.wait();
            for handle in handles {
                handle.join().unwrap().unwrap();
            }
            // Discard any final/inactive batches emitted while the loser was stopped.
            while batch_rx.try_recv().is_ok() {}

            data_tx.send(b"temp=1\n".to_vec()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut emitting_tags = BTreeSet::new();
            while Instant::now() < deadline && emitting_tags.is_empty() {
                match batch_rx.recv_timeout(Duration::from_millis(100)) {
                    Ok((tag, payload)) if payload.active => {
                        emitting_tags.insert(tag);
                    }
                    Ok(_) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            assert_eq!(
                emitting_tags.len(),
                1,
                "round {round}: concurrent starts must leave exactly one live worker (saw {emitting_tags:?})"
            );

            manager.stop_live(&format!("concurrent-{round}"), Some(RuntimeId(1)));
            assert!(manager.active.lock().unwrap().is_empty());
            runtime.join();
        }
    }

    fn replay_data(channel: Option<&str>, mono_ns: u64, bytes: &[u8]) -> SignalReplayInput {
        SignalReplayInput {
            channel: channel.map(str::to_string),
            event: SignalInputEvent::Data {
                mono_ns,
                bytes: bytes.to_vec(),
            },
        }
    }

    fn replay_gap(mono_ns: u64, dropped_events: u64, dropped_bytes: u64) -> SignalReplayInput {
        SignalReplayInput {
            channel: None,
            event: SignalInputEvent::Gap {
                mono_ns,
                dropped_events,
                dropped_bytes,
            },
        }
    }

    fn wait_for_snapshot(
        manager: &SignalPipelineManager,
        session_id: &str,
        runtime_id: RuntimeId,
        mut ready: impl FnMut(&SignalBatchPayload) -> bool,
    ) -> SignalBatchPayload {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(snapshot) = manager.get_snapshot(session_id, Some(runtime_id), 100) {
                if ready(&snapshot) {
                    return snapshot;
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for signal snapshot"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn host_monotonic_sample_times_are_immune_to_processing_backlog() {
        let started_at = Instant::now();
        let base_mono_ns = 10_000_000_000u64;
        let first = EventTimestamp {
            wall_unix_ns: 0,
            mono_ns: base_mono_ns + 1_500_000_000,
            clock_domain: ClockDomain::HostMonotonic,
        };
        let second = EventTimestamp {
            wall_unix_ns: 0,
            mono_ns: base_mono_ns + 1_600_000_000,
            clock_domain: ClockDomain::HostMonotonic,
        };
        // Simulate a worker that processes backlogged events well after their arrival.
        std::thread::sleep(Duration::from_millis(30));
        let first_ms = sample_time_ms(first, base_mono_ns, started_at);
        let second_ms = sample_time_ms(second, base_mono_ns, started_at);
        assert!((first_ms - 1500.0).abs() < 1e-9);
        assert!((second_ms - 1600.0).abs() < 1e-9);
        assert!((second_ms - first_ms - 100.0).abs() < 1e-9);

        // Only non-host clock domains (no shared epoch with the host) use elapsed fallback.
        let target_cycles = EventTimestamp {
            wall_unix_ns: 0,
            mono_ns: 123,
            clock_domain: ClockDomain::TargetCycles,
        };
        let fallback_ms = sample_time_ms(target_cycles, base_mono_ns, started_at);
        assert!(
            fallback_ms >= 20.0,
            "fallback should reflect host elapsed time, got {fallback_ms}"
        );
    }

    #[test]
    fn live_backlog_preserves_event_timestamps_instead_of_processing_time() {
        let (data_tx, data_rx) = mpsc::channel::<Vec<u8>>();
        let runtime = DataPlaneRuntime::spawn(Box::new(ControlledRxStream { rx: data_rx }));
        let subscription = runtime
            .handle
            .subscribe_with_filter("signal-backlog", 64, SubscriptionFilter::signal_rx())
            .unwrap();
        let manager = SignalPipelineManager::new();

        let (reached_tx, reached_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let reached_tx = Mutex::new(Some(reached_tx));
        let release_rx = Mutex::new(Some(release_rx));
        let block_first = AtomicBool::new(true);
        let on_batch: BatchEmitHook = Box::new(move |_payload| {
            if block_first.swap(false, Ordering::SeqCst) {
                if let Some(tx) = reached_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let receiver = release_rx.lock().unwrap().take();
                if let Some(receiver) = receiver {
                    let _ = receiver.recv();
                }
            }
        });
        manager
            .start_live(
                "backlog".into(),
                RuntimeId(1),
                FramingMode::Line {
                    delimiter: "\n".into(),
                    max_bytes: 128,
                },
                ExtractorConfig::KeyValue {
                    auto_discover: true,
                    keys: Vec::new(),
                },
                Some(subscription),
                on_batch,
            )
            .unwrap();

        data_tx.send(b"v=1\n".to_vec()).unwrap();
        reached_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first batch should be emitted promptly");

        // The worker is blocked inside the batch hook while three samples accumulate. The
        // second and third events are stamped by the transport; the delay before release must not
        // show up as their sample time or collapse the 120 ms spacing between them.
        let queued_at = Instant::now();
        data_tx.send(b"v=2\n".to_vec()).unwrap();
        std::thread::sleep(Duration::from_millis(120));
        data_tx.send(b"v=3\n".to_vec()).unwrap();
        std::thread::sleep(Duration::from_millis(120));
        let released_after_ms = queued_at.elapsed().as_secs_f64() * 1000.0;
        release_tx.send(()).unwrap();

        let mut points = Vec::<SignalPoint>::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Some(snapshot) = manager.get_snapshot("backlog", Some(RuntimeId(1)), 100) {
                if let Some(channel) = snapshot.channels.iter().find(|ch| ch.name == "v") {
                    if channel.points.len() >= 3 {
                        points = channel.points.clone();
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(points.len(), 3, "all backlogged samples must be processed");
        assert!(
            points[2].t_ms - points[1].t_ms >= 80.0,
            "backlogged samples must keep their event spacing (got {:?})",
            points.iter().map(|p| p.t_ms).collect::<Vec<_>>()
        );
        assert!(
            points[2].t_ms < released_after_ms - 20.0,
            "sample time must come from the event, not from when the worker caught up (got {} vs release {})",
            points[2].t_ms,
            released_after_ms
        );

        manager.stop_live("backlog", Some(RuntimeId(1)));
        runtime.join();
    }

    #[test]
    fn live_side_source_switch_and_structured_failures_mark_channel_gaps() {
        let manager = SignalPipelineManager::new();
        manager
            .start_live(
                "side".into(),
                RuntimeId(1),
                FramingMode::Line {
                    delimiter: "\n".into(),
                    max_bytes: 128,
                },
                ExtractorConfig::KeyValue {
                    auto_discover: true,
                    keys: Vec::new(),
                },
                None,
                Box::new(|_| {}),
            )
            .unwrap();

        manager.push_external_bytes_if_active("side", RuntimeId(1), 0, b"temp=1\n");
        manager.push_external_bytes_if_active("side", RuntimeId(1), 1, b"temp=2\n");
        manager.push_structured_sample_if_active("side", RuntimeId(1), "watch_a", 10.0);
        manager.push_structured_gap_if_active("side", RuntimeId(1), "watch_a");
        manager.push_structured_gap_if_active("side", RuntimeId(1), "watch_b");

        let snapshot = wait_for_snapshot(&manager, "side", RuntimeId(1), |snapshot| {
            let temp_ready = snapshot
                .channels
                .iter()
                .any(|ch| ch.name == "temp" && ch.points.len() == 2 && !ch.gaps.is_empty());
            let watch_a_ready = snapshot
                .channels
                .iter()
                .any(|ch| ch.name == "watch_a" && ch.points.len() == 1 && ch.gaps.len() == 1);
            let watch_b_ready = snapshot
                .channels
                .iter()
                .any(|ch| ch.name == "watch_b" && ch.points.is_empty() && ch.gaps.len() == 1);
            temp_ready && watch_a_ready && watch_b_ready
        });

        let temp = snapshot
            .channels
            .iter()
            .find(|ch| ch.name == "temp")
            .unwrap();
        assert_eq!(temp.gaps.len(), 1, "RTT source switch is a stream boundary");
        assert_eq!(temp.gaps[0].dropped_events, 0);
        assert_eq!(temp.gaps[0].dropped_bytes, 0);
        assert_eq!(temp.latest, 2.0);

        let watch_a = snapshot
            .channels
            .iter()
            .find(|ch| ch.name == "watch_a")
            .unwrap();
        assert_eq!(watch_a.latest, 10.0);
        assert_eq!(watch_a.gaps.len(), 1);
        assert_eq!(watch_a.gaps[0].dropped_events, 1);
        assert_eq!(watch_a.gaps[0].dropped_bytes, 0);

        let watch_b = snapshot
            .channels
            .iter()
            .find(|ch| ch.name == "watch_b")
            .unwrap();
        assert!(
            watch_b.points.is_empty(),
            "a row that only ever failed is a gap-only placeholder"
        );
        assert_eq!(watch_b.gaps.len(), 1);
        assert_eq!(watch_b.gaps[0].dropped_events, 1);
        assert_eq!(snapshot.dropped_channel_samples, 0);

        manager.stop_live("side", Some(RuntimeId(1)));
    }

    #[test]
    fn side_gap_epoch_records_event_and_byte_counts_on_existing_channels() {
        let framer = ByteFramer::new(&FramingMode::PassThrough).unwrap();
        let extractor = CompiledExtractor::compile(&ExtractorConfig::KeyValue {
            auto_discover: true,
            keys: Vec::new(),
        })
        .unwrap();
        let store = Arc::new(Mutex::new(SignalStore::default()));
        let side_gap_epoch = Arc::new(AtomicU64::new(0));
        let side_gap_bytes = Arc::new(AtomicU64::new(0));
        let mut state = WorkerState::new(
            framer,
            extractor,
            store.clone(),
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            side_gap_epoch.clone(),
            side_gap_bytes.clone(),
        );
        state.handle_side_message(PipelineSideMessage::StructuredSample {
            t_ms: 10.0,
            channel: "watch".into(),
            value: 1.0,
            gap_epoch: 0,
        });
        // The producer drops one 7-byte raw chunk before the next item is delivered.
        side_gap_bytes.fetch_add(7, Ordering::Relaxed);
        side_gap_epoch.fetch_add(1, Ordering::AcqRel);
        state.handle_side_message(PipelineSideMessage::StructuredSample {
            t_ms: 50.0,
            channel: "watch".into(),
            value: 2.0,
            gap_epoch: 1,
        });

        let snapshots = store.lock().unwrap().snapshots(100);
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].points.len(), 2);
        assert_eq!(snapshots[0].gaps.len(), 1);
        assert_eq!(
            snapshots[0].gaps[0],
            SignalGap {
                t_ms: 50.0,
                dropped_events: 1,
                dropped_bytes: 7,
            }
        );
    }

    #[test]
    fn replay_rejects_unselected_multi_channel_replay_and_selected_channel_never_stitches() {
        let framing = FramingMode::FixedLength {
            length: 4,
            sync_header_hex: None,
        };
        let extractor = ExtractorConfig::BinaryOffset {
            fields: vec![BinaryFieldSpec {
                offset: 0,
                data_type: BinaryDataType::U32,
                endian: BinaryEndian::Little,
                name: "value".into(),
                scale: 1.0,
                offset_value: 0.0,
            }],
        };
        let inputs = vec![
            replay_data(Some("RTT:0"), 0, &[0x01, 0x02]),
            replay_data(Some("RTT:1"), 1_000_000, &[0xAA, 0xBB]),
            replay_data(Some("RTT:0"), 2_000_000, &[0x03, 0x04]),
            replay_data(Some("RTT:1"), 3_000_000, &[0xCC, 0xDD]),
        ];

        let Err(error) = SignalPipelineManager::analyze_replay(
            "multi",
            inputs.clone(),
            &framing,
            &extractor,
            100,
            None,
        ) else {
            panic!("multi-channel replay without a selection must fail");
        };
        assert_eq!(
            error,
            SignalReplayError::ChannelRequired {
                channels: vec!["RTT:0".into(), "RTT:1".into()]
            }
        );
        assert!(error.detail().contains("RTT:0, RTT:1"));

        let (first, _) = SignalPipelineManager::analyze_replay(
            "multi",
            inputs.clone(),
            &framing,
            &extractor,
            100,
            Some("RTT:0"),
        )
        .unwrap();
        assert_eq!(
            first.total_frames, 1,
            "only RTT:0 bytes may form frames; a merged stream would produce two frames"
        );
        assert_eq!(first.parse_errors, 0);
        assert_eq!(first.channels.len(), 1);
        assert_eq!(first.channels[0].name, "value");
        assert_eq!(first.channels[0].latest, 0x0403_0201u32 as f64);

        let (second, _) = SignalPipelineManager::analyze_replay(
            "multi",
            inputs,
            &framing,
            &extractor,
            100,
            Some("RTT:1"),
        )
        .unwrap();
        assert_eq!(second.total_frames, 1);
        assert_eq!(second.channels[0].latest, 0xddcc_bbaa_u32 as f64);
    }

    #[test]
    fn replay_selected_channel_retains_gaps_and_ignores_other_channels() {
        let framing = FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 256,
        };
        let extractor = ExtractorConfig::KeyValue {
            auto_discover: true,
            keys: Vec::new(),
        };
        let inputs = vec![
            replay_data(Some("RTT:0"), 0, b"temp=1\n"),
            replay_data(Some("RTT:1"), 1_000_000_000, b"temp=100\n"),
            replay_gap(2_000_000_000, 2, 10),
            replay_data(Some("RTT:0"), 3_000_000_000, b"temp=3\n"),
            replay_data(Some("RTT:1"), 4_000_000_000, b"temp=400\n"),
            replay_gap(5_000_000_000, 1, 4),
            replay_data(Some("RTT:0"), 6_000_000_000, b"temp=5\n"),
        ];
        let (batch, _) = SignalPipelineManager::analyze_replay(
            "gaps",
            inputs,
            &framing,
            &extractor,
            100,
            Some("RTT:0"),
        )
        .unwrap();
        assert_eq!(batch.total_frames, 3);
        assert_eq!(batch.parse_errors, 0);
        assert_eq!(batch.channels.len(), 1);
        let channel = &batch.channels[0];
        assert_eq!(channel.name, "temp");
        assert_eq!(
            channel.points.iter().map(|p| p.value).collect::<Vec<_>>(),
            vec![1.0, 3.0, 5.0],
            "samples from RTT:1 must never enter the selected stream"
        );
        assert_eq!(
            channel.points.iter().map(|p| p.t_ms).collect::<Vec<_>>(),
            vec![0.0, 3000.0, 6000.0]
        );
        assert_eq!(
            channel.gaps,
            vec![
                SignalGap {
                    t_ms: 2000.0,
                    dropped_events: 2,
                    dropped_bytes: 10,
                },
                SignalGap {
                    t_ms: 5000.0,
                    dropped_events: 1,
                    dropped_bytes: 4,
                },
            ]
        );
    }

    #[test]
    fn replay_single_named_channel_archive_feeds_all_data_without_selection() {
        let framing = FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 256,
        };
        let extractor = ExtractorConfig::KeyValue {
            auto_discover: true,
            keys: Vec::new(),
        };
        let inputs = vec![
            replay_data(Some("RTT:0"), 0, b"a=1\n"),
            replay_data(None, 1_000_000, b"b=2\n"),
            replay_data(Some("RTT:0"), 2_000_000, b"a=3\n"),
        ];
        let (batch, _) = SignalPipelineManager::analyze_replay(
            "single", inputs, &framing, &extractor, 100, None,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 3);
        assert_eq!(
            batch
                .channels
                .iter()
                .map(|ch| ch.name.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }

    #[test]
    fn replay_channel_resolution_requires_selection_only_for_multiple_named_channels() {
        let none: Vec<String> = Vec::new();
        assert_eq!(resolve_replay_channel(&none, None), Ok(None));
        assert_eq!(
            resolve_replay_channel(&none, Some("RTT:0")),
            Err(SignalReplayError::ChannelNotFound {
                requested: "RTT:0".into(),
                channels: Vec::new(),
            })
        );

        let single = vec!["RTT:0".to_string()];
        assert_eq!(resolve_replay_channel(&single, None), Ok(None));
        assert_eq!(
            resolve_replay_channel(&single, Some("RTT:0")),
            Ok(Some("RTT:0".into()))
        );
        assert!(matches!(
            resolve_replay_channel(&single, Some("RTT:1")),
            Err(SignalReplayError::ChannelNotFound { .. })
        ));

        let multi = vec!["RTT:0".to_string(), "RTT:1".to_string()];
        assert_eq!(
            resolve_replay_channel(&multi, None),
            Err(SignalReplayError::ChannelRequired {
                channels: multi.clone(),
            })
        );
        assert_eq!(
            resolve_replay_channel(&multi, Some("  ")),
            Err(SignalReplayError::ChannelRequired {
                channels: multi.clone(),
            })
        );
        assert_eq!(
            resolve_replay_channel(&multi, Some("RTT:1")),
            Ok(Some("RTT:1".into()))
        );
        assert!(matches!(
            resolve_replay_channel(&multi, Some("RTT:9")),
            Err(SignalReplayError::ChannelNotFound { .. })
        ));
    }

    #[test]
    fn offline_gaps_are_retained_on_existing_channels_and_skip_stitching() {
        let events = vec![
            SignalInputEvent::Data {
                mono_ns: 0,
                bytes: b"temp=1\n".to_vec(),
            },
            SignalInputEvent::Gap {
                mono_ns: 1_000_000_000,
                dropped_events: 2,
                dropped_bytes: 10,
            },
            SignalInputEvent::Data {
                mono_ns: 2_000_000_000,
                bytes: b"temp=2\n".to_vec(),
            },
        ];
        let (batch, store) = SignalPipelineManager::analyze_offline(
            "gap-retained",
            events,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: Vec::new(),
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.channels.len(), 1);
        let channel = &batch.channels[0];
        assert_eq!(
            channel.points.iter().map(|p| p.t_ms).collect::<Vec<_>>(),
            vec![0.0, 2000.0]
        );
        assert_eq!(
            channel.gaps,
            vec![SignalGap {
                t_ms: 1000.0,
                dropped_events: 2,
                dropped_bytes: 10,
            }]
        );
        assert_eq!(batch.dropped_frames, 2);
        assert_eq!(store.parse_errors, 0);
    }

    #[test]
    fn strict_extractor_failure_counts_parse_error_without_partial_samples() {
        let frames = vec![
            (0, b"1,2\n".to_vec()),
            (1_000_000_000, b"3,bad\n".to_vec()),
            (2_000_000_000, b"4\n".to_vec()),
        ];
        let (batch, _) = analyze_frames(
            "strict",
            &frames,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::Csv {
                delimiter: ",".into(),
                columns: vec![
                    CsvColumnSpec {
                        index: 0,
                        name: "a".into(),
                        scale: 1.0,
                        offset: 0.0,
                    },
                    CsvColumnSpec {
                        index: 1,
                        name: "b".into(),
                        scale: 1.0,
                        offset: 0.0,
                    },
                ],
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 3);
        assert_eq!(batch.parse_errors, 2);
        assert_eq!(batch.channels.len(), 2);
        for channel in &batch.channels {
            assert_eq!(
                channel.sample_count, 1,
                "rejected frames must not contribute partial samples to {}",
                channel.name
            );
        }
        let a = batch.channels.iter().find(|ch| ch.name == "a").unwrap();
        let b = batch.channels.iter().find(|ch| ch.name == "b").unwrap();
        assert_eq!(a.latest, 1.0);
        assert_eq!(b.latest, 2.0);
    }

    #[test]
    fn offline_autodiscover_caps_channels_and_counts_dropped_channel_samples() {
        let mut line = String::new();
        for index in 0..12 {
            if index > 0 {
                line.push(',');
            }
            line.push_str(&format!("k{index}={index}"));
        }
        line.push('\n');
        let frames = vec![
            (0u64, line.as_bytes().to_vec()),
            (1_000_000_000u64, line.as_bytes().to_vec()),
        ];
        let (batch, _) = analyze_frames(
            "cap",
            &frames,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 1024,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: Vec::new(),
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.total_frames, 2);
        assert_eq!(batch.parse_errors, 0);
        assert_eq!(batch.channels.len(), MAX_SIGNAL_CHANNELS);
        assert_eq!(
            batch
                .channels
                .iter()
                .map(|ch| ch.name.as_str())
                .collect::<Vec<_>>(),
            vec!["k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7"]
        );
        assert!(
            batch.channels.iter().all(|ch| ch.sample_count == 2),
            "existing channels keep collecting after the cap"
        );
        // Four excess samples per frame across two frames were dropped explicitly.
        assert_eq!(batch.dropped_channel_samples, 8);
    }
}
