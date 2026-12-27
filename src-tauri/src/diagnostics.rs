//! Sanitized diagnostic bundle export.
//!
//! Diagnostic bundles contain health/shape metadata only. They intentionally exclude credentials,
//! session endpoints, session names, raw payloads, System Log contents and Session Data Log files.
//!
//! Since schema 3 the bundle carries the platform profile (OS/WebView versions and capabilities),
//! the startup four-state report, the updater installation identity and the log directory path.
//! Log *contents* and crash dump bodies stay out; the paths tell support where to look.

use crate::app_error::AppError;
use crate::kernel::session_store::SessionState;
use crate::AppState;
use serde::Serialize;
use std::collections::BTreeMap;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Debug, Serialize)]
struct PluginDiagnostic {
    id: String,
    version: String,
    category: String,
}

#[derive(Debug, Default, Serialize)]
struct SessionAggregate {
    total: u64,
    connecting: u64,
    connected: u64,
    disconnected: u64,
    child_connections: u64,
    tx_bytes: u64,
    rx_bytes: u64,
}

#[derive(Debug, Serialize)]
struct VirtualPortDiagnostic {
    resources_present: bool,
    backend_available: bool,
    pending_orphans: u32,
}

#[derive(Debug, Serialize)]
struct CredentialDiagnostic {
    backend: String,
    native_available: bool,
    fallback_configured: bool,
    fallback_unlocked: bool,
}

#[derive(Debug, Serialize)]
struct LogDiagnostic {
    dropped_system_entries: u64,
    dropped_session_entries: u64,
}

#[derive(Debug, Serialize)]
struct CrashDiagnostic {
    artifact_count: u64,
    native_minidump_enabled: bool,
}

#[derive(Debug, Serialize)]
struct DiagnosticBundle {
    schema_version: u32,
    generated_at: String,
    app_version: &'static str,
    os: &'static str,
    arch: &'static str,
    platform: crate::platform_profile::PlatformProfile,
    startup_health: crate::runtime_health::StartupHealth,
    updater: serde_json::Value,
    log_dir: Option<String>,
    config_store_ready: bool,
    credential: CredentialDiagnostic,
    logging: LogDiagnostic,
    crash: CrashDiagnostic,
    virtual_port: VirtualPortDiagnostic,
    plugins: Vec<PluginDiagnostic>,
    sessions: BTreeMap<String, SessionAggregate>,
}

fn export_diagnostics_blocking(app: &AppHandle, state: &AppState) -> Result<bool, AppError> {
    let plugins = {
        let mut plugins = state
            .plugins
            .manifests()
            .into_iter()
            .map(|manifest| PluginDiagnostic {
                id: manifest.id.to_string(),
                version: manifest.version.clone(),
                category: manifest.category.clone(),
            })
            .collect::<Vec<_>>();
        plugins.sort_by(|a, b| a.id.cmp(&b.id));
        plugins
    };

    let sessions = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let mut aggregates = BTreeMap::<String, SessionAggregate>::new();
        for id in store.tab_ids() {
            let Some(session) = store.get_session(&id) else {
                continue;
            };
            let aggregate = aggregates.entry(session.plugin_id.clone()).or_default();
            aggregate.total += 1;
            match session.state {
                SessionState::Connecting => aggregate.connecting += 1,
                SessionState::Connected => aggregate.connected += 1,
                SessionState::Disconnected => aggregate.disconnected += 1,
            }
            aggregate.child_connections += session.sub_connections.len() as u64;
            if let Some(io) = session.io.as_ref() {
                aggregate.tx_bytes += io.tx_bytes();
                aggregate.rx_bytes += io.rx_bytes();
            } else {
                aggregate.tx_bytes += session
                    .sub_connections
                    .iter()
                    .map(|child| child.io.tx_bytes())
                    .sum::<u64>();
                aggregate.rx_bytes += session
                    .sub_connections
                    .iter()
                    .map(|child| child.io.rx_bytes())
                    .sum::<u64>();
            }
        }
        aggregates
    };

    let credential_status = state.credential_store.status();
    let credential = CredentialDiagnostic {
        backend: credential_status.backend.to_string(),
        native_available: credential_status.native_available,
        fallback_configured: credential_status.fallback_configured,
        fallback_unlocked: credential_status.fallback_unlocked,
    };

    let logging = {
        let log_engine = state
            .log_engine
            .lock()
            .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?;
        let health = log_engine.get_health();
        LogDiagnostic {
            dropped_system_entries: health.dropped_system_entries,
            dropped_session_entries: health.dropped_session_entries,
        }
    };

    // This command is async, so platform probing cannot block the WebView/main command path.
    let virtual_port = {
        let vpm = state.virtual_port_manager.lock().map_err(|error| {
            AppError::internal(format!("virtual-port manager lock poisoned: {error}"))
        })?;
        VirtualPortDiagnostic {
            resources_present: vpm.are_files_present(),
            backend_available: vpm.detect_driver(),
            pending_orphans: vpm.pending_orphan_count(),
        }
    };

    let crash = CrashDiagnostic {
        artifact_count: crate::crash_diagnostics::artifact_count(),
        native_minidump_enabled: crate::crash_diagnostics::native_minidump_enabled(),
    };

    let platform = crate::platform_profile::PlatformProfile::build();
    let startup_health = match state.startup_health.lock() {
        Ok(health) => health.clone(),
        Err(error) => crate::runtime_health::StartupHealth::lock_unavailable(format!(
            "startup health state lock poisoned: {error}"
        )),
    };
    let updater = app
        .try_state::<crate::updater_policy::UpdaterPolicy>()
        .and_then(|policy| serde_json::to_value(policy.inner().clone()).ok())
        .unwrap_or(serde_json::Value::Null);
    let log_dir = state
        .log_engine
        .lock()
        .ok()
        .and_then(|engine| engine.get_config().ok())
        .map(|config| config.log_dir.to_string_lossy().into_owned());

    let bundle = DiagnosticBundle {
        schema_version: 3,
        generated_at: chrono::Utc::now().to_rfc3339(),
        app_version: env!("CARGO_PKG_VERSION"),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        platform,
        startup_health,
        updater,
        log_dir,
        config_store_ready: state.config_store.persistence_ready(),
        credential,
        logging,
        crash,
        virtual_port,
        plugins,
        sessions,
    };
    let file_name = format!(
        "TauTerm-diagnostics-{}.json",
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    );

    let Some(selected) = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_file_name(file_name)
        .blocking_save_file()
    else {
        return Ok(false);
    };

    let destination = selected.into_path().map_err(|error| {
        AppError::new(
            "diagnostics_export_failed",
            format!("selected file is not a local path: {error}"),
        )
    })?;
    let json = serde_json::to_vec_pretty(&bundle)
        .map_err(|error| AppError::internal(format!("serialize diagnostics failed: {error}")))?;
    crate::kernel::persistence::atomic_write(&destination, &json).map_err(|error| {
        AppError::new(
            "diagnostics_export_failed",
            format!(
                "write diagnostics bundle {} failed: {error}",
                destination.display()
            ),
        )
        .param("path", destination.display().to_string())
    })?;
    Ok(true)
}

#[tauri::command]
pub async fn export_diagnostics(app: AppHandle) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        export_diagnostics_blocking(&app, state.inner())
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("diagnostics export worker task failed: {error}"))
    })?
}
