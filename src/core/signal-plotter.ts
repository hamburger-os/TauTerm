/**
 * Pure Signal Plotter domain logic: built-in ExtractorProfile presets, viewport math,
 * zoom/pan clamping, O(log N) nearest-sample lookup, and compact value formatting.
 */

import type { ExtractorConfig } from "./generated/ExtractorConfig.ts";
import type { FramingMode } from "./generated/FramingMode.ts";
import type { SignalChannelSnapshot } from "./generated/SignalChannelSnapshot.ts";
import type { SignalPoint } from "./generated/SignalPoint.ts";

export const EXTRACTOR_PROFILES_CONFIG_KEY = "assets.v2.extractor_profiles";

export interface ExtractorProfile {
  id: string;
  name: string;
  builtin: boolean;
  framing: FramingMode;
  extractor: ExtractorConfig;
  updatedAt: number;
}

export const PLOT_CHANNEL_COLORS: readonly string[] = [
  "#0B8AFF", // Spectrum Blue
  "#02BE66", // Spectrum Green
  "#F4BA00", // Spectrum Yellow
  "#FE3734", // Spectrum Red
  "#A78BFA", // Soft Violet
  "#22D3EE", // Bright Cyan
  "#FB923C", // Warm Amber
  "#F472B6", // Rose Pink
];

export const BUILTIN_EXTRACTOR_PROFILES: readonly ExtractorProfile[] = [
  {
    id: "builtin-kv-auto",
    name: "Key-Value Auto (k=v / k:v)",
    builtin: true,
    framing: { kind: "line", delimiter: "\n", maxBytes: 16384 },
    extractor: { kind: "key_value", autoDiscover: true, keys: [] },
    updatedAt: 0,
  },
  {
    id: "builtin-csv-3ch",
    name: "CSV 3-Channel (c0, c1, c2)",
    builtin: true,
    framing: { kind: "line", delimiter: "\n", maxBytes: 16384 },
    extractor: {
      kind: "csv",
      delimiter: ",",
      columns: [
        { index: 0, name: "ch1", scale: 1, offset: 0 },
        { index: 1, name: "ch2", scale: 1, offset: 0 },
        { index: 2, name: "ch3", scale: 1, offset: 0 },
      ],
    },
    updatedAt: 0,
  },
  {
    id: "builtin-json-sensor",
    name: "JSON Sensor (temp / hum / volt)",
    builtin: true,
    framing: { kind: "line", delimiter: "\n", maxBytes: 16384 },
    extractor: {
      kind: "json",
      fields: [
        { path: "temp", name: "temp", scale: 1, offset: 0 },
        { path: "hum", name: "hum", scale: 1, offset: 0 },
        { path: "volt", name: "volt", scale: 1, offset: 0 },
      ],
    },
    updatedAt: 0,
  },
  {
    id: "builtin-binary-u16-le",
    name: "Binary Fixed 4B (u16 LE × 2)",
    builtin: true,
    framing: { kind: "fixed_length", length: 4 },
    extractor: {
      kind: "binary_offset",
      fields: [
        { offset: 0, dataType: "u16", endian: "little", name: "ch1", scale: 1, offsetValue: 0 },
        { offset: 2, dataType: "u16", endian: "little", name: "ch2", scale: 1, offsetValue: 0 },
      ],
    },
    updatedAt: 0,
  },
];

export interface PlotViewport {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export function sanitizeStoredProfiles(raw: unknown): ExtractorProfile[] {
  if (!Array.isArray(raw)) return [];
  const valid: ExtractorProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== "string"
      || !rec.id
      || typeof rec.name !== "string"
      || !rec.name.trim()
      || !rec.framing
      || typeof rec.framing !== "object"
      || !rec.extractor
      || typeof rec.extractor !== "object"
    ) {
      continue;
    }
    valid.push({
      id: rec.id,
      name: rec.name.trim(),
      builtin: false,
      framing: rec.framing as FramingMode,
      extractor: rec.extractor as ExtractorConfig,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : 0,
    });
  }
  return valid;
}

export function mergeExtractorProfiles(personal: readonly ExtractorProfile[]): ExtractorProfile[] {
  return [...BUILTIN_EXTRACTOR_PROFILES, ...personal.filter(p => !p.builtin)];
}

