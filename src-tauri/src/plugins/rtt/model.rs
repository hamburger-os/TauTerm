use crate::app_error::AppError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RttPhase {
    Idle,
    OpeningBackend,
    Running,
    Faulted,
    Stopping,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RttBackendCapabilities {
    pub enumerate_channels: bool,
    pub channel_metadata: bool,
    pub locator: bool,
    pub direct_target_control: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RttBackendDescriptor {
    pub kind: String,
    pub display_name: String,
    pub target: Option<String>,
    pub probe: Option<String>,
    pub control_block_address: Option<String>,
    pub capabilities: RttBackendCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RttChannelDirectionInfo {
    pub buffer_size: Option<usize>,
    /// Whether this direction is safe for runtime I/O. Invalid descriptors stay visible for
    /// diagnostics but are never selected as automation/send targets.
    pub usable: bool,
    /// Direction-local validation or metadata warning. None means the descriptor is healthy.
    pub issue: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RttChannelInfo {
    pub index: u32,
    pub name: Option<String>,
    pub up: Option<RttChannelDirectionInfo>,
    pub down: Option<RttChannelDirectionInfo>,
    pub metadata_complete: bool,
}

impl RttChannelInfo {
    pub fn has_usable_up(&self) -> bool {
        self.up.as_ref().is_some_and(|direction| direction.usable)
    }

    pub fn has_usable_down(&self) -> bool {
        self.down.as_ref().is_some_and(|direction| direction.usable)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RttChannelClaim {
    pub channel_index: u32,
    pub owner: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RttObserverInfo {
    pub kind: String,
    pub channel_index: u32,
    pub control_channel_index: Option<u32>,
}

/// Host-retained RTT history budget published in every snapshot. Values always come from the
/// runtime history constants; this is not the WebView presentation cache budget.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RttHistoryLimits {
    /// Maximum retained bytes for one Up Channel history.
    pub per_channel_bytes: u64,
    /// Maximum retained bytes across every channel of one session.
    pub per_session_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RttSnapshot {
    /// Monotonic process-local runtime identity. Every reconnect gets a new generation.
    pub generation: u64,
    pub phase: RttPhase,
    pub backend: Option<RttBackendDescriptor>,
    pub channels: Vec<RttChannelInfo>,
    /// Runtime-authoritative Up Channel used when new automation consumers subscribe.
    pub automation_source_channel: Option<u32>,
    /// Runtime-authoritative Down Channel used by shared SendBar/AutomationIo.
    pub send_channel: Option<u32>,
    /// Derived semantic observers consume canonical RTT bytes without creating another hardware reader.
    pub observers: Vec<RttObserverInfo>,
    /// Protocol-owned Down Channels are excluded from generic terminal/SendBar writes.
    pub channel_claims: Vec<RttChannelClaim>,
    /// Authoritative host history budget. The WebView presentation window is a separate budget
    /// and must not be assumed equal to these values.
    pub history_limits: RttHistoryLimits,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub evicted_history_bytes: u64,
    pub evicted_history_chunks: u64,
    /// Loss in the bounded Auto Reply/Lua receive queue. Raw history/logging are independent.
    pub dropped_automation_bytes: u64,
    pub dropped_automation_chunks: u64,
    /// Loss in the best-effort WebView presentation queue only. History/recording are independent.
    pub dropped_presentation_bytes: u64,
    pub dropped_presentation_chunks: u64,
    /// Retryable shared-target scheduler pressure observed while the session stayed connected.
    pub runtime_pressure_events: u64,
    /// Last runtime fault in the unified IPC error envelope (`{code, params?, detail}`).
    pub last_error: Option<AppError>,
}

impl Default for RttSnapshot {
    fn default() -> Self {
        Self {
            generation: 0,
            phase: RttPhase::Idle,
            backend: None,
            channels: Vec::new(),
            automation_source_channel: None,
            send_channel: None,
            observers: Vec::new(),
            channel_claims: Vec::new(),
            history_limits: RttHistoryLimits::default(),
            rx_bytes: 0,
            tx_bytes: 0,
            evicted_history_bytes: 0,
            evicted_history_chunks: 0,
            dropped_automation_bytes: 0,
            dropped_automation_chunks: 0,
            dropped_presentation_bytes: 0,
            dropped_presentation_chunks: 0,
            runtime_pressure_events: 0,
            last_error: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RttReadChunk {
    pub channel_index: u32,
    pub data: Vec<u8>,
}

/// Canonical acquisition record. Sequence/timestamp/offset are assigned as soon as bytes leave the
/// backend, before presentation batching, so cross-channel ordering is never reconstructed later.
#[derive(Debug, Clone)]
pub struct StoredRttChunk {
    pub generation: u64,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub channel_index: u32,
    pub channel_offset: u64,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RttChunkDto {
    pub generation: u64,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub channel_index: u32,
    pub channel_offset: u64,
    pub data_b64: String,
}

impl RttChunkDto {
    pub fn from_stored(chunk: &StoredRttChunk) -> Self {
        use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
        Self {
            generation: chunk.generation,
            sequence: chunk.sequence,
            timestamp_ms: chunk.timestamp_ms,
            channel_index: chunk.channel_index,
            channel_offset: chunk.channel_offset,
            data_b64: BASE64.encode(&chunk.data),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RttHistoryResponse {
    pub generation: u64,
    pub chunks: Vec<RttChunkDto>,
    pub oldest_sequence: Option<u64>,
    pub newest_sequence: Option<u64>,
    pub dropped_chunks: u64,
    pub dropped_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RttProbeInfo {
    pub selector: String,
    pub display_name: String,
    pub identifier: String,
    pub serial_number: Option<String>,
}
