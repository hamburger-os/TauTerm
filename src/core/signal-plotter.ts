/**
 * Pure Signal Plotter domain logic: built-in ExtractorProfile presets, viewport math,
 * zoom/pan clamping, O(log N) nearest-sample lookup, gap-aware series segmentation,
 * and compact value formatting.
 */

import type { ExtractorConfig } from "./generated/ExtractorConfig.ts";
import type { FramingMode } from "./generated/FramingMode.ts";
import type { SignalChannelSnapshot } from "./generated/SignalChannelSnapshot.ts";
import type { SignalGap } from "./generated/SignalGap.ts";
import type { SignalPoint } from "./generated/SignalPoint.ts";
import {
  BINARY_DATA_TYPES,
  BINARY_ENDIANS,
  DEFAULT_BINARY_DATA_TYPE,
  DEFAULT_BINARY_ENDIAN,
  DEFAULT_CSV_DELIMITER,
  DEFAULT_DELIMITER_END_HEX,
  DEFAULT_DELIMITER_START_HEX,
  DEFAULT_FIXED_LENGTH,
  DEFAULT_FRAMING_MAX_BYTES,
  DEFAULT_KEY_VALUE_AUTO_DISCOVER,
  DEFAULT_LINE_DELIMITER,
  DEFAULT_SIGNAL_OFFSET,
  DEFAULT_SIGNAL_SCALE,
  MAX_CSV_DELIMITER_BYTES,
  MAX_FIXED_LENGTH,
  MAX_FRAMING_MAX_BYTES,
  MAX_LINE_DELIMITER_BYTES,
  MAX_REGEX_PATTERN_LEN,
  MAX_SIGNAL_CHANNELS,
  MIN_FIXED_LENGTH,
  MIN_FRAMING_MAX_BYTES,
} from "./generated/SignalLimits.ts";

export const EXTRACTOR_PROFILES_CONFIG_KEY = "assets.v2.extractor_profiles";

/**
 * Re-export the Rust-owned limits and enum lists under their historical names so
 * existing UI imports keep working without duplicating numbers in TypeScript.
 * `src/core/generated/SignalLimits.ts` is the single source of truth.
 */
export {
  BINARY_DATA_TYPES,
  BINARY_ENDIANS,
  MAX_FRAMING_MAX_BYTES,
  MAX_REGEX_PATTERN_LEN,
  MAX_SIGNAL_CHANNELS,
  MIN_FRAMING_MAX_BYTES,
};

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

/**
 * Light-surface (Frosted) categorical palette. Darker variants of the dark-theme
 * series colors keep every curve above 4.4:1 non-text contrast on light glass
 * (the target is 3:1); use only where the plot sits on a light surface.
 */
export const PLOT_CHANNEL_COLORS_LIGHT: readonly string[] = [
  "#0B6FD8", // Blue
  "#047A45", // Green
  "#8A5A00", // Yellow / amber
  "#C62828", // Red
  "#6D4AC4", // Violet
  "#0E7490", // Cyan
  "#B45309", // Orange
  "#BE185D", // Rose
];

/**
 * Non-color series encoding paired with the palette index. Dash patterns keep
 * curves distinguishable without relying on hue alone; values are line-dash
 * lengths in canvas/CSS cells.
 */
export const PLOT_CHANNEL_DASHES: readonly (readonly number[])[] = [
  [],
  [7, 3],
  [2, 3],
  [9, 3, 2, 3],
  [11, 4],
  [5, 3, 2, 3],
  [1, 3],
  [12, 3, 2, 3, 2, 3],
];

