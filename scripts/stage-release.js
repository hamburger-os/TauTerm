import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { faultInjectionMarkersIn } from "./lib/fault-injection-scan.js";
import { validateGeneratedNsisWebview } from "./lib/windows-webview-policy.js";

const root = resolve(import.meta.dirname, "..");
const [platform, outputArg = "release-stage"] = process.argv.slice(2);
const output = resolve(root, outputArg);
const bundleRoot = resolve(root, "src-tauri/target/release/bundle");
const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

const specs = {
  windows: {
    suffixes: ["_x64-setup.exe", "_x64-setup.exe.sig"],
    expected: 2,
  },
  linux: {
    suffixes: [
      ".deb",
      ".deb.sig",
      ".rpm",
      ".rpm.sig",
      ".AppImage",
      ".AppImage.sig",
    ],
    expected: 6,
  },
  "macos-arm": {
    // Tauri 2.11 keeps the architecture marker on the DMG, but names the
    // updater archive after the app bundle (for example TauTerm.app.tar.gz).
    suffixes: ["_aarch64.dmg", ".app.tar.gz", ".app.tar.gz.sig"],
    expected: 3,
  },
};

function fail(message) {
  throw new Error(message);
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function matchesAny(name, suffixes) {
  return suffixes.some((suffix) => name.endsWith(suffix));
}

function isCurrentVersionArtifact(name) {
  if (platform === "macos-arm" && (name.endsWith(".app.tar.gz") || name.endsWith(".app.tar.gz.sig"))) {
    return true;
  }
  return name.includes(version);
}

function findOne(files, suffix) {
  const matches = files.filter((file) => basename(file).endsWith(suffix));
  if (matches.length !== 1) {
    fail(`Expected exactly one bundle artifact ending with ${suffix}, found ${matches.length}.`);
  }
  return matches[0];
}

function assertWindowsWebviewDistribution() {
  const matrix = JSON.parse(readFileSync(resolve(root, "src-tauri/platform-matrix.json"), "utf8"));
  const windows = (matrix.platforms ?? []).find((entry) => entry.os === "windows");
  if (!windows) {
    fail("platform-matrix.json has no Windows entry; cannot verify WebView2 distribution policy.");
  }
  const nsiPath = resolve(root, "src-tauri/target/release/nsis/x64/installer.nsi");
  if (!existsSync(nsiPath)) {
    fail(
      `Generated NSIS installer script not found: ${nsiPath}. `
        + "Refusing to stage a Windows package whose WebView2 distribution policy cannot be verified.",
    );
  }
  const problems = validateGeneratedNsisWebview(readFileSync(nsiPath, "utf8"), {
    installMode: windows.webviewInstallMode,
    minimumVersion: windows.minWebview?.version,
  });
  if (problems.length > 0) {
    fail(`Windows WebView2 distribution check failed:\n- ${problems.join("\n- ")}`);
  }
  console.log(
    `🛡️  Windows WebView2 distribution: ${windows.webviewInstallMode}, minimum ${windows.minWebview.version}; no bundled offline runtime.`,
  );
}

function smokeTestWindowsInstaller(files) {
  assertWindowsWebviewDistribution();
  const installer = findOne(files, "_x64-setup.exe");
  const result = spawnSync("7z", ["l", installer], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`7z failed to inspect ${basename(installer)}.`);

  const listing = result.stdout.toLowerCase();
  // Must cover everything the runtime actually opens, not just a few names:
  // - the seven files VirtualPortManager::are_files_present() requires,
  // - the bundled ConPTY engine placed at conpty/win-x64/,
  // - the app + service binaries and TRDP bridge,
  // - the license/notice files.
  // (A missing ConPTY payload previously only showed up as lost mouse input in
  // VT-first TUI programs on installed builds.)
  for (const required of [
    "tauterm.exe",
    "tauterm-service.exe",
    "tauterm-setupc.exe",
    "setupc.exe",
    "setup.dll",
    "com0com.sys",
    "com0com.inf",
    "com0com.cat",
    "cncport.inf",
    "comport.inf",
    "conpty.dll",
    "openconsole.exe",
    "tauterm-trdp-bridge",
    "copying-gpl-2.0.txt",
    "license-mit",
    "license-apache",
    "third_party_licenses.md",
    "third_party_tcnopen_mpl-2.0.txt",
    "third_party_dependency_licenses.txt",
  ]) {
    if (!listing.includes(required)) {
      fail(`NSIS installer is missing required bundled file: ${required}`);
    }
  }
}

function smokeTestMacUpdater(files) {
  const updater = findOne(files, ".app.tar.gz");
  const result = spawnSync("tar", ["-tzf", updater], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`tar failed to inspect ${basename(updater)}.`);
  const listing = result.stdout.toLowerCase();
  for (const required of ["tauterm-trdp-bridge", "license-mit", "license-apache", "third_party_licenses.md", "third_party_tcnopen_mpl-2.0.txt", "third_party_dependency_licenses.txt"]) {
    if (!listing.includes(required)) {
      fail(`macOS app updater archive is missing required bundled file: ${required}`);
    }
  }
}

function smokeTestLinuxDeb(files) {
  const deb = findOne(files, ".deb");
  const result = spawnSync("dpkg-deb", ["-c", deb], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) fail(`dpkg-deb failed to inspect ${basename(deb)}.`);
  const listing = result.stdout.toLowerCase();
  for (const required of ["license-mit", "license-apache", "third_party_licenses.md", "third_party_tcnopen_mpl-2.0.txt", "third_party_dependency_licenses.txt"]) {
    if (!listing.includes(required)) {
      fail("Linux .deb is missing required bundled file: " + required);
    }
  }
}

// Fault injection (`TAUTERM_FAULT_INJECT`) exists only under debug_assertions. A release binary
// that still carries the variable or its injected detail strings would ship a production
// backdoor. Scan the actual executable being released, not just the source tree.
function assertReleaseHasNoFaultInjection() {
  const candidates = platform === "windows"
    ? ["src-tauri/target/release/tauterm.exe"]
    : platform === "linux"
      ? ["src-tauri/target/release/tauterm"]
      : [
          "src-tauri/target/release/bundle/macos/TauTerm.app/Contents/MacOS/TauTerm",
          "src-tauri/target/release/bundle/macos/TauTerm.app/Contents/MacOS/tauterm",
          "src-tauri/target/release/tauterm",
        ];
  const binary = candidates.find((candidate) => existsSync(resolve(root, candidate)));
  if (!binary) {
    fail(`Release binary not found for the fault-injection scan (looked for: ${candidates.join(", ")}).`);
  }
  const bytes = readFileSync(resolve(root, binary));
  const found = faultInjectionMarkersIn(bytes, binary);
  if (found.length > 0) {
    fail(
      `Release binary contains debug-only fault-injection markers (${found.join("; ")}); release builds must not include them.`,
    );
  }
  console.log(`🛡️  ${binary} contains no debug-only fault-injection markers.`);
}

const spec = specs[platform];
if (!spec) {
  fail(`Unknown release platform ${platform}. Expected one of: ${Object.keys(specs).join(", ")}`);
}
if (typeof version !== "string" || version.length === 0) {
  fail("package.json version is missing or invalid.");
}

const allFiles = walk(bundleRoot);
const currentFiles = allFiles.filter((file) => isCurrentVersionArtifact(basename(file)));
if (platform === "windows") {
  smokeTestWindowsInstaller(currentFiles);
} else if (platform === "linux") {
  smokeTestLinuxDeb(currentFiles);
} else if (platform === "macos-arm") {
  smokeTestMacUpdater(currentFiles);
}
assertReleaseHasNoFaultInjection();

const selected = currentFiles.filter((file) => matchesAny(basename(file), spec.suffixes));
for (const suffix of spec.suffixes) {
  findOne(selected, suffix);
}
if (selected.length !== spec.expected) {
  fail(`Expected ${spec.expected} staged artifacts for ${platform}, found ${selected.length}.`);
}

rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
const names = new Set();
for (const source of selected) {
  const name = basename(source);
  if (names.has(name)) fail(`Duplicate staged artifact name: ${name}`);
  if (statSync(source).size <= 0) fail(`Bundle artifact is empty: ${name}`);
  names.add(name);
  cpSync(source, join(output, name));
  console.log(`✅ ${name}`);
}

console.log(`🎉 Staged ${selected.length} ${platform} release artifacts in ${output}`);
