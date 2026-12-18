// Frozen workload and budgets for the real-WebView Session Library 10k gate.
// The dataset is generated inside Rust (`seed_e2e_benchmark_library`) in one transaction:
// 10,000 serial assets, 100 folders (10 roots + 90 children), 50 tags, favorites every 10th.
export const LIBRARY_PERF_WORKLOAD = Object.freeze({
  id: "session-library-10k/v1",
  assets: 10000,
  folders: 100,
  tags: 50,
  warmupRuns: 1,
  measuredRuns: 5,
  metrics: Object.freeze(["flatViewMs", "tagViewMs", "searchMs", "scrollToEndMs"]),
});

export const LIBRARY_PERF_MEASUREMENT_KIND = "tauterm-session-library-10k-measurement";
export const LIBRARY_PERF_BASELINE_KIND = "tauterm-session-library-10k-baseline";
export const LIBRARY_PERF_SCHEMA_VERSION = 1;

export function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return {
    n: sorted.length,
    min: sorted[0],
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted.at(-1),
    samples: sorted,
  };
}
