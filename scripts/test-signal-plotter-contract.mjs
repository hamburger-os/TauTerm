#!/usr/bin/env node
/**
 * Data Foundation & Signal Quick Plotter contract tests.
 *
 * Verifies built-in ExtractorProfiles, viewport/zoom/pan/nearest-sample math,
 * zero-idle-subscription collapsed panel invariant, and Rust native CSV export boundary.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUILTIN_EXTRACTOR_PROFILES,
  MAX_SIGNAL_CHANNELS,
  PLOT_CHANNEL_COLORS,
  addExtractorMapping,
  computeAutoViewport,
  defaultExtractorForKind,
  defaultFramingForKind,
  findNearestSample,
  formatSignalValue,
  formatTimeTickMs,
  mergeExtractorProfiles,
  panTimeRange,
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
assert.equal(BUILTIN_EXTRACTOR_PROFILES[0].extractor.kind, "key_value");

const personal = sanitizeStoredProfiles([
  {
    id: "u1",
    name: "Custom Motor",
    framing: { kind: "line", delimiter: "\n", maxBytes: 16384 },
    extractor: { kind: "key_value", autoDiscover: false, keys: ["rpm"] },
    updatedAt: 123,
  },
  { id: "", name: "Bad" },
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

console.log("[check:signal-plotter] OK (presets + viewport/zoom/pan + offline replay + zero-idle invariants passed)");
