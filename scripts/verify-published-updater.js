import { createWriteStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { decodeTauriSignature, assertSignedArtifact } from "./lib/minisign-signature.js";
import {
  assertUpdaterManifestChannel,
  loadUpdaterTrust,
  resolveUpdaterChannel,
  updaterManifestUrl,
  verifyUpdaterSignature,
} from "./lib/updater-trust.js";

const ROOT = resolve(import.meta.dirname, "..");

function defaultSleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * Verify a published updater manifest and every artifact it points at.
 *
 * The manifest must belong to the channel implied by `version`:
 * - stable: `latest.json`, verified at its tag-scoped URL or the
 *   `/releases/latest/download/latest.json` endpoint;
 * - prerelease: `prerelease.json`, verified at its tag-scoped URL or the
 *   dedicated `updater-prerelease` channel endpoint.
 *
 * Every artifact URL must point at the exact release tag, the signature must
 * verify with the trusted key window (active key, plus declared bridge keys
 * only for the exact bridge version), and the signed version/file must match.
 *
 * `fetchImpl` and `signatureRunner` are injectable for unit tests; production
 * uses global fetch and the real minisign CLI.
 */
export async function verifyPublishedUpdater({
  manifestUrl,
  version,
  tag,
  repository,
  root = ROOT,
  fetchImpl = fetch,
  signatureRunner,
  log = console.log,
  attempts = 12,
  retryDelayMs = 5000,
  sleepImpl = defaultSleep,
} = {}) {
  if (!manifestUrl || !version || !tag || !repository) {
    throw new Error(
      "Usage: GITHUB_REPOSITORY=owner/repo node scripts/verify-published-updater.js <manifest-url> <version> <tag>",
    );
  }
  if (tag !== `v${version}`) {
    throw new Error(`Tag/version mismatch: ${tag} vs ${version}`);
  }
  const channel = resolveUpdaterChannel(version);

  // A channel verifier must never validate the wrong manifest or endpoint: a
  // prerelease version may only be checked against prerelease.json (tag-scoped
  // or the dedicated channel release), a stable version only against
  // latest.json (tag-scoped or /releases/latest).
  const normalizeUrl = (value) => {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  };
  let manifestLocation;
  try {
    manifestLocation = new URL(manifestUrl);
  } catch {
    throw new Error(`Invalid updater manifest URL: ${manifestUrl}`);
  }
  if (manifestLocation.protocol !== "https:" || manifestLocation.hostname !== "github.com") {
    throw new Error(`Updater manifest URL must use https://github.com: ${manifestUrl}`);
  }
  if (manifestLocation.search || manifestLocation.hash) {
    throw new Error(
      `Updater manifest URL ${manifestUrl} is not a ${channel.channel} endpoint for ${tag}: query strings and fragments are not accepted.`,
    );
  }
  const allowedManifestUrls = [
    updaterManifestUrl(repository, version),
    updaterManifestUrl(repository, version, { endpoint: true }),
  ].map(normalizeUrl);
  if (!allowedManifestUrls.includes(normalizeUrl(manifestUrl))) {
    throw new Error(
      `Updater manifest URL ${manifestUrl} is not a ${channel.channel} endpoint for ${tag}. Allowed: ${allowedManifestUrls.join(", ")}`,
    );
  }

  const expectedTargets = new Map(
    JSON.parse(readFileSync(resolve(root, "src-tauri/updater-targets.json"), "utf8")).map(
      ({ target, suffix }) => [target, suffix],
    ),
  );

  // Normal releases trust only the active key embedded in tauri.conf.json.
  // A declared bridge release may additionally trust the previous key(s) listed
  // in src-tauri/updater-bridge-pubkeys.json for that exact version.
  const trust = loadUpdaterTrust({ root, version });
  log(
    `Updater trust: active key ${trust.activeKey.keyId ?? "(unknown key id)"}` +
      (trust.isBridge
        ? `; declared bridge release ${trust.bridgeVersion} also trusts previous key(s) ${trust.previousKeys.map((key) => key.keyId ?? "(unknown key id)").join(", ")}.`
        : "."),
  );
  log(`Updater channel: ${channel.channel} (manifest ${channel.manifestFile}).`);

  async function fetchWithRetry(url, label) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetchImpl(url, {
          redirect: "follow",
          cache: "no-store",
          headers: { "user-agent": "TauTerm-release-verifier" },
        });
        if (response.ok) return response;
        lastError = new Error(`${label} returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }

      if (attempt < attempts) {
        log(`⏳ ${label} not ready (attempt ${attempt}/${attempts}); retrying...`);
        await sleepImpl(retryDelayMs);
      }
    }
    throw lastError ?? new Error(`${label} could not be fetched`);
  }

  async function fetchExpectedManifest(url) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await fetchImpl(url, {
          redirect: "follow",
          cache: "no-store",
          headers: { "user-agent": "TauTerm-release-verifier" },
        });
        if (!response.ok) {
          lastError = new Error(`Updater manifest returned HTTP ${response.status}`);
        } else {
          const candidate = await response.json();
          if (candidate.version === version) return candidate;
          lastError = new Error(
            `Updater manifest has version ${candidate.version ?? "missing"}; waiting for ${version}`,
          );
        }
      } catch (error) {
        lastError = error;
      }

      if (attempt < attempts) {
        log(`⏳ Updater manifest not current (attempt ${attempt}/${attempts}); retrying...`);
        await sleepImpl(retryDelayMs);
      }
    }
    throw lastError ?? new Error("Updater manifest could not be fetched");
  }

  const manifest = await fetchExpectedManifest(manifestUrl);
  assertUpdaterManifestChannel(manifest, { version, channel: channel.channel });

  const actualTargets = Object.keys(manifest.platforms).sort();
  const requiredTargets = [...expectedTargets.keys()].sort();
  if (JSON.stringify(actualTargets) !== JSON.stringify(requiredTargets)) {
    throw new Error(
      `Published updater targets differ from the required set. Expected ${requiredTargets.join(", ")}; found ${actualTargets.join(", ")}.`,
    );
  }

  const expectedPathPrefix = `/${repository}/releases/download/${tag}/`;
  for (const [target, suffix] of expectedTargets) {
    const entry = manifest.platforms[target];
    if (!entry || typeof entry.url !== "string" || typeof entry.signature !== "string") {
      throw new Error(`Invalid updater entry for ${target}.`);
    }
    if (!entry.signature.trim()) {
      throw new Error(`Empty updater signature for ${target}.`);
    }

    const url = new URL(entry.url);
    if (url.protocol !== "https:" || url.hostname !== "github.com") {
      throw new Error(`Updater URL for ${target} must use https://github.com.`);
    }
    if (!url.pathname.startsWith(expectedPathPrefix) || !url.pathname.endsWith(suffix)) {
      throw new Error(`Updater URL for ${target} does not point to the expected ${tag} ${suffix} asset: ${entry.url}`);
    }
  }

  const tempDir = mkdtempSync(join(tmpdir(), "tauterm-updater-verify-"));
  try {
    for (const [target] of expectedTargets) {
      const entry = manifest.platforms[target];
      const url = entry.url;
      const encodedSignature = entry.signature.trim();
      const name = basename(new URL(url).pathname);
      const artifactPath = join(tempDir, name);
      const signaturePath = `${artifactPath}.minisig`;
      const response = await fetchWithRetry(url, `Updater artifact ${name}`);
      if (!response.body) {
        throw new Error(`Updater artifact ${name} returned no body.`);
      }
      await pipeline(Readable.fromWeb(response.body), createWriteStream(artifactPath));
      if (statSync(artifactPath).size <= 0) {
        throw new Error(`Downloaded updater artifact is empty: ${name}`);
      }
      writeFileSync(
        signaturePath,
        decodeTauriSignature(encodedSignature, `${target} manifest signature`),
        "utf8",
      );

      const verified = verifyUpdaterSignature({
        trust,
        artifactPath,
        signaturePath,
        label: `${target} (${name})`,
        runner: signatureRunner,
      });
      if (verified.usedBridgeKey) {
        log(
          `🔁 ${target}: ${name} verified with declared bridge key ${verified.key.keyId ?? "(unknown key id)"}; the active key did not verify it.`,
        );
      }
      // Mirror the runtime rule: the published signature must cover this version and file name.
      assertSignedArtifact(readFileSync(signaturePath, "utf8"), {
        label: `${target} manifest signature`,
        version,
        file: name,
      });
      log(`✅ ${target}: ${name}`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  log(`🎉 Published ${channel.channel} updater endpoint is valid for TauTerm ${version}.`);
  return { manifest, channel: channel.channel, manifestFile: channel.manifestFile };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const [manifestUrl, version, tag] = process.argv.slice(2);
    await verifyPublishedUpdater({
      manifestUrl,
      version,
      tag,
      repository: process.env.GITHUB_REPOSITORY,
    });
  } catch (error) {
    console.error(`❌ ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
