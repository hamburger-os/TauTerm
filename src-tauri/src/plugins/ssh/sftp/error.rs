//! SFTP 错误分类。
//!
//! 语义分类只来自结构化原因：SFTP 协议状态码（`russh_sftp::protocol::StatusCode`）、
//! 本地 `std::io::ErrorKind`、以及服务层在自身能够判定的分支（目标类型不符、冲突、
//! 深度上限、文档格式校验等）。这里绝不解析错误文案；`message` 只是技术上下文，进入
//! `AppError.detail`，不是面向用户的主文案。
//!
//! IPC 边界把 `SftpError` 转成统一 `AppError { code, params, detail }`：`code` 是稳定的
//! `sftp_*` 分类，前端只按 code 取本地化文案。`SftpErrorCode` 本身仍用于响应数据字段
//! （例如 `ResolvedEntry.resolution_error_code`），那是能力结果而不是 IPC 拒绝。

use serde::Serialize;

use crate::app_error::AppError;

/// 前端可判别的 SFTP 错误类别。
///
/// 传输类 code（`NotFound` / `PermissionDenied` / `Conflict` / `Closed` / `Timeout` /
/// `Unsupported` / `InvalidTarget` / `Rejected` / `Loop` 已移除 / `Io` / `Protocol`）也会
/// 出现在 `ResolvedEntry.resolution_error_code` 等响应字段中；文档与本地 I/O 类别只用于
/// 命令/传输错误分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SftpErrorCode {
    /// 目标不存在（协议 `SSH_FX_NO_SUCH_FILE`，或本地 `ErrorKind::NotFound`）。
    NotFound,
    /// 服务端/本地拒绝访问（协议 `SSH_FX_PERMISSION_DENIED`，或 `ErrorKind::PermissionDenied`）。
    PermissionDenied,
    /// 目标已存在且调用方要求不覆盖，或重命名/生成名称冲突。
    Conflict,
    /// SFTP 通道/连接已经不可用，缓存会话必须失效。
    Closed,
    /// 单次请求超时；通道可能仍然存活，但按连接异常处理。
    Timeout,
    /// 服务端不支持该操作（例如缺少某个协议扩展或 sftp 子系统）。
    Unsupported,
    /// 操作要求的对象类型不符（例如对目录调用“仅支持普通文件”的操作）。
    InvalidTarget,
    /// 服务端返回通用 `SSH_FX_FAILURE` / 限流扩展：没有更细的状态码可用，但连接仍然可用。
    Rejected,
    /// 触达安全上限（例如递归深度、可编辑文档大小）。
    LimitExceeded,
    /// 远程文档的编码/换行/BOM 格式不受支持，或文本无法用目标编码表示。
    DocumentUnsupportedFormat,
    /// 远程文档超过可编辑/保存大小上限。
    DocumentTooLarge,
    /// 远程文档未能完整读取，或在未完整加载的情况下请求保存。
    DocumentIncomplete,
    /// 远程文档在读取或提交期间发生变化（并发修改 / 需重新加载）。
    DocumentConflict,
    /// 文档会话绑定的符号链接目标在保存前被重指向。
    DocumentTargetChanged,
    /// 远端传输 I/O 错误；按连接失效处理。
    Io,
    /// 本地文件系统错误（上传/下载管线）；不代表 SFTP 连接失效。
    LocalIo,
    /// 传输被用户取消（上传/下载管线；不是 IPC 命令拒绝）。
    Cancelled,
    /// 协议/数据格式错误。
    Protocol,
}

