//! Build identity and data-root isolation.
//!
//! Development and E2E builds must never touch production user data. This module is the single
//! owner of:
//!
//! - which Tauri application identifier each build mode accepts;
//! - the vault, crash and keyring locations derived from that identifier;
//! - the fail-closed fallback used when the runtime identifier is not accepted.
//!
//! The identifier is read from the runtime Tauri context (`tauri::generate_context!().config()
//! .identifier`) at the start of `run()`, before `crash_diagnostics::install()` and before
//! `CredentialStore::new()`. Validation is fail-closed: a debug build accepts only
//! `com.tauterm.desktop.dev` and `com.tauterm.e2e`; a release build accepts only
//! `com.tauterm.desktop`. A rejected identifier redirects vault, crash and keyring data to a
//! unique temporary root (`%TEMP%/TauTerm-rejected-<pid>`) and records a Fatal `identity`
//! startup item, so startup aborts instead of ever falling back to production roots.
//!
//! Production locations are unchanged:
//!
//! - vault: `ProjectDirs::from("com", "TauTerm", "TauTerm").data_local_dir()`
//! - crash: `BaseDirs::data_local_dir()/TauTerm/crash`
//! - keyring service: `com.tauterm.desktop.credentials`
//!
//! Accepted non-production identifiers use `BaseDirs::data_local_dir()/identifier` as their root
//! (vault = root, crash = root/crash) and `<identifier>.credentials` as the keyring service.
//!
//! `classify` and `select_roots` are pure functions with an explicit `debug` flag, so both build
//! modes and all four root classes are unit-testable without touching the real user profile.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Identifier of the shipped application (`src-tauri/tauri.conf.json`).
pub const PRODUCTION_IDENTIFIER: &str = "com.tauterm.desktop";
/// Identifier of the automatic development configuration (`src-tauri/tauri.dev.conf.json`).
pub const DEVELOPMENT_IDENTIFIER: &str = "com.tauterm.desktop.dev";
/// Identifier of the isolated E2E configuration (`tests/e2e/tauri.conf.json`).
pub const E2E_IDENTIFIER: &str = "com.tauterm.e2e";

const REJECTED_ROOT_PREFIX: &str = "TauTerm-rejected-";

/// Which kind of data root an identifier selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityKind {
    /// Shipped release build; production locations are preserved.
    Production,
    /// Debug build using `com.tauterm.desktop.dev`.
    Development,
    /// Debug/E2E build using `com.tauterm.e2e`.
    E2e,
    /// Identifier not accepted for the current build mode; start-up must abort.
    Rejected,
}

/// Pure identifier validation rule.
///
/// `debug` is passed explicitly instead of reading `cfg!(debug_assertions)` so unit tests cover
/// both build modes. Unknown or empty identifiers are rejected in both modes.
pub fn classify(identifier: &str, debug: bool) -> IdentityKind {
    if debug {
        match identifier {
            DEVELOPMENT_IDENTIFIER => IdentityKind::Development,
            E2E_IDENTIFIER => IdentityKind::E2e,
            _ => IdentityKind::Rejected,
        }
    } else if identifier == PRODUCTION_IDENTIFIER {
        IdentityKind::Production
    } else {
        IdentityKind::Rejected
    }
}

/// Identifiers accepted for the given build mode, in diagnostics order.
pub fn accepted_identifiers(debug: bool) -> &'static [&'static str] {
    if debug {
        &[DEVELOPMENT_IDENTIFIER, E2E_IDENTIFIER]
    } else {
        &[PRODUCTION_IDENTIFIER]
    }
}

/// Inputs to root selection.
///
/// Every field is supplied by the caller so `select_roots` stays pure: tests pass temporary
/// directories and never read the real user profile.
#[derive(Debug, Clone, Copy)]
pub struct RootContext<'a> {
    /// `directories::BaseDirs::data_local_dir()`.
    pub base_data_local_dir: Option<&'a Path>,
    /// `directories::ProjectDirs::from("com", "TauTerm", "TauTerm").data_local_dir()`.
    pub project_data_local_dir: Option<&'a Path>,
    /// Process temporary directory (`std::env::temp_dir()`).
    pub temp_dir: &'a Path,
    /// Current process id; scopes every temporary root.
    pub pid: u32,
}

/// Vault, crash and keyring locations selected for an identifier.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataRoots {
    pub kind: IdentityKind,
    pub vault_dir: PathBuf,
    pub crash_dir: PathBuf,
    pub keyring_service: String,
}

