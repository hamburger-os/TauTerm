// Self-tests for package-level install/upgrade verification logic.
//
// Everything here runs locally without installing anything: pure parsing/selection rules,
// pure-Node minisign verification (including a fixed signature produced by the real Tauri CLI),
// and the CLI subcommands exercised against temporary fixture directories. GPU/OS lifecycle
// checks live in verify-installed-package.ps1 / .sh / .mjs macos and only run on hosted runners.

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSummary,
  compareVersions,
  evaluateLogEvidence,
  findLogProblems,
  isCrashArtifactName,
  normalizeVersion,
  parseChecksTsv,
  parseReleaseTag,
  parseSha256Sums,
  parseStartupBanners,
  pickReleaseAsset,
  selectPreviousRelease,
  selectUpdaterTargets,
  verifyChecksums,
  versionsMatch,
} from "./lib/package-verification.js";
import {
  minisignPublicKeyLine,
  parseMinisignPublicKey,
  parseTauriSignature,
  verifyMinisignArtifact,
} from "./lib/minisign-verify.js";

const CLI = fileURLToPath(new URL("./verify-installed-package.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tauterm-package-verification-"));
let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`not ok - ${name}\n${error?.stack ?? error}`);
  }
}

function runCli(args, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function tempDir(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// ── Version parsing / comparison ─────────────────────────────────────────────────────────────

test("versionsMatch accepts exact, v-prefixed and four-part Windows forms only", () => {
  assert.equal(versionsMatch("0.6.16", "0.6.16"), true);
  assert.equal(versionsMatch("v0.6.16", "0.6.16"), true);
  assert.equal(versionsMatch("0.6.16.0", "0.6.16"), true);
  assert.equal(versionsMatch(" 0.6.16 ", "0.6.16"), true);
  assert.equal(versionsMatch("0.6.16.4", "0.6.16"), false);
  assert.equal(versionsMatch("0.6.17", "0.6.16"), false);
  assert.equal(versionsMatch("0.6.160", "0.6.16"), false);
  assert.equal(versionsMatch("TauTerm 0.6.16", "0.6.16"), false);
  assert.equal(versionsMatch("", "0.6.16"), false);
  assert.equal(versionsMatch("0.6.16-rc.1", "0.6.16"), false);
  assert.equal(versionsMatch("0.6.16", "0.6.16-rc.1"), false);
  assert.equal(versionsMatch("0.6.16-rc.1", "0.6.16-rc.1"), true);
  assert.equal(versionsMatch("0.6.16-alpha.2", "0.6.16-alpha.1"), false);
});

test("compareVersions orders numeric parts and prereleases", () => {
  assert.equal(compareVersions("0.6.15", "0.6.16"), -1);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("0.6.16", "0.6.16"), 0);
  assert.equal(compareVersions("0.6.16.0", "0.6.16"), 0);
  assert.equal(compareVersions("0.6.16-rc.1", "0.6.16"), -1);
  assert.equal(compareVersions("0.6.16-alpha.2", "0.6.16-alpha.10"), -1);
  assert.equal(compareVersions("0.6.16-alpha.9", "0.6.16-beta.1"), -1);
  assert.equal(compareVersions("0.6.16-beta.9", "0.6.16-rc.1"), -1);
  assert.throws(() => compareVersions("bogus", "0.6.16"), /invalid versions/i);
});

test("release tags parse strictly", () => {
  assert.equal(parseReleaseTag("v0.6.16"), "0.6.16");
  assert.equal(parseReleaseTag("v0.7.0-rc.1"), "0.7.0-rc.1");
  assert.equal(parseReleaseTag("0.6.16"), null);
  assert.equal(parseReleaseTag("v0.6"), null);
  assert.equal(parseReleaseTag("v0.6.16-rc1"), null);
  assert.equal(normalizeVersion("v0.6.16"), "0.6.16");
  assert.equal(normalizeVersion("0.6.16.0"), null);
  assert.equal(normalizeVersion("latest"), null);
});

// ── Release selection / release assets ───────────────────────────────────────────────────────

const asset = (name) => ({ name, browser_download_url: `https://example.invalid/${name}` });
const baselineRelease = (tag, extraAssets = []) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: [
    asset(`TauTerm_${tag.slice(1)}_x64-setup.exe`),
    asset(`TauTerm_${tag.slice(1)}_amd64.deb`),
    asset(`TauTerm-${tag.slice(1)}-1.x86_64.rpm`),
    asset("SHA256SUMS"),
    ...extraAssets,
  ],
});

