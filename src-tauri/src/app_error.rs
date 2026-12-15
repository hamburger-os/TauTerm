//! The single IPC error envelope.
//!
//! Tauri commands return `Result<T, AppError>`. `code` is stable and language-independent — the
//! UI maps it to localized text. `detail` is technical context for logs and diagnostics and is
//! never presented as the primary message.
//!
//! Migration note: `From<String>` exists so a command that still returns a bare string can be
//! adopted without rewriting its internals; it reports `unknown`. Commands should assign a
//! specific code at the site that knows what failed.

use serde::Serialize;

/// The command failed for a reason the caller should not see as a raw message.
pub const UNKNOWN: &str = "unknown";
/// A bug in TauTerm (poisoned lock, worker task panicked, serialization failure).
pub const INTERNAL: &str = "internal";
/// The operating system refused the operation (permissions, UAC).
pub const PERMISSION_DENIED: &str = "permission_denied";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: &'static str,
    pub detail: String,
}

impl AppError {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    pub fn internal(detail: impl Into<String>) -> Self {
        Self::new(INTERNAL, detail)
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "[{}] {}", self.code, self.detail)
    }
}

impl std::error::Error for AppError {}

impl From<String> for AppError {
    fn from(detail: String) -> Self {
        Self::new(UNKNOWN, detail)
    }
}

impl From<&str> for AppError {
    fn from(detail: &str) -> Self {
        Self::new(UNKNOWN, detail.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        let code = match error.kind() {
            std::io::ErrorKind::PermissionDenied => PERMISSION_DENIED,
            _ => UNKNOWN,
        };
        Self::new(code, error.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(error: serde_json::Error) -> Self {
        Self::internal(format!("serialization failed: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_errors_keep_their_detail_and_report_unknown() {
        let error: AppError = "driver not ready".to_string().into();
        assert_eq!(error.code, UNKNOWN);
        assert_eq!(error.detail, "driver not ready");
    }

    #[test]
    fn the_wire_shape_is_code_plus_detail() {
        let value =
            serde_json::to_value(AppError::new("vport_install_failed", "exit code 5")).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "code": "vport_install_failed", "detail": "exit code 5" })
        );
    }

    #[test]
    fn permission_errors_are_classified() {
        let error: AppError =
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied").into();
        assert_eq!(error.code, PERMISSION_DENIED);
    }
}
