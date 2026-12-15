// Pure-Node verification of Tauri updater signatures (minisign Ed25519 format).
//
// The release pipeline verifies signatures with the `minisign` CLI. Package verification runs on
// every platform, including Windows runners where minisign is not installed, so it verifies the
// exact same bytes itself:
//
//   - public key box: 2-byte algorithm "Ed" + 8-byte key id + 32-byte Ed25519 public key
//   - signature box:  2-byte algorithm + 8-byte key id + 64-byte Ed25519 signature,
//                     followed by a trusted comment and its own 64-byte signature
//   - algorithm "ED" (what the Tauri CLI emits today): the data signature covers BLAKE2b-512(file)
//   - algorithm "Ed" (legacy minisign): the data signature covers the raw file bytes
//   - trusted-comment signature: Ed25519 over (64-byte data signature || trusted comment text)
//
// Only Node built-ins are used. The tests run the actual Tauri CLI output through this module and
// also round-trip Node-generated Ed25519 keys, so the implementation does not rely on the CLI
// being present at verification time.

import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { decodeTauriSignature } from "./minisign-signature.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBLIC_KEY_BYTES = 2 + 8 + 32;
const SIGNATURE_PACKET_BYTES = 2 + 8 + 64;
const SIGNATURE_BYTES = 64;
const UNTRUSTED_COMMENT = "untrusted comment:";
const TRUSTED_COMMENT = "trusted comment:";
const PUBLIC_KEY_ALGORITHM = "Ed";
const DATA_ALGORITHMS = new Set(["ED", "Ed"]);

function isBase64(value) {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0;
}

function decodeBase64(value, label) {
  if (!isBase64(value)) {
    throw new Error(`minisign ${label} is not valid base64.`);
  }
  return Buffer.from(value, "base64");
}

/**
 * Parse a minisign public key.
 *
 * Accepts the Tauri `.pub` file content (base64 of the minisign public-key box), the decoded
 * two-line public-key text, or the bare base64 public-key line. Both the Tauri key generator and
 * `tauri.conf.json` store the base64-box form.
 */
export function parseMinisignPublicKey(input) {
  const text = String(input ?? "").trim();
  if (!text) throw new Error("minisign public key is empty.");

  let raw;
  if (text.includes(UNTRUSTED_COMMENT)) {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const keyLine = lines.filter((line) => !line.startsWith(UNTRUSTED_COMMENT)).at(-1);
    if (!keyLine) throw new Error("minisign public key box has no key line.");
    raw = decodeBase64(keyLine, "public key");
  } else if (isBase64(text)) {
    const decoded = Buffer.from(text, "base64");
    if (decoded.length === PUBLIC_KEY_BYTES && decoded.subarray(0, 2).toString("latin1") === PUBLIC_KEY_ALGORITHM) {
      // Bare public-key line as accepted by `minisign -P`.
      raw = decoded;
    } else {
      const box = decoded.toString("utf8");
      const lines = box.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const keyLine = lines.filter((line) => !line.startsWith(UNTRUSTED_COMMENT)).at(-1);
      if (!keyLine) throw new Error("minisign public key box has no key line.");
      raw = decodeBase64(keyLine, "public key");
    }
  } else {
    throw new Error("minisign public key is not a Tauri/minisign public key box.");
  }

  if (raw.length !== PUBLIC_KEY_BYTES) {
    throw new Error(`minisign public key must be ${PUBLIC_KEY_BYTES} bytes, got ${raw.length}.`);
  }
  const algorithm = raw.subarray(0, 2).toString("latin1");
  if (algorithm !== PUBLIC_KEY_ALGORITHM) {
    throw new Error(`unsupported minisign public key algorithm: ${JSON.stringify(algorithm)}.`);
  }
  return {
    algorithm,
    keyId: raw.subarray(2, 10).toString("hex"),
    publicKey: raw.subarray(10, 42),
    raw,
  };
}

/**
 * Parse a Tauri updater `.sig` file (base64 of a minisign signature box).
 *
 * Only the Ed25519 formats ("ED" prehashed and legacy "Ed") are accepted. A key-id or algorithm
 * mismatch is reported by the caller, not thrown here, so evidence can say exactly what failed.
 */
