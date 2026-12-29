//! Evidence-grade Session Capture & Read-Only Replay Tauri commands.
//!
//! File selection for opening or exporting `.tauterm-capture.jsonl` archives is owned by Rust
//! native dialogs inside `spawn_blocking` so WebView never supplies arbitrary filesystem paths.

use super::*;
use crate::kernel::evidence_capture::{
    CaptureStartGate, CaptureStartMetadata, EvidenceCaptureLimits, EvidenceCaptureManager,
    EvidenceCaptureStatus, ReplayEventsPage, ReplayOpenResult, EVIDENCE_SUBSCRIPTION_CAPACITY,
};
use crate::transport::SubscriptionFilter;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn capture_error(code: &'static str, detail: impl Into<String>) -> AppError {
    AppError::new(code, detail)
}

/// Releases a [`CaptureStartGate`] on every exit path, including early `?` returns, panics, and
/// dropped command futures, so the capture writer can never wait on the gate forever.
struct StartGateGuard(Arc<CaptureStartGate>);

impl StartGateGuard {
    fn release(&self) {
        self.0.release();
    }
}

impl Drop for StartGateGuard {
    fn drop(&mut self) {
        self.0.release();
    }
}

#[tauri::command]
pub async fn evidence_capture_start(
    app: AppHandle,
    session_id: String,
    runtime_id: RuntimeId,
    choose_path: Option<bool>,
    max_bytes: Option<u64>,
) -> Result<EvidenceCaptureStatus, AppError> {
    let max_bytes = EvidenceCaptureManager::validate_max_bytes(max_bytes)
        .map_err(|detail| capture_error("capture_invalid_config", detail))?;

    let identity = RuntimeIdentity {
        session_id: session_id.clone(),
        runtime_id,
    };

    // Reject duplicate starts before prompting for a file path or subscribing.
    if app
        .state::<AppState>()
        .evidence_capture
        .is_active(&session_id)
    {
        return Err(capture_error(
            "capture_start_failed",
            "an evidence capture is already running for this session",
        ));
    }

    let (plugin_id, session_name, endpoint, encoding, log_dir) = {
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
        let resolved_id = store
            .resolve_parent_id(&session_id)
            .unwrap_or_else(|| session_id.clone());
        let handle = store.get_session(&resolved_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&resolved_id))
        })?;
        let encoding = handle
            .params
            .get("encoding")
            .and_then(Value::as_str)
            .unwrap_or("utf-8")
            .to_string();
        let log_dir = app
            .state::<AppState>()
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?
            .get_config()
            .map_err(|error| AppError::new("log_config_read_failed", error))?
            .log_dir;
        (
            handle.plugin_id.clone(),
            handle.name.clone(),
            handle.endpoint.clone(),
            encoding,
            log_dir,
        )
    };

    let capture_supported = app
        .state::<AppState>()
        .plugins
        .manifest_by_str(&plugin_id)
        .is_some_and(|manifest| {
            manifest
                .capabilities
                .iter()
                .any(|capability| capability == "evidence_capture")
        });
    if !capture_supported {
        return Err(capture_error(
            "capture_unsupported",
            format!("evidence capture is not available for plugin '{plugin_id}'"),
        ));
    }

    let default_path = EvidenceCaptureManager::build_default_capture_path(&log_dir, &session_id);
    let target_path = if choose_path.unwrap_or(false) {
        let suggested = default_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("session.tauterm-capture.jsonl")
            .to_string();
        let app_for_dialog = app.clone();
        let picked = tauri::async_runtime::spawn_blocking(move || {
            use tauri_plugin_dialog::DialogExt as _;
            app_for_dialog
                .dialog()
                .file()
                .set_file_name(suggested)
                .add_filter("TauTerm Evidence Capture", &["jsonl"])
                .blocking_save_file()
        })
        .await
        .map_err(|error| AppError::internal(format!("capture save dialog panicked: {error}")))?;
        let Some(file_path) = picked else {
            return Err(AppError::new("cancelled", "capture save dialog cancelled"));
        };
        file_path.into_path().map_err(|error| {
            capture_error(
                "capture_start_failed",
                format!("selected capture path is not local: {error}"),
            )
        })?
    } else {
        default_path
    };

    // Snapshot the runtime's I/O handle under a short lock; the confirmed subscription is
    // installed later on the blocking pool so it never holds SessionStore across the actor wait.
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

    let app_version = app.package_info().version.to_string();
    // Ordering barrier: the writer may not finalize (and emit `evidence-capture-stopped` or release
    // the activity lease) until this command has attached the lease and emitted
    // `evidence-capture-started`. Without it a fast-failing or immediately-stopped capture could
    // emit `stopped` before `started` and resurrect as active in the UI.
    let start_gate = Arc::new(CaptureStartGate::new());
    let start_gate_guard = StartGateGuard(start_gate.clone());
    let started_emitted = Arc::new(AtomicBool::new(false));
    let app_on_finish = app.clone();
    let started_emitted_for_hook = started_emitted.clone();
    let on_finished = Box::new(
        move |final_status: EvidenceCaptureStatus,
              lease: Option<crate::kernel::session_store::ActivityLease>| {
            if let Some(lease) = lease {
                let state = app_on_finish.state::<AppState>();
                if let Ok(mut store) = state.session_store.lock() {
                    store.end_activity(lease);
                };
            }
            // A capture that failed to start never emitted `evidence-capture-started`; suppress a
            // stray `stopped` event for it so the UI is not told an unknown capture finished.
            if started_emitted_for_hook.load(Ordering::Acquire) {
                let _ = app_on_finish.emit("evidence-capture-stopped", &final_status);
            }
        },
    );

    let app_for_start = app.clone();
    let sid_for_start = session_id.clone();
    let gate_for_start = start_gate.clone();
    let started = tauri::async_runtime::spawn_blocking(move || -> Result<_, AppError> {
        let state = app_for_start.state::<AppState>();
        // Subscribe after the save dialog completes so pre-capture traffic is not buffered while
        // the dialog is open. The actor confirmation wait runs on this blocking worker.
        let subscription = match subscription_io {
            Some(io) => Some(
                io.subscribe_with_filter(
                    format!("evidence-recorder:{sid_for_start}"),
                    EVIDENCE_SUBSCRIPTION_CAPACITY,
                    SubscriptionFilter::evidence(),
                )
                .map_err(|error| capture_error("capture_start_failed", error.to_string()))?,
            ),
            None => None,
        };
        state
            .evidence_capture
            .start_capture_with_gate(
                CaptureStartMetadata {
                    session_id: sid_for_start,
                    runtime_id,
                    plugin_id,
                    session_name,
                    endpoint,
                    encoding,
                    app_version,
                    path: target_path,
                    max_bytes,
                },
                subscription,
                Some(on_finished),
                Some(gate_for_start),
            )
            .map_err(|detail| capture_error("capture_start_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("capture start worker panicked: {error}")))??;
    let status = started.status;
    let cancel_fn = started.cancel_fn;
    let done_fn = started.done_fn;

    let lease_result: Result<crate::kernel::session_store::ActivityLease, AppError> = {
        let state = app.state::<AppState>();
        let result = match state.session_store.lock() {
            Ok(mut store) => store
                .begin_activity_for(
                    &identity,
                    "evidence_capture",
                    Some(session_id.clone()),
                    Some(cancel_fn),
                    Some(done_fn),
                )
                .map_err(|error| AppError::new("session_busy", error)),
            Err(error) => Err(AppError::internal(format!(
                "session store lock poisoned: {error}"
            ))),
        };
        result
    };

    match lease_result {
        Ok(lease) => {
            if let Some(unattached) = app
                .state::<AppState>()
                .evidence_capture
                .attach_activity_lease(&session_id, &status.capture_id, lease)
            {
                if let Ok(mut store) = app.state::<AppState>().session_store.lock() {
                    store.end_activity(unattached);
                }
            }
            // Started is emitted before the gate opens, so the writer's stopped event always
            // follows it. The flag is set before release so the completion hook observes it.
            let _ = app.emit("evidence-capture-started", &status);
            started_emitted.store(true, Ordering::Release);
            start_gate_guard.release();
            Ok(status)
        }
        Err(error) => {
            // No `started` event was emitted: open the gate so the writer can finalize, and make
            // the completion hook stay silent for this never-started capture.
            start_gate_guard.release();
            let app_stop = app.clone();
            let sid_stop = session_id.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = app_stop
                    .state::<AppState>()
                    .evidence_capture
                    .stop_capture(&sid_stop, Some(runtime_id));
            })
            .await;
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn evidence_capture_stop(
    app: AppHandle,
    session_id: String,
    runtime_id: Option<RuntimeId>,
) -> Result<EvidenceCaptureStatus, AppError> {
    let app_stop = app.clone();
    let sid = session_id.clone();
    let status = tauri::async_runtime::spawn_blocking(move || {
        let state = app_stop.state::<AppState>();
        let (status, lease) = state.evidence_capture.stop_capture(&sid, runtime_id)?;
        if let Some(lease) = lease {
            if let Ok(mut store) = state.session_store.lock() {
                store.end_activity(lease);
            }
        }
        Ok::<EvidenceCaptureStatus, String>(status)
    })
    .await
    .map_err(|error| AppError::internal(format!("capture stop worker panicked: {error}")))?
    .map_err(|detail| capture_error("capture_stop_failed", detail))?;

    // `on_finished` already emitted `evidence-capture-stopped` before `join()` returned.
    Ok(status)
}

#[tauri::command]
pub fn evidence_capture_marker(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: Option<RuntimeId>,
    source: String,
    label: String,
    rule_id: Option<String>,
) -> Result<(), AppError> {
    let normalized_source = if source == "trigger" {
        "trigger".to_string()
    } else {
        "user".to_string()
    };
    state
        .evidence_capture
        .record_marker(&session_id, runtime_id, normalized_source, label, rule_id)
        .map_err(|detail| capture_error("capture_marker_failed", detail))
}

#[tauri::command]
pub fn evidence_capture_status(
    state: State<'_, AppState>,
) -> Result<Vec<EvidenceCaptureStatus>, AppError> {
    Ok(state.evidence_capture.list_statuses())
}

#[tauri::command]
pub fn evidence_capture_limits() -> EvidenceCaptureLimits {
    EvidenceCaptureManager::limits()
}

#[tauri::command]
pub async fn evidence_capture_replay_highlights(
    app: AppHandle,
    replay_id: String,
) -> Result<ReplayEventsPage, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .evidence_capture
            .read_replay_highlights(&replay_id)
            .map_err(|detail| capture_error("capture_replay_read_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("replay index worker panicked: {error}")))?
}

#[tauri::command]
pub async fn evidence_capture_open_replay_dialog(
    app: AppHandle,
) -> Result<Option<ReplayOpenResult>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("TauTerm Evidence Capture", &["jsonl"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = selected.into_path().map_err(|error| {
            capture_error(
                "capture_replay_open_failed",
                format!("selected capture file is not a local path: {error}"),
            )
        })?;
        app.state::<AppState>()
            .evidence_capture
            .open_replay(&path)
            .map(Some)
            .map_err(|detail| capture_error("capture_replay_open_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("replay open worker panicked: {error}")))?
}

#[tauri::command]
pub async fn evidence_capture_open_replay_by_id(
    app: AppHandle,
    capture_id: String,
) -> Result<ReplayOpenResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let path = state
            .evidence_capture
            .lookup_known_path(&capture_id)
            .ok_or_else(|| {
                capture_error(
                    "capture_replay_open_failed",
                    format!("capture archive is no longer tracked: {capture_id}"),
                )
            })?;
        state
            .evidence_capture
            .open_replay(&path)
            .map_err(|detail| capture_error("capture_replay_open_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("replay open worker panicked: {error}")))?
}

#[tauri::command]
pub async fn evidence_capture_read_events(
    app: AppHandle,
    replay_id: String,
    kinds: Option<Vec<String>>,
    query: Option<String>,
    offset: usize,
    limit: usize,
) -> Result<ReplayEventsPage, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>()
            .evidence_capture
            .read_replay_events(
                &replay_id,
                kinds.as_deref(),
                query.as_deref(),
                offset,
                limit,
            )
            .map_err(|detail| capture_error("capture_replay_read_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(format!("replay read worker panicked: {error}")))?
}

#[tauri::command]
pub fn evidence_capture_close_replay(
    state: State<'_, AppState>,
    replay_id: String,
) -> Result<bool, AppError> {
    Ok(state.evidence_capture.close_replay(&replay_id))
}

#[tauri::command]
pub async fn evidence_capture_export_copy(
    app: AppHandle,
    capture_id: String,
) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        let state = app.state::<AppState>();
        let export = state
            .evidence_capture
            .export_source(&capture_id)
            .ok_or_else(|| {
                capture_error(
                    "capture_export_failed",
                    format!("capture archive is not available for export: {capture_id}"),
                )
            })?;
        let source = &export.path;
        let suggested = source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("session.tauterm-capture.jsonl")
            .to_string();
        let Some(selected) = app
            .dialog()
            .file()
            .set_file_name(suggested)
            .add_filter("TauTerm Evidence Capture", &["jsonl"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let dest = selected.into_path().map_err(|error| {
            capture_error(
                "capture_export_failed",
                format!("selected export path is not local: {error}"),
            )
        })?;
        // Refuse copying an archive onto itself (which would truncate the source to 0 bytes).
        let same_path = match (std::fs::canonicalize(source), std::fs::canonicalize(&dest)) {
            (Ok(src_c), Ok(dst_c)) => src_c == dst_c,
            _ => source == &dest,
        };
        if same_path {
            return Err(capture_error(
                "capture_export_failed",
                "export destination cannot be the same file as the source capture archive",
            ));
        }
        let copy = || -> std::io::Result<()> {
            let mut output = atomic_write_file::AtomicWriteFile::open(&dest)?;
            export.write_to(&mut output)?;
            output.commit()
        };
        copy().map_err(|error| {
            capture_error(
                "capture_export_failed",
                format!("copy capture archive failed: {error}"),
            )
        })?;
        Ok(Some(dest.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| AppError::internal(format!("capture export worker panicked: {error}")))?
}
