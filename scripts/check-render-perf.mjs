#!/usr/bin/env node
// Gate the real-WebView render/throughput measurement written by
// tests/e2e/specs/render-perf.spec.js.
//
// Policy (see tests/e2e/perf/policy.mjs and docs/community/TESTING.md):
//   1. Structural integrity is mandatory: the measurement must exist, be valid JSON,
//      match the workload signature/settings, carry complete provenance, contain
//      the full sample counts for both surfaces, and report zero benchmark errors.
//      Missing, short, malformed or zero-test measurements fail closed.
//   2. The recorded environment class must match what the caller expected
//      (`--expected-environment-class`, set by the workflow). A mismatch fails.
//   3. Absolute hard floors are enforced for every run, independent of any baseline.
//   4. If a baseline exists for the measured environment class, the run must also
//      stay within the relative regression limits. A baseline that claims the same
//      class but was recorded on a different OS/arch/WebView major/DPR/renderer or
//      workload is an environment mismatch and fails closed.
//   5. If no baseline exists for the measured class, the gate reports
//      `hard-floor-only` (exit 0 unless --require-baseline): it never claims a
//      relative-regression pass. Recorded baselines exist for the developer
//      Windows 11 host, the `github-hosted-windows-2025` runner and the
//      `selfhosted-windows-x64` class, so hosted and Release runs normally match
//      a baseline and apply the relative limits; Release additionally requires
//      the hosted baseline (`--require-baseline`).
//
// Measurements and checks are printed before exiting, on success and on failure,
// and are written to the report JSON (and optional Markdown summary).
//
// Modes:
//   node scripts/check-render-perf.mjs [gate] [options]
//   node scripts/check-render-perf.mjs record --out <baseline.json> [options]
//
// Options: --measurement <file> --baseline-dir <dir>
//          --expected-environment-class <class> --report <file> --summary <file>
//          --require-baseline --notes <text> --out <file>

import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BASELINE_KIND,
  HARD_FLOORS,
  MEASUREMENT_KIND,
  MINIMUM_SAMPLES,
  RELATIVE_LIMITS,
  SCHEMA_VERSION,
  SURFACE_KEYS,
  stableEqual,
  workloadDescriptor,
  workloadSignature,
} from "../tests/e2e/perf/policy.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const defaultMeasurement = path.join(repoRoot, ".cache/e2e/artifacts/render-perf-measurement.json");
const defaultBaselineDir = path.join(repoRoot, "tests/e2e/perf/baselines");
const defaultReport = path.join(repoRoot, ".cache/e2e/artifacts/render-perf-gate.json");

const isFiniteNumber = value => typeof value === "number" && Number.isFinite(value);
const round = (value, digits = 2) => (isFiniteNumber(value) ? Number(value.toFixed(digits)) : null);

