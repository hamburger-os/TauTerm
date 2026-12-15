// Shared updater signing-key trust policy for release verification.
//
// Normal releases verify published artifacts against the single active updater
// public key embedded in `src-tauri/tauri.conf.json`.
//
// A declared bridge release is the release that ships a new updater public key
// while its artifacts are still signed with the previous private key (installed
// clients only trust the key embedded in the build they are running, so the
// bridge must be verifiable by the old key). Only for the exact version named
// in `src-tauri/updater-bridge-pubkeys.json` may verification additionally try
// the previous public key(s) listed there. The bridge file is a one-release
// exception: the next release PR removes it, and keeping a stale bridgeVersion
// makes verification fail closed instead of silently trusting retired keys.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const UPDATER_BRIDGE_TRUST_FILE = "src-tauri/updater-bridge-pubkeys.json";

const BRIDGE_SCHEMA_VERSION = 1;
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;

/**
 * Decode the base64 Tauri updater public key format used by
 * `plugins.updater.pubkey` (base64 of the minisign public key text file).
 */
export function decodeUpdaterPublicKey(encoded, label) {
  const compact = String(encoded ?? "").trim();
  if (!compact) {
    throw new Error(`Missing Tauri updater public key: ${label}`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error(`Tauri updater public key is not valid base64: ${label}`);
  }
  const decoded = Buffer.from(compact, "base64").toString("utf8");
  const lines = decoded
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const publicKey = lines.at(-1);
  if (!publicKey || !/^RW[A-Za-z0-9+/]+={0,2}$/.test(publicKey)) {
    throw new Error(`Tauri updater public key does not contain a minisign public key line: ${label}`);
  }
  const raw = Buffer.from(publicKey, "base64");
  // minisign Ed25519 public keys are 2 algorithm bytes ("Ed"), 8 key-id bytes
  // and a 32-byte key. Reject anything else instead of handing it to minisign.
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error(`Tauri updater public key is not a minisign Ed25519 key: ${label}`);
  }
  let keyId = null;
  for (const line of lines) {
    const match = line.match(/^untrusted comment:\s*minisign public key:\s*([0-9A-Fa-f]{16})$/);
    if (match) {
      keyId = match[1].toUpperCase();
      break;
    }
  }
  return { publicKey, keyId };
}

/**
 * Resolve the trusted updater public keys for one release version.
 *
 * @returns {{ activeKey: {publicKey: string, keyId: string|null, role: "active", source: string},
 *            previousKeys: Array<{publicKey: string, keyId: string|null, role: "bridge", source: string}>,
 *            bridgeVersion: string|null, isBridge: boolean }}
 */
