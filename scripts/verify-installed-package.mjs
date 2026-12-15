#!/usr/bin/env node
// Package-level install/upgrade verification helpers + the macOS DMG lifecycle verifier.
//
// Subcommands
//   resolve-baseline   Pick the newest published stable release older than the current version
//                      and emit `previous_version` / `previous_tag` for the workflow.
//   verify-checksums   Check downloaded upgrade-baseline files against the release SHA256SUMS.
//   verify-artifacts   Cryptographically verify every staged updater artifact against the
//                      ephemeral signing key generated for this verification run.
//   verify-logs        Wait for the launched app's startup banner and fail on crash/fatal/panic
//                      evidence or crash artifacts (used by the PowerShell and bash verifiers).
//   summarize          Turn the PowerShell/bash check transcript into summary.json.
//   step-summary       Render a completed summary.json into the GitHub job step summary.
//   generate-signing-key
//                      Generate the ephemeral updater signing keypair for one verification run
//                      and export the build/verify environment to GITHUB_ENV.
//   macos              Verify the DMG end to end: mount, codesign/spctl evidence, updater archive
//                      contents, drag-install and launch under the runner's GUI session, quit and
//                      remove the installed app.
//
// The Windows and Linux lifecycle scripts (`verify-installed-package.ps1` /
// `verify-installed-package.sh`) are the only scripts that install or uninstall packages, and all
// three scripts refuse to run outside GitHub-hosted runners unless TAUTERM_PACKAGE_VERIFY=1.
//
// The commands that change the machine are intentionally thin; parsing rules live in
// `scripts/lib/package-verification.js` and `scripts/lib/minisign-verify.js` and are unit-tested
// without touching the host.

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildSummary,
  evaluateLogEvidence,
  normalizeVersion,
  parseChecksTsv,
  selectPreviousRelease,
  selectUpdaterTargets,
  verifyChecksums,
  versionsMatch,
} from "./lib/package-verification.js";
import { parseMinisignPublicKey, verifyMinisignArtifact } from "./lib/minisign-verify.js";
import { assertSignedArtifact, decodeTauriSignature } from "./lib/minisign-signature.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

function writeJson(path, value) {
  if (!path) return;
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read ${label} JSON from ${path}: ${error.message}`);
  }
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function run(command, args, { timeout = 120_000, cwd = ROOT } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
  const timedOut = result.error?.code === "ETIMEDOUT" || result.signal === "SIGTERM";
  return {
    command: [command, ...args].join(" "),
    status: result.status,
    signal: result.signal,
    timedOut,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? String(result.error.message ?? result.error) : null,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

function mustRun(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.error || result.timedOut || result.status !== 0) {
    throw new Error(
      `Command failed (${result.command}, exit=${result.status}, timedOut=${result.timedOut}): ${result.output.slice(0, 2000) || result.error || "<no output>"}`,
    );
  }
  return result;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function packageVersion() {
  const { version } = readJson(join(ROOT, "package.json"), "package.json");
  return normalizeVersion(version) ?? fail(`package.json version is not a release version: ${version}`);
}

function githubOutput(entries) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}`);
  writeFileSync(outputPath, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "a" });
}

// ── resolve-baseline ──────────────────────────────────────────────────────────────────────────

function commandResolveBaseline(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "current-version": { type: "string" },
      repository: { type: "string" },
      "releases-file": { type: "string" },
      "require-suffix": { type: "string", multiple: true },
      "json-out": { type: "string" },
      "github-output": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const currentVersion = values["current-version"] ?? packageVersion();
  let releases;
  if (values["releases-file"]) {
    releases = readJson(values["releases-file"], "releases");
  } else {
    const repository = values.repository ?? process.env.GITHUB_REPOSITORY;
    if (!repository) fail("--repository or GITHUB_REPOSITORY is required to list releases.");
    const result = run("gh", ["api", `repos/${repository}/releases?per_page=100`], { timeout: 60_000 });
    if (result.status !== 0) {
      fail(`gh api failed while listing releases: ${result.output || result.error}`);
    }
    try {
      releases = JSON.parse(result.stdout);
    } catch (error) {
      fail(`gh api returned invalid JSON: ${error.message}`);
    }
  }
  const requiredSuffixes = values["require-suffix"] ?? [];
  const selected = selectPreviousRelease(releases, currentVersion, { requiredSuffixes });
  const payload = {
    currentVersion,
    previousVersion: selected.version,
    previousTag: selected.tag,
    requiredSuffixes,
    assets: (selected.release.assets ?? []).map((asset) => asset.name),
  };
  writeJson(values["json-out"], payload);
  if (values["github-output"]) {
    githubOutput({
      previous_version: selected.version,
      previous_tag: selected.tag,
    });
  }
  console.log(
    `Previous published release for ${currentVersion}: ${selected.tag} (assets: ${payload.assets.join(", ")})`,
  );
}

// ── verify-checksums ──────────────────────────────────────────────────────────────────────────

