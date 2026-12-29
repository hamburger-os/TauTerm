//! Bounded per-channel 10k ring buffer, rolling stats, min-max envelope downsampler, and CSV export.

use atomic_write_file::AtomicWriteFile;
use std::collections::VecDeque;
use std::io::{BufWriter, Write};
use std::path::Path;

use super::model::{
    SignalChannelSnapshot, SignalGap, SignalPoint, MAX_RETAINED_GAPS_PER_CHANNEL,
    MAX_RING_POINTS_PER_CHANNEL, MAX_SIGNAL_CHANNELS,
};

pub struct ChannelRingBuffer {
    pub name: String,
    points: VecDeque<SignalPoint>,
    gaps: VecDeque<SignalGap>,
    total_samples: u64,
}

impl ChannelRingBuffer {
    pub fn new(name: String) -> Self {
        Self {
            name,
            points: VecDeque::with_capacity(256),
            gaps: VecDeque::new(),
            total_samples: 0,
        }
    }

    pub fn push(&mut self, t_ms: f64, value: f64) {
        if !t_ms.is_finite() || !value.is_finite() {
            return;
        }
        if self.points.len() >= MAX_RING_POINTS_PER_CHANNEL {
            self.points.pop_front();
        }
        self.points.push_back(SignalPoint { t_ms, value });
        self.total_samples = self.total_samples.saturating_add(1);
    }

    /// Retain one bounded discontinuity marker. The newest gaps win; older markers are evicted
    /// first so a long noisy capture cannot grow a snapshot without bound.
    pub fn push_gap(&mut self, gap: SignalGap) {
        if !gap.t_ms.is_finite() {
            return;
        }
        if self.gaps.len() >= MAX_RETAINED_GAPS_PER_CHANNEL {
            self.gaps.pop_front();
        }
        self.gaps.push_back(gap);
    }

    /// Downsample using min-max envelope buckets so visual peaks and troughs are never clipped.
    pub fn downsample_envelope(&self, max_points: usize) -> Vec<SignalPoint> {
        let n = self.points.len();
        if n == 0 {
            return Vec::new();
        }
        let limit = max_points.max(4);
        if n <= limit {
            return self.points.iter().copied().collect();
        }
        // Always retain first and last points; divide middle into `buckets` min-max pairs.
        let buckets = ((limit.saturating_sub(2)) / 2).max(1);
        let mut out = Vec::with_capacity(buckets * 2 + 2);
        if let Some(&first) = self.points.front() {
            out.push(first);
        }
        let inner_len = n - 2;
        for b in 0..buckets {
            let start = 1 + (b * inner_len) / buckets;
            let end = 1 + ((b + 1) * inner_len) / buckets;
            if start >= end || start >= n - 1 {
                continue;
            }
            let mut min_pt = self.points[start];
            let mut max_pt = self.points[start];
            let mut min_idx = start;
            let mut max_idx = start;
            for (idx, &pt) in self
                .points
                .iter()
                .enumerate()
                .take(end.min(n - 1))
                .skip(start + 1)
            {
                if pt.value < min_pt.value {
                    min_pt = pt;
                    min_idx = idx;
                }
                if pt.value > max_pt.value {
                    max_pt = pt;
                    max_idx = idx;
                }
            }
            if min_idx == max_idx {
                out.push(min_pt);
            } else if min_idx < max_idx {
                out.push(min_pt);
                out.push(max_pt);
            } else {
                out.push(max_pt);
                out.push(min_pt);
            }
        }
        if let Some(&last) = self.points.back() {
            out.push(last);
        }
        out
    }

    pub fn snapshot(&self, max_points: usize) -> SignalChannelSnapshot {
        let mut min = f64::INFINITY;
        let mut max = f64::NEG_INFINITY;
        let mut sum = 0.0;
        for pt in &self.points {
            if pt.value < min {
                min = pt.value;
            }
            if pt.value > max {
                max = pt.value;
            }
            sum += pt.value;
        }
        let count = self.points.len();
        let latest = self.points.back().map_or(0.0, |p| p.value);
        let avg = if count > 0 { sum / (count as f64) } else { 0.0 };
        if !min.is_finite() {
            min = 0.0;
        }
        if !max.is_finite() {
            max = 0.0;
        }
        let hz = self.estimate_hz();
        SignalChannelSnapshot {
            name: self.name.clone(),
            latest,
            min,
            max,
            avg,
            sample_count: self.total_samples,
            hz,
            points: self.downsample_envelope(max_points),
            gaps: self.gaps.iter().copied().collect(),
        }
    }