test("selectPreviousRelease picks the newest published stable release older than current", () => {
  const releases = [
    { tag_name: "v0.7.0-rc.1", draft: false, prerelease: true, assets: [] },
    { tag_name: "v0.6.18", draft: true, prerelease: false, assets: [] },
    baselineRelease("v0.6.17"),
    baselineRelease("v0.6.16"), // same as current -> not an upgrade baseline
    baselineRelease("v0.6.15"),
    baselineRelease("v0.6.14"),
    { tag_name: "nightly", draft: false, prerelease: false, assets: [] },
  ];
  const selected = selectPreviousRelease(releases, "0.6.16", {
    requiredSuffixes: ["_x64-setup.exe", ".deb", ".rpm"],
  });
  assert.equal(selected.tag, "v0.6.15");
  assert.equal(selected.version, "0.6.15");
  assert.equal(selected.release.tag_name, "v0.6.15");
});

test("selectPreviousRelease skips a release missing a required platform asset", () => {
  const incomplete = baselineRelease("v0.6.15");
  incomplete.assets = incomplete.assets.filter((entry) => !entry.name.endsWith(".rpm"));
  const selected = selectPreviousRelease([incomplete, baselineRelease("v0.6.14")], "0.6.16", {
    requiredSuffixes: ["_x64-setup.exe", ".deb", ".rpm"],
  });
  assert.equal(selected.tag, "v0.6.14");
});

test("selectPreviousRelease fails closed when no usable baseline exists", () => {
  assert.throws(
    () => selectPreviousRelease([baselineRelease("v0.6.16"), { tag_name: "v0.6.17", draft: false, prerelease: false, assets: [] }], "0.6.16", {
      requiredSuffixes: ["_x64-setup.exe"],
    }),
    /No published stable release older than 0\.6\.16/,
  );
  assert.throws(
    () => selectPreviousRelease([{ tag_name: "v0.6.15", draft: false, prerelease: true, assets: [] }], "0.6.16"),
    /No published stable release older than 0\.6\.16/,
  );
  assert.throws(() => selectPreviousRelease({}, "0.6.16"), /not an array/);
  assert.throws(() => selectPreviousRelease([], "latest"), /not a release version/);
});

test("pickReleaseAsset requires exactly one matching asset", () => {
  const release = { tag_name: "v0.6.15", assets: [asset("a.deb"), asset("b.deb"), asset("c.deb.sig")] };
  assert.equal(pickReleaseAsset(release, ".deb.sig").name, "c.deb.sig");
  assert.throws(() => pickReleaseAsset(release, ".deb"), /Expected exactly one asset ending with "\.deb"/);
  assert.throws(() => pickReleaseAsset(release, ".rpm"), /found 0/);
  assert.throws(() => pickReleaseAsset({ tag_name: "v0.6.15", assets: [] }, ".rpm"), /found 0/);
});

// ── SHA256SUMS ───────────────────────────────────────────────────────────────────────────────

test("parseSha256Sums and verifyChecksums accept matching files and reject tampering", () => {
  const alpha = Buffer.from("alpha installer bytes");
  const beta = Buffer.from("beta installer bytes");
  const manifest = `${sha256(alpha)}  TauTerm_0.6.16_x64-setup.exe\n${sha256(beta)} *TauTerm_0.6.16_amd64.deb\n`;
  const entries = parseSha256Sums(manifest);
  assert.equal(entries.size, 2);
  assert.equal(entries.get("TauTerm_0.6.16_amd64.deb"), sha256(beta));

  const good = verifyChecksums(manifest, [
    { name: "TauTerm_0.6.16_x64-setup.exe", sha256: sha256(alpha) },
    { name: "TauTerm_0.6.16_amd64.deb", sha256: sha256(beta) },
  ]);
  assert.equal(good.ok, true);
  assert.equal(good.results.every((entry) => entry.ok), true);

  const tampered = verifyChecksums(manifest, [{ name: "TauTerm_0.6.16_x64-setup.exe", sha256: sha256(Buffer.from("evil")) }]);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.results[0].expected, sha256(alpha));

  const unlisted = verifyChecksums(manifest, [{ name: "unknown.bin", sha256: "0".repeat(64) }]);
  assert.equal(unlisted.ok, false);
  assert.equal(unlisted.results[0].expected, null);
});

