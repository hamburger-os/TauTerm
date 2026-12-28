#!/usr/bin/env node
/**
 * Data Foundation & Signal Quick Plotter contract tests.
 *
 * Verifies built-in ExtractorProfiles, viewport/zoom/pan/nearest-sample math,
 * numeric draft parsing, theme-aware palette contrast and dash encoding,
 * accessible canvas invariants, zero-idle-subscription collapsed panel invariant,
 * and the Rust native CSV export boundary.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_EXTRACTOR_PROFILES,
  MAX_SIGNAL_CHANNELS,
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
  validateExtractorConfig,
  validateFramingConfig,
  zoomTimeRange,
} from "../src/core/signal-plotter.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Built-in presets & palette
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

console.log("[check:signal-plotter] OK (presets + viewport/zoom/pan + offline replay + palette/numeric/a11y + zero-idle invariants passed)");