export function parseTauriSignature(encoded, label = "updater signature") {
  const box = decodeTauriSignature(encoded, label);
  const lines = box.split(/\r?\n/);
  const sigIndex = lines.findIndex((line) => line.startsWith(UNTRUSTED_COMMENT));
  const trustedIndex = lines.findIndex((line) => line.startsWith(TRUSTED_COMMENT));
  if (sigIndex < 0 || trustedIndex !== sigIndex + 2) {
    throw new Error(`minisign signature box for ${label} does not contain the expected comment/signature layout.`);
  }
  const packet = decodeBase64(lines[sigIndex + 1].trim(), `signature packet for ${label}`);
  if (packet.length !== SIGNATURE_PACKET_BYTES) {
    throw new Error(
      `minisign signature packet for ${label} must be ${SIGNATURE_PACKET_BYTES} bytes, got ${packet.length}.`,
    );
  }
  const algorithm = packet.subarray(0, 2).toString("latin1");
  if (!DATA_ALGORITHMS.has(algorithm)) {
    throw new Error(`unsupported minisign signature algorithm for ${label}: ${JSON.stringify(algorithm)}.`);
  }
  const globalSigLine = lines
    .slice(trustedIndex + 1)
    .map((line) => line.trim())
    .find(Boolean);
  if (!globalSigLine) throw new Error(`minisign signature box for ${label} has no comment signature.`);
  const globalSignature = decodeBase64(globalSigLine, `comment signature for ${label}`);
  if (globalSignature.length !== SIGNATURE_BYTES) {
    throw new Error(`minisign comment signature for ${label} must be ${SIGNATURE_BYTES} bytes.`);
  }
  const trustedComment = lines[trustedIndex].slice(TRUSTED_COMMENT.length).trimStart();
  return {
    algorithm,
    keyId: packet.subarray(2, 10).toString("hex"),
    signature: packet.subarray(10, 74),
    trustedComment,
    globalSignature,
    untrustedComment: lines[sigIndex].slice(UNTRUSTED_COMMENT.length).trimStart(),
  };
}

function ed25519Key(publicKey) {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
    format: "der",
    type: "spki",
  });
}

function verifyDetached(data, signature, key) {
  try {
    return verify(null, data, key, signature);
  } catch {
    return false;
  }
}

/**
 * Verify the bytes of one artifact against a minisign public key and Tauri `.sig` value.
 *
 * `data` may be a Buffer or a path to read. Throws for malformed key/signature boxes; signature
 * and key-id mismatches are returned as structured booleans so the caller can record evidence.
 */
export function verifyMinisignArtifact({ publicKey, signature, data, label = "artifact" }) {
  const key = parseMinisignPublicKey(publicKey);
  const parsed = parseTauriSignature(signature, label);
  const payload = Buffer.isBuffer(data) ? data : readFileSync(data);
  const keyIdMatches = key.keyId === parsed.keyId;
  const digest = parsed.algorithm === "ED" ? createHash("blake2b512").update(payload).digest() : payload;
  const publicKeyObject = ed25519Key(key.publicKey);
  const dataSignatureValid = keyIdMatches && verifyDetached(digest, parsed.signature, publicKeyObject);
  const commentMessage = Buffer.concat([
    parsed.signature,
    Buffer.from(parsed.trustedComment, "utf8"),
  ]);
  const commentSignatureValid =
    keyIdMatches && verifyDetached(commentMessage, parsed.globalSignature, publicKeyObject);
  return {
    ok: keyIdMatches && dataSignatureValid && commentSignatureValid,
    algorithm: parsed.algorithm,
    expectedAlgorithm: key.algorithm,
    keyId: parsed.keyId,
    expectedKeyId: key.keyId,
    keyIdMatches,
    dataSignatureValid,
    commentSignatureValid,
    trustedComment: parsed.trustedComment,
    untrustedComment: parsed.untrustedComment,
    bytes: payload.length,
  };
}

/** Read a Tauri `.pub` / `tauri.conf.json` base64 public key and return the bare key line. */
export function minisignPublicKeyLine(publicKey) {
  const key = parseMinisignPublicKey(publicKey);
  return key.raw.toString("base64");
}