function commandVerifyChecksums(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string" },
      manifest: { type: "string" },
      require: { type: "string", multiple: true },
      "json-out": { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.dir || !values.manifest) fail("verify-checksums requires --dir and --manifest.");
  const dir = resolve(values.dir);
  const manifestText = readFileSync(resolve(values.manifest), "utf8");
  const required = values.require ?? [];
  const present = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const manifestNames = new Set(
    manifestText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^[0-9a-fA-F]{64}[ \t]+\*?/, "")),
  );
  const missingRequired = required.filter((name) => !present.includes(name) || !manifestNames.has(name));
  if (missingRequired.length > 0) {
    fail(
      `Required baseline file(s) missing from ${dir} or from the SHA256SUMS manifest: ${missingRequired.join(", ")}`,
    );
  }
  const observations = present
    .filter((name) => manifestNames.has(name))
    .map((name) => ({ name, sha256: sha256File(join(dir, name)) }));
  const verified = verifyChecksums(manifestText, observations);
  const payload = {
    ok: verified.ok && required.every((name) => observations.some((entry) => entry.name === name)),
    manifest: resolve(values.manifest),
    directory: dir,
    required,
    ignoredUnlistedFiles: present.filter((name) => !manifestNames.has(name)),
    results: verified.results,
  };
  writeJson(values["json-out"], payload);
  for (const entry of verified.results) {
    console.log(`${entry.ok ? "ok" : "FAIL"} ${entry.name} ${entry.actual}${entry.ok ? "" : ` (manifest: ${entry.expected ?? "<absent>"})`}`);
  }
  if (!payload.ok) {
    fail("Downloaded upgrade-baseline artifacts do not match the published SHA256SUMS.");
  }
  console.log(`Verified ${verified.results.length} baseline file(s) against ${basename(values.manifest)}.`);
}

// ── verify-artifacts ──────────────────────────────────────────────────────────────────────────

function commandVerifyArtifacts(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string" },
      platform: { type: "string" },
      version: { type: "string" },
      "public-key-file": { type: "string" },
      "json-out": { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.dir || !values.platform || !values.version) {
    fail("verify-artifacts requires --dir, --platform and --version.");
  }
  const version = normalizeVersion(values.version);
  if (!version) fail(`--version is not a release version: ${values.version}`);
  const publicKey = values["public-key-file"]
    ? readFileSync(resolve(values["public-key-file"]), "utf8")
    : process.env.TAURI_VERIFY_PUBKEY_B64;
  if (!publicKey) {
    fail("An ephemeral verification public key is required (--public-key-file or TAURI_VERIFY_PUBKEY_B64).");
  }
  const dir = resolve(values.dir);
  const catalog = readJson(join(ROOT, "src-tauri/updater-targets.json"), "updater targets");
  const targets = selectUpdaterTargets(catalog, values.platform);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const checks = [];
  let ok = true;

  for (const target of targets) {
    const artifacts = files.filter((name) => name.endsWith(target.suffix) && !name.endsWith(".sig"));
    const label = `${target.bundle}:${target.suffix}`;
    if (artifacts.length !== 1) {
      checks.push({ target: label, artifact: null, ok: false, error: `expected exactly one artifact ending with ${target.suffix}, found ${artifacts.length}` });
      ok = false;
      continue;
    }
    const artifactName = artifacts[0];
    const artifactPath = join(dir, artifactName);
    const signaturePath = `${artifactPath}.sig`;
    if (!existsSync(signaturePath) || statSync(signaturePath).size <= 0) {
      checks.push({ target: label, artifact: artifactName, ok: false, error: "missing or empty .sig file" });
      ok = false;
      continue;
    }
    if (statSync(artifactPath).size <= 0) {
      checks.push({ target: label, artifact: artifactName, ok: false, error: "artifact is empty" });
      ok = false;
      continue;
    }
    try {
      const encodedSignature = readFileSync(signaturePath, "utf8").trim();
      const decoded = decodeTauriSignature(encodedSignature, basename(signaturePath));
      const signed = assertSignedArtifact(decoded, {
        label: basename(signaturePath),
        version,
        file: artifactName,
      });
      const verified = verifyMinisignArtifact({
        publicKey,
        signature: encodedSignature,
        data: artifactPath,
        label: basename(signaturePath),
      });
      const entryOk = verified.ok && signed.version === version && signed.file === artifactName;
      checks.push({
        target: label,
        artifact: artifactName,
        signature: basename(signaturePath),
        artifactBytes: statSync(artifactPath).size,
        algorithm: verified.algorithm,
        keyId: verified.keyId,
        keyIdMatches: verified.keyIdMatches,
        dataSignatureValid: verified.dataSignatureValid,
        commentSignatureValid: verified.commentSignatureValid,
        trustedComment: verified.trustedComment,
        signedVersion: signed.version,
        signedFile: signed.file,
        ok: entryOk,
      });
      if (!entryOk) ok = false;
    } catch (error) {
      checks.push({ target: label, artifact: artifactName, ok: false, error: String(error.message ?? error) });
      ok = false;
    }
  }

  const payload = { platform: values.platform, version, ok, checks };
  writeJson(values["json-out"], payload);
  for (const check of checks) {
    console.log(
      `${check.ok ? "ok" : "FAIL"} ${check.target} ${check.artifact ?? "<missing>"}${check.ok ? ` (${check.algorithm}, key ${check.keyId}, ${check.artifactBytes} bytes)` : `: ${check.error ?? "signature/trusted-comment verification failed"}`}`,
    );
  }
  if (!ok) fail(`Updater artifact verification failed for platform ${values.platform}.`);
  console.log(`Verified ${checks.length} updater artifact(s) for ${values.platform} against the verification public key.`);
}

// ── verify-logs ───────────────────────────────────────────────────────────────────────────────

function collectLogFiles({ logDirs, newerThan }) {
  const found = [];
  for (const rawDir of logDirs ?? []) {
    const dir = resolve(rawDir);
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^TauTerm_.*\.log$/i.test(entry.name)) continue;
      const path = join(dir, entry.name);
      let info;
      try {
        info = statSync(path);
      } catch {
        continue;
      }
      if (newerThan !== undefined && isOlderThanLaunch(info.mtimeMs, newerThan)) continue;
      found.push({ name: entry.name, path, directory: dir, bytes: info.size, mtimeMs: info.mtimeMs });
    }
  }
  found.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return found;
}

// Allow a small clock/timestamp tolerance so a log written in the same second as the launch
// marker is not filtered out; older log segments from a previous version must still be ignored.
function isOlderThanLaunch(mtimeMs, newerThan) {
  return mtimeMs < Number(newerThan) - 2000;
}

