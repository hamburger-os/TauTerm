//! Native updater identity and permission policy. Release tooling consumes the same target catalog.

use serde::{Deserialize, Serialize};
use tauri::{ipc::CapabilityBuilder, Manager, State};

// Tauri reports App on macOS even for a raw executable. That fallback alone
// cannot authorize replacing an application bundle.
#[cfg(any(target_os = "macos", test))]
fn is_app_bundle(executable: &std::path::Path) -> bool {
    let Some(macos) = executable.parent() else {
        return false;
    };
    let Some(contents) = macos.parent() else {
        return false;
    };
    let Some(app) = contents.parent() else {
        return false;
    };
    macos.file_name() == Some(std::ffi::OsStr::new("MacOS"))
        && contents.file_name() == Some(std::ffi::OsStr::new("Contents"))
        && app.extension() == Some(std::ffi::OsStr::new("app"))
        && executable.is_file()
        && contents.join("Info.plist").is_file()
        && contents.join("Resources").is_dir()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReleaseTarget {
    os: String,
    arch: String,
    bundle: String,
    target: String,
    query_default: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum UpdaterMode {
    Installed,
    QueryOnly,
    Unavailable,
}

/// Explicit updater channel compiled into the build via `plugins.updater.endpoints`.
///
/// Stable builds embed the canonical `/releases/latest/download/latest.json` URL;
/// prerelease builds are compiled with `src-tauri/tauri.prerelease.conf.json` and
/// embed the dedicated `updater-prerelease` channel manifest. A single nonempty mirror is custom.
/// Empty, blank or ambiguous lists disable updates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum UpdaterChannel {
    Stable,
    Prerelease,
    Custom,
    Invalid,
}

impl UpdaterChannel {
    const STABLE_ENDPOINT: &'static str =
        "https://github.com/hamburger-os/TauTerm/releases/latest/download/latest.json";
    const PRERELEASE_ENDPOINT: &'static str =
        "https://github.com/hamburger-os/TauTerm/releases/download/updater-prerelease/prerelease.json";

    fn from_endpoints(endpoints: &[String]) -> Self {
        if endpoints.len() != 1 || endpoints[0].trim().is_empty() {
            return Self::Invalid;
        }
        let endpoint = endpoints[0].trim().trim_end_matches('/');
        if endpoint == Self::STABLE_ENDPOINT {
            Self::Stable
        } else if endpoint == Self::PRERELEASE_ENDPOINT {
            Self::Prerelease
        } else {
            Self::Custom
        }
    }

    /// A prerelease build must never silently follow the stable `latest.json`
    /// endpoint (which would move it to stable) and a stable build must never
    /// be offered the prerelease channel. Custom overrides are explicit and are
    /// not constrained by the built-in channel/version pairing.
    fn accepts_version(self, version: &str) -> bool {
        match self {
            Self::Stable => !version.contains('-'),
            Self::Prerelease => version.contains('-'),
            Self::Custom => true,
            Self::Invalid => false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct UpdaterPolicy {
    mode: UpdaterMode,
    target: Option<String>,
    channel: UpdaterChannel,
}

impl UpdaterPolicy {
    fn resolve(
        debug: bool,
        os: &str,
        arch: &str,
        bundle: Option<&str>,
        channel: UpdaterChannel,
        version: &str,
    ) -> Self {
        let targets: Vec<ReleaseTarget> =
            serde_json::from_str(include_str!("../updater-targets.json"))
                .expect("invalid canonical updater targets");
        if !channel.accepts_version(version) {
            // Fail closed on a channel/version mismatch instead of letting the
            // compiled endpoint move the client across channels.
            return Self {
                mode: UpdaterMode::Unavailable,
                target: None,
                channel,
            };
        }
        let supported = |entry: &&ReleaseTarget| entry.os == os && entry.arch == arch;
        if !debug {
            if let Some(entry) = targets
                .iter()
                .filter(supported)
                .find(|entry| Some(entry.bundle.as_str()) == bundle)
            {
                return Self {
                    mode: UpdaterMode::Installed,
                    target: Some(entry.target.clone()),
                    channel,
                };
            }
        }
        match targets
            .iter()
            .filter(supported)
            .find(|entry| entry.query_default)
        {
            Some(entry) => Self {
                mode: UpdaterMode::QueryOnly,
                target: Some(entry.target.clone()),
                channel,
            },
            None => Self {
                mode: UpdaterMode::Unavailable,
                target: None,
                channel,
            },
        }
    }

    pub(crate) fn configure<R: tauri::Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
        use tauri::utils::config::BundleType;
        let bundle = match tauri::utils::platform::bundle_type() {
            Some(BundleType::Nsis) => Some("nsis"),
            Some(BundleType::Deb) => Some("deb"),
            Some(BundleType::Rpm) => Some("rpm"),
            Some(BundleType::AppImage) => Some("appimage"),
            #[cfg(target_os = "macos")]
            Some(BundleType::App)
                if tauri::utils::platform::current_exe()
                    .map(|path| is_app_bundle(&path))
                    .unwrap_or(false) =>
            {
                Some("app")
            }
            _ => None,
        };
        // The channel is derived only from the endpoints compiled into this
        // build; the frontend never chooses or infers it.
        let endpoints: Vec<String> = app
            .config()
            .plugins
            .0
            .get("updater")
            .and_then(|updater| updater.get("endpoints"))
            .and_then(|endpoints| endpoints.as_array())
            .map(|entries| {
                entries
                    .iter()
                    .map(|entry| entry.as_str().unwrap_or_default().to_owned())
                    .collect()
            })
            .unwrap_or_default();
        let channel = UpdaterChannel::from_endpoints(&endpoints);
        let version = app.package_info().version.to_string();
        let policy = Self::resolve(
            cfg!(debug_assertions),
            std::env::consts::OS,
            std::env::consts::ARCH,
            bundle,
            channel,
            &version,
        );
        // Static capabilities allow only check. Never grant combined download/install.
        if policy.mode == UpdaterMode::Installed {
            app.add_capability(
                CapabilityBuilder::new("installed-updater")
                    .window("main")
                    .permission("updater:allow-download")
                    .permission("updater:allow-install"),
            )?;
        }
        app.manage(policy);
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn get_updater_policy(policy: State<'_, UpdaterPolicy>) -> UpdaterPolicy {
    policy.inner().clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_builds_never_receive_install_permissions() {
        let targets: Vec<ReleaseTarget> =
            serde_json::from_str(include_str!("../updater-targets.json")).unwrap();
        for entry in &targets {
            let debug = UpdaterPolicy::resolve(
                true,
                &entry.os,
                &entry.arch,
                Some(&entry.bundle),
                UpdaterChannel::Stable,
                "0.6.16",
            );
            assert_eq!(debug.mode, UpdaterMode::QueryOnly);
            assert_eq!(debug.channel, UpdaterChannel::Stable);
            let installed = UpdaterPolicy::resolve(
                false,
                &entry.os,
                &entry.arch,
                Some(&entry.bundle),
                UpdaterChannel::Stable,
                "0.6.16",
            );
            assert_eq!(installed.mode, UpdaterMode::Installed);
            assert_eq!(installed.target.as_deref(), Some(entry.target.as_str()));
        }
    }

    #[test]
    fn unknown_bundle_is_query_only_and_unsupported_platform_is_unavailable() {
        let policy = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            None,
            UpdaterChannel::Stable,
            "0.6.16",
        );
        assert_eq!(policy.mode, UpdaterMode::QueryOnly);
        assert_eq!(policy.target.as_deref(), Some("windows-x86_64-nsis"));
        let unsupported = UpdaterPolicy::resolve(
            false,
            "windows",
            "aarch64",
            Some("nsis"),
            UpdaterChannel::Stable,
            "0.6.16",
        );
        assert_eq!(unsupported.mode, UpdaterMode::Unavailable);
        assert!(unsupported.target.is_none());
    }

    #[test]
    fn updater_channel_is_derived_only_from_the_compiled_endpoint() {
        let stable = "https://github.com/hamburger-os/TauTerm/releases/latest/download/latest.json"
            .to_string();
        let prerelease =
            "https://github.com/hamburger-os/TauTerm/releases/download/updater-prerelease/prerelease.json"
                .to_string();
        assert_eq!(
            UpdaterChannel::from_endpoints(std::slice::from_ref(&stable)),
            UpdaterChannel::Stable
        );
        assert_eq!(
            UpdaterChannel::from_endpoints(std::slice::from_ref(&prerelease)),
            UpdaterChannel::Prerelease
        );
        assert_eq!(UpdaterChannel::from_endpoints(&[]), UpdaterChannel::Invalid);
        assert_eq!(
            UpdaterChannel::from_endpoints(&["https://example.invalid/latest.json".to_string()]),
            UpdaterChannel::Custom
        );
        // A custom mirror that merely copies the canonical path suffix is still a custom
        // override: only the exact built-in endpoints select a built-in channel.
        assert_eq!(
            UpdaterChannel::from_endpoints(&[
                "https://mirror.example/releases/latest/download/latest.json".to_string()
            ]),
            UpdaterChannel::Custom
        );
        assert_eq!(
            UpdaterChannel::from_endpoints(&[
                "https://mirror.example/releases/download/updater-prerelease/prerelease.json"
                    .to_string()
            ]),
            UpdaterChannel::Custom
        );
        assert_eq!(
            UpdaterChannel::from_endpoints(&[format!("{stable}/")]),
            UpdaterChannel::Stable
        );
        assert!(!UpdaterChannel::from_endpoints(&[" ".into()]).accepts_version("0.7.2"));
        // Multiple endpoints are fallback lists, not an explicit channel choice.
        assert_eq!(
            UpdaterChannel::from_endpoints(&[stable, prerelease]),
            UpdaterChannel::Invalid
        );
    }

    #[test]
    fn channel_version_mismatch_fails_closed() {
        // A stable build compiled with the prerelease endpoint would be offered
        // prerelease updates.
        let stable_build_on_prerelease_channel = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Prerelease,
            "0.6.16",
        );
        assert_eq!(
            stable_build_on_prerelease_channel.mode,
            UpdaterMode::Unavailable
        );
        assert!(stable_build_on_prerelease_channel.target.is_none());

        // A prerelease build compiled with the stable endpoint would silently
        // follow stable latest.json.
        let prerelease_build_on_stable_channel = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Stable,
            "0.7.0-rc.1",
        );
        assert_eq!(
            prerelease_build_on_stable_channel.mode,
            UpdaterMode::Unavailable
        );
        assert!(prerelease_build_on_stable_channel.target.is_none());

        // Correct pairings keep the existing install/query-only behavior.
        let prerelease = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Prerelease,
            "0.7.0-rc.1",
        );
        assert_eq!(prerelease.mode, UpdaterMode::Installed);
        assert_eq!(prerelease.target.as_deref(), Some("windows-x86_64-nsis"));
        assert_eq!(prerelease.channel, UpdaterChannel::Prerelease);
        let debug_prerelease = UpdaterPolicy::resolve(
            true,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Prerelease,
            "0.7.0-rc.1",
        );
        assert_eq!(debug_prerelease.mode, UpdaterMode::QueryOnly);
        let stable = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Stable,
            "0.7.0",
        );
        assert_eq!(stable.mode, UpdaterMode::Installed);
    }

    #[test]
    fn custom_endpoint_overrides_remain_explicit_and_are_not_a_builtin_channel() {
        let custom = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Custom,
            "0.7.0-rc.1",
        );
        assert_eq!(custom.mode, UpdaterMode::Installed);
        assert_eq!(custom.channel, UpdaterChannel::Custom);
    }

    #[test]
    fn policy_serializes_the_active_channel_for_the_diagnostics_bundle() {
        let policy = UpdaterPolicy::resolve(
            false,
            "windows",
            "x86_64",
            Some("nsis"),
            UpdaterChannel::Prerelease,
            "0.7.0-rc.1",
        );
        let value = serde_json::to_value(&policy).unwrap();
        assert_eq!(value["mode"].as_str(), Some("installed"));
        assert_eq!(value["channel"].as_str(), Some("prerelease"));
        assert_eq!(value["target"].as_str(), Some("windows-x86_64-nsis"));
    }

    #[test]
    fn macos_requires_real_bundle_structure_not_the_platform_fallback() {
        let temp = tempfile::tempdir().unwrap();
        for directory in [
            "TauTerm.app/Contents/MacOS",
            "target/release",
            "NotAnApp/Contents/MacOS",
            "TauTerm.app/Contents/MacOS/nested",
            "Misleading.app/FakeContents/MacOS",
        ] {
            let executable = temp.path().join(directory).join("tauterm");
            std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
            std::fs::write(&executable, []).unwrap();
            assert!(!is_app_bundle(&executable));
        }
        let contents = temp.path().join("TauTerm.app/Contents");
        std::fs::write(contents.join("Info.plist"), []).unwrap();
        std::fs::create_dir(contents.join("Resources")).unwrap();
        assert!(is_app_bundle(&contents.join("MacOS/tauterm")));
        assert!(!is_app_bundle(&contents.join("MacOS/nested/tauterm")));
    }
}
