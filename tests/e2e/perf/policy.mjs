// Single source of truth for the real-WebView render/throughput benchmark.
//
// Imported by the WebdriverIO perf spec (which produces a measurement), by
// scripts/check-render-perf.mjs (which gates it) and by the gate self-tests.
// The baseline JSON files under tests/e2e/perf/baselines/ record measurements
// only; the workload shape and the threshold policy live here, in reviewable
// code, so a baseline refresh cannot silently relax the gate.

import { createHash } from "node:crypto";

export const SCHEMA_VERSION = 1;
export const MEASUREMENT_KIND = "tauterm-render-perf-measurement";
export const BASELINE_KIND = "tauterm-render-perf-baseline";

/**
 * Visual settings pinned through the app's own persisted preferences before the
 * benchmark creates its session. They are part of the workload signature: a run
 * with a different theme, performance mode, font, scrollback or renderer policy
 * is not comparable with a baseline recorded under these settings.
 */
export const VISUAL_SETTINGS = Object.freeze({
  theme: "spectrum-flow",
  performanceMode: "quality",
  fontSize: 14,
  bufferLines: 10000,
});

const FLOOD_PAYLOAD_PREFIX = "\u001b[2J\u001b[3J\u001b[H";
const FLOOD_DSR_QUERY = "\u001b[6n";

/**
 * Benchmark workload. The flood is a deterministic terminal stream delivered
 * over a real loopback Telnet connection into the real xterm surface; the echo
 * probe goes through the real SendBar UI and the loopback fixture.
 *
 * `flood.lines` of 10,000 fits the pinned 10,000-line scrollback. Lines are
 * shorter than the terminal width at the pinned 1440x900 E2E window so the
 * expected cursor position after the flood is the bottom-left cell.
 */
export const WORKLOAD = Object.freeze({
  id: "telnet-flood-and-ui-echo/v1",
  transport: "telnet-loopback",
  flood: Object.freeze({
    lines: 10000,
    prefix: "P",
    filler: "0123456789abcdefghij",
    indexDigits: 6,
    endMarker: " END",
  }),
  echo: Object.freeze({
    requestPrefix: "ECHO-REQ-",
    replyPrefix: "ECHO-OK-",
    replySuffix: " echoed",
  }),
  warmupRuns: 1,
  floodRuns: 7,
  echoRuns: 9,
  surfaces: Object.freeze(["auto", "cpu"]),
});

/** Fixed-width nonce so the flood payload size is identical on every run. */
export const NONCE_LENGTH = 14;

export function makeNonce(now = Date.now()) {
  return `N${String(now).padStart(NONCE_LENGTH - 1, "0")}`;
}

export function floodPayloadBytes(lines = WORKLOAD.flood.lines) {
  const { prefix, filler, indexDigits, endMarker } = WORKLOAD.flood;
  const regular = prefix.length + NONCE_LENGTH + 1 + indexDigits + 1 + filler.length;
  const last = regular + endMarker.length;
  return FLOOD_PAYLOAD_PREFIX.length + (lines - 1) * (regular + 2) + (last + 2) + FLOOD_DSR_QUERY.length;
}

/** Deterministic flood payload; the final line carries ` END` and the stream ends with a DSR query. */
export function makeFloodPayload(nonce, lines = WORKLOAD.flood.lines) {
  if (typeof nonce !== "string" || nonce.length !== NONCE_LENGTH) {
    throw new Error(`flood nonce must be ${NONCE_LENGTH} characters, got ${JSON.stringify(nonce)}`);
  }
  const { prefix, filler, indexDigits, endMarker } = WORKLOAD.flood;
  let payload = FLOOD_PAYLOAD_PREFIX;
  for (let index = 0; index < lines; index += 1) {
    const last = index === lines - 1;
    payload += `${prefix}${nonce} ${String(index).padStart(indexDigits, "0")} ${filler}${last ? endMarker : ""}\r\n`;
  }
  return payload + FLOOD_DSR_QUERY;
}

/** Text the DOM (CPU) surface must show once the final flood line has been painted. */
export function floodSentinel(nonce, lines = WORKLOAD.flood.lines) {
  const { prefix, filler, indexDigits, endMarker } = WORKLOAD.flood;
  return `${prefix}${nonce} ${String(lines - 1).padStart(indexDigits, "0")} ${filler}${endMarker}`;
}

