import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeTauriSignature, assertSignedArtifact } from "./lib/minisign-signature.js";
import {
  assertUpdaterManifestChannel,
  loadUpdaterTrust,
  resolveUpdaterChannel,
  verifyUpdaterSignature,
} from "./lib/updater-trust.js";
import { COM0COM_SOURCE_ASSET_NAME, verifyCom0comSource } from "./verify-com0com-source.mjs";

const ROOT = resolve(import.meta.dirname, "..");

function readFiles(assetsDir) {
  return readdirSync(assetsDir)
    .map((name) => join(assetsDir, name))
    .filter((path) => statSync(path).isFile());
}

/**
 * Verify every catalogued updater artifact, then write exactly one channel
 * manifest into the release asset set:
 * - stable releases write `latest.json` (channel "stable")
 * - alpha/beta/rc releases write `prerelease.json` (channel "prerelease")
 *
 * The other channel's manifest is never written here and its presence in the
 * asset directory is rejected so a release cannot carry both channels.
 *
 * `signatureRunner` is injectable for unit tests; production uses the real
 * minisign CLI through verifyUpdaterSignature.
 */
export function assembleRelease({
  tag,
  version,
  assetsArg = "release-assets",
  root = ROOT,
  repository = process.env.GITHUB_REPOSITORY,
  signatureRunner,
  log = console.log,
  now = () => new Date(),
} = {}) {
  const assetsDir = resolve(root, assetsArg);

  if (!/^v\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(tag ?? "")) {
    throw new Error(`Invalid release tag: ${tag ?? "missing"}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`Tag/version mismatch: ${tag} vs ${version}`);
  }
  if (!repository) {
    throw new Error("GITHUB_REPOSITORY is required to assemble updater URLs.");
  }
  const channel = resolveUpdaterChannel(version);

  function files() {
    return readFiles(assetsDir);
  }

  function findOne(suffix) {
    const matches = files().filter((file) => basename(file).endsWith(suffix));
    if (matches.length !== 1) {
      throw new Error(`Expected exactly one release asset ending with ${suffix}, found ${matches.length}.`);
    }
    if (statSync(matches[0]).size <= 0) {
      throw new Error(`Release asset is empty: ${basename(matches[0])}`);
    }
    return matches[0];
  }

  for (const suffix of [
    "_x64-setup.exe",
    "_x64-setup.exe.sig",
    ".deb",
    ".deb.sig",
    ".rpm",
    ".rpm.sig",
    ".AppImage",
    ".AppImage.sig",
    "_aarch64.dmg",
    ".app.tar.gz",
    ".app.tar.gz.sig",
  ]) {
    findOne(suffix);
  }

  // Channel strictness: a release carries the manifest for its own channel and
  // nothing from the other channel. This catches a mis-staged asset set before
  // anything is signed/attested/published.
  const presentManifests = [channel.manifestFile, channel.otherManifestFile].filter((name) =>
    files().some((file) => basename(file) === name),
  );
  if (presentManifests.length > 0) {
    throw new Error(
      `Release assets must not already contain an updater manifest before assembly (found: ${presentManifests.join(", ")}).`,
    );
  }

  // The release workflow downloads and verifies the pinned com0com
  // corresponding-source archive before assembly. Verify the pin again here
  // so a tampered archive can never enter SHA256SUMS, attestation or the
  // published release even if that workflow step is bypassed or changed.
  const com0comSource = files().find((file) => basename(file) === COM0COM_SOURCE_ASSET_NAME);
  if (com0comSource) {
    const verified = verifyCom0comSource(com0comSource);
    log(`Pinned ${COM0COM_SOURCE_ASSET_NAME} verified (SHA-256 ${verified.sha256.toUpperCase()}).`);
  }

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

  // Publish only catalogued exact bundle targets; never add generic fallback keys.
  const updaterTargets = JSON.parse(readFileSync(resolve(root, "src-tauri/updater-targets.json"), "utf8"))
    .map(({ target, suffix }) => [target, suffix]);

  const platforms = {};
  const verifyDir = mkdtempSync(join(tmpdir(), "tauterm-signature-verify-"));
  try {
    for (const [target, suffix] of updaterTargets) {
      const artifact = findOne(suffix);
      const signaturePath = `${artifact}.sig`;
      if (statSync(signaturePath).size <= 0) {
        throw new Error(`Updater signature is empty: ${basename(signaturePath)}`);
      }

      // Tauri CLI writes .sig as base64(SignatureBox text). The updater runtime
      // expects that base64 form in the channel manifest, while minisign CLI
      // expects the decoded SignatureBox text.
      const encodedSignature = readFileSync(signaturePath, "utf8").trim();
      const decodedSignaturePath = join(verifyDir, `${basename(artifact)}.minisig`);
      writeFileSync(
        decodedSignaturePath,
        decodeTauriSignature(encodedSignature, basename(signaturePath)),
        "utf8",
      );

      const name = basename(artifact);
      const verified = verifyUpdaterSignature({
        trust,
        artifactPath: artifact,
        signaturePath: decodedSignaturePath,
        label: basename(artifact),
        runner: signatureRunner,
      });
      if (verified.usedBridgeKey) {
        log(
          `🔁 ${name} verified with declared bridge key ${verified.key.keyId ?? "(unknown key id)"}; the active key did not verify it.`,
        );
      }

      // The updater enforces `requireSignedVersion`, so publish only artifacts whose signature
      // covers exactly this version and file name.
      assertSignedArtifact(
        readFileSync(decodedSignaturePath, "utf8"),
        { label: basename(signaturePath), version, file: name },
      );
      platforms[target] = {
        signature: encodedSignature,
        url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
      };
    }
  } finally {
    rmSync(verifyDir, { recursive: true, force: true });
  }

  const manifest = {
    version,
    channel: channel.channel,
    notes: `See the GitHub release notes for ${tag}.`,
    pub_date: now().toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms,
  };
  assertUpdaterManifestChannel(manifest, { version, channel: channel.channel });
  const manifestPath = join(assetsDir, channel.manifestFile);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const checksumFiles = files()
    .filter((file) => basename(file) !== "SHA256SUMS")
    .sort((a, b) => basename(a).localeCompare(basename(b)));
  const checksums = checksumFiles
    .map((file) => {
      const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
      return `${hash}  ${basename(file)}`;
    })
    .join("\n");
  writeFileSync(join(assetsDir, "SHA256SUMS"), `${checksums}\n`, "utf8");

  log(
    `🎉 Verified ${updaterTargets.length} exact updater targets and assembled ${files().length} release files (${channel.channel} channel, ${channel.manifestFile}).`,
  );
  return { manifest, manifestFile: channel.manifestFile, channel: channel.channel };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const [tag, version, assetsArg = "release-assets"] = process.argv.slice(2);
    assembleRelease({ tag, version, assetsArg });
  } catch (error) {
    console.error(`❌ ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
