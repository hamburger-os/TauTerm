use crate::session::{RuntimeId, RuntimeIdentity, SessionIo};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;

/// I/O 统计快照
#[derive(Debug, Clone, Serialize)]
pub struct SessionStats {
    pub runtime_id: RuntimeId,
    pub tab_id: String,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub connected_at: Option<u64>,
}

pub(super) fn register_stats_collector(
    app_handle: tauri::AppHandle,
    identity: RuntimeIdentity,
    io: Arc<SessionIo>,
    connected_at: Option<u64>,
    cancel_flag: Arc<AtomicBool>,
) {
    stats_collector_hub().register(StatsCollectorEntry {
        app_handle,
        identity,
        io,
        connected_at,
        cancel_flag,
        last_tx: 0,
        last_rx: 0,
    });
}

struct StatsCollectorEntry {
    app_handle: tauri::AppHandle,
    identity: RuntimeIdentity,
    io: Arc<SessionIo>,
    connected_at: Option<u64>,
    cancel_flag: Arc<AtomicBool>,
    last_tx: u64,
    last_rx: u64,
}

struct StatsCollectorHub {
    entries: std::sync::Mutex<Vec<StatsCollectorEntry>>,
    wake: std::sync::Condvar,
}

impl StatsCollectorHub {
    fn register(&self, entry: StatsCollectorEntry) {
        if let Ok(mut guard) = self.entries.lock() {
            let was_empty = guard.is_empty();
            guard.push(entry);
            if was_empty {
                self.wake.notify_one();
            }
        }
    }
}

fn stats_collector_hub() -> &'static StatsCollectorHub {
    static HUB: std::sync::OnceLock<StatsCollectorHub> = std::sync::OnceLock::new();
    HUB.get_or_init(|| {
        let hub = StatsCollectorHub {
            entries: std::sync::Mutex::new(Vec::new()),
            wake: std::sync::Condvar::new(),
        };
        let _ = std::thread::Builder::new()
            .name("tauterm-stats-collector".into())
            .spawn(|| {
                let hub = stats_collector_hub();
                loop {
                    let mut guard = match hub.entries.lock() {
                        Ok(g) => g,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    while guard.is_empty() {
                        guard = match hub.wake.wait(guard) {
                            Ok(g) => g,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                    }
                    drop(guard);

                    std::thread::sleep(Duration::from_secs(1));

                    let mut emit_batch: Vec<(tauri::AppHandle, SessionStats)> = Vec::new();
                    {
                        let mut guard = match hub.entries.lock() {
                            Ok(g) => g,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                        guard.retain_mut(|entry| {
                            if entry.cancel_flag.load(Ordering::SeqCst) {
                                return false;
                            }
                            let tx = entry.io.tx_bytes();
                            let rx = entry.io.rx_bytes();
                            if tx != entry.last_tx || rx != entry.last_rx {
                                entry.last_tx = tx;
                                entry.last_rx = rx;
                                emit_batch.push((
                                    entry.app_handle.clone(),
                                    SessionStats {
                                        tab_id: entry.identity.session_id.clone(),
                                        runtime_id: entry.identity.runtime_id,
                                        tx_bytes: tx,
                                        rx_bytes: rx,
                                        connected_at: entry.connected_at,
                                    },
                                ));
                            }
                            true
                        });
                    }
                    for (app, stats) in emit_batch {
                        let _ = app.emit("session-stats", stats);
                    }
                }
            });
        hub
    })
}