function parseArgs(argv) {
  const args = { mode: "gate", positional: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--require-baseline") { args.requireBaseline = true; continue; }
    if (token.startsWith("--")) {
      const key = token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${token}`);
      args[key] = value;
      index += 1;
      continue;
    }
    args.positional.push(token);
  }
  if (args.positional.length > 0) {
    const [first, ...rest] = args.positional;
    if (first !== "gate" && first !== "record") throw new Error(`unknown command ${JSON.stringify(first)}; expected "gate" or "record"`);
    args.mode = first;
    args.positional = rest;
  }
  if (args.positional.length > 0) throw new Error(`unexpected positional arguments: ${args.positional.join(" ")}`);
  return args;
}

function checkSummary(label, summary, { allowZero = false, expectedSamples } = {}) {
  const problems = [];
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return [`${label}: missing or not an object`];
  const { n, min, p50, p95, max, samples } = summary;
  if (!Number.isInteger(n) || n < 1) problems.push(`${label}: invalid sample count n=${JSON.stringify(n)}`);
  if (expectedSamples !== undefined && n !== expectedSamples) problems.push(`${label}: n=${n} != runs ${expectedSamples}`);
  if (!Array.isArray(samples)) {
    problems.push(`${label}: samples is not an array`);
  } else {
    if (samples.length !== n) problems.push(`${label}: samples length ${samples.length} != n ${n}`);
    if (samples.some(value => !isFiniteNumber(value) || (allowZero ? value < 0 : value <= 0))) {
      problems.push(`${label}: contains non-finite, negative or zero sample`);
    }
    if (samples.some((value, index) => index > 0 && value < samples[index - 1])) problems.push(`${label}: samples are not sorted`);
  }
  for (const [key, value] of Object.entries({ min, p50, p95, max })) {
    if (!isFiniteNumber(value)) problems.push(`${label}: ${key} is not finite`);
    else if (allowZero ? value < 0 : value <= 0) problems.push(`${label}: ${key}=${value} is not positive`);
  }
  if (isFiniteNumber(min) && isFiniteNumber(p50) && isFiniteNumber(p95) && isFiniteNumber(max)) {
    if (!(min <= p50 && p50 <= p95 && p95 <= max)) problems.push(`${label}: percentile order violated (min=${min}, p50=${p50}, p95=${p95}, max=${max})`);
    if (Array.isArray(samples) && samples.length > 0 && (samples[0] !== min || samples[samples.length - 1] !== max)) {
      problems.push(`${label}: min/max do not match the recorded samples`);
    }
  }
  return problems;
}

function requiredString(problems, value, label) {
  if (typeof value !== "string" || value.trim().length === 0) problems.push(`${label}: missing or empty`);
}

/** Structural validation; returns a list of fail-closed problems. */
function validateMeasurement(measurement) {
  const problems = [];
  if (!measurement || typeof measurement !== "object" || Array.isArray(measurement)) {
    return { problems: ["measurement is not a JSON object"] };
  }
  if (measurement.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion: expected ${SCHEMA_VERSION}, got ${JSON.stringify(measurement.schemaVersion)}`);
  if (measurement.kind !== MEASUREMENT_KIND) problems.push(`kind: expected ${MEASUREMENT_KIND}, got ${JSON.stringify(measurement.kind)}`);
  if (typeof measurement.generatedAt !== "string" || Number.isNaN(Date.parse(measurement.generatedAt))) {
    problems.push("generatedAt: missing or not an ISO timestamp");
  }
  const expectedWorkload = { ...workloadDescriptor(), signature: workloadSignature() };
  if (!stableEqual(measurement.workload, expectedWorkload)) {
    problems.push("workload: descriptor/signature does not match the current benchmark workload (settings, line count, payload size or run counts changed)");
  }
  if (measurement.settingsPinned !== true) problems.push("settingsPinned: the benchmark did not confirm its pinned visual preferences");

  const env = measurement.environment;
  if (!env || typeof env !== "object") {
    problems.push("environment: missing");
  } else {
    for (const key of ["runnerClass", "host", "os", "osRelease", "arch", "cpuModel", "webviewVersion", "node"]) {
      requiredString(problems, env[key], `environment.${key}`);
    }
    if (!Number.isInteger(env.webviewMajor) || env.webviewMajor <= 0) problems.push(`environment.webviewMajor: invalid (${JSON.stringify(env.webviewMajor)})`);
    if (!isFiniteNumber(env.totalMemoryMiB) || env.totalMemoryMiB <= 0) problems.push(`environment.totalMemoryMiB: invalid (${JSON.stringify(env.totalMemoryMiB)})`);
    if (!env.git || typeof env.git !== "object") problems.push("environment.git: missing");
    else {
      if (typeof env.git.sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(env.git.sha)) problems.push(`environment.git.sha: invalid (${JSON.stringify(env.git.sha)})`);
      if (typeof env.git.dirty !== "boolean") problems.push("environment.git.dirty: missing");
    }
    if (!env.build || typeof env.build !== "object" || typeof env.build.binarySha256 !== "string" || !/^[0-9a-f]{64}$/i.test(env.build.binarySha256)) {
      problems.push("environment.build.binarySha256: missing or not a SHA-256");
    }
    if (!isFiniteNumber(env.viewport?.devicePixelRatio) || env.viewport.devicePixelRatio <= 0) problems.push("environment.viewport.devicePixelRatio: invalid");
    if (env.page?.visibilityState !== "visible") problems.push(`environment.page.visibilityState: must be "visible" for representative frame cadence, got ${JSON.stringify(env.page?.visibilityState)}`);
    if (env.page?.hasFocus === false) problems.push("environment.page.hasFocus: the WebView was not focused");
  }

  if (!Array.isArray(measurement.errors)) problems.push("errors: missing (must be an array)");
  else if (measurement.errors.length > 0) {
    problems.push(`benchmark reported ${measurement.errors.length} error(s): ${String(measurement.errors[0]).split("\n")[0]}`);
  }

  const calibration = measurement.longTaskCalibration;
  if (!calibration || typeof calibration !== "object") {
    problems.push("longTaskCalibration: missing");
  } else {
    if (typeof calibration.usable !== "boolean") problems.push("longTaskCalibration.usable: missing");
    if (!isFiniteNumber(calibration.busyLoopMs) || calibration.busyLoopMs < 100) problems.push("longTaskCalibration.busyLoopMs: the busy-loop calibration did not run");
    if (!Number.isInteger(calibration.entriesAfterBusyLoop) || calibration.entriesAfterBusyLoop < 0) problems.push("longTaskCalibration.entriesAfterBusyLoop: invalid");
    if (calibration.usable === true && calibration.entriesAfterBusyLoop === 0) problems.push("longTaskCalibration: usable=true without entries");
  }

  const surfaces = measurement.surfaces;
  if (!surfaces || typeof surfaces !== "object") {
    problems.push("surfaces: missing");
    return { problems };
  }
  for (const key of SURFACE_KEYS) {
    const surface = surfaces[key];
    const label = `surface ${key}`;
    if (!surface || typeof surface !== "object") { problems.push(`${label}: missing (both surfaces are required)`); continue; }
    const { renderer } = surface;
    if (key === "cpu" && renderer !== "dom") problems.push(`${label}: renderer must be "dom" for the CPU policy, got ${JSON.stringify(renderer)}`);
    if (key === "auto" && renderer !== "webgl" && renderer !== "dom") problems.push(`${label}: renderer must be "webgl" or "dom", got ${JSON.stringify(renderer)}`);
    const dom = renderer === "dom";
    if (!Number.isInteger(surface.geometry?.rows) || surface.geometry.rows < 5) problems.push(`${label}: geometry.rows invalid (${JSON.stringify(surface.geometry?.rows)})`);

    const flood = surface.flood;
    if (!flood || typeof flood !== "object") { problems.push(`${label}: flood results missing`); }
    else {
      if (!Number.isInteger(flood.runs) || flood.runs < MINIMUM_SAMPLES.flood) {
        problems.push(`${label}: flood has ${JSON.stringify(flood.runs)} run(s); at least ${MINIMUM_SAMPLES.flood} required`);
      }
      if (flood.payloadBytes !== expectedWorkload.floodPayloadBytes) problems.push(`${label}: flood payloadBytes ${JSON.stringify(flood.payloadBytes)} != ${expectedWorkload.floodPayloadBytes}`);
      if (flood.cursor?.dsrVerified !== true) problems.push(`${label}: flood cursor position was not verified by DSR`);
      if (flood.cursor?.endRow !== surface.geometry?.rows || flood.cursor?.endCol !== 1) problems.push(`${label}: flood cursor metadata inconsistent (${JSON.stringify(flood.cursor)})`);
      for (const [name, summary, allowZero] of [
        ["parseMs", flood.parseMs, false],
        ["throughputMiBPerSec", flood.throughputMiBPerSec, false],
        ["frameCount", flood.frameCount, false],
        ["frameGapP50Ms", flood.frameGapP50Ms, false],
        ["frameGapP95Ms", flood.frameGapP95Ms, false],
        ["longestFrameGapMs", flood.longestFrameGapMs, false],
        ["framesOver50Ms", flood.framesOver50Ms, true],
        ["framesOver100Ms", flood.framesOver100Ms, true],
        ["paintMs", flood.paintMs, false],
      ]) {
        if (name === "paintMs" && !dom) {
          if (summary !== undefined) problems.push(`${label}: flood.paintMs reported for a non-DOM renderer`);
          continue;
        }
        const summaryProblems = checkSummary(`${label} flood.${name}`, summary, {
          allowZero,
          expectedSamples: Number.isInteger(flood.runs) ? flood.runs : undefined,
        });
        problems.push(...summaryProblems);
      }
    }

    const echo = surface.echo;
    if (!echo || typeof echo !== "object") { problems.push(`${label}: echo results missing`); }
    else {
      if (!Number.isInteger(echo.runs) || echo.runs < MINIMUM_SAMPLES.echo) {
        problems.push(`${label}: echo has ${JSON.stringify(echo.runs)} run(s); at least ${MINIMUM_SAMPLES.echo} required`);
      }
      for (const [name, summary, allowZero] of [
        ["clickToFixtureMs", echo.clickToFixtureMs, true],
        ["roundTripMs", echo.roundTripMs, false],
        ["paintMs", echo.paintMs, false],
      ]) {
        if (name === "paintMs" && !dom) {
          if (summary !== undefined) problems.push(`${label}: echo.paintMs reported for a non-DOM renderer`);
          continue;
        }
        problems.push(...checkSummary(`${label} echo.${name}`, summary, { allowZero, expectedSamples: Number.isInteger(echo.runs) ? echo.runs : undefined }));
      }
    }
  }
  return { problems };
}

function validateBaseline(baseline, file) {
  const problems = [];
  const label = `baseline ${file}`;
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return [`${label}: not a JSON object`];
  if (baseline.schemaVersion !== SCHEMA_VERSION) problems.push(`${label}: schemaVersion ${JSON.stringify(baseline.schemaVersion)} != ${SCHEMA_VERSION}`);
  if (baseline.kind !== BASELINE_KIND) problems.push(`${label}: kind ${JSON.stringify(baseline.kind)} != ${BASELINE_KIND}`);
  requiredString(problems, baseline.environmentClass, `${label}.environmentClass`);
  if (!baseline.recorded || typeof baseline.recorded !== "object") problems.push(`${label}: recorded provenance missing`);
  else {
    for (const key of ["host", "os", "osRelease", "arch", "cpuModel", "webviewVersion"]) requiredString(problems, baseline.recorded[key], `${label}.recorded.${key}`);
    if (!Number.isInteger(baseline.recorded.webviewMajor) || baseline.recorded.webviewMajor <= 0) problems.push(`${label}: recorded.webviewMajor invalid`);
    if (!isFiniteNumber(baseline.recorded.viewport?.devicePixelRatio)) problems.push(`${label}: recorded.viewport.devicePixelRatio missing`);
  }
  if (!baseline.workload || typeof baseline.workload !== "object" || typeof baseline.workload.signature !== "string") problems.push(`${label}: workload signature missing`);
  if (!baseline.metrics || typeof baseline.metrics !== "object") {
    problems.push(`${label}: metrics missing`);
    return problems;
  }
  for (const key of SURFACE_KEYS) {
    const surface = baseline.metrics[key];
    if (!surface || typeof surface !== "object") { problems.push(`${label}: metrics.${key} missing`); continue; }
    const dom = surface.renderer === "dom";
    if (surface.renderer !== "webgl" && surface.renderer !== "dom") problems.push(`${label}: metrics.${key}.renderer invalid`);
    if (key === "cpu" && !dom) problems.push(`${label}: metrics.cpu.renderer must be "dom"`);
    for (const [name, summary] of [
      [`${key}.flood.parseMs`, surface.flood?.parseMs],
      [`${key}.flood.throughputMiBPerSec`, surface.flood?.throughputMiBPerSec],
      [`${key}.echo.roundTripMs`, surface.echo?.roundTripMs],
    ]) problems.push(...checkSummary(`${label} ${name}`, summary));
    if (dom) {
      problems.push(...checkSummary(`${label} ${key}.flood.paintMs`, surface.flood?.paintMs));
      problems.push(...checkSummary(`${label} ${key}.echo.paintMs`, surface.echo?.paintMs));
    }
  }
  return problems;
}

/** Load the baseline recorded for `environmentClass`; malformed files fail closed. */
async function loadBaseline(baselineDir, environmentClass) {
  if (!existsSync(baselineDir)) {
    return { baseline: null, file: null, problems: [], note: `baseline directory ${baselineDir} does not exist` };
  }
  const entries = (await readdir(baselineDir)).filter(name => name.endsWith(".json")).sort();
  const problems = [];
  let match = null;
  for (const name of entries) {
    const file = path.join(baselineDir, name);
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      problems.push(`baseline ${name}: invalid JSON: ${error.message}`);
      continue;
    }
    const fileProblems = validateBaseline(parsed, name);
    if (fileProblems.length > 0) {
      problems.push(...fileProblems);
      continue;
    }
    if (parsed.environmentClass === environmentClass) {
      if (match) problems.push(`multiple baselines claim environment class ${environmentClass}: ${match.name} and ${name}`);
      else match = { name, file, baseline: parsed };
    }
  }
  if (problems.length > 0) return { baseline: null, file: null, problems, note: null };
  return { baseline: match?.baseline ?? null, file: match?.file ?? null, problems: [], note: match ? null : `no baseline recorded for environment class ${environmentClass}` };
}

