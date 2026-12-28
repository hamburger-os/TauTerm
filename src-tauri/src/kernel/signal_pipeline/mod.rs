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
use crate::transport::{DataPlaneEvent, DataPlaneSubscription};

use extractor::CompiledExtractor;
use framing::ByteFramer;
use model::{ExtractorConfig, FramingMode, SignalBatchPayload};
use ring::SignalStore;

pub const LIVE_PUSH_INTERVAL: Duration = Duration::from_millis(50); // 20 Hz
pub const LIVE_ENVELOPE_POINTS: usize = 600;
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
    },
    Clear,
}

/// Ordered offline input for the canonical signal pipeline. A gap is a first-class discontinuity:
/// it discards any partial frame and contributes to dropped-frame accounting.
#[derive(Debug, Clone)]
pub enum SignalInputEvent {
    Data { mono_ns: u64, bytes: Vec<u8> },
    Gap { mono_ns: u64, dropped_events: u64 },
}

struct ActivePipeline {
    pipeline_id: u64,
    session_id: String,
    runtime_id: RuntimeId,
    started_at: Instant,
    stop_flag: Arc<AtomicBool>,
    side_tx: mpsc::SyncSender<PipelineSideMessage>,
    store: Arc<Mutex<SignalStore>>,
    framer_drops: Arc<AtomicU64>,
    gap_drops: Arc<AtomicU64>,
    side_gap_epoch: Arc<AtomicU64>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

/// Apply a side-channel gap before framing post-gap bytes.
///
/// Every successful RawBytes message carries the producer's gap epoch. When an overflow drops a
/// chunk, the producer advances the epoch; the worker detects the epoch change and resets the
/// framer before processing the first post-gap bytes, so partial pre-gap frames are never stitched
/// with data after the drop.
fn apply_side_gap_epoch(
    framer: &mut ByteFramer,
    last_epoch: &mut u64,
    incoming_epoch: u64,
    framer_drops: &AtomicU64,
) -> bool {
    if incoming_epoch <= *last_epoch {
        return false;
    }
    *last_epoch = incoming_epoch;
    framer.reset_on_gap();
    framer_drops.store(framer.dropped_frames(), Ordering::Relaxed);
    true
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

impl ActivePipeline {
    fn dropped_total(&self) -> u64 {
        self.framer_drops
            .load(Ordering::Relaxed)
            .saturating_add(self.gap_drops.load(Ordering::Relaxed))
    }

    fn snapshot(&self, max_points: usize, active: bool) -> SignalBatchPayload {
        let (parse_errors, total_frames, channels) = self
            .store
            .lock()
            .map(|store| {
                (
                    store.parse_errors,
                    store.total_frames,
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
        let mut framer = ByteFramer::new(&framing)?;
        let compiled_extractor = CompiledExtractor::compile(&extractor)?;

        let _lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Stop any existing pipeline on the same session cleanly before starting the new one.
        let _ = self.stop_live_locked(&session_id, None);
        self.drop_retained(&session_id);

        let pipeline_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let started_at = Instant::now();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (side_tx, side_rx) = mpsc::sync_channel(SIDE_CHANNEL_CAPACITY);
        let store = Arc::new(Mutex::new(SignalStore::default()));
        let framer_drops = Arc::new(AtomicU64::new(0));
        let gap_drops = Arc::new(AtomicU64::new(0));
        let side_gap_epoch = Arc::new(AtomicU64::new(0));

        let entry = Arc::new(ActivePipeline {
            pipeline_id,
            session_id: session_id.clone(),
            runtime_id,
            started_at,
            stop_flag: stop_flag.clone(),
            side_tx,
            store: store.clone(),
            framer_drops: framer_drops.clone(),
            gap_drops: gap_drops.clone(),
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
        let active_map = Arc::clone(&self.active);
        let retained_map = Arc::clone(&self.retained);
        let handle = std::thread::Builder::new()
            .name(format!(
                "tauterm-sig-{}",
                &session_id[..session_id.len().min(8)]
            ))
            .spawn(move || {
                let mut extracted = Vec::<(String, f64)>::with_capacity(8);
                let mut last_push = Instant::now();
                let mut dirty = false;
                let mut last_raw_gap_epoch = 0_u64;
                let mut last_source_channel: Option<u32> = None;

                let process_bytes = |framer: &mut ByteFramer,
                                     dirty: &mut bool,
                                     extracted: &mut Vec<(String, f64)>,
                                     t_ms: f64,
                                     bytes: &[u8]| {
                    let prev_drops = framer.dropped_frames();
                    let mut guard = match worker_store.lock() {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                    framer.push(bytes, |frame| {
                        guard.total_frames = guard.total_frames.saturating_add(1);
                        if compiled_extractor.extract(frame, extracted).is_ok() {
                            for (ch, val) in extracted.iter() {
                                guard.push_sample(t_ms, ch, *val);
                            }
                            *dirty = true;
                        } else {
                            guard.parse_errors = guard.parse_errors.saturating_add(1);
                            *dirty = true;
                        }
                    });
                    let cur_drops = framer.dropped_frames();
                    if cur_drops != prev_drops {
                        worker_framer_drops.store(cur_drops, Ordering::Relaxed);
                        *dirty = true;
                    }
                };

                loop {
                    while let Ok(msg) = side_rx.try_recv() {
                        match msg {
                            PipelineSideMessage::RawBytes {
                                t_ms,
                                bytes,
                                gap_epoch,
                                source_channel,
                            } => {
                                if apply_source_channel_switch(
                                    &mut framer,
                                    &mut last_source_channel,
                                    source_channel,
                                    &worker_framer_drops,
                                ) {
                                    dirty = true;
                                }
                                if apply_side_gap_epoch(
                                    &mut framer,
                                    &mut last_raw_gap_epoch,
                                    gap_epoch,
                                    &worker_framer_drops,
                                ) {
                                    dirty = true;
                                }
                                process_bytes(
                                    &mut framer,
                                    &mut dirty,
                                    &mut extracted,
                                    t_ms,
                                    &bytes,
                                );
                            }
                            PipelineSideMessage::StructuredSample {
                                t_ms,
                                channel,
                                value,
                            } => {
                                if let Ok(mut guard) = worker_store.lock() {
                                    guard.total_frames = guard.total_frames.saturating_add(1);
                                    guard.push_sample(t_ms, &channel, value);
                                    dirty = true;
                                }
                            }
                            PipelineSideMessage::Clear => {
                                framer.clear();
                                worker_framer_drops.store(0, Ordering::Relaxed);
                                worker_gap_drops.store(0, Ordering::Relaxed);
                                if let Ok(mut guard) = worker_store.lock() {
                                    guard.clear();
                                }
                                dirty = true;
                            }
                        }
                    }

                    if worker_stop.load(Ordering::Acquire) {
                        break;
                    }

                    if let Some(sub) = subscription.as_ref() {
                        match sub.recv_timeout(Duration::from_millis(15)) {
                            Ok(DataPlaneEvent::Data { payload, .. }) => {
                                let t_ms = started_at.elapsed().as_secs_f64() * 1000.0;
                                process_bytes(
                                    &mut framer,
                                    &mut dirty,
                                    &mut extracted,
                                    t_ms,
                                    payload.as_ref(),
                                );
                            }
                            Ok(DataPlaneEvent::Gap { dropped_events, .. }) => {
                                worker_gap_drops.fetch_add(dropped_events, Ordering::Relaxed);
                                framer.reset_on_gap();
                                worker_framer_drops
                                    .store(framer.dropped_frames(), Ordering::Relaxed);
                                dirty = true;
                            }
                            Ok(DataPlaneEvent::Closed(_))
                            | Err(mpsc::RecvTimeoutError::Disconnected) => {
                                break;
                            }
                            Ok(DataPlaneEvent::Tx { .. })
                            | Err(mpsc::RecvTimeoutError::Timeout) => {}
                        }
                    } else {
                        match side_rx.recv_timeout(Duration::from_millis(15)) {
                            Ok(PipelineSideMessage::RawBytes {
                                t_ms,
                                bytes,
                                gap_epoch,
                                source_channel,
                            }) => {
                                if apply_source_channel_switch(
                                    &mut framer,
                                    &mut last_source_channel,
                                    source_channel,
                                    &worker_framer_drops,
                                ) {
                                    dirty = true;
                                }
                                if apply_side_gap_epoch(
                                    &mut framer,
                                    &mut last_raw_gap_epoch,
                                    gap_epoch,
                                    &worker_framer_drops,
                                ) {
                                    dirty = true;
                                }
                                process_bytes(
                                    &mut framer,
                                    &mut dirty,
                                    &mut extracted,
                                    t_ms,
                                    &bytes,
                                );
                            }
                            Ok(PipelineSideMessage::StructuredSample {
                                t_ms,
                                channel,
                                value,
                            }) => {
                                if let Ok(mut guard) = worker_store.lock() {
                                    guard.total_frames = guard.total_frames.saturating_add(1);
                                    guard.push_sample(t_ms, &channel, value);
                                    dirty = true;
                                }
                            }
                            Ok(PipelineSideMessage::Clear) => {
                                framer.clear();
                                worker_framer_drops.store(0, Ordering::Relaxed);
                                worker_gap_drops.store(0, Ordering::Relaxed);
                                if let Ok(mut guard) = worker_store.lock() {
                                    guard.clear();
                                }
                                dirty = true;
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }

                    if dirty && last_push.elapsed() >= LIVE_PUSH_INTERVAL {
                        if let Ok(guard) = worker_store.lock() {
                            let dropped_frames = worker_framer_drops
                                .load(Ordering::Relaxed)
                                .saturating_add(worker_gap_drops.load(Ordering::Relaxed));
                            on_batch(SignalBatchPayload {
                                session_id: worker_sid.clone(),
                                runtime_id,
                                active: true,
                                parse_errors: guard.parse_errors,
                                dropped_frames,
                                total_frames: guard.total_frames,
                                channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                            });
                        }
                        dirty = false;
                        last_push = Instant::now();
                    }
                }

                // Mark inactive, preserve samples for post-stop CSV export, and evict from `active`.
                worker_stop.store(true, Ordering::Release);
                if let Some((events, _)) = subscription
                    .as_ref()
                    .and_then(|sub| sub.disconnect_reason())
                    .map(|reason| reason.unreported_gap_counts())
                    .filter(|(events, _)| *events > 0)
                {
                    // The transport detached this subscriber while its queue was full; the
                    // unreported dropped events are still real acquisition loss.
                    worker_gap_drops.fetch_add(events, Ordering::Relaxed);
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

                if let Ok(guard) = worker_store.lock() {
                    let dropped_frames = worker_framer_drops
                        .load(Ordering::Relaxed)
                        .saturating_add(worker_gap_drops.load(Ordering::Relaxed));
                    on_batch(SignalBatchPayload {
                        session_id: worker_sid.clone(),
                        runtime_id,
                        active: false,
                        parse_errors: guard.parse_errors,
                        dropped_frames,
                        total_frames: guard.total_frames,
                        channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                    });
                }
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
                entry.gap_drops.clone(),
                entry.side_gap_epoch.clone(),
            ))
        });
        if let Some((tx, started_at, gap_drops, side_gap_epoch)) = target {
            let t_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            let gap_epoch = side_gap_epoch.load(Ordering::Acquire);
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(PipelineSideMessage::RawBytes {
                t_ms,
                bytes: bytes.to_vec(),
                gap_epoch,
                source_channel,
            }) {
                gap_drops.fetch_add(1, Ordering::Relaxed);
                side_gap_epoch.fetch_add(1, Ordering::AcqRel);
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
                entry.gap_drops.clone(),
            ))
        });
        if let Some((tx, started_at, gap_drops)) = target {
            let t_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            if let Err(mpsc::TrySendError::Full(_)) =
                tx.try_send(PipelineSideMessage::StructuredSample {
                    t_ms,
                    channel: channel.to_string(),
                    value,
                })
            {
                gap_drops.fetch_add(1, Ordering::Relaxed);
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
        let mut framer = ByteFramer::new(framing)?;
        let compiled_extractor = CompiledExtractor::compile(extractor)?;
        let mut store = SignalStore::default();
        let mut extracted = Vec::<(String, f64)>::with_capacity(8);
        let mut gap_drops = 0_u64;

        let mut events = events.into_iter().peekable();
        let base_mono = events.peek().map_or(0, |event| match event {
            SignalInputEvent::Data { mono_ns, .. } | SignalInputEvent::Gap { mono_ns, .. } => {
                *mono_ns
            }
        });
        for event in events {
            match event {
                SignalInputEvent::Data { mono_ns, bytes } => {
                    let t_ms = mono_ns.saturating_sub(base_mono) as f64 / 1_000_000.0;
                    framer.push(&bytes, |frame| {
                        store.total_frames = store.total_frames.saturating_add(1);
                        if compiled_extractor.extract(frame, &mut extracted).is_ok() {
                            for (ch, val) in &extracted {
                                store.push_sample(t_ms, ch, *val);
                            }
                        } else {
                            store.parse_errors = store.parse_errors.saturating_add(1);
                        }
                    });
                }
                SignalInputEvent::Gap { dropped_events, .. } => {
                    gap_drops = gap_drops.saturating_add(dropped_events);
                    framer.reset_on_gap();
                }
            }
        }

        let payload = SignalBatchPayload {
            session_id: source_id.to_string(),
            runtime_id: RuntimeId(0),
            active: false,
            parse_errors: store.parse_errors,
            dropped_frames: framer.dropped_frames().saturating_add(gap_drops),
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
        RegexChannelSpec, MAX_RING_POINTS_PER_CHANNEL,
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
        framer.push(&[0x01], |_| {});
        assert!(!apply_side_gap_epoch(
            &mut framer,
            &mut last_epoch,
            0,
            &framer_drops
        ));
        assert!(apply_side_gap_epoch(
            &mut framer,
            &mut last_epoch,
            1,
            &framer_drops
        ));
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
}