export const BUILTIN_EXTRACTOR_PROFILES: readonly ExtractorProfile[] = [
  {
    id: "builtin-kv-auto",
    name: "plotter.presets.keyValue",
    builtin: true,
    framing: { kind: "line", delimiter: DEFAULT_LINE_DELIMITER, maxBytes: DEFAULT_FRAMING_MAX_BYTES },
    extractor: { kind: "key_value", autoDiscover: DEFAULT_KEY_VALUE_AUTO_DISCOVER, keys: [] },
    updatedAt: 0,
  },
  {
    id: "builtin-csv-3ch",
    name: "plotter.presets.csv",
    builtin: true,
    framing: { kind: "line", delimiter: DEFAULT_LINE_DELIMITER, maxBytes: DEFAULT_FRAMING_MAX_BYTES },
    extractor: {
      kind: "csv",
      delimiter: DEFAULT_CSV_DELIMITER,
      columns: [
        { index: 0, name: "ch1", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        { index: 1, name: "ch2", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        { index: 2, name: "ch3", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
      ],
    },
    updatedAt: 0,
  },
  {
    id: "builtin-json-sensor",
    name: "plotter.presets.json",
    builtin: true,
    framing: { kind: "line", delimiter: DEFAULT_LINE_DELIMITER, maxBytes: DEFAULT_FRAMING_MAX_BYTES },
    extractor: {
      kind: "json",
      fields: [
        { path: "temp", name: "temp", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        { path: "hum", name: "hum", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        { path: "volt", name: "volt", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
      ],
    },
    updatedAt: 0,
  },
  {
    id: "builtin-binary-u16-le",
    name: "plotter.presets.binary",
    builtin: true,
    framing: { kind: "fixed_length", length: DEFAULT_FIXED_LENGTH },
    extractor: {
      kind: "binary_offset",
      fields: [
        {
          offset: 0,
          dataType: DEFAULT_BINARY_DATA_TYPE,
          endian: DEFAULT_BINARY_ENDIAN,
          name: "ch1",
          scale: DEFAULT_SIGNAL_SCALE,
          offsetValue: DEFAULT_SIGNAL_OFFSET,
        },
        {
          offset: 2,
          dataType: DEFAULT_BINARY_DATA_TYPE,
          endian: DEFAULT_BINARY_ENDIAN,
          name: "ch2",
          scale: DEFAULT_SIGNAL_SCALE,
          offsetValue: DEFAULT_SIGNAL_OFFSET,
        },
      ],
    },
    updatedAt: 0,
  },
];

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Parse a Rust-framing hex sequence. Returns null when the input is not a valid non-empty sequence. */
export function parseHexSequence(input: string): number[] | null {
  let clean = "";
  for (const token of input.split(/[\s,:\-]+/)) {
    if (!token) continue;
    const stripped = token.startsWith("0x") || token.startsWith("0X") ? token.slice(2) : token;
    clean += stripped;
  }
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  const bytes: number[] = [];
  for (let index = 0; index < clean.length; index += 2) {
    bytes.push(Number.parseInt(clean.slice(index, index + 2), 16));
  }
  return bytes;
}

export function defaultFramingForKind(kind: FramingMode["kind"]): FramingMode {
  switch (kind) {
    case "line":
      return { kind: "line", delimiter: DEFAULT_LINE_DELIMITER, maxBytes: DEFAULT_FRAMING_MAX_BYTES };
    case "delimiter":
      return {
        kind: "delimiter",
        startHex: DEFAULT_DELIMITER_START_HEX,
        endHex: DEFAULT_DELIMITER_END_HEX,
        maxBytes: DEFAULT_FRAMING_MAX_BYTES,
      };
    case "fixed_length":
      return { kind: "fixed_length", length: DEFAULT_FIXED_LENGTH };
    case "pass_through":
      return { kind: "pass_through" };
  }
}

export function defaultExtractorForKind(kind: ExtractorConfig["kind"]): ExtractorConfig {
  switch (kind) {
    case "key_value":
      return { kind: "key_value", autoDiscover: DEFAULT_KEY_VALUE_AUTO_DISCOVER, keys: [] };
    case "csv":
      return {
        kind: "csv",
        delimiter: DEFAULT_CSV_DELIMITER,
        columns: [
          { index: 0, name: "ch1", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
          { index: 1, name: "ch2", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        ],
      };
    case "json":
      return {
        kind: "json",
        fields: [
          { path: "temp", name: "temp", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
          { path: "volt", name: "volt", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET },
        ],
      };
    case "regex":
      return {
        kind: "regex",
        pattern: "temp=([+-]?\\d+(?:\\.\\d+)?)",
        channels: [{ group: 1, name: "val", scale: DEFAULT_SIGNAL_SCALE, offset: DEFAULT_SIGNAL_OFFSET }],
      };
    case "binary_offset":
      return {
        kind: "binary_offset",
        fields: [
          {
            offset: 0,
            dataType: DEFAULT_BINARY_DATA_TYPE,
            endian: DEFAULT_BINARY_ENDIAN,
            name: "ch1",
            scale: DEFAULT_SIGNAL_SCALE,
            offsetValue: DEFAULT_SIGNAL_OFFSET,
          },
        ],
      };
  }
}

/** Append one default mapping row up to the backend channel limit. */
export function addExtractorMapping(extractor: ExtractorConfig): ExtractorConfig {
  switch (extractor.kind) {
    case "key_value":
      if (extractor.autoDiscover) {
        return { ...extractor, autoDiscover: false, keys: ["ch1"] };
      }
      return extractor.keys.length >= MAX_SIGNAL_CHANNELS
        ? extractor
        : { ...extractor, keys: [...extractor.keys, `ch${extractor.keys.length + 1}`] };
    case "csv":
      if (extractor.columns.length >= MAX_SIGNAL_CHANNELS) return extractor;
      return {
        ...extractor,
        columns: [
          ...extractor.columns,
          {
            index: extractor.columns.length,
            name: `ch${extractor.columns.length + 1}`,
            scale: DEFAULT_SIGNAL_SCALE,
            offset: DEFAULT_SIGNAL_OFFSET,
          },
        ],
      };
    case "json":
      if (extractor.fields.length >= MAX_SIGNAL_CHANNELS) return extractor;
      return {
        ...extractor,
        fields: [
          ...extractor.fields,
          {
            path: `field${extractor.fields.length + 1}`,
            name: `ch${extractor.fields.length + 1}`,
            scale: DEFAULT_SIGNAL_SCALE,
            offset: DEFAULT_SIGNAL_OFFSET,
          },
        ],
      };
    case "regex":
      if (extractor.channels.length >= MAX_SIGNAL_CHANNELS) return extractor;
      return {
        ...extractor,
        channels: [
          ...extractor.channels,
          {
            group: extractor.channels.length + 1,
            name: `ch${extractor.channels.length + 1}`,
            scale: DEFAULT_SIGNAL_SCALE,
            offset: DEFAULT_SIGNAL_OFFSET,
          },
        ],
      };
    case "binary_offset":
      if (extractor.fields.length >= MAX_SIGNAL_CHANNELS) return extractor;
      return {
        ...extractor,
        fields: [
          ...extractor.fields,
          {
            offset: 0,
            dataType: DEFAULT_BINARY_DATA_TYPE,
            endian: DEFAULT_BINARY_ENDIAN,
            name: `ch${extractor.fields.length + 1}`,
            scale: DEFAULT_SIGNAL_SCALE,
            offsetValue: DEFAULT_SIGNAL_OFFSET,
          },
        ],
      };
  }
}

/** Remove one mapping row while keeping at least one mapping (backend validation requires it). */
export function removeExtractorMapping(extractor: ExtractorConfig, index: number): ExtractorConfig {
  switch (extractor.kind) {
    case "key_value": {
      if (extractor.keys.length <= 1) return extractor;
      return { ...extractor, keys: extractor.keys.filter((_, row) => row !== index) };
    }
    case "csv":
      if (extractor.columns.length <= 1) return extractor;
      return { ...extractor, columns: extractor.columns.filter((_, row) => row !== index) };
    case "json":
      if (extractor.fields.length <= 1) return extractor;
      return { ...extractor, fields: extractor.fields.filter((_, row) => row !== index) };
    case "regex":
      if (extractor.channels.length <= 1) return extractor;
      return { ...extractor, channels: extractor.channels.filter((_, row) => row !== index) };
    case "binary_offset":
      if (extractor.fields.length <= 1) return extractor;
      return { ...extractor, fields: extractor.fields.filter((_, row) => row !== index) };
  }
}

function isFiniteNumber(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/** Validate framing against the exact limits enforced by Rust (`signal_pipeline/model.rs`). */
export function validateFramingConfig(framing: FramingMode): string[] {
  const errors: string[] = [];
  if (framing.kind === "line") {
    const delimiterBytes = utf8Length(framing.delimiter);
    if (delimiterBytes < 1 || delimiterBytes > MAX_LINE_DELIMITER_BYTES) errors.push("framing_line");
    if (!Number.isInteger(framing.maxBytes) || framing.maxBytes < MIN_FRAMING_MAX_BYTES || framing.maxBytes > MAX_FRAMING_MAX_BYTES) {
      errors.push("max_bytes_range");
    }
  } else if (framing.kind === "delimiter") {
    if (!parseHexSequence(framing.endHex)) errors.push("hex");
    if (framing.startHex && framing.startHex.trim() && !parseHexSequence(framing.startHex)) errors.push("hex");
    if (!Number.isInteger(framing.maxBytes) || framing.maxBytes < MIN_FRAMING_MAX_BYTES || framing.maxBytes > MAX_FRAMING_MAX_BYTES) {
      errors.push("max_bytes_range");
    }
  } else if (framing.kind === "fixed_length") {
    if (!Number.isInteger(framing.length) || framing.length < MIN_FIXED_LENGTH || framing.length > MAX_FIXED_LENGTH) {
      errors.push("fixed_length");
    }
    if (framing.syncHeaderHex && framing.syncHeaderHex.trim()) {
      const sync = parseHexSequence(framing.syncHeaderHex);
      if (!sync) errors.push("hex");
      else if (Number.isInteger(framing.length) && sync.length > framing.length) errors.push("sync_header");
    }
  }
  return [...new Set(errors)];
}

/**
 * Validate structural extractor mappings against the limits enforced by Rust (`extractor.rs`).
 * Regex syntax and capture-group bounds are compiled by the backend and remain the final
 * authority; the UI keeps the structural limits (channel counts, byte lengths, finite numbers,
 * required names/paths) aligned so Start/Save cannot submit obviously invalid profiles.
 */
export function validateExtractorConfig(extractor: ExtractorConfig): string[] {
  const errors: string[] = [];
  const checkFinite = (scale: number, offset: number) => {
    if (!isFiniteNumber(scale) || !isFiniteNumber(offset)) errors.push("finite_numbers");
  };
  switch (extractor.kind) {
    case "key_value": {
      const keys = extractor.keys.map(key => key.trim()).filter(Boolean);
      if (!extractor.autoDiscover && keys.length === 0) errors.push("key_value_keys");
      if (extractor.keys.length > MAX_SIGNAL_CHANNELS) errors.push("channels_range");
      break;
    }
    case "csv": {
      const delimiterBytes = utf8Length(extractor.delimiter);
      if (delimiterBytes < 1 || delimiterBytes > MAX_CSV_DELIMITER_BYTES) errors.push("csv_delimiter");
      if (extractor.columns.length < 1 || extractor.columns.length > MAX_SIGNAL_CHANNELS) errors.push("channels_range");
      for (const column of extractor.columns) {
        if (!Number.isInteger(column.index) || column.index < 0) errors.push("index_range");
        if (!column.name.trim()) errors.push("name_required");
        checkFinite(column.scale, column.offset);
      }
      break;
    }
    case "json": {
      if (extractor.fields.length < 1 || extractor.fields.length > MAX_SIGNAL_CHANNELS) errors.push("channels_range");
      for (const field of extractor.fields) {
        if (!field.path.trim()) errors.push("json_path_required");
        if (!field.name.trim()) errors.push("name_required");
        checkFinite(field.scale, field.offset);
      }
      break;
    }
    case "regex": {
      if (extractor.pattern.length < 1 || utf8Length(extractor.pattern) > MAX_REGEX_PATTERN_LEN) errors.push("regex_pattern");
      if (extractor.channels.length < 1 || extractor.channels.length > MAX_SIGNAL_CHANNELS) errors.push("channels_range");
      for (const channel of extractor.channels) {
        if (!Number.isInteger(channel.group) || channel.group < 1) errors.push("capture_group");
        if (!channel.name.trim()) errors.push("name_required");
        checkFinite(channel.scale, channel.offset);
      }
      break;
    }
    case "binary_offset": {
      if (extractor.fields.length < 1 || extractor.fields.length > MAX_SIGNAL_CHANNELS) errors.push("channels_range");
      for (const field of extractor.fields) {
        if (!isNonNegativeInteger(field.offset)) errors.push("index_range");
        if (!field.name.trim()) errors.push("name_required");
        checkFinite(field.scale, field.offsetValue);
      }
      break;
    }
  }
  return [...new Set(errors)];
}

export interface PlotViewport {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

function isStoredFraming(value: unknown): value is FramingMode {
  if (!value || typeof value !== "object") return false;
  const f = value as FramingMode;
  switch (f.kind) {
    case "line": return typeof f.delimiter === "string";
    case "delimiter": return typeof f.endHex === "string" && (f.startHex === undefined || typeof f.startHex === "string");
    case "fixed_length": return f.syncHeaderHex === undefined || typeof f.syncHeaderHex === "string";
    case "pass_through": return true;
    default: return false;
  }
}

function isStoredExtractor(value: unknown): value is ExtractorConfig {
  if (!value || typeof value !== "object") return false;
  const e = value as ExtractorConfig;
  const named = (field: { name: string }) => typeof field?.name === "string";
  switch (e.kind) {
    case "key_value": return typeof e.autoDiscover === "boolean" && Array.isArray(e.keys)
      && e.keys.every(key => typeof key === "string");
    case "csv": return typeof e.delimiter === "string" && Array.isArray(e.columns) && e.columns.every(named);
    case "json": return Array.isArray(e.fields) && e.fields.every(f => named(f) && typeof f.path === "string");
    case "regex": return typeof e.pattern === "string" && Array.isArray(e.channels) && e.channels.every(named);
    case "binary_offset": return Array.isArray(e.fields) && e.fields.every(f =>
      named(f) && BINARY_DATA_TYPES.includes(f.dataType) && BINARY_ENDIANS.includes(f.endian));
    default: return false;
  }
}

export function sanitizeStoredProfiles(raw: unknown): ExtractorProfile[] {
  if (!Array.isArray(raw)) return [];
  const valid: ExtractorProfile[] = [];
  const ids = new Set(BUILTIN_EXTRACTOR_PROFILES.map(profile => profile.id));
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== "string"
      || !rec.id
      || typeof rec.name !== "string"
      || !rec.name.trim()
      || ids.has(rec.id)
      || !isStoredFraming(rec.framing)
      || !isStoredExtractor(rec.extractor)
      || validateFramingConfig(rec.framing).length
      || validateExtractorConfig(rec.extractor).length
    ) {
      continue;
    }
    ids.add(rec.id);
    valid.push({
      id: rec.id,
      name: rec.name.trim(),
      builtin: false,
      framing: rec.framing,
      extractor: rec.extractor,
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

/**
 * Split one channel's samples into drawable segments at every recorded gap.
 *
 * A `SignalGap.tMs` is the boundary at which samples were lost: the series is
 * cut immediately before the first sample at or after that timestamp, so no
 * plotted line segment can connect samples from opposite sides of a gap. Gaps
 * before the first sample or after the last sample therefore produce no extra
 * (empty) segment. Gap timestamps may be unsorted or duplicated and are
 * normalized here; non-finite samples are skipped. Samples are expected to be
 * ascending (the backend snapshot invariant), and an out-of-order batch is
 * copied and sorted before splitting instead of being dropped.
 */
export function splitSeriesAtGaps(
  points: readonly SignalPoint[],
  gaps: readonly SignalGap[] = [],
): SignalPoint[][] {
  const finite: SignalPoint[] = [];
  let ascending = true;
  let previousT = -Infinity;
  for (const point of points) {
    if (!Number.isFinite(point.tMs) || !Number.isFinite(point.value)) continue;
    if (point.tMs < previousT) ascending = false;
    previousT = point.tMs;
    finite.push(point);
  }
  if (finite.length === 0) return [];
  if (!ascending) finite.sort((a, b) => a.tMs - b.tMs);

  const gapTimes = [...new Set(
    gaps.map(gap => gap.tMs).filter(tMs => Number.isFinite(tMs)),
  )].sort((a, b) => a - b);
  if (gapTimes.length === 0) return [finite];

  const segments: SignalPoint[][] = [];
  let current: SignalPoint[] = [];
  let gapIndex = 0;
  for (const point of finite) {
    const gapsBefore = gapIndex;
    while (gapIndex < gapTimes.length && gapTimes[gapIndex] <= point.tMs) {
      gapIndex += 1;
    }
    if (gapIndex !== gapsBefore && current.length > 0) {
      segments.push(current);
      current = [];
    }
    current.push(point);
  }
  if (current.length > 0) segments.push(current);
  return segments;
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

const DECIMAL_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const INTEGER_LITERAL_RE = /^[+-]?\d+$/;

/** Format a committed numeric value as the editable text draft of a field. */
export function formatNumericDraft(value: number): string {
  return Number.isFinite(value) ? String(value) : "";
}

/**
 * Parse an in-progress numeric text draft. Returns `null` for empty, incomplete
 * ("-", "1e"), non-finite, or malformed input so controlled inputs can keep
 * the user's draft instead of snapping back while they type. A trailing decimal
 * point ("0.") is already a valid finite number and commits the corresponding value.
 */
export function parseNumericDraft(raw: string, integer = false): number | null {
  const text = raw.trim();
  if (!text) return null;
  if (integer ? !INTEGER_LITERAL_RE.test(text) : !DECIMAL_LITERAL_RE.test(text)) {
    return null;
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}
