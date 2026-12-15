// Tests for the explicit stable/prerelease updater channels (decision 23):
// channel helpers, manifest assembly, published-manifest verification and the
// bridge-key trust rules for prerelease versions.
//
// The tests deliberately avoid the network and the real minisign CLI: the
// assembly/verification entry points take an injectable signature runner and
// fetch implementation, so the real state machines run against fixture
// artifacts, signatures and manifests.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { assembleRelease } from "./assemble-release.js";
import { verifyPublishedUpdater } from "./verify-published-updater.js";
import {
  PRERELEASE_CHANNEL_TAG,
  loadUpdaterTrust,
  resolveUpdaterChannel,
  updaterManifestUrl,
} from "./lib/updater-trust.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const REPO = "hamburger-os/TauTerm";
const STABLE_VERSION = "9.9.9";
const STABLE_TAG = `v${STABLE_VERSION}`;
const PRERELEASE_VERSION = "9.9.10-rc.1";
const PRERELEASE_TAG = `v${PRERELEASE_VERSION}`;
const NEXT_PRERELEASE_VERSION = "9.9.10-rc.2";
const NEXT_PRERELEASE_TAG = `v${NEXT_PRERELEASE_VERSION}`;
const FIXED_NOW = () => new Date("2026-01-02T03:04:05.678Z");

function encodedKey(idHex, seedHex) {
  const key = Buffer.concat([
    Buffer.from("Ed", "latin1"),
    Buffer.from(idHex, "hex"),
    Buffer.from(seedHex.repeat(32).slice(0, 64), "hex"),
  ]);
  assert.equal(key.length, 42);
  const publicKey = key.toString("base64");
  const text = `untrusted comment: minisign public key: ${idHex.toUpperCase()}\n${publicKey}\n`;
  return { keyId: idHex.toUpperCase(), publicKey, encoded: Buffer.from(text, "utf8").toString("base64") };
}

const ACTIVE = encodedKey("1111111111111111", "ab");
const OLD = encodedKey("2222222222222222", "cd");
const NEW = encodedKey("3333333333333333", "ef");
const UNKNOWN = encodedKey("4444444444444444", "12");

const ARTIFACT_BASES = [
  "TauTerm_9.9.9_x64-setup.exe",
  "TauTerm_9.9.9_amd64.deb",
  "TauTerm-9.9.9-1.x86_64.rpm",
  "TauTerm_9.9.9_amd64.AppImage",
  "TauTerm_9.9.9_aarch64.dmg",
  "TauTerm.app.tar.gz",
];

function artifactNames(version) {
  return ARTIFACT_BASES.map((base) => base.replaceAll("9.9.9", version));
}

function signatureText(name, version) {
  return [
    `untrusted comment: fake signature for ${name}`,
    "RWTESTsignaturebox",
    `trusted comment: version:${version} file:${name}`,
    "GLOBAL_SIGNATURE_PLACEHOLDER",
    "",
  ].join("\n");
}

function encodeSignature(name, version) {
  return Buffer.from(signatureText(name, version), "utf8").toString("base64");
}

function writeReleaseAssets(assetsDir, version) {
  mkdirSync(assetsDir, { recursive: true });
  for (const name of artifactNames(version)) {
    writeFileSync(join(assetsDir, name), `artifact bytes for ${name}\n`);
  }
  for (const name of artifactNames(version)) {
    writeFileSync(join(assetsDir, `${name}.sig`), encodeSignature(name, version));
  }
}

function createFixtureRoot({ activeKey = ACTIVE, bridge } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tauterm-release-channel-"));
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  writeFileSync(
    join(root, "src-tauri/tauri.conf.json"),
    JSON.stringify({ plugins: { updater: { pubkey: activeKey.encoded } } }),
  );
  writeFileSync(
    join(root, "src-tauri/updater-bridge-pubkeys.json"),
    JSON.stringify(bridge ?? { schemaVersion: 1, bridgeVersion: null, previousPublicKeys: [] }),
  );
  cpSync(
    join(REPO_ROOT, "src-tauri/updater-targets.json"),
    join(root, "src-tauri/updater-targets.json"),
  );
  return root;
}

function acceptingKeys(...accepted) {
  const calls = [];
  const runner = (publicKey) => {
    calls.push(publicKey);
    return accepted.includes(publicKey)
      ? { status: 0, stdout: "", stderr: "" }
      : { status: 1, stdout: "", stderr: "Signature verification failed" };
  };
  return { runner, calls };
}

