#!/usr/bin/env node
// Hard gate for the real-WebView Session Library 10k benchmark.
// Usage: node scripts/check-session-library-perf.mjs [--measurement file] [--baseline file] [--require-baseline]
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LIBRARY_PERF_BASELINE_KIND,
  LIBRARY_PERF_MEASUREMENT_KIND,
  LIBRARY_PERF_SCHEMA_VERSION,
  LIBRARY_PERF_WORKLOAD,
  summarizeSamples,
} from "../tests/e2e/perf/session-library-policy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const valueOf = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const measurementPath = valueOf("--measurement") || path.join(root, ".cache/e2e/artifacts/session-library-perf-measurement.json");
const baselinePath = valueOf("--baseline") || path.join(root, "tests/e2e/perf/baselines/session-library-10k.json");
const problems = [];
if (!existsSync(measurementPath)) {
  console.error(`session-library perf gate FAIL: measurement missing: ${measurementPath}`);
  process.exit(1);
}
let measurement;
try { measurement = JSON.parse(readFileSync(measurementPath, "utf8")); }
catch (error) { console.error(`session-library perf gate FAIL: malformed measurement: ${error.message}`); process.exit(1); }
if (measurement?.kind !== LIBRARY_PERF_MEASUREMENT_KIND || measurement.schemaVersion !== LIBRARY_PERF_SCHEMA_VERSION) {
  problems.push("measurement kind/schema mismatch");
}
const workload = measurement?.workload;
if (workload?.id !== LIBRARY_PERF_WORKLOAD.id || workload?.assets !== LIBRARY_PERF_WORKLOAD.assets
  || workload?.folders !== LIBRARY_PERF_WORKLOAD.folders || workload?.tags !== LIBRARY_PERF_WORKLOAD.tags) {
  problems.push("workload shape does not match the fixed 10k dataset");
}
if (measurement?.identifier !== "com.tauterm.e2e" || typeof measurement?.environment?.webview !== "string") {
  problems.push("measurement must come from the isolated com.tauterm.e2e real-WebView build with provenance");
}
if (!Array.isArray(measurement?.errors) || measurement.errors.length > 0) problems.push("benchmark reported page/runtime errors");
if (!Number.isInteger(measurement?.renderedRowCount) || measurement.renderedRowCount < 8 || measurement.renderedRowCount > 200) {
  problems.push(`virtualized DOM row count escaped its bounded window: ${measurement?.renderedRowCount}`);
}
const baselineExists = existsSync(baselinePath);
let baseline = null;
if (baselineExists) {
  try { baseline = JSON.parse(readFileSync(baselinePath, "utf8")); }
  catch (error) { problems.push(`baseline malformed: ${error.message}`); }
  if (baseline && (baseline.kind !== LIBRARY_PERF_BASELINE_KIND || baseline.schemaVersion !== LIBRARY_PERF_SCHEMA_VERSION
    || baseline.workload?.id !== LIBRARY_PERF_WORKLOAD.id)) problems.push("baseline kind/schema/workload mismatch");
  const major = value => typeof value === "string" ? value.match(/\d+/)?.[0] : undefined;
  if (major(baseline?.environment?.webview) !== major(measurement?.environment?.webview)) {
    problems.push("baseline was recorded on a different WebView major version");
  }
} else {
  problems.push("recorded baseline is required (none exists for this environment)");
}
for (const metric of LIBRARY_PERF_WORKLOAD.metrics) {
  const summary = measurement?.metrics?.[metric];
  if (!summary || !Array.isArray(summary.samples)) { problems.push(`${metric}: missing samples`); continue; }
  if (summary.samples.length !== LIBRARY_PERF_WORKLOAD.measuredRuns) problems.push(`${metric}: expected ${LIBRARY_PERF_WORKLOAD.measuredRuns} samples, got ${summary.samples.length}`);
  if (summary.samples.some(value => typeof value !== "number" || !Number.isFinite(value) || value <= 0)) problems.push(`${metric}: non-positive or invalid sample`);
  if (summary.samples.some((value, index) => index > 0 && value < summary.samples[index - 1])) {
    problems.push(`${metric}: samples are not sorted`);
  }
  if (summary.samples.some(value => typeof value !== "number")) continue;
  const recomputed = summarizeSamples(summary.samples);
  for (const key of ["n", "min", "p50", "p95", "max"]) {
    if (typeof summary[key] !== "number" || !Number.isFinite(summary[key])) {
      problems.push(`${metric}: missing or non-finite ${key}`);
    } else if (Math.abs(summary[key] - recomputed[key]) > 0.011) {
      problems.push(`${metric}: reported ${key}=${summary[key]} does not match samples (${recomputed[key]})`);
    }
  }
  const budget = baseline?.budgetsMs?.[metric];
  if (baseline && (typeof budget !== "number" || budget <= 0)) { problems.push(`${metric}: baseline has no frozen budget`); continue; }
  if (baseline && typeof budget === "number" && recomputed.p95 > budget) {
    problems.push(`${metric}: p95 ${recomputed.p95.toFixed(2)}ms exceeds frozen budget ${budget}ms`);
  }
  console.log(`  ${metric}: p50=${recomputed.p50.toFixed(2)}ms p95=${recomputed.p95.toFixed(2)}ms max=${recomputed.max.toFixed(2)}ms${budget ? ` budget=${budget}ms` : ""}`);
}
if (problems.length > 0) {
  console.error("\nsession-library perf gate FAIL:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log("\nsession-library perf gate PASS (frozen baseline budgets)");
