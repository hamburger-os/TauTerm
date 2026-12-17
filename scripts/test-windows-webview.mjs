// Self-tests for the Windows WebView2 distribution policy gates.
//
// The policy is owned by src-tauri/platform-matrix.json; Tauri's effective Windows config may
// only mirror it, and the generated NSIS script must implement the same mode and minimum version
// without embedding an offline runtime payload. These checks run locally without building an
// installer; release staging applies the NSIS check to the real generated template.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  validateGeneratedNsisWebview,
  validateWindowsWebviewPolicy,
} from "./lib/windows-webview-policy.js";

const root = resolve(import.meta.dirname, "..");
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));

const repo = {
  platforms: readJson("src-tauri/platform-matrix.json").platforms,
  tauriConfig: readJson("src-tauri/tauri.conf.json"),
  windowsOverrideConfig: readJson("src-tauri/tauri.windows.conf.json"),
};

const floor = "131.0.2903.86";
const windowsPlatform = (overrides = {}) => ({
  id: "windows-x86_64",
  os: "windows",
  arch: "x86_64",
  minWebview: { kind: "webview2", version: floor },
  webviewInstallMode: "downloadBootstrapper",
  ...overrides,
});
const tauriConfig = (windows = {}) => ({
  bundle: {
    windows: {
      webviewInstallMode: { type: "downloadBootstrapper" },
      minimumWebview2Version: floor,
      ...windows,
    },
  },
});
const nsi = ({
  mode = "downloadBootstrapper",
  minimum = floor,
  offlinePath = "",
} = {}) => [
  '!define INSTALLWEBVIEW2MODE "' + mode + '"',
  '!define MINIMUMWEBVIEW2VERSION "' + minimum + '"',
  '!define WEBVIEW2INSTALLERPATH "' + offlinePath + '"',
  "Section WebView2",
  "SectionEnd",
].join("\n");

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`not ok - ${name}\n${error?.stack ?? error}`);
  }
}

const validate = (overrides = {}) => validateWindowsWebviewPolicy({
  platforms: [windowsPlatform(), { id: "linux-x86_64", os: "linux" }],
  tauriConfig: tauriConfig(),
  windowsOverrideConfig: {},
  ...overrides,
});

test("repository matrix and Tauri config satisfy the Windows WebView2 policy", () => {
  assert.deepEqual(validateWindowsWebviewPolicy(repo), []);
  const windows = repo.platforms.find((entry) => entry.os === "windows");
  assert.equal(windows.webviewInstallMode, "downloadBootstrapper");
  assert.equal(repo.tauriConfig.bundle.windows.minimumWebview2Version, windows.minWebview.version);
});

test("both online bootstrapper modes are accepted", () => {
  for (const mode of ["downloadBootstrapper", "embedBootstrapper"]) {
    assert.deepEqual(validate({
      platforms: [windowsPlatform({ webviewInstallMode: mode })],
      tauriConfig: tauriConfig({ webviewInstallMode: { type: mode } }),
    }), []);
  }
});

test("offline, fixed, skipped and missing Windows modes fail closed", () => {
  for (const mode of ["offlineInstaller", "fixedRuntime", "skip", undefined]) {
    const problems = validate({
      platforms: [windowsPlatform({ webviewInstallMode: mode })],
      tauriConfig: tauriConfig({ webviewInstallMode: { type: mode } }),
    });
    assert.ok(problems.some((problem) => problem.includes("webviewInstallMode must be one of")), mode);
  }
});

test("non-Windows entries cannot carry a Windows WebView2 install mode", () => {
  const problems = validate({
    platforms: [windowsPlatform(), { id: "linux-x86_64", os: "linux", webviewInstallMode: "downloadBootstrapper" }],
  });
  assert.ok(problems.some((problem) => problem.includes("only valid for Windows")));
});

test("Tauri mode and minimum version must mirror the matrix", () => {
  assert.ok(validate({ tauriConfig: tauriConfig({ webviewInstallMode: { type: "offlineInstaller" } }) })
    .some((problem) => problem.includes("webviewInstallMode.type")));
  assert.ok(validate({ tauriConfig: tauriConfig({ minimumWebview2Version: "100.0.0.0" }) })
    .some((problem) => problem.includes("minimumWebview2Version")));
  assert.ok(validate({ tauriConfig: tauriConfig({ minimumWebview2Version: undefined }) })
    .some((problem) => problem.includes("minimumWebview2Version")));
});

test("Windows platform override participates in effective Tauri config", () => {
  const badOverride = {
    bundle: {
      windows: {
        webviewInstallMode: { type: "offlineInstaller" },
        minimumWebview2Version: "100.0.0.0",
      },
    },
  };
  const problems = validate({ windowsOverrideConfig: badOverride });
  assert.ok(problems.some((problem) => problem.includes("webviewInstallMode.type")));
  assert.ok(problems.some((problem) => problem.includes("minimumWebview2Version")));
  assert.deepEqual(validate({ windowsOverrideConfig: { bundle: { windows: { minimumWebview2Version: floor } } } }), []);
});

test("Windows override cannot delete the policy fields with JSON Merge Patch nulls", () => {
  for (const windowsOverrideConfig of [
    { bundle: { windows: { minimumWebview2Version: null } } },
    { bundle: { windows: { webviewInstallMode: null } } },
    { bundle: { windows: null } },
    { bundle: null },
  ]) {
    assert.ok(
      validate({ windowsOverrideConfig }).length > 0,
      `null deletion must fail: ${JSON.stringify(windowsOverrideConfig)}`,
    );
  }
});

test("generated NSIS uses the online bootstrapper and floor without offline payload", () => {
  assert.deepEqual(validateGeneratedNsisWebview(nsi(), { installMode: "downloadBootstrapper", minimumVersion: floor }), []);
});

test("generated NSIS rejects divergent mode, floor, or embedded offline runtime", () => {
  const expected = { installMode: "downloadBootstrapper", minimumVersion: floor };
  assert.ok(validateGeneratedNsisWebview(nsi({ mode: "offlineInstaller" }), expected)
    .some((problem) => problem.includes("INSTALLWEBVIEW2MODE")));
  assert.ok(validateGeneratedNsisWebview(nsi({ minimum: "" }), expected)
    .some((problem) => problem.includes("MINIMUMWEBVIEW2VERSION")));
  assert.ok(validateGeneratedNsisWebview(
    nsi({ offlinePath: "C:\\Users\\runner\\AppData\\Local\\tauri\\MicrosoftEdgeWebView2RuntimeInstallerX64.exe" }),
    expected,
  ).some((problem) => problem.includes("offline WebView2 installer")));
  assert.ok(validateGeneratedNsisWebview(nsi().replace('!define MINIMUMWEBVIEW2VERSION "' + floor + '"', ""), expected)
    .some((problem) => problem.includes("no MINIMUMWEBVIEW2VERSION define")));
  assert.ok(validateGeneratedNsisWebview("", expected)
    .some((problem) => problem.includes("missing or empty")));
  assert.ok(validateGeneratedNsisWebview(nsi(), { installMode: "offlineInstaller", minimumVersion: floor })
    .some((problem) => problem.includes("unsupported WebView2 install mode")));
});

if (failures.length > 0) {
  console.error(`\n${failures.length} of ${passed + failures.length} Windows WebView2 policy checks failed.`);
  process.exit(1);
}
console.log(`\n${passed} Windows WebView2 policy checks passed.`);
