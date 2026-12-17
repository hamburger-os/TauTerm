// Windows WebView2 distribution policy shared by the platform-matrix gate and release staging.
// Pure functions over parsed configuration / generated NSIS text so the real build inputs and
// self-tests exercise the same rules.

export const WINDOWS_WEBVIEW_INSTALL_MODES = ["downloadBootstrapper", "embedBootstrapper"];

function windowsSettings(config) {
  return config?.bundle?.windows ?? {};
}

// RFC 7396 JSON Merge Patch, matching how Tauri merges tauri.windows.conf.json onto the base
// config. `null` deletes an inherited key, so the policy gate must model deletion too.
function mergePatch(target, patch) {
  if (patch === null) return undefined;
  if (typeof patch !== "object" || Array.isArray(patch)) return patch;
  const result = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else {
      result[key] = mergePatch(result[key], value);
    }
  }
  return result;
}

// Policy is declared once in platform-matrix.json. Tauri's effective Windows config
// (tauri.conf.json merged with tauri.windows.conf.json) must not diverge from it.
export function validateWindowsWebviewPolicy({ platforms, tauriConfig, windowsOverrideConfig } = {}) {
  const problems = [];
  const entries = Array.isArray(platforms) ? platforms : [];
  const windowsEntries = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" && entry.id ? entry.id : "<no id>";
    if (entry.os === "windows") {
      windowsEntries.push(entry);
      if (!WINDOWS_WEBVIEW_INSTALL_MODES.includes(entry.webviewInstallMode)) {
        problems.push(
          `${id}: webviewInstallMode must be one of ${WINDOWS_WEBVIEW_INSTALL_MODES.join(", ")} `
            + "(online bootstrapper); bundling an offline or fixed WebView2 runtime is not the distribution policy",
        );
      }
    } else if (Object.hasOwn(entry, "webviewInstallMode")) {
      problems.push(`${id}: webviewInstallMode is only valid for Windows platform entries`);
    }
  }

  if (windowsEntries.length === 0) return problems;

  const effective = mergePatch(tauriConfig ?? {}, windowsOverrideConfig ?? {}) ?? {};
  const windows = windowsSettings(effective);
  const installMode = windows.webviewInstallMode?.type;
  const minimumVersion = windows.minimumWebview2Version;

  for (const entry of windowsEntries) {
    const id = entry.id ?? "<no id>";
    if (entry.webviewInstallMode && installMode !== entry.webviewInstallMode) {
      problems.push(
        `Tauri Windows webviewInstallMode.type is ${JSON.stringify(installMode)} `
          + `but platform-matrix ${id} declares ${JSON.stringify(entry.webviewInstallMode)}`,
      );
    }
    if (entry.minWebview?.version && minimumVersion !== entry.minWebview.version) {
      problems.push(
        `Tauri Windows minimumWebview2Version is ${JSON.stringify(minimumVersion)} `
          + `but platform-matrix ${id} minWebview.version is ${JSON.stringify(entry.minWebview.version)}`,
      );
    }
  }

  return problems;
}

function readNsisDefine(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`^\\s*!define\\s+${escaped}\\s+"([^"]*)"\\s*$`, "m"));
  return match?.[1];
}

// The generated NSIS script is the exact contract Tauri compiles: it must install the runtime
// through the chosen online bootstrapper at or above the matrix floor, without embedding the
// offline runtime installer.
export function validateGeneratedNsisWebview(source, { installMode, minimumVersion } = {}) {
  const problems = [];

  if (!WINDOWS_WEBVIEW_INSTALL_MODES.includes(installMode)) {
    problems.push(
      `platform-matrix selects unsupported WebView2 install mode ${JSON.stringify(installMode)}; `
        + `expected one of ${WINDOWS_WEBVIEW_INSTALL_MODES.join(", ")}`,
    );
  }
  if (typeof source !== "string" || source.length === 0) {
    problems.push("generated NSIS script is missing or empty");
    return problems;
  }

  const actualMode = readNsisDefine(source, "INSTALLWEBVIEW2MODE");
  const actualMinimum = readNsisDefine(source, "MINIMUMWEBVIEW2VERSION");
  const offlineInstallerPath = readNsisDefine(source, "WEBVIEW2INSTALLERPATH");

  if (actualMode === undefined) {
    problems.push("generated NSIS script has no INSTALLWEBVIEW2MODE define");
  } else if (actualMode !== installMode) {
    problems.push(
      `generated NSIS INSTALLWEBVIEW2MODE is ${JSON.stringify(actualMode)} `
        + `but platform-matrix requires ${JSON.stringify(installMode)}`,
    );
  }
  if (actualMinimum === undefined) {
    problems.push("generated NSIS script has no MINIMUMWEBVIEW2VERSION define");
  } else if (actualMinimum !== minimumVersion) {
    problems.push(
      `generated NSIS MINIMUMWEBVIEW2VERSION is ${JSON.stringify(actualMinimum)} `
        + `but platform-matrix requires ${JSON.stringify(minimumVersion)}`,
    );
  }
  if (offlineInstallerPath) {
    problems.push(
      `generated NSIS script still embeds an offline WebView2 installer: ${offlineInstallerPath}`,
    );
  }

  return problems;
}
