// Self-tests for the real-WebView render/throughput gate (scripts/check-render-perf.mjs).
//
// The gate is the trust boundary between "a benchmark ran" and "a regression was
// ruled out", so its rejection rules are tested end-to-end through the CLI:
// missing/short/malformed measurements, zero runs, hard-floor failures, relative
// regressions, environment/workload mismatches and missing baselines must all
// behave as documented. No WebView is started here; the measurement fixtures are
// built from the same policy module the real benchmark uses.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  BASELINE_KIND,
  MEASUREMENT_KIND,
  SCHEMA_VERSION,
  WORKLOAD,
  floodPayloadBytes,
  summarize,
  workloadDescriptor,
  workloadSignature,
} from "../tests/e2e/perf/policy.mjs";

const gate = fileURLToPath(new URL("./check-render-perf.mjs", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tauterm-render-perf-"));
const FLOOD_RUNS = WORKLOAD.floodRuns;
const ECHO_RUNS = WORKLOAD.echoRuns;
const ENV_A = "test-class-a";
const ENV_B = "test-class-b";

function series(base, count = FLOOD_RUNS, spread = 4) {
  return Array.from({ length: count }, (_, index) => Number((base + (index % 4) * spread).toFixed(2)));
}

function makeSurface(key, overrides = {}) {
  const renderer = overrides.renderer ?? (key === "cpu" ? "dom" : "webgl");
  const dom = renderer === "dom";
  const parse = overrides.parse ?? series(140);
  const throughput = overrides.throughput ?? series(3.0, FLOOD_RUNS, 0.05);
  const frameGap = overrides.frameGap ?? series(19, FLOOD_RUNS, 0.2);
  const longest = overrides.longest ?? series(20, FLOOD_RUNS, 0.3);
  const paint = overrides.paint ?? (dom ? series(145) : undefined);
  const echoRoundTrip = overrides.echoRoundTrip ?? series(125, ECHO_RUNS, 5);
  const echoPaint = overrides.echoPaint ?? (dom ? series(130, ECHO_RUNS, 6) : undefined);
  const flood = {
    runs: overrides.runs ?? FLOOD_RUNS,
    payloadBytes: floodPayloadBytes(),
    parseMs: summarize(parse),
    throughputMiBPerSec: summarize(throughput),
    frameCount: summarize(parse.map(() => 20)),
    frameGapP50Ms: summarize(frameGap.map(value => value / 2)),
    frameGapP95Ms: summarize(frameGap),
    longestFrameGapMs: summarize(longest),
    framesOver50Ms: summarize(parse.map(() => 0)),
    framesOver100Ms: summarize(parse.map(() => 0)),
    cursor: { endRow: 41, endCol: 1, dsrVerified: true },
  };
  if (dom) flood.paintMs = summarize(paint);
  const echo = {
    runs: overrides.echoRuns ?? ECHO_RUNS,
    clickToFixtureMs: summarize(echoRoundTrip.map(value => value / 3)),
    roundTripMs: summarize(echoRoundTrip),
  };
  if (dom) echo.paintMs = summarize(echoPaint);
  return {
    renderer,
    geometry: { rows: 41, screenWidth: renderer === "dom" ? 435 : 440, screenHeight: 656, cellHeight: 16 },
    flood,
    echo,
    longTasks: { usable: false, busyLoopMs: 250, entriesAfterBusyLoop: 0, observedInFlood: 0, maxObservedDurationMs: null },
  };
}

function makeEnvironment(environmentClass = ENV_A) {
  return {
    runnerClass: environmentClass,
    runnerClassSource: "self-test",
    host: "gate-self-test",
    os: "win32",
    osType: "Windows_NT",
    osRelease: "10.0.00000",
    osVersion: "Windows Test",
    arch: "x64",
    cpuModel: "Test CPU",
    cpuCount: 8,
    totalMemoryMiB: 16384,
    node: process.version,
    browser: { name: "webview2", version: "159.0.0000.00", userAgent: "test" },
    webviewVersion: "159.0.0000.00",
    webviewMajor: 159,
    display: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040 },
    viewport: { width: 1440, height: 900, devicePixelRatio: 1 },
    page: { visibilityState: "visible", hasFocus: true },
    git: { sha: "0123456789abcdef0123456789abcdef01234567", branch: "test", dirty: false, dirtyFileCount: 0 },
    build: { binaryPath: ".cache/e2e/app/tauterm.exe", binarySha256: "a".repeat(64), binaryMtime: "2026-01-01T00:00:00.000Z" },
  };
}

function makeMeasurement(environmentClass = ENV_A, overrides = {}) {
  const surfaces = overrides.surfaces ?? { auto: makeSurface("auto"), cpu: makeSurface("cpu") };
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: MEASUREMENT_KIND,
    generatedAt: "2026-01-01T00:00:00.000Z",
    tool: "gate-self-test",
    command: "npm run test:e2e:perf",
    workload: { ...workloadDescriptor(), signature: workloadSignature() },
    environment: { ...makeEnvironment(environmentClass), ...(overrides.environment ?? {}) },
    surfaces,
    errors: overrides.errors ?? [],
    longTaskCalibration: overrides.longTaskCalibration ?? { busyLoopMs: 250, entriesAfterBusyLoop: 0, usable: false },
    settingsPinned: overrides.settingsPinned ?? true,
  };
}