function createFetch({ manifest, manifestUrls, assetsDir }) {
  const requested = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    requested.push(href);
    const isManifest = manifestUrls.some((candidate) => href === candidate || href.endsWith(new URL(candidate).pathname));
    if (isManifest) {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    for (const entry of Object.values(manifest.platforms)) {
      const pathname = new URL(entry.url).pathname;
      if (href === entry.url || href.endsWith(pathname)) {
        return new Response(readFileSync(join(assetsDir, basename(pathname))), { status: 200 });
      }
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, requested };
}

async function withFixture(options, fn) {
  const root = createFixtureRoot(options);
  const work = mkdtempSync(join(tmpdir(), "tauterm-release-channel-assets-"));
  try {
    await fn({ root, work });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

function assemble({ root, assetsDir, version, tag, accepted, log }) {
  const fake = acceptingKeys(...(accepted ?? [ACTIVE.publicKey]));
  const result = assembleRelease({
    tag,
    version,
    assetsArg: assetsDir,
    root,
    repository: REPO,
    signatureRunner: fake.runner,
    log: log ?? (() => {}),
    now: FIXED_NOW,
  });
  return { result, runner: fake };
}

async function verify({ root, assetsDir, version, tag, manifestUrl, manifest, accepted, log }) {
  const manifestForFetch = manifest ?? JSON.parse(readFileSync(join(assetsDir, resolveUpdaterChannel(version).manifestFile), "utf8"));
  const manifestUrls = [
    updaterManifestUrl(REPO, version),
    updaterManifestUrl(REPO, version, { endpoint: true }),
    manifestUrl,
  ];
  const fetch = createFetch({ manifest: manifestForFetch, manifestUrls, assetsDir });
  const fake = acceptingKeys(...(accepted ?? [ACTIVE.publicKey]));
  const result = await verifyPublishedUpdater({
    manifestUrl,
    version,
    tag,
    repository: REPO,
    root,
    fetchImpl: fetch.fetchImpl,
    signatureRunner: fake.runner,
    log: log ?? (() => {}),
    attempts: 1,
    retryDelayMs: 0,
    sleepImpl: async () => {},
  });
  return { result, runner: fake, fetch };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("channel selection maps versions, manifests and endpoints explicitly", () => {
  assert.deepEqual(resolveUpdaterChannel(STABLE_VERSION), {
    channel: "stable",
    version: STABLE_VERSION,
    tag: STABLE_TAG,
    manifestFile: "latest.json",
    otherManifestFile: "prerelease.json",
    channelTag: null,
  });
  for (const version of ["0.7.0-alpha.1", "0.7.0-beta.2", "0.7.0-rc.3"]) {
    const channel = resolveUpdaterChannel(version);
    assert.equal(channel.channel, "prerelease");
    assert.equal(channel.manifestFile, "prerelease.json");
    assert.equal(channel.otherManifestFile, "latest.json");
    assert.equal(channel.channelTag, PRERELEASE_CHANNEL_TAG);
  }
  assert.throws(() => resolveUpdaterChannel("0.7"), /Invalid release version/);
  assert.throws(() => resolveUpdaterChannel("0.7.0-rc1"), /Invalid release version/);

  assert.equal(
    updaterManifestUrl(REPO, STABLE_VERSION),
    `https://github.com/${REPO}/releases/download/${STABLE_TAG}/latest.json`,
  );
  assert.equal(
    updaterManifestUrl(REPO, STABLE_VERSION, { endpoint: true }),
    `https://github.com/${REPO}/releases/latest/download/latest.json`,
  );
  assert.equal(
    updaterManifestUrl(REPO, PRERELEASE_VERSION),
    `https://github.com/${REPO}/releases/download/${PRERELEASE_TAG}/prerelease.json`,
  );
  assert.equal(
    updaterManifestUrl(REPO, PRERELEASE_VERSION, { endpoint: true }),
    `https://github.com/${REPO}/releases/download/${PRERELEASE_CHANNEL_TAG}/prerelease.json`,
  );
  assert.throws(() => updaterManifestUrl("not-a-repo", STABLE_VERSION), /Invalid GITHUB_REPOSITORY/);
});

test("checked-in updater profiles embed exactly the explicit stable and prerelease endpoints", () => {
  const base = JSON.parse(readFileSync(join(REPO_ROOT, "src-tauri/tauri.conf.json"), "utf8"));
  const prereleaseProfile = JSON.parse(
    readFileSync(join(REPO_ROOT, "src-tauri/tauri.prerelease.conf.json"), "utf8"),
  );
  const stableUrl = updaterManifestUrl(REPO, "0.0.0", { endpoint: true });
  const prereleaseUrl = updaterManifestUrl(REPO, "0.0.0-rc.1", { endpoint: true });
  assert.deepEqual(base.plugins.updater.endpoints, [stableUrl]);
  assert.deepEqual(prereleaseProfile.plugins.updater.endpoints, [prereleaseUrl]);
  assert.equal(base.plugins.updater.requireSignedVersion, true);
  assert.equal(base.plugins.updater.pubkey.length > 0, true);
  // The overlay must only override endpoints (deep merge keeps pubkey,
  // requireSignedVersion and windows from the base config at build time).
  assert.deepEqual(Object.keys(prereleaseProfile.plugins.updater), ["endpoints"]);
  // These suffixes mirror UpdaterChannel::from_endpoints in updater_policy.rs.
  assert.equal(stableUrl.endsWith("/releases/latest/download/latest.json"), true);
  assert.equal(
    prereleaseUrl.endsWith("/releases/download/updater-prerelease/prerelease.json"),
    true,
  );
});

test("stable assembly writes latest.json with an explicit stable channel", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, STABLE_VERSION);
    const logs = [];
    const { result } = assemble({
      root,
      assetsDir,
      version: STABLE_VERSION,
      tag: STABLE_TAG,
      log: (line) => logs.push(line),
    });
    assert.equal(result.channel, "stable");
    assert.equal(result.manifestFile, "latest.json");
    const manifest = JSON.parse(readFileSync(join(assetsDir, "latest.json"), "utf8"));
    assert.equal(manifest.version, STABLE_VERSION);
    assert.equal(manifest.channel, "stable");
    assert.equal(manifest.pub_date, "2026-01-02T03:04:05Z");
    assert.deepEqual(Object.keys(manifest.platforms), [
      "windows-x86_64-nsis",
      "linux-x86_64-deb",
      "linux-x86_64-rpm",
      "linux-x86_64-appimage",
      "darwin-aarch64-app",
    ]);
    for (const entry of Object.values(manifest.platforms)) {
      assert.ok(entry.url.startsWith(`https://github.com/${REPO}/releases/download/${STABLE_TAG}/`));
      assert.ok(entry.signature.length > 0);
    }
    assert.equal(manifest.platforms["windows-x86_64-nsis"].url.endsWith("_x64-setup.exe"), true);
    assert.equal(
      JSON.parse(readFileSync(join(assetsDir, "latest.json"), "utf8")).version,
      STABLE_VERSION,
    );
    let threw = false;
    try {
      readFileSync(join(assetsDir, "prerelease.json"));
    } catch {
      threw = true;
    }
    assert.equal(threw, true, "stable assembly must not write prerelease.json");
    const checksums = readFileSync(join(assetsDir, "SHA256SUMS"), "utf8");
    assert.ok(checksums.includes("  latest.json\n"));
    assert.ok(logs.some((line) => line.includes("Updater channel: stable (manifest latest.json)")));
    assert.ok(logs.some((line) => line.includes("(stable channel, latest.json)")));
  });
});

