#!/usr/bin/env node
/**
 * Data Foundation & Signal Quick Plotter contract tests.
 *
 * Verifies built-in ExtractorProfiles, viewport/zoom/pan/nearest-sample math,
 * numeric draft parsing, theme-aware palette contrast and dash encoding,
 * accessible canvas invariants, zero-idle-subscription collapsed panel invariant,
 * gap-aware curve segmentation, Rust-generated SignalLimits consumption, the
 * dropped-channel-sample footer, and the Rust native CSV export boundary.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BINARY_DATA_TYPES,
  BINARY_ENDIANS,
  BUILTIN_EXTRACTOR_PROFILES,
  MAX_FRAMING_MAX_BYTES,
  MAX_SIGNAL_CHANNELS,
  MAX_REGEX_PATTERN_LEN,
  MIN_FRAMING_MAX_BYTES,
  PLOT_CHANNEL_COLORS,
  PLOT_CHANNEL_COLORS_LIGHT,
  PLOT_CHANNEL_DASHES,
  addExtractorMapping,
  computeAutoViewport,
  defaultExtractorForKind,
  defaultFramingForKind,
  findNearestSample,
  formatNumericDraft,
  formatSignalValue,
  formatTimeTickMs,
  mergeExtractorProfiles,
  panTimeRange,
  parseNumericDraft,
  parseHexSequence,
  removeExtractorMapping,
  sanitizeStoredProfiles,
  splitSeriesAtGaps,
  validateExtractorConfig,
  validateFramingConfig,
  zoomTimeRange,
} from "../src/core/signal-plotter.ts";
import * as SignalLimits from "../src/core/generated/SignalLimits.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Built-in presets, palette & Rust-generated limits
assert.equal(BUILTIN_EXTRACTOR_PROFILES.length, 4);
assert.equal(PLOT_CHANNEL_COLORS.length, 8);
assert.equal(PLOT_CHANNEL_COLORS_LIGHT.length, 8);
assert.equal(PLOT_CHANNEL_DASHES.length, 8);
assert.equal(
  new Set(PLOT_CHANNEL_DASHES.map(pattern => pattern.join(","))).size,
  8,
  "every series index needs a distinct dash pattern",
);
assert.equal(BUILTIN_EXTRACTOR_PROFILES[0].extractor.kind, "key_value");

// The TS layer re-exports the Rust-owned constants under its historical names;
// any drift between generated limits and UI validation must fail here.
assert.equal(MAX_SIGNAL_CHANNELS, SignalLimits.MAX_SIGNAL_CHANNELS);
assert.equal(MIN_FRAMING_MAX_BYTES, SignalLimits.MIN_FRAMING_MAX_BYTES);
assert.equal(MAX_FRAMING_MAX_BYTES, SignalLimits.MAX_FRAMING_MAX_BYTES);
assert.equal(MAX_REGEX_PATTERN_LEN, SignalLimits.MAX_REGEX_PATTERN_LEN);
assert.deepEqual([...BINARY_DATA_TYPES], [...SignalLimits.BINARY_DATA_TYPES]);
assert.deepEqual([...BINARY_ENDIANS], [...SignalLimits.BINARY_ENDIANS]);
assert.equal(
  new Set(SignalLimits.BINARY_DATA_TYPES).size,
  SignalLimits.BINARY_DATA_TYPES.length,
  "generated binary data type list must not contain duplicates",
);
assert.equal(
  new Set(SignalLimits.BINARY_ENDIANS).size,
  SignalLimits.BINARY_ENDIANS.length,
  "generated binary endian list must not contain duplicates",
);
assert.ok(
  Number.isInteger(SignalLimits.MAX_RING_POINTS_PER_CHANNEL) && SignalLimits.MAX_RING_POINTS_PER_CHANNEL > 0,
  "generated ring capacity must be a positive integer",
);
for (const [name, value] of Object.entries({
  MAX_LINE_DELIMITER_BYTES: SignalLimits.MAX_LINE_DELIMITER_BYTES,
  MAX_CSV_DELIMITER_BYTES: SignalLimits.MAX_CSV_DELIMITER_BYTES,
  MIN_FIXED_LENGTH: SignalLimits.MIN_FIXED_LENGTH,
  MAX_FIXED_LENGTH: SignalLimits.MAX_FIXED_LENGTH,
})) {
  assert.ok(Number.isInteger(value) && value > 0, `SignalLimits.${name} must be a positive integer`);
}
assert.ok(
  SignalLimits.MIN_FIXED_LENGTH <= SignalLimits.DEFAULT_FIXED_LENGTH
    && SignalLimits.DEFAULT_FIXED_LENGTH <= SignalLimits.MAX_FIXED_LENGTH,
  "generated fixed-length default must lie within generated bounds",
);
assert.ok(
  SignalLimits.MIN_FRAMING_MAX_BYTES <= SignalLimits.DEFAULT_FRAMING_MAX_BYTES
    && SignalLimits.DEFAULT_FRAMING_MAX_BYTES <= SignalLimits.MAX_FRAMING_MAX_BYTES,
  "generated maxBytes default must lie within generated bounds",
);
assert.ok(
  SignalLimits.BINARY_DATA_TYPES.includes(SignalLimits.DEFAULT_BINARY_DATA_TYPE),
  "generated default binary data type must be a member of the generated enum list",
);
assert.ok(
  SignalLimits.BINARY_ENDIANS.includes(SignalLimits.DEFAULT_BINARY_ENDIAN),
  "generated default binary endian must be a member of the generated enum list",
);

function relativeLuminance(hex) {
  const channels = hex.replace("#", "").match(/../g).map(value => parseInt(value, 16) / 255);
  const linear = channels.map(value => (
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(first, second) {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

for (const [index, color] of PLOT_CHANNEL_COLORS_LIGHT.entries()) {
  for (const surface of ["#F5F8FA", "#FFFFFF"]) {
    const ratio = contrastRatio(color, surface);
    assert.ok(
      ratio >= 3,
      `light series ${index} (${color}) needs >=3:1 contrast on ${surface}, got ${ratio.toFixed(2)}`,
    );
  }
}
for (const [index, color] of PLOT_CHANNEL_COLORS.entries()) {
  const ratio = contrastRatio(color, "#15181D");
  assert.ok(
    ratio >= 3,
    `dark series ${index} (${color}) needs >=3:1 contrast on #15181D, got ${ratio.toFixed(2)}`,
  );
}

// Numeric text drafts keep partial input ("-", "0.") while committing finite values.
assert.equal(formatNumericDraft(-1.5), "-1.5");
assert.equal(parseNumericDraft("-1.5"), -1.5);
assert.equal(parseNumericDraft("0.5"), 0.5);
assert.equal(parseNumericDraft("0."), 0);
assert.equal(parseNumericDraft("1e-3"), 0.001);
assert.equal(parseNumericDraft("-"), null);
assert.equal(parseNumericDraft(""), null);
assert.equal(parseNumericDraft("1e"), null);
assert.equal(parseNumericDraft("abc"), null);
assert.equal(parseNumericDraft("0x10"), null);
assert.equal(parseNumericDraft("1.5", true), null);
assert.equal(parseNumericDraft("-3", true), -3);

const personal = sanitizeStoredProfiles([
  {
    id: "u1",
    name: "Custom Motor",
    framing: { kind: "line", delimiter: "\n", maxBytes: 16384 },
    extractor: { kind: "key_value", autoDiscover: false, keys: ["rpm"] },
    updatedAt: 123,
  },
  { id: "", name: "Bad" },
  ...[
    { kind: "csv", delimiter: "," },
    { kind: "json", fields: [null] },
    { kind: "regex", pattern: ".*", channels: [{}] },
    { kind: "key_value", autoDiscover: true, keys: [42] },
    { kind: "binary_offset", fields: [{ name: "x", dataType: "unknown" }] },
    { kind: "unknown" },
  ].map(extractor => ({ id: "bad", name: "Bad", framing: { kind: "pass_through" }, extractor })),
]);
assert.equal(personal.length, 1);
assert.equal(mergeExtractorProfiles(personal).length, 5);

// 2. Viewport auto-scaling & hidden channel exclusion
const channels = [
  {
    name: "temp",
    points: [
      { tMs: 0, value: 20 },
      { tMs: 500, value: 30 },
      { tMs: 1000, value: 25 },
    ],
  },
  {
    name: "spike",
    points: [
      { tMs: 0, value: 0 },
      { tMs: 1000, value: 500 },
    ],
  },
];
const vpAll = computeAutoViewport(channels);
assert.ok(vpAll !== null);
assert.equal(vpAll.xMin, 0);
assert.equal(vpAll.xMax, 1000);
assert.ok(vpAll.yMax > 500);

const vpHidden = computeAutoViewport(channels, new Set(["spike"]));
assert.ok(vpHidden !== null);
assert.ok(vpHidden.yMax < 40, "hiding spike channel must rescale Y axis");

// 3. Zoom & pan clamping
const zoomed = zoomTimeRange(0, 1000, 0, 1000, 0.5, 0.5);
assert.ok(zoomed !== null);
assert.equal(Math.round(zoomed.xMin), 250);
assert.equal(Math.round(zoomed.xMax), 750);

const zoomedOut = zoomTimeRange(250, 750, 0, 1000, 0.5, 4);
assert.equal(zoomedOut, null, "zooming out past full extent resets to auto range");

const pannedLeft = panTimeRange(250, 750, 0, 1000, -1.0);
assert.equal(pannedLeft.xMin, 0);
assert.equal(pannedLeft.xMax, 500);

// 4. O(log N) nearest sample lookup
const nearest = findNearestSample(channels[0].points, 480);
assert.deepEqual(nearest, { tMs: 500, value: 30 });
assert.equal(findNearestSample([], 100), null);

// 5. Formatting helpers
assert.equal(formatSignalValue(0), "0");
assert.equal(formatSignalValue(24.567), "24.57");
assert.equal(formatTimeTickMs(450, 1000), "450ms");
assert.equal(formatTimeTickMs(12500, 20000), "12.5s");

// 6. Full framing/extractor configuration helpers (structural validation shared with the backend).
assert.deepEqual(parseHexSequence("AA 55"), [0xAA, 0x55]);
assert.deepEqual(parseHexSequence("0x0d,0x0a"), [0x0D, 0x0A]);
assert.equal(parseHexSequence("A"), null);
assert.equal(parseHexSequence("GG"), null);
assert.equal(parseHexSequence(""), null);

assert.deepEqual(validateFramingConfig(defaultFramingForKind("line")), []);
assert.deepEqual(validateFramingConfig(defaultFramingForKind("delimiter")), []);
assert.deepEqual(validateFramingConfig(defaultFramingForKind("fixed_length")), []);
assert.deepEqual(validateFramingConfig(defaultFramingForKind("pass_through")), []);

// Defaults come from SignalLimits, not from duplicated TS literals.
assert.deepEqual(defaultFramingForKind("line"), {
  kind: "line",
  delimiter: SignalLimits.DEFAULT_LINE_DELIMITER,
  maxBytes: SignalLimits.DEFAULT_FRAMING_MAX_BYTES,
});
assert.deepEqual(defaultFramingForKind("delimiter"), {
  kind: "delimiter",
  startHex: SignalLimits.DEFAULT_DELIMITER_START_HEX,
  endHex: SignalLimits.DEFAULT_DELIMITER_END_HEX,
  maxBytes: SignalLimits.DEFAULT_FRAMING_MAX_BYTES,
});
assert.deepEqual(defaultFramingForKind("fixed_length"), {
  kind: "fixed_length",
  length: SignalLimits.DEFAULT_FIXED_LENGTH,
});
assert.equal(defaultExtractorForKind("csv").delimiter, SignalLimits.DEFAULT_CSV_DELIMITER);
const defaultBinaryExtractor = defaultExtractorForKind("binary_offset");
assert.equal(defaultBinaryExtractor.fields[0].dataType, SignalLimits.DEFAULT_BINARY_DATA_TYPE);
assert.equal(defaultBinaryExtractor.fields[0].endian, SignalLimits.DEFAULT_BINARY_ENDIAN);
assert.equal(defaultExtractorForKind("key_value").autoDiscover, SignalLimits.DEFAULT_KEY_VALUE_AUTO_DISCOVER);
for (const kind of ["csv", "json", "regex", "binary_offset"]) {
  const extractor = defaultExtractorForKind(kind);
  const mapping = kind === "csv"
    ? extractor.columns[0]
    : kind === "regex"
      ? extractor.channels[0]
      : extractor.fields[0];
  assert.equal(mapping.scale, SignalLimits.DEFAULT_SIGNAL_SCALE, `${kind} default scale must come from SignalLimits`);
  const offset = kind === "binary_offset" ? mapping.offsetValue : mapping.offset;
  assert.equal(offset, SignalLimits.DEFAULT_SIGNAL_OFFSET, `${kind} default offset must come from SignalLimits`);
}
for (const profile of BUILTIN_EXTRACTOR_PROFILES.slice(0, 3)) {
  assert.equal(profile.framing.kind, "line");
  assert.equal(profile.framing.delimiter, SignalLimits.DEFAULT_LINE_DELIMITER);
  assert.equal(profile.framing.maxBytes, SignalLimits.DEFAULT_FRAMING_MAX_BYTES);
}
assert.equal(BUILTIN_EXTRACTOR_PROFILES[0].extractor.autoDiscover, SignalLimits.DEFAULT_KEY_VALUE_AUTO_DISCOVER);
for (const column of BUILTIN_EXTRACTOR_PROFILES[1].extractor.columns) {
  assert.equal(column.scale, SignalLimits.DEFAULT_SIGNAL_SCALE);
  assert.equal(column.offset, SignalLimits.DEFAULT_SIGNAL_OFFSET);
}
assert.equal(BUILTIN_EXTRACTOR_PROFILES[1].extractor.delimiter, SignalLimits.DEFAULT_CSV_DELIMITER);
assert.equal(BUILTIN_EXTRACTOR_PROFILES[3].framing.length, SignalLimits.DEFAULT_FIXED_LENGTH);
assert.equal(BUILTIN_EXTRACTOR_PROFILES[3].extractor.fields[0].dataType, SignalLimits.DEFAULT_BINARY_DATA_TYPE);
assert.equal(BUILTIN_EXTRACTOR_PROFILES[3].extractor.fields[0].endian, SignalLimits.DEFAULT_BINARY_ENDIAN);
for (const field of BUILTIN_EXTRACTOR_PROFILES[3].extractor.fields) {
  assert.equal(field.scale, SignalLimits.DEFAULT_SIGNAL_SCALE);
  assert.equal(field.offsetValue, SignalLimits.DEFAULT_SIGNAL_OFFSET);
}

assert.deepEqual(validateFramingConfig({ kind: "line", delimiter: "", maxBytes: 16 }), ["framing_line"]);
assert.deepEqual(
  validateFramingConfig({ kind: "delimiter", startHex: "ZZ", endHex: "0D 0A", maxBytes: 16 }),
  ["hex"],
);
assert.deepEqual(
  validateFramingConfig({ kind: "fixed_length", length: 2, syncHeaderHex: "AA 55 66" }),
  ["sync_header"],
);
assert.deepEqual(validateFramingConfig({ kind: "line", delimiter: "\n", maxBytes: 8 }), ["max_bytes_range"]);

for (const kind of ["key_value", "csv", "json", "regex", "binary_offset"]) {
  const extractor = defaultExtractorForKind(kind);
  assert.deepEqual(validateExtractorConfig(extractor), [], `${kind} default must be valid`);
}
assert.deepEqual(
  validateExtractorConfig({ kind: "key_value", autoDiscover: false, keys: [] }),
  ["key_value_keys"],
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "key_value",
    autoDiscover: false,
    keys: ["a", "b", "c", "d", "e", "f", "g", "h", " "],
  }),
  ["channels_range"],
  "raw key count is capped like Rust even when a trailing key is blank",
);
assert.deepEqual(
  validateExtractorConfig({ kind: "csv", delimiter: ",".repeat(5), columns: [{ index: 0, name: "a", scale: 1, offset: 0 }] }),
  ["csv_delimiter"],
);
assert.deepEqual(
  validateExtractorConfig({ kind: "json", fields: [{ path: "", name: "x", scale: Number.NaN, offset: 0 }] }),
  ["json_path_required", "finite_numbers"],
);
assert.deepEqual(
  validateExtractorConfig({ kind: "regex", pattern: "x=(\\d+)", channels: [{ group: 0, name: "", scale: 1, offset: 0 }] }),
  ["capture_group", "name_required"],
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "regex",
    pattern: "中".repeat(171),
    channels: [{ group: 1, name: "x", scale: 1, offset: 0 }],
  }),
  ["regex_pattern"],
  "regex byte limit matches Rust (171 CJK chars = 513 UTF-8 bytes)",
);
assert.deepEqual(
  validateExtractorConfig({ kind: "binary_offset", fields: [{ offset: -1, dataType: "u16", endian: "little", name: "x", scale: 1, offsetValue: 0 }] }),
  ["index_range"],
);

// 6b. Validation boundaries track the generated limits exactly.
const lineDelimiterAtCap = "a".repeat(SignalLimits.MAX_LINE_DELIMITER_BYTES);
assert.deepEqual(
  validateFramingConfig({
    kind: "line",
    delimiter: lineDelimiterAtCap,
    maxBytes: SignalLimits.MIN_FRAMING_MAX_BYTES,
  }),
  [],
  "line framing accepts a delimiter at the generated byte cap and maxBytes at the generated minimum",
);
assert.deepEqual(
  validateFramingConfig({
    kind: "line",
    delimiter: `${lineDelimiterAtCap}a`,
    maxBytes: SignalLimits.DEFAULT_FRAMING_MAX_BYTES,
  }),
  ["framing_line"],
  "line delimiter one byte over the generated cap is rejected",
);
assert.deepEqual(
  validateFramingConfig({
    kind: "line",
    delimiter: "中".repeat(Math.floor(SignalLimits.MAX_LINE_DELIMITER_BYTES / 3) + 1),
    maxBytes: SignalLimits.DEFAULT_FRAMING_MAX_BYTES,
  }),
  ["framing_line"],
  "line delimiter limit is measured in UTF-8 bytes",
);
assert.deepEqual(
  validateFramingConfig({ kind: "line", delimiter: "\n", maxBytes: SignalLimits.MAX_FRAMING_MAX_BYTES }),
  [],
);
assert.deepEqual(
  validateFramingConfig({ kind: "line", delimiter: "\n", maxBytes: SignalLimits.MAX_FRAMING_MAX_BYTES + 1 }),
  ["max_bytes_range"],
);
assert.deepEqual(
  validateFramingConfig({ kind: "line", delimiter: "\n", maxBytes: SignalLimits.MIN_FRAMING_MAX_BYTES - 1 }),
  ["max_bytes_range"],
);
assert.deepEqual(
  validateFramingConfig({ kind: "fixed_length", length: SignalLimits.MIN_FIXED_LENGTH }),
  [],
);
assert.deepEqual(
  validateFramingConfig({ kind: "fixed_length", length: SignalLimits.MAX_FIXED_LENGTH }),
  [],
);
assert.deepEqual(
  validateFramingConfig({ kind: "fixed_length", length: SignalLimits.MIN_FIXED_LENGTH - 1 }),
  ["fixed_length"],
);
assert.deepEqual(
  validateFramingConfig({ kind: "fixed_length", length: SignalLimits.MAX_FIXED_LENGTH + 1 }),
  ["fixed_length"],
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "csv",
    delimiter: "x".repeat(SignalLimits.MAX_CSV_DELIMITER_BYTES),
    columns: [{ index: 0, name: "a", scale: 1, offset: 0 }],
  }),
  [],
  "CSV delimiter at the generated byte cap is accepted",
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "csv",
    delimiter: "x".repeat(SignalLimits.MAX_CSV_DELIMITER_BYTES + 1),
    columns: [{ index: 0, name: "a", scale: 1, offset: 0 }],
  }),
  ["csv_delimiter"],
  "CSV delimiter one byte over the generated cap is rejected",
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "csv",
    delimiter: "中".repeat(Math.floor(SignalLimits.MAX_CSV_DELIMITER_BYTES / 3) + 1),
    columns: [{ index: 0, name: "a", scale: 1, offset: 0 }],
  }),
  ["csv_delimiter"],
  "CSV delimiter limit is measured in UTF-8 bytes",
);
const regexPatternAtCap = "x".repeat(SignalLimits.MAX_REGEX_PATTERN_LEN);
assert.deepEqual(
  validateExtractorConfig({
    kind: "regex",
    pattern: regexPatternAtCap,
    channels: [{ group: 1, name: "x", scale: 1, offset: 0 }],
  }),
  [],
  "regex pattern at the generated length cap is accepted",
);
assert.deepEqual(
  validateExtractorConfig({
    kind: "regex",
    pattern: `${regexPatternAtCap}x`,
    channels: [{ group: 1, name: "x", scale: 1, offset: 0 }],
  }),
  ["regex_pattern"],
  "regex pattern one character over the generated cap is rejected",
);
const mappingsAtCap = Array.from({ length: SignalLimits.MAX_SIGNAL_CHANNELS }, (_, index) => ({
  path: `field${index + 1}`,
  name: `ch${index + 1}`,
  scale: 1,
  offset: 0,
}));
assert.deepEqual(validateExtractorConfig({ kind: "json", fields: mappingsAtCap }), []);
assert.deepEqual(
  validateExtractorConfig({
    kind: "json",
    fields: [...mappingsAtCap, { path: "extra", name: "extra", scale: 1, offset: 0 }],
  }),
  ["channels_range"],
  "mappings one over the generated channel cap are rejected",
);

const csv = defaultExtractorForKind("csv");
const csvPlusOne = addExtractorMapping(csv);
assert.equal(csvPlusOne.kind, "csv");
assert.equal(csvPlusOne.columns.length, csv.columns.length + 1);
assert.equal(removeExtractorMapping(csvPlusOne, 0).columns.length, csv.columns.length);
const oneCsv = removeExtractorMapping(csv, 0);
assert.equal(oneCsv.columns.length, 1, "removing the last mapping is a no-op");
assert.equal(removeExtractorMapping(oneCsv, 0).columns.length, 1);
let capped = defaultExtractorForKind("json");
for (let i = 0; i < MAX_SIGNAL_CHANNELS + 5; i += 1) capped = addExtractorMapping(capped);
assert.equal(capped.fields.length, MAX_SIGNAL_CHANNELS, "mapping rows stay within the backend channel cap");

// 7. Architectural invariants: zero idle overhead + Rust native CSV dialog + Replay offline plotter
const panelSource = readFileSync(
  path.join(ROOT, "src", "components", "Tools", "SignalPlotterPanel.tsx"),
  "utf8",
);
assert.match(panelSource, /defaultExpanded=\{false\}/, "SignalPlotterPanel must default to collapsed");
assert.match(panelSource, /validateFramingConfig/, "panel must validate framing before start/save");
assert.match(panelSource, /validateExtractorConfig/, "panel must validate extractor before start/save");
assert.match(panelSource, /addExtractorMapping/, "panel must expose mapping add/remove controls");
assert.match(panelSource, /function NumericField/, "panel must use editable numeric drafts");
assert.match(panelSource, /parseNumericDraft/, "panel must commit numeric fields through the shared parser");
assert.doesNotMatch(panelSource, /type="number"/, "panel numeric fields must not regress to type=number");

const panelCss = readFileSync(
  path.join(ROOT, "src", "components", "Tools", "SignalPlotterPanel.module.css"),
  "utf8",
);
assert.match(panelCss, /container-type:\s*inline-size/, "plotter panel declares a size container");
assert.match(panelCss, /@container\s*\(max-width:/, "narrow plotter panel must adapt via container query");

const canvasSource = readFileSync(
  path.join(ROOT, "src", "components", "Tools", "SignalPlotterCanvas.tsx"),
  "utf8",
);
assert.match(canvasSource, /aria-pressed=\{!hidden\}/, "channel toggles must expose pressed state");
assert.match(canvasSource, /role="img"/, "plot canvas needs an accessible role");
assert.match(canvasSource, /aria-label=\{t\("plotter\.title"\)\}/, "plot canvas needs an accessible name");
assert.match(canvasSource, /onKeyDown=\{handleKeyDown\}/, "plot canvas must support keyboard zoom/reset/pan");
assert.match(canvasSource, /setLineDash\(/, "plot series need a non-color dash encoding");
assert.match(canvasSource, /strokeDasharray=/, "channel legend swatches must mirror the dash encoding");
assert.match(canvasSource, /PLOT_CHANNEL_COLORS_LIGHT/, "canvas must use the light-surface palette on Frosted");
assert.match(canvasSource, /allChannelsHidden/, "all-hidden state must be handled explicitly");
assert.match(canvasSource, /splitSeriesAtGaps/, "canvas must split curves at per-channel gaps");
assert.match(
  canvasSource,
  /const segments = splitSeriesAtGaps\(ch\.points, ch\.gaps\);/,
  "canvas must feed each snapshot's gaps into the pure splitter",
);
assert.match(
  canvasSource,
  /for \(const segment of segments\) \{/,
  "canvas must draw each gap-free segment as an independent path",
);
assert.doesNotMatch(
  canvasSource,
  /for \(let i = 0; i < ch\.points\.length/,
  "canvas must not regress to one polyline across the whole channel",
);
assert.match(
  canvasSource,
  /batch\.droppedChannelSamples > 0/,
  "canvas stats footer must surface dropped channel samples only when non-zero",
);
assert.match(
  canvasSource,
  /t\("plotter\.droppedChannelSamples", \{ count: batch\.droppedChannelSamples \}\)/,
  "dropped channel samples must use the dedicated i18n key",
);
for (const locale of ["en-US", "zh-CN"]) {
  const localeMessages = JSON.parse(
    readFileSync(path.join(ROOT, "src", "i18n", "locales", `${locale}.json`), "utf8"),
  );
  const footerText = localeMessages.plotter?.droppedChannelSamples;
  assert.equal(typeof footerText, "string", `${locale} must define plotter.droppedChannelSamples`);
  assert.match(
    footerText,
    /\{\{count\}\}/,
    `${locale} plotter.droppedChannelSamples must interpolate the dropped sample count`,
  );
  for (const errorCode of [
    "signal_replay_channel_required",
    "signal_replay_channel_not_found",
  ]) {
    const errorText = localeMessages.appErrors?.[errorCode];
    assert.equal(typeof errorText, "string", `${locale} must define appErrors.${errorCode}`);
    assert.ok(
      errorText.trim().length > 0,
      `${locale} appErrors.${errorCode} must be a non-empty message`,
    );
  }
}

assert.match(
  panelSource,
  /droppedChannelSamples:\s*0/,
  "optimistic clear payload must reset droppedChannelSamples with the other counters",
);

const replaySource = readFileSync(
  path.join(ROOT, "src", "components", "Capture", "CaptureReplayOverlay.tsx"),
  "utf8",
);
assert.match(replaySource, /signal_pipeline_analyze_replay/, "CaptureReplayOverlay must support offline signal analysis");

const rustSignalCmdSource = readFileSync(
  path.join(ROOT, "src-tauri", "src", "commands", "signal.rs"),
  "utf8",
);
assert.match(rustSignalCmdSource, /blocking_save_file/, "CSV export must use Rust native file dialog");
for (const errorCode of [
  "signal_replay_channel_required",
  "signal_replay_channel_not_found",
]) {
  assert.ok(
    rustSignalCmdSource.includes(`"${errorCode}"`),
    `Rust replay channel validation must emit the localized AppError code ${errorCode}`,
  );
}

// 8. Gap-aware curve segmentation: no drawable segment may span a gap.
assert.deepEqual(splitSeriesAtGaps([], []), []);
assert.deepEqual(splitSeriesAtGaps([], [{ tMs: 10, droppedEvents: 1, droppedBytes: 2 }]), []);
const gapPoints = [
  { tMs: 0, value: 1 },
  { tMs: 100, value: 2 },
  { tMs: 200, value: 3 },
  { tMs: 300, value: 4 },
];
const segmentGap = { tMs: 150, droppedEvents: 2, droppedBytes: 12 };
const noGaps = splitSeriesAtGaps(gapPoints, []);
assert.deepEqual(noGaps, [gapPoints], "without gaps every sample stays in one segment");
assert.notEqual(noGaps[0], gapPoints, "helper returns a fresh segment array without mutating input");
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [segmentGap]),
  [[gapPoints[0], gapPoints[1]], [gapPoints[2], gapPoints[3]]],
  "a gap between samples breaks the curve into two segments",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [{ tMs: 100, droppedEvents: 1, droppedBytes: 0 }]),
  [[gapPoints[0]], [gapPoints[1], gapPoints[2], gapPoints[3]]],
  "a gap at a sample timestamp starts the post-gap segment at that sample",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [
    segmentGap,
    { tMs: 50, droppedEvents: 1, droppedBytes: 1 },
    { tMs: 50, droppedEvents: 1, droppedBytes: 1 },
    { tMs: 50, droppedEvents: 1, droppedBytes: 1 },
  ]),
  [[gapPoints[0]], [gapPoints[1]], [gapPoints[2], gapPoints[3]]],
  "unsorted and duplicated gap timestamps normalize without empty segments",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [{ tMs: -1, droppedEvents: 1, droppedBytes: 1 }]),
  [gapPoints],
  "a gap before the first sample does not split the series",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [{ tMs: 10_000, droppedEvents: 1, droppedBytes: 1 }]),
  [gapPoints],
  "a gap after the last sample does not split the series",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [
    { tMs: 120, droppedEvents: 1, droppedBytes: 1 },
    { tMs: 220, droppedEvents: 1, droppedBytes: 1 },
  ]),
  [[gapPoints[0], gapPoints[1]], [gapPoints[2]], [gapPoints[3]]],
  "two gaps surrounding one sample isolate it in its own segment",
);
assert.deepEqual(
  splitSeriesAtGaps(
    [gapPoints[2], gapPoints[0], gapPoints[3], gapPoints[1]],
    [segmentGap],
  ),
  [[gapPoints[0], gapPoints[1]], [gapPoints[2], gapPoints[3]]],
  "an out-of-order batch is sorted before splitting",
);
const nonFinitePoints = [
  gapPoints[0],
  { tMs: Number.NaN, value: 10 },
  { tMs: 50, value: Number.POSITIVE_INFINITY },
  gapPoints[1],
  { tMs: 200, value: Number.NEGATIVE_INFINITY },
  gapPoints[3],
];
assert.deepEqual(
  splitSeriesAtGaps(nonFinitePoints, [segmentGap]),
  [[gapPoints[0], gapPoints[1]], [gapPoints[3]]],
  "non-finite samples are skipped instead of connecting across them",
);
assert.deepEqual(
  splitSeriesAtGaps(gapPoints, [segmentGap, { tMs: Number.NaN, droppedEvents: 1, droppedBytes: 1 }]),
  [[gapPoints[0], gapPoints[1]], [gapPoints[2], gapPoints[3]]],
  "non-finite gap timestamps are ignored",
);

const gapBreaks = [50, 150, 250].map(tMs => ({ tMs, droppedEvents: 1, droppedBytes: 1 }));
const gapAtSamplePoints = [
  { tMs: 0, value: 1 },
  { tMs: 100, value: 2 },
  { tMs: 150, value: 2.5 },
  { tMs: 200, value: 3 },
  { tMs: 300, value: 4 },
];
const gapSegments = splitSeriesAtGaps(gapAtSamplePoints, [
  { tMs: 50, droppedEvents: 1, droppedBytes: 1 },
  { tMs: 150, droppedEvents: 1, droppedBytes: 1 },
]);
assert.deepEqual(
  gapSegments,
  [[gapAtSamplePoints[0]], [gapAtSamplePoints[1]], gapAtSamplePoints.slice(2)],
  "a sample exactly at a gap timestamp starts the post-gap segment",
);
assert.deepEqual(
  splitSeriesAtGaps(
    [{ tMs: 100, value: 1 }, { tMs: 200, value: 2 }],
    [{ tMs: 100, droppedEvents: 1, droppedBytes: 1 }],
  ),
  [[{ tMs: 100, value: 1 }, { tMs: 200, value: 2 }]],
  "a gap at the first sample leaves no pre-gap data to disconnect",
);

const invariantPoints = [
  { tMs: 0, value: 1 },
  { tMs: 60, value: 2 },
  { tMs: 100, value: 3 },
  { tMs: 200, value: 4 },
  { tMs: 300, value: 5 },
];
const invariantSegments = splitSeriesAtGaps(invariantPoints, gapBreaks);
assert.deepEqual(
  invariantSegments,
  [[invariantPoints[0]], [invariantPoints[1], invariantPoints[2]], [invariantPoints[3]], [invariantPoints[4]]],
);
for (const segment of invariantSegments) {
  for (const gap of gapBreaks) {
    const hasBefore = segment.some(point => point.tMs < gap.tMs);
    const hasAtOrAfter = segment.some(point => point.tMs >= gap.tMs);
    assert.ok(
      !(hasBefore && hasAtOrAfter),
      `segment ${JSON.stringify(segment)} must not span the gap at ${gap.tMs}ms`,
    );
  }
}

// 9. SignalPlotter source consumes generated limits instead of duplicating them.
const coreSource = readFileSync(
  path.join(ROOT, "src", "core", "signal-plotter.ts"),
  "utf8",
);
assert.match(
  coreSource,
  /from "\.\/generated\/SignalLimits\.ts"/,
  "signal-plotter must import the Rust-generated SignalLimits",
);
assert.doesNotMatch(
  coreSource,
  /export const (?:MAX_SIGNAL_CHANNELS|MIN_FRAMING_MAX_BYTES|MAX_FRAMING_MAX_BYTES|MAX_REGEX_PATTERN_LEN|BINARY_DATA_TYPES|BINARY_ENDIANS)\s*=/,
  "signal-plotter must not redeclare generated limits/enums",
);
for (const literal of [
  "maxBytes: 16384",
  "maxBytes: 16 * 1024",
  "length: 4",
  "dataType: \"u16\"",
  "endian: \"little\"",
  "delimiter: \",\"",
  "scale: 1",
  "offsetValue: 0",
  "autoDiscover: true",
]) {
  assert.ok(
    !coreSource.includes(literal),
    `signal-plotter must not hardcode generated default ${literal}`,
  );
}

console.log("[check:signal-plotter] OK (presets + generated limits + viewport/zoom/pan + gap splitting + overflow footer + offline replay + palette/numeric/a11y + zero-idle invariants passed)");
