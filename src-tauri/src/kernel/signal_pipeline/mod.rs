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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::transport::{DataPlaneEvent, DataPlaneSubscription};

use extractor::CompiledExtractor;
use framing::ByteFramer;
use model::{ExtractorConfig, FramingMode, SignalBatchPayload};
use ring::SignalStore;

pub const LIVE_PUSH_INTERVAL: Duration = Duration::from_millis(50); // 20 Hz
pub const LIVE_ENVELOPE_POINTS: usize = 600;
const SIDE_CHANNEL_CAPACITY: usize = 2048;

enum PipelineSideMessage {
    RawBytes {
        t_ms: f64,
        bytes: Vec<u8>,
    },
    StructuredSample {
        t_ms: f64,
        channel: String,
        value: f64,
    },
    Clear,
}

struct ActivePipeline {
    session_id: String,
    started_at: Instant,
    stop_flag: Arc<AtomicBool>,
    side_tx: mpsc::SyncSender<PipelineSideMessage>,
    store: Arc<Mutex<SignalStore>>,
    dropped_frames: Arc<std::sync::atomic::AtomicU64>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

impl ActivePipeline {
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
            active,
            parse_errors,
            dropped_frames: self.dropped_frames.load(Ordering::Relaxed),
            total_frames,
            channels,
        }
    }
}

pub type BatchEmitHook = Box<dyn Fn(SignalBatchPayload) + Send>;

pub struct SignalPipelineManager {
    active: Mutex<HashMap<String, Arc<ActivePipeline>>>,
}