function compareEnvironment(measurement, baseline) {
  const problems = [];
  const measured = measurement.environment;
  const recorded = baseline.recorded;
  const pairs = [
    ["os", measured.os, recorded.os],
    ["arch", measured.arch, recorded.arch],
    ["webviewMajor", measured.webviewMajor, recorded.webviewMajor],
    ["viewport.devicePixelRatio", measured.viewport?.devicePixelRatio, recorded.viewport?.devicePixelRatio],
  ];
  for (const [label, left, right] of pairs) {
    if (String(left) !== String(right)) problems.push(`environment mismatch: ${label} measurement=${JSON.stringify(left)} baseline=${JSON.stringify(right)}`);
  }
  for (const key of SURFACE_KEYS) {
    const measuredRenderer = measurement.surfaces[key].renderer;
    const baselineRenderer = baseline.metrics[key]?.renderer;
    if (measuredRenderer !== baselineRenderer) {
      problems.push(`environment mismatch: surface ${key} renderer measurement=${JSON.stringify(measuredRenderer)} baseline=${JSON.stringify(baselineRenderer)}`);
    }
  }
  if (!stableEqual(measurement.workload, baseline.workload)) {
    problems.push("workload mismatch: measurement workload differs from the baseline workload");
  }
  return problems;
}

