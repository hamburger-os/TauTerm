#!/usr/bin/env node
// Route `npm run tauri` through the locally installed @tauri-apps/cli.
//
// `tauri dev` (and only `tauri dev`) gets `--config src-tauri/tauri.dev.conf.json` merged in, so
// the automatic development entry uses the isolated `com.tauterm.desktop.dev` identifier instead
// of production's `com.tauterm.desktop`. Every other invocation (build, bundle, signer, --version,
// --help, ...) is passed through unchanged: release builds must keep the production identifier,
// and CI's explicit `--config tests/e2e/tauri.conf.json` / `--config src-tauri/tauri.dev.conf.json`
// invocations own their configuration.
//
// A caller-supplied config (`--config`, `-c`, `--config=...`, `-c=...`, or the attached short form
// `-c<path>`) before the first `--` suppresses the implicit dev config. Anything from the first
// `--` onward belongs to the runner/application, never to the Tauri CLI options.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEV_CONFIG = "src-tauri/tauri.dev.conf.json";

/** True when the Tauri CLI options already select a configuration file. */
export function hasExplicitConfig(args) {
  for (const arg of args) {
    if (arg === "--") break; // remaining arguments are runner/application arguments
    if (arg === "--config" || arg === "-c") return true;
    if (arg.startsWith("--config=") || arg.startsWith("-c=")) return true;
    // clap accepts a short option with an attached value (`-c<path>`).
    if (/^-c[^=]/.test(arg)) return true;
  }
  return false;
}

/**
 * Return the arguments passed to the Tauri CLI for a `npm run tauri -- ...` invocation.
 * Pure so the dev-config injection can be tested without launching anything.
 */
export function tauriArgs(argv) {
  const args = [...argv];
  if (args[0] !== "dev" || hasExplicitConfig(args.slice(1))) return args;
  const separator = args.indexOf("--");
  if (separator === -1) return [...args, "--config", DEV_CONFIG];
  // Keep the appended option on the Tauri side of the runner separator.
  return [...args.slice(0, separator), "--config", DEV_CONFIG, ...args.slice(separator)];
}

function main() {
  const require = createRequire(import.meta.url);
  let cli;
  try {
    cli = require.resolve("@tauri-apps/cli/tauri.js");
  } catch {
    console.error(
      "tauri-cli wrapper: @tauri-apps/cli is not installed; run `npm ci` before using `npm run tauri`.",
    );
    process.exit(1);
  }

  const result = spawnSync(process.execPath, [cli, ...tauriArgs(process.argv.slice(2))], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    console.error(`tauri-cli wrapper: failed to start @tauri-apps/cli: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