    fn estimate_hz(&self) -> f64 {
        let n = self.points.len();
        if n < 2 {
            return 0.0;
        }
        // Compute rate over the recent trailing window (up to 64 points) for responsive Hz readout.
        let window_start = n.saturating_sub(64);
        let first_t = self.points[window_start].t_ms;
        let last_t = self.points[n - 1].t_ms;
        let span_s = (last_t - first_t) / 1000.0;
        if span_s <= 1e-6 {
            return 0.0;
        }
        ((n - 1 - window_start) as f64) / span_s
    }
}

/// Ordered collection of up to `MAX_SIGNAL_CHANNELS` channel rings.
#[derive(Default)]
pub struct SignalStore {
    channels: Vec<ChannelRingBuffer>,
    pub parse_errors: u64,
    pub total_frames: u64,
    pub dropped_channel_samples: u64,
}

impl SignalStore {
    pub fn clear(&mut self) {
        self.channels.clear();
        self.parse_errors = 0;
        self.total_frames = 0;
        self.dropped_channel_samples = 0;
    }

    /// Record a sample for `channel_name`, creating the channel on first sight.
    ///
    /// Once `MAX_SIGNAL_CHANNELS` distinct channels exist, further samples are dropped and counted
    /// in `dropped_channel_samples`; channels are never silently merged or discarded.
    pub fn push_sample(&mut self, t_ms: f64, channel_name: &str, value: f64) {
        if !t_ms.is_finite() || !value.is_finite() || channel_name.trim().is_empty() {
            return;
        }
        if let Some(existing) = self.channels.iter_mut().find(|c| c.name == channel_name) {
            existing.push(t_ms, value);
            return;
        }
        if self.channels.len() >= MAX_SIGNAL_CHANNELS {
            self.dropped_channel_samples = self.dropped_channel_samples.saturating_add(1);
            return;
        }
        let mut ring = ChannelRingBuffer::new(channel_name.to_string());
        ring.push(t_ms, value);
        self.channels.push(ring);
    }

    /// Record a discontinuity on every existing channel (transport/DataPlane gap, side-channel
    /// gap epoch, or a forced boundary marker). Gaps before the first channel exists are still
    /// accounted in `dropped_frames` but have no timeline to attach to yet.
    pub fn record_gap(&mut self, t_ms: f64, dropped_events: u64, dropped_bytes: u64) {
        if !t_ms.is_finite() {
            return;
        }
        let gap = SignalGap {
            t_ms,
            dropped_events,
            dropped_bytes,
        };
        for channel in &mut self.channels {
            channel.push_gap(gap);
        }
    }

    /// Record a discontinuity that belongs to one named channel, for example a failed Modbus
    /// Watch poll. The channel is created as a gap-only placeholder when it has not produced a
    /// sample yet so the failure stays visible in snapshots.
    pub fn record_channel_gap(
        &mut self,
        t_ms: f64,
        channel_name: &str,
        dropped_events: u64,
        dropped_bytes: u64,
    ) {
        if !t_ms.is_finite() || channel_name.trim().is_empty() {
            return;
        }
        let gap = SignalGap {
            t_ms,
            dropped_events,
            dropped_bytes,
        };
        if let Some(existing) = self.channels.iter_mut().find(|c| c.name == channel_name) {
            existing.push_gap(gap);
            return;
        }
        if self.channels.len() >= MAX_SIGNAL_CHANNELS {
            self.dropped_channel_samples = self.dropped_channel_samples.saturating_add(1);
            return;
        }
        let mut ring = ChannelRingBuffer::new(channel_name.to_string());
        ring.push_gap(gap);
        self.channels.push(ring);
    }