function hardFloorChecks(measurement) {
  const checks = [];
  const add = (surface, metric, value, kind, limit, unit) => {
    if (!isFiniteNumber(value)) return;
    const pass = kind === "max" ? value <= limit : value >= limit;
    checks.push({ kind: "hard-floor", surface, metric, value: round(value), limit, direction: kind === "max" ? "<=" : ">=", unit, pass });
  };
  for (const key of SURFACE_KEYS) {
    const surface = measurement.surfaces[key];
    if (!surface?.flood || !surface?.echo) continue;
    const dom = surface.renderer === "dom";
    add(key, "flood.parseMs.p95", surface.flood.parseMs.p95, "max", HARD_FLOORS.flood.parseMsP95Max, "ms");
    add(key, "flood.throughputMiBPerSec.p50", surface.flood.throughputMiBPerSec.p50, "min", HARD_FLOORS.flood.throughputMiBPerSecP50Min, "MiB/s");
    add(key, "flood.frameGapP95Ms.p50", surface.flood.frameGapP95Ms.p50, "max", HARD_FLOORS.flood.frameGapP95MsP50Max, "ms");
    add(key, "flood.longestFrameGapMs.max", surface.flood.longestFrameGapMs.max, "max", HARD_FLOORS.flood.longestFrameGapMsMax, "ms");
    if (dom) add(key, "flood.paintMs.p95", surface.flood.paintMs.p95, "max", HARD_FLOORS.flood.paintMsP95Max, "ms");
    add(key, "echo.roundTripMs.p95", surface.echo.roundTripMs.p95, "max", HARD_FLOORS.echo.roundTripMsP95Max, "ms");
    if (dom) add(key, "echo.paintMs.p95", surface.echo.paintMs.p95, "max", HARD_FLOORS.echo.paintMsP95Max, "ms");
  }
  return checks;
}

