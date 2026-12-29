#!/usr/bin/env node
// Offline, runnable updater key-rotation drill (decision 24).
//
// Rehearses the bridge-release rotation procedure end to end without GitHub,
// release secrets or a real signing key:
// - generates ephemeral old/new minisign-shaped key pairs;
// - assembles a bridge release whose artifacts are signed with the OLD key
//   while the new public key is active in tauri.conf.json and the bridge file
//   declares the old key for the bridge version;
// - runs the real publish state machine (scripts/publish-release.mjs) with a
//   simulated GitHub/git transport, where the publish job's verifier invokes
//   the real verifyPublishedUpdater against the simulated public release;
// - proves the bridge key is accepted only for the declared bridge version,
//   that leaving the bridge file in place for the next release fails closed,
//   that old-key artifacts fail once the bridge file is removed, and that a
//   new-key-signed next release publishes normally.
//
// Cryptographic signature verification is represented by a policy-equivalent
// simulated minisign runner (it accepts the key that signed each fixture and
// rejects the other). Real signature parsing is covered by
// scripts/test-minisign-signature.mjs and scripts/test-updater-trust.mjs; the
// real release pipeline still uses the minisign CLI. No real keys or secrets
// are generated or stored: the ephemeral fixtures live in a temp directory that
// is removed when the drill ends.
//
// Run: npm run drill:updater-keys   (or: node scripts/drill-updater-key-rotation.mjs)

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assembleRelease } from "./assemble-release.js";
import { publishRelease } from "./publish-release.mjs";
import { verifyPublishedUpdater } from "./verify-published-updater.js";
import {
  PRERELEASE_CHANNEL_TAG,
  loadUpdaterTrust,
  resolveUpdaterChannel,
  updaterManifestUrl,
} from "./lib/updater-trust.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const REPO = "hamburger-os/TauTerm";
const SOURCE_SHA = "a".repeat(40);
const BRIDGE_VERSION = "0.9.0";
const NEXT_VERSION = "0.9.1";
const BRIDGE_TAG = `v${BRIDGE_VERSION}`;
const NEXT_TAG = `v${NEXT_VERSION}`;
const PREVIOUS_LATEST = "v0.0.1";
const CHANNEL_TAG = PRERELEASE_CHANNEL_TAG;

const ARTIFACT_BASES = [
  "TauTerm_9.9.9_x64-setup.exe",
  "TauTerm_9.9.9_amd64.deb",
  "TauTerm-9.9.9-1.x86_64.rpm",
  "TauTerm_9.9.9_amd64.AppImage",
  "TauTerm_9.9.9_aarch64.dmg",
  "TauTerm.app.tar.gz",
];

function ok(stdout = "", stderr = "") {
  return { status: 0, stdout, stderr };
}

function fail(status, stderr = "", stdout = "") {
  return { status, stdout, stderr };
}

