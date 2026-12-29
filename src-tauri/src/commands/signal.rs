//! Signal Pipeline & Quick Plotter Tauri commands.
//!
//! All thread joins, replay file analysis, and CSV file dialogs/writes run inside `spawn_blocking`.

use super::*;
use crate::kernel::evidence_capture::ReplayStreamEvent;
use crate::kernel::signal_pipeline::model::{
    ExtractorConfig, FramingMode, SignalBatchPayload, MAX_RING_POINTS_PER_CHANNEL,
};
use crate::kernel::signal_pipeline::ring::SignalStore;
use crate::kernel::signal_pipeline::{
    resolve_replay_channel, SignalInputEvent, SignalPipelineManager, SignalReplayError,
    SignalReplayInput, LIVE_ENVELOPE_POINTS,
};
use crate::transport::SubscriptionFilter;

const SIGNAL_SUBSCRIPTION_CAPACITY: usize = 512;
const REPLAY_EXPORT_SNAPSHOT_POINTS: usize = 64;

fn signal_error(code: &'static str, detail: impl Into<String>) -> AppError {
    AppError::new(code, detail)
}

fn replay_signal_inputs(
    events: impl Iterator<Item = ReplayStreamEvent>,
) -> impl Iterator<Item = SignalReplayInput> {
    events.map(|event| match event {
        ReplayStreamEvent::Data {
            mono_ns,
            bytes,
            channel,
            ..
        } => SignalReplayInput {
            channel,
            event: SignalInputEvent::Data { mono_ns, bytes },
        },
        ReplayStreamEvent::Gap {
            mono_ns,
            dropped_events,
            dropped_bytes,
        } => SignalReplayInput {
            channel: None,
            event: SignalInputEvent::Gap {
                mono_ns,
                dropped_events,
                dropped_bytes,
            },
        },
    })
}

fn replay_channel_error(error: SignalReplayError) -> AppError {
    match error {
        SignalReplayError::InvalidConfig(detail) => signal_error("signal_invalid_config", detail),
        SignalReplayError::ChannelRequired { channels } => signal_error(
            "signal_replay_channel_required",
            format!(
                "replay contains multiple RX channels ({}) and no channel was selected",
                channels.join(", ")
            ),
        ),
        SignalReplayError::ChannelNotFound {
            requested,
            channels,
        } => signal_error(
            "signal_replay_channel_not_found",
            if channels.is_empty() {
                format!(
                    "replay RX channel '{requested}' was not found; the archive has no named RX channels"
                )
            } else {
                format!(
                    "replay RX channel '{requested}' was not found (available: {})",
                    channels.join(", ")
                )
            },
        ),
    }
}

/// Analyze one logical replay stream. The archive's authoritative RX channel list resolves the
/// optional selection before extraction: multi-channel RTT captures require an explicit channel,
/// a selected channel must exist, and a single/zero-channel archive always maps to one stream.
fn analyze_replay_streams(
    state: &AppState,
    replay_id: &str,
    framing: &FramingMode,
    extractor: &ExtractorConfig,
    max_points: usize,
    channel: Option<&str>,
    load_error_code: &'static str,
) -> Result<(SignalBatchPayload, SignalStore), AppError> {
    let rx_channels = state
        .evidence_capture
        .replay_rx_channels(replay_id)
        .map_err(|detail| signal_error(load_error_code, detail))?;
    let selected = resolve_replay_channel(&rx_channels, channel).map_err(replay_channel_error)?;
    let events = state
        .evidence_capture
        .replay_stream_events(replay_id)
        .map_err(|detail| signal_error(load_error_code, detail))?;
    SignalPipelineManager::analyze_replay(
        replay_id,
        replay_signal_inputs(events),
        framing,
        extractor,
        max_points,
        selected.as_deref(),
    )
    .map_err(replay_channel_error)
}