function relativeChecks(measurement, baseline) {
  const checks = [];
  const addLatency = (surface, metric, value, baselineValue) => {
    if (!isFiniteNumber(value) || !isFiniteNumber(baselineValue) || baselineValue <= 0) {
      checks.push({ kind: "relative", surface, metric, value: round(value), baseline: round(baselineValue), limit: RELATIVE_LIMITS.maxLatencyRatio, ratio: null, pass: false, detail: "missing or invalid baseline/metric value" });
      return;
    }
    const ratio = value / baselineValue;
    checks.push({
      kind: "relative", surface, metric, value: round(value), baseline: round(baselineValue),
      limit: RELATIVE_LIMITS.maxLatencyRatio, ratio: round(ratio), direction: "max-ratio",
      pass: ratio <= RELATIVE_LIMITS.maxLatencyRatio,
    });
  };
  const addThroughput = (surface, metric, value, baselineValue) => {
    if (!isFiniteNumber(value) || !isFiniteNumber(baselineValue) || baselineValue <= 0) {
      checks.push({ kind: "relative", surface, metric, value: round(value), baseline: round(baselineValue), limit: RELATIVE_LIMITS.minThroughputRatio, ratio: null, pass: false, detail: "missing or invalid baseline/metric value" });
      return;
    }
    const ratio = value / baselineValue;
    checks.push({
      kind: "relative", surface, metric, value: round(value), baseline: round(baselineValue),
      limit: RELATIVE_LIMITS.minThroughputRatio, ratio: round(ratio), direction: "min-ratio",
      pass: ratio >= RELATIVE_LIMITS.minThroughputRatio,
    });
  };
  for (const key of SURFACE_KEYS) {
    const measured = measurement.surfaces[key];
    const reference = baseline.metrics[key];
    if (!measured?.flood || !measured?.echo || !reference?.flood || !reference?.echo) {
      checks.push({ kind: "relative", surface: key, metric: "(surface)", value: null, baseline: null, pass: false, detail: "surface missing from measurement or baseline" });
      continue;
    }
    addLatency(key, "flood.parseMs.p50", measured.flood.parseMs.p50, reference.flood.parseMs.p50);
    addLatency(key, "flood.parseMs.p95", measured.flood.parseMs.p95, reference.flood.parseMs.p95);
    addThroughput(key, "flood.throughputMiBPerSec.p50", measured.flood.throughputMiBPerSec.p50, reference.flood.throughputMiBPerSec.p50);
    addLatency(key, "echo.roundTripMs.p95", measured.echo.roundTripMs.p95, reference.echo.roundTripMs.p95);
    if (measured.renderer === "dom") {
      addLatency(key, "flood.paintMs.p95", measured.flood.paintMs?.p95, reference.flood.paintMs?.p95);
      addLatency(key, "echo.paintMs.p95", measured.echo.paintMs?.p95, reference.echo.paintMs?.p95);
    }
  }
  return checks;
}

