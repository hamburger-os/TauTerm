//! Five deterministic numeric signal extractors for framed bytes.

use regex::Regex;
use serde_json::Value;

use super::model::{
    BinaryDataType, BinaryEndian, BinaryFieldSpec, CsvColumnSpec, ExtractorConfig, JsonFieldSpec,
    RegexChannelSpec, MAX_REGEX_PATTERN_LEN, MAX_SIGNAL_CHANNELS,
};

pub enum CompiledExtractor {
    KeyValue {
        auto_discover: bool,
        keys: Vec<String>,
        regex: Regex,
    },
    Csv {
        delimiter: String,
        columns: Vec<CsvColumnSpec>,
    },
    Json {
        fields: Vec<JsonFieldSpec>,
    },
    Regex {
        regex: Regex,
        channels: Vec<RegexChannelSpec>,
    },
    BinaryOffset {
        fields: Vec<BinaryFieldSpec>,
    },
}

fn validate_scale_offset(scale: f64, offset: f64, name: &str) -> Result<(), String> {
    if !scale.is_finite() || !offset.is_finite() {
        return Err(format!("channel '{name}' scale and offset must be finite"));
    }
    Ok(())
}

impl CompiledExtractor {
    pub fn compile(config: &ExtractorConfig) -> Result<Self, String> {
        match config {
            ExtractorConfig::KeyValue {
                auto_discover,
                keys,
            } => {
                if !*auto_discover && keys.is_empty() {
                    return Err(
                        "KeyValue extractor requires keys when autoDiscover is disabled".into(),
                    );
                }
                if keys.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "at most {MAX_SIGNAL_CHANNELS} channels are supported"
                    ));
                }
                let regex = Regex::new(
                    r"([A-Za-z_][A-Za-z0-9_.\-]{0,31})\s*[:=]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)",
                )
                .map_err(|error| format!("internal key-value regex error: {error}"))?;
                Ok(Self::KeyValue {
                    auto_discover: *auto_discover,
                    keys: keys
                        .iter()
                        .map(|k| k.trim().to_string())
                        .filter(|k| !k.is_empty())
                        .collect(),
                    regex,
                })
            }
            ExtractorConfig::Csv { delimiter, columns } => {
                if delimiter.is_empty() || delimiter.len() > 4 {
                    return Err("CSV delimiter must be 1..=4 characters".into());
                }
                if columns.is_empty() || columns.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "CSV extractor requires 1..={MAX_SIGNAL_CHANNELS} column mappings"
                    ));
                }
                for col in columns {
                    if col.name.trim().is_empty() {
                        return Err("CSV column channel name cannot be empty".into());
                    }
                    validate_scale_offset(col.scale, col.offset, &col.name)?;
                }
                Ok(Self::Csv {
                    delimiter: delimiter.clone(),
                    columns: columns.clone(),
                })
            }
            ExtractorConfig::Json { fields } => {
                if fields.is_empty() || fields.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "JSON extractor requires 1..={MAX_SIGNAL_CHANNELS} field mappings"
                    ));
                }
                for field in fields {
                    if field.path.trim().is_empty() || field.name.trim().is_empty() {
                        return Err("JSON field path and channel name cannot be empty".into());
                    }
                    validate_scale_offset(field.scale, field.offset, &field.name)?;
                }
                Ok(Self::Json {
                    fields: fields.clone(),
                })
            }
            ExtractorConfig::Regex { pattern, channels } => {
                if pattern.is_empty() || pattern.len() > MAX_REGEX_PATTERN_LEN {
                    return Err(format!(
                        "regex pattern must be 1..={MAX_REGEX_PATTERN_LEN} characters"
                    ));
                }
                if channels.is_empty() || channels.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "Regex extractor requires 1..={MAX_SIGNAL_CHANNELS} capture group mappings"
                    ));
                }
                let regex = Regex::new(pattern)
                    .map_err(|error| format!("invalid regex pattern: {error}"))?;
                let max_group = regex.captures_len();
                for ch in channels {
                    if ch.name.trim().is_empty() {
                        return Err("regex channel name cannot be empty".into());
                    }
                    if ch.group == 0 || ch.group >= max_group {
                        return Err(format!(
                            "regex capture group {} is out of range (1..{})",
                            ch.group, max_group
                        ));
                    }
                    validate_scale_offset(ch.scale, ch.offset, &ch.name)?;
                }
                Ok(Self::Regex {
                    regex,
                    channels: channels.clone(),
                })
            }
            ExtractorConfig::BinaryOffset { fields } => {
                if fields.is_empty() || fields.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "BinaryOffset extractor requires 1..={MAX_SIGNAL_CHANNELS} field mappings"
                    ));
                }
                for field in fields {
                    if field.name.trim().is_empty() {
                        return Err("binary field channel name cannot be empty".into());
                    }
                    validate_scale_offset(field.scale, field.offset_value, &field.name)?;
                }
                Ok(Self::BinaryOffset {
                    fields: fields.clone(),
                })
            }
        }
    }

    /// Extract `(channel_name, numeric_value)` pairs from one framed payload.
    /// Returns `Err(())` when the frame does not match or contains invalid numeric data.
    pub fn extract(&self, frame: &[u8], out: &mut Vec<(String, f64)>) -> Result<(), ()> {
        out.clear();
        match self {
            Self::KeyValue {
                auto_discover,
                keys,
                regex,
            } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?;
                for caps in regex.captures_iter(text) {
                    let Some(k) = caps.get(1).map(|m| m.as_str()) else {
                        continue;
                    };
                    if !*auto_discover && !keys.iter().any(|allowed| allowed == k) {
                        continue;
                    }
                    let Some(v_str) = caps.get(2).map(|m| m.as_str()) else {
                        continue;
                    };
                    if let Ok(value) = v_str.parse::<f64>() {
                        if value.is_finite() {
                            out.push((k.to_string(), value));
                        }
                    }
                }
                if out.is_empty() {
                    Err(())
                } else {
                    Ok(())
                }
            }
            Self::Csv { delimiter, columns } => {
                let text = std::str::from_utf8(frame)
                    .map_err(|_| ())?
                    .trim_end_matches(&['\r', '\n'][..]);
                if text.trim().is_empty() {
                    return Err(());
                }
                let parts: Vec<&str> = text.split(delimiter.as_str()).collect();
                for col in columns {
                    if let Some(raw) = parts.get(col.index) {
                        if let Ok(parsed) = raw.trim().parse::<f64>() {
                            let scaled = parsed * col.scale + col.offset;
                            if scaled.is_finite() {
                                out.push((col.name.clone(), scaled));
                            }
                        }
                    }
                }
                if out.is_empty() {
                    Err(())
                } else {
                    Ok(())
                }
            }
            Self::Json { fields } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?.trim();
                let root: Value = serde_json::from_str(text).map_err(|_| ())?;
                for field in fields {
                    if let Some(raw) = lookup_json_path(&root, &field.path).and_then(json_to_f64) {
                        let scaled = raw * field.scale + field.offset;
                        if scaled.is_finite() {
                            out.push((field.name.clone(), scaled));
                        }
                    }
                }
                if out.is_empty() {
                    Err(())
                } else {
                    Ok(())
                }
            }
            Self::Regex { regex, channels } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?;
                let Some(caps) = regex.captures(text) else {
                    return Err(());
                };
                for ch in channels {
                    if let Some(m) = caps.get(ch.group) {
                        if let Ok(parsed) = m.as_str().trim().parse::<f64>() {
                            let scaled = parsed * ch.scale + ch.offset;
                            if scaled.is_finite() {
                                out.push((ch.name.clone(), scaled));
                            }
                        }
                    }
                }
                if out.is_empty() {
                    Err(())
                } else {
                    Ok(())
                }
            }
            Self::BinaryOffset { fields } => {
                for field in fields {
                    let needed = field.data_type.byte_len();
                    let Some(slice) = frame
                        .get(field.offset..)
                        .and_then(|rest| rest.get(..needed))
                    else {
                        continue;
                    };
                    let raw = decode_binary_number(slice, field.data_type, field.endian);
                    let scaled = raw * field.scale + field.offset_value;
                    if scaled.is_finite() {
                        out.push((field.name.clone(), scaled));
                    }
                }
                if out.is_empty() {
                    Err(())
                } else {
                    Ok(())
                }
            }
        }
    }
}