export function loadUpdaterTrust({ root, version }) {
  if (!RELEASE_VERSION_PATTERN.test(String(version ?? ""))) {
    throw new Error(`Invalid release version for updater trust: ${version ?? "missing"}`);
  }

  let config;
  try {
    config = JSON.parse(readFileSync(resolve(root, "src-tauri/tauri.conf.json"), "utf8"));
  } catch (error) {
    throw new Error(`Cannot read Tauri updater configuration: ${error.message}`);
  }
  const active = decodeUpdaterPublicKey(
    config.plugins?.updater?.pubkey,
    "src-tauri/tauri.conf.json plugins.updater.pubkey",
  );
  const activeKey = {
    ...active,
    role: "active",
    source: "src-tauri/tauri.conf.json plugins.updater.pubkey",
  };

  let raw;
  try {
    raw = readFileSync(resolve(root, UPDATER_BRIDGE_TRUST_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { activeKey, previousKeys: [], bridgeVersion: null, isBridge: false };
    }
    throw new Error(`Cannot read ${UPDATER_BRIDGE_TRUST_FILE}: ${error.message}`);
  }

  let file;
  try {
    file = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${UPDATER_BRIDGE_TRUST_FILE}: ${error.message}`);
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) {
    throw new Error(`${UPDATER_BRIDGE_TRUST_FILE} must contain a JSON object.`);
  }
  if (file.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
    throw new Error(
      `${UPDATER_BRIDGE_TRUST_FILE} must declare schemaVersion ${BRIDGE_SCHEMA_VERSION}.`,
    );
  }
  if (!Array.isArray(file.previousPublicKeys)) {
    throw new Error(`${UPDATER_BRIDGE_TRUST_FILE} must contain a previousPublicKeys array.`);
  }
  const bridgeVersion = file.bridgeVersion ?? null;
  if (bridgeVersion !== null) {
    if (typeof bridgeVersion !== "string" || !RELEASE_VERSION_PATTERN.test(bridgeVersion)) {
      throw new Error(`${UPDATER_BRIDGE_TRUST_FILE} has an invalid bridgeVersion: ${String(bridgeVersion)}`);
    }
  }

  if (file.previousPublicKeys.length === 0) {
    if (bridgeVersion !== null) {
      throw new Error(
        `${UPDATER_BRIDGE_TRUST_FILE} sets bridgeVersion ${bridgeVersion} but lists no previousPublicKeys.`,
      );
    }
    return { activeKey, previousKeys: [], bridgeVersion: null, isBridge: false };
  }
  if (bridgeVersion === null) {
    throw new Error(
      `${UPDATER_BRIDGE_TRUST_FILE} lists previousPublicKeys without declaring bridgeVersion.`,
    );
  }
  if (bridgeVersion !== version) {
    throw new Error(
      `${UPDATER_BRIDGE_TRUST_FILE} declares a bridge release for ${bridgeVersion}, but this release is ${version}. ` +
        "Bridge trust is valid only for its declared bridge release and must be removed in the next release PR.",
    );
  }

  const previousKeys = [];
  const seen = new Set();
  for (const [index, encoded] of file.previousPublicKeys.entries()) {
    const decoded = decodeUpdaterPublicKey(
      encoded,
      `${UPDATER_BRIDGE_TRUST_FILE} previousPublicKeys[${index}]`,
    );
    if (decoded.publicKey === activeKey.publicKey) {
      throw new Error(
        `${UPDATER_BRIDGE_TRUST_FILE} lists the active updater public key as a previous key.`,
      );
    }
    if (seen.has(decoded.publicKey)) {
      throw new Error(
        `${UPDATER_BRIDGE_TRUST_FILE} lists the same previous public key more than once.`,
      );
    }
    seen.add(decoded.publicKey);
    previousKeys.push({
      ...decoded,
      role: "bridge",
      source: `${UPDATER_BRIDGE_TRUST_FILE} previousPublicKeys[${index}]`,
    });
  }

  return { activeKey, previousKeys, bridgeVersion, isBridge: true };
}

/** Run the real minisign CLI for one candidate key. */
export function runMinisign(publicKey, artifactPath, signaturePath) {
  return spawnSync("minisign", ["-Vm", artifactPath, "-P", publicKey, "-x", signaturePath], {
    encoding: "utf8",
  });
}

/**
 * Verify one artifact against the active key, and only for a declared bridge
 * release against the declared previous keys as well. The first key that
 * verifies wins; when no trusted key verifies the artifact this throws.
 *
 * `runner` is injectable for unit tests; production callers use the real
 * minisign CLI through `runMinisign`.
 */
export function verifyUpdaterSignature({
  trust,
  artifactPath,
  signaturePath,
  label,
  runner = runMinisign,
}) {
  const candidates = [trust.activeKey, ...(trust.isBridge ? trust.previousKeys : [])];
  const failures = [];
  for (const candidate of candidates) {
    const result = runner(candidate.publicKey, artifactPath, signaturePath);
    if (result.error) throw result.error;
    if (result.status === 0) {
      return { key: candidate, usedBridgeKey: candidate.role === "bridge" };
    }
    const detail =
      String(result.stderr ?? "")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .at(-1) ?? `exit ${result.status}`;
    failures.push(`${candidate.role}${candidate.keyId ? ` ${candidate.keyId}` : ""}: ${detail}`);
  }
  throw new Error(
    `Updater signature verification failed for ${label}: no trusted key verified the artifact (${failures.join("; ")}).`,
  );
}

// ---------------------------------------------------------------------------
// Updater channels
//
// Stable and prerelease updates are explicit, separate channels:
// - Stable releases publish `latest.json`; stable builds embed
//   `/releases/latest/download/latest.json` and only ever see stable releases.
// - Prerelease releases publish `prerelease.json`; prerelease builds embed the
//   dedicated channel release `updater-prerelease`, whose `prerelease.json`
//   asset is replaced by each successful prerelease publish. Prerelease builds
//   only ever see prerelease releases.
//
// There is no request sniffing and no fallback between endpoints. A prerelease
// build that was compiled with the stable profile must not silently move to
// stable, and a stable build must never be offered a prerelease; both the
// release workflow (build profile selection) and the native updater policy
// enforce that.
// ---------------------------------------------------------------------------

export const STABLE_MANIFEST_FILE = "latest.json";
export const PRERELEASE_MANIFEST_FILE = "prerelease.json";
export const PRERELEASE_CHANNEL_TAG = "updater-prerelease";
export const PRERELEASE_CHANNEL_MARKER = "<!-- tauterm-updater-channel: prerelease -->";

/** Resolve the explicit updater channel for a release version. */
export function resolveUpdaterChannel(version) {
  const value = String(version ?? "");
  if (!RELEASE_VERSION_PATTERN.test(value)) {
    throw new Error(`Invalid release version for updater channel: ${version ?? "missing"}`);
  }
  const prerelease = value.includes("-");
  return {
    channel: prerelease ? "prerelease" : "stable",
    version: value,
    tag: `v${value}`,
    manifestFile: prerelease ? PRERELEASE_MANIFEST_FILE : STABLE_MANIFEST_FILE,
    otherManifestFile: prerelease ? STABLE_MANIFEST_FILE : PRERELEASE_MANIFEST_FILE,
    channelTag: prerelease ? PRERELEASE_CHANNEL_TAG : null,
  };
}

/**
 * Build the updater manifest URL for a version.
 * `endpoint: true` returns the channel endpoint a build embeds (stable latest
 * alias or the dedicated prerelease channel release); otherwise the tag-scoped
 * release asset URL is returned.
 */
export function updaterManifestUrl(repository, version, { endpoint = false } = {}) {
  const repo = String(repository ?? "").trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Invalid GITHUB_REPOSITORY for updater manifest URL: ${repository ?? "missing"}`);
  }
  const channel = resolveUpdaterChannel(version);
  if (channel.channel === "stable") {
    return endpoint
      ? `https://github.com/${repo}/releases/latest/download/${STABLE_MANIFEST_FILE}`
      : `https://github.com/${repo}/releases/download/${channel.tag}/${STABLE_MANIFEST_FILE}`;
  }
  return endpoint
    ? `https://github.com/${repo}/releases/download/${PRERELEASE_CHANNEL_TAG}/${PRERELEASE_MANIFEST_FILE}`
    : `https://github.com/${repo}/releases/download/${channel.tag}/${PRERELEASE_MANIFEST_FILE}`;
}