function crashDirectoryFiles(crashDir) {
  if (!crashDir || !existsSync(crashDir)) return { exists: false, files: [] };
  const files = readdirSync(crashDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  return { exists: true, files };
}

function verifyLogsCore({
  expectedVersion,
  logDirs,
  extraFiles = [],
  crashDir,
  newerThan,
  waitSeconds = 0,
  settleSeconds = 0,
  requireStartup = true,
  requireCrashDir = true,
}) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let logFiles = [];
  for (;;) {
    logFiles = collectLogFiles({ logDirs, newerThan });
    const texts = logFiles.map((file) => ({ name: file.name, text: readFileSync(file.path, "utf8") }));
    const hasBanner = texts.some((file) => /TauTerm v\S+ 已启动/.test(file.text));
    if (requireStartup ? hasBanner : texts.length > 0) break;
    if (Date.now() >= deadline) break;
    sleep(250);
  }
  if (settleSeconds > 0) sleep(settleSeconds * 1000);
  logFiles = collectLogFiles({ logDirs, newerThan });
  const logs = logFiles.map((file) => ({ name: file.name, text: readFileSync(file.path, "utf8") }));
  const extras = [];
  for (const rawPath of extraFiles) {
    const path = resolve(rawPath);
    if (!existsSync(path)) continue;
    extras.push({ name: basename(path), text: readFileSync(path, "utf8") });
  }
  const crash = crashDirectoryFiles(crashDir);
  const evidence = evaluateLogEvidence({
    logFiles: logs,
    extraFiles: extras,
    crashFiles: crash.files,
    expectedVersion,
    requireStartup,
    crashDirExists: crash.exists,
    requireCrashDir,
  });
  return {
    ...evidence,
    logDirs: (logDirs ?? []).map((dir) => resolve(dir)),
    newerThan: newerThan ?? null,
    crashDir: crashDir ? resolve(crashDir) : null,
    capturedLogFiles: logFiles.map((file) => ({ name: file.name, path: file.path, bytes: file.bytes, mtimeMs: file.mtimeMs })),
  };
}

function commandVerifyLogs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "expected-version": { type: "string" },
      "log-dir": { type: "string", multiple: true },
      "extra-file": { type: "string", multiple: true },
      "crash-dir": { type: "string" },
      "newer-than": { type: "string" },
      "wait-seconds": { type: "string", default: "0" },
      "settle-seconds": { type: "string", default: "3" },
      "no-require-startup": { type: "boolean", default: false },
      "no-require-crash-dir": { type: "boolean", default: false },
      "json-out": { type: "string" },
      label: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values["expected-version"]) fail("verify-logs requires --expected-version.");
  const evidence = verifyLogsCore({
    expectedVersion: values["expected-version"],
    logDirs: values["log-dir"] ?? [],
    extraFiles: values["extra-file"] ?? [],
    crashDir: values["crash-dir"],
    newerThan: values["newer-than"] === undefined ? undefined : Number(values["newer-than"]),
    waitSeconds: Number(values["wait-seconds"]),
    settleSeconds: Number(values["settle-seconds"]),
    requireStartup: !values["no-require-startup"],
    requireCrashDir: !values["no-require-crash-dir"],
  });
  writeJson(values["json-out"], evidence);
  const prefix = values.label ? `${values.label}: ` : "";
  if (!evidence.ok) {
    console.error(`::error::${prefix}application log evidence rejected`);
    for (const failure of evidence.failures) console.error(`ERROR: ${failure}`);
    for (const finding of evidence.findings) {
      console.error(`  ${finding.file}:${finding.line} [${finding.kind}] ${finding.text}`);
    }
    process.exit(1);
  }
  console.log(
    `${prefix}logs ok: ${evidence.logFiles.length} log file(s), banner ${evidence.banners.map((banner) => banner.version).join(",") || "<none>"}, ` +
      `${evidence.errorCount} ERROR line(s) recorded, ${evidence.warnCount} WARN line(s), no crash/fatal/panic markers, no crash artifacts.`,
  );
}

// ── summarize ─────────────────────────────────────────────────────────────────────────────────

function commandSummarize(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      platform: { type: "string" },
      "checks-file": { type: "string" },
      "details-file": { type: "string" },
      "json-out": { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.platform || !values["checks-file"] || !values["json-out"]) {
    fail("summarize requires --platform, --checks-file and --json-out.");
  }
  const transcript = existsSync(values["checks-file"]) ? readFileSync(values["checks-file"], "utf8") : "";
  const parsed = parseChecksTsv(transcript);
  const details = values["details-file"] && existsSync(values["details-file"]) ? readJson(values["details-file"], "details") : {};
  const summary = buildSummary({ platform: values.platform, checks: parsed.checks, details });
  writeJson(values["json-out"], summary);
  console.log(
    `Summary (${values.platform}): ${summary.ok ? "PASS" : "FAIL"} — ${summary.totals.pass} pass, ${summary.totals.fail} fail, ${summary.totals.info} info.`,
  );
  if (summary.failures.length > 0) {
    for (const failure of summary.failures) console.error(`FAILED: ${failure}`);
  }
}

// ── step-summary ──────────────────────────────────────────────────────────────────────────────