/// Pure root selection for the production, development, E2E and rejected classes.
///
/// - Production keeps the historical locations: the vault under `ProjectDirs`, crash artifacts
///   under `BaseDirs/TauTerm/crash`, and the existing keyring service.
/// - Dev/E2E get one identifier-scoped root under `BaseDirs` (vault = root, crash = root/crash)
///   and an identifier-scoped keyring service.
/// - A rejected identity never falls back to any production location: vault and crash live under
///   a unique `temp/TauTerm-rejected-<pid>` root and the keyring service is likewise PID-scoped.
pub fn select_roots(identifier: &str, debug: bool, context: &RootContext<'_>) -> DataRoots {
    let kind = classify(identifier, debug);
    match kind {
        IdentityKind::Production => {
            let vault_dir = context
                .project_data_local_dir
                .map(Path::to_path_buf)
                .unwrap_or_else(|| {
                    context
                        .temp_dir
                        .join(format!("TauTerm-vault-{}", context.pid))
                });
            let crash_dir = context
                .base_data_local_dir
                .map(|dir| dir.join("TauTerm").join("crash"))
                .unwrap_or_else(|| {
                    context
                        .temp_dir
                        .join(format!("TauTerm-crash-{}", context.pid))
                });
            DataRoots {
                kind,
                vault_dir,
                crash_dir,
                keyring_service: format!("{PRODUCTION_IDENTIFIER}.credentials"),
            }
        }
        IdentityKind::Development | IdentityKind::E2e => {
            let root = context
                .base_data_local_dir
                .map(|dir| dir.join(identifier))
                .unwrap_or_else(|| {
                    context
                        .temp_dir
                        .join(format!("TauTerm-{identifier}-{}", context.pid))
                });
            DataRoots {
                kind,
                vault_dir: root.clone(),
                crash_dir: root.join("crash"),
                keyring_service: format!("{identifier}.credentials"),
            }
        }
        IdentityKind::Rejected => {
            let root = context
                .temp_dir
                .join(format!("{REJECTED_ROOT_PREFIX}{}", context.pid));
            DataRoots {
                kind,
                vault_dir: root.clone(),
                crash_dir: root.join("crash"),
                keyring_service: format!("{REJECTED_ROOT_PREFIX}{}.credentials", context.pid),
            }
        }
    }
}

/// Runtime identity resolved once per process.
#[derive(Debug, Clone)]
pub struct AppIdentity {
    pub identifier: String,
    pub debug: bool,
    pub kind: IdentityKind,
    pub vault_dir: PathBuf,
    pub crash_dir: PathBuf,
    pub keyring_service: String,
}

impl AppIdentity {
    /// Fatal startup health detail for a rejected identifier, or `None` when accepted.
    pub fn rejection_detail(&self) -> Option<String> {
        if self.kind != IdentityKind::Rejected {
            return None;
        }
        let hint = if self.debug {
            "start the application through `npm run tauri dev` or the E2E configuration"
        } else {
            "rebuild with the production Tauri configuration"
        };
        Some(format!(
            "application identifier '{}' is not accepted by a {} build (accepted: {}); \
             vault, crash and keyring data were isolated under {} and TauTerm will not start; {hint}",
            self.identifier,
            if self.debug { "debug" } else { "release" },
            accepted_identifiers(self.debug).join(", "),
            self.vault_dir.display()
        ))
    }
}

/// Resolve the full runtime identity from the real platform directories.
fn resolve(identifier: &str, debug: bool, pid: u32) -> AppIdentity {
    let base_dirs = directories::BaseDirs::new();
    let project_dirs = directories::ProjectDirs::from("com", "TauTerm", "TauTerm");
    let temp_dir = std::env::temp_dir();
    let context = RootContext {
        base_data_local_dir: base_dirs.as_ref().map(|dirs| dirs.data_local_dir()),
        project_data_local_dir: project_dirs.as_ref().map(|dirs| dirs.data_local_dir()),
        temp_dir: &temp_dir,
        pid,
    };
    let roots = select_roots(identifier, debug, &context);
    AppIdentity {
        identifier: identifier.to_owned(),
        debug,
        kind: roots.kind,
        vault_dir: roots.vault_dir,
        crash_dir: roots.crash_dir,
        keyring_service: roots.keyring_service,
    }
}

static RUNTIME_IDENTITY: OnceLock<AppIdentity> = OnceLock::new();

/// Resolve and publish the process-wide runtime identity from the identifier compiled into the
/// Tauri context.
///
/// Must run before `crash_diagnostics::install()` and before `CredentialStore::new()`. The first
/// call wins; the application calls this exactly once at the start of `run()`.
pub fn initialize(identifier: &str) -> &'static AppIdentity {
    RUNTIME_IDENTITY.get_or_init(|| resolve(identifier, cfg!(debug_assertions), std::process::id()))
}