impl SftpErrorCode {
    /// 稳定的 IPC `AppError.code`（模块前缀 `sftp_`）。
    pub fn app_code(self) -> &'static str {
        match self {
            Self::NotFound => "sftp_not_found",
            Self::PermissionDenied => "sftp_permission_denied",
            Self::Conflict => "sftp_conflict",
            Self::Closed => "sftp_closed",
            Self::Timeout => "sftp_timeout",
            Self::Unsupported => "sftp_unsupported",
            Self::InvalidTarget => "sftp_invalid_target",
            Self::Rejected => "sftp_rejected",
            Self::LimitExceeded => "sftp_limit_exceeded",
            Self::DocumentUnsupportedFormat => "sftp_document_unsupported_format",
            Self::DocumentTooLarge => "sftp_document_too_large",
            Self::DocumentIncomplete => "sftp_document_incomplete",
            Self::DocumentConflict => "sftp_document_conflict",
            Self::DocumentTargetChanged => "sftp_document_target_changed",
            Self::Io => "sftp_io",
            Self::LocalIo => "sftp_local_io",
            Self::Cancelled => "sftp_cancelled",
            Self::Protocol => "sftp_protocol",
        }
    }
}

/// SFTP 错误：`code` 是程序判断依据，`message` 是技术上下文（进入 `AppError.detail`）。
#[derive(Debug, Clone, Serialize)]
pub struct SftpError {
    pub code: SftpErrorCode,
    pub message: String,
}

impl SftpError {
    pub fn new(code: SftpErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn closed(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::Closed, message)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::Unsupported, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::Io, message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::Conflict, message)
    }

    pub fn invalid_target(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::InvalidTarget, message)
    }

    pub fn limit_exceeded(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::LimitExceeded, message)
    }

    pub fn document_unsupported_format(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::DocumentUnsupportedFormat, message)
    }

    pub fn document_too_large(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::DocumentTooLarge, message)
    }

    pub fn document_incomplete(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::DocumentIncomplete, message)
    }

    pub fn document_conflict(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::DocumentConflict, message)
    }

    pub fn document_target_changed(message: impl Into<String>) -> Self {
        Self::new(SftpErrorCode::DocumentTargetChanged, message)
    }

    /// 该错误是否意味着缓存的 SFTP 会话已经不可用、必须重建。
    ///
    /// `Io` 是远端传输层 I/O 错误，SFTP 通道上出现它几乎等价于通道断开；重建会话
    /// 比继续在坏通道上重试更可靠。本地文件错误（`LocalIo`）与服务端拒绝（`Rejected`）
    /// 不代表连接失效，不能借机丢弃仍可用的会话。
    pub fn is_connection_lost(&self) -> bool {
        matches!(
            self.code,
            SftpErrorCode::Closed | SftpErrorCode::Timeout | SftpErrorCode::Io
        )
    }

    /// 替换技术上下文（错误类别不变）。
    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.message = message.into();
        self
    }

    /// 在技术上下文前补充操作说明，保留已有的底层原因。
    pub fn with_context(mut self, context: impl std::fmt::Display) -> Self {
        self.message = format!("{context}: {}", self.message);
        self
    }

    /// 把 russh-sftp 客户端错误按协议状态码映射为可判别 code。
    ///
    /// 通用 `Failure` 在 SFTP v3 中没有更细的状态码（例如服务端把 ELOOP 混在 `Failure`
    /// 里），因此只能归为 `Rejected`；这里不再用 `error_message` 文案反推类别。
    pub fn from_client(error: &russh_sftp::client::error::Error) -> Self {
        use russh_sftp::client::error::Error as ClientError;
        use russh_sftp::protocol::StatusCode;

        match error {
            ClientError::Status(status) => match status.status_code {
                StatusCode::NoSuchFile => {
                    Self::new(SftpErrorCode::NotFound, status.error_message.clone())
                }
                StatusCode::PermissionDenied => Self::new(
                    SftpErrorCode::PermissionDenied,
                    status.error_message.clone(),
                ),
                StatusCode::NoConnection | StatusCode::ConnectionLost => {
                    Self::closed(status.error_message.clone())
                }
                StatusCode::OpUnsupported => {
                    Self::new(SftpErrorCode::Unsupported, status.error_message.clone())
                }
                StatusCode::BadMessage => {
                    Self::new(SftpErrorCode::Protocol, status.error_message.clone())
                }
                StatusCode::Failure => {
                    Self::new(SftpErrorCode::Rejected, status.error_message.clone())
                }
                StatusCode::Ok | StatusCode::Eof => Self::new(
                    SftpErrorCode::Protocol,
                    format!(
                        "unexpected SFTP status on error path: {:?}",
                        status.status_code
                    ),
                ),
            },
            ClientError::Timeout => Self::new(SftpErrorCode::Timeout, "SFTP 请求超时"),
            ClientError::IO(message) => Self::new(SftpErrorCode::Io, message.clone()),
            ClientError::Limited(message) => Self::new(SftpErrorCode::Rejected, message.clone()),
            ClientError::UnexpectedPacket => {
                Self::new(SftpErrorCode::Protocol, "SFTP 服务端返回了意外的数据包")
            }
            ClientError::UnexpectedBehavior(message) => {
                Self::new(SftpErrorCode::Protocol, message.clone())
            }
        }
    }

    /// 把本地文件系统错误按 `io::ErrorKind` 分类。
    ///
    /// `NotFound` / `PermissionDenied` 保留明确语义；其余按本地 I/O 处理，绝不触发
    /// 远端 SFTP 会话失效。
    pub fn from_io(error: &std::io::Error, context: impl std::fmt::Display) -> Self {
        let code = match error.kind() {
            std::io::ErrorKind::NotFound => SftpErrorCode::NotFound,
            std::io::ErrorKind::PermissionDenied => SftpErrorCode::PermissionDenied,
            _ => SftpErrorCode::LocalIo,
        };
        Self::new(code, format!("{context}: {error}"))
    }
}

