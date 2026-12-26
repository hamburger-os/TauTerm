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
  PLOT_CHANNEL_COLORS,
  computeAutoViewport,
  findNearestSample,
  formatSignalValue,
  formatTimeTickMs,
  mergeExtractorProfiles,
  panTimeRange,
  sanitizeStoredProfiles,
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

// 6. Architectural invariants: zero idle overhead + Rust native CSV dialog + Replay offline plotter
const panelSource = readFileSync(
  path.join(ROOT, "src", "components", "Tools", "SignalPlotterPanel.tsx"),
  "utf8",
);
assert.match(panelSource, /defaultExpanded=\{false\}/, "SignalPlotterPanel must default to collapsed");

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