/** Compute bounding X/Y extents across all visible channels with gentle vertical padding. */
export function computeAutoViewport(
  channels: readonly Pick<SignalChannelSnapshot, "name" | "points">[],
  hiddenNames: ReadonlySet<string> = new Set(),
  xRangeOverride?: { xMin: number; xMax: number } | null,
): PlotViewport | null {
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  for (const ch of channels) {
    if (hiddenNames.has(ch.name)) continue;
    for (const pt of ch.points) {
      if (!Number.isFinite(pt.tMs) || !Number.isFinite(pt.value)) continue;
      if (pt.tMs < xMin) xMin = pt.tMs;
      if (pt.tMs > xMax) xMax = pt.tMs;
      if (xRangeOverride && (pt.tMs < xRangeOverride.xMin || pt.tMs > xRangeOverride.xMax)) {
        continue;
      }
      if (pt.value < yMin) yMin = pt.value;
      if (pt.value > yMax) yMax = pt.value;
    }
  }

  if (!Number.isFinite(xMin) || !Number.isFinite(xMax)) return null;

  const finalXMin = xRangeOverride ? xRangeOverride.xMin : xMin;
  let finalXMax = xRangeOverride ? xRangeOverride.xMax : xMax;
  if (finalXMax <= finalXMin) finalXMax = finalXMin + 1000;

  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = -1;
    yMax = 1;
  } else if (Math.abs(yMax - yMin) < 1e-9) {
    const pad = Math.max(1, Math.abs(yMin) * 0.1);
    yMin -= pad;
    yMax += pad;
  } else {
    const pad = (yMax - yMin) * 0.08;
    yMin -= pad;
    yMax += pad;
  }

  return { xMin: finalXMin, xMax: finalXMax, yMin, yMax };
}

/** Zoom `[currentMin, currentMax]` around `anchorRatio` (0..1) within `[fullMin, fullMax]`. */
export function zoomTimeRange(
  currentMin: number,
  currentMax: number,
  fullMin: number,
  fullMax: number,
  anchorRatio: number,
  zoomFactor: number,
): { xMin: number; xMax: number } | null {
  const fullSpan = Math.max(1, fullMax - fullMin);
  const currentSpan = Math.max(1, currentMax - currentMin);
  const nextSpan = Math.max(Math.min(fullSpan, 10), Math.min(fullSpan, currentSpan * zoomFactor));
  if (nextSpan >= fullSpan * 0.999) {
    return null; // Reset to full auto range.
  }
  const clampedAnchor = Math.max(0, Math.min(1, anchorRatio));
  const anchorT = currentMin + currentSpan * clampedAnchor;
  let nextMin = anchorT - nextSpan * clampedAnchor;
  let nextMax = nextMin + nextSpan;
  if (nextMin < fullMin) {
    nextMin = fullMin;
    nextMax = fullMin + nextSpan;
  }
  if (nextMax > fullMax) {
    nextMax = fullMax;
    nextMin = fullMax - nextSpan;
  }
  return { xMin: nextMin, xMax: nextMax };
}

/** Pan `[currentMin, currentMax]` horizontally by `deltaRatio` of current span, clamped to full bounds. */
export function panTimeRange(
  currentMin: number,
  currentMax: number,
  fullMin: number,
  fullMax: number,
  deltaRatio: number,
): { xMin: number; xMax: number } {
  const span = Math.max(1, currentMax - currentMin);
  const shift = span * deltaRatio;
  let nextMin = currentMin + shift;
  let nextMax = currentMax + shift;
  if (nextMin < fullMin) {
    nextMin = fullMin;
    nextMax = Math.min(fullMax, fullMin + span);
  }
  if (nextMax > fullMax) {
    nextMax = fullMax;
    nextMin = Math.max(fullMin, fullMax - span);
  }
  return { xMin: nextMin, xMax: nextMax };
}

/** Binary search for the sample closest in time to `targetMs` in a sorted point slice. */
export function findNearestSample(points: readonly SignalPoint[], targetMs: number): SignalPoint | null {
  const n = points.length;
  if (n === 0) return null;
  if (targetMs <= points[0].tMs) return points[0];
  if (targetMs >= points[n - 1].tMs) return points[n - 1];

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].tMs < targetMs) lo = mid + 1;
    else hi = mid;
  }
  const after = points[lo];
  const before = points[Math.max(0, lo - 1)];
  return Math.abs(before.tMs - targetMs) <= Math.abs(after.tMs - targetMs) ? before : after;
}

/** Format numeric value cleanly for compact axis ticks and stats readouts. */
export function formatSignalValue(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 1_000_000 || abs < 0.001) return value.toExponential(2);
  if (abs >= 1000) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

/** Format milliseconds axis tick cleanly (`0.0s`, `12.5s`, `150ms`). */
export function formatTimeTickMs(tMs: number, spanMs: number): string {
  if (!Number.isFinite(tMs)) return "0s";
  if (spanMs < 2000) return `${Math.round(tMs)}ms`;
  return `${(tMs / 1000).toFixed(spanMs < 10_000 ? 2 : 1)}s`;
}