impl std::fmt::Display for SftpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for SftpError {}

impl From<SftpError> for AppError {
    fn from(error: SftpError) -> Self {
        AppError::new(error.code.app_code(), error.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::client::error::Error as ClientError;
    use russh_sftp::protocol::{Status, StatusCode};

    fn status(code: StatusCode, message: &str) -> ClientError {
        ClientError::Status(Status {
            id: 0,
            status_code: code,
            error_message: message.to_string(),
            language_tag: String::new(),
        })
    }

    #[test]
    fn closed_timeout_io_force_session_rebuild() {
        assert!(SftpError::closed("x").is_connection_lost());
        assert!(SftpError::new(SftpErrorCode::Timeout, "x").is_connection_lost());
        assert!(SftpError::io("x").is_connection_lost());
        assert!(!SftpError::new(SftpErrorCode::NotFound, "x").is_connection_lost());
        assert!(!SftpError::new(SftpErrorCode::PermissionDenied, "x").is_connection_lost());
        assert!(!SftpError::conflict("x").is_connection_lost());
        // 服务端拒绝与本地 I/O 都不代表 SFTP 通道失效。
        assert!(!SftpError::new(SftpErrorCode::Rejected, "x").is_connection_lost());
        assert!(!SftpError::new(SftpErrorCode::LocalIo, "x").is_connection_lost());
    }

    #[test]
    fn protocol_status_codes_map_without_reading_message_text() {
        // 文本刻意与状态码相反：分类必须只看状态码。
        assert_eq!(
            SftpError::from_client(&status(StatusCode::NoSuchFile, "Permission denied")).code,
            SftpErrorCode::NotFound
        );
        assert_eq!(
            SftpError::from_client(&status(StatusCode::PermissionDenied, "No such file")).code,
            SftpErrorCode::PermissionDenied
        );
        assert_eq!(
            SftpError::from_client(&status(StatusCode::ConnectionLost, "x")).code,
            SftpErrorCode::Closed
        );
        assert_eq!(
            SftpError::from_client(&status(StatusCode::NoConnection, "x")).code,
            SftpErrorCode::Closed
        );
        assert_eq!(
            SftpError::from_client(&status(StatusCode::OpUnsupported, "x")).code,
            SftpErrorCode::Unsupported
        );
        assert_eq!(
            SftpError::from_client(&status(StatusCode::BadMessage, "x")).code,
            SftpErrorCode::Protocol
        );
        assert_eq!(
            SftpError::from_client(&ClientError::Timeout).code,
            SftpErrorCode::Timeout
        );
        assert_eq!(
            SftpError::from_client(&ClientError::IO("reset".into())).code,
            SftpErrorCode::Io
        );
        assert_eq!(
            SftpError::from_client(&ClientError::UnexpectedPacket).code,
            SftpErrorCode::Protocol
        );
    }

    #[test]
    fn generic_failure_is_rejected_not_text_classified() {
        // SFTP v3 把 ELOOP / 条件错误都塞进通用 Failure；不再按服务端文案猜测类别。
        for text in [
            "Too many levels of symbolic links",
            "No such file",
            "Permission denied",
            "远端文件已存在",
        ] {
            let error = SftpError::from_client(&status(StatusCode::Failure, text));
            assert_eq!(error.code, SftpErrorCode::Rejected, "text={text}");
            assert_eq!(error.message, text);
        }
    }

    #[test]
    fn local_io_error_kind_is_classified_structurally() {
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        assert_eq!(
            SftpError::from_io(&denied, "打开本地文件失败").code,
            SftpErrorCode::PermissionDenied
        );
        let missing = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        assert_eq!(
            SftpError::from_io(&missing, "打开本地文件失败").code,
            SftpErrorCode::NotFound
        );
        let disk_full = std::io::Error::other("disk full");
        let local = SftpError::from_io(&disk_full, "写入本地临时文件失败");
        assert_eq!(local.code, SftpErrorCode::LocalIo);
        assert!(!local.is_connection_lost());
        assert!(local.message.contains("disk full"));
    }

    #[test]
    fn sftp_errors_map_to_stable_app_error_codes_with_technical_detail() {
        let cases = [
            (SftpErrorCode::NotFound, "sftp_not_found"),
            (SftpErrorCode::PermissionDenied, "sftp_permission_denied"),
            (SftpErrorCode::Conflict, "sftp_conflict"),
            (SftpErrorCode::Closed, "sftp_closed"),
            (SftpErrorCode::Timeout, "sftp_timeout"),
            (SftpErrorCode::Unsupported, "sftp_unsupported"),
            (SftpErrorCode::InvalidTarget, "sftp_invalid_target"),
            (SftpErrorCode::Rejected, "sftp_rejected"),
            (SftpErrorCode::LimitExceeded, "sftp_limit_exceeded"),
            (
                SftpErrorCode::DocumentUnsupportedFormat,
                "sftp_document_unsupported_format",
            ),
            (SftpErrorCode::DocumentTooLarge, "sftp_document_too_large"),
            (
                SftpErrorCode::DocumentIncomplete,
                "sftp_document_incomplete",
            ),
            (SftpErrorCode::DocumentConflict, "sftp_document_conflict"),
            (
                SftpErrorCode::DocumentTargetChanged,
                "sftp_document_target_changed",
            ),
            (SftpErrorCode::Io, "sftp_io"),
            (SftpErrorCode::LocalIo, "sftp_local_io"),
            (SftpErrorCode::Cancelled, "sftp_cancelled"),
            (SftpErrorCode::Protocol, "sftp_protocol"),
        ];
        for (code, expected) in cases {
            let error: AppError = SftpError::new(code, "technical detail").into();
            assert_eq!(error.code, expected);
            assert_eq!(error.detail, "technical detail");
            assert!(error.params.is_empty());
        }
    }

    #[test]
    fn with_context_keeps_the_classified_code_and_original_detail() {
        let error = SftpError::from_client(&status(StatusCode::NoSuchFile, "server text"))
            .with_context("读取目录 '/x' 失败");
        assert_eq!(error.code, SftpErrorCode::NotFound);
        assert_eq!(error.message, "读取目录 '/x' 失败: server text");
    }

    #[test]
    fn response_resolution_code_stays_a_bare_snake_case_category() {
        assert_eq!(
            serde_json::to_value(SftpErrorCode::NotFound).unwrap(),
            "not_found"
        );
        assert_eq!(
            serde_json::to_value(SftpErrorCode::Rejected).unwrap(),
            "rejected"
        );
    }
}