test("parseSha256Sums rejects malformed, duplicate and unsafe entries", () => {
  assert.throws(() => parseSha256Sums("not-a-hash  TauTerm.exe\n"), /malformed/);
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  ../escape.exe\n`), /unsafe file name/);
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  dup.exe\n${"b".repeat(64)}  dup.exe\n`), /more than once/);
  assert.equal(parseSha256Sums("").size, 0);
});

// ── Application log evidence ─────────────────────────────────────────────────────────────────

const CLEAN_LOG = [
  "[2026-12-15T08:00:00.000+08:00] [INFO] [src/lib.rs:299] TauTerm v0.6.16 已启动",
  "[2026-12-15T08:00:00.000+08:00] [INFO] [src/lib.rs:300] 日志目录: \"/home/runner/.local/share/com.tauterm.desktop/logs\"",
  "[2026-12-15T08:00:01.000+08:00] [WARN] [src/virtual_port/manager.rs:570] setupc list failed: not installed",
  "[2026-12-15T08:00:02.000+08:00] [ERROR] [src/main.rs:1] frontend_runtime_error source=updater.check | context=manual=false; attempt=1",
  "",
].join("\n");

test("parseStartupBanners extracts TauTerm's own version banner", () => {
  const banners = parseStartupBanners(CLEAN_LOG);
  assert.equal(banners.length, 1);
  assert.equal(banners[0].version, "0.6.16");
  assert.equal(banners[0].line, 1);
  const two = parseStartupBanners("TauTerm v0.6.15 已启动\nnoise\nTauTerm v0.6.16 已启动\n");
  assert.deepEqual(two.map((entry) => entry.version), ["0.6.15", "0.6.16"]);
});

test("findLogProblems fails on panic/fatal markers but only records plain ERROR lines", () => {
  const clean = findLogProblems(CLEAN_LOG);
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.errorLines.length, 1);
  assert.equal(clean.warnCount, 1);

  const cases = [
    ["thread 'main' panicked at src/lib.rs:10:5:", "rust-panic"],
    ["[2026-12-15T08:00:00.000+08:00] [INFO] [src/lib.rs:1] thread 'session-1' panicked at src/x.rs:1:1", "rust-panic"],
    ["[2026-12-15T08:00:00.000+08:00] [ERROR] [src/transfer/bridge.rs:478] Bridge {name} thread panic: boom", "rust-panic"],
    ["fatal runtime error: failed to initiate panic, error 5", "fatal-runtime"],
    ["[2026-12-15T08:00:00.000+08:00] [FATAL] [src/lib.rs:1] unrecoverable", "fatal-level"],
    ["[2026-12-15T08:00:00.000+08:00] [ERROR] [src/runtime_health.rs:97] TauTerm failed to start.", "startup-fatal"],
    ["[2026-12-15T08:00:00.000+08:00] [ERROR] [src/crash.rs:1] STATUS_ACCESS_VIOLATION at 0x0", "native-fault"],
  ];
  for (const [line, kind] of cases) {
    const result = findLogProblems(`${line}\n`);
    assert.equal(result.findings.length, 1, `expected one finding for: ${line}`);
    assert.equal(result.findings[0].kind, kind, line);
  }
  assert.equal(findLogProblems("panic-free startup complete\n").findings.length, 0);
});

test("isCrashArtifactName recognises panic reports, dumps and startup-fatal reports", () => {
  assert.equal(isCrashArtifactName("TauTerm_20261215_080000_000_panic_p4242.txt"), true);
  assert.equal(isCrashArtifactName("TauTerm_20261215_080000_000_native_p4242.dmp"), true);
  assert.equal(isCrashArtifactName("startup-fatal.txt"), true);
  assert.equal(isCrashArtifactName("readme.txt"), false);
  assert.equal(isCrashArtifactName("notes.dmp.txt"), false);
});

const logFile = (text, name = "TauTerm_20261215_080000_000_system_p4242_000.log") => [{ name, text }];

test("evaluateLogEvidence accepts a clean launch, including informational ERROR lines", () => {
  const result = evaluateLogEvidence({
    logFiles: logFile(CLEAN_LOG),
    extraFiles: [{ name: "stderr.txt", text: "" }],
    crashFiles: [],
    expectedVersion: "0.6.16",
    crashDirExists: true,
  });
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.equal(result.banners.length, 1);
  assert.equal(result.errorCount, 1);
  assert.equal(result.warnCount, 1);
});