fn lookup_json_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = root;
    for segment in path.split('.') {
        if segment.is_empty() {
            continue;
        }
        match current {
            Value::Object(map) => {
                current = map.get(segment)?;
            }
            Value::Array(items) => {
                let idx = segment.parse::<usize>().ok()?;
                current = items.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

fn json_to_f64(value: &Value) -> Option<f64> {
    match value {
        Value::Number(num) => num.as_f64(),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn decode_binary_number(slice: &[u8], data_type: BinaryDataType, endian: BinaryEndian) -> f64 {
    match (data_type, endian) {
        (BinaryDataType::I8, _) => (slice[0] as i8) as f64,
        (BinaryDataType::U8, _) => slice[0] as f64,
        (BinaryDataType::I16, BinaryEndian::Big) => i16::from_be_bytes([slice[0], slice[1]]) as f64,
        (BinaryDataType::I16, BinaryEndian::Little) => {
            i16::from_le_bytes([slice[0], slice[1]]) as f64
        }
        (BinaryDataType::U16, BinaryEndian::Big) => u16::from_be_bytes([slice[0], slice[1]]) as f64,
        (BinaryDataType::U16, BinaryEndian::Little) => {
            u16::from_le_bytes([slice[0], slice[1]]) as f64
        }
        (BinaryDataType::I32, BinaryEndian::Big) => {
            i32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::I32, BinaryEndian::Little) => {
            i32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::U32, BinaryEndian::Big) => {
            u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::U32, BinaryEndian::Little) => {
            u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::F32, BinaryEndian::Big) => {
            f32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::F32, BinaryEndian::Little) => {
            f32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]) as f64
        }
        (BinaryDataType::F64, BinaryEndian::Big) => f64::from_be_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]),
        (BinaryDataType::F64, BinaryEndian::Little) => f64::from_le_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]),
    }
}
