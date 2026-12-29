//! Evidence-grade Session Capture & Read-Only Replay kernel.
//!
//! Unlike the best-effort `Session Data Log` (human text/HEX transcript), `EvidenceCapture`
//! consumes `DataPlane` via `SubscriptionFilter::evidence()` (carrying wall + monotonic timestamps,
//! `ClockDomain`, `RX`/`TX` payloads, and explicit `Gap` markers) and writes a versioned
//! append-only `.tauterm-capture.jsonl` archive (`schemaVersion: 1`).
//!
//! Active captures register as `evidence_capture` work in `SessionStore` so disconnect/exit
//! WorkGuard protections flush and finalize the archive cleanly before closing a session.

use std::collections::{HashMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;
use uuid::Uuid;

use crate::kernel::session_store::ActivityLease;
use crate::session::RuntimeId;
use crate::transport::{ClockDomain, DataPlaneEvent, DataPlaneSubscription, EventTimestamp};

pub const EVIDENCE_CAPTURE_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_CAPTURE_MAX_BYTES: u64 = 256 * 1024 * 1024;
pub const MIN_CAPTURE_MAX_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_CAPTURE_MAX_BYTES: u64 = 512 * 1024 * 1024;
pub const CAPTURE_MAX_BYTES_PRESETS: [u64; 4] = [
    64 * 1024 * 1024,
    128 * 1024 * 1024,
    256 * 1024 * 1024,
    512 * 1024 * 1024,
];
pub const EVIDENCE_SUBSCRIPTION_CAPACITY: usize = 1024;
/// Bounded intake shared by primary `DataPlane` events and side-channel events. Accepted records
/// wait here in arrival order until the writer assigns `seq`; overflow is folded into an in-band
/// `Gap` at the exact drop point.
const CAPTURE_INTAKE_CAPACITY: usize = 1024;
const MAX_LOADED_REPLAYS: usize = 8;
const MAX_RECENT_PATHS: usize = 32;
const END_RECORD_RESERVE_BYTES: u64 = 1024;
const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const POLL_SLICE: Duration = Duration::from_millis(25);
/// Upper bound on how long a writer waits for `evidence_capture_start` to open the start gate.
/// The command releases it on every path (a drop guard covers cancelled futures); this is only a
/// last-resort guard so a teardown can never hang forever on a wedged start command.
const START_GATE_TIMEOUT: Duration = Duration::from_secs(10);

/// Bounds exposed to the UI so capture presets and validation share one backend source of truth.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct EvidenceCaptureLimits {
    #[ts(type = "number")]
    pub min_bytes: u64,
    #[ts(type = "number")]
    pub max_bytes: u64,
    #[ts(type = "number")]
    pub default_bytes: u64,
    #[ts(type = "number[]")]
    pub preset_bytes: Vec<u64>,
}