function signalRegistry() {
  const handlers = new Map();
  return {
    on(signal, handler) {
      handlers.set(signal, [...(handlers.get(signal) ?? []), handler]);
    },
    off(signal, handler) {
      handlers.set(signal, (handlers.get(signal) ?? []).filter((entry) => entry !== handler));
    },
  };
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function generateEphemeralKey(label) {
  const keyId = randomBytes(8).toString("hex").toUpperCase();
  const keyBytes = Buffer.concat([Buffer.from("Ed", "latin1"), randomBytes(8), randomBytes(32)]);
  const publicKey = keyBytes.toString("base64");
  const text = `untrusted comment: minisign public key: ${keyId}\n${publicKey}\n`;
  return { label, keyId, publicKey, encoded: Buffer.from(text, "utf8").toString("base64") };
}

function artifactNames(version) {
  return ARTIFACT_BASES.map((base) => base.replaceAll("9.9.9", version));
}

function signatureText(name, version, signerLabel) {
  return [
    `untrusted comment: drill signature for ${name} (${signerLabel})`,
    "RWTESTsignaturebox",
    `trusted comment: version:${version} file:${name}`,
    "GLOBAL_SIGNATURE_PLACEHOLDER",
    "",
  ].join("\n");
}

function writeReleaseAssets(assetsDir, version, signer) {
  mkdirSync(assetsDir, { recursive: true });
  for (const name of artifactNames(version)) {
    writeFileSync(join(assetsDir, name), `drill artifact bytes for ${name} (${version})\n`);
  }
  for (const name of artifactNames(version)) {
    if (name.endsWith(".dmg")) continue; // only updater targets carry Tauri signatures
    writeFileSync(
      join(assetsDir, `${name}.sig`),
      Buffer.from(signatureText(name, version, signer.label), "utf8").toString("base64"),
    );
  }
}

function createSignerRunner(acceptedPublicKey) {
  const calls = [];
  const runner = (publicKey) => {
    calls.push(publicKey);
    return publicKey === acceptedPublicKey
      ? { status: 0, stdout: "", stderr: "" }
      : { status: 1, stdout: "", stderr: "Signature verification failed" };
  };
  return { runner, calls };
}

function makeAsset(path, id) {
  const bytes = readFileSync(path);
  // Mirror the modern GitHub release-asset shape the publish state machine
  // verifies: stable asset id plus SHA-256 digest, with raw bytes kept only for
  // the simulated asset-download endpoint and manifest verifier.
  const asset = {
    id,
    name: basename(path),
    size: bytes.length,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };
  Object.defineProperty(asset, "content", {
    value: bytes,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return asset;
}

/**
 * Minimal simulated GitHub + git transport for publishRelease. The real publish
 * state machine, manifest verification, and trust loader run on top of it.
 */
function createPublishWorld({ root, expectedSignerPublicKey }) {
  const world = {
    root,
    expectedSignerPublicKey,
    latestTag: PREVIOUS_LATEST,
    remoteTags: new Map(),
    localTags: new Map(),
    releases: [],
    nextId: 500,
    nextAssetId: 9000,
    calls: [],
    verifyLogs: [],
  };

  const fetchFromWorld = async (url) => {
    const parsed = new URL(String(url));
    const download = parsed.pathname.match(/^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\/([^/]+)$/);
    const latest = parsed.pathname.match(/^\/[^/]+\/[^/]+\/releases\/latest\/download\/([^/]+)$/);
    let release;
    let name;
    if (download) {
      release = world.releases.find((entry) => entry.tag_name === decodeURIComponent(download[1]));
      name = decodeURIComponent(download[2]);
    } else if (latest) {
      release = world.releases.find((entry) => entry.tag_name === world.latestTag);
      name = latest[1];
    } else {
      return new Response("not found", { status: 404 });
    }
    if (!release || release.draft === true) return new Response("not found", { status: 404 });
    const asset = (release.assets ?? []).find((entry) => entry.name === name);
    if (!asset) return new Response("not found", { status: 404 });
    return new Response(asset.content ?? "", { status: 200 });
  };

  world.run = async (command, args, context = {}) => {
    world.calls.push({ command, args, line: [command, ...args].join(" ") });

    if (command === "git") {
      if (args[0] === "ls-remote" && args[1] === "origin") {
        const pattern = args[2];
        if (pattern === "refs/heads/master") return ok(`${SOURCE_SHA}\trefs/heads/master\n`);
        const tag = world.remoteTags.get(pattern);
        if (!tag) return ok("");
        return ok(`${tag.objectSha}\t${pattern}\n${tag.peeledSha}\t${pattern}^{}\n`);
      }
      if (args[0] === "config") return ok();
      if (args[0] === "tag" && args[1] === "-a") {
        const tag = args[2];
        if (world.localTags.has(tag)) return fail(128, `fatal: tag '${tag}' already exists`);
        const objectSha = randomBytes(20).toString("hex");
        world.localTags.set(tag, { objectSha, peeledSha: args[3] });
        return ok();
      }
      if (args[0] === "rev-parse") {
        const name = args[1].startsWith("refs/tags/") ? args[1].slice("refs/tags/".length) : null;
        const local = name ? world.localTags.get(name) : null;
        return local ? ok(`${local.objectSha}\n`) : fail(128, `fatal: bad ref ${args[1]}`);
      }
      if (args[0] === "push") {
        const target = args[2];
        if (target.startsWith("refs/tags/")) {
          if (world.remoteTags.has(target)) return fail(1, `! [rejected] ${target} (already exists)`);
          const name = target.slice("refs/tags/".length);
          const local = world.localTags.get(name);
          if (!local) return fail(1, "fake git: no local tag to push");
          world.remoteTags.set(target, { ...local });
          return ok();
        }
        if (target.startsWith(":refs/tags/")) {
          const ref = target.slice(1);
          if (world.remoteTags.has(ref)) {
            world.remoteTags.delete(ref);
          }
          return ok();
        }
        return fail(1, `fake git: unsupported push ${target}`);
      }
      return fail(1, `fake git: unexpected args ${args.join(" ")}`);
    }

    if (command === "gh") {
      if (args[0] === "api") {
        let method = "GET";
        let endpoint = null;
        const fields = {};
        const headers = [];
        for (let index = 1; index < args.length; index += 1) {
          const arg = args[index];
          if (arg === "--paginate" || arg === "--slurp") continue;
          if (arg === "--method") {
            method = args[(index += 1)];
            continue;
          }
          if (arg === "-H" || arg === "--header") {
            headers.push(args[(index += 1)]);
            continue;
          }
          if (arg === "-F" || arg === "-f") {
            const pair = args[(index += 1)];
            const separator = pair.indexOf("=");
            fields[pair.slice(0, separator)] = pair.slice(separator + 1);
            continue;
          }
          if (arg.startsWith("repos/")) {
            endpoint = arg;
            continue;
          }
          return fail(1, `fake gh api: unexpected arg ${arg}`);
        }
        if (endpoint === `repos/${REPO}/releases?per_page=100` && method === "GET") {
          return ok(JSON.stringify([world.releases]));
        }
        if (endpoint === `repos/${REPO}/releases/latest` && method === "GET") {
          const latest = world.releases.find(
            (release) => release.tag_name === world.latestTag && release.draft !== true,
          );
          return latest ? ok(JSON.stringify(latest)) : fail(1, "gh: Not Found (HTTP 404)");
        }
        const assetMatch = endpoint?.match(/^repos\/[^/]+\/[^/]+\/releases\/assets\/([^/?]+)$/);
        if (assetMatch && method === "GET") {
          if (!headers.some((header) => /^Accept:\s*application\/octet-stream$/i.test(header))) {
            return fail(1, "fake gh api: asset download requires Accept: application/octet-stream");
          }
          const assetId = decodeURIComponent(assetMatch[1]);
          let found = null;
          for (const release of world.releases) {
            for (const asset of release.assets ?? []) {
              if (asset && String(asset.id) === assetId) {
                found = asset;
                break;
              }
            }
            if (found) break;
          }
          if (!found) return fail(1, "gh: Not Found (HTTP 404)");
          if (context.stdoutFile) {
            writeFileSync(context.stdoutFile, found.content ?? "");
            return ok("");
          }
          return ok(String(found.content ?? ""));
        }
        const releaseMatch = endpoint?.match(/^repos\/[^/]+\/[^/]+\/releases\/([^/?]+)$/);
        if (releaseMatch) {
          const id = decodeURIComponent(releaseMatch[1]);
          const index = world.releases.findIndex((release) => String(release.id) === id);
          if (index < 0) return fail(1, "gh: Not Found (HTTP 404)");
          const release = world.releases[index];
          if (method === "DELETE") {
            world.releases.splice(index, 1);
            return ok();
          }
          if (method === "PATCH") {
            for (const [key, value] of Object.entries(fields)) {
              if (key === "draft" || key === "prerelease") release[key] = value === "true";
              else if (key === "make_latest") {
                if (value === "true") world.latestTag = release.tag_name;
              } else return fail(1, `fake gh api PATCH: unsupported field ${key}`);
            }
            return ok(JSON.stringify(release));
          }
        }
        return fail(1, `fake gh api: unsupported ${method} ${endpoint}`);
      }

      if (args[0] === "release" && args[1] === "create") {
        let index = 2;
        const tag = args[index++];
        const options = { draft: false, prerelease: false, notesFile: null, target: null, title: null };
        const assetPaths = [];
        while (index < args.length) {
          const arg = args[index++];
          if (arg === "--target") options.target = args[index++];
          else if (arg === "--title") options.title = args[index++];
          else if (arg === "--notes-file") options.notesFile = args[index++];
          else if (arg === "--draft") options.draft = true;
          else if (arg === "--prerelease") options.prerelease = true;
          else if (arg.startsWith("--latest=")) continue;
          else assetPaths.push(arg);
        }
        if (world.releases.some((release) => release.tag_name === tag)) {
          return fail(1, `gh: a release already exists for tag ${tag}`);
        }
        const body = readFileSync(options.notesFile, "utf8");
        const release = {
          id: world.nextId++,
          tag_name: tag,
          name: options.title ?? tag,
          body,
          draft: options.draft === true,
          prerelease: options.prerelease === true,
          target_commitish: options.target,
          assets: assetPaths.map((path) => makeAsset(path, world.nextAssetId++)),
        };
        world.releases.push(release);
        if (tag === CHANNEL_TAG) {
          world.remoteTags.set(`refs/tags/${tag}`, {
            objectSha: randomBytes(20).toString("hex"),
            peeledSha: options.target ?? SOURCE_SHA,
          });
        }
        return ok(`https://github.com/${REPO}/releases/tag/${tag}\n`);
      }

      if (args[0] === "release" && args[1] === "upload") {
        const tag = args[2];
        const paths = args.slice(3).filter((arg) => arg !== "--clobber");
        const release = world.releases.find((entry) => entry.tag_name === tag);
        if (!release) return fail(1, "gh: Not Found (HTTP 404)");
        release.assets = Array.isArray(release.assets) ? release.assets : [];
        for (const path of paths) {
          const asset = makeAsset(path, world.nextAssetId++);
          const existing = release.assets.findIndex((entry) => entry.name === asset.name);
          if (existing >= 0) release.assets.splice(existing, 1);
          release.assets.push(asset);
        }
        return ok();
      }

      if (args[0] === "release" && args[1] === "download") {
        const tag = args[2];
        let directory = ".";
        let pattern = null;
        for (let index = 3; index < args.length; index += 1) {
          if (args[index] === "--pattern") pattern = args[(index += 1)];
          else if (args[index] === "--dir") directory = args[(index += 1)];
        }
        const release = world.releases.find((entry) => entry.tag_name === tag);
        const asset = release?.assets?.find((entry) => entry.name === pattern);
        if (!asset) return fail(1, `gh: no asset ${pattern}`);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, asset.name), asset.content ?? "");
        return ok();
      }

      if (args[0] === "release" && args[1] === "delete-asset") {
        const release = world.releases.find((entry) => entry.tag_name === args[2]);
        const index = (release?.assets ?? []).findIndex((asset) => asset.name === args[3]);
        if (index < 0) return fail(1, "gh: asset not found (HTTP 404)");
        release.assets.splice(index, 1);
        return ok();
      }

      if (args[0] === "release" && args[1] === "delete") {
        const index = world.releases.findIndex((entry) => entry.tag_name === args[2]);
        if (index < 0) return fail(1, "gh: Not Found (HTTP 404)");
        world.releases.splice(index, 1);
        if (args.includes("--cleanup-tag")) world.remoteTags.delete(`refs/tags/${args[2]}`);
        return ok();
      }
      return fail(1, `fake gh: unexpected args ${args.join(" ")}`);
    }

    if (command === "node") {
      if (args[0] === "scripts/release-notes.js") {
        return ok(`## TauTerm ${args[1]}\n\n- Offline key-rotation drill fixture.\n`);
      }
      if (args[0] === "scripts/verify-published-updater.js") {
        try {
          const signer = createSignerRunner(world.expectedSignerPublicKey);
          await verifyPublishedUpdater({
            manifestUrl: args[1],
            version: args[2],
            tag: args[3],
            repository: REPO,
            root,
            fetchImpl: fetchFromWorld,
            signatureRunner: signer.runner,
            log: (line) => world.verifyLogs.push(line),
            attempts: 1,
            retryDelayMs: 0,
            sleepImpl: async () => {},
          });
          return ok("verified\n");
        } catch (error) {
          return fail(2, `${error.message}\n`);
        }
      }
      return fail(1, `fake node: unexpected args ${args.join(" ")}`);
    }

    return fail(127, `fake world: unexpected command ${command} ${args.join(" ")}`);
  };

  return world;
}

async function publishWithWorld({ world, root, assetsDir, version, tag, prerelease = false, attempt = "1" }) {
  const logs = [];
  const result = await publishRelease({
    env: {
      GITHUB_REPOSITORY: REPO,
      TAG: tag,
      VERSION: version,
      SOURCE_SHA,
      PRERELEASE: prerelease ? "true" : "false",
      GITHUB_RUN_ID: "9001",
      GITHUB_RUN_ATTEMPT: attempt,
    },
    root,
    releaseAssetsDir: assetsDir,
    run: (command, args) => world.run(command, args),
    signals: signalRegistry(),
    log: (line) => logs.push(line),
    sleep: async () => {},
    retryDelayMs: 0,
  });
  return { result, logs };
}

/**
 * Run the drill. Returns `{ passed, total, proofs }`; throws on the first
 * broken invariant. All fixtures are ephemeral and removed afterwards.
 */
export async function runUpdaterKeyRotationDrill({ log = (line) => console.log(line) } = {}) {
  log("TauTerm updater key-rotation drill (offline, ephemeral keys, no release secrets)");
  log("");

  const tempRoot = mkdtempSync(join(tmpdir(), "tauterm-key-rotation-drill-"));
  const proofs = [];
  const prove = (message) => {
    proofs.push(message);
    log(`  ✅ ${message}`);
  };

  try {
    // -- 1. Ephemeral keys -------------------------------------------------
    const oldKey = generateEphemeralKey("old");
    const newKey = generateEphemeralKey("new");
    assert.notEqual(oldKey.keyId, newKey.keyId);
    log(`[1/8] Generated ephemeral keys: old=${oldKey.keyId}, new=${newKey.keyId}`);

    const root = join(tempRoot, "repo");
    mkdirSync(join(root, "src-tauri"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "src-tauri/updater-targets.json"),
      join(root, "src-tauri/updater-targets.json"),
    );
    // Bridge PR: active public key is NEW; old public key is trusted only for
    // the declared bridge version.
    writeFileSync(
      join(root, "src-tauri/tauri.conf.json"),
      JSON.stringify({ plugins: { updater: { pubkey: newKey.encoded } } }),
    );
    const bridgeTrust = {
      schemaVersion: 1,
      bridgeVersion: BRIDGE_VERSION,
      previousPublicKeys: [oldKey.encoded],
    };
    writeFileSync(
      join(root, "src-tauri/updater-bridge-pubkeys.json"),
      JSON.stringify(bridgeTrust),
    );

    // -- 2. Trust window ---------------------------------------------------
    const trust = loadUpdaterTrust({ root, version: BRIDGE_VERSION });
    assert.equal(trust.isBridge, true);
    assert.equal(trust.activeKey.keyId, newKey.keyId);
    assert.deepEqual(trust.previousKeys.map((key) => key.keyId), [oldKey.keyId]);
    assert.throws(
      () => loadUpdaterTrust({ root, version: NEXT_VERSION }),
      /declares a bridge release for 0\.9\.0, but this release is 0\.9\.1/,
    );
    prove("bridge trust file is honored only for its declared version 0.9.0; 0.9.1 fails closed");

    // -- 3. Bridge artifacts + assembly (old-key signed) -------------------
    const bridgeAssets = join(tempRoot, "bridge-assets");
    writeReleaseAssets(bridgeAssets, BRIDGE_VERSION, oldKey);
    const bridgeAssembleLogs = [];
    const bridgeAssemble = assembleRelease({
      tag: BRIDGE_TAG,
      version: BRIDGE_VERSION,
      assetsArg: bridgeAssets,
      root,
      repository: REPO,
      signatureRunner: createSignerRunner(oldKey.publicKey).runner,
      log: (line) => bridgeAssembleLogs.push(line),
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    assert.equal(bridgeAssemble.channel, "stable");
    assert.equal(bridgeAssemble.manifestFile, "latest.json");
    assert.ok(
      bridgeAssembleLogs.some((line) => line.includes("declared bridge release 0.9.0 also trusts previous key(s)")),
    );
    assert.ok(bridgeAssembleLogs.some((line) => line.includes("verified with declared bridge key")));
    prove("bridge manifest assembled; old-key artifacts verified through the declared bridge key only");

    // -- 4. Bridge publish through the real state machine ------------------
    const bridgeWorld = createPublishWorld({ root, expectedSignerPublicKey: oldKey.publicKey });
    const bridgePublish = await publishWithWorld({
      world: bridgeWorld,
      root,
      assetsDir: bridgeAssets,
      version: BRIDGE_VERSION,
      tag: BRIDGE_TAG,
    });
    assert.equal(bridgePublish.result.status, "published", bridgePublish.logs.join("\n"));
    assert.equal(bridgePublish.result.exitCode, 0);
    const bridgeRelease = bridgeWorld.releases.find((release) => release.tag_name === BRIDGE_TAG);
    assert.ok(bridgeRelease);
    assert.equal(bridgeRelease.draft, false);
    assert.equal(bridgeRelease.prerelease, false);
    assert.equal(bridgeWorld.latestTag, BRIDGE_TAG);
    assert.equal(bridgeWorld.verifyLogs.length > 0, true, "the publish job must have verified public endpoints");
    assert.ok(
      bridgeWorld.verifyLogs.some((line) => line.includes("verified with declared bridge key")),
      "public endpoint verification must report the bridge key",
    );
    prove("publish state machine published bridge 0.9.0; public endpoints verified with the old bridge key while the active key is new");

    // -- 5. Forgetting to remove the bridge file ---------------------------
    const oldSignedNextAssets = join(tempRoot, "next-assets-old");
    writeReleaseAssets(oldSignedNextAssets, NEXT_VERSION, oldKey);
    assert.throws(
      () =>
        assembleRelease({
          tag: NEXT_TAG,
          version: NEXT_VERSION,
          assetsArg: oldSignedNextAssets,
          root,
          repository: REPO,
          signatureRunner: createSignerRunner(oldKey.publicKey).runner,
          log: () => {},
        }),
      /declares a bridge release for 0\.9\.0, but this release is 0\.9\.1/,
    );
    prove("bridge file left in place for the next release (0.9.1) fails closed before signing/verification");

    // -- 6. Bridge removed, artifacts still old-key signed -----------------
    writeFileSync(
      join(root, "src-tauri/updater-bridge-pubkeys.json"),
      JSON.stringify({ schemaVersion: 1, bridgeVersion: null, previousPublicKeys: [] }),
    );
    assert.throws(
      () =>
        assembleRelease({
          tag: NEXT_TAG,
          version: NEXT_VERSION,
          assetsArg: oldSignedNextAssets,
          root,
          repository: REPO,
          signatureRunner: createSignerRunner(oldKey.publicKey).runner,
          log: () => {},
        }),
      /no trusted key verified the artifact \(active .*: Signature verification failed\)/,
    );
    prove("after the bridge file is removed, old-key-signed 0.9.1 artifacts are rejected (no hidden overlap)");

    // -- 7. Next release signed with the new key ---------------------------
    const newSignedNextAssets = join(tempRoot, "next-assets-new");
    writeReleaseAssets(newSignedNextAssets, NEXT_VERSION, newKey);
    const nextAssemble = assembleRelease({
      tag: NEXT_TAG,
      version: NEXT_VERSION,
      assetsArg: newSignedNextAssets,
      root,
      repository: REPO,
      signatureRunner: createSignerRunner(newKey.publicKey).runner,
      log: () => {},
      now: () => new Date("2026-01-02T00:00:00Z"),
    });
    assert.equal(nextAssemble.manifestFile, "latest.json");
    prove("0.9.1 assembles normally against the active new key once the bridge window is closed");

    // -- 8. Publish the next release with the new key ----------------------
    bridgeWorld.expectedSignerPublicKey = newKey.publicKey;
    bridgeWorld.verifyLogs = [];
    const nextPublish = await publishWithWorld({
      world: bridgeWorld,
      root,
      assetsDir: newSignedNextAssets,
      version: NEXT_VERSION,
      tag: NEXT_TAG,
    });
    assert.equal(nextPublish.result.status, "published", nextPublish.logs.join("\n"));
    assert.equal(bridgeWorld.latestTag, NEXT_TAG);
    assert.equal(bridgeWorld.releases.length, 2);
    const nextRelease = bridgeWorld.releases.find((release) => release.tag_name === NEXT_TAG);
    assert.equal(nextRelease.draft, false);
    assert.equal(nextRelease.prerelease, false);
    assert.ok(
      bridgeWorld.verifyLogs.some((line) => line.includes("active key") && !line.includes("declared bridge release")),
    );
    assert.equal(
      bridgeWorld.verifyLogs.some((line) => line.includes("verified with declared bridge key")),
      false,
      "a normal release must verify with the active key, not a retired bridge key",
    );
    prove("new-key-signed 0.9.1 publishes through the state machine and becomes latest without using the bridge key");

    // -- 9. Rotated release state sanity -----------------------------------
    assert.equal(resolveUpdaterChannel(BRIDGE_VERSION).channel, "stable");
    assert.equal(bridgeWorld.remoteTags.has(`refs/tags/${BRIDGE_TAG}`), true);
    assert.equal(bridgeWorld.remoteTags.has(`refs/tags/${NEXT_TAG}`), true);
    assert.equal(bridgeWorld.releases.some((release) => release.tag_name === CHANNEL_TAG), false);
    assert.equal(bridgeWorld.calls.some((call) => call.args.includes(CHANNEL_TAG)), false);
    prove("stable rotation releases never touch the prerelease channel or the stable updater URL scheme");

    log("");
    log(`Drill PASSED: ${proofs.length}/8 rotation proofs succeeded using ephemeral keys in a temp directory.`);
    log("No GitHub release, git push, real signing key, or release secret was used.");
    return { passed: proofs.length, total: 8, proofs };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  runUpdaterKeyRotationDrill().catch((error) => {
    console.error(`❌ Updater key-rotation drill FAILED: ${error?.message ?? error}`);
    if (process.env.TAUTERM_DRILL_DEBUG === "1") console.error(error?.stack ?? error);
    process.exitCode = 1;
  });
}