export function makeEchoToken(now, sequence) {
  return `${WORKLOAD.echo.requestPrefix}${now}-${sequence}`;
}

export function echoTokenBase(token) {
  if (!token.startsWith(WORKLOAD.echo.requestPrefix)) throw new Error(`not an echo token: ${token}`);
  return token.slice(WORKLOAD.echo.requestPrefix.length);
}

/** What the fixture writes back for an echo request: the marker line plus a DSR query. */
export function echoReplyFor(base) {
  return `${WORKLOAD.echo.replyPrefix}${base}${WORKLOAD.echo.replySuffix}\r\n${FLOOD_DSR_QUERY}`;
}

export function echoSentinel(base) {
  return `${WORKLOAD.echo.replyPrefix}${base}`;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The workload descriptor recorded in every measurement and baseline. */
export function workloadDescriptor() {
  return {
    id: WORKLOAD.id,
    transport: WORKLOAD.transport,
    floodLines: WORKLOAD.flood.lines,
    floodFiller: WORKLOAD.flood.filler,
    floodEndMarker: WORKLOAD.flood.endMarker,
    floodPayloadBytes: floodPayloadBytes(),
    warmupRuns: WORKLOAD.warmupRuns,
    floodRuns: WORKLOAD.floodRuns,
    echoRuns: WORKLOAD.echoRuns,
    surfaces: [...WORKLOAD.surfaces],
    echoRequestPrefix: WORKLOAD.echo.requestPrefix,
    visual: { ...VISUAL_SETTINGS },
  };
}

export function workloadSignature() {
  return createHash("sha256").update(stableStringify(workloadDescriptor())).digest("hex");
}

export function stableEqual(left, right) {
  return stableStringify(left) === stableStringify(right);
}

/** Nearest-rank percentiles plus raw samples; values are rounded to two decimals. */
export function summarize(values, { digits = 2 } = {}) {
  const numbers = values.filter(value => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const round = value => Number(value.toFixed(digits));
  const rank = (p) => numbers[Math.min(numbers.length - 1, Math.max(0, Math.ceil(p * numbers.length) - 1))];
  return {
    n: numbers.length,
    min: round(numbers[0]),
    p50: round(rank(0.5)),
    p95: round(rank(0.95)),
    max: round(numbers[numbers.length - 1]),
    samples: numbers.map(round),
  };
}

/**
 * Absolute limits: independent of any baseline and of the runner class.
 *
 * They are intentionally loose: the recorded baselines are a developer Windows
 * 11 host, the `github-hosted-windows-2025` runner and the
 * `selfhosted-windows-x64` class (see tests/e2e/perf/baselines/). The floors are
 * derived from those measured baselines with a wide safety factor so they catch
 * pathological stalls (a dead write pipeline, a synchronous multi-second
 * block, a run that never paints) without turning shared hosted-runner
 * variance into red builds. Tighter relative limits are enforced only against
 * a baseline recorded on the same environment class.
 */
export const HARD_FLOORS = Object.freeze({
  flood: Object.freeze({
    parseMsP95Max: 3000,
    throughputMiBPerSecP50Min: 0.15,
    frameGapP95MsP50Max: 250,
    longestFrameGapMsMax: 2500,
    paintMsP95Max: 3000,
  }),
  echo: Object.freeze({
    roundTripMsP95Max: 2500,
    paintMsP95Max: 2500,
  }),
});

/**
 * Relative limits applied when a baseline exists for the measured environment
 * class (same runner class, OS, architecture, WebView major, renderer and
 * workload signature). A 3x latency regression or a 3x throughput drop fails.
 */
export const RELATIVE_LIMITS = Object.freeze({
  maxLatencyRatio: 3,
  minThroughputRatio: 1 / 3,
});

export const MINIMUM_SAMPLES = Object.freeze({
  flood: WORKLOAD.floodRuns,
  echo: WORKLOAD.echoRuns,
});

/** Surface keys as written to the measurement; `cpu` is the DOM renderer. */
export const SURFACE_KEYS = WORKLOAD.surfaces;
