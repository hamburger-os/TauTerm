use serde::{Deserialize, Serialize};

use crate::app_error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RttErrorCode {
    ProbeNotFound,
    ProbeAmbiguous,
    ProbeBusy,
    ProbePermissionDenied,
    TargetNotFound,
    TargetAttachFailed,
    UnsupportedWireProtocol,
    CoreNotFound,
    FirmwareFileUnavailable,
    FirmwareArtifactInvalid,
    RttNotInitialized,
    RttControlBlockNotFound,
    RttMultipleControlBlocks,
    RttInvalidControlBlock,
    RttChannelNotFound,
    RttWriteFailed,
    RttWriteQueueFull,
    RttWriteTimeout,
    JlinkServerUnavailable,
    JlinkChannelConfigFailed,
    TargetDisconnected,
    ProbeDisconnected,
    SchedulerBusy,
    OperationTimeout,
    OperationOutcomeUnknown,
    InvalidConfig,
    BackendFault,
    Cancelled,
    /// RTT 会话未连接、运行时已释放或 worker 已停止。
    RttSessionUnavailable,
    /// 建立 RTT 会话的编排阶段失败（创建会话、启动 worker 任务）。
    RttOpenFailed,
    /// 单次写入数据不是有效 Base64 或超过大小上限。
    RttInvalidWriteData,
    /// SystemView 控制命令无法解析。
    RttInvalidControlCommand,
}

impl RttErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProbeNotFound => "probe_not_found",
            Self::ProbeAmbiguous => "probe_ambiguous",
            Self::ProbeBusy => "probe_busy",
            Self::ProbePermissionDenied => "probe_permission_denied",
            Self::TargetNotFound => "target_not_found",
            Self::TargetAttachFailed => "target_attach_failed",
            Self::UnsupportedWireProtocol => "unsupported_wire_protocol",
            Self::CoreNotFound => "core_not_found",
            Self::FirmwareFileUnavailable => "firmware_file_unavailable",
            Self::FirmwareArtifactInvalid => "firmware_artifact_invalid",
            Self::RttNotInitialized => "rtt_not_initialized",
            Self::RttControlBlockNotFound => "rtt_control_block_not_found",
            Self::RttMultipleControlBlocks => "rtt_multiple_control_blocks",
            Self::RttInvalidControlBlock => "rtt_invalid_control_block",
            Self::RttChannelNotFound => "rtt_channel_not_found",
            Self::RttWriteFailed => "rtt_write_failed",
            Self::RttWriteQueueFull => "rtt_write_queue_full",
            Self::RttWriteTimeout => "rtt_write_timeout",
            Self::JlinkServerUnavailable => "jlink_server_unavailable",
            Self::JlinkChannelConfigFailed => "jlink_channel_config_failed",
            Self::TargetDisconnected => "target_disconnected",
            Self::ProbeDisconnected => "probe_disconnected",
            Self::SchedulerBusy => "scheduler_busy",
            Self::OperationTimeout => "operation_timeout",
            Self::OperationOutcomeUnknown => "operation_outcome_unknown",
            Self::InvalidConfig => "invalid_config",
            Self::BackendFault => "backend_fault",
            Self::Cancelled => "cancelled",
            Self::RttSessionUnavailable => "rtt_session_unavailable",
            Self::RttOpenFailed => "rtt_open_failed",
            Self::RttInvalidWriteData => "rtt_invalid_write_data",
            Self::RttInvalidControlCommand => "rtt_invalid_control_command",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, thiserror::Error)]
#[error("{message}")]
pub struct RttError {
    pub code: RttErrorCode,
    pub message: String,
}

impl RttError {
    pub fn new(code: RttErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid_config(message: impl Into<String>) -> Self {
        Self::new(RttErrorCode::InvalidConfig, message)
    }

    pub fn backend(message: impl Into<String>) -> Self {
        Self::new(RttErrorCode::BackendFault, message)
    }

    pub fn is_transient_runtime_pressure(&self) -> bool {
        matches!(
            self.code,
            RttErrorCode::SchedulerBusy | RttErrorCode::OperationTimeout
        )
    }

    pub fn has_indeterminate_outcome(&self) -> bool {
        self.code == RttErrorCode::OperationOutcomeUnknown
    }
}

impl From<RttError> for AppError {
    /// RTT 的稳定错误类别原样作为 `AppError.code`（`probe_permission_denied` 等保持不变），
    /// 原 `message` 只进入技术 `detail`，不再作为用户主文案。
    fn from(value: RttError) -> Self {
        AppError::new(value.code.as_str(), value.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rtt_errors_keep_their_stable_code_as_app_error_code() {
        let error: AppError = RttError::new(
            RttErrorCode::ProbePermissionDenied,
            "open probe: permission denied",
        )
        .into();
        assert_eq!(error.code, "probe_permission_denied");
        assert_eq!(error.detail, "open probe: permission denied");
        assert!(error.params.is_empty());
    }

    #[test]
    fn new_rtt_categories_are_module_prefixed() {
        assert_eq!(
            RttErrorCode::RttSessionUnavailable.as_str(),
            "rtt_session_unavailable"
        );
        assert_eq!(RttErrorCode::RttOpenFailed.as_str(), "rtt_open_failed");
        assert_eq!(
            RttErrorCode::RttInvalidWriteData.as_str(),
            "rtt_invalid_write_data"
        );
        assert_eq!(
            RttErrorCode::RttInvalidControlCommand.as_str(),
            "rtt_invalid_control_command"
        );
        // 既有稳定 code 保持不变。
        assert_eq!(
            RttErrorCode::ProbePermissionDenied.as_str(),
            "probe_permission_denied"
        );
        assert_eq!(RttErrorCode::RttWriteTimeout.as_str(), "rtt_write_timeout");
        assert_eq!(RttErrorCode::InvalidConfig.as_str(), "invalid_config");
    }
}
