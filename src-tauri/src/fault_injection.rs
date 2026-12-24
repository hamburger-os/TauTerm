//! Debug/E2E-only fault injection for the startup health states.
//!
//! Compiled only when `debug_assertions` is enabled (which includes the E2E build). Release
//! builds neither declare this module nor contain [`ENV_VAR`] or the fault tokens; the release
//! staging script scans the shipped executable for the environment variable and fails if it is
//! present.
//!
//! `TAUTERM_FAULT_INJECT=service_down,driver_missing,webview_old` lets a test exercise the
//! Degraded/Fatal startup paths that are otherwise hard to produce on a developer machine:
//!
//! - `service_down` — mirrors the real release failure mode where the privileged service is
//!   unavailable and the direct-UAC fallback is unusable: `virtual_port_privilege_unavailable`
//!   reports Degraded instead of the debug build's Ok development backend;
//! - `driver_missing` — the driver file probe reports missing, so the startup emits the usual
//!   degraded state and `com0com-driver-missing` event;
//! - `webview_old` — the platform profile reports a WebView below the floor, so startup takes
//!   the Fatal path (report file + native dialog + exit 1).
//!
//! Unknown tokens are a startup failure, never silently ignored. Fault injection is a simulation
//! of health inputs only; it does not fake a successful operation or bypass a real check.

use crate::platform_profile::PlatformProfile;
use crate::runtime_health::{HealthLevel, StartupHealth};

pub const ENV_VAR: &str = "TAUTERM_FAULT_INJECT";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    ServiceDown,
    DriverMissing,
    WebviewOld,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Faults {
    faults: Vec<Fault>,
}

impl Faults {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let mut faults = Vec::new();
        for token in raw
            .split(',')
            .map(str::trim)
            .filter(|token| !token.is_empty())
        {
            let fault = match token {
                "service_down" => Fault::ServiceDown,
                "driver_missing" => Fault::DriverMissing,
                "webview_old" => Fault::WebviewOld,
                other => {
                    return Err(format!(
                        "{ENV_VAR}: unknown fault injection token '{other}'; expected a comma-separated \
                         subset of service_down, driver_missing, webview_old"
                    ));
                }
            };
            if !faults.contains(&fault) {
                faults.push(fault);
            }
        }
        Ok(Self { faults })
    }

    pub fn from_env() -> Result<Self, String> {
        match std::env::var(ENV_VAR) {
            Ok(raw) => Self::parse(&raw),
            Err(std::env::VarError::NotPresent) => Ok(Self::default()),
            Err(std::env::VarError::NotUnicode(_)) => {
                Err(format!("{ENV_VAR} is not valid Unicode"))
            }
        }
    }

    pub fn contains(&self, fault: Fault) -> bool {
        self.faults.contains(&fault)
    }

    /// Simulate a WebView below the declared floor. The platform health check and the Fatal
    /// decision both consume the same profile, so the injected state follows the real path.
    pub fn apply_platform_overrides(&self, profile: &mut PlatformProfile) {
        if self.contains(Fault::WebviewOld) {
            profile.webview.version = Some("0.0.0".to_string());
            profile.webview_supported = Some(false);
            profile.webview_support_note = Some(format!(
                "fault injection: simulated {} 0.0.0 is below the supported minimum {}",
                profile.webview.kind, profile.webview.min_version
            ));
        }
    }

    /// Simulate the privileged service being unavailable with no usable direct-UAC fallback.
    ///
    /// The debug build normally records its development backend under `virtual_port_privilege`
    /// as Ok. Replace that item with the same real `virtual_port_privilege_unavailable` Degraded
    /// item (and localized copy) that a release build records outside Program Files, rather than
    /// changing the level of an item whose message describes the benign Info fallback state.
    pub fn apply_health_overrides(&self, health: &mut StartupHealth) {
        if !self.contains(Fault::ServiceDown) {
            return;
        }
        let detail =
            "fault injection: privileged service unavailable and direct-UAC fallback disabled"
                .to_string();
        health.items.retain(|item| {
            item.id != "virtual_port_privilege" && item.id != "virtual_port_privilege_unavailable"
        });
        health.record(
            "virtual_port_privilege_unavailable",
            HealthLevel::Degraded,
            detail,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_parse_trimmed_and_deduplicated() {
        let faults = Faults::parse(" service_down, driver_missing ,service_down ").unwrap();
        assert!(faults.contains(Fault::ServiceDown));
        assert!(faults.contains(Fault::DriverMissing));
        assert!(!faults.contains(Fault::WebviewOld));
        assert_eq!(Faults::parse("").unwrap(), Faults::default());
    }

    #[test]
    fn unknown_tokens_are_rejected() {
        let error = Faults::parse("service_down,not_a_fault").unwrap_err();
        assert!(error.contains("not_a_fault"), "{error}");
        assert!(error.contains(ENV_VAR), "{error}");
        assert!(Faults::parse(",").unwrap().faults.is_empty());
    }

    #[test]
    fn service_down_reports_the_real_degraded_privilege_item() {
        let mut health = StartupHealth::default();
        health.record(
            "virtual_port_privilege",
            HealthLevel::Ok,
            "development-direct-uac",
        );
        health.record("logging", HealthLevel::Ok, "log dir");
        Faults::parse("service_down")
            .unwrap()
            .apply_health_overrides(&mut health);
        assert!(!health
            .items
            .iter()
            .any(|item| item.id == "virtual_port_privilege"));
        let item = health
            .items
            .iter()
            .find(|item| item.id == "virtual_port_privilege_unavailable")
            .unwrap();
        assert_eq!(item.level, HealthLevel::Degraded);
        assert!(item.detail.contains("fault injection"));
        assert_eq!(health.level(), HealthLevel::Degraded);
        // Without the token nothing changes.
        let mut untouched = StartupHealth::default();
        untouched.record("virtual_port_privilege", HealthLevel::Ok, "ok");
        Faults::default().apply_health_overrides(&mut untouched);
        assert_eq!(untouched.level(), HealthLevel::Ok);
    }

    #[test]
    fn webview_old_makes_the_profile_below_floor() {
        let mut profile = PlatformProfile::build();
        Faults::parse("webview_old")
            .unwrap()
            .apply_platform_overrides(&mut profile);
        assert_eq!(profile.webview_supported, Some(false));
        assert_eq!(profile.webview.version.as_deref(), Some("0.0.0"));
        assert!(profile
            .webview_support_note
            .as_deref()
            .is_some_and(|note| note.contains("fault injection")));
    }

    #[test]
    fn driver_missing_token_is_recognised() {
        assert!(Faults::parse("driver_missing")
            .unwrap()
            .contains(Fault::DriverMissing));
    }
}
