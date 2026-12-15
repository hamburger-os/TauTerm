// Contract for the debug/E2E-only startup fault-injection layer.
//
// Usage:
//   node scripts/check-fault-injection.mjs                 # source contract
//   node scripts/check-fault-injection.mjs <binary>...     # also scan release binaries
//
// Source rules:
//   - `fault_injection` is declared behind `#[cfg(debug_assertions)]` in lib.rs;
//   - the environment-variable name and fault tokens live only in fault_injection.rs;
//   - the release staging script scans the shipped executable for the same markers.
// Binary rule:
//   - the markers must be absent from every executable passed on the command line. Release
//     builds compile the module out; a hit means the injection layer leaked into a shipped build.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { faultInjectionMarkersIn } from "./lib/fault-injection-scan.js";

const root = resolve(import.meta.dirname, "..");
const problems = [];

const libSource = readFileSync(resolve(root, "src-tauri/src/lib.rs"), "utf8");
if (!/#\[cfg\(debug_assertions\)\]\s*\nmod fault_injection;/.test(libSource)) {
  problems.push("src-tauri/src/lib.rs must declare `#[cfg(debug_assertions)] mod fault_injection;`");
}
if (!libSource.includes("fault_injection::Faults::from_env()")) {
  problems.push("startup no longer reads TAUTERM_FAULT_INJECT through fault_injection::Faults");
}

const rustSources = [
  "src-tauri/src/lib.rs",
  "src-tauri/src/runtime_health.rs",
  "src-tauri/src/platform_profile.rs",
  "src-tauri/src/diagnostics.rs",
];
for (const relative of rustSources) {
  const source = readFileSync(resolve(root, relative), "utf8");
  for (const marker of ["TAUTERM_FAULT_INJECT", "service_down", "driver_missing", "webview_old"]) {
    if (source.includes(marker)) {
      problems.push(`${relative} references fault-injection marker "${marker}"; keep it inside fault_injection.rs`);
    }
  }
}

const moduleSource = readFileSync(resolve(root, "src-tauri/src/fault_injection.rs"), "utf8");
for (const marker of ["TAUTERM_FAULT_INJECT", "service_down", "driver_missing", "webview_old"]) {
  if (!moduleSource.includes(marker)) {
    problems.push(`src-tauri/src/fault_injection.rs is missing the "${marker}" contract`);
  }
}

const staging = readFileSync(resolve(root, "scripts/stage-release.js"), "utf8");
if (!staging.includes("assertReleaseHasNoFaultInjection()") || !staging.includes("faultInjectionMarkersIn")) {
  problems.push("scripts/stage-release.js must scan the shipped executable for fault-injection markers");
}

const binaries = process.argv.slice(2);
for (const binary of binaries) {
  if (!existsSync(binary)) {
    problems.push(`binary not found: ${binary}`);
    continue;
  }
  const found = faultInjectionMarkersIn(readFileSync(binary), binary);
  if (found.length > 0) {
    problems.push(...found.map((entry) => `debug-only fault-injection marker present in release binary: ${entry}`));
  } else {
    console.log(`ok - ${binary} contains no debug-only fault-injection markers`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`fault-injection contract: ${problem}`);
  process.exit(1);
}
console.log(
  `fault-injection: debug-only module is cfg-gated, release staging scans for it, and ${binaries.length} binary scan(s) passed.`,
);
