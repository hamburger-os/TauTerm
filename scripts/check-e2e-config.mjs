// Guard the boundary between the E2E-only build and the shipped configuration.
//
// `tests/e2e/tauri.conf.json` opens a programmatic DevTools port so msedgedriver can attach on an
// elevated host, where WebView2 ignores `WEBVIEW2_*` environment overrides. That affordance must
// never appear in the production config, the platform overrides, or the Tauri feature set.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (relative) => readFileSync(resolve(root, relative), "utf8");
const problems = [];

const productionConfigs = [
  "src-tauri/tauri.conf.json",
  "src-tauri/tauri.windows.conf.json",
  "src-tauri/tauri.macos.conf.json",
];
for (const path of productionConfigs) {
  const text = read(path);
  for (const forbidden of ["additionalBrowserArgs", "remote-debugging", "--inspect", "devtools"]) {
    if (text.includes(forbidden)) {
      problems.push(`${path} must not contain '${forbidden}'`);
    }
  }
}

const cargo = read("src-tauri/Cargo.toml");
if (/"devtools"/.test(cargo)) {
  problems.push("src-tauri/Cargo.toml must not enable the Tauri 'devtools' feature");
}

const e2e = JSON.parse(read("tests/e2e/tauri.conf.json"));
if (e2e.identifier !== "com.tauterm.e2e") {
  problems.push("E2E config must keep the separate identifier com.tauterm.e2e");
}
const window = e2e.app?.windows?.[0];
const args = typeof window?.additionalBrowserArgs === "string" ? window.additionalBrowserArgs : "";
if (!args.includes("--remote-debugging-port=0")) {
  problems.push("E2E config must open the programmatic DevTools port");
}
if (!args.includes("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection")) {
  problems.push("E2E config must keep wry's default --disable-features so the test binary renders like production");
}
for (const forbidden of ["--disable-web-security", "--ignore-certificate-errors", "--no-sandbox"]) {
  if (args.includes(forbidden)) {
    problems.push(`E2E config must not weaken security with '${forbidden}'`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`e2e-config: ${problem}`);
  process.exit(1);
}
console.log("e2e-config: E2E-only debug port is isolated from the shipped configuration.");
