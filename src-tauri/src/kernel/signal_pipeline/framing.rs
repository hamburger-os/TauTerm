//! Bounded stateful byte framing for live and offline signal extraction.

use super::model::{FramingMode, MAX_FRAMING_MAX_BYTES, MIN_FRAMING_MAX_BYTES};

/// Decode whitespace/separator-tolerant hex strings (e.g. `"AA 55"`, `"0x0d,0x0a"`).
pub fn parse_hex_bytes(input: &str) -> Result<Vec<u8>, String> {
    let mut clean = String::with_capacity(input.len());
    for token in input.split(|c: char| c.is_whitespace() || c == ',' || c == ':' || c == '-') {
        if token.is_empty() {
            continue;
        }
        let stripped = token
            .strip_prefix("0x")
            .or_else(|| token.strip_prefix("0X"))
            .unwrap_or(token);
        clean.push_str(stripped);
    }
    if clean.is_empty() {
        return Err("hex sequence cannot be empty".into());
    }
    if !clean.len().is_multiple_of(2) {
        return Err("hex sequence must have an even number of nibbles".into());
    }
    let mut out = Vec::with_capacity(clean.len() / 2);
    let bytes = clean.as_bytes();
    for pair in bytes.as_chunks::<2>().0 {
        let s = std::str::from_utf8(pair).map_err(|_| "invalid hex character".to_string())?;
        let val = u8::from_str_radix(s, 16).map_err(|_| format!("invalid hex byte: {s}"))?;
        out.push(val);
    }
    Ok(out)
}

enum CompiledFraming {
    Line {
        delimiter: Vec<u8>,
        max_bytes: usize,
    },
    Delimiter {
        start: Option<Vec<u8>>,
        end: Vec<u8>,
        max_bytes: usize,
    },
    FixedLength {
        length: usize,
        sync: Option<Vec<u8>>,
    },
    PassThrough,
}

pub struct ByteFramer {
    mode: CompiledFraming,
    buf: Vec<u8>,
    dropped_frames: u64,
}