function formatMeasurements(measurement) {
  const lines = [];
  if (!measurement || typeof measurement !== "object" || !measurement.surfaces || typeof measurement.surfaces !== "object") return lines;
  for (const key of Object.keys(measurement.surfaces)) {
    const surface = measurement.surfaces[key];
    if (!surface || typeof surface !== "object") continue;
    const flood = surface.flood ?? {};
    const echo = surface.echo ?? {};
    const parts = [
      `renderer=${surface.renderer ?? "?"}`,
      `flood parse p50/p95=${isFiniteNumber(flood.parseMs?.p50) ? flood.parseMs.p50 : "?"}/${isFiniteNumber(flood.parseMs?.p95) ? flood.parseMs.p95 : "?"}ms`,
      `throughput p50=${isFiniteNumber(flood.throughputMiBPerSec?.p50) ? flood.throughputMiBPerSec.p50 : "?"} MiB/s`,
      `frame gap p95(median)=${isFiniteNumber(flood.frameGapP95Ms?.p50) ? flood.frameGapP95Ms.p50 : "?"}ms`,
      `longest frame gap(max)=${isFiniteNumber(flood.longestFrameGapMs?.max) ? flood.longestFrameGapMs.max : "?"}ms`,
      `echo round-trip p95=${isFiniteNumber(echo.roundTripMs?.p95) ? echo.roundTripMs.p95 : "?"}ms`,
    ];
    if (flood.paintMs) parts.push(`flood paint p95=${isFiniteNumber(flood.paintMs?.p95) ? flood.paintMs.p95 : "?"}ms`);
    if (echo.paintMs) parts.push(`echo paint p95=${isFiniteNumber(echo.paintMs?.p95) ? echo.paintMs.p95 : "?"}ms`);
    parts.push(`runs=${flood.runs ?? "?"}/${echo.runs ?? "?"}`);
    lines.push(`  ${key}: ${parts.join("; ")}`);
  }
  return lines;
}

function formatCheck(check) {
  if (check.kind === "hard-floor") {
    return `[${check.pass ? "PASS" : "FAIL"}] hard floor ${check.surface} ${check.metric}: ${check.value} ${check.direction} ${check.limit}${check.unit ? ` ${check.unit}` : ""}`;
  }
  if (check.kind === "relative") {
    const ratio = check.ratio === null || check.ratio === undefined ? "n/a" : `x${check.ratio}`;
    const limit = check.direction === "min-ratio" && isFiniteNumber(check.limit) ? Number(check.limit.toFixed(3)) : check.limit;
    return `[${check.pass ? "PASS" : "FAIL"}] relative ${check.surface} ${check.metric}: ${check.value} vs baseline ${check.baseline} (${ratio}; limit ${check.direction === "min-ratio" ? ">=" : "<="} ${limit})`;
  }
  return `[${check.pass ? "PASS" : "FAIL"}] ${check.kind} ${check.detail ?? check.metric ?? ""}`;
}

