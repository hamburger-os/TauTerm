//! Evidence-grade Session Capture & Read-Only Replay kernel.
//!
//! Unlike the best-effort `Session Data Log` (human text/HEX transcript), `EvidenceCapture`
//! consumes `DataPlane` via `SubscriptionFilter::evidence()` (carrying wall + monotonic timestamps,
//! `ClockDomain`, `RX`/`TX` payloads, and explicit `Gap` markers) and writes a versioned
//! append-only `.tauterm-capture.jsonl` archive (`schemaVersion: 1`).
//!
//! Active captures register as `evidence_capture` work in `SessionStore` so disconnect/exit
//! WorkGuard protections flush and finalize the archive cleanly before closing a session.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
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
    pending_side_gap_events: AtomicU64,
    pending_side_gap_bytes: AtomicU64,
    truncated: AtomicBool,
    end_reason: Mutex<Option<String>>,
}

impl CaptureCounters {
    fn new() -> Self {
        Self {
            total_events: AtomicU64::new(0),
            total_bytes: AtomicU64::new(0),
            gap_count: AtomicU64::new(0),
            marker_count: AtomicU64::new(0),
            pending_side_gap_events: AtomicU64::new(0),
            pending_side_gap_bytes: AtomicU64::new(0),
            truncated: AtomicBool::new(false),
            end_reason: Mutex::new(None),
        }
    }

    fn record_side_gap(&self, events: u64, bytes: u64) {
        self.pending_side_gap_events
            .fetch_add(events, Ordering::Relaxed);
        self.pending_side_gap_bytes
            .fetch_add(bytes, Ordering::Relaxed);
    }

