//! Startup health: the four-state model for "did this installation come up intact".
//!
//! - `ok`: the subsystem is available.
//! - `info`: informational state that does not degrade health, such as an on-demand/fallback
//!   capability (a not-yet-installed driver). It is reported for diagnostics and the owning
//!   surface, never as a global "capability unavailable" alert.
//! - `degraded`: the application runs, but a capability is unavailable for a known reason. The UI
//!   must show this as a persistent, closable notification; related entry points keep their own
//!   capability state instead of being globally disabled.
//! - `fatal`: TauTerm cannot function (unsupported platform, unusable config directory, WebView
//!   below the supported floor). The startup path reports it and exits instead of "warning and
//!   continuing" with a broken installation.
//!
//! The classification lives here so that every subsystem reports the same way.

use serde::Serialize;
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum HealthLevel {
    Ok,
    /// Informational only: never counted as degraded or fatal, and never a global alert.
    Info,
    Degraded,
    Fatal,
}

impl HealthLevel {
    fn rank(self) -> u8 {
        match self {
            HealthLevel::Ok => 0,
            HealthLevel::Info => 1,
            HealthLevel::Degraded => 2,
            HealthLevel::Fatal => 3,
        }
    }
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct HealthItem {
    /// Stable identifier; the UI localises the message per id.
    #[ts(type = "string")]
    pub id: &'static str,
    pub level: HealthLevel,
    /// Technical detail for logs and diagnostics (not localised).
    pub detail: String,
}

#[derive(Debug, Clone, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct StartupHealth {
    pub items: Vec<HealthItem>,
}

impl StartupHealth {
    /// Explicit report for "the startup health state itself could not be read". A poisoned lock
    /// must not be rendered as "no problems".
    pub fn lock_unavailable(detail: impl Into<String>) -> Self {
        Self {
            items: vec![HealthItem {
                id: "startup_health",
                level: HealthLevel::Degraded,
                detail: detail.into(),
            }],
        }
    }

    pub fn record(&mut self, id: &'static str, level: HealthLevel, detail: impl Into<String>) {
        self.items.push(HealthItem {
            id,
            level,
            detail: detail.into(),
        });
    }

    pub fn level(&self) -> HealthLevel {
        self.items
            .iter()
            .map(|item| item.level)
            .max_by_key(|level| level.rank())
            .unwrap_or(HealthLevel::Ok)
    }

    pub fn fatal_details(&self) -> Vec<String> {
        self.items
            .iter()
            .filter(|item| item.level == HealthLevel::Fatal)
            .map(|item| format!("{}: {}", item.id, item.detail))
            .collect()
    }
}

/// Report a fatal startup state to the user and stop.
///
/// Called once, at the end of setup, before any capability-dependent work continues. A fatal
/// state is never downgraded to a warning: the alternative is an installation that "starts" and
/// then fails in ways support cannot diagnose.
pub fn abort_if_fatal(app: &tauri::AppHandle, health: &StartupHealth) {
    if health.level() != HealthLevel::Fatal {
        return;
    }
    let details = health.fatal_details().join("\n");
    let report = format!("TauTerm failed to start.\n\n{details}\n");
    log::error!("{report}");
    let path = crate::crash_diagnostics::directory().join("startup-fatal.txt");
    let written = match std::fs::write(&path, &report) {
        Ok(()) => format!("\n\nDetails were written to {}", path.display()),
        Err(_) => String::new(),
    };

    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .message(format!(
            "TauTerm cannot start on this installation:\n\n{details}{written}"
        ))
        .title("TauTerm")
        .blocking_show();
    std::process::exit(1);
}

/// Read-only view of the startup report consumed by the notification stack, inline notices,
/// diagnostics and the Fatal startup check.
#[tauri::command]
pub fn get_startup_health(state: tauri::State<'_, crate::AppState>) -> StartupHealth {
    match state.startup_health.lock() {
        Ok(health) => health.clone(),
        Err(error) => {
            StartupHealth::lock_unavailable(format!("startup health state lock poisoned: {error}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worst_level_wins() {
        let mut health = StartupHealth::default();
        assert_eq!(health.level(), HealthLevel::Ok);
        health.record(
            "virtual_port_driver",
            HealthLevel::Info,
            "installed on first use",
        );
        assert_eq!(health.level(), HealthLevel::Info);
        assert!(health.fatal_details().is_empty());
        health.record("logging", HealthLevel::Degraded, "using fallback directory");
        assert_eq!(health.level(), HealthLevel::Degraded);
        health.record("platform", HealthLevel::Fatal, "unsupported");
        assert_eq!(health.level(), HealthLevel::Fatal);
        assert_eq!(health.fatal_details().len(), 1);
    }

    #[test]
    fn info_items_never_count_as_degraded_or_fatal() {
        let mut health = StartupHealth::default();
        health.record(
            "virtual_port_privilege",
            HealthLevel::Info,
            "on-demand elevation",
        );
        health.record(
            "virtual_port_driver",
            HealthLevel::Info,
            "installed on first use",
        );
        assert_eq!(health.level(), HealthLevel::Info);
        assert!(health
            .items
            .iter()
            .all(|item| item.level != HealthLevel::Degraded && item.level != HealthLevel::Fatal));
        assert!(health.fatal_details().is_empty());
    }
}
