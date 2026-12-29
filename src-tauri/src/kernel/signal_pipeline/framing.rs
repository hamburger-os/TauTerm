//! Bounded stateful byte framing for live and offline signal extraction.

use super::model::{
    FramingMode, MAX_FIXED_LENGTH, MAX_FRAMING_MAX_BYTES, MAX_LINE_DELIMITER_BYTES,
    MIN_FIXED_LENGTH, MIN_FRAMING_MAX_BYTES,
};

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
    /// After an oversized `Line` or headerless `Delimiter` frame overflowed before its terminator
    /// arrived, discard bytes until that terminator is seen instead of treating the remainder as
    /// a new frame. Start-delimited frames instead drop the partial frame and resync on the next
    /// start marker.
    discarding: bool,
}

impl ByteFramer {
    pub fn new(mode: &FramingMode) -> Result<Self, String> {
        let compiled = match mode {
            FramingMode::Line {
                delimiter,
                max_bytes,
            } => {
                if delimiter.is_empty() || delimiter.len() > MAX_LINE_DELIMITER_BYTES {
                    return Err(format!(
                        "line delimiter must be 1..={MAX_LINE_DELIMITER_BYTES} bytes"
                    ));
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
                if !(*length >= MIN_FIXED_LENGTH && *length <= MAX_FIXED_LENGTH) {
                    return Err(format!(
                        "fixed length must be {MIN_FIXED_LENGTH}..={MAX_FIXED_LENGTH} bytes"
                    ));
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
            discarding: false,
        })
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub fn clear(&mut self) {
        self.buf.clear();
        self.dropped_frames = 0;
        self.discarding = false;
    }

    /// A transport gap is an explicit discontinuity: discard any partial frame without touching
    /// the cumulative counters. The partial bytes are counted as one dropped frame so consumers
    /// can see that framing was interrupted rather than silently stitching bytes across the gap.
    pub fn reset_on_gap(&mut self) {
        let had_partial = !self.buf.is_empty();
        self.buf.clear();
        self.discarding = false;
        if had_partial {
            self.dropped_frames = self.dropped_frames.saturating_add(1);
        }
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
                        if self.discarding {
                            self.buf.drain(..pos + delim.len());
                            self.discarding = false;
                            continue;
                        }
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
                        if self.discarding {
                            // The oversized line continues; keep only a bounded empty buffer until
                            // its terminator arrives.
                            self.buf.clear();
                            break;
                        }
                        let partial_delim = trailing_prefix_len(&self.buf, &delim);
                        let mut payload_len = self.buf.len().saturating_sub(partial_delim);
                        // With a bare `\n` delimiter, a trailing `\r` is the CRLF artifact that
                        // will be stripped from the frame, not payload. Excluding it here keeps a
                        // frame of exactly `max_bytes` valid when `\r` and `\n` arrive in separate
                        // chunks.
                        if delim == b"\n" && self.buf.last() == Some(&b'\r') {
                            payload_len = payload_len.saturating_sub(1);
                        }
                        if payload_len > limit {
                            self.buf.clear();
                            self.discarding = true;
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
                                    self.discarding = false;
                                    if frame.len() > limit {
                                        self.dropped_frames = self.dropped_frames.saturating_add(1);
                                    } else if !frame.is_empty() {
                                        on_frame(&frame);
                                    }
                                } else {
                                    let payload = &self.buf[search_from..];
                                    let partial_end = trailing_prefix_len(payload, &end);
                                    if payload.len().saturating_sub(partial_end) > limit {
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
                        if self.discarding {
                            self.buf.drain(..end_pos + end.len());
                            self.discarding = false;
                            continue;
                        }
                        let frame = self.buf[..end_pos].to_vec();
                        self.buf.drain(..end_pos + end.len());
                        if frame.len() > limit {
                            self.dropped_frames = self.dropped_frames.saturating_add(1);
                        } else if !frame.is_empty() {
                            on_frame(&frame);
                        }
                    } else {
                        if self.discarding {
                            self.buf.clear();
                            break;
                        }
                        let partial_end = trailing_prefix_len(&self.buf, &end);
                        if self.buf.len().saturating_sub(partial_end) > limit {
                            self.buf.clear();
                            self.discarding = true;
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

/// Length of a suffix of `haystack` that is a proper prefix of `needle`.
///
/// Used so the byte limit applies to the payload, not to the bytes of a delimiter that happen to
/// be split across two reads.
fn trailing_prefix_len(haystack: &[u8], needle: &[u8]) -> usize {
    let max = needle.len().saturating_sub(1).min(haystack.len());
    for len in (1..=max).rev() {
        if haystack.ends_with(&needle[..len]) {
            return len;
        }
    }
    0
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect(framer: &mut ByteFramer, chunk: &[u8]) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        framer.push(chunk, |frame| frames.push(frame.to_vec()));
        frames
    }

    #[test]
    fn line_framing_handles_split_chunks_crlf_and_oversized_lines() {
        let mut framer = ByteFramer::new(&FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, b"one\r").is_empty());
        assert_eq!(
            collect(&mut framer, b"\ntwo\n"),
            vec![b"one".to_vec(), b"two".to_vec()]
        );
        assert!(collect(&mut framer, b"0123456789abcdefX\n").is_empty());
        assert_eq!(framer.dropped_frames(), 1);
    }

    #[test]
    fn delimiter_framing_extracts_between_start_and_end_across_chunks() {
        let mut framer = ByteFramer::new(&FramingMode::Delimiter {
            start_hex: Some("AA 55".into()),
            end_hex: "0D 0A".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, &[0x00, 0xAA]).is_empty());
        assert_eq!(
            collect(&mut framer, &[0x55, 0x10, 0x20, 0x0D, 0x0A]),
            vec![vec![0x10, 0x20]]
        );
        assert_eq!(framer.dropped_frames(), 0);
    }

    #[test]
    fn fixed_length_sync_header_and_gap_reset_do_not_expose_stitched_frames() {
        let mut framer = ByteFramer::new(&FramingMode::FixedLength {
            length: 4,
            sync_header_hex: Some("AA 55".into()),
        })
        .unwrap();
        assert!(collect(&mut framer, &[0x00, 0xAA]).is_empty());
        assert_eq!(
            collect(&mut framer, &[0x55, 0x01, 0x02]),
            vec![vec![0xAA, 0x55, 0x01, 0x02]]
        );

        let mut reset = ByteFramer::new(&FramingMode::FixedLength {
            length: 2,
            sync_header_hex: None,
        })
        .unwrap();
        assert!(collect(&mut reset, &[0x01]).is_empty());
        reset.reset_on_gap();
        assert_eq!(reset.dropped_frames(), 1);
        assert_eq!(collect(&mut reset, &[0x02, 0x03]), vec![vec![0x02, 0x03]]);
    }

    #[test]
    fn pass_through_emits_chunks_and_has_no_partial_state() {
        let mut framer = ByteFramer::new(&FramingMode::PassThrough).unwrap();
        assert_eq!(collect(&mut framer, b""), Vec::<Vec<u8>>::new());
        assert_eq!(collect(&mut framer, b"abc"), vec![b"abc".to_vec()]);
        framer.reset_on_gap();
        assert_eq!(framer.dropped_frames(), 0);
        assert_eq!(collect(&mut framer, b"def"), vec![b"def".to_vec()]);
    }

    #[test]
    fn line_overflow_discards_until_delimiter_instead_of_emitting_its_tail() {
        let mut framer = ByteFramer::new(&FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, b"01234567890123456789").is_empty());
        assert_eq!(framer.dropped_frames(), 1);
        // The remainder of the oversized line must be skipped, not emitted as a frame.
        assert_eq!(
            collect(&mut framer, b"tail\nnext\n"),
            vec![b"next".to_vec()]
        );
        assert_eq!(framer.dropped_frames(), 1);
    }

    #[test]
    fn delimiter_without_start_overflow_discards_until_end() {
        let mut framer = ByteFramer::new(&FramingMode::Delimiter {
            start_hex: None,
            end_hex: "0D 0A".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, b"12345678901234567890").is_empty());
        assert_eq!(framer.dropped_frames(), 1);
        assert_eq!(
            collect(&mut framer, b"tail\r\nok\r\n"),
            vec![b"ok".to_vec()]
        );
        assert_eq!(framer.dropped_frames(), 1);
    }

    #[test]
    fn line_delimiter_split_at_limit_does_not_drop_a_valid_frame() {
        let mut framer = ByteFramer::new(&FramingMode::Line {
            delimiter: "\r\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, b"1234567890123456\r").is_empty());
        assert_eq!(
            collect(&mut framer, b"\n"),
            vec![b"1234567890123456".to_vec()]
        );
        assert_eq!(framer.dropped_frames(), 0);
    }

    #[test]
    fn crlf_frame_at_exact_max_bytes_is_chunk_independent() {
        let max = 16usize;
        let payload = b"1234567890123456".to_vec();
        let second = b"next".to_vec();
        let mut wire = payload.clone();
        wire.extend_from_slice(b"\r\n");
        wire.extend_from_slice(&second);
        wire.extend_from_slice(b"\r\n");

        for split in 0..=wire.len() {
            let mut framer = ByteFramer::new(&FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: max,
            })
            .unwrap();
            let mut frames = Vec::new();
            framer.push(&wire[..split], |frame| frames.push(frame.to_vec()));
            framer.push(&wire[split..], |frame| frames.push(frame.to_vec()));
            assert_eq!(
                frames,
                vec![payload.clone(), second.clone()],
                "split at byte {split} must still emit both CRLF frames"
            );
            assert_eq!(framer.dropped_frames(), 0, "split at byte {split}");
        }
    }

    #[test]
    fn crlf_frame_one_byte_over_max_bytes_is_dropped_for_every_split() {
        let max = 16usize;
        let mut wire = b"12345678901234567".to_vec();
        wire.extend_from_slice(b"\r\n");
        wire.extend_from_slice(b"ok\r\n");

        for split in 0..=wire.len() {
            let mut framer = ByteFramer::new(&FramingMode::Line {
                delimiter: "\n".into(),
                max_bytes: max,
            })
            .unwrap();
            let mut frames = Vec::new();
            framer.push(&wire[..split], |frame| frames.push(frame.to_vec()));
            framer.push(&wire[split..], |frame| frames.push(frame.to_vec()));
            assert_eq!(
                frames,
                vec![b"ok".to_vec()],
                "split at byte {split} must drop the oversized CRLF line and keep the next one"
            );
            assert_eq!(framer.dropped_frames(), 1, "split at byte {split}");
        }
    }

    #[test]
    fn trailing_cr_at_limit_only_survives_when_it_is_a_real_crlf_artifact() {
        let mut framer = ByteFramer::new(&FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        // 16 payload bytes + CR arrive together; the LF is delayed.
        assert!(collect(&mut framer, b"1234567890123456\r").is_empty());
        assert_eq!(framer.dropped_frames(), 0);
        assert_eq!(
            collect(&mut framer, b"\n"),
            vec![b"1234567890123456".to_vec()]
        );

        // A trailing CR that is followed by more payload is still subject to the limit.
        let mut oversize = ByteFramer::new(&FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut oversize, b"1234567890123456\r").is_empty());
        // The delayed `\r` was not a CRLF artifact after all: the line is 17 payload bytes and
        // must be dropped; the following short line still passes.
        assert_eq!(collect(&mut oversize, b"X\nnext\n"), vec![b"next".to_vec()]);
        assert_eq!(oversize.dropped_frames(), 1);
    }

    #[test]
    fn delimiter_start_limit_is_measured_on_payload_and_chunk_independent() {
        let mut framer = ByteFramer::new(&FramingMode::Delimiter {
            start_hex: Some("AA 55".into()),
            end_hex: "0D 0A".into(),
            max_bytes: 16,
        })
        .unwrap();
        // Payload of exactly maxBytes with a partial end delimiter at the chunk boundary.
        let mut first = vec![0xAA, 0x55];
        first.extend_from_slice(&[0x41; 16]);
        first.push(0x0D);
        assert!(collect(&mut framer, &first).is_empty());
        assert_eq!(collect(&mut framer, &[0x0A]), vec![vec![0x41; 16]]);
        assert_eq!(framer.dropped_frames(), 0);

        // One byte over the payload limit must still be rejected when split across chunks.
        let mut too_long = vec![0xAA, 0x55];
        too_long.extend_from_slice(&[0x42; 16]);
        assert!(collect(&mut framer, &too_long).is_empty());
        assert_eq!(
            collect(&mut framer, &[0x43, 0x0D, 0x0A]),
            Vec::<Vec<u8>>::new()
        );
        assert_eq!(framer.dropped_frames(), 1);
    }

    #[test]
    fn reset_on_gap_clears_discarding_state_without_double_counting() {
        let mut framer = ByteFramer::new(&FramingMode::Line {
            delimiter: "\n".into(),
            max_bytes: 16,
        })
        .unwrap();
        assert!(collect(&mut framer, b"12345678901234567890").is_empty());
        assert_eq!(framer.dropped_frames(), 1);
        framer.reset_on_gap();
        assert_eq!(framer.dropped_frames(), 1);
        assert_eq!(collect(&mut framer, b"abc\n"), vec![b"abc".to_vec()]);
    }
}
