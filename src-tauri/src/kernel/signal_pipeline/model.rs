//! Canonical wire DTOs and validation for the Rust Signal Pipeline.

use crate::session::RuntimeId;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const MAX_SIGNAL_CHANNELS: usize = 8;
pub const MAX_RING_POINTS_PER_CHANNEL: usize = 10_000;
pub const LIVE_ENVELOPE_POINTS: usize = 600;
pub const LIVE_PUSH_INTERVAL_MS: u64 = 50;
/// Transport gap markers retained per channel. Older gaps are evicted first so a noisy link
/// cannot grow a snapshot without bound.
pub const MAX_RETAINED_GAPS_PER_CHANNEL: usize = 64;
pub const MAX_LINE_DELIMITER_BYTES: usize = 16;
pub const MAX_CSV_DELIMITER_BYTES: usize = 4;
pub const DEFAULT_FRAMING_MAX_BYTES: usize = 16 * 1024;
pub const MIN_FRAMING_MAX_BYTES: usize = 16;
pub const MAX_FRAMING_MAX_BYTES: usize = 64 * 1024;
pub const MIN_FIXED_LENGTH: usize = 1;
pub const MAX_FIXED_LENGTH: usize = 4096;
pub const DEFAULT_FIXED_LENGTH: usize = 4;
pub const MAX_REGEX_PATTERN_LEN: usize = 512;
pub const DEFAULT_SCALE: f64 = 1.0;
pub const DEFAULT_OFFSET: f64 = 0.0;
pub const DEFAULT_KEY_VALUE_AUTO_DISCOVER: bool = true;
pub const DEFAULT_LINE_DELIMITER: &str = "\n";
pub const DEFAULT_CSV_DELIMITER: &str = ",";
/// Delimiter framing defaults offered by the UI. They are part of the single Rust-owned
/// defaults table so TypeScript never keeps a second copy of these strings.
///
/// `DEFAULT_DELIMITER_START_HEX` is a UI preset only: omitting `startHex` on the wire still means
/// "no start delimiter" (headerless end-delimited framing).
#[allow(dead_code)]
pub const DEFAULT_DELIMITER_START_HEX: &str = "AA 55";
pub const DEFAULT_DELIMITER_END_HEX: &str = "0D 0A";
pub const DEFAULT_BINARY_DATA_TYPE: BinaryDataType = BinaryDataType::U16;
pub const DEFAULT_BINARY_ENDIAN: BinaryEndian = BinaryEndian::Little;

fn default_line_delimiter() -> String {
    DEFAULT_LINE_DELIMITER.to_string()
}

fn default_framing_max_bytes() -> usize {
    DEFAULT_FRAMING_MAX_BYTES
}

fn default_fixed_length() -> usize {
    DEFAULT_FIXED_LENGTH
}

fn default_scale() -> f64 {
    DEFAULT_SCALE
}

fn default_offset() -> f64 {
    DEFAULT_OFFSET
}

fn default_binary_data_type() -> BinaryDataType {
    DEFAULT_BINARY_DATA_TYPE
}

fn default_binary_endian() -> BinaryEndian {
    DEFAULT_BINARY_ENDIAN
}

fn default_delimiter_end_hex() -> String {
    DEFAULT_DELIMITER_END_HEX.to_string()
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
        #[serde(default = "default_delimiter_end_hex", rename = "endHex")]
        end_hex: String,
        #[serde(default = "default_framing_max_bytes", rename = "maxBytes")]
        max_bytes: usize,
    },
    FixedLength {
        #[serde(default = "default_fixed_length")]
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
    #[serde(default = "default_offset")]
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
    #[serde(default = "default_offset")]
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
    #[serde(default = "default_offset")]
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
    /// Selector order exposed to the UI (`BINARY_DATA_TYPES` in `SignalLimits.ts`).
    pub const ALL: [Self; 8] = [
        Self::I8,
        Self::U8,
        Self::I16,
        Self::U16,
        Self::I32,
        Self::U32,
        Self::F32,
        Self::F64,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::I8 => "i8",
            Self::U8 => "u8",
            Self::I16 => "i16",
            Self::U16 => "u16",
            Self::I32 => "i32",
            Self::U32 => "u32",
            Self::F32 => "f32",
            Self::F64 => "f64",
        }
    }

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

impl BinaryEndian {
    /// Selector order exposed to the UI (`BINARY_ENDIANS` in `SignalLimits.ts`). The default
    /// little-endian choice comes first; wire tokens remain `big` / `little`.
    pub const ALL: [Self; 2] = [Self::Little, Self::Big];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Big => "big",
            Self::Little => "little",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct BinaryFieldSpec {
    pub offset: usize,
    #[serde(default = "default_binary_data_type")]
    pub data_type: BinaryDataType,
    #[serde(default = "default_binary_endian")]
    pub endian: BinaryEndian,
    pub name: String,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default = "default_offset")]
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
    DEFAULT_KEY_VALUE_AUTO_DISCOVER
}

