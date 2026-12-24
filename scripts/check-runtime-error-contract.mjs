import fs from "node:fs";

function fail(message) {
  console.error("Runtime error/i18n contract failed: " + message);
  process.exitCode = 1;
}

const boundary = fs.readFileSync("src/components/common/ErrorBoundary.tsx", "utf8");
if (/console\.(?:error|warn)\s*\(/.test(boundary)) {
  fail("ErrorBoundary must route failures through the shared diagnostic bridge.");
}
if (/[\u3400-\u9fff]/.test(boundary.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""))) {
  fail("ErrorBoundary contains hard-coded CJK user-facing text.");
}
for (const key of ["runtimeErrors.title", "runtimeErrors.unknown", "runtimeErrors.retry"]) {
  if (!boundary.includes(key)) fail("ErrorBoundary missing i18n key " + key);
}

const runtime = fs.readFileSync("src/utils/runtimeDiagnostics.ts", "utf8");
for (const required of ["window.error", "unhandledrejection", 'invoke("log_event"']) {
  if (!runtime.includes(required)) fail("runtimeDiagnostics missing " + required);
}

const updaterHook = fs.readFileSync("src/hooks/useUpdater.ts", "utf8");
if (!updaterHook.includes("UpdaterController") || !updaterHook.includes("reportFrontendError")) {
  fail("useUpdater must adapt the shared controller and diagnostic bridge.");
}
if (updaterHook.includes("TAURI_ENV_DEBUG")) {
  fail("Updater installation identity must come from native policy, not a frontend build flag.");
}
const updaterCapabilities = JSON.parse(fs.readFileSync("src-tauri/capabilities/default.json", "utf8"));
if (!updaterCapabilities.permissions.includes("updater:allow-check") || updaterCapabilities.permissions.some(
  permission => permission.startsWith("updater:") && permission !== "updater:allow-check",
)) {
  fail("Static updater permissions must allow only checks; native policy grants install permissions.");
}
const updaterTargets = JSON.parse(fs.readFileSync("src-tauri/updater-targets.json", "utf8"));
if (!updaterTargets.some(entry => entry.target === "windows-x86_64-nsis")) {
  fail("release target catalog must contain the exact Windows NSIS updater target.");
}
for (const file of ["scripts/assemble-release.js", "scripts/verify-published-updater.js", "src-tauri/src/updater_policy.rs"]) {
  if (!fs.readFileSync(file, "utf8").includes("updater-targets.json")) {
    fail(file + " must consume the canonical updater target catalog.");
  }
}

const terminal = fs.readFileSync("src/components/Terminal/Terminal.tsx", "utf8");
const terminalSurface = fs.readFileSync("src/components/Terminal/TerminalSurface.tsx", "utf8");
if (!terminalSurface.includes("onMeasurable: (measurable) => setHostMeasurable(measurable)")) {
  fail("Terminal surface must track real display state through the shared host's measurable callback.");
}
const terminalHost = fs.readFileSync("src/components/Terminal/xtermHostLifecycle.ts", "utf8");
for (const required of [
  'const code = toAppError(error).code;',
  'code === "session_io_unavailable"',
  'code === "session_not_connected" && !isConnectedRef.current',
  'reportFrontendError("terminal.resize"',
  'if (!isConnectedRef.current) return;',
]) {
  if (!terminal.includes(required)) {
    fail("Terminal resize diagnostics contract missing " + required);
  }
}