function commandStepSummary(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      summary: { type: "string" },
      "github-step-summary": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  if (!values.summary) fail("step-summary requires --summary.");
  const path = resolve(values.summary);
  if (!existsSync(path)) {
    console.log(`No package verification summary exists at ${path}; the verification step did not complete.`);
    return;
  }
  const summary = readJson(path, "summary");
  const lines = [
    `### Package verification — ${summary.platform}: ${summary.ok ? "PASSED" : "FAILED"}`,
    "",
    `- ${summary.totals.pass} pass, ${summary.totals.fail} fail, ${summary.totals.info} info`,
  ];
  if (summary.failures?.length) {
    lines.push("", "Failed checks:", ...summary.failures.map((failure) => `- ${failure}`));
  }
  lines.push(
    "",
    "Evidence: uploaded as the `package-verification-<platform>` workflow artifact (`summary.json`, `verify.log`, `logs.json`, copied application logs, installer output and any raw codesign/spctl/launch output).",
  );
  const markdown = `${lines.join("\n")}\n`;
  process.stdout.write(markdown);
  if (values["github-step-summary"] && process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown, { encoding: "utf8", flag: "a" });
  }
}

// ── generate-signing-key ──────────────────────────────────────────────────────────────────────

function commandGenerateSigningKey(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { "out-dir": { type: "string" } },
    allowPositionals: false,
  });
  if (!values["out-dir"]) fail("generate-signing-key requires --out-dir.");
  const dir = resolve(values["out-dir"]);
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, "tauri-updater-signing.key");
  const publicPath = `${keyPath}.pub`;
  rmSync(keyPath, { force: true });
  rmSync(publicPath, { force: true });
  const tauriCli = join(ROOT, "node_modules/@tauri-apps/cli/tauri.js");
  if (!existsSync(tauriCli)) fail(`Tauri CLI JavaScript entry not found: ${tauriCli} (run npm ci first).`);
  // The key is ephemeral and password-less on purpose: it only signs the packages built in this
  // verification run and is never used for a published release.
  const result = run(process.execPath, [tauriCli, "signer", "generate", "-w", keyPath, "--ci", "--force"], {
    timeout: 120_000,
  });
  if (result.status !== 0 || !existsSync(keyPath) || !existsSync(publicPath)) {
    fail(`tauri signer generate failed: ${result.output || result.error}`);
  }
  if (statSync(keyPath).size <= 0 || statSync(publicPath).size <= 0) {
    fail("tauri signer generate produced empty key files.");
  }
  const publicKey = readFileSync(publicPath, "utf8").trim();
  parseMinisignPublicKey(publicKey); // fail closed on an unexpected key format
  // Tauri's bundler reads the private key *content* from TAURI_SIGNING_PRIVATE_KEY (it does not
  // accept a path there: only `tauri signer sign` honours TAURI_SIGNING_PRIVATE_KEY_PATH). The
  // generated key file is a single base64 line, so it can be exported through GITHUB_ENV as-is.
  const privateKey = readFileSync(keyPath, "utf8").trim();
  if (!privateKey || /\r|\n/.test(privateKey)) {
    fail("the ephemeral updater private key is not a single-line base64 value");
  }
  if (process.env.GITHUB_ENV) {
    writeFileSync(
      process.env.GITHUB_ENV,
      [
        `TAURI_SIGNING_PRIVATE_KEY=${privateKey}`,
        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD=",
        `TAURI_VERIFY_PUBKEY_B64=${publicKey}`,
        "",
      ].join("\n"),
      { encoding: "utf8", flag: "a" },
    );
  }
  console.log(`Generated ephemeral updater signing key: ${keyPath}`);
  console.log(`Public key: ${publicPath} (exported TAURI_SIGNING_PRIVATE_KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD and TAURI_VERIFY_PUBKEY_B64 to GITHUB_ENV).`);
}

// ── macOS DMG lifecycle ───────────────────────────────────────────────────────────────────────

const MACOS_APP_NAME = "TauTerm";
const MACOS_APP_IDENTIFIER = "com.tauterm.desktop";
const MACOS_APPLICATIONS_APP = `/Applications/${MACOS_APP_NAME}.app`;

function macosUserDataDirs(home) {
  return [
    join(home, "Library/Application Support/com.tauterm.desktop"),
    join(home, "Library/Application Support/TauTerm"),
    join(home, "Library/Application Support/com.TauTerm.TauTerm"),
    join(home, "Library/Caches/com.tauterm.desktop"),
    join(home, "Library/WebKit/com.tauterm.desktop"),
    join(home, "Library/Preferences/com.tauterm.desktop.plist"),
  ];
}

function safeRemoveUnderHome(path, home) {
  const resolved = resolve(path);
  const root = resolve(home) + sep;
  if (!resolved.startsWith(root)) {
    throw new Error(`Refusing to remove a path outside the runner home: ${resolved}`);
  }
  rmSync(resolved, { recursive: true, force: true });
}