impl EvidenceCaptureLimits {
    pub fn current() -> Self {
        Self {
            min_bytes: MIN_CAPTURE_MAX_BYTES,
            max_bytes: MAX_CAPTURE_MAX_BYTES,
            default_bytes: DEFAULT_CAPTURE_MAX_BYTES,
            preset_bytes: CAPTURE_MAX_BYTES_PRESETS.to_vec(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct EvidenceCaptureStatus {
    pub capture_id: String,
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub path: String,
    pub active: bool,
    #[ts(type = "number")]
    pub total_events: u64,
    #[ts(type = "number")]
    pub total_bytes: u64,
    #[ts(type = "number")]
    pub gap_count: u64,
    #[ts(type = "number")]
    pub marker_count: u64,
    #[ts(type = "number")]
    pub max_bytes: u64,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub end_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct ReplayMeta {
    pub schema_version: u32,
    pub capture_id: String,
    #[ts(type = "number")]
    pub started_wall_ns: i64,
    pub clock_domain: String,
    pub session_id: String,
    pub plugin_id: String,
    pub session_name: String,
    pub endpoint: String,
    pub encoding: String,
    pub app_version: String,
    #[ts(type = "number")]
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct ReplayEventItem {
    #[ts(type = "number")]
    pub seq: u64,
    pub kind: String,
    #[ts(type = "number")]
    pub wall_ns: i64,
    #[ts(type = "number")]
    pub mono_ns: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub payload_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub peer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub dropped_events: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub dropped_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rule_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub operation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct ReplayOpenResult {
    pub replay_id: String,
    pub path: String,
    pub meta: ReplayMeta,
    pub total_events: usize,
    #[ts(type = "number")]
    pub gap_count: u64,
    #[ts(type = "number")]
    pub marker_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub end_reason: Option<String>,
    #[ts(type = "number")]
    pub duration_ms: u64,
    #[ts(type = "number")]
    pub first_mono_ns: u64,
    pub skipped_corrupt_lines: usize,
    // Explicit termination state; incomplete/corrupt archives are never presented as lossless.
    pub integrity: ReplayIntegrity,
    // Distinct non-empty RX channel names in first-appearance order. TX channels are excluded.
    pub rx_channels: Vec<String>,
}

/// Integrity of a loaded replay archive, surfaced in the Open result and the replay UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum ReplayIntegrity {
    /// The archive had no `end` record and its path still belongs to a running capture.
    LiveSnapshot,
    /// The archive is missing an `end` record: capture was interrupted, the snapshot predates the
    /// writer's completion, or a corrupt record stopped loading before `end`.
    Incomplete,
    /// The archive has an `end` record, but termination is not verifiably clean: `io_error`,
    /// duplicate/corrective ends, sequence/base64/contract violations, or an unreadable tail.
    CorruptStop,
    /// The archive ends with a single explicit non-error `end` record and passed load validation.
    CleanEnded,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct ReplayEventsPage {
    pub events: Vec<ReplayEventItem>,
    pub total_matching: usize,
    pub offset: usize,
    pub limit: usize,
}

/// Ordered stream input reconstructed from an archive for offline signal extraction.
/// Gaps are first-class so the framer resets instead of stitching bytes across a discontinuity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplayStreamEvent {
    Data {
        mono_ns: u64,
        bytes: Vec<u8>,
        channel: Option<String>,
        peer: Option<String>,
    },
    Gap {
        mono_ns: u64,
        dropped_events: u64,
        dropped_bytes: u64,
    },
}

/// On-disk JSONL line envelope (`schemaVersion: 1`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WireRecord {
    #[serde(rename_all = "camelCase")]
    Meta {
        schema_version: u32,
        capture_id: String,
        started_wall_ns: i64,
        clock_domain: String,
        session_id: String,
        plugin_id: String,
        session_name: String,
        endpoint: String,
        encoding: String,
        app_version: String,
        max_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    Rx {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        payload_b64: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        peer: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Tx {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        payload_b64: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        peer: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Gap {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        dropped_events: u64,
        dropped_bytes: u64,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Marker {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        source: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rule_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Control {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        operation: String,
        payload: Value,
    },
    #[serde(rename_all = "camelCase")]
    End {
        seq: u64,
        wall_ns: i64,
        mono_ns: u64,
        reason: String,
        total_events: u64,
        total_bytes: u64,
        gap_count: u64,
    },
}

/// One FIFO intake event. Primary `DataPlane` events forwarded by the subscription reader and
/// side-channel events produced by other session threads share this single ordered type. The writer
/// assigns `seq` only when it consumes an entry, so markers/control records can never jump ahead of
/// primary events accepted into the same queue.
#[derive(Debug)]
pub enum IntakeEvent {
    Marker {
        source: String,
        label: String,
        rule_id: Option<String>,
        timestamp: EventTimestamp,
    },
    Control {
        operation: String,
        payload: Value,
        timestamp: EventTimestamp,
    },
    Rx {
        payload: Vec<u8>,
        channel: Option<String>,
        peer: Option<String>,
        timestamp: EventTimestamp,
    },
    Tx {
        payload: Vec<u8>,
        channel: Option<String>,
        peer: Option<String>,
        timestamp: EventTimestamp,
    },
    /// In-band discontinuity marker. It is ordered exactly at the drop point so later records can
    /// never appear before the gap in the archive.
    Gap {
        dropped_events: u64,
        dropped_bytes: u64,
        reason: String,
        timestamp: EventTimestamp,
    },
}

impl IntakeEvent {
    /// Convert a primary `DataPlane` event into its archive-facing intake form. `Closed` has no
    /// record of its own; the reader turns it into the archive's `session_closed` end reason.
    fn from_data_plane(event: DataPlaneEvent) -> Option<Self> {
        match event {
            DataPlaneEvent::Data { payload, timestamp } => Some(Self::Rx {
                payload: payload.to_vec(),
                channel: None,
                peer: None,
                timestamp,
            }),
            DataPlaneEvent::Tx { payload, timestamp } => Some(Self::Tx {
                payload: payload.to_vec(),
                channel: None,
                peer: None,
                timestamp,
            }),
            DataPlaneEvent::Gap {
                dropped_events,
                dropped_bytes,
                reason,
                timestamp,
            } => Some(Self::Gap {
                dropped_events,
                dropped_bytes,
                reason: reason.to_string(),
                timestamp,
            }),
            DataPlaneEvent::Closed(_) => None,
        }
    }

    /// Loss represented by dropping this event when the intake is full. A dropped `Gap` keeps its
    /// own dropped counts so backpressure never hides already-accounted loss.
    fn drop_counts(&self) -> (u64, u64) {
        match self {
            Self::Rx { payload, .. } | Self::Tx { payload, .. } => (1, payload.len() as u64),
            Self::Gap {
                dropped_events,
                dropped_bytes,
                ..
            } => (*dropped_events, *dropped_bytes),
            Self::Marker { .. } | Self::Control { .. } => (1, 0),
        }
    }

    fn is_gap(&self) -> bool {
        matches!(self, Self::Gap { .. })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IntakeProducer {
    Side,
    Primary,
}

struct IntakeQueueInner {
    entries: VecDeque<IntakeEvent>,
    /// Number of queued non-Gap records. Gap markers do not consume an accepted-record slot, so a
    /// drop marker can trail a full queue and preserve the exact drop position in-band.
    accepted: usize,
    /// Whether side-channel producers may still enqueue events.
    side_open: bool,
    /// Whether the primary subscription reader may still enqueue events.
    primary_open: bool,
    /// True once the primary reader has finished draining (also true without a subscription).
    primary_done: bool,
    /// End reason reported by the primary reader when the subscription closed on its own.
    close_reason: Option<&'static str>,
    /// Gap counts the transport detached with (`BacklogExceeded`) that were never delivered as a
    /// `DataPlaneEvent::Gap`; the writer records them before `End`.
    unreported_gap: (u64, u64),
}

/// Bounded single-FIFO intake for evidence capture.
///
/// Primary `DataPlane` events forwarded by the subscription reader and side-channel events from
/// other session threads enter the same queue. Ordering is carried in-band: when the accepted-record
/// capacity is full, a drop is folded into a trailing `Gap` marker at that exact position. When the
/// writer frees a slot later, the next record is appended after that marker, so it always sees
/// pre-drop records, the Gap, and then post-drop records.
///
/// Admission is tracked per producer group: a stop/disconnect closes side admission immediately and
/// lets the primary reader drain the already-accepted subscription backlog before marking the primary
/// side done. The writer keeps consuming until both producers are closed and the queue is empty,
/// which is what guarantees an ordinary Stop never drops accepted events before `End`.
struct CaptureIntakeQueue {
    inner: Mutex<IntakeQueueInner>,
    ready: Condvar,
    capacity: usize,
}

#[derive(Debug)]
enum IntakeWait {
    Event(IntakeEvent),
    Timeout,
    /// Both producers closed admission and every accepted record has been consumed.
    Drained,
}

impl CaptureIntakeQueue {
    fn new(capacity: usize, has_primary: bool) -> Self {
        Self {
            inner: Mutex::new(IntakeQueueInner {
                entries: VecDeque::new(),
                accepted: 0,
                side_open: true,
                primary_open: has_primary,
                primary_done: !has_primary,
                close_reason: None,
                unreported_gap: (0, 0),
            }),
            ready: Condvar::new(),
            capacity,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, IntakeQueueInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn close_side_admission(&self) {
        let mut inner = self.lock();
        inner.side_open = false;
        drop(inner);
        self.ready.notify_all();
    }

    /// Close every admission. Used when the writer must stop without draining (`io_error`, size
    /// limit) or during teardown.
    fn close_all_admissions(&self) {
        let mut inner = self.lock();
        inner.side_open = false;
        inner.primary_open = false;
        inner.primary_done = true;
        drop(inner);
        self.ready.notify_all();
    }

    /// Called by the primary reader once it has drained the subscription backlog and released the
    /// subscription, carrying the transport's unreported gap counts (if any).
    fn finish_primary(&self, close_reason: Option<&'static str>, unreported_gap: (u64, u64)) {
        let mut inner = self.lock();
        inner.primary_open = false;
        inner.primary_done = true;
        inner.close_reason = close_reason;
        inner.unreported_gap = unreported_gap;
        // The primary subscription ending also ends this capture session: no new side events may be
        // admitted while the remaining accepted records drain.
        inner.side_open = false;
        drop(inner);
        self.ready.notify_all();
    }

    fn close_reason(&self) -> Option<&'static str> {
        self.lock().close_reason
    }

    fn take_unreported_gap(&self) -> (u64, u64) {
        let mut inner = self.lock();
        std::mem::take(&mut inner.unreported_gap)
    }

    fn record_drop_locked(
        inner: &mut IntakeQueueInner,
        dropped_events: u64,
        dropped_bytes: u64,
        reason: &str,
    ) {
        if let Some(IntakeEvent::Gap {
            dropped_events: current_events,
            dropped_bytes: current_bytes,
            ..
        }) = inner.entries.back_mut()
        {
            *current_events = current_events.saturating_add(dropped_events);
            *current_bytes = current_bytes.saturating_add(dropped_bytes);
            return;
        }
        inner.entries.push_back(IntakeEvent::Gap {
            dropped_events,
            dropped_bytes,
            reason: reason.to_string(),
            timestamp: EventTimestamp::now_host(),
        });
    }

    fn push(
        &self,
        event: IntakeEvent,
        producer: IntakeProducer,
        record_drop: bool,
        drop_reason: &str,
    ) -> bool {
        let (dropped_events, dropped_bytes) = event.drop_counts();
        let mut inner = self.lock();
        let open = match producer {
            IntakeProducer::Side => inner.side_open,
            IntakeProducer::Primary => inner.primary_open,
        };
        if !open {
            return false;
        }
        if inner.accepted < self.capacity {
            inner.entries.push_back(event);
            inner.accepted += 1;
            drop(inner);
            self.ready.notify_one();
            return true;
        }
        if !record_drop {
            return false;
        }
        Self::record_drop_locked(&mut inner, dropped_events, dropped_bytes, drop_reason);
        drop(inner);
        self.ready.notify_all();
        false
    }

    /// Enqueue a side-channel event. Returns `true` when the event itself was queued. When full:
    /// lossy events (`record_drop = true`) fold into an in-band Gap and return `false`; non-lossy
    /// events (markers) are rejected without recording a Gap. Returns `false` after admission closed.
    fn push_side(&self, event: IntakeEvent, record_drop: bool) -> bool {
        self.push(
            event,
            IntakeProducer::Side,
            record_drop,
            "side_channel_backpressure",
        )
    }

    /// Enqueue a primary `DataPlane` event. Primary data is always lossy rather than blocking the
    /// reader: a full intake folds the drop into an in-band `primary_intake_backpressure` Gap so the
    /// reader keeps draining the subscription and can never deadlock on a slow writer.
    fn push_primary(&self, event: IntakeEvent) -> bool {
        let drop_reason = match &event {
            IntakeEvent::Gap { reason, .. } => reason.clone(),
            _ => "primary_intake_backpressure".to_string(),
        };
        self.push(event, IntakeProducer::Primary, true, &drop_reason)
    }

    fn pop_front_locked(inner: &mut IntakeQueueInner) -> Option<IntakeEvent> {
        let event = inner.entries.pop_front()?;
        if !event.is_gap() {
            inner.accepted = inner.accepted.saturating_sub(1);
        }
        Some(event)
    }

    #[cfg(test)]
    fn try_pop(&self) -> Option<IntakeEvent> {
        let mut inner = self.lock();
        Self::pop_front_locked(&mut inner)
    }

    fn is_drained_locked(inner: &IntakeQueueInner) -> bool {
        inner.entries.is_empty() && inner.primary_done && !inner.side_open
    }

    /// Pop the next accepted event in FIFO order. Blocks until an event arrives, the queue is fully
    /// drained (`Drained`), or `timeout` elapses (`Timeout`, after which the writer can flush).
    fn wait_next(&self, timeout: Duration) -> IntakeWait {
        let mut inner = self.lock();
        loop {
            if let Some(event) = Self::pop_front_locked(&mut inner) {
                return IntakeWait::Event(event);
            }
            if Self::is_drained_locked(&inner) {
                return IntakeWait::Drained;
            }
            let (guard, result) = match self.ready.wait_timeout(inner, timeout) {
                Ok(pair) => pair,
                Err(poisoned) => poisoned.into_inner(),
            };
            inner = guard;
            if result.timed_out() && inner.entries.is_empty() && !Self::is_drained_locked(&inner) {
                return IntakeWait::Timeout;
            }
        }
    }
}

pub struct CaptureStartMetadata {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub plugin_id: String,
    pub session_name: String,
    pub endpoint: String,
    pub encoding: String,
    pub app_version: String,
    pub path: PathBuf,
    pub max_bytes: u64,
}

pub struct StartedCapture {
    pub status: EvidenceCaptureStatus,
    pub cancel_fn: Arc<dyn Fn() + Send + Sync>,
    pub done_fn: Arc<dyn Fn() -> bool + Send + Sync>,
}

/// Startup barrier between `evidence_capture_start` and the capture writer thread.
///
/// The writer waits on this gate before it finalizes the capture (sets `done_flag`, releases the
/// activity lease, and emits `evidence-capture-stopped`). The start command attaches the lease and
/// emits `evidence-capture-started` before releasing the gate, so `stopped` can never be observed
/// before `started` and a fast-failing capture cannot release a lease that was not attached yet.
pub struct CaptureStartGate {
    released: Mutex<bool>,
    ready: Condvar,
}

impl Default for CaptureStartGate {
    fn default() -> Self {
        Self::new()
    }
}

impl CaptureStartGate {
    pub fn new() -> Self {
        Self {
            released: Mutex::new(false),
            ready: Condvar::new(),
        }
    }

    /// Release the writer to finalize the capture. Idempotent; safe from error paths.
    pub fn release(&self) {
        let mut released = self
            .released
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *released = true;
        drop(released);
        self.ready.notify_all();
    }

    fn wait(&self) {
        let deadline = Instant::now() + START_GATE_TIMEOUT;
        let mut released = self
            .released
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*released {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                log::error!(
                    "evidence capture start gate timed out; finalizing without the started barrier"
                );
                return;
            }
            let (guard, _) = self
                .ready
                .wait_timeout(released, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            released = guard;
        }
    }
}

struct CaptureCounters {
    total_events: AtomicU64,
    total_bytes: AtomicU64,
    gap_count: AtomicU64,
    marker_count: AtomicU64,
    truncated: AtomicBool,
    end_reason: Mutex<Option<String>>,
    forced_end_reason: Mutex<Option<String>>,
}

impl CaptureCounters {
    fn new() -> Self {
        Self {
            total_events: AtomicU64::new(0),
            total_bytes: AtomicU64::new(0),
            gap_count: AtomicU64::new(0),
            marker_count: AtomicU64::new(0),
            truncated: AtomicBool::new(false),
            end_reason: Mutex::new(None),
            forced_end_reason: Mutex::new(None),
        }
    }

    fn set_forced_end_reason(&self, reason: &'static str) {
        if let Ok(mut slot) = self.forced_end_reason.lock() {
            if slot.is_none() {
                *slot = Some(reason.to_string());
            }
        }
    }

    fn take_forced_end_reason(&self) -> Option<String> {
        self.forced_end_reason
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }
}

struct ActiveCapture {
    capture_id: String,
    session_id: String,
    runtime_id: RuntimeId,
    path: PathBuf,
    max_bytes: u64,
    stop_flag: Arc<AtomicBool>,
    done_flag: Arc<AtomicBool>,
    intake: Arc<CaptureIntakeQueue>,
    primary_reader: Mutex<Option<std::thread::JoinHandle<()>>>,
    start_gate: Option<Arc<CaptureStartGate>>,
    counters: Arc<CaptureCounters>,
    activity_lease: Mutex<Option<ActivityLease>>,
    join_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl ActiveCapture {
    /// Request a stop: close side-channel admission first so no new side record is accepted, then
    /// wake the subscription reader/writer so they drain what is already queued.
    fn request_stop(&self, forced_reason: Option<&'static str>) {
        if let Some(reason) = forced_reason {
            self.counters.set_forced_end_reason(reason);
        }
        self.intake.close_side_admission();
        self.stop_flag.store(true, Ordering::Release);
    }

    fn snapshot(&self) -> EvidenceCaptureStatus {
        let active = !self.done_flag.load(Ordering::Acquire);
        let end_reason = self
            .counters
            .end_reason
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        EvidenceCaptureStatus {
            capture_id: self.capture_id.clone(),
            session_id: self.session_id.clone(),
            runtime_id: self.runtime_id,
            path: self.path.to_string_lossy().into_owned(),
            active,
            total_events: self.counters.total_events.load(Ordering::Relaxed),
            total_bytes: self.counters.total_bytes.load(Ordering::Relaxed),
            gap_count: self.counters.gap_count.load(Ordering::Relaxed),
            marker_count: self.counters.marker_count.load(Ordering::Relaxed),
            max_bytes: self.max_bytes,
            truncated: self.counters.truncated.load(Ordering::Relaxed),
            end_reason,
        }
    }
}

#[derive(Clone, Copy)]
struct ReplayRow {
    start: u32,
    end: u32,
    kind: &'static str,
}

impl ReplayRow {
    fn decode(self, bytes: &[u8]) -> ReplayEventItem {
        // Indexes refer to the exact immutable bytes validated at open, never a reopened path.
        let record: WireRecord =
            serde_json::from_slice(&bytes[self.start as usize..self.end as usize])
                .expect("indexed replay record was already validated");
        match record {
            WireRecord::Meta { .. } => unreachable!("metadata is never indexed as an event"),
            WireRecord::Rx {
                seq,
                wall_ns,
                mono_ns,
                payload_b64,
                channel,
                peer,
            } => ReplayEventItem {
                seq,
                kind: "rx".into(),
                wall_ns,
                mono_ns,
                payload_b64: Some(payload_b64),
                channel,
                peer,
                dropped_events: None,
                dropped_bytes: None,
                reason: None,
                source: None,
                label: None,
                rule_id: None,
                operation: None,
                payload: None,
            },
            WireRecord::Tx {
                seq,
                wall_ns,
                mono_ns,
                payload_b64,
                channel,
                peer,
            } => ReplayEventItem {
                seq,
                kind: "tx".into(),
                wall_ns,
                mono_ns,
                payload_b64: Some(payload_b64),
                channel,
                peer,
                dropped_events: None,
                dropped_bytes: None,
                reason: None,
                source: None,
                label: None,
                rule_id: None,
                operation: None,
                payload: None,
            },
            WireRecord::Gap {
                seq,
                wall_ns,
                mono_ns,
                dropped_events,
                dropped_bytes,
                reason,
            } => ReplayEventItem {
                seq,
                kind: "gap".into(),
                wall_ns,
                mono_ns,
                payload_b64: None,
                channel: None,
                peer: None,
                dropped_events: Some(dropped_events),
                dropped_bytes: Some(dropped_bytes),
                reason: Some(reason),
                source: None,
                label: None,
                rule_id: None,
                operation: None,
                payload: None,
            },
            WireRecord::Marker {
                seq,
                wall_ns,
                mono_ns,
                source,
                label,
                rule_id,
            } => ReplayEventItem {
                seq,
                kind: "marker".into(),
                wall_ns,
                mono_ns,
                payload_b64: None,
                channel: None,
                peer: None,
                dropped_events: None,
                dropped_bytes: None,
                reason: None,
                source: Some(source),
                label: Some(label),
                rule_id,
                operation: None,
                payload: None,
            },
            WireRecord::Control {
                seq,
                wall_ns,
                mono_ns,
                operation,
                payload,
            } => ReplayEventItem {
                seq,
                kind: "control".into(),
                wall_ns,
                mono_ns,
                payload_b64: None,
                channel: None,
                peer: None,
                dropped_events: None,
                dropped_bytes: None,
                reason: None,
                source: None,
                label: None,
                rule_id: None,
                operation: Some(operation),
                payload: Some(payload),
            },
            WireRecord::End {
                seq,
                wall_ns,
                mono_ns,
                reason,
                ..
            } => ReplayEventItem {
                seq,
                kind: "end".into(),
                wall_ns,
                mono_ns,
                payload_b64: None,
                channel: None,
                peer: None,
                dropped_events: None,
                dropped_bytes: None,
                reason: Some(reason),
                source: None,
                label: None,
                rule_id: None,
                operation: None,
                payload: None,
            },
        }
    }
}

pub(crate) struct CaptureExport {
    pub path: PathBuf,
    snapshot: Option<Arc<LoadedReplay>>,
}

impl CaptureExport {
    pub fn write_to(&self, output: &mut impl Write) -> std::io::Result<()> {
        if let Some(replay) = &self.snapshot {
            output.write_all(&replay.bytes)
        } else {
            std::io::copy(&mut File::open(&self.path)?, output).map(|_| ())
        }
    }
}

struct LoadedReplay {
    replay_id: String,
    path: PathBuf,
    meta: ReplayMeta,
    bytes: Vec<u8>,
    events: Vec<ReplayRow>,
    gap_count: u64,
    marker_count: u64,
    end_reason: Option<String>,
    duration_ms: u64,
    first_mono_ns: u64,
    last_mono_ns: u64,
    skipped_corrupt_lines: usize,
    integrity: ReplayIntegrity,
    rx_channels: Vec<String>,
    loaded_order: u64,
}

impl LoadedReplay {
    fn retained_bytes(&self) -> u64 {
        self.bytes.capacity() as u64
            + self.events.capacity() as u64 * std::mem::size_of::<ReplayRow>() as u64
    }
}

pub type CaptureFinishedHook =
    Box<dyn FnOnce(EvidenceCaptureStatus, Option<ActivityLease>) + Send + 'static>;

pub struct EvidenceCaptureManager {
    active: Arc<Mutex<HashMap<String, Arc<ActiveCapture>>>>,
    recent_paths: Mutex<HashMap<String, (u64, PathBuf)>>,
    replays: Mutex<HashMap<String, Arc<LoadedReplay>>>,
    next_replay_order: AtomicU64,
}

impl Default for EvidenceCaptureManager {
    fn default() -> Self {
        Self::new()
    }
}

impl EvidenceCaptureManager {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            recent_paths: Mutex::new(HashMap::new()),
            replays: Mutex::new(HashMap::new()),
            next_replay_order: AtomicU64::new(1),
        }
    }

    pub fn is_active(&self, session_id: &str) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|active| active.get(session_id).cloned())
            .is_some_and(|entry| !entry.done_flag.load(Ordering::Acquire))
    }

    pub fn remember_capture_path(&self, capture_id: &str, path: PathBuf) {
        if let Ok(mut recent) = self.recent_paths.lock() {
            while recent.len() >= MAX_RECENT_PATHS {
                let oldest = recent
                    .iter()
                    .min_by_key(|(_, (order, _))| *order)
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(key) => {
                        recent.remove(&key);
                    }
                    None => break,
                }
            }
            let order = self.next_replay_order.fetch_add(1, Ordering::Relaxed);
            recent.insert(capture_id.to_string(), (order, path));
        }
    }

    /// Pin the displayed archive across the save dialog, even if the replay closes.
    pub(crate) fn export_source(&self, id: &str) -> Option<CaptureExport> {
        if let Some(snapshot) = self.replays.lock().ok()?.get(id).cloned() {
            return Some(CaptureExport {
                path: snapshot.path.clone(),
                snapshot: Some(snapshot),
            });
        }
        self.lookup_known_path(id).map(|path| CaptureExport {
            path,
            snapshot: None,
        })
    }

    pub fn lookup_known_path(&self, id: &str) -> Option<PathBuf> {
        if let Ok(recent) = self.recent_paths.lock() {
            if let Some((_, path)) = recent.get(id) {
                return Some(path.clone());
            }
        }
        if let Ok(active) = self.active.lock() {
            for item in active.values() {
                if item.capture_id == id || item.session_id == id {
                    return Some(item.path.clone());
                }
            }
        }
        None
    }

    pub fn build_default_capture_path(log_dir: &Path, session_id: &str) -> PathBuf {
        let sanitized: String = session_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .take(36)
            .collect();
        let stamp = Local::now().format("%Y%m%d_%H%M%S_%3f");
        let short_id = &Uuid::new_v4().simple().to_string()[..6];
        log_dir.join("captures").join(format!(
            "TauTerm_{stamp}_capture_{sanitized}_{short_id}.tauterm-capture.jsonl"
        ))
    }

    pub fn validate_max_bytes(max_bytes: Option<u64>) -> Result<u64, String> {
        let value = max_bytes.unwrap_or(DEFAULT_CAPTURE_MAX_BYTES);
        if !(MIN_CAPTURE_MAX_BYTES..=MAX_CAPTURE_MAX_BYTES).contains(&value) {
            return Err(format!(
                "capture size limit must be between {MIN_CAPTURE_MAX_BYTES} and {MAX_CAPTURE_MAX_BYTES} bytes"
            ));
        }
        Ok(value)
    }

    pub fn limits() -> EvidenceCaptureLimits {
        EvidenceCaptureLimits::current()
    }

    /// Start an evidence capture session. Returns [`StartedCapture`] so the caller
    /// can register an `evidence_capture` activity lease with `SessionStore`.
    pub fn start_capture(
        &self,
        meta: CaptureStartMetadata,
        subscription: Option<DataPlaneSubscription>,
        on_finished: Option<CaptureFinishedHook>,
    ) -> Result<StartedCapture, String> {
        self.start_capture_with_gate(meta, subscription, on_finished, None)
    }

    /// Like [`Self::start_capture`], but holds the writer at `start_gate` before it finalizes.
    /// `evidence_capture_start` releases the gate only after attaching the activity lease and
    /// emitting `evidence-capture-started`, so `evidence-capture-stopped` can never precede it.
    pub fn start_capture_with_gate(
        &self,
        meta: CaptureStartMetadata,
        subscription: Option<DataPlaneSubscription>,
        on_finished: Option<CaptureFinishedHook>,
        start_gate: Option<Arc<CaptureStartGate>>,
    ) -> Result<StartedCapture, String> {
        // Reject duplicate starts before touching the filesystem.
        {
            let active = self
                .active
                .lock()
                .map_err(|error| format!("evidence capture lock poisoned: {error}"))?;
            if let Some(existing) = active.get(&meta.session_id) {
                if !existing.done_flag.load(Ordering::Acquire) {
                    return Err("an evidence capture is already running for this session".into());
                }
            }
        }

        if let Some(parent) = meta.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("create capture directory failed: {error}"))?;
        }
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&meta.path)
            .map_err(|error| format!("open capture file failed: {error}"))?;

        let capture_id = Uuid::new_v4().to_string();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let done_flag = Arc::new(AtomicBool::new(false));
        let counters = Arc::new(CaptureCounters::new());
        let intake = Arc::new(CaptureIntakeQueue::new(
            CAPTURE_INTAKE_CAPACITY,
            subscription.is_some(),
        ));

        let entry = Arc::new(ActiveCapture {
            capture_id: capture_id.clone(),
            session_id: meta.session_id.clone(),
            runtime_id: meta.runtime_id,
            path: meta.path.clone(),
            max_bytes: meta.max_bytes,
            stop_flag: stop_flag.clone(),
            done_flag: done_flag.clone(),
            intake: intake.clone(),
            primary_reader: Mutex::new(None),
            start_gate,
            counters: counters.clone(),
            activity_lease: Mutex::new(None),
            join_handle: Mutex::new(None),
        });

        {
            let mut active = self
                .active
                .lock()
                .map_err(|error| format!("evidence capture lock poisoned: {error}"))?;
            if let Some(existing) = active.get(&meta.session_id) {
                if !existing.done_flag.load(Ordering::Acquire) {
                    return Err("an evidence capture is already running for this session".into());
                }
            }
            active.insert(meta.session_id.clone(), entry.clone());
        }

        // Start the primary subscription reader first: it forwards accepted `DataPlane` events
        // into the shared intake in subscription order while the writer thread starts. A failure
        // here must remove the entry; no writer thread exists yet.
        if let Some(reader_subscription) = subscription {
            let reader_intake = intake.clone();
            let reader_stop = stop_flag.clone();
            let reader_handle = match std::thread::Builder::new()
                .name(format!("tauterm-capture-rx-{}", &capture_id[..8]))
                .spawn(move || run_primary_reader(reader_subscription, reader_intake, reader_stop))
            {
                Ok(handle) => handle,
                Err(error) => {
                    if let Ok(mut active) = self.active.lock() {
                        if active
                            .get(&entry.session_id)
                            .is_some_and(|cur| cur.capture_id == entry.capture_id)
                        {
                            active.remove(&entry.session_id);
                        }
                    }
                    return Err(format!("spawn capture subscription reader failed: {error}"));
                }
            };
            if let Ok(mut slot) = entry.primary_reader.lock() {
                *slot = Some(reader_handle);
            }
        }

        let thread_entry = entry.clone();
        let active_map = Arc::clone(&self.active);
        let handle = std::thread::Builder::new()
            .name(format!("tauterm-capture-{}", &capture_id[..8]))
            .spawn(move || {
                run_capture_writer(file, meta, thread_entry, active_map, on_finished);
            })
            .map_err(|error| {
                entry.request_stop(None);
                entry.intake.close_all_admissions();
                if let Some(reader) = entry
                    .primary_reader
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take())
                {
                    let _ = reader.join();
                }
                if let Ok(mut active) = self.active.lock() {
                    if active
                        .get(&entry.session_id)
                        .is_some_and(|cur| cur.capture_id == entry.capture_id)
                    {
                        active.remove(&entry.session_id);
                    }
                }
                format!("spawn capture writer failed: {error}")
            })?;

        if let Ok(mut slot) = entry.join_handle.lock() {
            *slot = Some(handle);
        }
        self.remember_capture_path(&capture_id, entry.path.clone());

        let cancel_stop = stop_flag.clone();
        let cancel_intake = intake.clone();
        let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            cancel_intake.close_side_admission();
            cancel_stop.store(true, Ordering::Release);
        });
        let done_check = done_flag.clone();
        let done_fn: Arc<dyn Fn() -> bool + Send + Sync> =
            Arc::new(move || done_check.load(Ordering::Acquire));

        Ok(StartedCapture {
            status: entry.snapshot(),
            cancel_fn,
            done_fn,
        })
    }

    /// Attach the SessionStore activity lease to the exact `capture_id`. Returns `Some(lease)`
    /// back to the caller if the capture already ended before attachment so the caller releases it.
    pub fn attach_activity_lease(
        &self,
        session_id: &str,
        capture_id: &str,
        lease: ActivityLease,
    ) -> Option<ActivityLease> {
        if let Ok(active) = self.active.lock() {
            if let Some(entry) = active.get(session_id) {
                if entry.capture_id == capture_id && !entry.done_flag.load(Ordering::Acquire) {
                    if let Ok(mut slot) = entry.activity_lease.lock() {
                        *slot = Some(lease);
                        return None;
                    }
                }
            }
        }
        Some(lease)
    }

    /// Non-blocking signal for disconnect/teardown paths (e.g. RTT/Modbus unexpected disconnect).
    pub fn stop_for_session_nonblocking(&self, session_id: &str) {
        if let Ok(active) = self.active.lock() {
            if let Some(entry) = active.get(session_id) {
                entry.request_stop(None);
            }
        }
    }

    /// Like [`Self::stop_for_session_nonblocking`], but records a specific end reason (for example
    /// `session_closed` for an unexpected transport/probe loss instead of a user stop).
    pub fn stop_for_session_with_reason(&self, session_id: &str, reason: &'static str) {
        if let Ok(active) = self.active.lock() {
            if let Some(entry) = active.get(session_id) {
                entry.request_stop(Some(reason));
            }
        }
    }

    /// Signal and join every active capture writer thread cleanly (called from `RunEvent::Exit`).
    pub fn shutdown_all(&self) {
        let entries: Vec<Arc<ActiveCapture>> = {
            let Ok(mut active) = self.active.lock() else {
                return;
            };
            active.drain().map(|(_, entry)| entry).collect()
        };
        for entry in &entries {
            entry.request_stop(None);
            // On application exit the start command may never resume to open its gate; release it
            // so writer finalization (and lease release) cannot hang the shutdown path.
            if let Some(gate) = &entry.start_gate {
                gate.release();
            }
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
    }

    /// Stop an active capture and join its writer thread (blocking; call from `spawn_blocking`).
    /// Returns the final status plus any remaining `ActivityLease` for release in `SessionStore`.
    pub fn stop_capture(
        &self,
        session_id: &str,
        expected_runtime_id: Option<RuntimeId>,
    ) -> Result<(EvidenceCaptureStatus, Option<ActivityLease>), String> {
        let entry = {
            let mut active = self
                .active
                .lock()
                .map_err(|error| format!("evidence capture lock poisoned: {error}"))?;
            if let Some(expected) = expected_runtime_id {
                if let Some(current) = active.get(session_id) {
                    if current.runtime_id != expected {
                        return Err("capture belongs to a different session runtime".into());
                    }
                }
            }
            active
                .remove(session_id)
                .ok_or_else(|| "no active evidence capture for this session".to_string())?
        };
        entry.request_stop(None);
        let join = entry
            .join_handle
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(handle) = join {
            let _ = handle.join();
        }
        let lease = entry
            .activity_lease
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        Ok((entry.snapshot(), lease))
    }

    pub fn record_marker(
        &self,
        session_id: &str,
        expected_runtime_id: Option<RuntimeId>,
        source: String,
        label: String,
        rule_id: Option<String>,
    ) -> Result<(), String> {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            return Err("marker label cannot be empty".into());
        }
        let intake = {
            let active = self
                .active
                .lock()
                .map_err(|error| format!("evidence capture lock poisoned: {error}"))?;
            let entry = active
                .get(session_id)
                .filter(|item| {
                    !item.done_flag.load(Ordering::Acquire)
                        && expected_runtime_id.is_none_or(|rid| item.runtime_id == rid)
                })
                .ok_or_else(|| "no active evidence capture for this session".to_string())?;
            entry.intake.clone()
        };
        if intake.push_side(
            IntakeEvent::Marker {
                source,
                label: trimmed.chars().take(200).collect(),
                rule_id,
                timestamp: EventTimestamp::now_host(),
            },
            false,
        ) {
            Ok(())
        } else {
            Err("capture marker queue rejected event: side channel is full or the capture is stopping".into())
        }
    }

    /// Best-effort hook for recording control-plane events (e.g., Serial DTR/RTS/BREAK) into an
    /// active capture without failing the control operation when no capture is running.
    pub fn record_control_if_active(
        &self,
        session_id: &str,
        runtime_id: RuntimeId,
        operation: &str,
        payload: Value,
    ) {
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if entry.runtime_id != runtime_id || entry.done_flag.load(Ordering::Acquire) {
                return None;
            }
            Some(entry.intake.clone())
        });
        if let Some(queue) = target {
            queue.push_side(
                IntakeEvent::Control {
                    operation: operation.to_string(),
                    payload,
                    timestamp: EventTimestamp::now_host(),
                },
                true,
            );
        }
    }

    /// Best-effort hook for non-DataPlane sessions (UDP datagrams / RTT channels / TCP peer TX)
    /// to feed bytes into an active capture session for the exact `runtime_id`.
    pub fn record_external_bytes_if_active(
        &self,
        session_id: &str,
        runtime_id: RuntimeId,
        is_tx: bool,
        payload: Vec<u8>,
        channel: Option<String>,
        peer: Option<String>,
    ) {
        if payload.is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            if entry.runtime_id != runtime_id || entry.done_flag.load(Ordering::Acquire) {
                return None;
            }
            Some(entry.intake.clone())
        });
        if let Some(queue) = target {
            let timestamp = EventTimestamp::now_host();
            let event = if is_tx {
                IntakeEvent::Tx {
                    payload,
                    channel,
                    peer,
                    timestamp,
                }
            } else {
                IntakeEvent::Rx {
                    payload,
                    channel,
                    peer,
                    timestamp,
                }
            };
            queue.push_side(event, true);
        }
    }

    pub fn list_statuses(&self) -> Vec<EvidenceCaptureStatus> {
        let Ok(active) = self.active.lock() else {
            return Vec::new();
        };
        active.values().map(|entry| entry.snapshot()).collect()
    }

    pub fn get_status(&self, session_id: &str) -> Option<EvidenceCaptureStatus> {
        let active = self.active.lock().ok()?;
        active.get(session_id).map(|entry| entry.snapshot())
    }

    pub fn open_replay(&self, path: &Path) -> Result<ReplayOpenResult, String> {
        let mut loaded =
            load_capture_file(path, self.next_replay_order.fetch_add(1, Ordering::Relaxed))?;
        // A capture that is still running has no End yet. Only report it as a live snapshot when
        // the same path is actively being written; otherwise an End-less archive is incomplete.
        if loaded.integrity == ReplayIntegrity::Incomplete
            && self.is_active_capture_path(&loaded.path)
        {
            loaded.integrity = ReplayIntegrity::LiveSnapshot;
        }
        let summary = ReplayOpenResult {
            replay_id: loaded.replay_id.clone(),
            path: loaded.path.to_string_lossy().into_owned(),
            meta: loaded.meta.clone(),
            total_events: loaded.events.len(),
            gap_count: loaded.gap_count,
            marker_count: loaded.marker_count,
            end_reason: loaded.end_reason.clone(),
            duration_ms: loaded.duration_ms,
            first_mono_ns: loaded.first_mono_ns,
            skipped_corrupt_lines: loaded.skipped_corrupt_lines,
            integrity: loaded.integrity,
            rx_channels: loaded.rx_channels.clone(),
        };
        let mut replays = self
            .replays
            .lock()
            .map_err(|error| format!("replay store lock poisoned: {error}"))?;
        // Bound retained snapshots as well as their count. An individual archive
        // within the file limit always fits on its own, including its row index.
        while !replays.is_empty()
            && (replays.len() >= MAX_LOADED_REPLAYS
                || replays.values().map(|r| r.retained_bytes()).sum::<u64>()
                    + loaded.retained_bytes()
                    > MAX_CAPTURE_MAX_BYTES)
        {
            let victim = replays
                .iter()
                .min_by_key(|(_, item)| item.loaded_order)
                .map(|(id, _)| id.clone());
            match victim {
                Some(id) => {
                    replays.remove(&id);
                }
                None => break,
            }
        }
        replays.insert(loaded.replay_id.clone(), Arc::new(loaded));
        Ok(summary)
    }

    /// Whether `path` belongs to a capture writer that has not finished yet.
    fn is_active_capture_path(&self, path: &Path) -> bool {
        let Ok(active) = self.active.lock() else {
            return false;
        };
        let canonical_target = std::fs::canonicalize(path).ok();
        active.values().any(|entry| {
            if entry.done_flag.load(Ordering::Acquire) {
                return false;
            }
            if entry.path == path {
                return true;
            }
            match (&canonical_target, std::fs::canonicalize(&entry.path)) {
                (Some(target), Ok(candidate)) => &candidate == target,
                _ => false,
            }
        })
    }

    pub fn close_replay(&self, replay_id: &str) -> bool {
        self.replays
            .lock()
            .ok()
            .and_then(|mut replays| replays.remove(replay_id))
            .is_some()
    }

    fn replay(&self, replay_id: &str) -> Result<Arc<LoadedReplay>, String> {
        self.replays
            .lock()
            .map_err(|error| format!("replay store lock poisoned: {error}"))?
            .get(replay_id)
            .cloned()
            .ok_or_else(|| format!("replay session not found: {replay_id}"))
    }

    /// Distinct non-empty RX channel names for a loaded replay, in first-appearance order.
    pub fn replay_rx_channels(&self, replay_id: &str) -> Result<Vec<String>, String> {
        Ok(self.replay(replay_id)?.rx_channels.clone())
    }

    /// Reconstruct ordered RX data and explicit gaps from a loaded replay for offline signal
    /// extraction. TX/control/marker records are intentionally excluded.
    ///
    /// Archives that did not end cleanly finish the stream with one synthetic `Gap` so downstream
    /// framing/extraction never treats a corrupt or unterminated tail as a lossless completion.
    /// Its `dropped_events` is the number of unreadable trailing records when loading stopped early
    /// (at least one for a corrupt tail) and zero when only the `End` record is missing.
    pub fn replay_stream_events(
        &self,
        replay_id: &str,
    ) -> Result<impl Iterator<Item = ReplayStreamEvent> + 'static, String> {
        let loaded = self.replay(replay_id)?;
        let trailing_gap =
            (loaded.integrity != ReplayIntegrity::CleanEnded).then(|| ReplayStreamEvent::Gap {
                mono_ns: loaded.last_mono_ns,
                dropped_events: loaded.skipped_corrupt_lines as u64,
                dropped_bytes: 0,
            });
        let events = (0..loaded.events.len()).filter_map(move |index| {
            let row = loaded.events[index];
            if !matches!(row.kind, "rx" | "gap") {
                return None;
            }
            let item = row.decode(&loaded.bytes);
            let mono_ns = item.mono_ns;
            if let Some(b64) = item.payload_b64 {
                return match STANDARD.decode(b64) {
                    Ok(bytes) => (!bytes.is_empty()).then_some(ReplayStreamEvent::Data {
                        mono_ns,
                        bytes,
                        channel: item.channel,
                        peer: item.peer,
                    }),
                    // Load validation rejects invalid Base64, so this is only a defensive fallback
                    // that keeps corrupt payloads discontinuous instead of stitching bytes.
                    Err(_) => Some(ReplayStreamEvent::Gap {
                        mono_ns,
                        dropped_events: 1,
                        dropped_bytes: 0,
                    }),
                };
            }
            Some(ReplayStreamEvent::Gap {
                mono_ns,
                dropped_events: item.dropped_events.unwrap_or(0),
                dropped_bytes: item.dropped_bytes.unwrap_or(0),
            })
        });
        Ok(events.chain(trailing_gap))
    }

    /// Return the complete marker + gap index for a loaded replay, in archive order. Unlike the
    /// paginated timeline/table reads this deliberately has no 2000-record cap because the replay
    /// overlay uses it to jump anywhere in a long archive.
    pub fn read_replay_highlights(&self, replay_id: &str) -> Result<ReplayEventsPage, String> {
        let loaded = self.replay(replay_id)?;
        let events: Vec<ReplayEventItem> = loaded
            .events
            .iter()
            .filter(|item| item.kind == "marker" || item.kind == "gap")
            .map(|row| row.decode(&loaded.bytes))
            .collect();
        let total_matching = events.len();
        Ok(ReplayEventsPage {
            events,
            total_matching,
            offset: 0,
            limit: total_matching,
        })
    }

    pub fn read_replay_events(
        &self,
        replay_id: &str,
        kinds: Option<&[String]>,
        query: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<ReplayEventsPage, String> {
        let loaded = self.replay(replay_id)?;
        let limit = limit.clamp(1, 2000);
        let q = query
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        if q.is_none() && kinds.is_none_or(|filter| filter.is_empty()) {
            let events = loaded
                .events
                .iter()
                .skip(offset)
                .take(limit)
                .map(|row| row.decode(&loaded.bytes))
                .collect();
            return Ok(ReplayEventsPage {
                events,
                total_matching: loaded.events.len(),
                offset,
                limit,
            });
        }
        let mut total_matching = 0;
        let mut events = Vec::with_capacity(limit);
        for row in &loaded.events {
            if let Some(filter_kinds) = kinds {
                if !filter_kinds.is_empty() && !filter_kinds.iter().any(|k| k == row.kind) {
                    continue;
                }
            }
            let item = row.decode(&loaded.bytes);
            if let Some(needle) = &q {
                let matched = item
                    .label
                    .as_deref()
                    .is_some_and(|v| v.to_ascii_lowercase().contains(needle))
                    || item
                        .operation
                        .as_deref()
                        .is_some_and(|v| v.to_ascii_lowercase().contains(needle))
                    || item
                        .reason
                        .as_deref()
                        .is_some_and(|v| v.to_ascii_lowercase().contains(needle))
                    || item
                        .channel
                        .as_deref()
                        .is_some_and(|v| v.to_ascii_lowercase().contains(needle))
                    || item
                        .peer
                        .as_deref()
                        .is_some_and(|v| v.to_ascii_lowercase().contains(needle))
                    || item.payload_b64.as_deref().is_some_and(|b64| {
                        STANDARD.decode(b64.as_bytes()).ok().is_some_and(|bytes| {
                            String::from_utf8_lossy(&bytes)
                                .to_ascii_lowercase()
                                .contains(needle)
                        })
                    });
                if !matched {
                    continue;
                }
            }
            if total_matching >= offset && events.len() < limit {
                events.push(item);
            }
            total_matching += 1;
        }

        Ok(ReplayEventsPage {
            events,
            total_matching,
            offset,
            limit,
        })
    }
}

