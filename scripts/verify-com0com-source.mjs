#!/usr/bin/env node
// Pin the com0com 3.0.0.0 corresponding-source archive that every TauTerm
// release ships.
//
// The distributed com0com binaries are GPL-2.0-or-later, so the release must
// carry the corresponding source. The release workflow downloads the official
// SourceForge archive into a temporary path, verifies this exact SHA-256, and
// only then copies it into the release asset set. `assemble-release.js` and
// `publish-release.mjs` verify the pinned hash again when the archive is
// present, so a tampered download can never be checksummed, attested or
// uploaded. Keep `resources/com0com/SOURCE.md`, the release workflow and this
// pin together whenever the bundled payload is refreshed.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COM0COM_SOURCE_UPSTREAM_NAME = "com0com-3.0.0.0.zip";
export const COM0COM_SOURCE_ASSET_NAME = "com0com-3.0.0.0-source.zip";
export const COM0COM_SOURCE_SHA256 =
  "6751E911F73980B23CC878A456EB99D1DC6D0603C11C1D3CED109ABE1C556380";

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Verify that a downloaded com0com corresponding-source archive matches the
 * pinned SHA-256. Throws on a missing/empty/unreadable file or any mismatch.
 *
 * `expectedSha256` is injectable so the verifier itself can be self-tested
 * without fabricating bytes for the production pin. The CLI never accepts an
 * override.
 */
export function verifyCom0comSource(sourcePath, { expectedSha256 = COM0COM_SOURCE_SHA256 } = {}) {
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error(`Invalid expected com0com source SHA-256: ${String(expectedSha256)}`);
  }
  const resolvedPath = resolve(String(sourcePath ?? ""));
  let stats;
  try {
    stats = statSync(resolvedPath);
  } catch (error) {
    throw new Error(
      `com0com corresponding source archive is not readable (${resolvedPath}): ${error.message}`,
    );
  }
  if (!stats.isFile()) {
    throw new Error(`com0com corresponding source path is not a regular file: ${resolvedPath}`);
  }
  if (stats.size <= 0) {
    throw new Error(`com0com corresponding source archive is empty: ${resolvedPath}`);
  }
  const actualSha256 = sha256File(resolvedPath);
  const expected = expectedSha256.toLowerCase();
  if (actualSha256 !== expected) {
    throw new Error(
      `com0com corresponding source SHA-256 mismatch for ${resolvedPath}: expected ${expected}, got ${actualSha256}. ` +
        "Refusing to add the archive to the release assets.",
    );
  }
  return { path: resolvedPath, sha256: actualSha256, size: stats.size };
}

function main(argv) {
  const [sourcePath, ...rest] = argv;
  if (!sourcePath || rest.length > 0 || sourcePath === "--help" || sourcePath === "-h") {
    console.error("Usage: node scripts/verify-com0com-source.mjs <path-to-com0com-3.0.0.0.zip>");
    return 2;
  }
  try {
    const verified = verifyCom0comSource(sourcePath);
    console.log(
      `Verified com0com corresponding source ${COM0COM_SOURCE_UPSTREAM_NAME} ` +
        `(SHA-256 ${verified.sha256.toUpperCase()}, ${verified.size} bytes).`,
    );
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