impl ByteFramer {
    pub fn new(mode: &FramingMode) -> Result<Self, String> {
        let compiled = match mode {
            FramingMode::Line {
                delimiter,
                max_bytes,
            } => {
                if delimiter.is_empty() || delimiter.len() > 16 {
                    return Err("line delimiter must be 1..=16 bytes".into());
                }
                if !(*max_bytes >= MIN_FRAMING_MAX_BYTES && *max_bytes <= MAX_FRAMING_MAX_BYTES) {
                    return Err(format!(
                        "line framing maxBytes must be {MIN_FRAMING_MAX_BYTES}..={MAX_FRAMING_MAX_BYTES}"
                    ));
                }
                CompiledFraming::Line {
                    delimiter: delimiter.as_bytes().to_vec(),
                    max_bytes: *max_bytes,
                }
            }
            FramingMode::Delimiter {
                start_hex,
                end_hex,
                max_bytes,
            } => {
                let end = parse_hex_bytes(end_hex).map_err(|e| format!("invalid endHex: {e}"))?;
                let start = match start_hex
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw) => {
                        Some(parse_hex_bytes(raw).map_err(|e| format!("invalid startHex: {e}"))?)
                    }
                    None => None,
                };
                if !(*max_bytes >= MIN_FRAMING_MAX_BYTES && *max_bytes <= MAX_FRAMING_MAX_BYTES) {
                    return Err(format!(
                        "delimiter framing maxBytes must be {MIN_FRAMING_MAX_BYTES}..={MAX_FRAMING_MAX_BYTES}"
                    ));
                }
                CompiledFraming::Delimiter {
                    start,
                    end,
                    max_bytes: *max_bytes,
                }
            }
            FramingMode::FixedLength {
                length,
                sync_header_hex,
            } => {
                if *length == 0 || *length > 4096 {
                    return Err("fixed length must be 1..=4096 bytes".into());
                }
                let sync = match sync_header_hex
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(raw) => {
                        let bytes = parse_hex_bytes(raw)
                            .map_err(|e| format!("invalid syncHeaderHex: {e}"))?;
                        if bytes.len() > *length {
                            return Err(
                                "sync header cannot be longer than fixed frame length".into()
                            );
                        }
                        Some(bytes)
                    }
                    None => None,
                };
                CompiledFraming::FixedLength {
                    length: *length,
                    sync,
                }
            }
            FramingMode::PassThrough => CompiledFraming::PassThrough,
        };

        Ok(Self {
            mode: compiled,
            buf: Vec::new(),
            dropped_frames: 0,
        })
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub fn clear(&mut self) {
        self.buf.clear();
        self.dropped_frames = 0;
    }

    /// Feed raw bytes and invoke `on_frame` for each complete frame.
    pub fn push(&mut self, chunk: &[u8], mut on_frame: impl FnMut(&[u8])) {
        if chunk.is_empty() {
            return;
        }
        match &self.mode {
            CompiledFraming::PassThrough => {
                on_frame(chunk);
            }
            CompiledFraming::Line {
                delimiter,
                max_bytes,
            } => {
                let delim = delimiter.clone();
                let limit = *max_bytes;
                self.buf.extend_from_slice(chunk);
                loop {
                    if let Some(pos) = find_subslice(&self.buf, &delim) {
                        let mut frame = self.buf[..pos].to_vec();
                        // Strip trailing '\r' when using '\n' delimiter on CRLF lines.
                        if delim == b"\n" && frame.last() == Some(&b'\r') {
                            frame.pop();
                        }
                        self.buf.drain(..pos + delim.len());
                        if frame.len() > limit {
                            self.dropped_frames = self.dropped_frames.saturating_add(1);
                        } else if !frame.is_empty() {
                            on_frame(&frame);
                        }
                    } else {
                        if self.buf.len() > limit {
                            self.buf.clear();
                            self.dropped_frames = self.dropped_frames.saturating_add(1);
                        }
                        break;
                    }
                }
            }
            CompiledFraming::Delimiter {
                start,
                end,
                max_bytes,
            } => {
                let start = start.clone();
                let end = end.clone();
                let limit = *max_bytes;
                self.buf.extend_from_slice(chunk);
                loop {
                    if let Some(start_seq) = &start {
                        match find_subslice(&self.buf, start_seq) {
                            Some(start_pos) => {
                                if start_pos > 0 {
                                    self.buf.drain(..start_pos);
                                }
                                let search_from = start_seq.len();
                                if let Some(rel_end) = find_subslice(&self.buf[search_from..], &end)
                                {
                                    let frame =
                                        self.buf[search_from..search_from + rel_end].to_vec();
                                    self.buf.drain(..search_from + rel_end + end.len());
                                    if frame.len() > limit {
                                        self.dropped_frames = self.dropped_frames.saturating_add(1);
                                    } else if !frame.is_empty() {
                                        on_frame(&frame);
                                    }
                                } else {
                                    if self.buf.len() > limit {
                                        self.buf.clear();
                                        self.dropped_frames = self.dropped_frames.saturating_add(1);
                                    }
                                    break;
                                }
                            }
                            None => {
                                // Retain only up to `start_seq.len() - 1` trailing bytes for partial header.
                                let keep = start_seq.len().saturating_sub(1);
                                if self.buf.len() > keep {
                                    let drop_len = self.buf.len() - keep;
                                    self.buf.drain(..drop_len);
                                }
                                break;
                            }
                        }
                    } else if let Some(end_pos) = find_subslice(&self.buf, &end) {
                        let frame = self.buf[..end_pos].to_vec();
                        self.buf.drain(..end_pos + end.len());
                        if frame.len() > limit {
                            self.dropped_frames = self.dropped_frames.saturating_add(1);
                        } else if !frame.is_empty() {
                            on_frame(&frame);
                        }
                    } else {
                        if self.buf.len() > limit {
                            self.buf.clear();
                            self.dropped_frames = self.dropped_frames.saturating_add(1);
                        }
                        break;
                    }
                }
            }
            CompiledFraming::FixedLength { length, sync } => {
                let frame_len = *length;
                let sync = sync.clone();
                self.buf.extend_from_slice(chunk);
                loop {
                    if let Some(sync_seq) = &sync {
                        match find_subslice(&self.buf, sync_seq) {
                            Some(pos) => {
                                if pos > 0 {
                                    self.buf.drain(..pos);
                                }
                                if self.buf.len() >= frame_len {
                                    let frame = self.buf[..frame_len].to_vec();
                                    self.buf.drain(..frame_len);
                                    on_frame(&frame);
                                } else {
                                    break;
                                }
                            }
                            None => {
                                let keep = sync_seq.len().saturating_sub(1);
                                if self.buf.len() > keep {
                                    let drop_len = self.buf.len() - keep;
                                    self.buf.drain(..drop_len);
                                }
                                break;
                            }
                        }
                    } else if self.buf.len() >= frame_len {
                        let frame = self.buf[..frame_len].to_vec();
                        self.buf.drain(..frame_len);
                        on_frame(&frame);
                    } else {
                        break;
                    }
                }
            }
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
