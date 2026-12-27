//! Signal Pipeline & Quick Plotter Tauri commands.
//!
//! All thread joins, replay file analysis, and CSV file dialogs/writes run inside `spawn_blocking`.

use super::*;
use crate::kernel::evidence_capture::ReplayStreamEvent;
use crate::kernel::signal_pipeline::model::{
    ExtractorConfig, FramingMode, SignalBatchPayload, MAX_RING_POINTS_PER_CHANNEL,
};
use crate::kernel::signal_pipeline::{
    SignalInputEvent, SignalPipelineManager, LIVE_ENVELOPE_POINTS,
};
use crate::transport::SubscriptionFilter;

const SIGNAL_SUBSCRIPTION_CAPACITY: usize = 512;

fn signal_error(code: &'static str, detail: impl Into<String>) -> AppError {
    AppError::new(code, detail)
}

fn replay_signal_inputs(events: Vec<ReplayStreamEvent>) -> Vec<SignalInputEvent> {
    events
        .into_iter()
        .map(|event| match event {
            ReplayStreamEvent::Data { mono_ns, bytes } => SignalInputEvent::Data { mono_ns, bytes },
            ReplayStreamEvent::Gap {
                mono_ns,
                dropped_events,
                ..
            } => SignalInputEvent::Gap {
                mono_ns,
                dropped_events,
            },
        })
        .collect()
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
) -> Result<SignalBatchPayload, AppError> {
    let limit = max_points
        .unwrap_or(1000)
        .clamp(32, MAX_RING_POINTS_PER_CHANNEL);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let events = state
            .evidence_capture
            .replay_stream_events(&replay_id)
            .map_err(|detail| signal_error("signal_analyze_failed", detail))?;
        let inputs = replay_signal_inputs(events);
        let (payload, _) = SignalPipelineManager::analyze_offline(
            &replay_id, &inputs, &framing, &extractor, limit,
        )
        .map_err(|detail| signal_error("signal_invalid_config", detail))?;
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
            let events = state
                .evidence_capture
                .replay_stream_events(&rid)
                .map_err(|detail| signal_error("signal_export_failed", detail))?;
            let inputs = replay_signal_inputs(events);
            let (_, store) =
                SignalPipelineManager::analyze_offline(&rid, &inputs, &framing, &extractor, 64)
                    .map_err(|detail| signal_error("signal_invalid_config", detail))?;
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
