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
const SIDE_EVENT_CHANNEL_CAPACITY: usize = 256;
const MAX_LOADED_REPLAYS: usize = 8;
const MAX_RECENT_PATHS: usize = 32;
const END_RECORD_RESERVE_BYTES: u64 = 1024;
const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const POLL_SLICE: Duration = Duration::from_millis(25);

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

#[derive(Debug)]
pub enum CaptureSideEvent {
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
    /// In-band discontinuity marker for side-channel overflow. It is ordered exactly at the drop
    /// point so later records can never appear before the gap in the archive.
    Gap {
        dropped_events: u64,
        dropped_bytes: u64,
        reason: String,
        timestamp: EventTimestamp,
    },
}

struct SideEventQueueInner {
    entries: VecDeque<CaptureSideEvent>,
    /// Number of non-Gap records queued. Gap markers are bounded by `accepted + 1` and are allowed
    /// to trail a full queue so the drop position is preserved in-band.
    accepted: usize,
    closed: bool,
}

/// Bounded multi-producer side-channel queue for evidence capture.
///
/// Ordering is carried in-band: when the accepted-record capacity is full, a drop is folded into a
/// trailing `Gap` marker at that exact position. When the reader frees a slot later, the next
/// record is appended after that marker, so the writer always sees pre-drop records, the Gap, and
/// then post-drop records. `close()` stops new producers while keeping already-queued records
/// available for the final drain.
struct SideEventQueue {
    inner: Mutex<SideEventQueueInner>,
    ready: Condvar,
    capacity: usize,
}

