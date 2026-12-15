// Contract test for the shared updater-signature parsing used by the release pipeline.
//
// The runtime enforces `requireSignedVersion`, so the publishing tools must reject a signature
// that does not cover the announced version and file name. Without this test a regression in the
// parser would only surface when a release is assembled (or, worse, on the client).

import assert from "node:assert/strict";
import {
  assertSignedArtifact,
  decodeTauriSignature,
  signedComment,
} from "./lib/minisign-signature.js";

function signatureBox({ version, file, header = true } = {}) {
  const fields = ["timestamp:1796613798"];
  if (file !== undefined) fields.push(`file:${file}`);
  if (version !== undefined) fields.push(`version:${version}`);
  const lines = [
    "untrusted comment: signature from tauri secret key",
    "RWSIG0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    `trusted comment: ${fields.join("\t")}`,
    "RWGLOBAL0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  ];
  const text = lines.join("\n");
  return header ? Buffer.from(text, "utf8").toString("base64") : text;
}

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error });
  }
}

check("decodes a base64 signature box and reads version and file", () => {
  const decoded = decodeTauriSignature(
    signatureBox({ version: "0.6.17", file: "TauTerm_0.6.17_x64-setup.exe" }),
    "fixture",
  );
  assert.deepEqual(signedComment(decoded, "fixture"), {
    version: "0.6.17",
    file: "TauTerm_0.6.17_x64-setup.exe",
  });
});

check("accepts a matching artifact", () => {
  const decoded = decodeTauriSignature(
    signatureBox({ version: "0.6.17", file: "TauTerm_0.6.17_x64-setup.exe" }),
    "fixture",
  );
  assert.doesNotThrow(() =>
    assertSignedArtifact(decoded, {
      label: "fixture",
      version: "0.6.17",
      file: "TauTerm_0.6.17_x64-setup.exe",
    }),
  );
});

check("rejects a signature without a signed version", () => {
  const decoded = decodeTauriSignature(
    signatureBox({ file: "TauTerm_0.6.17_x64-setup.exe" }),
    "fixture",
  );
  assert.throws(() => signedComment(decoded, "fixture"), /does not record the signed version/);
});

check("rejects a downgrade-shaped manifest entry", () => {
  const decoded = decodeTauriSignature(
    signatureBox({ version: "0.6.16", file: "TauTerm_0.6.16_x64-setup.exe" }),
    "fixture",
  );
  assert.throws(
    () =>
      assertSignedArtifact(decoded, {
        label: "fixture",
        version: "9.9.9",
        file: "TauTerm_0.6.16_x64-setup.exe",
      }),
    /covers version 0\.6\.16, expected 9\.9\.9/,
  );
});

check("rejects a signature that covers a different file", () => {
  const decoded = decodeTauriSignature(
    signatureBox({ version: "0.6.17", file: "TauTerm_0.6.16_x64-setup.exe" }),
    "fixture",
  );
  assert.throws(
    () =>
      assertSignedArtifact(decoded, {
        label: "fixture",
        version: "0.6.17",
        file: "TauTerm_0.6.17_x64-setup.exe",
      }),
    /covers file/,
  );
});

check("rejects non-base64 signatures", () => {
  assert.throws(() => decodeTauriSignature("not base64!", "fixture"), /not valid base64/);
});

check("rejects base64 that is not a minisign box", () => {
  const decoded = Buffer.from("hello world", "utf8").toString("base64");
  assert.throws(
    () => decodeTauriSignature(decoded, "fixture"),
    /does not contain a valid minisign signature box/,
  );
});

const failures = checks.filter((entry) => !entry.ok);
for (const entry of checks) {
  console.log(`${entry.ok ? "ok" : "FAIL"} - ${entry.name}`);
}
if (failures.length > 0) {
  for (const entry of failures) console.error(entry.error);
  console.error(`${failures.length} of ${checks.length} updater-signature checks failed.`);
  process.exit(1);
}
console.log(`${checks.length} updater-signature checks passed.`);