for (const required of [
  "host.isConnected",
  "host.clientWidth > 0",
  "host.clientHeight > 0",
  "const scheduleInitialize = () =>",
  "bootstrapObserver = new ResizeObserver(() =>",
  "resizeObserver = new ResizeObserver(() =>",
  "reportMeasurable();",
  "scheduleInitialize();",
  "scheduleFit();",
  "cancelAnimationFrame(initRaf)",
  "cancelAnimationFrame(fitRaf)",
  "current.onDispose?.()",
  "current.terminal.dispose()",
]) {
  if (!terminalHost.includes(required)) {
    fail("Shared xterm host lifecycle contract missing " + required);
  }
}
const fitCalls = terminalHost.match(/\.fitAddon\.fit\(\)/g) ?? [];
if (fitCalls.length !== 1 || !terminalHost.includes("current.fitAddon.fit();")) {
  fail("Shared xterm host must route every fit through one guarded RAF path.");
}
const hostCleanup = terminalHost.indexOf("dispose() {");
const disconnectObserver = terminalHost.indexOf("resizeObserver?.disconnect()", hostCleanup);
const cancelFit = terminalHost.indexOf("cancelAnimationFrame(fitRaf)", hostCleanup);
const disposeTerminal = terminalHost.indexOf("current.terminal.dispose()", hostCleanup);
if (
  hostCleanup < 0
  || disconnectObserver < hostCleanup
  || cancelFit < disconnectObserver
  || disposeTerminal < cancelFit
) {
  fail("Shared xterm cleanup must disconnect observers and cancel fit RAF before dispose.");
}
for (const [name, source] of [
  ["Terminal surface", terminalSurface],
]) {
  if (!source.includes("mountXtermHost(")) {
    fail(name + " must use the shared xterm host lifecycle.");
  }
  if (/new ResizeObserver\s*\(/.test(source)) {
    fail(name + " must not own a second ResizeObserver lifecycle.");
  }
  if (/\bfitAddon\.fit\(\)|\bnextFitAddon\.fit\(\)/.test(source)) {
    fail(name + " must not call FitAddon.fit outside the shared host lifecycle.");
  }
}
if (!terminal.includes("onCleanupRef.current?.(sessionIdRef.current)")) {
  fail("Terminal adapter must preserve parent cleanup after a real shared-host instance existed.");
}
if (!terminalSurface.includes("detachSource?.()")) {
  fail("Terminal surface must detach its data source before disposing the xterm instance.");
}

const windowsDriver = fs.readFileSync("src-tauri/src/virtual_port/windows_driver.rs", "utf8");
for (const required of [
  "OpenSCManagerW",
  "OpenServiceW",
  "SC_MANAGER_CONNECT",
  "SERVICE_QUERY_STATUS",
  "CloseServiceHandle",
]) {
  if (!windowsDriver.includes(required)) fail("Windows driver SCM probe missing " + required);
}
if (/\bCommand::new\b|std::process::Command|CommandExt/.test(windowsDriver)) {
  fail("Windows ordinary driver probe must use SCM API directly, not spawn an external command.");
}
if (/setupc/i.test(windowsDriver.replace(/\/\/!.*$/gm, ""))) {
  fail("Windows ordinary driver probe must not execute setupc.");
}
const platformCommands = fs.readFileSync("src-tauri/src/commands/platform.rs", "utf8");
if (!platformCommands.includes("windows_driver::is_com0com_driver_installed")) {
  fail("virtual-port status/install commands must use the SCM-only Windows driver probe.");
}
const rustRuntime = fs.readFileSync("src-tauri/src/lib.rs", "utf8");
if (
  !rustRuntime.includes("windows_driver::query_com0com_driver") &&
  !rustRuntime.includes("windows_driver::is_com0com_driver_installed")
) {
  fail("Windows startup must use the SCM-only Windows driver probe.");
}
const directFallback = rustRuntime.indexOf("direct-uac-on-demand");
const linuxBranch = rustRuntime.indexOf('#[cfg(any(target_os = "linux", target_os = "macos"))]');
if (directFallback < 0 || linuxBranch < 0) {
  fail("Windows direct UAC fallback boundary is missing.");
} else {
  const windowsStartup = rustRuntime.slice(directFallback, linuxBranch);
  if (windowsStartup.includes("cleanup_orphans()")) {
    fail("Windows direct UAC fallback must not perform startup orphan cleanup.");
  }
}

const updaterClassifier = fs.readFileSync("src/utils/updaterError.ts", "utf8");
for (const kind of [
  "timeout",
  "dns",
  "proxy",
  "tls",
  "http",
  "metadata",
  "signature",
  "transport",
  "install",
  "relaunch",
  "unknown",
]) {
  if (!updaterClassifier.includes(`| "${kind}"`) && !updaterClassifier.includes(`kind: "${kind}"`)) {
    fail("updater error classifier missing category " + kind);
  }
}
if (!updaterClassifier.includes('return kind === "timeout" || kind === "transport"')) {
  fail("updater retry policy must stay limited to transient timeout/transport failures.");
}

const updaterMessages = fs.readFileSync("src/i18n/updaterErrors.ts", "utf8");
for (const locale of ['"zh-CN"', '"en-US"']) {
  if (!updaterMessages.includes(locale)) fail("updater error messages missing locale " + locale);
}
for (const key of ["timeout", "dns", "proxy", "tls", "http", "metadata", "signature", "transport", "install", "relaunch", "unknown"]) {
  const occurrences = updaterMessages.match(new RegExp(`\\b${key}:`, "g"))?.length ?? 0;
  if (occurrences < 2) fail("updater error messages incomplete for " + key);
}

const i18nIndex = fs.readFileSync("src/i18n/index.ts", "utf8");
if (!i18nIndex.includes("updaterErrorTranslations")) {
  fail("i18n resources must register updater error translations.");
}

const aboutSettings = fs.readFileSync("src/components/Settings/panels/AboutSettings.tsx", "utf8");
if (!aboutSettings.includes('t("updaterError.unknown")')) {
  fail("AboutSettings must provide the localized updater error fallback.");
}
if (aboutSettings.includes('t("updater.checkFailed"')) {
  fail("AboutSettings must not wrap every updater stage as a check failure.");
}

// Rust and JS updater bindings are a release-infrastructure pair. Keep them on
// the same exact resolved version so an npm/cargo refresh cannot silently drift.
const cargoToml = fs.readFileSync("src-tauri/Cargo.toml", "utf8");
const updaterSpec = cargoToml.match(/^tauri-plugin-updater\s*=\s*(.+)$/m)?.[1] ?? "";
const rustSpec = updaterSpec.match(/\bversion\s*=\s*"=(\d+\.\d+\.\d+)"/);
if (!updaterSpec.includes("default-features = false") || !updaterSpec.includes('"rustls-tls"')
  || !updaterSpec.includes('"system-proxy"') || updaterSpec.includes('"zip"')) {
  fail("Updater must explicitly enable TLS/system proxy without legacy ZIP extraction.");
}
if (!rustSpec) {
  fail("tauri-plugin-updater must be pinned to an exact version in Cargo.toml.");
} else {
  const cargoLock = fs.readFileSync("src-tauri/Cargo.lock", "utf8");
  const rustResolved = cargoLock.match(/\[\[package\]\]\s+name = "tauri-plugin-updater"\s+version = "([^"]+)"/);
  const packageLock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
  if (packageJson.dependencies?.["@tauri-apps/plugin-updater"] !== rustSpec[1]) {
    fail("JS updater dependency must be pinned to the same exact version as Rust.");
  }
  const jsResolved = packageLock.packages?.["node_modules/@tauri-apps/plugin-updater"]?.version;
  if (!rustResolved) fail("Cargo.lock is missing tauri-plugin-updater.");
  if (!jsResolved) fail("package-lock.json is missing @tauri-apps/plugin-updater.");
  if (rustResolved && rustResolved[1] !== rustSpec[1]) {
    fail(`Cargo.toml updater ${rustSpec[1]} does not match Cargo.lock ${rustResolved[1]}.`);
  }
  if (rustResolved && jsResolved && rustResolved[1] !== jsResolved) {
    fail(`Rust updater ${rustResolved[1]} does not match JS updater ${jsResolved}.`);
  }
}

const locales = [
  JSON.parse(fs.readFileSync("src/i18n/locales/en-US.json", "utf8")),
  JSON.parse(fs.readFileSync("src/i18n/locales/zh-CN.json", "utf8")),
];
for (const locale of locales) {
  if (!locale.runtimeErrors?.title || !locale.runtimeErrors?.unknown || !locale.runtimeErrors?.retry) {
    fail("runtimeErrors locale contract is incomplete.");
  }
  if (!locale.diagnostics?.export || !locale.diagnostics?.exportFailed) {
    fail("diagnostics locale contract is incomplete.");
  }
}

if (process.exitCode) process.exit(process.exitCode);
console.log("Runtime error/i18n contract passed.");
