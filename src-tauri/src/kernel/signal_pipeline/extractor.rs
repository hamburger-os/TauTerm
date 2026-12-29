//! Five deterministic numeric signal extractors for framed bytes.

use regex::Regex;
use serde_json::Value;

use super::model::{
    BinaryDataType, BinaryEndian, BinaryFieldSpec, CsvColumnSpec, ExtractorConfig, JsonFieldSpec,
    RegexChannelSpec, MAX_CSV_DELIMITER_BYTES, MAX_REGEX_PATTERN_LEN, MAX_SIGNAL_CHANNELS,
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

fn normalize_channel_name(raw: &str, extractor: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(format!("{extractor} channel name cannot be empty"));
    }
    Ok(name.to_string())
}

fn ensure_unique_channel_names<'a>(
    names: impl IntoIterator<Item = &'a str>,
    extractor: &str,
) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for name in names {
        if !seen.insert(name) {
            return Err(format!(
                "duplicate configured channel name '{name}' in {extractor} extractor"
            ));
        }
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
                let normalized: Vec<String> = keys
                    .iter()
                    .map(|key| key.trim().to_string())
                    .filter(|key| !key.is_empty())
                    .collect();
                if !*auto_discover && normalized.is_empty() {
                    return Err(
                        "KeyValue extractor requires keys when autoDiscover is disabled".into(),
                    );
                }
                if normalized.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "at most {MAX_SIGNAL_CHANNELS} channels are supported"
                    ));
                }
                ensure_unique_channel_names(normalized.iter().map(String::as_str), "KeyValue")?;
                let regex = Regex::new(
                    r"([A-Za-z_][A-Za-z0-9_.\-]{0,31})\s*[:=]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)",
                )
                .map_err(|error| format!("internal key-value regex error: {error}"))?;
                Ok(Self::KeyValue {
                    auto_discover: *auto_discover,
                    keys: normalized,
                    regex,
                })
            }
            ExtractorConfig::Csv { delimiter, columns } => {
                if delimiter.is_empty() || delimiter.len() > MAX_CSV_DELIMITER_BYTES {
                    return Err(format!(
                        "CSV delimiter must be 1..={MAX_CSV_DELIMITER_BYTES} bytes"
                    ));
                }
                if columns.is_empty() || columns.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "CSV extractor requires 1..={MAX_SIGNAL_CHANNELS} column mappings"
                    ));
                }
                let mut normalized = Vec::with_capacity(columns.len());
                for col in columns {
                    let name = normalize_channel_name(&col.name, "CSV")?;
                    validate_scale_offset(col.scale, col.offset, &name)?;
                    normalized.push(CsvColumnSpec {
                        name,
                        ..col.clone()
                    });
                }
                ensure_unique_channel_names(normalized.iter().map(|col| col.name.as_str()), "CSV")?;
                Ok(Self::Csv {
                    delimiter: delimiter.clone(),
                    columns: normalized,
                })
            }
            ExtractorConfig::Json { fields } => {
                if fields.is_empty() || fields.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "JSON extractor requires 1..={MAX_SIGNAL_CHANNELS} field mappings"
                    ));
                }
                let mut normalized = Vec::with_capacity(fields.len());
                for field in fields {
                    if field.path.trim().is_empty() {
                        return Err("JSON field path cannot be empty".into());
                    }
                    let name = normalize_channel_name(&field.name, "JSON")?;
                    validate_scale_offset(field.scale, field.offset, &name)?;
                    normalized.push(JsonFieldSpec {
                        name,
                        ..field.clone()
                    });
                }
                ensure_unique_channel_names(
                    normalized.iter().map(|field| field.name.as_str()),
                    "JSON",
                )?;
                Ok(Self::Json { fields: normalized })
            }
            ExtractorConfig::Regex { pattern, channels } => {
                if pattern.is_empty() || pattern.len() > MAX_REGEX_PATTERN_LEN {
                    return Err(format!(
                        "regex pattern must be 1..={MAX_REGEX_PATTERN_LEN} bytes"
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
                let mut normalized = Vec::with_capacity(channels.len());
                for ch in channels {
                    let name = normalize_channel_name(&ch.name, "Regex")?;
                    if ch.group == 0 || ch.group >= max_group {
                        return Err(format!(
                            "regex capture group {} is out of range (1..{})",
                            ch.group, max_group
                        ));
                    }
                    validate_scale_offset(ch.scale, ch.offset, &name)?;
                    normalized.push(RegexChannelSpec { name, ..ch.clone() });
                }
                ensure_unique_channel_names(
                    normalized.iter().map(|channel| channel.name.as_str()),
                    "Regex",
                )?;
                Ok(Self::Regex {
                    regex,
                    channels: normalized,
                })
            }
            ExtractorConfig::BinaryOffset { fields } => {
                if fields.is_empty() || fields.len() > MAX_SIGNAL_CHANNELS {
                    return Err(format!(
                        "BinaryOffset extractor requires 1..={MAX_SIGNAL_CHANNELS} field mappings"
                    ));
                }
                let mut normalized = Vec::with_capacity(fields.len());
                for field in fields {
                    let name = normalize_channel_name(&field.name, "BinaryOffset")?;
                    validate_scale_offset(field.scale, field.offset_value, &name)?;
                    normalized.push(BinaryFieldSpec {
                        name,
                        ..field.clone()
                    });
                }
                ensure_unique_channel_names(
                    normalized.iter().map(|field| field.name.as_str()),
                    "BinaryOffset",
                )?;
                Ok(Self::BinaryOffset { fields: normalized })
            }
        }
    }

    /// Extract `(channel_name, numeric_value)` pairs from one framed payload.
    ///
    /// Strict all-or-nothing semantics: every configured mapping must resolve to a finite raw
    /// value and a finite scaled result, or the whole frame fails and `out` is left empty.
    /// `KeyValue` requires every explicitly configured key to be present (auto-discovery only
    /// adds unconfigured keys on top).
    pub fn extract(&self, frame: &[u8], out: &mut Vec<(String, f64)>) -> Result<(), ()> {
        out.clear();
        let result = self.extract_into(frame, out);
        if result.is_err() {
            out.clear();
        }
        result
    }

    fn extract_into(&self, frame: &[u8], out: &mut Vec<(String, f64)>) -> Result<(), ()> {
        match self {
            Self::KeyValue {
                auto_discover,
                keys,
                regex,
            } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?;
                let mut discovered: Vec<(String, f64)> = Vec::new();
                for caps in regex.captures_iter(text) {
                    let Some(k) = caps.get(1).map(|m| m.as_str()) else {
                        continue;
                    };
                    let Some(v_str) = caps.get(2).map(|m| m.as_str()) else {
                        continue;
                    };
                    let Ok(value) = v_str.parse::<f64>() else {
                        continue;
                    };
                    if !value.is_finite() {
                        continue;
                    }
                    if let Some(existing) = discovered.iter_mut().find(|(name, _)| name == k) {
                        existing.1 = value;
                    } else {
                        discovered.push((k.to_string(), value));
                    }
                }
                // Explicit keys are a contract: every one of them must be present and finite.
                let mut configured = Vec::with_capacity(keys.len());
                for key in keys {
                    match discovered.iter().find(|(name, _)| name == key) {
                        Some((_, value)) => configured.push((key.clone(), *value)),
                        None => return Err(()),
                    }
                }
                out.extend(configured);
                if *auto_discover {
                    for (name, value) in &discovered {
                        if !keys.iter().any(|configured| configured == name) {
                            out.push((name.clone(), *value));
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
                    let Some(raw) = parts.get(col.index) else {
                        return Err(());
                    };
                    let Ok(parsed) = raw.trim().parse::<f64>() else {
                        return Err(());
                    };
                    if !parsed.is_finite() {
                        return Err(());
                    }
                    let scaled = parsed * col.scale + col.offset;
                    if !scaled.is_finite() {
                        return Err(());
                    }
                    out.push((col.name.clone(), scaled));
                }
                Ok(())
            }
            Self::Json { fields } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?.trim();
                let root: Value = serde_json::from_str(text).map_err(|_| ())?;
                for field in fields {
                    let Some(raw) = lookup_json_path(&root, &field.path).and_then(json_to_f64)
                    else {
                        return Err(());
                    };
                    if !raw.is_finite() {
                        return Err(());
                    }
                    let scaled = raw * field.scale + field.offset;
                    if !scaled.is_finite() {
                        return Err(());
                    }
                    out.push((field.name.clone(), scaled));
                }
                Ok(())
            }
            Self::Regex { regex, channels } => {
                let text = std::str::from_utf8(frame).map_err(|_| ())?;
                let Some(caps) = regex.captures(text) else {
                    return Err(());
                };
                for ch in channels {
                    let Some(m) = caps.get(ch.group) else {
                        return Err(());
                    };
                    let Ok(parsed) = m.as_str().trim().parse::<f64>() else {
                        return Err(());
                    };
                    if !parsed.is_finite() {
                        return Err(());
                    }
                    let scaled = parsed * ch.scale + ch.offset;
                    if !scaled.is_finite() {
                        return Err(());
                    }
                    out.push((ch.name.clone(), scaled));
                }
                Ok(())
            }
            Self::BinaryOffset { fields } => {
                for field in fields {
                    let needed = field.data_type.byte_len();
                    let Some(slice) = frame
                        .get(field.offset..)
                        .and_then(|rest| rest.get(..needed))
                    else {
                        return Err(());
                    };
                    let raw = decode_binary_number(slice, field.data_type, field.endian);
                    if !raw.is_finite() {
                        return Err(());
                    }
                    let scaled = raw * field.scale + field.offset_value;
                    if !scaled.is_finite() {
                        return Err(());
                    }
                    out.push((field.name.clone(), scaled));
                }
                Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    fn compiled(config: &ExtractorConfig) -> CompiledExtractor {
        CompiledExtractor::compile(config).expect("test config must compile")
    }

    fn extract_ok(config: &ExtractorConfig, frame: &[u8]) -> Vec<(String, f64)> {
        let mut out = vec![("stale".into(), -1.0)];
        compiled(config)
            .extract(frame, &mut out)
            .expect("frame must extract");
        out
    }

    fn extract_err_clears_out(config: &ExtractorConfig, frame: &[u8]) {
        let mut out = vec![("stale".into(), -1.0)];
        assert!(
            compiled(config).extract(frame, &mut out).is_err(),
            "frame {:?} must be rejected",
            String::from_utf8_lossy(frame)
        );
        assert!(
            out.is_empty(),
            "a rejected frame must not leak partial samples: {out:?}"
        );
    }

    fn csv_config(columns: &[(&str, usize)]) -> ExtractorConfig {
        ExtractorConfig::Csv {
            delimiter: ",".into(),
            columns: columns
                .iter()
                .map(|(name, index)| CsvColumnSpec {
                    index: *index,
                    name: (*name).into(),
                    scale: 1.0,
                    offset: 0.0,
                })
                .collect(),
        }
    }

    #[test]
    fn csv_requires_every_configured_column_to_parse_finite() {
        let config = csv_config(&[("a", 0), ("b", 1)]);
        assert_eq!(
            extract_ok(&config, b"1,2\r\n"),
            vec![("a".into(), 1.0), ("b".into(), 2.0)]
        );
        // Extra trailing columns are fine; only the configured mappings are mandatory.
        assert_eq!(
            extract_ok(&config, b"1,2,3\n"),
            vec![("a".into(), 1.0), ("b".into(), 2.0)]
        );
        extract_err_clears_out(&config, b"1,nope\n");
        extract_err_clears_out(&config, b"1\n");
        extract_err_clears_out(&config, b"1,1e999\n");
        extract_err_clears_out(&config, b"");
    }

    #[test]
    fn json_requires_every_configured_path_to_be_numeric_and_finite() {
        let config = ExtractorConfig::Json {
            fields: vec![
                JsonFieldSpec {
                    path: "sensor.temp".into(),
                    name: "temp".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
                JsonFieldSpec {
                    path: "sensor.rpm".into(),
                    name: "rpm".into(),
                    scale: 2.0,
                    offset: 0.0,
                },
            ],
        };
        assert_eq!(
            extract_ok(&config, br#"{"sensor":{"temp":1.5,"rpm":3}}"#),
            vec![("temp".into(), 1.5), ("rpm".into(), 6.0)]
        );
        extract_err_clears_out(&config, br#"{"sensor":{"temp":1.5}}"#);
        extract_err_clears_out(&config, br#"{"sensor":{"temp":1.5,"rpm":"oops"}}"#);
        extract_err_clears_out(&config, br#"{"sensor":{"temp":1.5,"rpm":null}}"#);
        extract_err_clears_out(&config, br#"{"sensor":{"temp":1.5,"rpm":1e999}}"#);
        extract_err_clears_out(&config, b"not json");
    }

    #[test]
    fn regex_requires_every_capture_group_to_parse_finite() {
        let config = ExtractorConfig::Regex {
            pattern: r"A=(\d+) B=([^\s]+)".into(),
            channels: vec![
                RegexChannelSpec {
                    group: 1,
                    name: "a".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
                RegexChannelSpec {
                    group: 2,
                    name: "b".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
            ],
        };
        assert_eq!(
            extract_ok(&config, b"A=7 B=9"),
            vec![("a".into(), 7.0), ("b".into(), 9.0)]
        );
        extract_err_clears_out(&config, b"A=7 B=oops");
        extract_err_clears_out(&config, b"A=7");
        extract_err_clears_out(&config, b"no match");
        extract_err_clears_out(&config, b"A=1e999 B=2");

        // An optional group that did not participate is a missing configured channel.
        let optional = ExtractorConfig::Regex {
            pattern: r"X(?:=(\d+))?".into(),
            channels: vec![RegexChannelSpec {
                group: 1,
                name: "x".into(),
                scale: 1.0,
                offset: 0.0,
            }],
        };
        extract_err_clears_out(&optional, b"X");
        assert_eq!(extract_ok(&optional, b"X=4"), vec![("x".into(), 4.0)]);
    }

    #[test]
    fn binary_requires_every_field_inside_frame_and_finite() {
        let config = ExtractorConfig::BinaryOffset {
            fields: vec![
                BinaryFieldSpec {
                    offset: 0,
                    data_type: BinaryDataType::U16,
                    endian: BinaryEndian::Little,
                    name: "a".into(),
                    scale: 1.0,
                    offset_value: 0.0,
                },
                BinaryFieldSpec {
                    offset: 2,
                    data_type: BinaryDataType::F32,
                    endian: BinaryEndian::Little,
                    name: "b".into(),
                    scale: 1.0,
                    offset_value: 0.0,
                },
            ],
        };
        let mut valid = 0x1234u16.to_le_bytes().to_vec();
        valid.extend_from_slice(&2.5f32.to_le_bytes());
        assert_eq!(
            extract_ok(&config, &valid),
            vec![("a".into(), 0x1234 as f64), ("b".into(), 2.5)]
        );
        // Truncated before the float field.
        extract_err_clears_out(&config, &valid[..3]);
        // A NaN float must reject the whole frame instead of producing a partial channel.
        let mut nan = valid.clone();
        nan[2..6].copy_from_slice(&f32::NAN.to_le_bytes());
        extract_err_clears_out(&config, &nan);
        // A finite raw value whose scaled result overflows to infinity is also rejected.
        let overflow = ExtractorConfig::BinaryOffset {
            fields: vec![BinaryFieldSpec {
                offset: 0,
                data_type: BinaryDataType::F64,
                endian: BinaryEndian::Little,
                name: "huge".into(),
                scale: f64::MAX,
                offset_value: 0.0,
            }],
        };
        extract_err_clears_out(&overflow, &10.0f64.to_le_bytes());
    }

    #[test]
    fn key_value_explicit_keys_are_all_required_and_duplicate_matches_use_last_value() {
        let explicit = ExtractorConfig::KeyValue {
            auto_discover: false,
            keys: vec!["temp".into(), "rpm".into()],
        };
        assert_eq!(
            extract_ok(&explicit, b"rpm=1200 temp=24.5\r\n"),
            vec![("temp".into(), 24.5), ("rpm".into(), 1200.0)]
        );
        extract_err_clears_out(&explicit, b"temp=24.5\r\n");
        extract_err_clears_out(&explicit, b"temp=24.5 rpm=abc\r\n");
        extract_err_clears_out(&explicit, b"rpm=1200 temp=1e999\r\n");

        assert_eq!(
            extract_ok(&explicit, b"temp=1 temp=2 rpm=3"),
            vec![("temp".into(), 2.0), ("rpm".into(), 3.0)]
        );

        // Configured keys stay mandatory when auto-discovery is also enabled; extra keys are
        // appended in discovery order.
        let hybrid = ExtractorConfig::KeyValue {
            auto_discover: true,
            keys: vec!["temp".into()],
        };
        assert_eq!(
            extract_ok(&hybrid, b"rpm=9 temp=4 hum=7"),
            vec![
                ("temp".into(), 4.0),
                ("rpm".into(), 9.0),
                ("hum".into(), 7.0)
            ]
        );
        extract_err_clears_out(&hybrid, b"rpm=9 hum=7");

        let auto = ExtractorConfig::KeyValue {
            auto_discover: true,
            keys: Vec::new(),
        };
        assert_eq!(
            extract_ok(&auto, b"a=1 b=2 a=3"),
            vec![("a".into(), 3.0), ("b".into(), 2.0)]
        );
    }

    #[test]
    fn compile_rejects_duplicate_configured_channel_names() {
        let duplicate_key_value = ExtractorConfig::KeyValue {
            auto_discover: false,
            keys: vec!["temp".into(), " temp ".into()],
        };
        assert!(CompiledExtractor::compile(&duplicate_key_value)
            .is_err_and(|error| error.contains("duplicate configured channel name")));

        assert!(CompiledExtractor::compile(&csv_config(&[("out", 0), (" out ", 1)])).is_err());
        assert!(CompiledExtractor::compile(&ExtractorConfig::Json {
            fields: vec![
                JsonFieldSpec {
                    path: "a".into(),
                    name: "x".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
                JsonFieldSpec {
                    path: "b".into(),
                    name: "x".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
            ],
        })
        .is_err_and(|error| error.contains("duplicate configured channel name")));
        assert!(CompiledExtractor::compile(&ExtractorConfig::Regex {
            pattern: r"(\d+) (\d+)".into(),
            channels: vec![
                RegexChannelSpec {
                    group: 1,
                    name: "x".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
                RegexChannelSpec {
                    group: 2,
                    name: "x".into(),
                    scale: 1.0,
                    offset: 0.0,
                },
            ],
        })
        .is_err_and(|error| error.contains("duplicate configured channel name")));
        assert!(CompiledExtractor::compile(&ExtractorConfig::BinaryOffset {
            fields: vec![
                BinaryFieldSpec {
                    offset: 0,
                    data_type: BinaryDataType::U8,
                    endian: BinaryEndian::Big,
                    name: "x".into(),
                    scale: 1.0,
                    offset_value: 0.0,
                },
                BinaryFieldSpec {
                    offset: 1,
                    data_type: BinaryDataType::U8,
                    endian: BinaryEndian::Big,
                    name: " x".into(),
                    scale: 1.0,
                    offset_value: 0.0,
                },
            ],
        })
        .is_err_and(|error| error.contains("duplicate configured channel name")));
    }

    #[test]
    fn compile_enforces_rust_owned_delimiter_and_pattern_limits() {
        let csv = |delimiter: &str| ExtractorConfig::Csv {
            delimiter: delimiter.into(),
            columns: vec![CsvColumnSpec {
                index: 0,
                name: "v".into(),
                scale: 1.0,
                offset: 0.0,
            }],
        };
        assert!(CompiledExtractor::compile(&csv("1234")).is_ok());
        assert!(CompiledExtractor::compile(&csv("12345")).is_err());
        assert!(CompiledExtractor::compile(&csv("")).is_err());

        let regex = |pattern: &str| ExtractorConfig::Regex {
            pattern: pattern.into(),
            channels: vec![RegexChannelSpec {
                group: 1,
                name: "v".into(),
                scale: 1.0,
                offset: 0.0,
            }],
        };
        assert!(CompiledExtractor::compile(&regex(&format!("(\\d){}", "x".repeat(508)))).is_ok());
        assert!(CompiledExtractor::compile(&regex(&format!("(\\d){}", "x".repeat(509)))).is_err());
    }

    #[test]
    fn compile_trims_channel_names_and_rejects_empty_or_non_finite_mappings() {
        let extracted = extract_ok(&csv_config(&[(" temp ", 0)]), b"5\n");
        assert_eq!(extracted, vec![("temp".into(), 5.0)]);

        assert!(CompiledExtractor::compile(&csv_config(&[("   ", 0)])).is_err());
        let non_finite_scale = ExtractorConfig::Csv {
            delimiter: ",".into(),
            columns: vec![CsvColumnSpec {
                index: 0,
                name: "v".into(),
                scale: f64::INFINITY,
                offset: 0.0,
            }],
        };
        assert!(CompiledExtractor::compile(&non_finite_scale).is_err());
    }
}