#[tauri::command]
pub async fn signal_pipeline_start(
    app: AppHandle,
    session_id: String,
    runtime_id: RuntimeId,
    framing: FramingMode,
    extractor: ExtractorConfig,
) -> Result<SignalBatchPayload, AppError> {
    let identity = RuntimeIdentity {
        session_id: session_id.clone(),
        runtime_id,
    };

    // Clone the runtime I/O handle under a short lock. The confirmed subscription and its actor
    // wait happen on the blocking worker, never while holding SessionStore or the WebView thread.
    let subscription_io = {
        let state = app.state::<AppState>();
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&identity) {
            return Err(AppError::new(
                "session_not_connected",
                "the session is not connected or its runtime has changed",
            ));
        }
        match store.io_for_runtime(&identity) {
            Ok(io) if io.primary().is_some() => Some(io),
            _ => None,
        }
    };

    let app_for_emit = app.clone();
    let on_batch = Box::new(move |payload: SignalBatchPayload| {
        let _ = app_for_emit.emit("signal-plotter:batch", &payload);
    });

    let app_for_worker = app.clone();
    let consumer = format!("signal-plotter:{session_id}");
    tauri::async_runtime::spawn_blocking(move || -> Result<SignalBatchPayload, AppError> {
        let state = app_for_worker.state::<AppState>();
        let subscription = match subscription_io {
            Some(io) => Some(
                io.subscribe_with_filter(
                    consumer,
                    SIGNAL_SUBSCRIPTION_CAPACITY,
                    SubscriptionFilter::signal_rx(),
                )
                .map_err(|error| signal_error("signal_start_failed", error.to_string()))?,
            ),
            None => None,
        };
        // The runtime generation may have changed while the actor was finishing a read.
        {
            let store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            if !store.runtime_is_connected(&identity) {
                return Err(AppError::new(
                    "session_not_connected",
                    "the session is not connected or its runtime has changed",
                ));
            }
        }
        state
            .signal_pipeline
            .start_live(
                session_id,
                runtime_id,
                framing,
                extractor,
                subscription,
                on_batch,
            )
            .map_err(|detail| signal_error("signal_invalid_config", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("signal pipeline start panicked: {error}")))?
}

#[tauri::command]
pub async fn signal_pipeline_stop(
    app: AppHandle,
    session_id: String,
    runtime_id: Option<RuntimeId>,
) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .signal_pipeline
            .stop_live(&session_id, runtime_id)
    })
    .await
    .map_err(|error| AppError::internal(format!("signal pipeline stop panicked: {error}")))
}

#[tauri::command]
pub fn signal_pipeline_clear(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: Option<RuntimeId>,
) -> Result<bool, AppError> {
    Ok(state.signal_pipeline.clear_live(&session_id, runtime_id))
}

#[tauri::command]
pub fn signal_pipeline_snapshot(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: Option<RuntimeId>,
    max_points: Option<usize>,
) -> Result<Option<SignalBatchPayload>, AppError> {
    let limit = max_points
        .unwrap_or(LIVE_ENVELOPE_POINTS)
        .clamp(32, MAX_RING_POINTS_PER_CHANNEL);
    Ok(state
        .signal_pipeline
        .get_snapshot(&session_id, runtime_id, limit))
}

#[tauri::command]
pub async fn signal_pipeline_analyze_replay(
    app: AppHandle,
    replay_id: String,
    framing: FramingMode,
    extractor: ExtractorConfig,
    max_points: Option<usize>,
    channel: Option<String>,
) -> Result<SignalBatchPayload, AppError> {
    let limit = max_points
        .unwrap_or(1000)
        .clamp(32, MAX_RING_POINTS_PER_CHANNEL);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (payload, _) = analyze_replay_streams(
            &state,
            &replay_id,
            &framing,
            &extractor,
            limit,
            channel.as_deref(),
            "signal_analyze_failed",
        )?;
        Ok::<SignalBatchPayload, AppError>(payload)
    })
    .await
    .map_err(|error| AppError::internal(format!("signal analyze replay panicked: {error}")))?
}

