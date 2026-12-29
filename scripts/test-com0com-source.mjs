// Self-test for the com0com corresponding-source pin.
//
// The verifier protects the GPL source-delivery obligation and the release asset
// set: a mismatched download must never reach SHA256SUMS, attestation or the
// GitHub Release. These tests pin the production hash and exercise the pure
// verifier plus the workflow/content contract that keeps it wired in.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  COM0COM_SOURCE_ASSET_NAME,
  COM0COM_SOURCE_SHA256,
  COM0COM_SOURCE_UPSTREAM_NAME,
  sha256File,
  verifyCom0comSource,
} from "./verify-com0com-source.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const scriptPath = fileURLToPath(new URL("./verify-com0com-source.mjs", import.meta.url));
const EXPECTED_PIN = "6751E911F73980B23CC878A456EB99D1DC6D0603C11C1D3CED109ABE1C556380";

const work = mkdtempSync(join(tmpdir(), "tauterm-com0com-source-"));
const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`ok - ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.error(`not ok - ${name}\n${error?.stack ?? error}`);
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function runCli(args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

try {
  const fixturePath = join(work, "com0com-fixture.zip");
  const fixtureText = "com0com corresponding-source fixture bytes\n";
  writeFileSync(fixturePath, fixtureText, "utf8");
  const fixtureSha = sha256(fixtureText);
  const emptyPath = join(work, "empty.zip");
  writeFileSync(emptyPath, "");
  const directoryPath = join(work, "not-a-file");
  mkdirSync(directoryPath);

  check("production pin is the reviewed SHA-256 and asset naming stays aligned", () => {
    assert.equal(COM0COM_SOURCE_SHA256, EXPECTED_PIN);
    assert.match(COM0COM_SOURCE_SHA256, /^[0-9A-F]{64}$/);
    assert.equal(COM0COM_SOURCE_UPSTREAM_NAME, "com0com-3.0.0.0.zip");
    assert.equal(COM0COM_SOURCE_ASSET_NAME, "com0com-3.0.0.0-source.zip");
  });

  check("verifier accepts a file matching the expected SHA-256", () => {
    const verified = verifyCom0comSource(fixturePath, { expectedSha256: fixtureSha });
    assert.equal(verified.sha256, fixtureSha);
    assert.equal(verified.size, Buffer.byteLength(fixtureText));
    assert.equal(sha256File(fixturePath), fixtureSha);
  });

  check("verifier rejects a SHA-256 mismatch", () => {
    assert.throws(
      () => verifyCom0comSource(fixturePath, { expectedSha256: "0".repeat(64) }),
      /SHA-256 mismatch.*Refusing to add the archive to the release assets/s,
    );
  });

  check("verifier rejects the production pin when the bytes differ", () => {
    assert.throws(
      () => verifyCom0comSource(fixturePath),
      /SHA-256 mismatch.*expected 6751e911f73980b23cc878a456eb99d1dc6d0603c11c1d3ced109abe1c556380/s,
    );
  });

  check("verifier rejects empty, missing, non-regular and invalid-expected inputs", () => {
    assert.throws(() => verifyCom0comSource(emptyPath), /is empty/);
    assert.throws(() => verifyCom0comSource(join(work, "missing.zip")), /is not readable/);
    assert.throws(() => verifyCom0comSource(directoryPath), /not a regular file/);
    assert.throws(
      () => verifyCom0comSource(fixturePath, { expectedSha256: "not-a-hash" }),
      /Invalid expected com0com source SHA-256/,
    );
  });

  check("CLI fails closed on a mismatched archive and never accepts a hash override", () => {
    const result = runCli([fixturePath]);
    assert.equal(result.status, 1);
    assert.match(result.output, /::error::com0com corresponding source SHA-256 mismatch/);
    assert.equal(runCli([fixturePath, "--expected", fixtureSha]).status, 2);
  });

  check("CLI reports usage for a missing path and fails on unreadable input", () => {
    const usage = runCli([]);
    assert.equal(usage.status, 2);
    assert.match(usage.output, /Usage: node scripts\/verify-com0com-source\.mjs/);
    const missing = runCli([join(work, "does-not-exist.zip")]);
    assert.equal(missing.status, 1);
    assert.match(missing.output, /is not readable/);
  });

  check("release workflow verifies the downloaded archive before adding it to release assets", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
    assert.match(workflow, /SOURCE_OUT="\$RUNNER_TEMP\/com0com-3\.0\.0\.0-source\.zip"/);
    assert.match(workflow, /--output "\$SOURCE_OUT"/);
    const verifyIndex = workflow.indexOf('node scripts/verify-com0com-source.mjs "$SOURCE_OUT"');
    const moveIndex = workflow.indexOf('mv "$SOURCE_OUT" "$SOURCE_ASSET"');
    const unzipIndex = workflow.indexOf('unzip -t "$SOURCE_OUT"');
    const assembleIndex = workflow.indexOf("node scripts/assemble-release.js");
    assert.ok(verifyIndex >= 0, "release workflow must invoke the pinned source verifier");
    assert.ok(unzipIndex > verifyIndex, "ZIP integrity check must run after the hash verification");
    assert.ok(moveIndex > unzipIndex, "release asset must only be created after verification");
    assert.ok(
      assembleIndex > moveIndex,
      "the pinned source archive must be added before assembly writes SHA256SUMS",
    );
    assert.equal(
      workflow.includes('SOURCE_OUT=\'release-assets/com0com-3.0.0.0-source.zip\''),
      false,
      "the workflow must not download straight into the release asset directory",
    );
  });

  check("SOURCE.md records the pin and the GPL source-delivery procedure", () => {
    const source = readFileSync(join(REPO_ROOT, "resources/com0com/SOURCE.md"), "utf8");
    assert.ok(source.includes(EXPECTED_PIN), "SOURCE.md must record the pinned SHA-256");
    assert.ok(source.includes(COM0COM_SOURCE_ASSET_NAME));
    assert.ok(source.includes(COM0COM_SOURCE_UPSTREAM_NAME));
    assert.match(source, /verify-com0com-source\.mjs/);
    assert.ok(source.includes("GPL-2.0-or-later"));
  });

  check("assemble and publish re-verify the pinned archive when it is present", () => {
    const assemble = readFileSync(join(REPO_ROOT, "scripts/assemble-release.js"), "utf8");
    const publish = readFileSync(join(REPO_ROOT, "scripts/publish-release.mjs"), "utf8");
    assert.match(assemble, /from "\.\/verify-com0com-source\.mjs"/);
    assert.match(assemble, /verifyCom0comSource\(/);
    assert.match(publish, /from "\.\/verify-com0com-source\.mjs"/);
    assert.match(publish, /verifyCom0comSource\(/);
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

const failed = checks.filter((entry) => !entry.ok);
if (failed.length > 0) {
  console.error(`\n${failed.length} com0com source pin check(s) failed.`);
  process.exit(1);
}
console.log(`\n✅ ${checks.length} com0com source pin checks passed.`);