test("evaluateLogEvidence rejects version mismatch, missing banner, panic evidence and crash files", () => {
  const other = logFile(CLEAN_LOG.replace("v0.6.16", "v0.6.15"));
  assert.equal(evaluateLogEvidence({ logFiles: other, expectedVersion: "0.6.16", crashDirExists: true }).ok, false);

  const noBanner = logFile("just some log line\n");
  const missing = evaluateLogEvidence({ logFiles: noBanner, expectedVersion: "0.6.16", crashDirExists: true });
  assert.equal(missing.ok, false);
  assert.match(missing.failures.join("\n"), /no startup banner/);

  const panicExtra = evaluateLogEvidence({
    logFiles: logFile(CLEAN_LOG),
    extraFiles: [{ name: "stderr.txt", text: "thread 'main' panicked at src/lib.rs:1:1:\nboom\n" }],
    expectedVersion: "0.6.16",
    crashDirExists: true,
  });
  assert.equal(panicExtra.ok, false);
  assert.match(panicExtra.failures.join("\n"), /crash\/fatal\/panic markers/);

  const crash = evaluateLogEvidence({
    logFiles: logFile(CLEAN_LOG),
    crashFiles: ["TauTerm_20261215_080000_000_panic_p4242.txt"],
    expectedVersion: "0.6.16",
    crashDirExists: true,
  });
  assert.equal(crash.ok, false);
  assert.match(crash.failures.join("\n"), /crash\/fatal artifacts present/);

  const noCrashDir = evaluateLogEvidence({ logFiles: logFile(CLEAN_LOG), expectedVersion: "0.6.16", crashDirExists: false });
  assert.equal(noCrashDir.ok, false);
  assert.match(noCrashDir.failures.join("\n"), /crash-diagnostics directory was not created/);

  const noLogs = evaluateLogEvidence({ logFiles: [], expectedVersion: "0.6.16", crashDirExists: true });
  assert.equal(noLogs.ok, false);
  assert.match(noLogs.failures.join("\n"), /no TauTerm system log files/);
});

// ── Minisign verification ────────────────────────────────────────────────────────────────────

// Fixed vector produced by the real Tauri CLI (`tauri signer generate` + `tauri signer sign
// --app-version 0.6.16`) from an ephemeral key that was deleted after capturing this vector.
// It proves compatibility with Tauri's prehashed "ED" minisign format without needing the CLI here.
const TAURI_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDcwNDM0NTE4N0M5MjBBNDgKUldSSUNwSjhHRVZEY0lHVUhFNmlSMmF2Nm12YmVGM0lZdGJORHgwQ0NUUE9uSjcyZG5QY1ZtQzgK";
const TAURI_SIG =
  "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSSUNwSjhHRVZEY1BDcmI1TkdPV3JuMkZIbFlVY0k4dWh3cU1DVGovRmtvYUVGcW44dVJ5akJVUlhUQVpQZW1xSGo5R3FRUzRKV2dGeElsVHhSaGFnU25sNjZXYzBOSWdJPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3MjkyNjU2CWZpbGU6cGF5bG9hZC5iaW4JdmVyc2lvbjowLjYuMTYKaG5LM3lJc0RObkRMcUlob0lhMXNqb0RUUDIzZjY3NGJKK204OFRCRFNIUExZcE1PczVOdjJDUSswRUxiT3FwN3F0RGFxM3RkZ1BwT04ralF3V2VBQXc9PQo=";
const TAURI_PAYLOAD = "hello tauterm package verification";

test("real Tauri CLI signature verifies with the pure-Node minisign implementation", () => {
  const key = parseMinisignPublicKey(TAURI_PUBKEY);
  assert.equal(key.algorithm, "Ed");
  assert.equal(key.keyId, "480a927c18454370");
  assert.equal(key.raw.length, 42);
  assert.equal(minisignPublicKeyLine(TAURI_PUBKEY), key.raw.toString("base64"));
  assert.equal(parseMinisignPublicKey(key.raw.toString("base64")).keyId, key.keyId);

  const parsed = parseTauriSignature(TAURI_SIG, "payload.bin.sig");
  assert.equal(parsed.algorithm, "ED");
  assert.equal(parsed.keyId, key.keyId);
  assert.match(parsed.trustedComment, /file:payload\.bin/);
  assert.match(parsed.trustedComment, /version:0\.6\.16/);

  const verified = verifyMinisignArtifact({ publicKey: TAURI_PUBKEY, signature: TAURI_SIG, data: Buffer.from(TAURI_PAYLOAD) });
  assert.equal(verified.ok, true);
  assert.equal(verified.algorithm, "ED");
  assert.equal(verified.keyIdMatches, true);
  assert.equal(verified.dataSignatureValid, true);
  assert.equal(verified.commentSignatureValid, true);
});