test("prerelease assembly writes prerelease.json with an explicit prerelease channel", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, PRERELEASE_VERSION);
    const logs = [];
    const { result } = assemble({
      root,
      assetsDir,
      version: PRERELEASE_VERSION,
      tag: PRERELEASE_TAG,
      log: (line) => logs.push(line),
    });
    assert.equal(result.channel, "prerelease");
    assert.equal(result.manifestFile, "prerelease.json");
    const manifest = JSON.parse(readFileSync(join(assetsDir, "prerelease.json"), "utf8"));
    assert.equal(manifest.version, PRERELEASE_VERSION);
    assert.equal(manifest.channel, "prerelease");
    for (const entry of Object.values(manifest.platforms)) {
      assert.ok(entry.url.startsWith(`https://github.com/${REPO}/releases/download/${PRERELEASE_TAG}/`));
    }
    assert.throws(() => readFileSync(join(assetsDir, "latest.json")), /ENOENT/);
    const checksums = readFileSync(join(assetsDir, "SHA256SUMS"), "utf8");
    assert.ok(checksums.includes("  prerelease.json\n"));
    assert.ok(logs.some((line) => line.includes("Updater channel: prerelease (manifest prerelease.json)")));
    assert.ok(logs.some((line) => line.includes("(prerelease channel, prerelease.json)")));
  });
});