function markdownSummary(report) {
  const lines = [];
  const title = { passed: "PASSED", "hard-floor-only": "HARD-FLOOR-ONLY", failed: "FAILED" }[report.verdict] ?? report.verdict;
  lines.push(`### Real-WebView render/throughput gate — ${title}`);
  lines.push("");
  if (report.measurement?.environmentClass) {
    const env = report.measurement;
    lines.push(`- Environment: \`${env.environmentClass}\`, WebView ${env.webviewVersion ?? "?"}, ${env.os ?? "?"} ${env.osRelease ?? ""}, git ${env.gitSha ?? "?"}${env.gitDirty === true ? " (dirty)" : ""}`);
  }
  lines.push(`- Measurement: \`${report.measurementPath}\``);
  if (report.baseline) {
    lines.push(`- Baseline: \`${report.baseline.path}\` (${report.baseline.environmentClass}, recorded ${report.baseline.recordedAt ?? "?"}) — relative comparison ${report.baselineComparison}`);
  } else {
    lines.push(`- Baseline: none for this environment class — **hard floors only**; no relative-regression pass is claimed.`);
  }
  if (report.measurements) {
    lines.push("");
    lines.push("| Surface | Flood parse p50/p95 (ms) | Throughput p50 (MiB/s) | Longest frame gap (ms) | Echo round-trip p95 (ms) | Flood paint p95 (ms) | Echo paint p95 (ms) |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const key of Object.keys(report.measurements)) {
      const surface = report.measurements[key] ?? {};
      const f = surface.flood ?? {};
      const e = surface.echo ?? {};
      const show = value => (isFiniteNumber(value) ? value : "—");
      lines.push(`| ${key} (${surface.renderer ?? "?"}) | ${show(f.parseMs?.p50)} / ${show(f.parseMs?.p95)} | ${show(f.throughputMiBPerSec?.p50)} | ${show(f.longestFrameGapMs?.max)} | ${show(e.roundTripMs?.p95)} | ${show(f.paintMs?.p95)} | ${show(e.paintMs?.p95)} |`);
    }
  }
  const failedChecks = (report.checks ?? []).filter(check => !check.pass);
  if (failedChecks.length > 0) {
    lines.push("");
    lines.push("**Failed checks**");
    for (const check of failedChecks) lines.push(`- ${formatCheck(check).replace(/^\[FAIL\] /, "")}`);
  }
  if ((report.problems ?? []).length > 0) {
    lines.push("");
    lines.push("**Problems**");
    for (const problem of report.problems) lines.push(`- ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}

async function writeReport(report, reportPath, summaryPath) {
  try {
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  } catch (error) {
    console.error(`Could not write gate report ${reportPath}: ${error.message}`);
  }
  if (summaryPath) {
    try {
      await mkdir(path.dirname(summaryPath), { recursive: true });
      await writeFile(summaryPath, markdownSummary(report), "utf8");
    } catch (error) {
      console.error(`Could not write gate summary ${summaryPath}: ${error.message}`);
    }
  }
}

function baseReport(args, reportPath) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: "tauterm-render-perf-gate",
    generatedAt: new Date().toISOString(),
    measurementPath: path.resolve(args.measurement ?? defaultMeasurement),
    reportPath: path.resolve(reportPath),
    expectedEnvironmentClass: args.expectedEnvironmentClass ?? null,
    requireBaseline: Boolean(args.requireBaseline),
    verdict: "failed",
    exitCode: 1,
    baselineComparison: "not-evaluated",
    measurement: null,
    baseline: null,
    checks: [],
    problems: [],
    measurements: null,
  };
}

async function runRecord(args) {
  const measurementPath = args.measurement ?? defaultMeasurement;
  const out = args.out;
  if (!out) {
    console.error("record mode requires --out <baseline.json>");
    return 1;
  }
  let measurement;
  try {
    measurement = JSON.parse(await readFile(measurementPath, "utf8"));
  } catch (error) {
    console.error(`Cannot read measurement ${measurementPath}: ${error.message}`);
    return 1;
  }
  const { problems } = validateMeasurement(measurement);
  if (problems.length > 0) {
    console.error(`Refusing to record a baseline from an invalid measurement (${measurementPath}):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }
  const expectedClass = args.expectedEnvironmentClass ?? measurement.environment.runnerClass;
  if (measurement.environment.runnerClass !== expectedClass) {
    console.error(`Refusing to record: measurement environment class ${JSON.stringify(measurement.environment.runnerClass)} != expected ${JSON.stringify(expectedClass)}`);
    return 1;
  }
  console.log("Measured surfaces:");
  for (const line of formatMeasurements(measurement)) console.log(line);
  const floorChecks = hardFloorChecks(measurement);
  const failedFloors = floorChecks.filter(check => !check.pass);
  if (failedFloors.length > 0) {
    console.error("Refusing to record a baseline whose own measurement fails the hard floors:");
    for (const check of failedFloors) console.error(`  - ${formatCheck(check)}`);
    return 1;
  }
  const env = measurement.environment;
  const baseline = {
    schemaVersion: SCHEMA_VERSION,
    kind: BASELINE_KIND,
    environmentClass: expectedClass,
    recorded: {
      at: measurement.generatedAt,
      git: env.git,
      host: env.host,
      os: env.os,
      osRelease: env.osRelease,
      osVersion: env.osVersion,
      arch: env.arch,
      cpuModel: env.cpuModel,
      cpuCount: env.cpuCount,
      totalMemoryMiB: env.totalMemoryMiB,
      webviewVersion: env.webviewVersion,
      webviewMajor: env.webviewMajor,
      display: env.display,
      viewport: env.viewport,
      node: env.node,
      build: env.build,
      command: measurement.command,
      notes: args.notes ?? "",
    },
    workload: measurement.workload,
    metrics: measurement.surfaces,
  };
  await mkdir(path.dirname(path.resolve(out)), { recursive: true });
  await writeFile(out, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  console.log(`Baseline written to ${out} for environment class ${expectedClass}.`);
  console.log("Review the recorded provenance and commit it under tests/e2e/perf/baselines/.");
  return 0;
}

async function runGate(args) {
  const measurementPath = args.measurement ?? defaultMeasurement;
  const reportPath = args.report ?? defaultReport;
  const summaryPath = args.summary ?? null;
  const report = baseReport(args, reportPath);
  const problems = [...report.problems];

  let measurement = null;
  let readError = null;
  try {
    measurement = JSON.parse(await readFile(measurementPath, "utf8"));
  } catch (error) {
    readError = error;
  }

  let structuralProblems = [];
  if (readError) {
    const message = `measurement ${measurementPath} could not be read as JSON: ${readError.message}`;
    problems.push(message);
    structuralProblems = [message];
  } else {
    structuralProblems = validateMeasurement(measurement).problems;
    problems.push(...structuralProblems);
  }

  if (measurement && typeof measurement === "object") {
    report.measurement = {
      path: path.resolve(measurementPath),
      generatedAt: measurement.generatedAt ?? null,
      environmentClass: measurement.environment?.runnerClass ?? null,
      webviewVersion: measurement.environment?.webviewVersion ?? null,
      webviewMajor: measurement.environment?.webviewMajor ?? null,
      os: measurement.environment?.os ?? null,
      osRelease: measurement.environment?.osRelease ?? null,
      arch: measurement.environment?.arch ?? null,
      gitSha: measurement.environment?.git?.sha ?? null,
      gitDirty: measurement.environment?.git?.dirty ?? null,
      buildBinarySha256: measurement.environment?.build?.binarySha256 ?? null,
      workloadSignature: measurement.workload?.signature ?? null,
      errorCount: Array.isArray(measurement.errors) ? measurement.errors.length : null,
    };
    report.measurements = measurement.surfaces ?? null;
  }

  console.log("Render/throughput performance gate");
  console.log(`  measurement: ${measurementPath}`);
  if (measurement?.environment) {
    const env = measurement.environment;
    console.log(`  environment: class=${env.runnerClass} host=${env.host} os=${env.os} ${env.osRelease} arch=${env.arch} webview=${env.webviewVersion} git=${env.git?.sha}${env.git?.dirty ? " (dirty)" : ""}`);
  }
  const measurementLines = formatMeasurements(measurement);
  if (measurementLines.length > 0) {
    console.log("  measured surfaces:");
    for (const line of measurementLines) console.log(line);
  } else {
    console.log("  measured surfaces: (none available)");
  }

  let baseline = null;
  let expectedClass = args.expectedEnvironmentClass ?? null;

  if (structuralProblems.length === 0) {
    expectedClass = expectedClass ?? measurement.environment.runnerClass;
    report.expectedEnvironmentClass = expectedClass;
    if (measurement.environment.runnerClass !== expectedClass) {
      problems.push(`environment class mismatch: measurement ran as ${JSON.stringify(measurement.environment.runnerClass)}, gate expected ${JSON.stringify(expectedClass)}`);
    }
    const loaded = await loadBaseline(args.baselineDir ?? defaultBaselineDir, expectedClass);
    problems.push(...loaded.problems);
    baseline = loaded.baseline;
    if (baseline) {
      report.baseline = {
        path: path.resolve(loaded.file),
        environmentClass: baseline.environmentClass,
        recordedAt: baseline.recorded?.at ?? null,
        host: baseline.recorded?.host ?? null,
        webviewVersion: baseline.recorded?.webviewVersion ?? null,
        gitSha: baseline.recorded?.git?.sha ?? null,
      };
      const environmentProblems = compareEnvironment(measurement, baseline);
      problems.push(...environmentProblems);
      report.baselineComparison = environmentProblems.length === 0 ? "applied" : "not-evaluated";
    } else {
      report.baselineComparison = "not-applicable";
      if (args.requireBaseline) {
        problems.push(`no baseline recorded for environment class ${JSON.stringify(expectedClass)} and --require-baseline was given (${loaded.note ?? "no matching baseline"})`);
      } else {
        console.log(`  baseline: none for environment class ${expectedClass} (${loaded.note ?? "no matching baseline"}); hard floors only, no relative-regression pass is claimed`);
      }
    }
    if (loaded.problems.length === 0 && baseline && report.baselineComparison === "applied") {
      console.log(`  baseline: ${loaded.file} (${baseline.environmentClass}, recorded ${baseline.recorded?.at}, webview ${baseline.recorded?.webviewVersion})`);
    }
    const floors = hardFloorChecks(measurement);
    const relative = report.baselineComparison === "applied" ? relativeChecks(measurement, baseline) : [];
    report.checks = [...floors, ...relative];
    if (report.checks.length === 0) problems.push("no threshold checks could be evaluated");
  } else {
    report.baselineComparison = "not-evaluated";
  }

  const failedChecks = report.checks.filter(check => !check.pass);
  if (report.checks.length > 0) {
    console.log("  checks:");
    for (const check of report.checks) console.log(`    ${formatCheck(check)}`);
  }
  report.problems = problems;
  const failed = problems.length > 0 || failedChecks.length > 0;
  if (failed) {
    report.verdict = "failed";
    report.exitCode = 1;
  } else if (report.baselineComparison === "applied") {
    report.verdict = "passed";
    report.exitCode = 0;
  } else {
    report.verdict = "hard-floor-only";
    report.exitCode = 0;
  }

  console.log(`  verdict: ${report.verdict.toUpperCase()}${report.verdict === "hard-floor-only" ? " (hard floors passed; no baseline for this environment class, so no relative-regression pass is claimed)" : ""}`);
  if (problems.length > 0) {
    console.log("  problems:");
    for (const problem of problems) console.log(`    - ${problem}`);
  }
  await writeReport(report, reportPath, summaryPath);
  console.log(`  report: ${path.resolve(reportPath)}${summaryPath ? `; summary: ${path.resolve(summaryPath)}` : ""}`);
  return report.exitCode;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error.message));
    return 2;
  }
  if (args.mode === "record") return runRecord(args);
  return runGate(args);
}

main().then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(`Render/throughput gate crashed: ${error?.stack || error}`);
  process.exitCode = 1;
});