/// The process-wide identity, if `initialize` has run.
pub fn current() -> Option<&'static AppIdentity> {
    RUNTIME_IDENTITY.get()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn select(identifier: &str, debug: bool, pid: u32) -> DataRoots {
        let context = RootContext {
            base_data_local_dir: Some(Path::new("base")),
            project_data_local_dir: Some(Path::new("project")),
            temp_dir: Path::new("temp"),
            pid,
        };
        select_roots(identifier, debug, &context)
    }

    fn identity(kind: IdentityKind, identifier: &str, debug: bool) -> AppIdentity {
        AppIdentity {
            identifier: identifier.to_owned(),
            debug,
            kind,
            vault_dir: PathBuf::from("temp").join("TauTerm-rejected-9"),
            crash_dir: PathBuf::from("temp")
                .join("TauTerm-rejected-9")
                .join("crash"),
            keyring_service: "TauTerm-rejected-9.credentials".to_owned(),
        }
    }

    #[test]
    fn debug_build_accepts_only_the_dev_and_e2e_identifiers() {
        assert_eq!(
            classify(DEVELOPMENT_IDENTIFIER, true),
            IdentityKind::Development
        );
        assert_eq!(classify(E2E_IDENTIFIER, true), IdentityKind::E2e);
        assert_eq!(
            classify(PRODUCTION_IDENTIFIER, true),
            IdentityKind::Rejected
        );
        assert_eq!(classify("com.example.other", true), IdentityKind::Rejected);
        assert_eq!(classify("", true), IdentityKind::Rejected);
    }

    #[test]
    fn release_build_accepts_only_the_production_identifier() {
        assert_eq!(
            classify(PRODUCTION_IDENTIFIER, false),
            IdentityKind::Production
        );
        assert_eq!(
            classify(DEVELOPMENT_IDENTIFIER, false),
            IdentityKind::Rejected
        );
        assert_eq!(classify(E2E_IDENTIFIER, false), IdentityKind::Rejected);
        assert_eq!(classify("com.example.other", false), IdentityKind::Rejected);
        assert_eq!(classify("", false), IdentityKind::Rejected);
    }

    #[test]
    fn production_roots_keep_the_existing_vault_crash_and_keyring_locations() {
        let roots = select(PRODUCTION_IDENTIFIER, false, 4242);
        assert_eq!(roots.kind, IdentityKind::Production);
        assert_eq!(roots.vault_dir, PathBuf::from("project"));
        assert_eq!(
            roots.crash_dir,
            PathBuf::from("base").join("TauTerm").join("crash")
        );
        assert_eq!(roots.keyring_service, "com.tauterm.desktop.credentials");
    }

    #[test]
    fn dev_and_e2e_roots_are_identifier_scoped() {
        for (identifier, expected_kind) in [
            (DEVELOPMENT_IDENTIFIER, IdentityKind::Development),
            (E2E_IDENTIFIER, IdentityKind::E2e),
        ] {
            let roots = select(identifier, true, 4242);
            assert_eq!(roots.kind, expected_kind);
            let expected_root = PathBuf::from("base").join(identifier);
            assert_eq!(roots.vault_dir, expected_root);
            assert_eq!(roots.crash_dir, expected_root.join("crash"));
            assert_eq!(roots.keyring_service, format!("{identifier}.credentials"));
            assert_ne!(roots.vault_dir, PathBuf::from("project"));
            assert_ne!(roots.keyring_service, "com.tauterm.desktop.credentials");
        }
    }

    #[test]
    fn rejected_identity_uses_a_unique_temp_root_and_never_production_paths() {
        let roots = select(PRODUCTION_IDENTIFIER, true, 4242);
        assert_eq!(roots.kind, IdentityKind::Rejected);
        let expected_root = PathBuf::from("temp").join("TauTerm-rejected-4242");
        assert_eq!(roots.vault_dir, expected_root);
        assert_eq!(roots.crash_dir, expected_root.join("crash"));
        assert_eq!(roots.keyring_service, "TauTerm-rejected-4242.credentials");
        assert_ne!(roots.keyring_service, "com.tauterm.desktop.credentials");
        assert_ne!(roots.vault_dir, PathBuf::from("project"));
        assert!(!roots.crash_dir.starts_with(Path::new("base")));

        let other_pid = select(PRODUCTION_IDENTIFIER, true, 4343);
        assert_ne!(roots.vault_dir, other_pid.vault_dir);
        assert_ne!(roots.crash_dir, other_pid.crash_dir);
        assert_ne!(roots.keyring_service, other_pid.keyring_service);
    }

    #[test]
    fn release_build_with_a_dev_identifier_is_rejected_without_production_roots() {
        let roots = select(DEVELOPMENT_IDENTIFIER, false, 7);
        assert_eq!(roots.kind, IdentityKind::Rejected);
        assert_eq!(
            roots.vault_dir,
            PathBuf::from("temp").join("TauTerm-rejected-7")
        );
        assert_eq!(roots.keyring_service, "TauTerm-rejected-7.credentials");
    }

    #[test]
    fn unavailable_user_directories_fall_back_to_process_scoped_temp_paths() {
        let context = RootContext {
            base_data_local_dir: None,
            project_data_local_dir: None,
            temp_dir: Path::new("temp"),
            pid: 99,
        };
        let production = select_roots(PRODUCTION_IDENTIFIER, false, &context);
        assert_eq!(
            production.vault_dir,
            PathBuf::from("temp").join("TauTerm-vault-99")
        );
        assert_eq!(
            production.crash_dir,
            PathBuf::from("temp").join("TauTerm-crash-99")
        );
        let development = select_roots(DEVELOPMENT_IDENTIFIER, true, &context);
        assert_eq!(
            development.vault_dir,
            PathBuf::from("temp").join("TauTerm-com.tauterm.desktop.dev-99")
        );
        assert_eq!(
            development.crash_dir,
            PathBuf::from("temp")
                .join("TauTerm-com.tauterm.desktop.dev-99")
                .join("crash")
        );
    }

    #[test]
    fn rejection_detail_names_the_accepted_identifiers_and_isolated_root() {
        let rejected = identity(IdentityKind::Rejected, PRODUCTION_IDENTIFIER, true);
        let detail = rejected
            .rejection_detail()
            .expect("rejected identity must explain itself");
        assert!(detail.contains(PRODUCTION_IDENTIFIER));
        assert!(detail.contains(DEVELOPMENT_IDENTIFIER));
        assert!(detail.contains(E2E_IDENTIFIER));
        assert!(detail.contains("TauTerm-rejected-9"));

        let release = identity(IdentityKind::Rejected, DEVELOPMENT_IDENTIFIER, false);
        let detail = release
            .rejection_detail()
            .expect("release build with dev identifier must explain itself");
        assert!(detail.contains("release build"));
        assert!(detail.contains(PRODUCTION_IDENTIFIER));
        assert!(!detail.contains(E2E_IDENTIFIER));

        assert!(
            identity(IdentityKind::Production, PRODUCTION_IDENTIFIER, false)
                .rejection_detail()
                .is_none()
        );
        assert!(
            identity(IdentityKind::Development, DEVELOPMENT_IDENTIFIER, true)
                .rejection_detail()
                .is_none()
        );
        assert!(identity(IdentityKind::E2e, E2E_IDENTIFIER, true)
            .rejection_detail()
            .is_none());
    }

    #[test]
    fn runtime_resolves_identity_before_crash_and_credential_roots() {
        let source = include_str!("lib.rs");
        let context = source
            .find("tauri::generate_context!()")
            .expect("run() must read the Tauri context");
        let initialize = source
            .find("app_identity::initialize(")
            .expect("run() must resolve the application identity");
        let crash = source
            .find("crash_diagnostics::install()")
            .expect("run() must install crash diagnostics");
        let credentials = source
            .find("CredentialStore::new()")
            .expect("run() must construct the credential store");
        assert!(
            context < initialize,
            "the Tauri context identifier must feed app_identity::initialize"
        );
        assert!(
            initialize < crash,
            "identity must be resolved before crash_diagnostics::install"
        );
        assert!(
            initialize < credentials,
            "identity must be resolved before CredentialStore::new"
        );
        assert!(
            source.contains("\"identity\""),
            "setup must record the Fatal `identity` startup health item"
        );
    }

    #[test]
    fn shipped_configs_select_the_identifier_expected_for_their_build_mode() {
        let read = |source: &str| -> serde_json::Value {
            serde_json::from_str(source).expect("Tauri configuration must be valid JSON")
        };
        let production = read(include_str!("../tauri.conf.json"));
        let development = read(include_str!("../tauri.dev.conf.json"));
        let e2e = read(include_str!("../../tests/e2e/tauri.conf.json"));

        let production_id = production["identifier"]
            .as_str()
            .expect("production config must declare an identifier");
        assert_eq!(production_id, PRODUCTION_IDENTIFIER);
        assert_eq!(classify(production_id, false), IdentityKind::Production);
        assert_eq!(classify(production_id, true), IdentityKind::Rejected);

        let development_id = development["identifier"]
            .as_str()
            .expect("dev config must declare an identifier");
        assert_eq!(development_id, DEVELOPMENT_IDENTIFIER);
        assert_eq!(classify(development_id, true), IdentityKind::Development);
        assert_eq!(classify(development_id, false), IdentityKind::Rejected);
        assert_eq!(
            development["bundle"]["createUpdaterArtifacts"],
            serde_json::Value::Bool(false),
            "dev config must keep updater artifacts disabled"
        );

        let e2e_id = e2e["identifier"]
            .as_str()
            .expect("E2E config must declare an identifier");
        assert_eq!(e2e_id, E2E_IDENTIFIER);
        assert_eq!(classify(e2e_id, true), IdentityKind::E2e);
        assert_eq!(classify(e2e_id, false), IdentityKind::Rejected);
    }
}