impl SideEventQueue {
    fn new(capacity: usize) -> Self {
        Self {
            inner: Mutex::new(SideEventQueueInner {
                entries: VecDeque::new(),
                accepted: 0,
                closed: false,
            }),
            ready: Condvar::new(),
            capacity,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SideEventQueueInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn close(&self) {
        self.lock().closed = true;
        self.ready.notify_all();
    }

    fn drop_counts(event: &CaptureSideEvent) -> (u64, u64) {
        match event {
            CaptureSideEvent::Rx { payload, .. } | CaptureSideEvent::Tx { payload, .. } => {
                (1, payload.len() as u64)
            }
            CaptureSideEvent::Marker { .. }
            | CaptureSideEvent::Control { .. }
            | CaptureSideEvent::Gap { .. } => (1, 0),
        }
    }

    fn record_drop_locked(
        inner: &mut SideEventQueueInner,
        dropped_events: u64,
        dropped_bytes: u64,
    ) {
        if let Some(CaptureSideEvent::Gap {
            dropped_events: current_events,
            dropped_bytes: current_bytes,
            ..
        }) = inner.entries.back_mut()
        {
            *current_events = current_events.saturating_add(dropped_events);
            *current_bytes = current_bytes.saturating_add(dropped_bytes);
            return;
        }
        inner.entries.push_back(CaptureSideEvent::Gap {
            dropped_events,
            dropped_bytes,
            reason: "side_channel_backpressure".to_string(),
            timestamp: EventTimestamp::now_host(),
        });
    }

    /// Enqueue `event`. Returns `true` when the event itself was queued. When the accepted-record
    /// capacity is full: lossy events (`record_drop = true`) are folded into an in-band Gap and
    /// return `false`; non-lossy events (markers) are rejected without recording a Gap.
    fn push(&self, event: CaptureSideEvent, record_drop: bool) -> bool {
        let (dropped_events, dropped_bytes) = Self::drop_counts(&event);
        let mut inner = self.lock();
        if inner.closed {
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
        Self::record_drop_locked(&mut inner, dropped_events, dropped_bytes);
        drop(inner);
        self.ready.notify_one();
        false
    }

    fn pop_front_locked(inner: &mut SideEventQueueInner) -> Option<CaptureSideEvent> {
        let event = inner.entries.pop_front()?;
        if !matches!(event, CaptureSideEvent::Gap { .. }) {
            inner.accepted = inner.accepted.saturating_sub(1);
        }
        Some(event)
    }

    fn try_pop(&self) -> Option<CaptureSideEvent> {
        let mut inner = self.lock();
        Self::pop_front_locked(&mut inner)
    }

    fn pop_timeout(&self, timeout: Duration) -> Option<CaptureSideEvent> {
        let mut inner = self.lock();
        if inner.entries.is_empty() && !inner.closed {
            let (guard, _) = self.ready.wait_timeout(inner, timeout).ok()?;
            inner = guard;
        }
        Self::pop_front_locked(&mut inner)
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
    side_queue: Arc<SideEventQueue>,
    counters: Arc<CaptureCounters>,
    activity_lease: Mutex<Option<ActivityLease>>,
    join_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl ActiveCapture {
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
    skipped_corrupt_lines: usize,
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
        let side_queue = Arc::new(SideEventQueue::new(SIDE_EVENT_CHANNEL_CAPACITY));

        let entry = Arc::new(ActiveCapture {
            capture_id: capture_id.clone(),
            session_id: meta.session_id.clone(),
            runtime_id: meta.runtime_id,
            path: meta.path.clone(),
            max_bytes: meta.max_bytes,
            stop_flag: stop_flag.clone(),
            done_flag: done_flag.clone(),
            side_queue: side_queue.clone(),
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

        let thread_entry = entry.clone();
        let active_map = Arc::clone(&self.active);
        let handle = std::thread::Builder::new()
            .name(format!("tauterm-capture-{}", &capture_id[..8]))
            .spawn(move || {
                run_capture_writer(
                    file,
                    meta,
                    thread_entry,
                    active_map,
                    subscription,
                    side_queue,
                    on_finished,
                );
            })
            .map_err(|error| {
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
        let cancel_fn: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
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
                entry.stop_flag.store(true, Ordering::Release);
            }
        }
    }

    /// Like [`Self::stop_for_session_nonblocking`], but records a specific end reason (for example
    /// `session_closed` for an unexpected transport/probe loss instead of a user stop).
    pub fn stop_for_session_with_reason(&self, session_id: &str, reason: &'static str) {
        if let Ok(active) = self.active.lock() {
            if let Some(entry) = active.get(session_id) {
                entry.counters.set_forced_end_reason(reason);
                entry.stop_flag.store(true, Ordering::Release);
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
        entry.stop_flag.store(true, Ordering::Release);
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
        let side_queue = {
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
            entry.side_queue.clone()
        };
        if side_queue.push(
            CaptureSideEvent::Marker {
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
            Some(entry.side_queue.clone())
        });
        if let Some(queue) = target {
            queue.push(
                CaptureSideEvent::Control {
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
            Some(entry.side_queue.clone())
        });
        if let Some(queue) = target {
            let timestamp = EventTimestamp::now_host();
            let event = if is_tx {
                CaptureSideEvent::Tx {
                    payload,
                    channel,
                    peer,
                    timestamp,
                }
            } else {
                CaptureSideEvent::Rx {
                    payload,
                    channel,
                    peer,
                    timestamp,
                }
            };
            queue.push(event, true);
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
        let loaded =
            load_capture_file(path, self.next_replay_order.fetch_add(1, Ordering::Relaxed))?;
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

    /// Reconstruct ordered RX data and explicit gaps from a loaded replay for offline signal
    /// extraction. TX/control/marker records are intentionally excluded.
    pub fn replay_stream_events(
        &self,
        replay_id: &str,
    ) -> Result<impl Iterator<Item = ReplayStreamEvent> + 'static, String> {
        let loaded = self.replay(replay_id)?;
        Ok((0..loaded.events.len()).filter_map(move |index| {
            let row = loaded.events[index];
            if !matches!(row.kind, "rx" | "gap") {
                return None;
            }
            let item = row.decode(&loaded.bytes);
            let mono_ns = item.mono_ns;
            if let Some(b64) = item.payload_b64 {
                return match STANDARD.decode(b64) {
                    Ok(bytes) => {
                        (!bytes.is_empty()).then_some(ReplayStreamEvent::Data { mono_ns, bytes })
                    }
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
        }))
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

fn side_event_record(seq: u64, event: CaptureSideEvent) -> (WireRecord, bool) {
    match event {
        CaptureSideEvent::Marker {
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
        CaptureSideEvent::Control {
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
        CaptureSideEvent::Rx {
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
        CaptureSideEvent::Tx {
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
        CaptureSideEvent::Gap {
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

fn write_side_event(
    writer: &mut BufWriter<File>,
    last_flush: &mut Instant,
    counters: &CaptureCounters,
    max_bytes: u64,
    seq: &mut u64,
    side: CaptureSideEvent,
) -> Result<RecordWriteOutcome, std::io::Error> {
    *seq = seq.saturating_add(1);
    let (record, immediate_flush) = side_event_record(*seq, side);
    write_capture_record(
        writer,
        last_flush,
        counters,
        max_bytes,
        record,
        immediate_flush,
    )
}

/// Drain already-queued side records after `SideEventQueue::close`. Used both for the normal
/// writer shutdown path and as the bounded close-time flush so accepted records are never lost
/// with the queue.
fn drain_remaining_side_events(
    queue: &SideEventQueue,
    writer: &mut BufWriter<File>,
    last_flush: &mut Instant,
    counters: &CaptureCounters,
    max_bytes: u64,
    seq: &mut u64,
) -> Result<RecordWriteOutcome, std::io::Error> {
    while let Some(side) = queue.try_pop() {
        match write_side_event(writer, last_flush, counters, max_bytes, seq, side)? {
            RecordWriteOutcome::Written => {}
            outcome @ RecordWriteOutcome::SizeLimit => return Ok(outcome),
        }
    }
    Ok(RecordWriteOutcome::Written)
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
    subscription: Option<DataPlaneSubscription>,
    side_queue: Arc<SideEventQueue>,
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
        // Drain already-ordered side records (markers, controls, external RX/TX and in-band
        // side-channel Gap markers) first.
        while let Some(side) = side_queue.try_pop() {
            seq += 1;
            let (record, flush_now) = side_event_record(seq, side);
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

        if entry.stop_flag.load(Ordering::Acquire) {
            end_reason = entry
                .counters
                .take_forced_end_reason()
                .unwrap_or_else(|| "user_stopped".to_string());
            break;
        }

        if let Some(sub) = subscription.as_ref() {
            match sub.recv_timeout(POLL_SLICE) {
                Ok(DataPlaneEvent::Data { payload, timestamp }) => {
                    seq += 1;
                    let record = WireRecord::Rx {
                        seq,
                        wall_ns: timestamp.wall_unix_ns,
                        mono_ns: timestamp.mono_ns,
                        payload_b64: STANDARD.encode(payload.as_ref()),
                        channel: None,
                        peer: None,
                    };
                    match write_record(&mut writer, &mut last_flush, record, false) {
                        Ok(true) => {
                            entry.counters.truncated.store(true, Ordering::Release);
                            end_reason = "size_limit_truncated".to_string();
                            break;
                        }
                        Ok(false) => {}
                        Err(_) => {
                            end_reason = "io_error".to_string();
                            break;
                        }
                    }
                }
                Ok(DataPlaneEvent::Tx { payload, timestamp }) => {
                    seq += 1;
                    let record = WireRecord::Tx {
                        seq,
                        wall_ns: timestamp.wall_unix_ns,
                        mono_ns: timestamp.mono_ns,
                        payload_b64: STANDARD.encode(payload.as_ref()),
                        channel: None,
                        peer: None,
                    };
                    match write_record(&mut writer, &mut last_flush, record, false) {
                        Ok(true) => {
                            entry.counters.truncated.store(true, Ordering::Release);
                            end_reason = "size_limit_truncated".to_string();
                            break;
                        }
                        Ok(false) => {}
                        Err(_) => {
                            end_reason = "io_error".to_string();
                            break;
                        }
                    }
                }
                Ok(DataPlaneEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    reason,
                    timestamp,
                }) => {
                    seq += 1;
                    let record = WireRecord::Gap {
                        seq,
                        wall_ns: timestamp.wall_unix_ns,
                        mono_ns: timestamp.mono_ns,
                        dropped_events,
                        dropped_bytes,
                        reason: reason.to_string(),
                    };
                    match write_record(&mut writer, &mut last_flush, record, true) {
                        Ok(true) => {
                            entry.counters.truncated.store(true, Ordering::Release);
                            end_reason = "size_limit_truncated".to_string();
                            break;
                        }
                        Ok(false) => {}
                        Err(_) => {
                            end_reason = "io_error".to_string();
                            break;
                        }
                    }
                }
                Ok(DataPlaneEvent::Closed(_)) => {
                    end_reason = "session_closed".to_string();
                    break;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Err(error) = flush_if_due(&mut writer, &mut last_flush, false) {
                        log::error!("evidence capture periodic flush failed: {error}");
                        end_reason = "io_error".to_string();
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    end_reason = "session_closed".to_string();
                    break;
                }
            }
        } else {
            match side_queue.pop_timeout(POLL_SLICE) {
                Some(side) => {
                    seq += 1;
                    let (record, flush_now) = side_event_record(seq, side);
                    match write_record(&mut writer, &mut last_flush, record, flush_now) {
                        Ok(true) => {
                            entry.counters.truncated.store(true, Ordering::Release);
                            end_reason = "size_limit_truncated".to_string();
                            break;
                        }
                        Ok(false) => {}
                        Err(_) => {
                            end_reason = "io_error".to_string();
                            break;
                        }
                    }
                }
                None => {
                    if let Err(error) = flush_if_due(&mut writer, &mut last_flush, false) {
                        log::error!("evidence capture periodic flush failed: {error}");
                        end_reason = "io_error".to_string();
                        break;
                    }
                }
            }
        }
    }

    // Stop accepting new side records, then drain those already accepted while the subscription
    // was still live. Records queued before Closed/Disconnected must not disappear with the queue.
    side_queue.close();
    if end_reason != "io_error" && end_reason != "size_limit_truncated" {
        match drain_remaining_side_events(
            &side_queue,
            &mut writer,
            &mut last_flush,
            &entry.counters,
            entry.max_bytes,
            &mut seq,
        ) {
            Ok(RecordWriteOutcome::Written) => {}
            Ok(RecordWriteOutcome::SizeLimit) => {
                entry.counters.truncated.store(true, Ordering::Release);
                end_reason = "size_limit_truncated".to_string();
            }
            Err(error) => {
                log::error!("evidence capture trailing side-record write failed: {error}");
                end_reason = "io_error".to_string();
            }
        }
    }

    // Surface gaps that became known only as the subscription ended. A full subscriber queue at
    // close carries its unreported dropped counts in `BacklogExceeded`; never let those disappear
    // with the detached channel.
    if end_reason != "io_error" && end_reason != "size_limit_truncated" {
        if let Some((events, bytes)) = subscription
            .as_ref()
            .and_then(|sub| sub.disconnect_reason())
            .map(|reason| reason.unreported_gap_counts())
            .filter(|(events, bytes)| *events > 0 || *bytes > 0)
        {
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

fn finalize_capture(
    entry: &ActiveCapture,
    active_map: &Mutex<HashMap<String, Arc<ActiveCapture>>>,
    end_reason: String,
    on_finished: Option<CaptureFinishedHook>,
) {
    entry.side_queue.close();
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
    let mut first_mono_ns: Option<u64> = None;
    let mut last_mono_ns: u64 = 0;
    let mut skipped_corrupt_lines: usize = 0;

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
                // continuing past a hole: replay and offline signal extraction must never join
                // bytes from both sides of an unreadable record.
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
                let (kind, mono_ns) = match record {
                    WireRecord::Rx { mono_ns, .. } => ("rx", mono_ns),
                    WireRecord::Tx { mono_ns, .. } => ("tx", mono_ns),
                    WireRecord::Marker { mono_ns, .. } => {
                        marker_count += 1;
                        ("marker", mono_ns)
                    }
                    WireRecord::Gap { mono_ns, .. } => {
                        gap_count += 1;
                        ("gap", mono_ns)
                    }
                    WireRecord::Control { mono_ns, .. } => ("control", mono_ns),
                    WireRecord::End {
                        mono_ns, reason, ..
                    } => {
                        end_reason = Some(reason);
                        ("end", mono_ns)
                    }
                    WireRecord::Meta { .. } => unreachable!(),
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
        skipped_corrupt_lines,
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
                payload_b64: if seq == 5_000 {
                    "invalid!".into()
                } else {
                    "YWJj".into()
                },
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
        assert_eq!(page.total_matching, 10_000);
        assert_eq!(page.events[0].seq, 5001);
        let mut stream = manager.replay_stream_events(id).unwrap();
        let export = manager.export_source(id).unwrap();
        manager.close_replay(id);
        let mut copy = Vec::new();
        export.write_to(&mut copy).unwrap();
        assert_eq!(copy, original);
        assert!(matches!(
            stream.nth(4999),
            Some(ReplayStreamEvent::Gap { .. })
        ));
        assert_eq!(stream.count(), 5001);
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
        assert!(opened_before_tail.total_events > 0);

        // Append a simulated crash-truncated trailing line and verify replay still opens cleanly.
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{{\"type\":\"rx\",\"seq\":999").unwrap();
        drop(file);

        let opened = mgr.open_replay(&path).unwrap();
        assert_eq!(opened.end_reason.as_deref(), Some("size_limit_truncated"));
        assert_eq!(opened.skipped_corrupt_lines, 1);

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
        let queue = SideEventQueue::new(2);
        let timestamp = EventTimestamp::now_host();
        let rx = |payload: &[u8]| CaptureSideEvent::Rx {
            payload: payload.to_vec(),
            channel: None,
            peer: None,
            timestamp,
        };
        assert!(queue.push(rx(b"temp=1"), true));
        assert!(queue.push(rx(b"rpm=2"), true));
        assert!(!queue.push(rx(b",temp=2"), true));
        let first = queue.try_pop().expect("first pre-drop event");
        assert!(queue.push(rx(b"\ntemp=3\n"), true));
        let mut ordered = vec![first];
        while let Some(event) = queue.try_pop() {
            ordered.push(event);
        }
        assert_eq!(ordered.len(), 4);

        let mut inputs = Vec::new();
        let mut gap = None;
        for (index, event) in ordered.into_iter().enumerate() {
            match event {
                CaptureSideEvent::Rx { payload, .. } => inputs.push(SignalInputEvent::Data {
                    mono_ns: index as u64,
                    bytes: payload,
                }),
                CaptureSideEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    ..
                } => {
                    gap = Some((dropped_events, dropped_bytes));
                    inputs.push(SignalInputEvent::Gap {
                        mono_ns: index as u64,
                        dropped_events,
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
    }

    #[test]
    fn closing_side_queue_preserves_queued_records_and_drains_them() {
        let dir = std::env::temp_dir().join(format!("tauterm-cap-queue-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.tauterm-capture.jsonl");
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        let mut writer = BufWriter::new(file);
        let counters = CaptureCounters::new();
        let mut seq = 0_u64;
        let mut last_flush = Instant::now();
        let queue = SideEventQueue::new(4);
        let timestamp = EventTimestamp::now_host();
        assert!(queue.push(
            CaptureSideEvent::Marker {
                source: "user".into(),
                label: "queued marker".into(),
                rule_id: None,
                timestamp,
            },
            false,
        ));
        assert!(queue.push(
            CaptureSideEvent::Control {
                operation: "set_dtr".into(),
                payload: serde_json::json!({ "asserted": true }),
                timestamp,
            },
            true,
        ));
        queue.close();
        assert!(!queue.push(
            CaptureSideEvent::Rx {
                payload: b"rx-after-close".to_vec(),
                channel: None,
                peer: None,
                timestamp,
            },
            true,
        ));
        let outcome = drain_remaining_side_events(
            &queue,
            &mut writer,
            &mut last_flush,
            &counters,
            1024 * 1024,
            &mut seq,
        )
        .unwrap();
        assert_eq!(outcome, RecordWriteOutcome::Written);
        writer.flush().unwrap();
        drop(writer);

        let text = std::fs::read_to_string(&path).unwrap();
        let kinds: Vec<String> = text
            .lines()
            .map(|line| {
                let value: Value = serde_json::from_str(line).unwrap();
                value["type"].as_str().unwrap().to_string()
            })
            .collect();
        assert_eq!(kinds, vec!["marker".to_string(), "control".to_string()]);
        assert!(!text.contains("rx-after-close"));
        assert_eq!(counters.marker_count.load(Ordering::Relaxed), 1);
        assert_eq!(counters.total_events.load(Ordering::Relaxed), 2);
        let _ = std::fs::remove_dir_all(&dir);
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
        let stream = mgr
            .replay_stream_events(&opened.replay_id)
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(stream.len(), 1);
        match &stream[0] {
            ReplayStreamEvent::Data { bytes, .. } => assert_eq!(bytes, b"first"),
            other => panic!("unexpected replay event: {other:?}"),
        }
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
        let page = mgr
            .read_replay_events(&opened.replay_id, None, None, 0, 10)
            .unwrap();
        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].kind, "end");
        assert_eq!(page.events[0].reason.as_deref(), Some("io_error"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
