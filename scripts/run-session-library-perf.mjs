// Build the isolated E2E application when needed, run the real-WebView 10k library benchmark
// with the cached tauri-driver/MS Edge driver, then gate the measurement.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binary = path.join(root, ".cache/e2e/app", process.platform === "win32" ? "tauterm.exe" : "tauterm");
const driver = path.join(root, ".cache/e2e/driver/bin", process.platform === "win32" ? "tauri-driver.exe" : "tauri-driver");
const edge = path.join(root, ".cache/e2e/edge159", process.platform === "win32" ? "msedgedriver.exe" : "msedgedriver");
const env = { ...process.env, TAUTERM_E2E_BINARY: binary };
if (existsSync(driver)) env.TAUTERM_E2E_DRIVER = driver;
if (existsSync(edge)) env.TAUTERM_E2E_NATIVE_DRIVER = edge;
if (!env.TAUTERM_LIBRARY_PERF_OUTPUT) env.TAUTERM_LIBRARY_PERF_OUTPUT = path.join(root, ".cache/e2e/artifacts/session-library-perf-measurement.json");

if (process.env.TAUTERM_LIBRARY_PERF_SKIP_BUILD !== "1" || !existsSync(binary)) {
  const build = spawnSync(process.execPath, [path.join(root, "tests/e2e/build.mjs")], { cwd: root, stdio: "inherit", env });
  if (build.status !== 0) process.exit(build.status ?? 1);
}
const wdio = path.join(root, "tests/e2e/node_modules/@wdio/cli/bin/wdio.js");
const run = spawnSync(process.execPath, [wdio, "run", "./wdio.session-library.conf.js"], {
  cwd: path.join(root, "tests/e2e"), stdio: "inherit", env,
});
if (run.status !== 0) process.exit(run.status ?? 1);
const gateArgs = [path.join(root, "scripts/check-session-library-perf.mjs"), "--measurement", env.TAUTERM_LIBRARY_PERF_OUTPUT];
if (process.env.TAUTERM_LIBRARY_PERF_REQUIRE_BASELINE === "1") gateArgs.push("--require-baseline");
const gate = spawnSync(process.execPath, gateArgs, { cwd: root, stdio: "inherit", env });
process.exit(gate.status ?? 1);