test("tampered payload or trusted comment is rejected", () => {
  const tamperedPayload = verifyMinisignArtifact({
    publicKey: TAURI_PUBKEY,
    signature: TAURI_SIG,
    data: Buffer.from(`${TAURI_PAYLOAD}!`),
  });
  assert.equal(tamperedPayload.ok, false);
  assert.equal(tamperedPayload.dataSignatureValid, false);
  assert.equal(tamperedPayload.commentSignatureValid, true);

  const decoded = Buffer.from(TAURI_SIG, "base64").toString("utf8");
  assert.match(decoded, /version:0\.6\.16/);
  const tamperedComment = Buffer.from(decoded.replace("version:0.6.16", "version:0.6.17"), "utf8").toString("base64");
  const commentResult = verifyMinisignArtifact({
    publicKey: TAURI_PUBKEY,
    signature: tamperedComment,
    data: Buffer.from(TAURI_PAYLOAD),
  });
  assert.equal(commentResult.ok, false);
  assert.equal(commentResult.dataSignatureValid, true);
  assert.equal(commentResult.commentSignatureValid, false);
});

// ── Node-generated minisign round trips (legacy "Ed" and prehashed "ED") ─────────────────────

function newEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return { privateKey, rawPublicKey: spki.subarray(spki.length - 32), keyId: "0123456789abcdef" };
}

function encodePublicKeyBox(rawPublicKey, keyId) {
  const raw = Buffer.concat([Buffer.from("Ed", "latin1"), Buffer.from(keyId, "hex"), rawPublicKey]);
  return Buffer.from(
    `untrusted comment: minisign public key: ${keyId.toUpperCase()}\n${raw.toString("base64")}\n`,
    "utf8",
  ).toString("base64");
}

function encodeSignatureBox({ algorithm, keyId, privateKey, payload, trustedComment, untrustedComment = "untrusted comment: signature from test key" }) {
  const digest = algorithm === "ED" ? createHash("blake2b512").update(payload).digest() : payload;
  const signature = sign(null, digest, privateKey);
  const packet = Buffer.concat([Buffer.from(algorithm, "latin1"), Buffer.from(keyId, "hex"), signature]);
  const globalSignature = sign(null, Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]), privateKey);
  return Buffer.from(
    `${untrustedComment}\n${packet.toString("base64")}\ntrusted comment: ${trustedComment}\n${globalSignature.toString("base64")}\n`,
    "utf8",
  ).toString("base64");
}

test("Node-generated minisign signatures round-trip for both ED and legacy Ed algorithms", () => {
  const keys = newEd25519();
  const payload = Buffer.from("updater artifact bytes \u0000\u0001\u0002");
  const publicKey = encodePublicKeyBox(keys.rawPublicKey, keys.keyId);
  for (const algorithm of ["ED", "Ed"]) {
    const trustedComment = `timestamp:1797292656\tfile:TauTerm_0.6.16_x64-setup.exe\tversion:0.6.16`;
    const signature = encodeSignatureBox({
      algorithm,
      keyId: keys.keyId,
      privateKey: keys.privateKey,
      payload,
      trustedComment,
    });
    const verified = verifyMinisignArtifact({ publicKey, signature, data: payload });
    assert.equal(verified.ok, true, algorithm);
    assert.equal(verified.algorithm, algorithm);
    assert.equal(verified.trustedComment, trustedComment);
    assert.equal(verified.dataSignatureValid, true);
    assert.equal(verified.commentSignatureValid, true);
  }
});

test("a signature from a different key id is rejected", () => {
  const keys = newEd25519();
  const payload = Buffer.from("other payload");
  const publicKey = encodePublicKeyBox(keys.rawPublicKey, "ffffffffffffffff");
  const signature = encodeSignatureBox({
    algorithm: "ED",
    keyId: keys.keyId,
    privateKey: keys.privateKey,
    payload,
    trustedComment: "file:x version:0.6.16",
  });
  const verified = verifyMinisignArtifact({ publicKey, signature, data: payload });
  assert.equal(verified.ok, false);
  assert.equal(verified.keyIdMatches, false);
  assert.equal(verified.dataSignatureValid, false);
});