test("assembly refuses a release asset set that already contains any updater manifest", async () => {
  await withFixture({}, async ({ root, work }) => {
    const stableAssets = join(work, "stable");
    writeReleaseAssets(stableAssets, STABLE_VERSION);
    writeFileSync(join(stableAssets, "latest.json"), "{}\n");
    assert.throws(
      () => assemble({ root, assetsDir: stableAssets, version: STABLE_VERSION, tag: STABLE_TAG }),
      /must not already contain an updater manifest before assembly \(found: latest\.json\)/,
    );

    const prereleaseAssets = join(work, "prerelease");
    writeReleaseAssets(prereleaseAssets, PRERELEASE_VERSION);
    writeFileSync(join(prereleaseAssets, "latest.json"), "{}\n");
    assert.throws(
      () =>
        assemble({
          root,
          assetsDir: prereleaseAssets,
          version: PRERELEASE_VERSION,
          tag: PRERELEASE_TAG,
        }),
      /must not already contain an updater manifest before assembly \(found: latest\.json\)/,
    );
  });
});

test("stable verification accepts the tag-scoped manifest and the latest endpoint", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, STABLE_VERSION);
    assemble({ root, assetsDir, version: STABLE_VERSION, tag: STABLE_TAG });
    const urls = [
      updaterManifestUrl(REPO, STABLE_VERSION),
      updaterManifestUrl(REPO, STABLE_VERSION, { endpoint: true }),
    ];
    for (const manifestUrl of urls) {
      const logs = [];
      const { result, runner } = await verify({
        root,
        assetsDir,
        version: STABLE_VERSION,
        tag: STABLE_TAG,
        manifestUrl,
        log: (line) => logs.push(line),
      });
      assert.equal(result.channel, "stable");
      assert.equal(result.manifestFile, "latest.json");
      assert.ok(runner.calls.length >= 5);
      assert.ok(logs.some((line) => line.includes("Published stable updater endpoint is valid for TauTerm 9.9.9")));
    }
  });
});

test("prerelease verification accepts the tag-scoped manifest and the dedicated channel endpoint", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, PRERELEASE_VERSION);
    assemble({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG });
    const urls = [
      updaterManifestUrl(REPO, PRERELEASE_VERSION),
      updaterManifestUrl(REPO, PRERELEASE_VERSION, { endpoint: true }),
    ];
    for (const manifestUrl of urls) {
      const logs = [];
      const { result, runner } = await verify({
        root,
        assetsDir,
        version: PRERELEASE_VERSION,
        tag: PRERELEASE_TAG,
        manifestUrl,
        log: (line) => logs.push(line),
      });
      assert.equal(result.channel, "prerelease");
      assert.equal(result.manifestFile, "prerelease.json");
      assert.ok(runner.calls.length >= 5);
      assert.ok(logs.some((line) => line.includes("Published prerelease updater endpoint is valid for TauTerm 9.9.10-rc.1")));
    }
  });
});

