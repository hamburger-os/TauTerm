//! Local Shell failure classification.
//!
//! `code` is the stable IPC error code owned by the Local Shell plugin; the user-facing sentence
//! lives in the frontend i18n catalog. `detail` is technical context for logs and tooltips only.
//! The elevated helper/policy layers keep their own typed reasons and convert to this type at the
//! boundary where a command or session operation fails.

use crate::app_error::AppError;
use crate::session::SessionError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocalShellError {
    pub(crate) code: &'static str,
    pub(crate) detail: String,
}

impl LocalShellError {
    pub(crate) fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }

    pub(crate) fn into_app_error(self) -> AppError {
        AppError::new(self.code, self.detail)
    }

    /// Carry the stable code across the `SessionChannelFactory`/`ProtocolAdapter` contract, whose
    /// trait methods can only return [`SessionError`]. `session_error_to_app_error` unwraps the
    /// embedded [`AppError`] unchanged, so `open_channel` sees the original code.
    pub(crate) fn into_session_error(self) -> SessionError {
        SessionError::Io(crate::plugin_application::session_io_error(
            self.into_app_error(),
        ))
    }
}

impl std::fmt::Display for LocalShellError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}

impl std::error::Error for LocalShellError {}

impl From<LocalShellError> for AppError {
    fn from(error: LocalShellError) -> Self {
        error.into_app_error()
    }
}