test("malformed minisign inputs are rejected explicitly", () => {
  assert.throws(() => parseMinisignPublicKey(""), /empty/);
  assert.throws(() => parseMinisignPublicKey("not base64!"), /not a Tauri\/minisign public key box/);
  assert.throws(() => parseTauriSignature("not base64!", "x.sig"), /not valid base64/);
  assert.throws(() => parseTauriSignature(Buffer.from("hello").toString("base64"), "x.sig"), /minisign signature box/);
});

// ── Updater target catalog + check transcript ────────────────────────────────────────────────

test("selectUpdaterTargets maps platforms to the published updater catalog", () => {
  const catalog = JSON.parse(readFileSync(join(ROOT, "src-tauri/updater-targets.json"), "utf8"));
  const windows = selectUpdaterTargets(catalog, "windows");
  assert.deepEqual(windows.map((entry) => entry.suffix), ["_x64-setup.exe"]);
  assert.deepEqual(selectUpdaterTargets(catalog, "linux").map((entry) => entry.suffix).sort(), [".rpm", "_amd64.AppImage", "_amd64.deb"].sort());
  assert.deepEqual(selectUpdaterTargets(catalog, "macos-arm").map((entry) => entry.suffix), [".app.tar.gz"]);
  assert.throws(() => selectUpdaterTargets(catalog, "solaris"), /Unknown package verification platform/);
  assert.throws(() => selectUpdaterTargets([], "windows"), /No updater targets/);
});

test("parseChecksTsv and buildSummary preserve pass/fail/info transcript rows", () => {
  const parsed = parseChecksTsv("pass\tone\tdetail one\nfail\ttwo\tdetail two\ninfo\tthree\n");
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.totals, { pass: 1, fail: 1, info: 1 });
  assert.deepEqual(parsed.failures, ["two: detail two"]);
  const summary = buildSummary({ platform: "linux", checks: parsed.checks });
  assert.equal(summary.ok, false);
  assert.equal(summary.platform, "linux");
  assert.equal(summary.totals.fail, 1);
  assert.equal(buildSummary({ platform: "windows", checks: [{ status: "pass", name: "x", detail: "" }] }).ok, true);
  assert.throws(() => parseChecksTsv("bogus\tname\tdetail\n"), /invalid status/);
  assert.equal(parseChecksTsv("").ok, true);
});

// ── CLI: verify-checksums ────────────────────────────────────────────────────────────────────