impl Default for SignalPipelineManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SignalPipelineManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
        }
    }

    /// Start (or replace) a live signal extraction pipeline for `session_id`.
    /// Blocking stop of any prior pipeline on the same session happens outside the lock.
    pub fn start_live(
        &self,
        session_id: String,
        framing: FramingMode,
        extractor: ExtractorConfig,
        subscription: Option<DataPlaneSubscription>,
        on_batch: BatchEmitHook,
    ) -> Result<SignalBatchPayload, String> {
        let mut framer = ByteFramer::new(&framing)?;
        let compiled_extractor = CompiledExtractor::compile(&extractor)?;

        // Stop any existing pipeline on the same session cleanly before starting the new one.
        let _ = self.stop_live(&session_id);

        let started_at = Instant::now();
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (side_tx, side_rx) = mpsc::sync_channel(SIDE_CHANNEL_CAPACITY);
        let store = Arc::new(Mutex::new(SignalStore::default()));
        let dropped_frames = Arc::new(std::sync::atomic::AtomicU64::new(0));

        let entry = Arc::new(ActivePipeline {
            session_id: session_id.clone(),
            started_at,
            stop_flag: stop_flag.clone(),
            side_tx,
            store: store.clone(),
            dropped_frames: dropped_frames.clone(),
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
        let worker_dropped = dropped_frames.clone();
        let handle = std::thread::Builder::new()
            .name(format!(
                "tauterm-sig-{}",
                &session_id[..session_id.len().min(8)]
            ))
            .spawn(move || {
                let mut extracted = Vec::<(String, f64)>::with_capacity(8);
                let mut last_push = Instant::now();
                let mut dirty = false;

                let process_bytes = |framer: &mut ByteFramer,
                                     dirty: &mut bool,
                                     extracted: &mut Vec<(String, f64)>,
                                     t_ms: f64,
                                     bytes: &[u8]| {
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
                    worker_dropped.store(framer.dropped_frames(), Ordering::Relaxed);
                };

                loop {
                    while let Ok(msg) = side_rx.try_recv() {
                        match msg {
                            PipelineSideMessage::RawBytes { t_ms, bytes } => {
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
                                worker_dropped.store(0, Ordering::Relaxed);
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
                                worker_dropped.fetch_add(dropped_events, Ordering::Relaxed);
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
                            Ok(PipelineSideMessage::RawBytes { t_ms, bytes }) => {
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
                                worker_dropped.store(0, Ordering::Relaxed);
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
                            on_batch(SignalBatchPayload {
                                session_id: worker_sid.clone(),
                                active: true,
                                parse_errors: guard.parse_errors,
                                dropped_frames: worker_dropped.load(Ordering::Relaxed),
                                total_frames: guard.total_frames,
                                channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                            });
                        }
                        dirty = false;
                        last_push = Instant::now();
                    }
                }

                // Emit final inactive snapshot on exit.
                if let Ok(guard) = worker_store.lock() {
                    on_batch(SignalBatchPayload {
                        session_id: worker_sid.clone(),
                        active: false,
                        parse_errors: guard.parse_errors,
                        dropped_frames: worker_dropped.load(Ordering::Relaxed),
                        total_frames: guard.total_frames,
                        channels: guard.snapshots(LIVE_ENVELOPE_POINTS),
                    });
                }
            })
            .map_err(|error| format!("spawn signal pipeline worker failed: {error}"))?;

        if let Ok(mut slot) = entry.join_handle.lock() {
            *slot = Some(handle);
        }

        Ok(entry.snapshot(LIVE_ENVELOPE_POINTS, true))
    }

    pub fn stop_live(&self, session_id: &str) -> bool {
        let entry = {
            let Ok(mut active) = self.active.lock() else {
                return false;
            };
            active.remove(session_id)
        };
        let Some(entry) = entry else {
            return false;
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
        true
    }

    pub fn clear_live(&self, session_id: &str) -> bool {
        let side_tx = self
            .active
            .lock()
            .ok()
            .and_then(|active| active.get(session_id).map(|e| e.side_tx.clone()));
        if let Some(tx) = side_tx {
            let _ = tx.try_send(PipelineSideMessage::Clear);
            return true;
        }
        false
    }

    pub fn get_snapshot(&self, session_id: &str, max_points: usize) -> Option<SignalBatchPayload> {
        let entry = self
            .active
            .lock()
            .ok()
            .and_then(|active| active.get(session_id).cloned())?;
        let is_active = !entry.stop_flag.load(Ordering::Acquire);
        Some(entry.snapshot(max_points, is_active))
    }

    pub fn export_live_csv(&self, session_id: &str, dest: &Path) -> Result<usize, String> {
        let entry = self
            .active
            .lock()
            .map_err(|error| format!("signal pipeline lock poisoned: {error}"))?
            .get(session_id)
            .cloned()
            .ok_or_else(|| "no active signal pipeline for this session".to_string())?;
        let store = entry
            .store
            .lock()
            .map_err(|error| format!("signal store lock poisoned: {error}"))?;
        store.export_csv(dest)
    }

    /// Best-effort side-channel hook for RTT RX bytes when a live plotter is attached.
    pub fn push_external_bytes_if_active(&self, session_id: &str, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            Some((entry.side_tx.clone(), entry.started_at))
        });
        if let Some((tx, started_at)) = target {
            let t_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            let _ = tx.try_send(PipelineSideMessage::RawBytes {
                t_ms,
                bytes: bytes.to_vec(),
            });
        }
    }

    /// Best-effort structured sample hook for Modbus Watch rows (skips Framing).
    pub fn push_structured_sample_if_active(&self, session_id: &str, channel: &str, value: f64) {
        if !value.is_finite() || channel.trim().is_empty() {
            return;
        }
        let target = self.active.lock().ok().and_then(|active| {
            let entry = active.get(session_id)?;
            Some((entry.side_tx.clone(), entry.started_at))
        });
        if let Some((tx, started_at)) = target {
            let t_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            let _ = tx.try_send(PipelineSideMessage::StructuredSample {
                t_ms,
                channel: channel.to_string(),
                value,
            });
        }
    }

    /// Run the canonical Framing + Extractor pipeline offline over `(mono_ns, raw_bytes)` RX frames.
    pub fn analyze_offline(
        source_id: &str,
        frames: &[(u64, Vec<u8>)],
        framing: &FramingMode,
        extractor: &ExtractorConfig,
        max_points: usize,
    ) -> Result<(SignalBatchPayload, SignalStore), String> {
        let mut framer = ByteFramer::new(framing)?;
        let compiled_extractor = CompiledExtractor::compile(extractor)?;
        let mut store = SignalStore::default();
        let mut extracted = Vec::<(String, f64)>::with_capacity(8);

        let base_mono = frames.first().map_or(0, |(m, _)| *m);
        for (mono_ns, bytes) in frames {
            let t_ms = mono_ns.saturating_sub(base_mono) as f64 / 1_000_000.0;
            framer.push(bytes, |frame| {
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

        let payload = SignalBatchPayload {
            session_id: source_id.to_string(),
            active: false,
            parse_errors: store.parse_errors,
            dropped_frames: framer.dropped_frames(),
            total_frames: store.total_frames,
            channels: store.snapshots(max_points),
        };
        Ok((payload, store))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use model::{
        BinaryDataType, BinaryEndian, BinaryFieldSpec, CsvColumnSpec, JsonFieldSpec,
        RegexChannelSpec, MAX_RING_POINTS_PER_CHANNEL,
    };
    use uuid::Uuid;

    #[test]
    fn line_and_key_value_extracts_auto_discovered_channels() {
        let frames = vec![
            (1_000_000_000, b"temp=24.5, rpm:1200\r\n".to_vec()),
            (1_100_000_000, b"temp=25.0, rpm:1250\r\n".to_vec()),
            (1_200_000_000, b"noise line\r\n".to_vec()),
        ];
        let (batch, _) = SignalPipelineManager::analyze_offline(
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
    fn csv_json_regex_and_binary_extractors_apply_scale_and_offset() {
        // CSV
        let csv_frames = vec![(0, b"10,20,30\n".to_vec())];
        let (csv_batch, _) = SignalPipelineManager::analyze_offline(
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

        // JSON nested path
        let json_frames = vec![(0, br#"{"sensor":{"temp":42.25}}"#.to_vec())];
        let (json_batch, _) = SignalPipelineManager::analyze_offline(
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

        // Regex
        let rx_frames = vec![(0, b"ADC[0]=3300mV\n".to_vec())];
        let (rx_batch, _) = SignalPipelineManager::analyze_offline(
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

        // Delimiter + BinaryOffset
        let mut raw = vec![0xAA, 0x55];
        raw.extend_from_slice(&(-1234i16).to_le_bytes());
        raw.extend_from_slice(&[0x0D, 0x0A]);
        let bin_frames = vec![(0, raw)];
        let (bin_batch, _) = SignalPipelineManager::analyze_offline(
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
        // Min-max envelope must preserve the 999.0 spike!
        assert!(snaps[0]
            .points
            .iter()
            .any(|p| (p.value - 999.0).abs() < 1e-9));

        // CSV export roundtrip
        let path = std::env::temp_dir().join(format!("tauterm-sig-{}.csv", Uuid::new_v4()));
        let rows = store.export_csv(&path).unwrap();
        assert_eq!(rows, MAX_RING_POINTS_PER_CHANNEL);
        let _ = std::fs::remove_file(&path);
    }
}