#[tauri::command]
pub async fn signal_pipeline_export_csv(
    app: AppHandle,
    session_id: Option<String>,
    replay_id: Option<String>,
    framing: Option<FramingMode>,
    extractor: Option<ExtractorConfig>,
    channel: Option<String>,
) -> Result<Option<usize>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        let suggested = match (&session_id, &replay_id) {
            (Some(sid), _) => format!(
                "TauTerm_signal_{}.csv",
                sid.chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .take(24)
                    .collect::<String>()
            ),
            (_, Some(_)) => "TauTerm_replay_signals.csv".to_string(),
            _ => "TauTerm_signals.csv".to_string(),
        };
        let Some(selected) = app
            .dialog()
            .file()
            .set_file_name(suggested)
            .add_filter("CSV", &["csv"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let dest = selected.into_path().map_err(|error| {
            signal_error(
                "signal_export_failed",
                format!("selected CSV export path is not local: {error}"),
            )
        })?;

        let state = app.state::<AppState>();
        if let Some(rid) = replay_id {
            let framing = framing.ok_or_else(|| {
                signal_error(
                    "signal_invalid_config",
                    "framing configuration is required for offline CSV export",
                )
            })?;
            let extractor = extractor.ok_or_else(|| {
                signal_error(
                    "signal_invalid_config",
                    "extractor configuration is required for offline CSV export",
                )
            })?;
            let (_, store) = analyze_replay_streams(
                &state,
                &rid,
                &framing,
                &extractor,
                REPLAY_EXPORT_SNAPSHOT_POINTS,
                channel.as_deref(),
                "signal_export_failed",
            )?;
            let rows = store
                .export_csv(&dest)
                .map_err(|detail| signal_error("signal_export_failed", detail))?;
            return Ok(Some(rows));
        }

        let sid = session_id.ok_or_else(|| {
            signal_error(
                "signal_export_failed",
                "either sessionId or replayId must be provided for CSV export",
            )
        })?;
        let rows = state
            .signal_pipeline
            .export_live_csv(&sid, &dest)
            .map_err(|detail| signal_error("signal_export_failed", detail))?;
        Ok(Some(rows))
    })
    .await
    .map_err(|error| AppError::internal(format!("signal CSV export panicked: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_stream_mapping_preserves_channel_and_gap_byte_counts() {
        let events = vec![
            ReplayStreamEvent::Data {
                mono_ns: 5,
                bytes: vec![1, 2, 3],
                channel: Some("RTT:1".into()),
                peer: Some("peer-a".into()),
            },
            ReplayStreamEvent::Gap {
                mono_ns: 7,
                dropped_events: 2,
                dropped_bytes: 9,
            },
        ];
        let inputs: Vec<SignalReplayInput> = replay_signal_inputs(events.into_iter()).collect();
        assert_eq!(inputs.len(), 2);
        match &inputs[0] {
            SignalReplayInput {
                channel: Some(channel),
                event: SignalInputEvent::Data { mono_ns, bytes },
            } => {
                assert_eq!(channel, "RTT:1");
                assert_eq!(*mono_ns, 5);
                assert_eq!(bytes, &vec![1, 2, 3]);
            }
            other => panic!("unexpected first replay input: {other:?}"),
        }
        match &inputs[1] {
            SignalReplayInput {
                channel: None,
                event:
                    SignalInputEvent::Gap {
                        mono_ns,
                        dropped_events,
                        dropped_bytes,
                    },
            } => {
                assert_eq!(*mono_ns, 7);
                assert_eq!(*dropped_events, 2);
                assert_eq!(*dropped_bytes, 9);
            }
            other => panic!("unexpected second replay input: {other:?}"),
        }
    }

    #[test]
    fn replay_channel_errors_map_to_stable_codes_and_clear_details() {
        let required = replay_channel_error(SignalReplayError::ChannelRequired {
            channels: vec!["RTT:0".into(), "RTT:1".into()],
        });
        assert_eq!(required.code, "signal_replay_channel_required");
        assert!(required.detail.contains("RTT:0, RTT:1"));

        let missing = replay_channel_error(SignalReplayError::ChannelNotFound {
            requested: "RTT:9".into(),
            channels: vec!["RTT:0".into()],
        });
        assert_eq!(missing.code, "signal_replay_channel_not_found");
        assert!(missing.detail.contains("RTT:9"));
        assert!(missing.detail.contains("RTT:0"));

        let no_channels = replay_channel_error(SignalReplayError::ChannelNotFound {
            requested: "RTT:0".into(),
            channels: Vec::new(),
        });
        assert_eq!(no_channels.code, "signal_replay_channel_not_found");

        let invalid = replay_channel_error(SignalReplayError::InvalidConfig("bad".into()));
        assert_eq!(invalid.code, "signal_invalid_config");
        assert_eq!(invalid.detail, "bad");
    }
}
