//! Canonical wire DTOs and validation for the Rust Signal Pipeline.

use crate::session::RuntimeId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const MAX_SIGNAL_CHANNELS: usize = 8;
pub const MAX_RING_POINTS_PER_CHANNEL: usize = 10_000;
pub const DEFAULT_FRAMING_MAX_BYTES: usize = 16 * 1024;
pub const MIN_FRAMING_MAX_BYTES: usize = 16;
pub const MAX_FRAMING_MAX_BYTES: usize = 64 * 1024;
pub const MAX_REGEX_PATTERN_LEN: usize = 512;

fn default_line_delimiter() -> String {
    "\n".to_string()
}

fn default_framing_max_bytes() -> usize {
    DEFAULT_FRAMING_MAX_BYTES
}

fn default_scale() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum FramingMode {
    Line {
        #[serde(default = "default_line_delimiter")]
        delimiter: String,
        #[serde(default = "default_framing_max_bytes", rename = "maxBytes")]
        max_bytes: usize,
    },
    Delimiter {
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "startHex")]
        #[ts(optional)]
        start_hex: Option<String>,
        #[serde(rename = "endHex")]
        end_hex: String,
        #[serde(default = "default_framing_max_bytes", rename = "maxBytes")]
        max_bytes: usize,
    },
    FixedLength {
        length: usize,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "syncHeaderHex"
        )]
        #[ts(optional)]
        sync_header_hex: Option<String>,
    },
    PassThrough,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct CsvColumnSpec {
    pub index: usize,
    pub name: String,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default)]
    pub offset: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct JsonFieldSpec {
    pub path: String,
    pub name: String,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default)]
    pub offset: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct RegexChannelSpec {
    pub group: usize,
    pub name: String,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default)]
    pub offset: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum BinaryDataType {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

impl BinaryDataType {
    pub fn byte_len(self) -> usize {
        match self {
            Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::F64 => 8,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum BinaryEndian {
    Big,
    Little,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct BinaryFieldSpec {
    pub offset: usize,
    pub data_type: BinaryDataType,
    pub endian: BinaryEndian,
    pub name: String,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default)]
    pub offset_value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum ExtractorConfig {
    KeyValue {
        #[serde(default = "default_true", rename = "autoDiscover")]
        auto_discover: bool,
        #[serde(default)]
        keys: Vec<String>,
    },
    Csv {
        #[serde(default = "default_csv_delimiter")]
        delimiter: String,
        columns: Vec<CsvColumnSpec>,
    },
    Json {
        fields: Vec<JsonFieldSpec>,
    },
    Regex {
        pattern: String,
        channels: Vec<RegexChannelSpec>,
    },
    BinaryOffset {
        fields: Vec<BinaryFieldSpec>,
    },
}

fn default_true() -> bool {
    true
}

fn default_csv_delimiter() -> String {
    ",".to_string()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SignalPoint {
    pub t_ms: f64,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SignalChannelSnapshot {
    pub name: String,
    pub latest: f64,
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    #[ts(type = "number")]
    pub sample_count: u64,
    pub hz: f64,
    pub points: Vec<SignalPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SignalBatchPayload {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub active: bool,
    #[ts(type = "number")]
    pub parse_errors: u64,
    #[ts(type = "number")]
    pub dropped_frames: u64,
    #[ts(type = "number")]
    pub total_frames: u64,
    pub channels: Vec<SignalChannelSnapshot>,
}