test("stable and prerelease endpoints are not interchangeable", async () => {
  await withFixture({}, async ({ root, work }) => {
    const stableAssets = join(work, "stable");
    writeReleaseAssets(stableAssets, STABLE_VERSION);
    assemble({ root, assetsDir: stableAssets, version: STABLE_VERSION, tag: STABLE_TAG });
    const prereleaseChannelUrl = updaterManifestUrl(REPO, PRERELEASE_VERSION, { endpoint: true });

    // Stable version against the prerelease channel endpoint: rejected before any fetch.
    const stableAttempt = createFetch({
      manifest: JSON.parse(readFileSync(join(stableAssets, "latest.json"), "utf8")),
      manifestUrls: [prereleaseChannelUrl],
      assetsDir: stableAssets,
    });
    await assert.rejects(
      verifyPublishedUpdater({
        manifestUrl: prereleaseChannelUrl,
        version: STABLE_VERSION,
        tag: STABLE_TAG,
        repository: REPO,
        root,
        fetchImpl: stableAttempt.fetchImpl,
        signatureRunner: acceptingKeys(ACTIVE.publicKey).runner,
        log: () => {},
        attempts: 1,
        retryDelayMs: 0,
      }),
      /is not a stable endpoint/,
    );
    assert.equal(stableAttempt.requested.length, 0, "endpoint validation happens before fetching");

    const prereleaseAssets = join(work, "prerelease");
    writeReleaseAssets(prereleaseAssets, PRERELEASE_VERSION);
    assemble({ root, assetsDir: prereleaseAssets, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG });
    const prereleaseManifest = JSON.parse(readFileSync(join(prereleaseAssets, "prerelease.json"), "utf8"));
    for (const wrongUrl of [
      `https://github.com/${REPO}/releases/latest/download/latest.json`,
      `https://github.com/${REPO}/releases/download/${PRERELEASE_TAG}/latest.json`,
      `https://github.com/${REPO}/releases/download/${PRERELEASE_TAG}/prerelease.json?x=1`,
      `https://github.com/${REPO}/releases/download/${STABLE_TAG}/prerelease.json`,
    ]) {
      const attempt = createFetch({
        manifest: prereleaseManifest,
        manifestUrls: [wrongUrl],
        assetsDir: prereleaseAssets,
      });
      await assert.rejects(
        verifyPublishedUpdater({
          manifestUrl: wrongUrl,
          version: PRERELEASE_VERSION,
          tag: PRERELEASE_TAG,
          repository: REPO,
          root,
          fetchImpl: attempt.fetchImpl,
          signatureRunner: acceptingKeys(ACTIVE.publicKey).runner,
          log: () => {},
          attempts: 1,
          retryDelayMs: 0,
        }),
        /is not a prerelease endpoint/,
        wrongUrl,
      );
      assert.equal(attempt.requested.length, 0, `rejected URL must not be fetched: ${wrongUrl}`);
    }
  });
});

test("published manifest version and channel fields are enforced", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, PRERELEASE_VERSION);
    assemble({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG });
    const original = JSON.parse(readFileSync(join(assetsDir, "prerelease.json"), "utf8"));
    const tagUrl = updaterManifestUrl(REPO, PRERELEASE_VERSION);

    const wrongChannel = { ...original, channel: "stable" };
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: wrongChannel }),
      /does not match the prerelease channel/,
    );

    const missingChannel = { ...original };
    delete missingChannel.channel;
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: missingChannel }),
      /does not match the prerelease channel/,
    );

    const wrongVersion = { ...original, version: STABLE_VERSION };
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: wrongVersion }),
      /waiting for 9\.9\.10-rc\.1/,
    );

    const wrongArtifactHost = structuredClone(original);
    wrongArtifactHost.platforms["windows-x86_64-nsis"].url =
      `https://example.invalid/${PRERELEASE_TAG}/TauTerm_9.9.10-rc.1_x64-setup.exe`;
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: wrongArtifactHost }),
      /must use https:\/\/github\.com/,
    );

    const wrongArtifactTag = structuredClone(original);
    wrongArtifactTag.platforms["windows-x86_64-nsis"].url = wrongArtifactTag.platforms[
      "windows-x86_64-nsis"
    ].url.replace(PRERELEASE_TAG, STABLE_TAG);
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: wrongArtifactTag }),
      /does not point to the expected/,
    );

    const wrongSignedVersion = structuredClone(original);
    const target = "windows-x86_64-nsis";
    const name = basename(new URL(wrongSignedVersion.platforms[target].url).pathname);
    wrongSignedVersion.platforms[target].signature = encodeSignature(name, STABLE_VERSION);
    await assert.rejects(
      verify({ root, assetsDir, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG, manifestUrl: tagUrl, manifest: wrongSignedVersion }),
      /covers version 9\.9\.9, expected 9\.9\.10-rc\.1/,
    );
  });
});