test("CLI verify-checksums passes on matching files and fails on a tampered download", () => {
  const dir = tempDir("checksums");
  const setup = Buffer.from("current setup exe");
  const deb = Buffer.from("current deb");
  writeFileSync(join(dir, "TauTerm_0.6.16_x64-setup.exe"), setup);
  writeFileSync(join(dir, "TauTerm_0.6.16_amd64.deb"), deb);
  writeFileSync(
    join(dir, "SHA256SUMS"),
    `${sha256(setup)}  TauTerm_0.6.16_x64-setup.exe\n${sha256(deb)}  TauTerm_0.6.16_amd64.deb\n`,
  );
  const ok = runCli([
    "verify-checksums", "--dir", dir, "--manifest", join(dir, "SHA256SUMS"),
    "--require", "TauTerm_0.6.16_x64-setup.exe", "--require", "TauTerm_0.6.16_amd64.deb",
    "--json-out", join(dir, "out.json"),
  ]);
  assert.equal(ok.status, 0, ok.output);
  const result = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.ignoredUnlistedFiles, ["SHA256SUMS"]);

  writeFileSync(join(dir, "TauTerm_0.6.16_x64-setup.exe"), Buffer.from("tampered"));
  const bad = runCli(["verify-checksums", "--dir", dir, "--manifest", join(dir, "SHA256SUMS"), "--require", "TauTerm_0.6.16_x64-setup.exe"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.output, /do not match the published SHA256SUMS/);

  const missing = runCli(["verify-checksums", "--dir", dir, "--manifest", join(dir, "SHA256SUMS"), "--require", "not-there.deb"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /Required baseline file\(s\) missing/);
});

// ── CLI: verify-artifacts ────────────────────────────────────────────────────────────────────

test("CLI verify-artifacts verifies a signed artifact against the ephemeral public key", () => {
  const dir = tempDir("artifacts");
  const keys = newEd25519();
  const artifactName = "TauTerm_0.6.16_x64-setup.exe";
  const artifactBytes = Buffer.from("installer payload for signature test");
  writeFileSync(join(dir, "public-key.pub"), encodePublicKeyBox(keys.rawPublicKey, keys.keyId));
  writeFileSync(join(dir, artifactName), artifactBytes);
  const trustedComment = `timestamp:1797292656\tfile:${artifactName}\tversion:0.6.16`;
  writeFileSync(
    join(dir, `${artifactName}.sig`),
    encodeSignatureBox({ algorithm: "ED", keyId: keys.keyId, privateKey: keys.privateKey, payload: artifactBytes, trustedComment }),
  );
  const artifactArgs = (version, outName) => [
    "verify-artifacts", "--dir", dir, "--platform", "windows", "--version", version,
    "--public-key-file", join(dir, "public-key.pub"), "--json-out", join(dir, outName),
  ];
  const ok = runCli(artifactArgs("0.6.16", "out.json"));
  assert.equal(ok.status, 0, ok.output);
  const result = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
  assert.equal(result.ok, true);
  assert.equal(result.checks[0].ok, true);
  assert.equal(result.checks[0].dataSignatureValid, true);
  assert.equal(result.checks[0].commentSignatureValid, true);
  assert.equal(result.checks[0].signedFile, artifactName);

  // Wrong expected version: the trusted comment no longer matches the package version.
  const wrongVersion = runCli(artifactArgs("0.6.17", "out-version.json"));
  assert.notEqual(wrongVersion.status, 0);
  assert.match(wrongVersion.output, /Updater artifact verification failed/);

  // Tampered artifact bytes.
  writeFileSync(join(dir, artifactName), Buffer.from("tampered installer payload"));
  const tampered = runCli(artifactArgs("0.6.16", "out-tampered.json"));
  assert.notEqual(tampered.status, 0);
  const tamperedResult = JSON.parse(readFileSync(join(dir, "out-tampered.json"), "utf8"));
  assert.equal(tamperedResult.checks[0].dataSignatureValid, false);

  // Missing signature for a catalogued target.
  rmSync(join(dir, `${artifactName}.sig`));
  const unsigned = runCli(artifactArgs("0.6.16", "out-unsigned.json"));
  assert.notEqual(unsigned.status, 0);
  assert.match(unsigned.output, /missing or empty \.sig/);
});

// ── CLI: verify-logs ─────────────────────────────────────────────────────────────────────────

test("CLI verify-logs waits for the startup banner, filters older segments and fails closed", () => {
  const dir = tempDir("logs");
  const logDir = join(dir, "logs");
  const crashDir = join(dir, "crash");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(crashDir, { recursive: true });
  const oldName = "TauTerm_20261214_080000_000_system_p1111_000.log";
  const newName = "TauTerm_20261215_080000_000_system_p2222_000.log";
  writeFileSync(join(logDir, oldName), "[2026-12-14T08:00:00.000+08:00] [INFO] [src/lib.rs:299] TauTerm v0.6.15 已启动\n");
  writeFileSync(join(logDir, newName), CLEAN_LOG);
  const now = Date.now();
  utimesSync(join(logDir, oldName), new Date(now - 120_000), new Date(now - 120_000));
  utimesSync(join(logDir, newName), new Date(now), new Date(now));
  const args = [
    "verify-logs", "--expected-version", "0.6.16", "--log-dir", logDir, "--crash-dir", crashDir,
    "--newer-than", String(now - 60_000), "--wait-seconds", "0", "--settle-seconds", "0", "--json-out", join(dir, "out.json"),
  ];
  const ok = runCli(args);
  assert.equal(ok.status, 0, ok.output);
  const result = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
  assert.equal(result.ok, true);
  assert.equal(result.logFiles.length, 1);
  assert.equal(result.logFiles[0], newName);
  assert.equal(result.banners.length, 1);
  assert.equal(result.banners[0].version, "0.6.16");
  assert.equal(result.errorCount, 1);

  // A panic in a newer log segment fails the gate.
  writeFileSync(join(logDir, newName), `${CLEAN_LOG}\nthread 'main' panicked at src/lib.rs:1:1:\nboom\n`);
  utimesSync(join(logDir, newName), new Date(now), new Date(now));
  const panic = runCli(args);
  assert.notEqual(panic.status, 0);
  assert.match(panic.output, /crash\/fatal\/panic/);

  // A crash artifact fails the gate even when the log looks clean.
  writeFileSync(join(logDir, newName), CLEAN_LOG);
  utimesSync(join(logDir, newName), new Date(now), new Date(now));
  writeFileSync(join(crashDir, "TauTerm_20261215_080000_000_panic_p2222.txt"), "TauTerm panic report\n");
  const crash = runCli(args);
  assert.notEqual(crash.status, 0);
  assert.match(crash.output, /crash\/fatal artifacts present/);
  rmSync(join(crashDir, "TauTerm_20261215_080000_000_panic_p2222.txt"));

  // A missing startup banner fails.
  writeFileSync(join(logDir, newName), "[2026-12-15T08:00:00.000+08:00] [INFO] [src/lib.rs:1] no banner here\n");
  utimesSync(join(logDir, newName), new Date(now), new Date(now));
  const noBanner = runCli(args);
  assert.notEqual(noBanner.status, 0);
  assert.match(noBanner.output, /no startup banner/);
});

// ── CLI: resolve-baseline ────────────────────────────────────────────────────────────────────

test("CLI resolve-baseline selects the previous stable release and writes GITHUB_OUTPUT", () => {
  const dir = tempDir("baseline");
  const releases = [
    baselineRelease("v0.6.17"),
    baselineRelease("v0.6.16"),
    baselineRelease("v0.6.15"),
    baselineRelease("v0.6.14"),
    { tag_name: "v0.7.0-rc.1", draft: false, prerelease: true, assets: [] },
  ];
  writeFileSync(join(dir, "releases.json"), JSON.stringify(releases));
  const githubOutput = join(dir, "github-output.txt");
  writeFileSync(githubOutput, "");
  const ok = runCli(
    [
      "resolve-baseline", "--current-version", "0.6.16", "--releases-file", join(dir, "releases.json"),
      "--require-suffix", "_x64-setup.exe", "--require-suffix", ".deb", "--require-suffix", ".rpm",
      "--json-out", join(dir, "out.json"), "--github-output",
    ],
    { GITHUB_OUTPUT: githubOutput },
  );
  assert.equal(ok.status, 0, ok.output);
  const result = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
  assert.equal(result.previousVersion, "0.6.15");
  assert.equal(result.previousTag, "v0.6.15");
  assert.match(readFileSync(githubOutput, "utf8"), /previous_version=0\.6\.15/);
  assert.match(readFileSync(githubOutput, "utf8"), /previous_tag=v0\.6\.15/);

  writeFileSync(join(dir, "no-baseline.json"), JSON.stringify([baselineRelease("v0.6.16")]));
  const missing = runCli(["resolve-baseline", "--current-version", "0.6.16", "--releases-file", join(dir, "no-baseline.json")]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /No published stable release older than 0\.6\.16/);
});

// ── CLI: summarize ───────────────────────────────────────────────────────────────────────────

test("CLI summarize converts a transcript to summary.json and reports failures", () => {
  const dir = tempDir("summarize");
  const checks = join(dir, "checks.tsv");
  writeFileSync(checks, "pass\tfirst check\tdetail\ninfo\tsecond check\n");
  const ok = runCli(["summarize", "--platform", "linux", "--checks-file", checks, "--json-out", join(dir, "summary.json")]);
  assert.equal(ok.status, 0, ok.output);
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.totals, { pass: 1, fail: 0, info: 1 });
  assert.equal(summary.checks.length, 2);

  writeFileSync(checks, "pass\tone\nfail\ttwo\tthe detail\n");
  const failed = runCli(["summarize", "--platform", "linux", "--checks-file", checks, "--json-out", join(dir, "summary-fail.json")]);
  assert.equal(failed.status, 0, failed.output);
  const failedSummary = JSON.parse(readFileSync(join(dir, "summary-fail.json"), "utf8"));
  assert.equal(failedSummary.ok, false);
  assert.deepEqual(failedSummary.failures, ["two: the detail"]);
  assert.match(failed.output, /FAILED: two: the detail/);

  const stepSummary = runCli(["step-summary", "--summary", join(dir, "summary-fail.json")]);
  assert.equal(stepSummary.status, 0, stepSummary.output);
  assert.match(stepSummary.output, /Package verification — linux: FAILED/);
  assert.match(stepSummary.output, /Failed checks:/);
  assert.match(stepSummary.output, /two: the detail/);
  assert.match(stepSummary.output, /package-verification-<platform>/);

  const missingSummary = runCli(["step-summary", "--summary", join(dir, "absent.json")]);
  assert.equal(missingSummary.status, 0, missingSummary.output);
  assert.match(missingSummary.output, /did not complete/);
});

// ── Done ─────────────────────────────────────────────────────────────────────────────────────

rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} of ${passed + failures.length} package verification checks failed.`);
  process.exit(1);
}
console.log(`\n${passed} package verification checks passed.`);