/** Fixed release notes/body for the dedicated prerelease channel release. */
export function prereleaseChannelReleaseNotes() {
  return [
    "Machine-readable updater manifest for the TauTerm prerelease channel.",
    "",
    "This release is maintained by the TauTerm Release workflow. Its only updater asset is `prerelease.json`, which points at the newest published prerelease. Prerelease installs are built with the explicit prerelease updater profile and check this manifest only; stable builds check the stable `latest.json` endpoint and never upgrade to prereleases.",
    "",
    "Download installers from the versioned pre-release, not from this channel release. Do not delete, rename, or move this release or its tag: the Release workflow replaces the `prerelease.json` asset on each successful prerelease publish.",
    "",
    PRERELEASE_CHANNEL_MARKER,
    "",
  ].join("\n");
}

/** Validate the channel/version fields of an updater manifest. */
export function assertUpdaterManifestChannel(manifest, { version, channel } = {}) {
  const resolved = resolveUpdaterChannel(version);
  if (channel !== undefined && channel !== resolved.channel) {
    throw new Error(
      `Updater manifest channel ${resolved.channel} does not match the expected ${channel} channel for ${version}.`,
    );
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Updater manifest must be a JSON object.");
  }
  if (manifest.version !== version) {
    throw new Error(
      `Updater manifest version ${String(manifest.version ?? "missing")} does not match expected version ${version}.`,
    );
  }
  if (manifest.channel !== resolved.channel) {
    throw new Error(
      `Updater manifest channel ${String(manifest.channel ?? "missing")} does not match the ${resolved.channel} channel of ${version}.`,
    );
  }
  if (!manifest.platforms || typeof manifest.platforms !== "object" || Array.isArray(manifest.platforms)) {
    throw new Error("Updater manifest has no valid platforms object.");
  }
  return resolved;
}