fn default_csv_delimiter() -> String {
    DEFAULT_CSV_DELIMITER.to_string()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SignalPoint {
    pub t_ms: f64,
    pub value: f64,
}

/// One bounded discontinuity marker for a channel timeline.
///
/// `t_ms` is the instant at or before the first sample after the loss, so a renderer cuts the
/// series immediately before the first sample at or after this timestamp. `dropped_events` and
/// `dropped_bytes` are the loss accounted at that point (0 for a pure boundary marker such as an
/// exclusive-lease handoff or a source switch).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SignalGap {
    pub t_ms: f64,
    #[ts(type = "number")]
    pub dropped_events: u64,
    #[ts(type = "number")]
    pub dropped_bytes: u64,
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
    pub gaps: Vec<SignalGap>,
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
    pub dropped_channel_samples: u64,
    #[ts(type = "number")]
    pub total_frames: u64,
    pub channels: Vec<SignalChannelSnapshot>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Write as _;
    use std::path::PathBuf;

    fn ts_string(value: &str) -> String {
        serde_json::to_string(value).expect("serialize TypeScript string literal")
    }

    fn render_signal_limits_ts() -> String {
        let mut out = String::new();
        out.push_str(
            "// This file was generated by `cargo test --lib export_bindings_signal_limits`. Do not edit this file manually.\n\n",
        );
        let entries: Vec<(&str, String)> = vec![
            ("MAX_SIGNAL_CHANNELS", MAX_SIGNAL_CHANNELS.to_string()),
            (
                "MAX_RING_POINTS_PER_CHANNEL",
                MAX_RING_POINTS_PER_CHANNEL.to_string(),
            ),
            ("LIVE_ENVELOPE_POINTS", LIVE_ENVELOPE_POINTS.to_string()),
            ("LIVE_PUSH_INTERVAL_MS", LIVE_PUSH_INTERVAL_MS.to_string()),
            (
                "MAX_RETAINED_GAPS_PER_CHANNEL",
                MAX_RETAINED_GAPS_PER_CHANNEL.to_string(),
            ),
            (
                "MAX_LINE_DELIMITER_BYTES",
                MAX_LINE_DELIMITER_BYTES.to_string(),
            ),
            (
                "MAX_CSV_DELIMITER_BYTES",
                MAX_CSV_DELIMITER_BYTES.to_string(),
            ),
            ("MIN_FRAMING_MAX_BYTES", MIN_FRAMING_MAX_BYTES.to_string()),
            ("MAX_FRAMING_MAX_BYTES", MAX_FRAMING_MAX_BYTES.to_string()),
            (
                "DEFAULT_FRAMING_MAX_BYTES",
                DEFAULT_FRAMING_MAX_BYTES.to_string(),
            ),
            ("MIN_FIXED_LENGTH", MIN_FIXED_LENGTH.to_string()),
            ("MAX_FIXED_LENGTH", MAX_FIXED_LENGTH.to_string()),
            ("DEFAULT_FIXED_LENGTH", DEFAULT_FIXED_LENGTH.to_string()),
            ("MAX_REGEX_PATTERN_LEN", MAX_REGEX_PATTERN_LEN.to_string()),
            ("DEFAULT_SIGNAL_SCALE", format_f64_literal(DEFAULT_SCALE)),
            ("DEFAULT_SIGNAL_OFFSET", format_f64_literal(DEFAULT_OFFSET)),
            (
                "DEFAULT_KEY_VALUE_AUTO_DISCOVER",
                DEFAULT_KEY_VALUE_AUTO_DISCOVER.to_string(),
            ),
            ("DEFAULT_LINE_DELIMITER", ts_string(DEFAULT_LINE_DELIMITER)),
            ("DEFAULT_CSV_DELIMITER", ts_string(DEFAULT_CSV_DELIMITER)),
            (
                "DEFAULT_DELIMITER_START_HEX",
                ts_string(DEFAULT_DELIMITER_START_HEX),
            ),
            (
                "DEFAULT_DELIMITER_END_HEX",
                ts_string(DEFAULT_DELIMITER_END_HEX),
            ),
            (
                "DEFAULT_BINARY_DATA_TYPE",
                ts_string(DEFAULT_BINARY_DATA_TYPE.as_str()),
            ),
            (
                "DEFAULT_BINARY_ENDIAN",
                ts_string(DEFAULT_BINARY_ENDIAN.as_str()),
            ),
            (
                "BINARY_DATA_TYPES",
                format!(
                    "[{}] as const",
                    BinaryDataType::ALL
                        .iter()
                        .map(|value| ts_string(value.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            (
                "BINARY_ENDIANS",
                format!(
                    "[{}] as const",
                    BinaryEndian::ALL
                        .iter()
                        .map(|value| ts_string(value.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
        ];
        for (name, literal) in entries {
            writeln!(out, "export const {name} = {literal};").expect("write TS constant");
        }
        out
    }

    fn format_f64_literal(value: f64) -> String {
        if value.fract() == 0.0 {
            format!("{value:.0}")
        } else {
            value.to_string()
        }
    }

    fn signal_limits_ts_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("src")
            .join("core")
            .join("generated")
            .join("SignalLimits.ts")
    }

    #[test]
    fn export_bindings_signal_limits() {
        let path = signal_limits_ts_path();
        let content = render_signal_limits_ts();
        std::fs::write(&path, content)
            .unwrap_or_else(|error| panic!("write {} failed: {error}", path.display()));
    }
}