    fn take_side_gap(&self) -> (u64, u64) {
        (
            self.pending_side_gap_events.swap(0, Ordering::AcqRel),
            self.pending_side_gap_bytes.swap(0, Ordering::AcqRel),
        )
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
    side_tx: mpsc::SyncSender<CaptureSideEvent>,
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

struct LoadedReplay {
    replay_id: String,
    path: PathBuf,
    meta: ReplayMeta,
    events: Vec<ReplayEventItem>,
    gap_count: u64,
    marker_count: u64,
    end_reason: Option<String>,
    duration_ms: u64,
    first_mono_ns: u64,
    skipped_corrupt_lines: usize,
    loaded_order: u64,
}

pub type CaptureFinishedHook =
    Box<dyn FnOnce(EvidenceCaptureStatus, Option<ActivityLease>) + Send + 'static>;

pub struct EvidenceCaptureManager {
    active: Arc<Mutex<HashMap<String, Arc<ActiveCapture>>>>,
    recent_paths: Mutex<HashMap<String, (u64, PathBuf)>>,
    replays: Mutex<HashMap<String, LoadedReplay>>,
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

    pub fn lookup_known_path(&self, id: &str) -> Option<PathBuf> {
        if let Ok(replays) = self.replays.lock() {
            if let Some(found) = replays.get(id) {
                return Some(found.path.clone());
            }
        }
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
        // Verify no active capture exists before touching or truncating the filesystem path.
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
            .create(true)
            .write(true)
            .truncate(true)
            .open(&meta.path)
            .map_err(|error| format!("open capture file failed: {error}"))?;

        let capture_id = Uuid::new_v4().to_string();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let done_flag = Arc::new(AtomicBool::new(false));
        let counters = Arc::new(CaptureCounters::new());
        let (side_tx, side_rx) = mpsc::sync_channel(SIDE_EVENT_CHANNEL_CAPACITY);

        let entry = Arc::new(ActiveCapture {
            capture_id: capture_id.clone(),
            session_id: meta.session_id.clone(),
            runtime_id: meta.runtime_id,
            path: meta.path.clone(),
            max_bytes: meta.max_bytes,
            stop_flag: stop_flag.clone(),
            done_flag: done_flag.clone(),
            side_tx,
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
                    side_rx,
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
        let side_tx = {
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
            entry.side_tx.clone()
        };
        side_tx
            .try_send(CaptureSideEvent::Marker {
                source,
                label: trimmed.chars().take(200).collect(),
                rule_id,
                timestamp: EventTimestamp::now_host(),
            })
            .map_err(|error| format!("capture marker queue rejected event: {error}"))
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
            Some((entry.side_tx.clone(), entry.counters.clone()))
        });
        if let Some((tx, counters)) = target {
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(CaptureSideEvent::Control {
                operation: operation.to_string(),
                payload,
                timestamp: EventTimestamp::now_host(),
            }) {
                counters.record_side_gap(1, 0);
            }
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
            Some((entry.side_tx.clone(), entry.counters.clone()))
        });
        if let Some((tx, counters)) = target {
            let payload_len = payload.len() as u64;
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
            if let Err(mpsc::TrySendError::Full(_)) = tx.try_send(event) {
                counters.record_side_gap(1, payload_len);
            }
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
        while replays.len() >= MAX_LOADED_REPLAYS {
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
        replays.insert(loaded.replay_id.clone(), loaded);
        Ok(summary)
    }

    pub fn close_replay(&self, replay_id: &str) -> bool {
        self.replays
            .lock()
            .ok()
            .and_then(|mut replays| replays.remove(replay_id))
            .is_some()
    }

    /// Reconstruct ordered RX data and explicit gaps from a loaded replay for offline signal
    /// extraction. TX/control/marker records are intentionally excluded.
    pub fn replay_stream_events(&self, replay_id: &str) -> Result<Vec<ReplayStreamEvent>, String> {
        let replays = self
            .replays
            .lock()
            .map_err(|error| format!("replay store lock poisoned: {error}"))?;
        let loaded = replays
            .get(replay_id)
            .ok_or_else(|| format!("replay session not found: {replay_id}"))?;
        let mut events = Vec::new();
        for item in &loaded.events {
            match item.kind.as_str() {
                "rx" => {
                    if let Some(b64) = item.payload_b64.as_deref() {
                        if let Ok(bytes) = STANDARD.decode(b64.as_bytes()) {
                            if !bytes.is_empty() {
                                events.push(ReplayStreamEvent::Data {
                                    mono_ns: item.mono_ns,
                                    bytes,
                                });
                            }
                        }
                    }
                }
                "gap" => events.push(ReplayStreamEvent::Gap {
                    mono_ns: item.mono_ns,
                    dropped_events: item.dropped_events.unwrap_or(0),
                    dropped_bytes: item.dropped_bytes.unwrap_or(0),
                }),
                _ => {}
            }
        }
        Ok(events)
    }

    /// Return the complete marker + gap index for a loaded replay, in archive order. Unlike the
    /// paginated timeline/table reads this deliberately has no 2000-record cap because the replay
    /// overlay uses it to jump anywhere in a long archive.
    pub fn read_replay_highlights(&self, replay_id: &str) -> Result<ReplayEventsPage, String> {
        let replays = self
            .replays
            .lock()
            .map_err(|error| format!("replay store lock poisoned: {error}"))?;
        let loaded = replays
            .get(replay_id)
            .ok_or_else(|| format!("replay session not found: {replay_id}"))?;
        let events: Vec<ReplayEventItem> = loaded
            .events
            .iter()
            .filter(|item| item.kind == "marker" || item.kind == "gap")
            .cloned()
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
        let replays = self
            .replays
            .lock()
            .map_err(|error| format!("replay store lock poisoned: {error}"))?;
        let loaded = replays
            .get(replay_id)
            .ok_or_else(|| format!("replay session not found: {replay_id}"))?;
        let limit = limit.clamp(1, 2000);
        let q = query
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let mut matching: Vec<&ReplayEventItem> = Vec::new();
        for item in &loaded.events {
            if let Some(filter_kinds) = kinds {
                if !filter_kinds.is_empty() && !filter_kinds.iter().any(|k| k == &item.kind) {
                    continue;
                }
            }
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
            matching.push(item);
        }

        let total_matching = matching.len();
        let slice = if offset >= total_matching {
            Vec::new()
        } else {
            matching[offset..total_matching.min(offset + limit)]
                .iter()
                .map(|item| (*item).clone())
                .collect()
        };

        Ok(ReplayEventsPage {
            events: slice,
            total_matching,
            offset,
            limit,
        })
    }

    pub fn replay_file_path(&self, replay_id: &str) -> Option<PathBuf> {
        let replays = self.replays.lock().ok()?;
        replays.get(replay_id).map(|item| item.path.clone())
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

fn run_capture_writer(
    file: File,
    meta: CaptureStartMetadata,
    entry: Arc<ActiveCapture>,
    active_map: Arc<Mutex<HashMap<String, Arc<ActiveCapture>>>>,
    subscription: Option<DataPlaneSubscription>,
    side_rx: mpsc::Receiver<CaptureSideEvent>,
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
        let line = encode_jsonl_line(&record)?;
        let bytes = line.len() as u64;
        let current = entry.counters.total_bytes.load(Ordering::Relaxed);
        // Reserve room for the End sentinel so a capture that reaches its configured limit is
        // still a complete, replayable JSONL archive (no partial line, no oversized archive).
        if current
            .saturating_add(bytes)
            .saturating_add(END_RECORD_RESERVE_BYTES)
            > entry.max_bytes
        {
            return Ok(true);
        }
        writer.write_all(&line)?;
        entry
            .counters
            .total_bytes
            .fetch_add(bytes, Ordering::Relaxed);
        entry.counters.total_events.fetch_add(1, Ordering::Relaxed);
        flush_if_due(writer, last_flush, immediate_flush)?;
        Ok(false)
    };

    'capture: loop {
        // Drain side events (markers, control events, external RX/TX) first.
        while let Ok(side) = side_rx.try_recv() {
            seq += 1;
            let (record, flush_now) = match side {
                CaptureSideEvent::Marker {
                    source,
                    label,
                    rule_id,
                    timestamp,
                } => {
                    entry.counters.marker_count.fetch_add(1, Ordering::Relaxed);
                    (
                        WireRecord::Marker {
                            seq,
                            wall_ns: timestamp.wall_unix_ns,
                            mono_ns: timestamp.mono_ns,
                            source,
                            label,
                            rule_id,
                        },
                        true,
                    )
                }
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
            };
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

        // Side-channel producers (RTT bytes, peer TX, serial control) are non-blocking. If their
        // bounded queue was full, surface the dropped count as an explicit gap now that the writer
        // is draining again instead of silently losing those records.
        let (pending_side_events, pending_side_bytes) = entry.counters.take_side_gap();
        if pending_side_events > 0 || pending_side_bytes > 0 {
            seq += 1;
            entry.counters.gap_count.fetch_add(1, Ordering::Relaxed);
            let timestamp = EventTimestamp::now_host();
            let record = WireRecord::Gap {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                dropped_events: pending_side_events,
                dropped_bytes: pending_side_bytes,
                reason: "side_channel_backpressure".to_string(),
            };
            match write_record(&mut writer, &mut last_flush, record, true) {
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
            end_reason = "user_stopped".to_string();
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
                    entry.counters.gap_count.fetch_add(1, Ordering::Relaxed);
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
            match side_rx.recv_timeout(POLL_SLICE) {
                Ok(side) => {
                    seq += 1;
                    let (record, flush_now) = match side {
                        CaptureSideEvent::Marker {
                            source,
                            label,
                            rule_id,
                            timestamp,
                        } => {
                            entry.counters.marker_count.fetch_add(1, Ordering::Relaxed);
                            (
                                WireRecord::Marker {
                                    seq,
                                    wall_ns: timestamp.wall_unix_ns,
                                    mono_ns: timestamp.mono_ns,
                                    source,
                                    label,
                                    rule_id,
                                },
                                true,
                            )
                        }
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
                    };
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
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Err(error) = flush_if_due(&mut writer, &mut last_flush, false) {
                        log::error!("evidence capture periodic flush failed: {error}");
                        end_reason = "io_error".to_string();
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    end_reason = "user_stopped".to_string();
                    break;
                }
            }
        }
    }

    // Surface gaps that became known only as the subscription ended. A full subscriber queue at
    // close carries its unreported dropped counts in `BacklogExceeded`; never let those disappear
    // with the detached channel.
    if end_reason != "io_error" && end_reason != "size_limit_truncated" {
        let mut trailing_gaps: Vec<(u64, u64, &'static str)> = Vec::new();
        let (side_events, side_bytes) = entry.counters.take_side_gap();
        if side_events > 0 || side_bytes > 0 {
            trailing_gaps.push((side_events, side_bytes, "side_channel_backpressure"));
        }
        if let Some((events, bytes)) = subscription
            .as_ref()
            .and_then(|sub| sub.disconnect_reason())
            .map(|reason| reason.unreported_gap_counts())
            .filter(|(events, bytes)| *events > 0 || *bytes > 0)
        {
            trailing_gaps.push((events, bytes, "subscriber_backlog_overflow"));
        }
        for (events, bytes, reason) in trailing_gaps {
            seq += 1;
            entry.counters.gap_count.fetch_add(1, Ordering::Relaxed);
            let timestamp = EventTimestamp::now_host();
            let record = WireRecord::Gap {
                seq,
                wall_ns: timestamp.wall_unix_ns,
                mono_ns: timestamp.mono_ns,
                dropped_events: events,
                dropped_bytes: bytes,
                reason: reason.to_string(),
            };
            match write_record(&mut writer, &mut last_flush, record, true) {
                Ok(true) => {
                    entry.counters.truncated.store(true, Ordering::Release);
                    end_reason = "size_limit_truncated".to_string();
                    break;
                }
                Ok(false) => {}
                Err(error) => {
                    log::error!("evidence capture trailing gap write failed: {error}");
                    end_reason = "io_error".to_string();
                    break;
                }
            }
        }
    }

    // Write the explicit End sentinel and durably flush it. Every failure here must override the
    // apparent stop reason so a capture with missing/unflushed tail data is never reported as a
    // successful user/session stop.
    if end_reason != "io_error" {
        seq += 1;
        let ended = EventTimestamp::now_host();
        let end_record = WireRecord::End {
            seq,
            wall_ns: ended.wall_unix_ns,
            mono_ns: ended.mono_ns,
            reason: end_reason.clone(),
            total_events: entry.counters.total_events.load(Ordering::Relaxed),
            total_bytes: entry.counters.total_bytes.load(Ordering::Relaxed),
            gap_count: entry.counters.gap_count.load(Ordering::Relaxed),
        };
        let end_result = (|| -> Result<(), std::io::Error> {
            let line = encode_jsonl_line(&end_record)?;
            writer.write_all(&line)?;
            entry
                .counters
                .total_bytes
                .fetch_add(line.len() as u64, Ordering::Relaxed);
            writer.flush()?;
            let inner = writer.into_inner().map_err(|error| error.into_error())?;
            inner.sync_data()?;
            Ok(())
        })();
        if let Err(error) = end_result {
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
    let reader = BufReader::new(file);

    let mut meta: Option<ReplayMeta> = None;
    let mut events: Vec<ReplayEventItem> = Vec::new();
    let mut gap_count: u64 = 0;
    let mut marker_count: u64 = 0;
    let mut end_reason: Option<String> = None;
    let mut first_mono_ns: Option<u64> = None;
    let mut last_mono_ns: u64 = 0;
    let mut skipped_corrupt_lines: usize = 0;

    for (line_idx, line_result) in reader.lines().enumerate() {
        let line = match line_result {
            Ok(text) => text,
            Err(error) => {
                if line_idx == 0 {
                    return Err(format!("failed to read capture header: {error}"));
                }
                skipped_corrupt_lines += 1;
                break;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: WireRecord = match serde_json::from_str(trimmed) {
            Ok(record) => record,
            Err(error) => {
                if meta.is_none() {
                    return Err(format!("invalid capture header: {error}"));
                }
                // Tolerate a truncated/corrupt line (for example after an abrupt crash).
                skipped_corrupt_lines += 1;
                continue;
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
            WireRecord::Rx {
                seq,
                wall_ns,
                mono_ns,
                payload_b64,
                channel,
                peer,
            } => {
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
            }
            WireRecord::Tx {
                seq,
                wall_ns,
                mono_ns,
                payload_b64,
                channel,
                peer,
            } => {
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
            }
            WireRecord::Gap {
                seq,
                wall_ns,
                mono_ns,
                dropped_events,
                dropped_bytes,
                reason,
            } => {
                gap_count += 1;
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
            }
            WireRecord::Marker {
                seq,
                wall_ns,
                mono_ns,
                source,
                label,
                rule_id,
            } => {
                marker_count += 1;
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
            }
            WireRecord::Control {
                seq,
                wall_ns,
                mono_ns,
                operation,
                payload,
            } => {
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
            }
            WireRecord::End {
                seq,
                wall_ns,
                mono_ns,
                reason,
                ..
            } => {
                end_reason = Some(reason.clone());
                first_mono_ns.get_or_insert(mono_ns);
                last_mono_ns = last_mono_ns.max(mono_ns);
                events.push(ReplayEventItem {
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
                });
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
        let stream_events = mgr.replay_stream_events(&opened.replay_id).unwrap();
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
    fn side_channel_gap_counters_survive_until_the_writer_consumes_them() {
        let counters = CaptureCounters::new();
        counters.record_side_gap(2, 130);
        counters.record_side_gap(1, 8);
        assert_eq!(counters.take_side_gap(), (3, 138));
        assert_eq!(counters.take_side_gap(), (0, 0));
    }
}