test("prerelease bridge trust accepts old-key signatures only for the declared bridge version", async () => {
  const bridge = {
    schemaVersion: 1,
    bridgeVersion: PRERELEASE_VERSION,
    previousPublicKeys: [OLD.encoded],
  };
  await withFixture({ activeKey: NEW, bridge }, async ({ root, work }) => {
    const assetsDir = join(work, "bridge-assets");
    writeReleaseAssets(assetsDir, PRERELEASE_VERSION);
    const logs = [];
    const { result, runner } = assemble({
      root,
      assetsDir,
      version: PRERELEASE_VERSION,
      tag: PRERELEASE_TAG,
      accepted: [OLD.publicKey],
      log: (line) => logs.push(line),
    });
    assert.equal(result.channel, "prerelease");
    assert.equal(result.manifestFile, "prerelease.json");
    assert.ok(runner.calls.every((key) => key === NEW.publicKey || key === OLD.publicKey));
    assert.ok(logs.some((line) => line.includes("declared bridge release 9.9.10-rc.1 also trusts previous key(s)")));
    assert.ok(logs.some((line) => line.includes("verified with declared bridge key")));

    for (const manifestUrl of [
      updaterManifestUrl(REPO, PRERELEASE_VERSION),
      updaterManifestUrl(REPO, PRERELEASE_VERSION, { endpoint: true }),
    ]) {
      const verified = await verify({
        root,
        assetsDir,
        version: PRERELEASE_VERSION,
        tag: PRERELEASE_TAG,
        manifestUrl,
        accepted: [OLD.publicKey],
      });
      assert.equal(verified.result.channel, "prerelease");
    }

    // The bridge file must be removed for the next release: keeping it makes
    // trust loading fail closed before any artifact is accepted.
    assert.throws(
      () => loadUpdaterTrust({ root, version: NEXT_PRERELEASE_VERSION }),
      /declares a bridge release for 9\.9\.10-rc\.1, but this release is 9\.9\.10-rc\.2/,
    );
    const nextAssets = join(work, "next-assets");
    writeReleaseAssets(nextAssets, NEXT_PRERELEASE_VERSION);
    assert.throws(
      () =>
        assemble({
          root,
          assetsDir: nextAssets,
          version: NEXT_PRERELEASE_VERSION,
          tag: NEXT_PRERELEASE_TAG,
          accepted: [OLD.publicKey],
        }),
      /Bridge trust is valid only for its declared bridge release/,
    );

    // Next release PR removes the bridge file. Artifacts still signed with the
    // old key are then rejected; new-key-signed artifacts publish normally.
    writeFileSync(
      join(root, "src-tauri/updater-bridge-pubkeys.json"),
      JSON.stringify({ schemaVersion: 1, bridgeVersion: null, previousPublicKeys: [] }),
    );
    assert.throws(
      () =>
        assemble({
          root,
          assetsDir: nextAssets,
          version: NEXT_PRERELEASE_VERSION,
          tag: NEXT_PRERELEASE_TAG,
          accepted: [OLD.publicKey],
        }),
      /no trusted key verified the artifact \(active 3333333333333333: Signature verification failed\)/,
    );
    const next = assemble({
      root,
      assetsDir: nextAssets,
      version: NEXT_PRERELEASE_VERSION,
      tag: NEXT_PRERELEASE_TAG,
      accepted: [NEW.publicKey],
    });
    assert.equal(next.result.channel, "prerelease");
    const verifiedNext = await verify({
      root,
      assetsDir: nextAssets,
      version: NEXT_PRERELEASE_VERSION,
      tag: NEXT_PRERELEASE_TAG,
      manifestUrl: updaterManifestUrl(REPO, NEXT_PRERELEASE_VERSION, { endpoint: true }),
      accepted: [NEW.publicKey],
    });
    assert.equal(verifiedNext.result.channel, "prerelease");
  });
});

test("unknown signing keys are rejected for prerelease artifacts", async () => {
  await withFixture({}, async ({ root, work }) => {
    const assetsDir = join(work, "assets");
    writeReleaseAssets(assetsDir, PRERELEASE_VERSION);
    assert.throws(
      () =>
        assemble({
          root,
          assetsDir,
          version: PRERELEASE_VERSION,
          tag: PRERELEASE_TAG,
          accepted: [UNKNOWN.publicKey],
        }),
      /no trusted key verified the artifact/,
    );
    // A manifest that points at artifacts the active key cannot verify is
    // rejected by the published-endpoint verifier as well.
    const validAssets = join(work, "valid-assets");
    writeReleaseAssets(validAssets, PRERELEASE_VERSION);
    assemble({ root, assetsDir: validAssets, version: PRERELEASE_VERSION, tag: PRERELEASE_TAG });
    await assert.rejects(
      verify({
        root,
        assetsDir: validAssets,
        version: PRERELEASE_VERSION,
        tag: PRERELEASE_TAG,
        manifestUrl: updaterManifestUrl(REPO, PRERELEASE_VERSION),
        accepted: [UNKNOWN.publicKey],
      }),
      /no trusted key verified the artifact/,
    );
  });
});

let passed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
    throw error;
  }
}
console.log(`\n✅ ${passed} updater release channel tests passed.`);