let sequence = 0;
function writeFixture(name, value) {
  const dir = join(work, `${String(++sequence).padStart(2, "0")}-${name}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "measurement.json");
  writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return { dir, file };
}

function runGate(args) {
  const result = spawnSync(process.execPath, [gate, ...args], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

const failures = [];
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok - ${name}`);
  } else {
    failures.push(`${name}: ${detail ?? "condition failed"}`);
    console.error(`not ok - ${name}${detail ? `\n  ${detail}` : ""}`);
  }
}

function gateWithBaseline(measurement, baselineDir, extra = []) {
  const { file } = writeFixture("measurement", measurement);
  const reportPath = join(work, `${String(++sequence).padStart(2, "0")}-report.json`);
  const result = runGate(["--measurement", file, "--baseline-dir", baselineDir, "--report", reportPath, ...extra]);
  result.report = readJson(reportPath);
  return result;
}

function recordBaseline(measurement, environmentClass = ENV_A) {
  const { dir, file } = writeFixture("measurement", measurement);
  const baselineDir = join(dir, "baselines");
  mkdirSync(baselineDir, { recursive: true });
  const out = join(baselineDir, `${environmentClass}.json`);
  const result = spawnSync(process.execPath, [gate, "record", "--measurement", file, "--out", out, "--expected-environment-class", environmentClass], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}`, out, dir, baselineDir, measurementFile: file };
}

// ── 1. A healthy measurement passes against a baseline recorded from it, with relative checks applied. ──
const healthy = makeMeasurement(ENV_A);
const recorded = recordBaseline(healthy);
check("record: valid measurement writes a baseline", recorded.status === 0 && readJson(recorded.out)?.kind === "tauterm-render-perf-baseline", recorded.output);
const recordedBaseline = readJson(recorded.out);
check("record: baseline carries provenance and workload", recordedBaseline?.environmentClass === ENV_A
  && recordedBaseline?.recorded?.host === "gate-self-test"
  && recordedBaseline?.recorded?.webviewVersion === "159.0.0000.00"
  && recordedBaseline?.workload?.signature === workloadSignature(), JSON.stringify(recordedBaseline?.recorded ?? null));
{
  const result = gateWithBaseline(makeMeasurement(ENV_A), recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: healthy measurement vs same-class baseline passes", result.status === 0 && result.report?.verdict === "passed", `${result.output}\nreport=${JSON.stringify(result.report?.verdict)}`);
  check("gate: relative checks are applied when a baseline matches", result.report?.baselineComparison === "applied"
    && result.report?.checks?.some(entry => entry.kind === "relative" && entry.metric === "flood.parseMs.p50"), JSON.stringify(result.report?.baselineComparison));
  check("gate: report contains both measured surfaces", Boolean(result.report?.measurements?.auto && result.report?.measurements?.cpu), JSON.stringify(Object.keys(result.report?.measurements ?? {})));
}
{
  const result = gateWithBaseline(makeMeasurement(ENV_A), recorded.baselineDir, ["--expected-environment-class", ENV_A, "--require-baseline"]);
  check("gate: --require-baseline passes when a matching baseline exists", result.status === 0 && result.report?.verdict === "passed", result.output);
}

// ── 2. Hard floors fail even without a baseline, and still report the measured numbers. ──
{
  const slow = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { parse: series(3400) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(slow, join(work, "no-such-baseline-dir"));
  check("gate: hard-floor parse violation fails", result.status === 1 && result.report?.verdict === "failed"
    && result.report?.checks?.some(entry => entry.metric === "flood.parseMs.p95" && entry.pass === false), result.output);
  check("gate: failure report still includes measurements and the printed numbers", /flood parse p50\/p95=3[0-9]{3}/.test(result.output)
    && result.report?.measurements?.auto?.flood?.parseMs?.p95 === 3412, result.output.slice(0, 600));
}
{
  const slow = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { throughput: series(0.05, FLOOD_RUNS, 0.001) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(slow, join(work, "no-such-baseline-dir"));
  check("gate: hard-floor throughput violation fails", result.status === 1 && result.report?.checks?.some(entry => entry.metric === "flood.throughputMiBPerSec.p50" && entry.pass === false), result.output);
}
{
  const frozen = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { frameGap: series(400) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(frozen, join(work, "no-such-baseline-dir"));
  check("gate: hard-floor frame-cadence violation fails", result.status === 1 && result.report?.checks?.some(entry => entry.metric === "flood.frameGapP95Ms.p50" && entry.pass === false), result.output);
}
{
  const noPaint = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto"), cpu: makeSurface("cpu", { paint: series(3400) }) },
  });
  const result = gateWithBaseline(noPaint, join(work, "no-such-baseline-dir"));
  check("gate: hard-floor DOM flood-paint violation fails", result.status === 1 && result.report?.checks?.some(entry => entry.metric === "flood.paintMs.p95" && entry.pass === false), result.output);
}
{
  const slowEcho = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto"), cpu: makeSurface("cpu", { echoRoundTrip: series(3200, ECHO_RUNS, 10), echoPaint: series(3200, ECHO_RUNS, 10) }) },
  });
  const result = gateWithBaseline(slowEcho, join(work, "no-such-baseline-dir"));
  check("gate: hard-floor echo violations fail", result.status === 1
    && result.report?.checks?.some(entry => entry.metric === "echo.roundTripMs.p95" && entry.pass === false)
    && result.report?.checks?.some(entry => entry.metric === "echo.paintMs.p95" && entry.pass === false), result.output);
}

// ── 3. Relative regression against a same-class baseline fails. ──
{
  const regressed = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { parse: series(620) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(regressed, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: relative parse regression fails (hard floor still passes)", result.status === 1
    && result.report?.checks?.filter(entry => entry.kind === "hard-floor").every(entry => entry.pass)
    && result.report?.checks?.some(entry => entry.kind === "relative" && entry.metric === "flood.parseMs.p50" && entry.pass === false), result.output);
}
{
  const regressed = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { throughput: series(0.7, FLOOD_RUNS, 0.01) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(regressed, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: relative throughput regression fails", result.status === 1
    && result.report?.checks?.some(entry => entry.kind === "relative" && entry.metric === "flood.throughputMiBPerSec.p50" && entry.pass === false), result.output);
}
{
  const regressed = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { echoRoundTrip: series(700, ECHO_RUNS, 10), paint: series(700) }), cpu: makeSurface("cpu", { paint: series(700) }) },
  });
  const result = gateWithBaseline(regressed, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: relative paint/echo regression fails", result.status === 1
    && result.report?.checks?.some(entry => entry.kind === "relative" && entry.surface === "cpu" && entry.metric === "flood.paintMs.p95" && entry.pass === false)
    && result.report?.checks?.some(entry => entry.kind === "relative" && entry.surface === "auto" && entry.metric === "echo.roundTripMs.p95" && entry.pass === false), result.output);
}

// ── 4. Missing, malformed, short and zero-test measurements fail closed. ──
{
  const missingReport = join(work, "missing-report.json");
  const result = runGate(["--measurement", join(work, "does-not-exist.json"), "--baseline-dir", recorded.baselineDir, "--report", missingReport]);
  const report = readJson(missingReport);
  check("gate: missing measurement fails closed", result.status === 1 && report?.verdict === "failed" && /could not be read/.test(result.output), result.output);
  check("gate: missing measurement still writes a failure report", report?.exitCode === 1 && Array.isArray(report?.problems) && report.problems.length > 0, JSON.stringify(report?.problems));
}
{
  const { file, dir } = writeFixture("malformed", "{ this is not json");
  const reportPath = join(dir, "report.json");
  const result = runGate(["--measurement", file, "--baseline-dir", recorded.baselineDir, "--report", reportPath]);
  check("gate: malformed measurement JSON fails closed", result.status === 1 && /could not be read as JSON/.test(result.output) && readJson(reportPath)?.verdict === "failed", result.output);
}
{
  const short = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { runs: 3, parse: series(140, 3) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(short, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: short flood measurement fails closed", result.status === 1 && /at least 7 required/.test(result.output)
    && result.report?.verdict === "failed", result.output);
}
{
  const zero = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { runs: 0, parse: [] }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(zero, join(work, "no-such-baseline-dir"));
  check("gate: zero-run measurement fails closed", result.status === 1 && /at least 7 required|invalid sample count/.test(result.output), result.output);
}
{
  const shortEcho = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { echoRuns: 4, echoRoundTrip: series(125, 4, 5) }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(shortEcho, join(work, "no-such-baseline-dir"));
  check("gate: short echo measurement fails closed", result.status === 1 && /echo has 4 run\(s\); at least 9 required/.test(result.output), result.output);
}
{
  const missingSurface = makeMeasurement(ENV_A, { surfaces: { auto: makeSurface("auto") } });
  const result = gateWithBaseline(missingSurface, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: missing surface fails closed", result.status === 1 && /surface cpu: missing/.test(result.output), result.output);
}
{
  const broken = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { parse: series(140) }), cpu: makeSurface("cpu") },
  });
  broken.surfaces.auto.flood.parseMs.p95 = null;
  const result = gateWithBaseline(broken, join(work, "no-such-baseline-dir"));
  check("gate: non-finite metric fails closed", result.status === 1 && /parseMs.*not finite/.test(result.output), result.output);
}
{
  const broken = makeMeasurement(ENV_A);
  broken.environment.git.sha = "unknown";
  const result = gateWithBaseline(broken, join(work, "no-such-baseline-dir"));
  check("gate: incomplete provenance fails closed", result.status === 1 && /environment\.git\.sha/.test(result.output), result.output);
}
{
  const broken = makeMeasurement(ENV_A);
  broken.errors = ["cpu: the final flood marker never appeared in the rendered DOM rows"];
  const result = gateWithBaseline(broken, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: benchmark errors fail closed", result.status === 1 && /benchmark reported 1 error/.test(result.output), result.output);
}
{
  const broken = makeMeasurement(ENV_A);
  broken.workload.floodRuns = 5;
  const result = gateWithBaseline(broken, join(work, "no-such-baseline-dir"));
  check("gate: workload mismatch fails closed", result.status === 1 && /workload: descriptor\/signature does not match/.test(result.output), result.output);
}

// ── 5. Environment class and environment compatibility are enforced. ──
{
  const other = makeMeasurement(ENV_B);
  const result = gateWithBaseline(other, recorded.baselineDir, ["--expected-environment-class", ENV_B]);
  check("gate: unbaselined class reports hard-floor-only (not a relative pass)", result.status === 0
    && result.report?.verdict === "hard-floor-only"
    && result.report?.baselineComparison === "not-applicable"
    && /no relative-regression pass is claimed/.test(result.output), result.output);
  check("gate: hard-floor-only still records all hard-floor checks as passed", result.report?.checks?.length === 12 && result.report.checks.every(entry => entry.kind === "hard-floor" && entry.pass), JSON.stringify(result.report?.checks?.length));
}
{
  const other = makeMeasurement(ENV_B);
  const result = gateWithBaseline(other, recorded.baselineDir, ["--expected-environment-class", ENV_B, "--require-baseline"]);
  check("gate: --require-baseline fails an unbaselined class", result.status === 1 && /no baseline recorded for environment class/.test(result.output), result.output);
}
{
  const wrongClass = makeMeasurement(ENV_A);
  const result = gateWithBaseline(wrongClass, recorded.baselineDir, ["--expected-environment-class", ENV_B]);
  check("gate: measurement class different from the expected class fails", result.status === 1 && /environment class mismatch/.test(result.output)
    && result.report?.verdict === "failed", result.output);
}
{
  const drifted = makeMeasurement(ENV_A, { environment: { webviewMajor: 160, webviewVersion: "160.0.0000.00" } });
  const result = gateWithBaseline(drifted, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: WebView major mismatch against a same-class baseline fails closed", result.status === 1 && /environment mismatch: webviewMajor/.test(result.output)
    && result.report?.verdict === "failed", result.output);
}
{
  const drifted = makeMeasurement(ENV_A, { environment: { os: "linux", osRelease: "6.8.0" } });
  const result = gateWithBaseline(drifted, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: OS mismatch against a same-class baseline fails closed", result.status === 1 && /environment mismatch: os /.test(result.output), result.output);
}
{
  const domAuto = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { renderer: "dom" }), cpu: makeSurface("cpu") },
  });
  const result = gateWithBaseline(domAuto, recorded.baselineDir, ["--expected-environment-class", ENV_A]);
  check("gate: renderer mismatch against a same-class baseline fails closed", result.status === 1 && /environment mismatch: surface auto renderer/.test(result.output), result.output);
}
{
  const hidden = makeMeasurement(ENV_A, { environment: { page: { visibilityState: "hidden", hasFocus: false } } });
  const result = gateWithBaseline(hidden, join(work, "no-such-baseline-dir"));
  check("gate: non-visible WebView measurement fails closed", result.status === 1 && /visibilityState/.test(result.output), result.output);
}

// ── 6. Baseline files themselves are validated fail-closed. ──
{
  const dir = join(work, "malformed-baseline");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "broken.json"), "{ definitely not json", "utf8");
  const result = gateWithBaseline(makeMeasurement(ENV_A), dir, ["--expected-environment-class", ENV_A]);
  check("gate: malformed baseline file fails closed", result.status === 1 && /baseline broken\.json: invalid JSON/.test(result.output), result.output);
}
{
  const dir = join(work, "wrong-kind-baseline");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "other.json"), JSON.stringify({ schemaVersion: 1, kind: "something-else" }), "utf8");
  const result = gateWithBaseline(makeMeasurement(ENV_A), dir, ["--expected-environment-class", ENV_A]);
  check("gate: unrelated baseline file fails closed", result.status === 1 && /baseline other\.json/.test(result.output), result.output);
}
{
  const brokenBaseline = JSON.parse(JSON.stringify(recordedBaseline));
  delete brokenBaseline.metrics.cpu.flood.paintMs;
  const dir = join(work, "incomplete-baseline");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${ENV_A}.json`), JSON.stringify(brokenBaseline), "utf8");
  const result = gateWithBaseline(makeMeasurement(ENV_A), dir, ["--expected-environment-class", ENV_A]);
  check("gate: baseline missing required metrics fails closed", result.status === 1 && /baseline .*cpu\.flood\.paintMs/.test(result.output), result.output);
}