    pub fn snapshots(&self, max_points: usize) -> Vec<SignalChannelSnapshot> {
        self.channels
            .iter()
            .map(|ch| ch.snapshot(max_points))
            .collect()
    }

    /// Export all retained points (up to 10k per channel) to a UTF-8 CSV file (`channel,t_ms,value`).
    pub fn export_csv(&self, dest: &Path) -> Result<usize, String> {
        let file = AtomicWriteFile::open(dest)
            .map_err(|error| format!("create CSV file failed: {error}"))?;
        let mut writer = BufWriter::new(file);
        writeln!(writer, "channel,t_ms,value")
            .map_err(|error| format!("write CSV header failed: {error}"))?;
        let mut rows = 0usize;
        for ch in &self.channels {
            let escaped_name = escape_csv_field(&ch.name);
            for pt in &ch.points {
                writeln!(writer, "{escaped_name},{:.3},{}", pt.t_ms, pt.value)
                    .map_err(|error| format!("write CSV row failed: {error}"))?;
                rows += 1;
            }
        }
        writer
            .into_inner()
            .map_err(|error| format!("flush CSV failed: {error}"))?
            .commit()
            .map_err(|error| format!("commit CSV failed: {error}"))?;
        Ok(rows)
    }
}

fn escape_csv_field(raw: &str) -> String {
    if raw.contains(',') || raw.contains('"') || raw.contains('\n') || raw.contains('\r') {
        format!("\"{}\"", raw.replace('"', "\"\""))
    } else {
        raw.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excess_channels_are_counted_instead_of_silently_dropped() {
        let mut store = SignalStore::default();
        for index in 0..MAX_SIGNAL_CHANNELS {
            store.push_sample(0.0, &format!("ch{index}"), index as f64);
        }
        assert_eq!(store.channels.len(), MAX_SIGNAL_CHANNELS);
        assert_eq!(store.dropped_channel_samples, 0);

        store.push_sample(1.0, "overflow", 1.0);
        store.push_sample(2.0, "overflow", 2.0);
        assert_eq!(store.channels.len(), MAX_SIGNAL_CHANNELS);
        assert_eq!(store.dropped_channel_samples, 2);

        // Existing channels keep accepting samples after the cap was hit.
        store.push_sample(3.0, "ch0", 99.0);
        let snapshot = store.snapshots(10);
        assert_eq!(snapshot[0].sample_count, 2);
        assert_eq!(snapshot[0].latest, 99.0);

        store.clear();
        assert_eq!(store.dropped_channel_samples, 0);
    }

    #[test]
    fn retained_gaps_are_capped_per_channel_and_keep_the_newest() {
        let mut store = SignalStore::default();
        store.push_sample(0.0, "ch", 1.0);
        for index in 0..(MAX_RETAINED_GAPS_PER_CHANNEL + 10) {
            store.record_gap(index as f64, 1, 2);
        }
        let snapshot = store.snapshots(10);
        assert_eq!(snapshot[0].gaps.len(), MAX_RETAINED_GAPS_PER_CHANNEL);
        assert_eq!(snapshot[0].gaps.first().unwrap().t_ms, 10.0);
        assert_eq!(
            snapshot[0].gaps.last().unwrap().t_ms,
            (MAX_RETAINED_GAPS_PER_CHANNEL + 9) as f64
        );
        assert_eq!(snapshot[0].gaps[0].dropped_events, 1);
        assert_eq!(snapshot[0].gaps[0].dropped_bytes, 2);
    }

    #[test]
    fn failed_channel_gap_creates_a_visible_placeholder_channel() {
        let mut store = SignalStore::default();
        store.record_channel_gap(5.0, "watch_a", 1, 0);
        let snapshot = store.snapshots(10);
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].name, "watch_a");
        assert!(snapshot[0].points.is_empty());
        assert_eq!(snapshot[0].sample_count, 0);
        assert_eq!(snapshot[0].gaps.len(), 1);
        assert_eq!(snapshot[0].gaps[0].dropped_events, 1);

        store.push_sample(10.0, "watch_a", 3.5);
        let snapshot = store.snapshots(10);
        assert_eq!(snapshot[0].points.len(), 1);
        assert_eq!(snapshot[0].gaps.len(), 1);
    }
}