fn clock_domain_label(domain: ClockDomain) -> &'static str {
    match domain {
        ClockDomain::HostMonotonic => "host_monotonic",
        ClockDomain::TargetCycles => "target_cycles",
    }
}

fn write_jsonl_line(
    writer: &mut BufWriter<File>,
    record: &WireRecord,
    total_bytes: &AtomicU64,
) -> Result<u64, std::io::Error> {
    let line = encode_jsonl_line(record)?;
    writer.write_all(&line)?;
    let written = line.len() as u64;
    total_bytes.fetch_add(written, Ordering::Relaxed);
    Ok(written)
}

fn encode_jsonl_line(record: &WireRecord) -> Result<Vec<u8>, std::io::Error> {
    let mut line = serde_json::to_vec(record)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    line.push(b'\n');
    Ok(line)
}

fn flush_if_due(
    writer: &mut BufWriter<File>,
    last_flush: &mut Instant,
    force: bool,
) -> Result<(), std::io::Error> {
    if force || last_flush.elapsed() >= FLUSH_INTERVAL {
        writer.flush()?;
        *last_flush = Instant::now();
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecordWriteOutcome {
    Written,
    SizeLimit,
}

/// Write one JSONL record, reserving space for the End sentinel. Counters advance only after the
/// record was actually written so a size-limited record is never reported as present in the
/// archive.
fn write_capture_record(
    writer: &mut BufWriter<File>,
    last_flush: &mut Instant,
    counters: &CaptureCounters,
    max_bytes: u64,
    record: WireRecord,
    immediate_flush: bool,
) -> Result<RecordWriteOutcome, std::io::Error> {
    let line = encode_jsonl_line(&record)?;
    let bytes = line.len() as u64;
    let current = counters.total_bytes.load(Ordering::Relaxed);
    if current
        .saturating_add(bytes)
        .saturating_add(END_RECORD_RESERVE_BYTES)
        > max_bytes
    {
        return Ok(RecordWriteOutcome::SizeLimit);
    }
    writer.write_all(&line)?;
    counters.total_bytes.fetch_add(bytes, Ordering::Relaxed);
    counters.total_events.fetch_add(1, Ordering::Relaxed);
    match &record {
        WireRecord::Marker { .. } => {
            counters.marker_count.fetch_add(1, Ordering::Relaxed);
        }
        WireRecord::Gap { .. } => {
            counters.gap_count.fetch_add(1, Ordering::Relaxed);
        }
        WireRecord::Meta { .. }
        | WireRecord::Rx { .. }
        | WireRecord::Tx { .. }
        | WireRecord::Control { .. }
        | WireRecord::End { .. } => {}
    }
    flush_if_due(writer, last_flush, immediate_flush)?;
    Ok(RecordWriteOutcome::Written)
}

/// Convert one consumed intake event into its archive record. The writer has already assigned
/// `seq`, so ordering is fixed by the intake FIFO and never by producer type.
fn intake_event_record(seq: u64, event: IntakeEvent) -> (WireRecord, bool) {
    match event {
        IntakeEvent::Marker {
            source,
            label,
            rule_id,
            timestamp,
        } => (
            WireRecord::Marker {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                source,
                label,
                rule_id,
            },
            true,
        ),
        IntakeEvent::Control {
            operation,
            payload,
            timestamp,
        } => (
            WireRecord::Control {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                operation,
                payload,
            },
            true,
        ),
        IntakeEvent::Rx {
            payload,
            channel,
            peer,
            timestamp,
        } => (
            WireRecord::Rx {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                payload_b64: STANDARD.encode(&payload),
                channel,
                peer,
            },
            false,
        ),
        IntakeEvent::Tx {
            payload,
            channel,
            peer,
            timestamp,
        } => (
            WireRecord::Tx {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                payload_b64: STANDARD.encode(&payload),
                channel,
                peer,
            },
            false,
        ),
        IntakeEvent::Gap {
            dropped_events,
            dropped_bytes,
            reason,
            timestamp,
        } => (
            WireRecord::Gap {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                dropped_events,
                dropped_bytes,
                reason,
            },
            true,
        ),
    }
}

/// Forward primary `DataPlane` events into the shared intake in subscription order.
///
/// Stop/disconnect closes admission and drains everything already accepted by the subscription
/// before marking primary admission done, so the writer's final drain sees both primary and side
/// records and can never drop a queued subscription event behind a stop flag.
///
/// On a transport close or disconnected subscription the reader records `session_closed` and also
/// closes side admission. The transport's unreported gap counts (`BacklogExceeded`) are captured
/// before the subscription is dropped so the writer can record them before `End`.
fn run_primary_reader(
    subscription: DataPlaneSubscription,
    intake: Arc<CaptureIntakeQueue>,
    stop_flag: Arc<AtomicBool>,
) {
    let mut close_reason: Option<&'static str> = None;
    loop {
        if stop_flag.load(Ordering::Acquire) {
            // Stop requested: close side admission and detach the subscription before draining. The
            // acknowledged detach guarantees the subscription queue is finite, so an ordinary Stop
            // drains exactly the already-accepted events instead of chasing a live producer
            // indefinitely under sustained traffic.
            intake.close_side_admission();
            if !subscription.close_admission() {
                log::warn!(
                    "evidence capture subscription close was not confirmed before stop drain; draining the accepted backlog"
                );
            }
            drain_subscription_into_intake(&subscription, &intake);
            break;
        }
        match subscription.recv_timeout(POLL_SLICE) {
            Ok(DataPlaneEvent::Closed(_)) => {
                intake.close_side_admission();
                drain_subscription_into_intake(&subscription, &intake);
                close_reason = Some("session_closed");
                break;
            }
            Ok(event) => {
                if let Some(intake_event) = IntakeEvent::from_data_plane(event) {
                    intake.push_primary(intake_event);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                intake.close_side_admission();
                drain_subscription_into_intake(&subscription, &intake);
                close_reason = Some("session_closed");
                break;
            }
        }
    }
    let unreported = subscription
        .disconnect_reason()
        .map(|reason| reason.unreported_gap_counts())
        .unwrap_or((0, 0));
    intake.finish_primary(close_reason, unreported);
}

fn drain_subscription_into_intake(
    subscription: &DataPlaneSubscription,
    intake: &CaptureIntakeQueue,
) {
    // `Empty` and `Disconnected` both mean the already-accepted subscription backlog is drained.
    while let Ok(event) = subscription.try_recv() {
        if let Some(intake_event) = IntakeEvent::from_data_plane(event) {
            intake.push_primary(intake_event);
        }
    }
}

/// Close every admission and join the primary reader. Called when the writer stops for a reason
/// that cannot drain more records (`io_error`, size limit) and after the normal drain has finished
/// (where the reader is already exiting).
fn stop_and_join_primary_reader(entry: &ActiveCapture) {
    entry.intake.close_all_admissions();
    entry.stop_flag.store(true, Ordering::Release);
    let reader = entry
        .primary_reader
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Some(handle) = reader {
        let _ = handle.join();
    }
}

/// Write the End sentinel only after prior buffered records are flushed and synced. A durability
/// failure after the End line was written appends a corrective `io_error` End (best effort) so a
/// later replay does not report a clean stop.
fn write_end_and_sync(
    writer: &mut BufWriter<File>,
    counters: &CaptureCounters,
    max_bytes: u64,
    seq: u64,
    end_reason: &str,
) -> Result<(), std::io::Error> {
    let ended = EventTimestamp::now_host();
    let end_record = WireRecord::End {
        seq,
        wall_ns: ended.wall_unix_ns,
        mono_ns: ended.mono_ns,
        reason: end_reason.to_string(),
        total_events: counters.total_events.load(Ordering::Relaxed),
        total_bytes: counters.total_bytes.load(Ordering::Relaxed),
        gap_count: counters.gap_count.load(Ordering::Relaxed),
    };

    writer.flush()?;
    writer.get_ref().sync_data()?;

    let line = encode_jsonl_line(&end_record)?;
    writer.write_all(&line)?;
    counters
        .total_bytes
        .fetch_add(line.len() as u64, Ordering::Relaxed);
    writer.flush()?;
    if let Err(error) = writer.get_ref().sync_data() {
        let corrective = WireRecord::End {
            seq: seq.saturating_add(1),
            wall_ns: ended.wall_unix_ns,
            mono_ns: ended.mono_ns,
            reason: "io_error".to_string(),
            total_events: counters.total_events.load(Ordering::Relaxed),
            total_bytes: counters.total_bytes.load(Ordering::Relaxed),
            gap_count: counters.gap_count.load(Ordering::Relaxed),
        };
        if let Ok(corrective_line) = encode_jsonl_line(&corrective) {
            let current = counters.total_bytes.load(Ordering::Relaxed);
            if current.saturating_add(corrective_line.len() as u64) <= max_bytes
                && writer.write_all(&corrective_line).is_ok()
            {
                let _ = counters
                    .total_bytes
                    .fetch_add(corrective_line.len() as u64, Ordering::Relaxed);
                let _ = writer.flush();
                let _ = writer.get_ref().sync_data();
            }
        }
        return Err(error);
    }
    Ok(())
}

fn run_capture_writer(
    file: File,
    meta: CaptureStartMetadata,
    entry: Arc<ActiveCapture>,
    active_map: Arc<Mutex<HashMap<String, Arc<ActiveCapture>>>>,
    on_finished: Option<CaptureFinishedHook>,
) {
    let mut writer = BufWriter::new(file);
    let started = EventTimestamp::now_host();
    let header = WireRecord::Meta {
        schema_version: EVIDENCE_CAPTURE_SCHEMA_VERSION,
        capture_id: entry.capture_id.clone(),
        started_wall_ns: started.wall_unix_ns,
        clock_domain: clock_domain_label(started.clock_domain).to_string(),
        session_id: meta.session_id.clone(),
        plugin_id: meta.plugin_id,
        session_name: meta.session_name,
        endpoint: meta.endpoint,
        encoding: meta.encoding,
        app_version: meta.app_version,
        max_bytes: meta.max_bytes,
    };

    let mut seq: u64 = 0;
    let mut last_flush = Instant::now();
    let mut end_reason: String;

    if write_jsonl_line(&mut writer, &header, &entry.counters.total_bytes).is_err()
        || writer.flush().is_err()
    {
        end_reason = "io_error".to_string();
        stop_and_join_primary_reader(&entry);
        finalize_capture(&entry, &active_map, end_reason, on_finished);
        return;
    }

    let write_record = |writer: &mut BufWriter<File>,
                        last_flush: &mut Instant,
                        record: WireRecord,
                        immediate_flush: bool|
     -> Result<bool, std::io::Error> {
        match write_capture_record(
            writer,
            last_flush,
            &entry.counters,
            entry.max_bytes,
            record,
            immediate_flush,
        )? {
            RecordWriteOutcome::Written => Ok(false),
            RecordWriteOutcome::SizeLimit => Ok(true),
        }
    };

    'capture: loop {
        // A stop request closes side admission immediately so no new side event can enter after
        // this point. Already-accepted records stay in the intake and are drained below; `seq` is
        // assigned only when this writer consumes them.
        if entry.stop_flag.load(Ordering::Acquire) {
            entry.intake.close_side_admission();
        }
        match entry.intake.wait_next(POLL_SLICE) {
            IntakeWait::Event(event) => {
                seq += 1;
                let (record, flush_now) = intake_event_record(seq, event);
                match write_record(&mut writer, &mut last_flush, record, flush_now) {
                    Ok(true) => {
                        entry.counters.truncated.store(true, Ordering::Release);
                        end_reason = "size_limit_truncated".to_string();
                        break 'capture;
                    }
                    Ok(false) => {}
                    Err(_) => {
                        end_reason = "io_error".to_string();
                        break 'capture;
                    }
                }
            }
            IntakeWait::Timeout => {
                if let Err(error) = flush_if_due(&mut writer, &mut last_flush, false) {
                    log::error!("evidence capture periodic flush failed: {error}");
                    end_reason = "io_error".to_string();
                    break 'capture;
                }
            }
            IntakeWait::Drained => {
                // Both producers closed admission and every accepted primary/side record has been
                // written in intake order. Only now is the final end reason resolved and `End`
                // written; an ordinary Stop can therefore never drop accepted events silently.
                end_reason = resolve_end_reason(&entry);
                break 'capture;
            }
        }
    }

    // The writer is done consuming. On the normal drain path the reader already finished; on
    // error/size-limit exits it must still be stopped so no thread outlives the capture and late
    // producers are rejected.
    stop_and_join_primary_reader(&entry);

    // Surface gaps that became known only as the subscription ended. A full subscriber queue at
    // close carries its unreported dropped counts in `BacklogExceeded`; never let those disappear
    // with the detached channel. This also applies to an ordinary Stop: accepted-but-unreadable
    // subscription events become an explicit Gap before `End`, never a silently clean user stop.
    if end_reason != "io_error" && end_reason != "size_limit_truncated" {
        let (events, bytes) = entry.intake.take_unreported_gap();
        if events > 0 || bytes > 0 {
            seq += 1;
            let timestamp = EventTimestamp::now_host();
            let record = WireRecord::Gap {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                dropped_events: events,
                dropped_bytes: bytes,
                reason: "subscriber_backlog_overflow".to_string(),
            };
            match write_record(&mut writer, &mut last_flush, record, true) {
                Ok(true) => {
                    entry.counters.truncated.store(true, Ordering::Release);
                    end_reason = "size_limit_truncated".to_string();
                }
                Ok(false) => {}
                Err(error) => {
                    log::error!("evidence capture trailing gap write failed: {error}");
                    end_reason = "io_error".to_string();
                }
            }
        }
    }

    // Ensure prior records are flushed and synced before writing End. Every failure here must
    // override the apparent stop reason so a capture with missing/unflushed tail data is never
    // reported as a successful user/session stop.
    if end_reason != "io_error" {
        let end_seq = seq.saturating_add(1);
        if let Err(error) = write_end_and_sync(
            &mut writer,
            &entry.counters,
            entry.max_bytes,
            end_seq,
            &end_reason,
        ) {
            log::error!("evidence capture End/flush/sync failed: {error}");
            end_reason = "io_error".to_string();
        }
    }

    finalize_capture(&entry, &active_map, end_reason, on_finished);
}

/// Resolve the archive end reason once both admissions are closed and the intake is drained.
/// An explicit forced reason (for example RTT unexpected disconnect → `session_closed`) wins. An
/// ordinary Stop stays `user_stopped`; a transport close that ended the reader on its own becomes
/// `session_closed`.
fn resolve_end_reason(entry: &ActiveCapture) -> String {
    if let Some(forced) = entry.counters.take_forced_end_reason() {
        return forced;
    }
    if entry.stop_flag.load(Ordering::Acquire) {
        return "user_stopped".to_string();
    }
    entry
        .intake
        .close_reason()
        .unwrap_or("session_closed")
        .to_string()
}

fn finalize_capture(
    entry: &ActiveCapture,
    active_map: &Mutex<HashMap<String, Arc<ActiveCapture>>>,
    end_reason: String,
    on_finished: Option<CaptureFinishedHook>,
) {
    // Wait for `evidence_capture_start` to attach the activity lease and emit
    // `evidence-capture-started` before this capture can report completion. Direct kernel callers
    // start without a gate.
    if let Some(gate) = &entry.start_gate {
        gate.wait();
    }
    entry.intake.close_all_admissions();
    if let Ok(mut slot) = entry.counters.end_reason.lock() {
        *slot = Some(end_reason);
    }
    entry.done_flag.store(true, Ordering::Release);
    let lease = entry
        .activity_lease
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Ok(mut active) = active_map.lock() {
        if active
            .get(&entry.session_id)
            .is_some_and(|current| current.capture_id == entry.capture_id)
        {
            active.remove(&entry.session_id);
        }
    }
    if let Some(hook) = on_finished {
        hook(entry.snapshot(), lease);
    }
}

fn load_capture_file(path: &Path, loaded_order: u64) -> Result<LoadedReplay, String> {
    let metadata =
        std::fs::metadata(path).map_err(|error| format!("cannot access capture file: {error}"))?;
    if !metadata.is_file() {
        return Err("capture path is not a regular file".into());
    }
    if metadata.len() > MAX_CAPTURE_MAX_BYTES {
        return Err(format!(
            "capture file exceeds maximum replay size ({MAX_CAPTURE_MAX_BYTES} bytes)"
        ));
    }
    let file = File::open(path).map_err(|error| format!("cannot open capture file: {error}"))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_CAPTURE_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("cannot read capture: {error}"))?;
    if bytes.len() as u64 > MAX_CAPTURE_MAX_BYTES {
        return Err("capture grew beyond the replay size limit".into());
    }

    let mut meta: Option<ReplayMeta> = None;
    let mut events: Vec<ReplayRow> = Vec::new();
    let mut gap_count: u64 = 0;
    let mut marker_count: u64 = 0;
    let mut end_reason: Option<String> = None;
    let mut last_end_index: Option<usize> = None;
    let mut end_total_events: Option<u64> = None;
    let mut end_gap_count: Option<u64> = None;
    let mut first_mono_ns: Option<u64> = None;
    let mut last_mono_ns: u64 = 0;
    let mut skipped_corrupt_lines: usize = 0;
    let mut rx_channels: Vec<String> = Vec::new();
    let mut last_seq: Option<u64> = None;
    let mut duplicate_end = false;
    let mut duplicate_meta = false;
    let mut sequence_violation = false;
    let mut invalid_base64 = false;
    let mut records_after_end = false;
    let mut end_total_mismatch = false;
    let mut end_gap_mismatch = false;

    let mut position = 0;
    for line in bytes.split_inclusive(|byte| *byte == b'\n') {
        let line_start = position;
        position += line.len();
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let parsed: WireRecord = match serde_json::from_slice(line) {
            Ok(record) => record,
            Err(error) => {
                if meta.is_none() {
                    return Err(format!("invalid capture header: {error}"));
                }
                // A crash can truncate only the tail. Stop at the first corrupt line instead of
                // continuing past a hole: replay, the event table, the read-only terminal and
                // offline signal extraction must never join bytes from both sides of an
                // unreadable record.
                skipped_corrupt_lines += 1;
                break;
            }
        };

        match parsed {
            WireRecord::Meta {
                schema_version,
                capture_id,
                started_wall_ns,
                clock_domain,
                session_id,
                plugin_id,
                session_name,
                endpoint,
                encoding,
                app_version,
                max_bytes,
            } => {
                if meta.is_some() {
                    // A second meta header makes the archive ambiguous; stop loading at the first
                    // violation so every consumer sees the same validated prefix.
                    duplicate_meta = true;
                    skipped_corrupt_lines += 1;
                    break;
                }
                if schema_version != EVIDENCE_CAPTURE_SCHEMA_VERSION {
                    return Err(format!(
                        "unsupported capture schemaVersion: {schema_version} (expected {EVIDENCE_CAPTURE_SCHEMA_VERSION})"
                    ));
                }
                meta = Some(ReplayMeta {
                    schema_version,
                    capture_id,
                    started_wall_ns,
                    clock_domain,
                    session_id,
                    plugin_id,
                    session_name,
                    endpoint,
                    encoding,
                    app_version,
                    max_bytes,
                });
            }
            record => {
                if meta.is_none() {
                    return Err("expected capture metadata before events".into());
                }
                // `End` is terminal: the only legal record after the first End is the writer's
                // corrective `io_error` End. A non-End record after End stops loading and keeps
                // the End as the final event.
                let is_end = matches!(record, WireRecord::End { .. });
                if end_reason.is_some() && !is_end {
                    records_after_end = true;
                    skipped_corrupt_lines += 1;
                    break;
                }
                // Sequence numbers must strictly increase in archive order; the UI's seq jumps
                // rely on this ordering. Values may skip (for example an End that follows a
                // size-limited record) but may never repeat or move backwards.
                let seq = match &record {
                    WireRecord::Rx { seq, .. }
                    | WireRecord::Tx { seq, .. }
                    | WireRecord::Gap { seq, .. }
                    | WireRecord::Marker { seq, .. }
                    | WireRecord::Control { seq, .. }
                    | WireRecord::End { seq, .. } => *seq,
                    WireRecord::Meta { .. } => unreachable!("handled above"),
                };
                if last_seq.is_some_and(|previous| seq <= previous) {
                    sequence_violation = true;
                    skipped_corrupt_lines += 1;
                    break;
                }
                // Invalid Base64 is corrupt record data. Validate it at load so the event table,
                // terminal and offline extraction all stop at the same record instead of silently
                // showing/ignoring an unreadable payload.
                if let WireRecord::Rx { payload_b64, .. } | WireRecord::Tx { payload_b64, .. } =
                    &record
                {
                    if STANDARD.decode(payload_b64.as_bytes()).is_err() {
                        invalid_base64 = true;
                        skipped_corrupt_lines += 1;
                        break;
                    }
                }
                if let WireRecord::Rx {
                    channel: Some(channel),
                    ..
                } = &record
                {
                    if !channel.is_empty() && !rx_channels.iter().any(|known| known == channel) {
                        rx_channels.push(channel.clone());
                    }
                }
                last_seq = Some(seq);
                let (kind, mono_ns) = match &record {
                    WireRecord::Rx { mono_ns, .. } => ("rx", *mono_ns),
                    WireRecord::Tx { mono_ns, .. } => ("tx", *mono_ns),
                    WireRecord::Marker { mono_ns, .. } => {
                        marker_count += 1;
                        ("marker", *mono_ns)
                    }
                    WireRecord::Gap { mono_ns, .. } => {
                        gap_count += 1;
                        ("gap", *mono_ns)
                    }
                    WireRecord::Control { mono_ns, .. } => ("control", *mono_ns),
                    WireRecord::End {
                        mono_ns,
                        reason,
                        total_events,
                        gap_count: end_gaps,
                        ..
                    } => {
                        end_reason = Some(reason.clone());
                        end_total_events = Some(*total_events);
                        end_gap_count = Some(*end_gaps);
                        ("end", *mono_ns)
                    }
                    WireRecord::Meta { .. } => unreachable!("handled above"),
                };
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                let row = ReplayRow {
                    start: line_start as u32,
                    end: position as u32,
                    kind,
                };
                if kind == "end" {
                    if let Some(index) = last_end_index {
                        // Consecutive End records are the writer's corrective `io_error` path;
                        // replay keeps the last End as the archive's terminal record.
                        duplicate_end = true;
                        events[index] = row;
                        continue;
                    }
                    last_end_index = Some(events.len());
                }
                events.push(row);
            }
        }
    }

    let meta = meta.ok_or_else(|| "capture file is missing its meta header".to_string())?;

    // The End counters are a self-check: `totalEvents` counts event rows written before End and
    // `gapCount` counts gap rows. Either disagreeing with the loaded prefix means the archive is
    // not verifiably complete even though an End line exists.
    let loaded_event_rows = events
        .len()
        .saturating_sub(usize::from(last_end_index.is_some()));
    if let Some(total_events) = end_total_events {
        if total_events != loaded_event_rows as u64 {
            end_total_mismatch = true;
        }
    }
    if let Some(expected_gaps) = end_gap_count {
        if expected_gaps != gap_count {
            end_gap_mismatch = true;
        }
    }

    let has_end = end_reason.is_some();
    let end_reason_is_clean = end_reason
        .as_deref()
        .is_some_and(|reason| !reason.is_empty() && reason != "io_error");
    let clean_ended = has_end
        && end_reason_is_clean
        && !duplicate_end
        && !duplicate_meta
        && !sequence_violation
        && !invalid_base64
        && !records_after_end
        && !end_total_mismatch
        && !end_gap_mismatch
        && skipped_corrupt_lines == 0;
    let integrity = if has_end {
        if clean_ended {
            ReplayIntegrity::CleanEnded
        } else {
            ReplayIntegrity::CorruptStop
        }
    } else {
        // `open_replay` upgrades this to `LiveSnapshot` when the path still belongs to a running
        // capture writer.
        ReplayIntegrity::Incomplete
    };

    let duration_ms = first_mono_ns
        .map(|start| last_mono_ns.saturating_sub(start) / 1_000_000)
        .unwrap_or(0);

    Ok(LoadedReplay {
        replay_id: Uuid::new_v4().to_string(),
        path: path.to_path_buf(),
        meta,
        bytes,
        events,
        gap_count,
        marker_count,
        end_reason,
        duration_ms,
        first_mono_ns: first_mono_ns.unwrap_or(0),
        last_mono_ns,
        skipped_corrupt_lines,
        integrity,
        rx_channels,
        loaded_order,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::signal_pipeline::model::{ExtractorConfig, FramingMode};
    use crate::kernel::signal_pipeline::{SignalInputEvent, SignalPipelineManager};
    use crate::transport::{
        BlockingByteStream, DataPlaneRuntime, ReadStatus, SubscriptionFilter, TransportError,
    };
    use std::collections::VecDeque;

    struct TestStream {
        reads: VecDeque<Vec<u8>>,
    }

    impl BlockingByteStream for TestStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if let Some(chunk) = self.reads.pop_front() {
                let n = chunk.len().min(buf.len());
                buf[..n].copy_from_slice(&chunk[..n]);
                Ok(ReadStatus::Data(n))
            } else {
                std::thread::sleep(Duration::from_millis(5));
                Ok(ReadStatus::Idle)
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

    #[test]
    fn indexed_archive_pages_are_stable_and_filtered_without_reopening_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("long.jsonl");
        let mut writer = BufWriter::new(File::create(&path).unwrap());
        let meta = WireRecord::Meta {
            schema_version: EVIDENCE_CAPTURE_SCHEMA_VERSION,
            capture_id: "test".into(),
            started_wall_ns: 0,
            clock_domain: "test".into(),
            session_id: "s".into(),
            plugin_id: "serial".into(),
            session_name: "test".into(),
            endpoint: "test".into(),
            encoding: "utf-8".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            max_bytes: MAX_CAPTURE_MAX_BYTES,
        };
        writeln!(writer, "{}", serde_json::to_string(&meta).unwrap()).unwrap();
        for seq in 1..=10_001 {
            let record = WireRecord::Rx {
                seq,
                wall_ns: 0,
                mono_ns: seq,
                payload_b64: "YWJj".into(),
                channel: None,
                peer: None,
            };
            writeln!(writer, "{}", serde_json::to_string(&record).unwrap()).unwrap();
        }
        drop(writer);
        let manager = EvidenceCaptureManager::new();
        let opened = manager.open_replay(&path).unwrap();
        let id = &opened.replay_id;
        let original = std::fs::read(&path).unwrap();
        std::fs::write(&path, b"replaced").unwrap();
        let page = manager
            .read_replay_events(id, None, None, 10_000, 2_000)
            .unwrap();
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].seq, 10_001);
        let page = manager
            .read_replay_events(id, None, Some("ABC"), 4999, 1)
            .unwrap();
        assert_eq!(page.total_matching, 10_001);
        assert_eq!(page.events[0].seq, 5_000);
        assert_eq!(opened.integrity, ReplayIntegrity::Incomplete);
        assert!(opened.rx_channels.is_empty());
        assert_eq!(opened.skipped_corrupt_lines, 0);
        let stream = manager.replay_stream_events(id).unwrap();
        let export = manager.export_source(id).unwrap();
        manager.close_replay(id);
        let mut copy = Vec::new();
        export.write_to(&mut copy).unwrap();
        assert_eq!(copy, original);
        let stream = stream.collect::<Vec<_>>();
        assert_eq!(
            stream.len(),
            10_002,
            "10001 RX records plus the trailing gap"
        );
        assert!(matches!(
            &stream[0],
            ReplayStreamEvent::Data { bytes, channel: None, peer: None, .. } if bytes == b"abc"
        ));
        assert!(
            matches!(
                stream.last(),
                Some(ReplayStreamEvent::Gap {
                    dropped_events: 0,
                    ..
                })
            ),
            "an End-less archive must end the extraction stream with a discontinuity gap"
        );
    }

    #[test]
    fn capture_cannot_truncate_an_existing_archive() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("existing.jsonl");
        std::fs::write(&path, b"original").unwrap();
        let result = EvidenceCaptureManager::new().start_capture(
            CaptureStartMetadata {
                session_id: "s".into(),
                runtime_id: RuntimeId(1),
                plugin_id: "serial".into(),
                session_name: "test".into(),
                endpoint: "test".into(),
                encoding: "utf-8".into(),
                app_version: env!("CARGO_PKG_VERSION").into(),
                path: path.clone(),
                max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
            },
            None,
            None,
        );
        assert!(result.is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"original");
    }

    #[test]
    fn evidence_capture_records_rx_tx_marker_control_and_replays_cleanly() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-test-{}", Uuid::new_v4()));
        let path = dir.join("sample.tauterm-capture.jsonl");
        let runtime = DataPlaneRuntime::spawn(Box::new(TestStream {
            reads: VecDeque::from([b"BOOT OK\r\n".to_vec()]),
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter("evidence-test", 64, SubscriptionFilter::evidence())
            .unwrap();

        let mgr = EvidenceCaptureManager::new();
        let started_cap = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-cap-1".into(),
                    runtime_id: RuntimeId(1),
                    plugin_id: "serial".into(),
                    session_name: "MCU-A".into(),
                    endpoint: "COM3".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.1".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                Some(sub),
                None,
            )
            .unwrap();
        let started = started_cap.status;
        let done = started_cap.done_fn;
        assert!(started.active);

        runtime.handle.write(b"AT\r\n").unwrap();
        mgr.record_marker(
            "s-cap-1",
            Some(RuntimeId(1)),
            "user".into(),
            "Reset pulse".into(),
            None,
        )
        .unwrap();
        mgr.record_control_if_active(
            "s-cap-1",
            RuntimeId(1),
            "set_dtr",
            serde_json::json!({ "asserted": true }),
        );
        std::thread::sleep(Duration::from_millis(80));

        let (stopped, _) = mgr.stop_capture("s-cap-1", Some(RuntimeId(1))).unwrap();
        assert!(!stopped.active);
        assert!(done());
        assert_eq!(stopped.end_reason.as_deref(), Some("user_stopped"));
        assert!(stopped.total_events >= 4);
        assert_eq!(stopped.marker_count, 1);

        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.meta.schema_version, EVIDENCE_CAPTURE_SCHEMA_VERSION);
        assert_eq!(opened.meta.session_name, "MCU-A");
        assert_eq!(opened.marker_count, 1);
        assert_eq!(opened.end_reason.as_deref(), Some("user_stopped"));
        assert_eq!(opened.skipped_corrupt_lines, 0);
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
        assert!(opened.rx_channels.is_empty());

        let page = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 100)
            .unwrap();
        let kinds: Vec<&str> = page.events.iter().map(|e| e.kind.as_str()).collect();
        assert!(kinds.contains(&"rx"));
        assert!(kinds.contains(&"tx"));
        assert!(kinds.contains(&"marker"));
        assert!(kinds.contains(&"control"));
        assert_eq!(kinds.last(), Some(&"end"));

        let markers_only = mgr
            .read_replay_events(&opened.replay_id, Some(&["marker".into()]), None, 0, 50)
            .unwrap();
        assert_eq!(markers_only.total_matching, 1);
        assert_eq!(markers_only.events[0].label.as_deref(), Some("Reset pulse"));
        let highlights = mgr.read_replay_highlights(&opened.replay_id).unwrap();
        assert_eq!(highlights.total_matching, 1);
        assert_eq!(highlights.events[0].kind, "marker");
        let stream_events = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert!(
            stream_events
                .iter()
                .any(|event| matches!(event, ReplayStreamEvent::Data { .. })),
            "replay stream extraction must include RX data and stay ordered"
        );
        assert!(
            stream_events
                .iter()
                .all(|event| !matches!(event, ReplayStreamEvent::Gap { .. })),
            "a cleanly ended archive must not synthesize a trailing gap"
        );

        runtime.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evidence_capture_truncates_explicitly_at_size_limit_and_tolerates_corrupt_tail() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-trunc-{}", Uuid::new_v4()));
        let path = dir.join("trunc.tauterm-capture.jsonl");
        let mgr = EvidenceCaptureManager::new();

        let started_trunc = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-trunc".into(),
                    runtime_id: RuntimeId(2),
                    plugin_id: "network".into(),
                    session_name: "UDP".into(),
                    endpoint: "127.0.0.1:9000".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.1".into(),
                    path: path.clone(),
                    max_bytes: 4096,
                },
                None,
                None,
            )
            .unwrap();
        let done = started_trunc.done_fn;

        for i in 0..100 {
            mgr.record_external_bytes_if_active(
                "s-trunc",
                RuntimeId(2),
                false,
                vec![b'A' + (i % 26); 64],
                None,
                Some("127.0.0.1:9000".into()),
            );
        }

        let deadline = Instant::now() + Duration::from_secs(2);
        while !done() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(done(), "capture should auto-stop at size limit");
        assert!(!mgr.is_active("s-trunc"));

        let archived_bytes = std::fs::metadata(&path).unwrap().len();
        assert!(
            archived_bytes <= 4096,
            "the writer must stop before crossing maxBytes: {archived_bytes}"
        );
        let opened_before_tail = mgr.open_replay(&path).unwrap();
        assert_eq!(
            opened_before_tail.end_reason.as_deref(),
            Some("size_limit_truncated")
        );
        assert_eq!(opened_before_tail.integrity, ReplayIntegrity::CleanEnded);
        assert!(opened_before_tail.total_events > 0);

        // Append a simulated crash-truncated trailing line and verify replay still opens cleanly.
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{{\"type\":\"rx\",\"seq\":999").unwrap();
        drop(file);

        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.end_reason.as_deref(), Some("size_limit_truncated"));
        assert_eq!(opened.skipped_corrupt_lines, 1);
        assert_eq!(
            opened.integrity,
            ReplayIntegrity::CorruptStop,
            "a corrupt tail after End must not be reported as a clean stop"
        );
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert!(
            matches!(
                stream.last(),
                Some(ReplayStreamEvent::Gap {
                    dropped_events: 1,
                    dropped_bytes: 0,
                    ..
                })
            ),
            "offline extraction must append a trailing gap for the corrupt tail"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn capture_limits_are_validated_and_exposed_as_one_source() {
        let limits = EvidenceCaptureManager::limits();
        assert_eq!(limits.min_bytes, 64 * 1024 * 1024);
        assert_eq!(limits.max_bytes, 512 * 1024 * 1024);
        assert_eq!(limits.default_bytes, 256 * 1024 * 1024);
        assert_eq!(
            limits.preset_bytes,
            vec![
                64 * 1024 * 1024,
                128 * 1024 * 1024,
                256 * 1024 * 1024,
                512 * 1024 * 1024
            ]
        );
        assert!(EvidenceCaptureManager::validate_max_bytes(None).is_ok());
        assert!(EvidenceCaptureManager::validate_max_bytes(Some(limits.min_bytes)).is_ok());
        assert!(EvidenceCaptureManager::validate_max_bytes(Some(limits.max_bytes)).is_ok());
        assert!(EvidenceCaptureManager::validate_max_bytes(Some(limits.min_bytes - 1)).is_err());
        assert!(EvidenceCaptureManager::validate_max_bytes(Some(limits.max_bytes + 1)).is_err());
        assert_eq!(
            EvidenceCaptureManager::validate_max_bytes(Some(128 * 1024 * 1024)).unwrap(),
            128 * 1024 * 1024
        );
    }

    #[test]
    fn side_channel_overflow_gap_precedes_post_drop_events_and_resets_offline_framing() {
        let queue = CaptureIntakeQueue::new(2, false);
        let timestamp = EventTimestamp::now_host();
        let rx = |payload: &[u8]| IntakeEvent::Rx {
            payload: payload.to_vec(),
            channel: None,
            peer: None,
            timestamp,
        };
        assert!(queue.push_side(rx(b"temp=1"), true));
        assert!(queue.push_side(rx(b"rpm=2"), true));
        assert!(!queue.push_side(rx(b",temp=2"), true));
        let first = queue.try_pop().expect("first pre-drop event");
        assert!(queue.push_side(rx(b"\ntemp=3\n"), true));
        let mut ordered = vec![first];
        while let Some(event) = queue.try_pop() {
            ordered.push(event);
        }
        assert_eq!(ordered.len(), 4);

        let mut inputs = Vec::new();
        let mut gap = None;
        for (index, event) in ordered.into_iter().enumerate() {
            match event {
                IntakeEvent::Rx { payload, .. } => inputs.push(SignalInputEvent::Data {
                    mono_ns: index as u64,
                    bytes: payload,
                }),
                IntakeEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    ..
                } => {
                    gap = Some((dropped_events, dropped_bytes));
                    inputs.push(SignalInputEvent::Gap {
                        mono_ns: index as u64,
                        dropped_events,
                        dropped_bytes,
                    });
                }
                other => panic!("unexpected side event: {other:?}"),
            }
        }
        assert_eq!(gap, Some((1, 7)));

        let (batch, _) = SignalPipelineManager::analyze_offline(
            "side-gap",
            inputs,
            &FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: 64,
            },
            &ExtractorConfig::KeyValue {
                auto_discover: true,
                keys: Vec::new(),
            },
            100,
        )
        .unwrap();
        assert_eq!(batch.channels.len(), 1);
        assert_eq!(batch.channels[0].name, "temp");
        assert!((batch.channels[0].latest - 3.0).abs() < 1e-9);
        assert_eq!(
            batch.dropped_frames, 2,
            "the in-band gap discards the partial pre-gap frame (1) and accounts the gap event (1)"
        );
    }

    #[test]
    fn single_intake_preserves_fifo_order_between_primary_and_side_events() {
        let queue = CaptureIntakeQueue::new(8, true);
        let timestamp = EventTimestamp::now_host();
        let primary_rx = |payload: &[u8]| IntakeEvent::Rx {
            payload: payload.to_vec(),
            channel: None,
            peer: None,
            timestamp,
        };
        assert!(queue.push_primary(primary_rx(b"P1")));
        assert!(queue.push_primary(primary_rx(b"P2")));
        assert!(queue.push_side(
            IntakeEvent::Marker {
                source: "user".into(),
                label: "M1".into(),
                rule_id: None,
                timestamp,
            },
            false,
        ));
        assert!(queue.push_primary(primary_rx(b"P3")));
        assert!(queue.push_side(
            IntakeEvent::Rx {
                payload: b"S1".to_vec(),
                channel: Some("RTT:1".into()),
                peer: None,
                timestamp,
            },
            true,
        ));
        let mut labels = Vec::new();
        while let Some(event) = queue.try_pop() {
            labels.push(match event {
                IntakeEvent::Rx { payload, .. } => String::from_utf8(payload).unwrap(),
                IntakeEvent::Marker { label, .. } => format!("marker:{label}"),
                other => panic!("unexpected intake event: {other:?}"),
            });
        }
        assert_eq!(
            labels,
            vec!["P1", "P2", "marker:M1", "P3", "S1"],
            "primary and side records share one FIFO; a marker must not jump ahead of primary events already forwarded to the intake"
        );

        // Primary overflow is folded into a trailing gap with its own counts; a marker is rejected
        // without adding a gap, and post-drop primary data stays ordered after the gap.
        let full = CaptureIntakeQueue::new(1, true);
        assert!(full.push_primary(primary_rx(b"A")));
        assert!(!full.push_primary(primary_rx(b"BC")));
        assert!(!full.push_side(
            IntakeEvent::Marker {
                source: "user".into(),
                label: "rejected".into(),
                rule_id: None,
                timestamp,
            },
            false,
        ));
        assert!(matches!(
            full.try_pop(),
            Some(IntakeEvent::Rx { payload, .. }) if payload == b"A"
        ));
        assert!(matches!(
            full.try_pop(),
            Some(IntakeEvent::Gap {
                dropped_events: 1,
                dropped_bytes: 2,
                ref reason,
                ..
            }) if reason == "primary_intake_backpressure"
        ));
        assert!(full.try_pop().is_none());
    }

    #[test]
    fn closing_side_admission_preserves_queued_records_and_rejects_new_ones() {
        let queue = CaptureIntakeQueue::new(4, false);
        let timestamp = EventTimestamp::now_host();
        assert!(queue.push_side(
            IntakeEvent::Marker {
                source: "user".into(),
                label: "queued marker".into(),
                rule_id: None,
                timestamp,
            },
            false,
        ));
        assert!(queue.push_side(
            IntakeEvent::Control {
                operation: "set_dtr".into(),
                payload: serde_json::json!({ "asserted": true }),
                timestamp,
            },
            true,
        ));
        queue.close_side_admission();
        assert!(!queue.push_side(
            IntakeEvent::Rx {
                payload: b"rx-after-close".to_vec(),
                channel: None,
                peer: None,
                timestamp,
            },
            true,
        ));
        assert!(matches!(
            queue.try_pop(),
            Some(IntakeEvent::Marker { label, .. }) if label == "queued marker"
        ));
        assert!(matches!(
            queue.try_pop(),
            Some(IntakeEvent::Control { operation, .. }) if operation == "set_dtr"
        ));
        assert!(matches!(
            queue.wait_next(Duration::from_millis(10)),
            IntakeWait::Drained
        ));
        assert!(queue.try_pop().is_none());
    }

    #[test]
    fn size_limited_records_are_not_counted_as_written() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-count-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("count.tauterm-capture.jsonl");
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        let mut writer = BufWriter::new(file);
        let counters = CaptureCounters::new();
        let mut last_flush = Instant::now();
        let marker = |seq: u64| WireRecord::Marker {
            seq,
            wall_ns: 1,
            mono_ns: 1,
            source: "user".into(),
            label: "too large to fit".into(),
            rule_id: None,
        };
        let outcome = write_capture_record(
            &mut writer,
            &mut last_flush,
            &counters,
            END_RECORD_RESERVE_BYTES + 8,
            marker(1),
            true,
        )
        .unwrap();
        assert_eq!(outcome, RecordWriteOutcome::SizeLimit);
        assert_eq!(counters.marker_count.load(Ordering::Relaxed), 0);
        assert_eq!(counters.total_events.load(Ordering::Relaxed), 0);
        assert_eq!(counters.total_bytes.load(Ordering::Relaxed), 0);

        let outcome = write_capture_record(
            &mut writer,
            &mut last_flush,
            &counters,
            4096,
            marker(1),
            true,
        )
        .unwrap();
        assert_eq!(outcome, RecordWriteOutcome::Written);
        assert_eq!(counters.marker_count.load(Ordering::Relaxed), 1);
        assert_eq!(counters.total_events.load(Ordering::Relaxed), 1);
        writer.flush().unwrap();
        drop(writer);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replay_stops_at_mid_file_corruption_and_does_not_load_later_records() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-mid-{}", Uuid::new_v4()));
        let path = dir.join("mid.tauterm-capture.jsonl");
        let mgr = EvidenceCaptureManager::new();
        let started = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-mid-corrupt".into(),
                    runtime_id: RuntimeId(9),
                    plugin_id: "network".into(),
                    session_name: "UDP".into(),
                    endpoint: "127.0.0.1:9000".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                None,
                None,
            )
            .unwrap();
        let done = started.done_fn;
        let payloads: [&[u8]; 3] = [b"first", b"second", b"third"];
        for payload in payloads {
            mgr.record_external_bytes_if_active(
                "s-mid-corrupt",
                RuntimeId(9),
                false,
                payload.to_vec(),
                None,
                None,
            );
        }
        let _ = mgr
            .stop_capture("s-mid-corrupt", Some(RuntimeId(9)))
            .unwrap();
        assert!(done());

        let original = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = original.lines().collect();
        assert!(lines.len() >= 5, "expected meta + 3 rx + end");
        let mut corrupted = String::new();
        for (index, line) in lines.iter().enumerate() {
            if index == 2 {
                corrupted.push_str("{\"type\":\"rx\",\"seq\":");
            } else {
                corrupted.push_str(line);
            }
            corrupted.push('\n');
        }
        std::fs::write(&path, corrupted).unwrap();

        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.skipped_corrupt_lines, 1);
        assert_eq!(opened.total_events, 1);
        assert!(opened.end_reason.is_none());
        assert_eq!(opened.integrity, ReplayIntegrity::Incomplete);
        assert!(opened.rx_channels.is_empty());
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(
            stream.len(),
            2,
            "the loaded prefix is followed by one trailing gap"
        );
        match &stream[0] {
            ReplayStreamEvent::Data {
                bytes,
                channel,
                peer,
                ..
            } => {
                assert_eq!(bytes, b"first");
                assert!(channel.is_none());
                assert!(peer.is_none());
            }
            other => panic!("unexpected replay event: {other:?}"),
        }
        assert!(matches!(
            &stream[1],
            ReplayStreamEvent::Gap {
                dropped_events: 1,
                dropped_bytes: 0,
                ..
            }
        ));
        let page = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 10)
            .unwrap();
        assert_eq!(page.total_matching, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unexpected_rtt_stop_records_session_closed_end_reason() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-rtt-{}", Uuid::new_v4()));
        let path = dir.join("rtt.tauterm-capture.jsonl");
        let mgr = EvidenceCaptureManager::new();
        let started = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-rtt-end".into(),
                    runtime_id: RuntimeId(11),
                    plugin_id: "rtt".into(),
                    session_name: "RTT".into(),
                    endpoint: "probe".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                None,
                None,
            )
            .unwrap();
        let done = started.done_fn;
        mgr.stop_for_session_with_reason("s-rtt-end", "session_closed");
        let deadline = Instant::now() + Duration::from_secs(2);
        while !done() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(done(), "RTT capture should stop promptly");
        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.end_reason.as_deref(), Some("session_closed"));
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_end_records_keep_only_the_final_io_error_reason() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-ends-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ends.tauterm-capture.jsonl");
        let meta = serde_json::json!({
            "type": "meta",
            "schemaVersion": 1,
            "captureId": "capture-1",
            "startedWallNs": 1,
            "clockDomain": "host_monotonic",
            "sessionId": "session-1",
            "pluginId": "serial",
            "sessionName": "Serial",
            "endpoint": "COM3",
            "encoding": "utf-8",
            "appVersion": "0.7.2",
            "maxBytes": DEFAULT_CAPTURE_MAX_BYTES,
        });
        let clean_end = serde_json::json!({
            "type": "end",
            "seq": 1,
            "wallNs": 2,
            "monoNs": 2,
            "reason": "user_stopped",
            "totalEvents": 0,
            "totalBytes": 0,
            "gapCount": 0,
        });
        let corrective_end = serde_json::json!({
            "type": "end",
            "seq": 2,
            "wallNs": 3,
            "monoNs": 3,
            "reason": "io_error",
            "totalEvents": 0,
            "totalBytes": 0,
            "gapCount": 0,
        });
        let file = format!("{meta}\n{clean_end}\n{corrective_end}\n");
        std::fs::write(&path, file).unwrap();

        let mgr = EvidenceCaptureManager::new();
        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.total_events, 1);
        assert_eq!(opened.end_reason.as_deref(), Some("io_error"));
        assert_eq!(
            opened.integrity,
            ReplayIntegrity::CorruptStop,
            "a corrective duplicate End must not qualify as a clean stop"
        );
        assert!(opened.rx_channels.is_empty());
        let page = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 10)
            .unwrap();
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].kind, "end");
        assert_eq!(page.events[0].reason.as_deref(), Some("io_error"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn test_meta_json() -> Value {
        serde_json::json!({
            "type": "meta",
            "schemaVersion": EVIDENCE_CAPTURE_SCHEMA_VERSION,
            "captureId": "capture-x",
            "startedWallNs": 1,
            "clockDomain": "host_monotonic",
            "sessionId": "session-x",
            "pluginId": "rtt",
            "sessionName": "RTT",
            "endpoint": "probe",
            "encoding": "utf-8",
            "appVersion": "0.7.2",
            "maxBytes": DEFAULT_CAPTURE_MAX_BYTES,
        })
    }

    fn write_test_jsonl(path: &Path, records: &[Value]) {
        let mut text = String::new();
        for record in records {
            text.push_str(&serde_json::to_string(record).unwrap());
            text.push('\n');
        }
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn primary_reader_stop_drain_forwards_every_accepted_subscription_event() {
        let runtime = DataPlaneRuntime::spawn(Box::new(TestStream {
            reads: VecDeque::new(),
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter("evidence-reader-drain", 64, SubscriptionFilter::evidence())
            .unwrap();
        for index in 0..32u8 {
            runtime.handle.write(&[b'T', index]).unwrap();
        }
        let intake = Arc::new(CaptureIntakeQueue::new(64, true));
        // The stop is already requested when the reader starts: it must still drain every event
        // the transport accepted into the subscription before closing primary admission.
        let stop = Arc::new(AtomicBool::new(true));
        let reader = std::thread::spawn({
            let intake = intake.clone();
            let stop = stop.clone();
            move || run_primary_reader(sub, intake, stop)
        });
        reader.join().unwrap();
        let mut payloads = Vec::new();
        while let Some(event) = intake.try_pop() {
            match event {
                IntakeEvent::Tx { payload, .. } => payloads.push(payload),
                other => panic!("unexpected intake event: {other:?}"),
            }
        }
        let expected: Vec<Vec<u8>> = (0..32u8).map(|index| vec![b'T', index]).collect();
        assert_eq!(
            payloads, expected,
            "every subscription event accepted before Stop must be drained in FIFO order"
        );
        assert_eq!(intake.close_reason(), None);
        runtime.join();
    }

    #[test]
    fn subscription_close_admission_fences_new_events_so_stop_drain_is_bounded() {
        let runtime = DataPlaneRuntime::spawn(Box::new(TestStream {
            reads: VecDeque::new(),
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter(
                "evidence-close-admission",
                64,
                SubscriptionFilter::evidence(),
            )
            .unwrap();
        runtime.handle.write(b"BEFORE").unwrap();
        assert!(
            sub.close_admission(),
            "the actor must confirm the subscription detach while the transport stays live"
        );
        // Published after the acknowledged close, this event must never enter the receiver; a
        // drain loop can therefore reach Empty after the accepted backlog instead of chasing a
        // live producer under sustained traffic.
        runtime.handle.write(b"AFTER").unwrap();
        let mut payloads = Vec::new();
        while let Ok(DataPlaneEvent::Tx { payload, .. }) = sub.try_recv() {
            payloads.push(payload.to_vec());
        }
        assert_eq!(
            payloads,
            vec![b"BEFORE".to_vec()],
            "close_admission must fence post-close events while keeping accepted events readable"
        );
        assert!(
            matches!(sub.try_recv(), Err(mpsc::TryRecvError::Disconnected)),
            "the acknowledged detach drops the producer end, so the receiver reports a closed channel once drained"
        );
        runtime.join();
    }

    #[test]
    fn stop_drains_accepted_primary_and_side_events_before_end() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-drain-{}", Uuid::new_v4()));
        let path = dir.join("stop-drain.tauterm-capture.jsonl");
        let runtime = DataPlaneRuntime::spawn(Box::new(TestStream {
            reads: VecDeque::new(),
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter("evidence-stop-drain", 256, SubscriptionFilter::evidence())
            .unwrap();
        let mgr = EvidenceCaptureManager::new();
        let started = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-stop-drain".into(),
                    runtime_id: RuntimeId(21),
                    plugin_id: "serial".into(),
                    session_name: "COM4".into(),
                    endpoint: "COM4".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                Some(sub),
                None,
            )
            .unwrap();
        let done = started.done_fn;
        // Confirmed writes publish their TX event before acknowledging, so every one is accepted
        // by the subscription and must survive the immediate Stop even if it is still queued.
        let writes = 64usize;
        for index in 0..writes {
            runtime
                .handle
                .write(format!("TX-{index:03}\n").as_bytes())
                .unwrap();
        }
        mgr.record_marker(
            "s-stop-drain",
            Some(RuntimeId(21)),
            "user".into(),
            "stop boundary".into(),
            None,
        )
        .unwrap();
        mgr.record_control_if_active(
            "s-stop-drain",
            RuntimeId(21),
            "set_dtr",
            serde_json::json!({ "asserted": true }),
        );

        let (stopped, _) = mgr
            .stop_capture("s-stop-drain", Some(RuntimeId(21)))
            .unwrap();
        assert!(done());
        assert_eq!(stopped.end_reason.as_deref(), Some("user_stopped"));
        assert_eq!(
            stopped.gap_count, 0,
            "ordinary Stop must not record loss gaps"
        );
        assert!(!stopped.truncated);
        assert_eq!(stopped.marker_count, 1);

        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
        assert_eq!(opened.end_reason.as_deref(), Some("user_stopped"));
        assert_eq!(opened.gap_count, 0);
        assert_eq!(opened.marker_count, 1);
        let events = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 200)
            .unwrap()
            .events;
        let tx_payloads: Vec<String> = events
            .iter()
            .filter(|event| event.kind == "tx")
            .map(|event| {
                let bytes = STANDARD
                    .decode(event.payload_b64.as_deref().expect("tx payload"))
                    .unwrap();
                String::from_utf8(bytes).unwrap()
            })
            .collect();
        let expected: Vec<String> = (0..writes)
            .map(|index| format!("TX-{index:03}\n"))
            .collect();
        assert_eq!(
            tx_payloads, expected,
            "accepted primary TX events must all be written, in subscription order"
        );
        assert_eq!(
            events.iter().filter(|event| event.kind == "marker").count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.kind == "control")
                .count(),
            1
        );
        assert_eq!(events.iter().filter(|event| event.kind == "gap").count(), 0);
        assert!(
            events.windows(2).all(|pair| pair[0].seq < pair[1].seq),
            "seq must be assigned in strict intake order"
        );
        assert_eq!(events.last().unwrap().kind, "end");
        assert_eq!(
            events.last().unwrap().seq as usize,
            events.len(),
            "End follows the last written record without skipped seqs"
        );
        runtime.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disconnect_records_unreported_subscription_backlog_as_gap_before_end() {
        use crate::transport::DataPlaneSubscriptionEnd;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unreported.tauterm-capture.jsonl");
        let runtime = DataPlaneRuntime::spawn(Box::new(TestStream {
            reads: VecDeque::new(),
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter("evidence-unreported", 1, SubscriptionFilter::evidence())
            .unwrap();
        runtime.handle.write(b"TX1").unwrap();
        runtime.handle.write(b"TX2").unwrap();
        // Shut down while the one-slot subscriber queue is still full: the transport detaches with
        // `BacklogExceeded` carrying the undelivered gap counts (1 event / 3 bytes).
        runtime.join();
        assert!(matches!(
            sub.disconnect_reason(),
            Some(DataPlaneSubscriptionEnd::BacklogExceeded {
                unreported_gap_events: 1,
                unreported_gap_bytes: 3,
                ..
            })
        ));

        let mgr = EvidenceCaptureManager::new();
        let started = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-unreported".into(),
                    runtime_id: RuntimeId(22),
                    plugin_id: "network".into(),
                    session_name: "Peer".into(),
                    endpoint: "127.0.0.1:9000".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                Some(sub),
                None,
            )
            .unwrap();
        let done = started.done_fn;
        let deadline = Instant::now() + Duration::from_secs(2);
        while !done() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(done(), "disconnected capture should finish promptly");
        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.end_reason.as_deref(), Some("session_closed"));
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
        assert_eq!(opened.gap_count, 1);
        assert_eq!(
            opened.total_events, 3,
            "one delivered TX, one accounted gap, and End"
        );
        let events = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 20)
            .unwrap()
            .events;
        let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
        assert_eq!(kinds, vec!["tx", "gap", "end"]);
        assert_eq!(
            STANDARD
                .decode(events[0].payload_b64.as_deref().unwrap())
                .unwrap(),
            b"TX1"
        );
        assert_eq!(
            events[1].reason.as_deref(),
            Some("subscriber_backlog_overflow")
        );
        assert_eq!(events[1].dropped_events, Some(1));
        assert_eq!(events[1].dropped_bytes, Some(3));
    }

    #[test]
    fn start_gate_holds_finalization_until_lease_is_attached() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gated.tauterm-capture.jsonl");
        let gate = Arc::new(CaptureStartGate::new());
        let (hook_tx, hook_rx) = mpsc::channel::<(EvidenceCaptureStatus, Option<ActivityLease>)>();
        let mgr = EvidenceCaptureManager::new();
        let started = mgr
            .start_capture_with_gate(
                CaptureStartMetadata {
                    session_id: "s-gate".into(),
                    runtime_id: RuntimeId(23),
                    plugin_id: "rtt".into(),
                    session_name: "RTT".into(),
                    endpoint: "probe".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                None,
                Some(Box::new(move |status, lease| {
                    let _ = hook_tx.send((status, lease));
                })),
                Some(gate.clone()),
            )
            .unwrap();
        // The writer finishes almost immediately; it must block before reporting completion.
        mgr.stop_for_session_nonblocking("s-gate");
        std::thread::sleep(Duration::from_millis(150));
        assert!(
            hook_rx.try_recv().is_err(),
            "the completion hook must wait for the start gate"
        );
        // Attach the lease while finalization is held, exactly like evidence_capture_start does.
        assert!(
            mgr.attach_activity_lease("s-gate", &started.status.capture_id, ActivityLease(7))
                .is_none(),
            "the capture must still accept its activity lease before the gate opens"
        );
        gate.release();
        let (status, lease) = hook_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("completion hook runs after the gate opens");
        assert_eq!(
            lease.map(|lease| lease.0),
            Some(7),
            "finalize must hand the attached lease to the completion hook"
        );
        assert_eq!(status.end_reason.as_deref(), Some("user_stopped"));
        assert!(!status.active);
        assert!((started.done_fn)());
        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
    }

    #[test]
    fn live_capture_snapshot_is_reported_as_live_snapshot_integrity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.tauterm-capture.jsonl");
        let mgr = EvidenceCaptureManager::new();
        let _started = mgr
            .start_capture(
                CaptureStartMetadata {
                    session_id: "s-live".into(),
                    runtime_id: RuntimeId(24),
                    plugin_id: "rtt".into(),
                    session_name: "RTT".into(),
                    endpoint: "probe".into(),
                    encoding: "utf-8".into(),
                    app_version: "0.7.2".into(),
                    path: path.clone(),
                    max_bytes: DEFAULT_CAPTURE_MAX_BYTES,
                },
                None,
                None,
            )
            .unwrap();
        // Wait until the writer has flushed its meta header; a live archive has no End yet.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if std::fs::read_to_string(&path).is_ok_and(|text| text.contains("\"type\":\"meta\"")) {
                break;
            }
            assert!(Instant::now() < deadline, "meta header was not flushed");
            std::thread::sleep(Duration::from_millis(10));
        }
        let live = mgr.open_replay(&path).unwrap();
        assert_eq!(live.integrity, ReplayIntegrity::LiveSnapshot);
        assert!(live.end_reason.is_none());
        assert_eq!(live.skipped_corrupt_lines, 0);

        let _ = mgr.stop_capture("s-live", Some(RuntimeId(24))).unwrap();
        let finished = mgr.open_replay(&path).unwrap();
        assert_eq!(finished.integrity, ReplayIntegrity::CleanEnded);
        assert_eq!(finished.end_reason.as_deref(), Some("user_stopped"));
    }

    #[test]
    fn replay_validation_rejects_invalid_base64_sequence_duplicate_meta_and_records_after_end() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = EvidenceCaptureManager::new();
        let meta = test_meta_json();
        let rx = |seq: u64, payload: &str, channel: Option<&str>| {
            serde_json::json!({
                "type": "rx",
                "seq": seq,
                "wallNs": seq,
                "monoNs": seq,
                "payloadB64": payload,
                "channel": channel,
            })
        };
        let end = |seq: u64, total_events: u64, gap_count: u64, reason: &str| {
            serde_json::json!({
                "type": "end",
                "seq": seq,
                "wallNs": seq,
                "monoNs": seq,
                "reason": reason,
                "totalEvents": total_events,
                "totalBytes": 0,
                "gapCount": gap_count,
            })
        };

        // 1. Invalid Base64 in the middle: loading stops before it, so the table, terminal and
        // offline extraction all see the same prefix and no End.
        let invalid_b64 = dir.path().join("invalid-b64.jsonl");
        write_test_jsonl(
            &invalid_b64,
            &[
                meta.clone(),
                rx(1, "YWJj", Some("RTT:0")),
                rx(2, "invalid!", Some("RTT:1")),
                rx(3, "ZGVm", None),
                end(4, 3, 0, "user_stopped"),
            ],
        );
        let opened = mgr.open_replay(&invalid_b64).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::Incomplete);
        assert_eq!(opened.skipped_corrupt_lines, 1);
        assert_eq!(opened.total_events, 1);
        assert!(opened.end_reason.is_none());
        assert_eq!(opened.rx_channels, vec!["RTT:0".to_string()]);
        let events = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 10)
            .unwrap()
            .events;
        assert_eq!(
            events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            vec![1]
        );
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(stream.len(), 2);
        assert!(matches!(
            &stream[0],
            ReplayStreamEvent::Data { bytes, channel: Some(channel), .. }
                if bytes == b"abc" && channel == "RTT:0"
        ));
        assert!(matches!(
            &stream[1],
            ReplayStreamEvent::Gap {
                dropped_events: 1,
                ..
            }
        ));

        // 2. Non-monotonic seq stops at the repeated seq.
        let seq_gap = dir.path().join("seq-gap.jsonl");
        write_test_jsonl(
            &seq_gap,
            &[
                meta.clone(),
                rx(1, "YQ==", None),
                rx(1, "Yg==", None),
                end(2, 2, 0, "user_stopped"),
            ],
        );
        let opened = mgr.open_replay(&seq_gap).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::Incomplete);
        assert_eq!(opened.total_events, 1);
        assert_eq!(opened.skipped_corrupt_lines, 1);

        // 3. Duplicate meta stops loading at the second header; the first stays authoritative.
        let duplicate_meta = dir.path().join("dup-meta.jsonl");
        write_test_jsonl(
            &duplicate_meta,
            &[
                meta.clone(),
                rx(1, "YQ==", None),
                meta.clone(),
                rx(2, "Yg==", None),
                end(3, 2, 0, "user_stopped"),
            ],
        );
        let opened = mgr.open_replay(&duplicate_meta).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::Incomplete);
        assert_eq!(opened.total_events, 1);
        assert_eq!(opened.skipped_corrupt_lines, 1);

        // 4. A record after End is rejected; End stays terminal and the archive is a corrupt stop.
        let after_end = dir.path().join("after-end.jsonl");
        write_test_jsonl(
            &after_end,
            &[
                meta.clone(),
                rx(1, "YQ==", None),
                end(2, 1, 0, "user_stopped"),
                rx(3, "Yg==", None),
            ],
        );
        let opened = mgr.open_replay(&after_end).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CorruptStop);
        assert_eq!(opened.skipped_corrupt_lines, 1);
        assert_eq!(opened.end_reason.as_deref(), Some("user_stopped"));
        let events = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 10)
            .unwrap()
            .events;
        assert_eq!(
            events
                .iter()
                .map(|event| event.kind.as_str())
                .collect::<Vec<_>>(),
            vec!["rx", "end"]
        );
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(stream.len(), 2);
        assert!(matches!(
            &stream[0],
            ReplayStreamEvent::Data { bytes, .. } if bytes == b"a"
        ));
        assert!(matches!(
            &stream[1],
            ReplayStreamEvent::Gap {
                dropped_events: 1,
                ..
            }
        ));

        // 5. End counters that disagree with the loaded prefix flag a corrupt stop.
        let bad_counts = dir.path().join("bad-counts.jsonl");
        write_test_jsonl(
            &bad_counts,
            &[
                meta.clone(),
                rx(1, "YQ==", None),
                end(2, 5, 0, "user_stopped"),
            ],
        );
        let opened = mgr.open_replay(&bad_counts).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CorruptStop);

        // 6. Duplicate clean ends are also a corrupt stop (only the corrective io_error pair is
        // expected by the writer contract).
        let duplicate_clean = dir.path().join("dup-clean-end.jsonl");
        write_test_jsonl(
            &duplicate_clean,
            &[
                meta,
                end(1, 0, 0, "user_stopped"),
                end(2, 0, 0, "user_stopped"),
            ],
        );
        let opened = mgr.open_replay(&duplicate_clean).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CorruptStop);
        assert_eq!(opened.end_reason.as_deref(), Some("user_stopped"));
    }

    #[test]
    fn replay_exposes_rx_channels_and_channel_peer_for_offline_extraction() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("multi-channel.jsonl");
        let rx = |seq: u64, payload: &str, channel: &str, peer: Option<&str>| {
            serde_json::json!({
                "type": "rx",
                "seq": seq,
                "wallNs": seq,
                "monoNs": seq,
                "payloadB64": payload,
                "channel": channel,
                "peer": peer,
            })
        };
        write_test_jsonl(
            &path,
            &[
                test_meta_json(),
                rx(1, "YQ==", "RTT:0", None),
                rx(2, "Yg==", "RTT:1", Some("probe")),
                rx(3, "Yw==", "RTT:0", None),
                serde_json::json!({
                    "type": "tx",
                    "seq": 4,
                    "wallNs": 4,
                    "monoNs": 4,
                    "payloadB64": "ZA==",
                    "channel": "RTT:9",
                }),
                serde_json::json!({
                    "type": "gap",
                    "seq": 5,
                    "wallNs": 5,
                    "monoNs": 5,
                    "droppedEvents": 2,
                    "droppedBytes": 5,
                    "reason": "subscriber_backlog_overflow",
                }),
                serde_json::json!({
                    "type": "end",
                    "seq": 6,
                    "wallNs": 6,
                    "monoNs": 6,
                    "reason": "user_stopped",
                    "totalEvents": 5,
                    "totalBytes": 0,
                    "gapCount": 1,
                }),
            ],
        );
        let mgr = EvidenceCaptureManager::new();
        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.integrity, ReplayIntegrity::CleanEnded);
        assert_eq!(
            opened.rx_channels,
            vec!["RTT:0".to_string(), "RTT:1".to_string()],
            "RX channels are unique, in first-appearance order, and exclude TX channels"
        );
        assert_eq!(
            mgr.replay_rx_channels(&opened.replay_id).unwrap(),
            opened.rx_channels
        );
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(
            stream.len(),
            4,
            "three RX records and one gap; TX is excluded"
        );
        match &stream[0] {
            ReplayStreamEvent::Data {
                bytes,
                channel,
                peer,
                ..
            } => {
                assert_eq!(bytes, b"a");
                assert_eq!(channel.as_deref(), Some("RTT:0"));
                assert!(peer.is_none());
            }
            other => panic!("unexpected replay event: {other:?}"),
        }
        match &stream[1] {
            ReplayStreamEvent::Data {
                bytes,
                channel,
                peer,
                ..
            } => {
                assert_eq!(bytes, b"b");
                assert_eq!(channel.as_deref(), Some("RTT:1"));
                assert_eq!(peer.as_deref(), Some("probe"));
            }
            other => panic!("unexpected replay event: {other:?}"),
        }
        match &stream[2] {
            ReplayStreamEvent::Data { bytes, channel, .. } => {
                assert_eq!(bytes, b"c");
                assert_eq!(channel.as_deref(), Some("RTT:0"));
            }
            other => panic!("unexpected replay event: {other:?}"),
        }
        assert!(matches!(
            &stream[3],
            ReplayStreamEvent::Gap {
                dropped_events: 2,
                dropped_bytes: 5,
                ..
            }
        ));
    }
}