// ── 7. record mode refuses measurements it must not bless. ──
{
  const short = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { runs: 3, parse: series(140, 3) }), cpu: makeSurface("cpu") },
  });
  const result = recordBaseline(short);
  check("record: refuses a short measurement", result.status === 1 && /Refusing to record/.test(result.output), result.output);
}
{
  const slow = makeMeasurement(ENV_A, {
    surfaces: { auto: makeSurface("auto", { parse: series(3400) }), cpu: makeSurface("cpu") },
  });
  const result = recordBaseline(slow);
  check("record: refuses a measurement that fails hard floors", result.status === 1 && /fails the hard floors/.test(result.output), result.output);
}
{
  const result = recordBaseline(makeMeasurement(ENV_A), ENV_B);
  check("record: refuses an environment-class mismatch", result.status === 1 && /environment class/.test(result.output), result.output);
}

rmSync(work, { recursive: true, force: true });

// ── 8. Shipped baselines are structurally valid and belong to their file's class. ──
// A new self-hosted runner class must commit its own baseline; the hosted workflow only exercises
// the hosted class, so this check keeps every recorded baseline honest (class, workload signature,
// provenance and both surfaces' metrics) even when that class is not run by hosted CI.
{
  const baselineDir = fileURLToPath(new URL("../tests/e2e/perf/baselines/", import.meta.url));
  const baselineFiles = readdirSync(baselineDir).filter(file => file.endsWith(".json")).sort();
  check(
    "shipped baselines cover local, hosted and self-hosted classes",
    baselineFiles.includes("github-hosted-windows-2025.json")
      && baselineFiles.includes("selfhosted-windows-x64.json")
      && baselineFiles.some(file => file.startsWith("local-")),
    baselineFiles.join(", "),
  );
  for (const file of baselineFiles) {
    let baseline = null;
    try {
      baseline = JSON.parse(readFileSync(join(baselineDir, file), "utf8"));
    } catch (error) {
      check(`shipped baseline ${file}: parses as JSON`, false, error.message);
      continue;
    }
    const expectedClass = file.replace(/\.json$/, "");
    const provenance = baseline.recorded ?? {};
    check(
      `shipped baseline ${file}: kind, schema, class and workload signature`,
      baseline.kind === BASELINE_KIND
        && baseline.schemaVersion === SCHEMA_VERSION
        && baseline.environmentClass === expectedClass
        && baseline.workload?.signature === workloadSignature()
        && baseline.workload?.floodLines === WORKLOAD.flood.lines,
      JSON.stringify({
        kind: baseline.kind,
        schemaVersion: baseline.schemaVersion,
        environmentClass: baseline.environmentClass,
        workload: baseline.workload?.signature,
      }),
    );
    check(
      `shipped baseline ${file}: provenance carries host, OS, WebView, git and E2E binary identity`,
      [provenance.at, provenance.host, provenance.os, provenance.osRelease, provenance.arch, provenance.webviewVersion, provenance.git?.sha]
        .every(value => typeof value === "string" && value.length > 0)
        && /^[0-9a-f]{64}$/.test(provenance.build?.binarySha256 ?? ""),
      JSON.stringify({ at: provenance.at, host: provenance.host, os: provenance.os, webview: provenance.webviewVersion, git: provenance.git?.sha }),
    );
    check(
      `shipped baseline ${file}: both surfaces carry flood/echo metrics (and CPU paint)`,
      baseline.metrics?.auto?.flood?.parseMs?.p95 != null
        && baseline.metrics?.auto?.echo?.roundTripMs?.p95 != null
        && baseline.metrics?.cpu?.flood?.parseMs?.p95 != null
        && baseline.metrics?.cpu?.flood?.paintMs?.p95 != null
        && baseline.metrics?.cpu?.echo?.paintMs?.p95 != null,
      Object.keys(baseline.metrics ?? {}).join(", "),
    );
  }
}

// ── 9. Workflow wiring keeps the hosted default and the opt-in self-hosted runner class. ──
{
  const workflow = readFileSync(
    fileURLToPath(new URL("../.github/workflows/performance.yml", import.meta.url)),
    "utf8",
  );
  check(
    "workflow: render job defaults to windows-2025 and supports the tauterm-render-perf self-hosted runner with its own class baseline",
    workflow.includes("|| 'windows-2025'")
      && workflow.includes('"self-hosted","Windows","X64","tauterm-render-perf"')
      && workflow.includes("render_runner:")
      && workflow.includes("render_runner_class:")
      && workflow.includes("selfhosted-windows-x64")
      && workflow.includes("github-hosted-windows-2025")
      && workflow.includes("--expected-environment-class', $env:TAUTERM_PERF_RUNNER_CLASS")
      && workflow.includes("require_render_baseline")
      && workflow.includes("node scripts/check-e2e-results.mjs render-perf.log"),
    "performance.yml is missing the hosted/self-hosted runner or environment-class wiring",
  );
}

if (failures.length > 0) {
  console.error(`\n${failures.length} render/throughput gate check(s) failed:`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("\nAll render/throughput gate checks passed.");