function commandMacos(argv) {
  if (process.env.TAUTERM_PACKAGE_VERIFY !== "1" || process.env.GITHUB_ACTIONS !== "true") {
    fail(
      "Refusing to run the macOS install lifecycle outside a GitHub-hosted runner. " +
        "This command mounts a DMG, copies TauTerm.app into /Applications and deletes it again; " +
        "set TAUTERM_PACKAGE_VERIFY=1 only inside the hosted workflow.",
    );
  }
  const { values } = parseArgs({
    args: argv,
    options: {
      dmg: { type: "string" },
      "updater-archive": { type: "string" },
      version: { type: "string" },
      "evidence-dir": { type: "string" },
      "expected-signing": { type: "string", default: "unsigned" },
    },
    allowPositionals: false,
  });
  if (!values.dmg || !values["updater-archive"] || !values.version || !values["evidence-dir"]) {
    fail("macos requires --dmg, --updater-archive, --version and --evidence-dir.");
  }
  const expectedVersion = normalizeVersion(values.version);
  if (!expectedVersion) fail(`--version is not a release version: ${values.version}`);
  if (!["unsigned", "signed"].includes(values["expected-signing"])) {
    fail(`--expected-signing must be unsigned or signed, got ${values["expected-signing"]}`);
  }
  const home = process.env.HOME;
  if (!home) fail("HOME is not set.");
  const evidenceDir = resolve(values["evidence-dir"]);
  mkdirSync(evidenceDir, { recursive: true });
  const checks = [];
  const transcript = [];
  const details = {
    currentVersion: expectedVersion,
    expectedSigning: values["expected-signing"],
    dmg: resolve(values.dmg),
    updaterArchive: resolve(values["updater-archive"]),
  };

  function log(message) {
    transcript.push(message);
    console.log(message);
    writeFileSync(join(evidenceDir, "verify.log"), `${transcript.join("\n")}\n`, "utf8");
  }
  function record(status, name, detail = "") {
    checks.push({ status, name, detail });
    log(`${status.toUpperCase()} ${name}${detail ? ` — ${detail}` : ""}`);
  }
  function pass(name, detail = "") {
    record("pass", name, detail);
  }
  function info(name, detail = "") {
    record("info", name, detail);
  }
  function failCheck(name, detail = "") {
    record("fail", name, detail);
  }
  function verify(condition, name, detail = "") {
    if (condition) pass(name, detail);
    else failCheck(name, detail);
    return Boolean(condition);
  }
  class GateStop extends Error {}
  function require(condition, name, detail = "") {
    if (!verify(condition, name, detail)) throw new GateStop(name);
  }
  function evidenceFile(name, content) {
    writeFileSync(join(evidenceDir, name), content, "utf8");
  }
  function runEvidence(name, command, args, options = {}) {
    const result = run(command, args, options);
    evidenceFile(
      name,
      `$ ${result.command}\nexit=${result.status} signal=${result.signal ?? "none"} timedOut=${result.timedOut}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`,
    );
    return result;
  }

  let attachedMount = null;
  let tempRoot = null;
  let installedByThisRun = false;
  let launchedPid = null;
  const startedAt = new Date().toISOString();

  try {
    log(`TauTerm macOS package verification — version ${expectedVersion}, expected signing state "${values["expected-signing"]}".`);
    log(`Evidence directory: ${evidenceDir}`);

    // Baseline: the runner must not already contain an installation or TauTerm user data.
    require(!existsSync(MACOS_APPLICATIONS_APP), "baseline: /Applications/TauTerm.app is absent");
    for (const dir of macosUserDataDirs(home)) {
      if (existsSync(dir)) {
        info("baseline: removing pre-existing TauTerm user data", dir);
        safeRemoveUnderHome(dir, home);
      }
    }
    pass("baseline: TauTerm user data directories are absent");

    const dmgPath = resolve(values.dmg);
    const archivePath = resolve(values["updater-archive"]);
    require(existsSync(dmgPath) && statSync(dmgPath).size > 0, "DMG artifact exists and is non-empty", dmgPath);
    require(existsSync(archivePath) && statSync(archivePath).size > 0, "updater archive exists and is non-empty", archivePath);
    require(basename(dmgPath).includes(expectedVersion), "DMG file name carries the package version", basename(dmgPath));
    require(existsSync(`${archivePath}.sig`) && statSync(`${archivePath}.sig`).size > 0, "updater archive signature is present", `${basename(archivePath)}.sig`);

    tempRoot = mkdtempSync(join(tmpdir(), "tauterm-macos-verify-"));
    const mountDir = join(tempRoot, "mnt");
    const extractDir = join(tempRoot, "updater-extract");
    const probeDir = join(tempRoot, "probe");
    mkdirSync(mountDir);
    mkdirSync(extractDir);
    mkdirSync(probeDir);

    // 1. Mount the DMG.
    const attach = runEvidence("hdiutil-attach.txt", "hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath], { timeout: 180_000 });
    require(attach.status === 0 && !attach.timedOut, "DMG mounts read-only", `exit=${attach.status} ${attach.output.split("\n").at(-1) ?? ""}`);
    attachedMount = mountDir;
    const mountedApp = join(mountDir, `${MACOS_APP_NAME}.app`);
    require(existsSync(mountedApp) && statSync(mountedApp).isDirectory(), "DMG contains TauTerm.app", mountedApp);
    const applicationsLink = join(mountDir, "Applications");
    let applicationsLinkTarget = "missing";
    try {
      applicationsLinkTarget = lstatSync(applicationsLink).isSymbolicLink() ? readlinkSync(applicationsLink) : "<not a symlink>";
    } catch {
      applicationsLinkTarget = "missing";
    }
    require(
      applicationsLinkTarget === "/Applications",
      "DMG contains the /Applications drag-install symlink",
      `-> ${applicationsLinkTarget}`,
    );

    // 2. Real codesign / spctl checks, recorded raw and interpreted against the declared state.
    const codesignVerify = runEvidence("codesign-verify.txt", "codesign", ["--verify", "--deep", "--strict", "--verbose=2", mountedApp], { timeout: 120_000 });
    const codesignDisplay = runEvidence("codesign-display.txt", "codesign", ["-dv", "--verbose=4", mountedApp], { timeout: 60_000 });
    const spctlAssess = runEvidence("spctl-assess.txt", "spctl", ["-a", "-vvv", mountedApp], { timeout: 120_000 });
    details.signing = {
      expected: values["expected-signing"],
      codesignVerify: { exitCode: codesignVerify.status, timedOut: codesignVerify.timedOut, output: codesignVerify.output },
      codesignDisplay: { exitCode: codesignDisplay.status, output: codesignDisplay.output },
      spctlAssess: { exitCode: spctlAssess.status, timedOut: spctlAssess.timedOut, output: spctlAssess.output },
    };
    const firstLine = (text) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
    const hasDeveloperIdAuthority = /Authority=Developer ID Application/.test(codesignDisplay.output);
    const hasAdhocSignature = /Signature=adhoc/.test(codesignDisplay.output);
    if (values["expected-signing"] === "unsigned") {
      // Current release policy: the app is not signed or notarized. The gate must observe the real
      // rejection; a silently passing Developer ID check would mean the documented trust status is
      // stale. An ad-hoc signature (which macOS may apply to arm64 code) is recorded explicitly:
      // it is not a Developer ID signature and Gatekeeper still rejects it.
      verify(
        !hasDeveloperIdAuthority,
        "codesign -dv reports no Developer ID Application authority (unsigned tech preview)",
        hasDeveloperIdAuthority ? codesignDisplay.output.split(/\r?\n/).find((line) => /Authority=/.test(line)) ?? "" : "no Developer ID authority",
      );
      verify(
        spctlAssess.status !== 0 && !spctlAssess.timedOut,
        "spctl -a -vvv rejects the unsigned/notarized app (expected for current tech preview)",
        `exit=${spctlAssess.status}: ${firstLine(spctlAssess.output)}`,
      );
      if (codesignVerify.status === 0) {
        verify(
          hasAdhocSignature && !hasDeveloperIdAuthority,
          "codesign --verify accepts only an ad-hoc signature (still not Developer ID signed or notarized)",
          `exit=0, adhoc=${hasAdhocSignature}: ${firstLine(codesignDisplay.output)}`,
        );
      } else {
        verify(
          !codesignVerify.timedOut,
          "codesign --verify --deep --strict rejects the unsigned app (expected for current tech preview)",
          `exit=${codesignVerify.status}: ${firstLine(codesignVerify.output)}`,
        );
      }
    } else {
      verify(codesignVerify.status === 0, "codesign --verify --deep --strict accepts the app", `exit=${codesignVerify.status}: ${firstLine(codesignVerify.output)}`);
      verify(hasDeveloperIdAuthority, "codesign -dv reports a Developer ID Application authority", hasDeveloperIdAuthority ? "Developer ID Application" : "no Developer ID authority");
      verify(spctlAssess.status === 0, "spctl -a -vvv accepts the app", `exit=${spctlAssess.status}: ${firstLine(spctlAssess.output)}`);
    }

    // 3. Updater archive: contents, Info.plist identity and payload equality with the DMG app.
    const archiveListing = runEvidence("updater-archive-list.txt", "tar", ["-tzf", archivePath], { timeout: 180_000 });
    require(archiveListing.status === 0, "updater archive lists successfully", `exit=${archiveListing.status}`);
    const listing = archiveListing.stdout.replace(/\\/g, "/");
    for (const requiredEntry of [
      "TauTerm.app/Contents/MacOS/tauterm",
      "TauTerm.app/Contents/MacOS/tauterm-trdp-bridge",
      "TauTerm.app/Contents/Info.plist",
      "LICENSE-MIT",
      "LICENSE-APACHE",
      "THIRD_PARTY_LICENSES.md",
      "THIRD_PARTY_TCNOPEN_MPL-2.0.txt",
      "THIRD_PARTY_DEPENDENCY_LICENSES.txt",
    ]) {
      verify(listing.includes(requiredEntry), `updater archive contains ${requiredEntry}`);
    }
    const extract = runEvidence("updater-archive-extract.txt", "tar", ["-xzf", archivePath, "-C", extractDir], { timeout: 240_000 });
    require(extract.status === 0, "updater archive extracts", `exit=${extract.status}`);
    const updaterApp = join(extractDir, `${MACOS_APP_NAME}.app`);
    require(existsSync(updaterApp) && statSync(updaterApp).isDirectory(), "extracted updater archive contains TauTerm.app");
    const updaterPlist = join(updaterApp, "Contents/Info.plist");
    const plistRead = (key, source = updaterPlist) => run("plutil", ["-extract", key, "raw", "-o", "-", source], { timeout: 30_000 });
    const updaterShortVersion = plistRead("CFBundleShortVersionString");
    const updaterIdentifier = plistRead("CFBundleIdentifier");
    const updaterExecutable = plistRead("CFBundleExecutable");
    const updaterBundleVersion = plistRead("CFBundleVersion");
    details.updaterArchive = {
      bundlesShortVersion: updaterShortVersion.stdout.trim(),
      bundlesVersion: updaterBundleVersion.stdout.trim(),
      identifier: updaterIdentifier.stdout.trim(),
      executable: updaterExecutable.stdout.trim(),
    };
    verify(
      updaterShortVersion.status === 0 && versionsMatch(updaterShortVersion.stdout.trim(), expectedVersion),
      "updater archive Info.plist CFBundleShortVersionString matches the package version",
      `${updaterShortVersion.stdout.trim() || "<missing>"} vs ${expectedVersion}`,
    );
    verify(
      updaterIdentifier.status === 0 && updaterIdentifier.stdout.trim() === MACOS_APP_IDENTIFIER,
      "updater archive bundle identifier is com.tauterm.desktop",
      updaterIdentifier.stdout.trim(),
    );
    verify(
      updaterExecutable.status === 0 && updaterExecutable.stdout.trim() === "tauterm",
      "updater archive CFBundleExecutable is tauterm",
      updaterExecutable.stdout.trim(),
    );
    const updaterBinary = join(updaterApp, "Contents/MacOS/tauterm");
    require(existsSync(updaterBinary) && statSync(updaterBinary).size > 0, "updater archive contains the main executable", updaterBinary);
    const lipo = runEvidence("updater-lipo.txt", "lipo", ["-archs", updaterBinary], { timeout: 30_000 });
    verify(lipo.status === 0 && /\barm64\b/.test(lipo.stdout), "updater archive executable is an arm64 Mach-O binary", lipo.stdout.trim() || lipo.output);
    const fileOut = runEvidence("updater-file.txt", "file", [updaterBinary], { timeout: 30_000 });
    info("updater executable file(1)", fileOut.stdout.trim());
    const dmgBinary = join(mountedApp, "Contents/MacOS/tauterm");
    verify(
      existsSync(dmgBinary) && sha256File(dmgBinary) === sha256File(updaterBinary),
      "updater archive main executable is byte-identical to the DMG app executable",
    );
    const dmgPlist = join(mountedApp, "Contents/Info.plist");
    verify(
      existsSync(dmgPlist) && sha256File(dmgPlist) === sha256File(updaterPlist),
      "updater archive Info.plist is byte-identical to the DMG app Info.plist",
    );
    const dmgShortVersion = plistRead("CFBundleShortVersionString", dmgPlist);
    verify(
      dmgShortVersion.status === 0 && versionsMatch(dmgShortVersion.stdout.trim(), expectedVersion),
      "DMG app Info.plist CFBundleShortVersionString matches the package version",
      dmgShortVersion.stdout.trim(),
    );

    // 4. Drag-install (ditto preserves bundle structure) and launch under the GUI session.
    const ditto = runEvidence("install-ditto.txt", "ditto", [mountedApp, MACOS_APPLICATIONS_APP], { timeout: 180_000 });
    require(ditto.status === 0, "TauTerm.app copied to /Applications (drag-install equivalent)", `exit=${ditto.status}`);
    installedByThisRun = true;
    require(existsSync(join(MACOS_APPLICATIONS_APP, "Contents/MacOS/tauterm")), "installed /Applications/TauTerm.app contains its executable");

    const launchEpoch = Date.now();
    const open = runEvidence("launch-open.txt", "open", ["-n", MACOS_APPLICATIONS_APP], { timeout: 60_000 });
    require(open.status === 0, "open launches /Applications/TauTerm.app", `exit=${open.status}: ${firstLine(open.output)}`);

    const pgrepPattern = `${MACOS_APPLICATIONS_APP}/Contents/MacOS/tauterm`;
    const findPids = () => {
      const output = run("pgrep", ["-f", pgrepPattern], { timeout: 15_000 });
      return output.stdout
        .split(/\s+/)
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0);
    };
    const pidDeadline = Date.now() + 45_000;
    let pids = [];
    while (Date.now() < pidDeadline) {
      pids = findPids();
      if (pids.length > 0) break;
      sleep(500);
    }
    require(pids.length > 0, "launched TauTerm process is alive", pids.length ? `pid=${pids.join(",")}` : "no matching process after 45s");
    launchedPid = pids[0];
    details.launch = { pid: launchedPid, launchEpoch };

    // Window check is best-effort on the hosted macOS GUI session: CoreGraphics window enumeration
    // needs a WindowServer session, which hosted runners provide; if it is unavailable the raw
    // evidence says so instead of pretending the window was observed.
    const probeSource = join(ROOT, "scripts/lib/macos-window-probe.swift");
    let windowResult = { available: false, reason: "probe not run", windows: [] };
    if (!existsSync(probeSource)) {
      windowResult.reason = `probe source missing: ${probeSource}`;
    } else {
      const probeBin = join(probeDir, "window-probe");
      const compile = run("swiftc", ["-O", probeSource, "-o", probeBin], { timeout: 180_000 });
      if (compile.status !== 0 || !existsSync(probeBin)) {
        windowResult.reason = `swiftc failed (exit=${compile.status}): ${compile.output.slice(0, 400)}`;
      } else {
        const windowDeadline = Date.now() + 45_000;
        let lastProbe = null;
        while (Date.now() < windowDeadline) {
          const probe = run(probeBin, [MACOS_APP_NAME], { timeout: 20_000 });
          let parsed = null;
          try {
            parsed = JSON.parse(probe.stdout.trim());
          } catch {
            parsed = null;
          }
          if (probe.status === 0 && parsed?.windowServerAvailable === true) {
            lastProbe = parsed;
            const visible = (parsed.windows ?? []).filter(
              (win) => win.layer === 0 && Number(win.width) >= 800 && Number(win.height) >= 600,
            );
            if (visible.length > 0) {
              windowResult = { available: true, reason: "observed", windows: visible };
              break;
            }
            windowResult = { available: true, reason: "no qualifying main window yet", windows: [] };
          } else {
            windowResult = {
              available: false,
              reason: parsed?.error ?? `probe exit=${probe.status} signal=${probe.signal ?? "none"}: ${probe.output.slice(0, 300)}`,
              windows: [],
            };
            break;
          }
          sleep(1500);
        }
        if (lastProbe) details.windowProbe = lastProbe;
      }
    }
    details.window = windowResult;
    evidenceFile("window-probe.json", `${JSON.stringify(windowResult, null, 2)}\n`);
    if (windowResult.available) {
      verify(
        windowResult.windows.length > 0,
        "TauTerm main window is visible on the runner's WindowServer session",
        windowResult.windows.length
          ? windowResult.windows.map((win) => `${Math.round(win.width)}x${Math.round(win.height)} layer=${win.layer}`).join(", ")
          : windowResult.reason,
      );
    } else {
      info("macOS main-window enumeration unavailable in this runner session", windowResult.reason);
    }

    // 5. Startup log evidence: banner version, crash/fatal/panic markers, crash artifacts.
    const logDirs = [
      join(home, "Library/Application Support/com.tauterm.desktop/logs"),
      join(MACOS_APPLICATIONS_APP, "Contents/MacOS/logs"),
    ];
    const logEvidence = verifyLogsCore({
      expectedVersion,
      logDirs,
      crashDir: join(home, "Library/Application Support/TauTerm/crash"),
      newerThan: launchEpoch,
      waitSeconds: 45,
      settleSeconds: 3,
      requireStartup: true,
      requireCrashDir: true,
    });
    writeJson(join(evidenceDir, "logs.json"), logEvidence);
    verify(
      logEvidence.ok,
      "application logs show the expected startup banner and no crash/fatal/panic evidence",
      logEvidence.ok
        ? `banner=${logEvidence.banners.map((banner) => banner.version).join(",")}, files=${logEvidence.logFiles.length}, errorLines=${logEvidence.errorCount}, warnLines=${logEvidence.warnCount}`
        : logEvidence.failures.join("; "),
    );
    if (logEvidence.findings.length > 0) {
      for (const finding of logEvidence.findings) {
        log(`  log problem ${finding.file}:${finding.line} [${finding.kind}] ${finding.text}`);
      }
    }
    for (const file of logEvidence.capturedLogFiles) {
      copyFileSync(file.path, join(evidenceDir, `app-${file.name}`));
    }
    verify(findPids().length > 0, "TauTerm process is still alive after startup verification", `pid=${launchedPid}`);

    // 6. Quit the app and verify it exits cleanly.
    const quit = run("osascript", ["-e", 'with timeout of 15 seconds', "-e", `tell application id "${MACOS_APP_IDENTIFIER}" to quit`, "-e", "end timeout"], { timeout: 30_000 });
    evidenceFile("quit-osascript.txt", `$ ${quit.command}\nexit=${quit.status}\n${quit.stdout}${quit.stderr}\n`);
    let exited = false;
    const exitDeadline = Date.now() + 25_000;
    while (Date.now() < exitDeadline) {
      if (findPids().length === 0) {
        exited = true;
        break;
      }
      sleep(500);
    }
    if (!exited && launchedPid) {
      run("kill", ["-TERM", String(launchedPid)], { timeout: 10_000 });
      const termDeadline = Date.now() + 15_000;
      while (Date.now() < termDeadline) {
        if (findPids().length === 0) {
          exited = true;
          break;
        }
        sleep(500);
      }
    }
    if (!exited) {
      run("kill", ["-KILL", ...pids.map(String)], { timeout: 10_000 });
    }
    verify(exited, "TauTerm quits and its process exits", exited ? "exited after Apple-event quit" : "process still alive after quit and SIGTERM");
    launchedPid = null;

    // 7. macOS has no uninstaller: removing TauTerm.app is the uninstall. User data is expected
    // to remain (standard drag-install behaviour); the harness records that, then removes only
    // the TauTerm-owned directories it created so the runner is left clean.
    require(resolve(MACOS_APPLICATIONS_APP).startsWith("/Applications/"), "refusing to remove an app outside /Applications");
    rmSync(MACOS_APPLICATIONS_APP, { recursive: true, force: true });
    verify(!existsSync(MACOS_APPLICATIONS_APP), "removing /Applications/TauTerm.app removes the installation");
    const retained = macosUserDataDirs(home).filter((dir) => existsSync(dir));
    details.retainedUserData = retained;
    info("macOS has no uninstaller; user data directories are retained after removing TauTerm.app", retained.join(", ") || "<none>");
    verify(retained.length > 0, "launch created TauTerm user data directories that macOS retains");
    for (const dir of retained) safeRemoveUnderHome(dir, home);
    verify(macosUserDataDirs(home).every((dir) => !existsSync(dir)), "harness cleanup removed TauTerm user data directories");
  } catch (error) {
    if (!(error instanceof GateStop)) {
      failCheck("unexpected verifier error", String(error?.message ?? error));
    }
  } finally {
    if (launchedPid) {
      try {
        run("kill", ["-KILL", String(launchedPid)], { timeout: 10_000 });
      } catch {
        /* best-effort cleanup; the failure was already recorded */
      }
    }
    if (attachedMount) {
      const detach = run("hdiutil", ["detach", attachedMount], { timeout: 120_000 });
      if (detach.status !== 0) {
        run("hdiutil", ["detach", "-force", attachedMount], { timeout: 120_000 });
      }
      evidenceFile("hdiutil-detach.txt", `$ ${detach.command}\nexit=${detach.status}\n${detach.output}\n`);
    }
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    if (installedByThisRun && existsSync(MACOS_APPLICATIONS_APP)) {
      rmSync(MACOS_APPLICATIONS_APP, { recursive: true, force: true });
    }
    if (tempRoot && existsSync(tempRoot)) rmSync(tempRoot, { recursive: true, force: true });

    const summary = buildSummary({ platform: "macos", checks, details });
    summary.startedAt = startedAt;
    summary.finishedAt = new Date().toISOString();
    writeJson(join(evidenceDir, "summary.json"), summary);
    writeFileSync(join(evidenceDir, "verify.log"), `${transcript.join("\n")}\n`, "utf8");
    log(
      `macOS package verification ${summary.ok ? "PASSED" : "FAILED"}: ${summary.totals.pass} pass, ${summary.totals.fail} fail, ${summary.totals.info} info.`,
    );
    process.exitCode = summary.ok ? 0 : 1;
  }
}

// ── Dispatch ──────────────────────────────────────────────────────────────────────────────────

const COMMANDS = {
  "resolve-baseline": commandResolveBaseline,
  "verify-checksums": commandVerifyChecksums,
  "verify-artifacts": commandVerifyArtifacts,
  "verify-logs": commandVerifyLogs,
  summarize: commandSummarize,
  "step-summary": commandStepSummary,
  "generate-signing-key": commandGenerateSigningKey,
  macos: commandMacos,
};

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(`Usage: node scripts/verify-installed-package.mjs <${Object.keys(COMMANDS).join("|")}> [options]`);
    if (!command) process.exitCode = 2;
    return;
  }
  const handler = COMMANDS[command];
  if (!handler) fail(`Unknown subcommand ${JSON.stringify(command)}. Expected one of: ${Object.keys(COMMANDS).join(", ")}`);
  try {
    handler(rest);
  } catch (error) {
    fail(String(error?.message ?? error));
  }
}

main();
