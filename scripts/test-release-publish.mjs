import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defaultCommandRunner, publishRelease } from "./publish-release.mjs";

const REPO = "hamburger-os/TauTerm";
const VERSION = "9.9.9";
const TAG = `v${VERSION}`;
const SOURCE_SHA = "a".repeat(40);
const FOREIGN_TAG_SHA = "b".repeat(40);
const PREVIOUS_LATEST = "v1.0.0";
const ASSET_NAMES = ["TauTerm_9.9.9_x64-setup.exe", "latest.json"];
const CHECKSUMS_NAME = "SHA256SUMS";
const MARKER = "<!-- tauterm-release-run: 4242-1 -->";
const PRERELEASE_VERSION = "9.9.10-rc.1";
const PRERELEASE_TAG = `v${PRERELEASE_VERSION}`;
const PRERELEASE_ASSET_NAMES = [`TauTerm_${PRERELEASE_VERSION}_x64-setup.exe`, "prerelease.json"];
const CHANNEL_TAG = "updater-prerelease";
const CHANNEL_MARKER = "<!-- tauterm-updater-channel: prerelease -->";

function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Text(text) {
  return sha256Bytes(Buffer.from(text, "utf8"));
}

function withChecksums(names) {
  return [...names, CHECKSUMS_NAME].sort();
}

// Build a complete SHA256SUMS fixture, optionally dropping entries, overriding
// a hash, adding unknown/self entries, or appending a malformed line.
function checksumManifest(assetsDir, names, options = {}) {
  const lines = [];
  for (const name of [...names].sort()) {
    if ((options.missing ?? []).includes(name)) continue;
    const digest = options.override?.[name] ?? sha256Bytes(readFileSync(join(assetsDir, name)));
    lines.push(`${digest}  ${name}`);
  }
  for (const name of options.extra ?? []) lines.push(`${sha256Text(`extra:${name}`)}  ${name}`);
  if (options.self) lines.push(`${sha256Text(CHECKSUMS_NAME)}  ${CHECKSUMS_NAME}`);
  if (options.raw) lines.push(options.raw);
  return `${lines.join("\n")}\n`;
}

function manifestContent(version, channel) {
  return JSON.stringify({
    version,
    channel,
    notes: `fake ${channel} manifest`,
    pub_date: "2026-01-01T00:00:00Z",
    platforms: {},
  });
}

function assetContent(name, version, channel) {
  if (name === "latest.json") return manifestContent(version, "stable");
  if (name === "prerelease.json") return manifestContent(version, "prerelease");
  return `content of ${name}`;
}

function ok(stdout = "", stderr = "") {
  return { status: 0, stdout, stderr };
}

function fail(status, stderr = "", stdout = "") {
  return { status, stdout, stderr };
}

function createSignals() {
  const handlers = new Map();
  return {
    on(signal, handler) {
      handlers.set(signal, [...(handlers.get(signal) ?? []), handler]);
    },
    off(signal, handler) {
      handlers.set(signal, (handlers.get(signal) ?? []).filter((entry) => entry !== handler));
    },
    emit(signal) {
      for (const handler of [...(handlers.get(signal) ?? [])]) handler(signal);
    },
  };
}

function draftRelease(overrides = {}) {
  return {
    id: 77,
    tag_name: TAG,
    name: TAG,
    body: "stale draft",
    draft: true,
    prerelease: false,
    target_commitish: SOURCE_SHA,
    assets: [{ name: "partial.bin", size: 12 }],
    ...overrides,
  };
}

function publishedRelease(overrides = {}) {
  return {
    id: 70,
    tag_name: TAG,
    name: TAG,
    body: "already published",
    draft: false,
    prerelease: false,
    target_commitish: SOURCE_SHA,
    assets: [{ name: "asset.bin", size: 12 }],
    ...overrides,
  };
}

function assetFromPath(path, id) {
  const bytes = readFileSync(path);
  const asset = {
    id,
    name: basename(path),
    size: bytes.length,
    digest: `sha256:${sha256Bytes(bytes)}`,
  };
  // The simulated release API exposes name/size/digest/id like GitHub does;
  // raw bytes stay available only to the fake asset-download endpoint and to
  // channel-manifest assertions that need the uploaded content.
  Object.defineProperty(asset, "content", {
    value: bytes.toString("utf8"),
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return asset;
}

function createWorld(initial = {}) {
  const world = {
    version: initial.version ?? VERSION,
    tag: initial.tag ?? (initial.version ? `v${initial.version}` : TAG),
    assetNames: initial.assetNames ?? (initial.version ? PRERELEASE_ASSET_NAMES : ASSET_NAMES),
    masterSha: initial.masterSha ?? SOURCE_SHA,
    previousLatestTag: initial.latestTag ?? PREVIOUS_LATEST,
    latestTag: initial.latestTag ?? PREVIOUS_LATEST,
    remoteTags: new Map(initial.remoteTags ?? []),
    releases: (initial.releases ?? []).map((release) => structuredClone(release)),
    localTags: new Map(),
    nextReleaseId: initial.nextReleaseId ?? 500,
    nextAssetId: initial.nextAssetId ?? 9000,
    tagCounter: 0,
    verificationFailures: new Set(initial.verificationFailures ?? []),
    onCall: initial.onCall ?? null,
    calls: [],
    deletes: [],
    tagDeletes: [],
    creates: [],
    uploads: [],
    channelDeletes: [],
    emitSignal: () => {},
  };

  world.defaultRun = async (command, args, context = {}) => {
    if (command === "git") {
      if (args[0] === "ls-remote" && args[1] === "origin") {
        const pattern = args[2];
        if (pattern === "refs/heads/master") {
          return ok(`${world.masterSha}\trefs/heads/master\n`);
        }
        if (pattern === `refs/tags/${world.tag}`) {
          const tag = world.remoteTags.get(pattern);
          if (!tag) return ok("");
          return ok(`${tag.objectSha}\t${pattern}\n${tag.peeledSha}\t${pattern}^{}\n`);
        }
        return fail(1, `fake git: unsupported ls-remote pattern ${pattern}`);
      }
      if (args[0] === "config") return ok();
      if (args[0] === "tag" && args[1] === "-a") {
        const tag = args[2];
        if (world.localTags.has(tag)) return fail(128, `fatal: tag '${tag}' already exists`);
        world.tagCounter += 1;
        const objectSha = createHash("sha1")
          .update(`tag:${tag}:${world.tagCounter}:${args[3]}`)
          .digest("hex");
        world.localTags.set(tag, { objectSha, peeledSha: args[3] });
        return ok();
      }
      if (args[0] === "rev-parse") {
        const ref = args[1];
        const name = ref.startsWith("refs/tags/") ? ref.slice("refs/tags/".length) : null;
        const local = name ? world.localTags.get(name) : null;
        if (!local) return fail(128, `fatal: ambiguous argument '${ref}'`);
        return ok(`${local.objectSha}\n`);
      }
      if (args[0] === "push") {
        const target = args[2];
        if (target === `refs/tags/${world.tag}`) {
          if (world.remoteTags.has(target)) {
            return fail(1, `! [rejected] ${world.tag} -> ${world.tag} (already exists)\nerror: failed to push some refs`);
          }
          const local = world.localTags.get(world.tag);
          if (!local) return fail(1, "fake git: no local tag to push");
          world.remoteTags.set(target, { ...local });
          return ok(`To github.com/${REPO}.git\n * [new tag] ${world.tag} -> ${world.tag}\n`);
        }
        if (target === `:refs/tags/${world.tag}`) {
          const ref = `refs/tags/${world.tag}`;
          if (!world.remoteTags.has(ref)) {
            return ok("remote: warning: deleting a non-existent ref\n");
          }
          world.remoteTags.delete(ref);
          world.tagDeletes.push(world.tag);
          return ok(`To github.com/${REPO}.git\n - [deleted] ${world.tag}\n`);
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
          // `--paginate --slurp` returns an array of pages.
          return ok(JSON.stringify([world.releases]));
        }
        if (endpoint === `repos/${REPO}/releases/latest` && method === "GET") {
          const latest = world.releases.find(
            (release) => release.tag_name === world.latestTag && release.draft !== true,
          );
          if (!latest) return fail(1, "gh: Not Found (HTTP 404)");
          return ok(JSON.stringify(latest));
        }
        const assetMatch = endpoint?.match(
          new RegExp(`^repos/${REPO.replace("/", "\\/")}/releases/assets/([^/?]+)$`),
        );
        if (assetMatch && method === "GET") {
          if (!headers.some((header) => /^Accept:\s*application\/octet-stream$/i.test(header))) {
            return fail(1, `fake gh api: asset download must request application/octet-stream (got ${headers.join(", ")})`);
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
          const content = found.content ?? "";
          if (context.stdoutFile) {
            writeFileSync(context.stdoutFile, content);
            return ok("");
          }
          return ok(content);
        }
        const releaseMatch = endpoint?.match(new RegExp(`^repos/${REPO.replace("/", "\\/")}/releases/([^/?]+)$`));
        if (releaseMatch) {
          const id = decodeURIComponent(releaseMatch[1]);
          const index = world.releases.findIndex((release) => String(release.id) === id);
          if (index < 0) return fail(1, "gh: Not Found (HTTP 404)");
          if (method === "DELETE") {
            const [removed] = world.releases.splice(index, 1);
            world.deletes.push(removed.id);
            if (removed.tag_name === world.latestTag) world.latestTag = world.previousLatestTag;
            return ok();
          }
          if (method === "PATCH") {
            const release = world.releases[index];
            for (const [key, value] of Object.entries(fields)) {
              if (key === "draft" || key === "prerelease") release[key] = value === "true";
              else if (key === "make_latest") {
                if (value === "true") world.latestTag = release.tag_name;
                else if (value === "false") release.makeLatestFalse = true;
              } else {
                return fail(1, `fake gh api PATCH: unsupported field ${key}`);
              }
            }
            return ok(JSON.stringify(release));
          }
          return fail(1, `fake gh api: unsupported method ${method}`);
        }
        return fail(1, `fake gh api: unsupported endpoint ${endpoint}`);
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
          else if (arg.startsWith("--latest=")) options.latest = arg.endsWith("=true");
          else assetPaths.push(arg);
        }
        if (world.releases.some((release) => release.tag_name === tag)) {
          return fail(1, `gh: Validation Failed (HTTP 422): a release already exists for tag ${tag}`);
        }
        if (!options.notesFile) return fail(1, "fake gh release create: missing --notes-file");
        const body = readFileSync(options.notesFile, "utf8");
        const assets = assetPaths.map((path) => assetFromPath(path, world.nextAssetId++));
        const release = {
          id: world.nextReleaseId++,
          tag_name: tag,
          name: options.title ?? tag,
          body,
          draft: options.draft === true,
          prerelease: options.prerelease === true,
          target_commitish: options.target,
          assets,
        };
        if (tag === CHANNEL_TAG) {
          // `gh release create` also creates the channel tag when it does not
          // exist yet; the channel tag never moves afterwards.
          world.remoteTags.set(`refs/tags/${tag}`, {
            objectSha: createHash("sha1").update(`channel-tag:${tag}`).digest("hex"),
            peeledSha: options.target ?? SOURCE_SHA,
          });
        }
        world.releases.push(release);
        world.creates.push(release);
        return ok(`https://github.com/${REPO}/releases/tag/${tag}\n`);
      }

      if (args[0] === "release" && args[1] === "upload") {
        const tag = args[2];
        const paths = [];
        let clobber = false;
        for (const arg of args.slice(3)) {
          if (arg === "--clobber") clobber = true;
          else if (arg.startsWith("--")) return fail(1, `fake gh release upload: unsupported flag ${arg}`);
          else paths.push(arg);
        }
        if (paths.length === 0) return fail(1, "fake gh release upload: no assets given");
        const release = world.releases.find((entry) => entry.tag_name === tag);
        if (!release) return fail(1, "gh: Not Found (HTTP 404)");
        release.assets = Array.isArray(release.assets) ? release.assets : [];
        for (const path of paths) {
          const asset = assetFromPath(path, world.nextAssetId++);
          const existing = release.assets.findIndex((entry) => entry.name === asset.name);
          if (existing >= 0 && !clobber) {
            return fail(1, `gh: asset ${asset.name} already exists (use --clobber)`);
          }
          if (existing >= 0) release.assets.splice(existing, 1);
          release.assets.push(asset);
          world.uploads.push({ tag, name: asset.name, size: asset.size });
        }
        return ok(`https://github.com/${REPO}/releases/download/${tag}/${basename(paths[0])}\n`);
      }

      if (args[0] === "release" && args[1] === "download") {
        const tag = args[2];
        let directory = ".";
        let pattern = null;
        for (let index = 3; index < args.length; index += 1) {
          const arg = args[index];
          if (arg === "--pattern") pattern = args[(index += 1)];
          else if (arg === "--dir") directory = args[(index += 1)];
          else if (arg === "--clobber" || arg === "--skip-existing") continue;
          else return fail(1, `fake gh release download: unsupported flag ${arg}`);
        }
        const release = world.releases.find((entry) => entry.tag_name === tag);
        if (!release) return fail(1, "gh: Not Found (HTTP 404)");
        const matching = (release.assets ?? []).filter(
          (asset) => !pattern || asset.name === pattern || asset.name.endsWith(pattern.replace(/^\*/, "")),
        );
        if (matching.length === 0) return fail(1, `gh: no assets match the pattern: ${pattern}`);
        mkdirSync(directory, { recursive: true });
        for (const asset of matching) {
          writeFileSync(join(directory, asset.name), asset.content ?? "");
        }
        return ok();
      }

      if (args[0] === "release" && args[1] === "delete-asset") {
        const tag = args[2];
        const name = args[3];
        const release = world.releases.find((entry) => entry.tag_name === tag);
        if (!release) return fail(1, "gh: Not Found (HTTP 404)");
        const index = (release.assets ?? []).findIndex((asset) => asset.name === name);
        if (index < 0) return fail(1, `gh: asset ${name} not found on release ${tag} (HTTP 404)`);
        release.assets.splice(index, 1);
        return ok();
      }

      if (args[0] === "release" && args[1] === "delete") {
        const tag = args[2];
        let cleanupTag = false;
        for (const arg of args.slice(3)) {
          if (arg === "--yes" || arg === "-y") continue;
          if (arg === "--cleanup-tag") cleanupTag = true;
          else return fail(1, `fake gh release delete: unsupported flag ${arg}`);
        }
        const index = world.releases.findIndex((entry) => entry.tag_name === tag);
        if (index < 0) return fail(1, "gh: Not Found (HTTP 404)");
        world.releases.splice(index, 1);
        if (cleanupTag) world.remoteTags.delete(`refs/tags/${tag}`);
        world.channelDeletes.push(tag);
        return ok();
      }
      return fail(1, `fake gh: unexpected args ${args.join(" ")}`);
    }

    if (command === "node") {
      if (args[0] === "scripts/release-notes.js") {
        return ok(`## TauTerm ${args[1]}\n\n- Fake release change.\n`);
      }
      if (args[0] === "scripts/verify-published-updater.js") {
        const url = args[1];
        const version = args[2];
        const tag = args[3];
        const prerelease = version.includes("-");
        const kind = prerelease
          ? url.includes(`/releases/download/${CHANNEL_TAG}/prerelease.json`)
            ? "prerelease-channel"
            : "prerelease-tag"
          : url.includes("/releases/latest/download/")
            ? "latest"
            : "tag";
        if (world.verificationFailures.has(kind)) {
          return fail(3, `fake verifier: ${kind} endpoint not ready (exit 3)`);
        }
        const release = world.releases.find((entry) => entry.tag_name === tag);
        if (prerelease) {
          if (kind === "prerelease-tag") {
            if (!release || release.draft === true) {
              return fail(3, "fake verifier: tag-scoped prerelease manifest is not public");
            }
          } else {
            const channelRelease = world.releases.find((entry) => entry.tag_name === CHANNEL_TAG);
            const manifestAsset = channelRelease?.assets?.find((asset) => asset.name === "prerelease.json");
            let manifest = null;
            try {
              manifest = JSON.parse(manifestAsset?.content ?? "");
            } catch {
              manifest = null;
            }
            if (
              !channelRelease ||
              channelRelease.prerelease !== true ||
              channelRelease.draft === true ||
              !manifestAsset ||
              manifest?.version !== version ||
              manifest?.channel !== "prerelease"
            ) {
              return fail(
                3,
                `fake verifier: prerelease channel manifest is not published for ${version} (got ${manifest?.version ?? "missing"}/${manifest?.channel ?? "missing"})`,
              );
            }
          }
        } else if (kind === "latest" && world.latestTag !== tag) {
          return fail(3, `fake verifier: /releases/latest is ${world.latestTag}, expected ${tag}`);
        }
        return ok(`OK ${kind}\n`);
      }
      return fail(1, `fake node: unexpected args ${args.join(" ")}`);
    }

    return fail(127, `fake world: unexpected command ${command} ${args.join(" ")}`);
  };

  world.run = async (command, args, context = {}) => {
    const call = {
      command,
      args,
      line: [command, ...args].join(" "),
      stdoutFile: context.stdoutFile ?? null,
    };
    world.calls.push(call);
    if (world.onCall) {
      const handled = await world.onCall({ call, world, context });
      if (handled !== undefined) return handled;
    }
    return world.defaultRun(command, args, context);
  };

  return world;
}

async function runPublish(world, root, { env = {}, ...rest } = {}) {
  const signals = createSignals();
  const logs = [];
  world.emitSignal = (signal) => signals.emit(signal);
  const result = await publishRelease({
    env: {
      GITHUB_REPOSITORY: REPO,
      TAG: world.tag,
      VERSION: world.version,
      SOURCE_SHA,
      PRERELEASE: world.version.includes("-") ? "true" : "false",
      GITHUB_RUN_ID: "4242",
      GITHUB_RUN_ATTEMPT: "1",
      ...env,
    },
    root,
    releaseAssetsDir: join(root, "release-assets"),
    run: (command, args, context) => world.run(command, args, context),
    signals,
    log: (line) => logs.push(line),
    sleep: async () => {},
    retryDelayMs: 0,
    ...rest,
  });
  return { result, logs };
}

async function withSetup(initial, fn) {
  const root = mkdtempSync(join(tmpdir(), "tauterm-publish-test-"));
  const assets = join(root, "release-assets");
  mkdirSync(assets, { recursive: true });
  const version = initial.version ?? VERSION;
  const channel = version.includes("-") ? "prerelease" : "stable";
  const assetNames =
    initial.assetNames ?? (version === VERSION ? ASSET_NAMES : version === PRERELEASE_VERSION ? PRERELEASE_ASSET_NAMES : []);
  for (const name of assetNames) {
    writeFileSync(join(assets, name), assetContent(name, version, channel));
  }
  if (initial.checksums !== "missing") {
    const manifest =
      typeof initial.checksums === "function"
        ? initial.checksums({ assetNames, assets })
        : checksumManifest(assets, assetNames, initial.checksums ?? {});
    writeFileSync(join(assets, CHECKSUMS_NAME), manifest, "utf8");
  }
  try {
    const world = createWorld(initial);
    await fn({ world, root, assets });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const isReleaseCreate = (call) =>
  call.command === "gh" && call.args[0] === "release" && call.args[1] === "create";
const isReleaseDelete = (call) =>
  call.command === "gh" &&
  call.args[0] === "api" &&
  call.args[1] === "--method" &&
  call.args[2] === "DELETE" &&
  call.args.some((arg) => arg.includes("/releases/"));
const isTagPush = (call) =>
  call.command === "git" && call.args[0] === "push" && call.args[2] === `refs/tags/${TAG}`;
const isTagDelete = (call) =>
  call.command === "git" && call.args[0] === "push" && call.args[2] === `:refs/tags/${TAG}`;
const isTagCreate = (call) => call.command === "git" && call.args[0] === "tag";
const isVerify = (call) =>
  call.command === "node" && call.args[0] === "scripts/verify-published-updater.js";
const isReleaseList = (call) =>
  call.command === "gh" &&
  call.args[0] === "api" &&
  call.args.some((arg) => arg.startsWith(`repos/${REPO}/releases?`));

function countCalls(world, predicate) {
  return world.calls.filter(predicate).length;
}

function assertCleanRemote(world) {
  assert.equal(world.releases.length, 0, "no GitHub Release should remain");
  assert.equal(world.remoteTags.has(`refs/tags/${TAG}`), false, "the release tag should be rolled back");
}

const scenarios = [];
function scenario(name, fn) {
  scenarios.push({ name, fn });
}

scenario("stable release is published, verified and promoted to latest", async () => {
  await withSetup({}, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(result.exitCode, 0);
    assert.equal(world.releases.length, 1);
    const release = world.releases[0];
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    assert.equal(release.tag_name, TAG);
    assert.equal(release.name, TAG);
    assert.equal(release.target_commitish, SOURCE_SHA);
    assert.equal(world.latestTag, TAG);
    assert.ok(release.body.includes("## TauTerm 9.9.9"));
    assert.ok(release.body.endsWith(`${MARKER}\n`), "release body must carry this run's marker");
    assert.deepEqual(
      release.assets.map((asset) => asset.name).sort(),
      withChecksums(ASSET_NAMES),
    );
    assert.deepEqual([...world.remoteTags.keys()], [`refs/tags/${TAG}`]);
    assert.equal(world.remoteTags.get(`refs/tags/${TAG}`).peeledSha, SOURCE_SHA);
    assert.equal(result.rollback.attempted, false);
    assert.equal(countCalls(world, isReleaseDelete), 0);
    assert.equal(countCalls(world, isTagDelete), 0);
    assert.ok(
      logs.some((line) =>
        line.includes("Local SHA256SUMS covers all 2 staged release asset(s) and matches their bytes."),
      ),
    );
    assert.ok(
      logs.some((line) =>
        line.includes(
          "Verified 3 uploaded release asset(s) against local bytes: 3 via GitHub digest, 0 via download+hash.",
        ),
      ),
    );
    const uploadVerifyLogIndex = logs.findIndex((line) =>
      line.includes("Verified 3 uploaded release asset(s) against local bytes"),
    );
    const makePublicLogIndex = logs.findIndex((line) => line.includes("draft=false"));
    assert.ok(
      uploadVerifyLogIndex >= 0 && makePublicLogIndex > uploadVerifyLogIndex,
      "uploaded assets must be verified before the release is made public",
    );

    const verifyCalls = world.calls.filter(isVerify);
    assert.equal(verifyCalls.length, 2);
    assert.ok(verifyCalls[0].args[1].endsWith(`/releases/download/${TAG}/latest.json`));
    assert.ok(verifyCalls[1].args[1].endsWith(`/releases/latest/download/latest.json`));

    // Public assets are verified before make_latest=true, and the tag-scoped
    // verification happens while latest still points at the previous release.
    const makeLatestFalse = world.calls.findIndex(
      (call) =>
        call.command === "gh" &&
        call.args[0] === "api" &&
        call.args[2] === "PATCH" &&
        call.args.includes("make_latest=false"),
    );
    const makeLatestTrue = world.calls.findIndex(
      (call) =>
        call.command === "gh" &&
        call.args[0] === "api" &&
        call.args[2] === "PATCH" &&
        call.args.includes("make_latest=true"),
    );
    const tagVerifyIndex = world.calls.findIndex(
      (call) => isVerify(call) && call.args[1].includes(`/releases/download/${TAG}/`),
    );
    assert.ok(makeLatestFalse >= 0 && tagVerifyIndex > makeLatestFalse && makeLatestTrue > tagVerifyIndex);
  });
});

scenario("prerelease publishes prerelease.json and a dedicated channel pointer without touching stable latest", async () => {
  await withSetup({ version: PRERELEASE_VERSION }, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(result.exitCode, 0);
    // One versioned prerelease plus the shared channel-pointer release.
    assert.equal(world.releases.length, 2);
    const release = world.releases.find((entry) => entry.tag_name === PRERELEASE_TAG);
    const channelRelease = world.releases.find((entry) => entry.tag_name === CHANNEL_TAG);
    assert.ok(release && channelRelease);

    assert.equal(release.draft, false);
    assert.equal(release.prerelease, true);
    assert.equal(release.name, PRERELEASE_TAG);
    assert.ok(release.body.includes("## TauTerm " + PRERELEASE_VERSION));
    assert.ok(release.body.includes("<!-- tauterm-release-run: 4242-1 -->"));
    assert.deepEqual(
      release.assets.map((asset) => asset.name).sort(),
      withChecksums(PRERELEASE_ASSET_NAMES),
    );
    assert.equal(release.assets.some((asset) => asset.name === "latest.json"), false);

    assert.equal(channelRelease.draft, false);
    assert.equal(channelRelease.prerelease, true);
    assert.ok(channelRelease.body.includes(CHANNEL_MARKER));
    const channelManifest = JSON.parse(
      channelRelease.assets.find((asset) => asset.name === "prerelease.json").content,
    );
    assert.equal(channelManifest.version, PRERELEASE_VERSION);
    assert.equal(channelManifest.channel, "prerelease");

    // Stable channel untouched: latest stays on the previous stable release and
    // there is no latest.json / make_latest=true anywhere in this run.
    assert.equal(world.latestTag, PREVIOUS_LATEST);
    assert.equal(world.releases.some((entry) => entry.tag_name === TAG), false);
    const patches = world.calls.filter(
      (call) => call.command === "gh" && call.args[0] === "api" && call.args[2] === "PATCH",
    );
    assert.equal(patches.length, 1);
    assert.ok(patches[0].args.includes("make_latest=false"));
    assert.ok(patches[0].args.includes("prerelease=true"));

    const createCalls = world.calls.filter(isReleaseCreate);
    assert.equal(createCalls.length, 2);
    assert.ok(createCalls[0].args.includes("--draft"));
    assert.ok(createCalls[0].args.includes("--prerelease"));
    assert.ok(createCalls[1].args.includes(CHANNEL_TAG));
    assert.ok(createCalls[1].args.includes("--prerelease"));
    assert.ok(createCalls[1].args.includes("--latest=false"));

    const verifyCalls = world.calls.filter(isVerify);
    assert.equal(verifyCalls.length, 2);
    assert.ok(verifyCalls[0].args[1].endsWith(`/releases/download/${PRERELEASE_TAG}/prerelease.json`));
    assert.ok(verifyCalls[1].args[1].endsWith(`/releases/download/${CHANNEL_TAG}/prerelease.json`));
    assert.equal(verifyCalls.some((call) => call.args[1].includes("latest.json")), false);

    assert.deepEqual(
      world.remoteTags.has(`refs/tags/${PRERELEASE_TAG}`) &&
        world.remoteTags.has(`refs/tags/${CHANNEL_TAG}`),
      true,
    );
    assert.equal(world.deletes.length, 0);
    assert.equal(world.tagDeletes.length, 0);
    assert.equal(world.channelDeletes.length, 0);
  });
});

scenario("tag-scoped public verification failure rolls back the public release and tag", async () => {
  await withSetup({ verificationFailures: ["tag"] }, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 3, "the failing command's exit status must be preserved");
    assert.match(result.error, /exit status 3/);
    assertCleanRemote(world);
    assert.equal(world.latestTag, PREVIOUS_LATEST);
    assert.equal(countCalls(world, isReleaseDelete), 1);
    assert.equal(countCalls(world, isTagDelete), 1);
    assert.equal(result.rollback.removedReleaseIds.length, 1);
    assert.equal(result.rollback.deletedTag, true);
    assert.deepEqual(result.rollback.warnings, []);
    assert.ok(logs.some((line) => line.includes("original exit status 3 is preserved")));
  });
});

scenario("latest manifest verification failure rolls back release and tag", async () => {
  await withSetup({ verificationFailures: ["latest"] }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 3);
    assertCleanRemote(world);
    assert.equal(world.latestTag, PREVIOUS_LATEST);
    assert.equal(countCalls(world, isReleaseDelete), 1);
    assert.equal(countCalls(world, isTagDelete), 1);
    assert.equal(result.rollback.deletedTag, true);
  });
});

scenario("release create failure after a partial upload is rolled back by marker", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        assert.equal(created.status, 0);
        // Simulate an upload interruption: the draft exists with only some assets.
        world.releases.at(-1).assets = world.releases.at(-1).assets.slice(0, 1);
        return fail(7, "simulated upload interruption");
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(world.creates.length, 1);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 7);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(result.rollback.removedReleaseIds.length, 1);
      assert.ok(logs.some((line) => line.includes("Rolled back release")));
      assert.ok(logs.some((line) => line.includes("original exit status 7 is preserved")));
    },
  );
});

scenario("release exists even though gh release create exited non-zero (lost response)", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        assert.equal(created.status, 0);
        return fail(1, "gh: HTTP 502 Bad Gateway (response lost after upload)");
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(world.creates.length, 1);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
    },
  );
});

scenario("release create failure before any release exists rolls back only the tag", async () => {
  await withSetup(
    {
      onCall: async ({ call }) => {
        if (!isReleaseCreate(call)) return undefined;
        return fail(5, "gh: simulated failure before the release was created");
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 5);
      assert.equal(world.creates.length, 0);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 0);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(result.rollback.removedReleaseIds.length, 0);
      assert.equal(result.rollback.deletedTag, true);
    },
  );
});

scenario("tag push failure after the ref was created is rolled back by tag object id", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isTagPush(call)) return undefined;
        const pushed = await world.defaultRun(call.command, call.args);
        assert.equal(pushed.status, 0);
        return fail(7, "simulated network failure after the tag ref was updated");
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 7);
      // The hook saw the push create the ref; rollback must then remove it.
      assert.equal(world.localTags.has(TAG), true);
      assert.equal(countCalls(world, isReleaseCreate), 0);
      assert.equal(countCalls(world, isTagDelete), 1);
      assertCleanRemote(world);
      assert.equal(result.rollback.deletedTag, true);
    },
  );
});

scenario("tag push failure when the remote tag is foreign never deletes that tag", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isTagPush(call)) return undefined;
        // Another actor owns the remote tag; our push was rejected.
        world.remoteTags.set(`refs/tags/${TAG}`, {
          objectSha: FOREIGN_TAG_SHA,
          peeledSha: SOURCE_SHA,
        });
        return fail(7, "! [rejected] tag already exists");
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 7);
      assert.equal(countCalls(world, isTagDelete), 0);
      assert.equal(countCalls(world, isReleaseDelete), 0);
      assert.equal(world.remoteTags.get(`refs/tags/${TAG}`).objectSha, FOREIGN_TAG_SHA);
      assert.equal(result.rollback.deletedTag, false);
      assert.ok(result.rollback.warnings.some((line) => line.includes("leaving it untouched")));
      assert.ok(logs.some((line) => line.includes("leaving it untouched")));
    },
  );
});

scenario("pre-existing non-empty draft blocks publish and is never deleted or overwritten", async () => {
  const existing = draftRelease({ id: 77, assets: [{ name: "partial.bin", size: 12 }] });
  await withSetup({ releases: [existing] }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /will not be deleted or overwritten/);
    assert.deepEqual(world.releases, [existing]);
    assert.equal(world.creates.length, 0);
    assert.equal(world.localTags.size, 0);
    assert.equal(countCalls(world, isReleaseDelete), 0);
    assert.equal(countCalls(world, isTagDelete), 0);
    assert.equal(countCalls(world, isTagCreate), 0);
  });
});

scenario("pre-existing published release blocks publish and is never touched", async () => {
  const existing = publishedRelease();
  await withSetup({ releases: [existing] }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.match(result.error, /already exists and will not be deleted/);
    assert.deepEqual(world.releases, [existing]);
    assert.equal(countCalls(world, isReleaseDelete), 0);
    assert.equal(countCalls(world, isTagDelete), 0);
    assert.equal(world.creates.length, 0);
  });
});

scenario("pre-existing tag blocks publish and is never deleted", async () => {
  await withSetup(
    {
      remoteTags: [
        [
          `refs/tags/${TAG}`,
          { objectSha: FOREIGN_TAG_SHA, peeledSha: SOURCE_SHA },
        ],
      ],
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(result.error, /already exists.*immutable/);
      assert.equal(countCalls(world, isTagDelete), 0);
      assert.equal(countCalls(world, isReleaseDelete), 0);
      assert.equal(world.remoteTags.get(`refs/tags/${TAG}`).objectSha, FOREIGN_TAG_SHA);
      assert.equal(world.creates.length, 0);
    },
  );
});

scenario("stale empty draft is removed explicitly before anything is created", async () => {
  const stale = draftRelease({
    id: 55,
    body: "stale empty draft",
    assets: [],
  });
  await withSetup({ releases: [stale] }, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(world.releases.length, 1);
    assert.notEqual(world.releases[0].id, 55);
    assert.equal(world.releases[0].draft, false);
    assert.deepEqual(world.deletes, [55]);
    const deleteIndex = world.calls.findIndex(
      (call) => isReleaseDelete(call) && call.args.some((arg) => arg.endsWith("/releases/55")),
    );
    const tagCreateIndex = world.calls.findIndex(isTagCreate);
    assert.ok(deleteIndex >= 0 && tagCreateIndex > deleteIndex, "stale draft must be removed before tag creation");
    assert.ok(logs.some((line) => line.includes("Removing stale empty draft release 55")));
  });
});

scenario("same-tag non-empty draft appearing between prepare and publish blocks, foreign draft kept", async () => {
  const foreign = draftRelease({ id: 88, body: "created by someone else", assets: [{ name: "x.bin", size: 4 }] });
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        // The prepare job saw no release; a same-tag draft now exists.
        world.releases.push(structuredClone(foreign));
        return world.defaultRun(call.command, call.args);
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.deepEqual(world.releases, [foreign], "the foreign draft must remain untouched");
      assert.equal(countCalls(world, isReleaseDelete), 0);
      assert.equal(countCalls(world, isTagDelete), 1, "the tag created by this run is rolled back");
      assert.equal(world.remoteTags.has(`refs/tags/${TAG}`), false);
      assert.equal(result.rollback.deletedTag, true);
      assert.ok(logs.some((line) => line.includes("Creating draft release")));
    },
  );
});

scenario("foreign release appearing after our draft is created fails verification and is kept", async () => {
  const ourId = 500;
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        assert.equal(created.status, 0);
        world.releases.push(
          publishedRelease({ id: 99, body: "foreign release", draft: false, assets: [{ name: "foreign.bin", size: 3 }] }),
        );
        return created;
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(result.error, /Expected exactly one draft release/);
      assert.equal(world.releases.length, 1);
      assert.equal(world.releases[0].id, 99);
      assert.equal(world.releases[0].body, "foreign release");
      assert.deepEqual(world.deletes, [ourId]);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(world.remoteTags.has(`refs/tags/${TAG}`), false);
    },
  );
});

scenario("uploaded asset set mismatch fails verification and rolls back", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        world.releases.at(-1).assets.push({ name: "unexpected.bin", size: 5 });
        return created;
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(result.error, /Uploaded release asset set differs/);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
    },
  );
});

scenario("real command runner redirects binary stdout to stdoutFile without text decoding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tauterm-publish-runner-"));
  try {
    const outPath = join(dir, "asset.bin");
    const bytes = [0x00, 0x01, 0x7f, 0x80, 0xff, 0xfe, 0x0d, 0x0a];
    const result = await defaultCommandRunner()(
      process.execPath,
      [
        "-e",
        `process.stdout.write(Buffer.from([${bytes.join(",")}])); process.stderr.write("binary fixture");`,
      ],
      { stdoutFile: outPath },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "binary fixture");
    assert.equal(result.stdout, "");
    assert.deepEqual([...readFileSync(outPath)], bytes);
    assert.equal(
      createHash("sha256").update(readFileSync(outPath)).digest("hex"),
      createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
    );

    const failing = await defaultCommandRunner()(
      process.execPath,
      ["-e", 'process.stdout.write("partial"); process.exit(7);'],
      { stdoutFile: join(dir, "partial.bin") },
    );
    assert.equal(failing.status, 7);
    assert.equal(readFileSync(join(dir, "partial.bin"), "utf8"), "partial");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Local SHA256SUMS coverage and post-upload asset verification
// ---------------------------------------------------------------------------

scenario("missing local SHA256SUMS fails before any command or remote mutation", async () => {
  await withSetup({ checksums: "missing" }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /missing SHA256SUMS/);
    assert.equal(world.calls.length, 0, "local checksum validation must run before any command");
    assert.equal(result.rollback.attempted, false);
    assert.equal(world.localTags.size, 0);
    assert.equal(world.remoteTags.size, 0);
    assert.equal(world.releases.length, 0);
  });
});

scenario("local SHA256SUMS missing an asset is rejected before any command", async () => {
  await withSetup(
    {
      checksums: ({ assetNames, assets }) =>
        checksumManifest(assets, assetNames, { missing: ["latest.json"] }),
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.match(result.error, /SHA256SUMS does not cover staged release asset\(s\): latest\.json/);
      assert.equal(world.calls.length, 0);
      assert.equal(result.rollback.attempted, false);
      assert.equal(world.localTags.size, 0);
    },
  );
});

scenario("local SHA256SUMS hash mismatch is rejected before any command", async () => {
  await withSetup(
    {
      checksums: ({ assetNames, assets }) =>
        checksumManifest(assets, assetNames, {
          override: { [ASSET_NAMES[0]]: "0".repeat(64) },
        }),
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.match(
        result.error,
        /SHA256SUMS entry for TauTerm_9\.9\.9_x64-setup\.exe does not match the staged bytes/,
      );
      assert.equal(world.calls.length, 0);
      assert.equal(result.rollback.attempted, false);
    },
  );
});

scenario("malformed, unknown or self-referential SHA256SUMS entries fail before any command", async () => {
  const cases = [
    { label: "malformed line", options: { raw: "not a checksum line" }, pattern: /is malformed/ },
    { label: "unknown asset", options: { extra: ["stray.bin"] }, pattern: /not a staged release asset/ },
    { label: "self entry", options: { self: true }, pattern: /must not list itself/ },
  ];
  for (const entry of cases) {
    await withSetup(
      {
        checksums: ({ assetNames, assets }) => checksumManifest(assets, assetNames, entry.options),
      },
      async ({ world, root }) => {
        const { result } = await runPublish(world, root);
        assert.equal(result.status, "failed", entry.label);
        assert.equal(result.exitCode, 1, entry.label);
        assert.match(result.error, entry.pattern, entry.label);
        assert.equal(world.calls.length, 0, `${entry.label}: no command may run`);
        assert.equal(result.rollback.attempted, false, entry.label);
      },
    );
  }
});

scenario("a tampered com0com corresponding-source archive is rejected before any command", async () => {
  await withSetup(
    { assetNames: [...ASSET_NAMES, "com0com-3.0.0.0-source.zip"] },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.match(result.error, /Pinned com0com corresponding source verification failed:.*SHA-256 mismatch/);
      assert.equal(world.calls.length, 0, "the pin must be checked before any command");
      assert.equal(result.rollback.attempted, false);
      assert.equal(world.localTags.size, 0);
      assert.equal(world.releases.length, 0);
    },
  );
});

scenario("uploaded asset digest mismatch blocks promotion and rolls back", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        const asset = world.releases.at(-1).assets.find((entry) => entry.name === ASSET_NAMES[0]);
        asset.digest = `sha256:${"0".repeat(64)}`;
        return created;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.match(result.error, /SHA-256 mismatch: GitHub reports 0{64}/);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(
        world.calls.some(
          (call) => call.command === "gh" && call.args[0] === "api" && call.args[2] === "PATCH",
        ),
        false,
        "a mismatched draft must never be made public",
      );
      assert.equal(countCalls(world, isVerify), 0);
      assert.ok(logs.some((line) => line.includes("original exit status 1 is preserved")));
    },
  );
});

scenario("uploaded asset size mismatch blocks promotion and rolls back", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        const asset = world.releases.at(-1).assets.find((entry) => entry.name === ASSET_NAMES[0]);
        asset.size += 1;
        return created;
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(result.error, /size mismatch: remote \d+ bytes, local \d+ bytes/);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(
        world.calls.some(
          (call) => call.command === "gh" && call.args[0] === "api" && call.args[2] === "PATCH",
        ),
        false,
      );
    },
  );
});

scenario("missing GitHub asset digest falls back to downloading and hashing every uploaded asset", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        for (const asset of world.releases.at(-1).assets) delete asset.digest;
        return created;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "published", logs.join("\n"));
      assert.equal(result.exitCode, 0);
      assert.equal(world.latestTag, TAG);
      const downloads = world.calls.filter(
        (call) =>
          call.command === "gh" &&
          call.args[0] === "api" &&
          call.args.some((arg) => arg.includes("/releases/assets/")),
      );
      assert.equal(
        downloads.length,
        3,
        "every uploaded asset (including SHA256SUMS) must be downloaded and hashed",
      );
      for (const call of downloads) {
        assert.ok(call.args.includes("Accept: application/octet-stream"));
        assert.ok(call.stdoutFile, "download must stream binary stdout into a file");
      }
      assert.equal(downloads.length, new Set(downloads.map((call) => call.stdoutFile)).size);
      assert.equal(
        logs.filter((line) => line.includes("by downloading and hashing")).length,
        3,
      );
      assert.ok(
        logs.some((line) =>
          line.includes(
            "Verified 3 uploaded release asset(s) against local bytes: 0 via GitHub digest, 3 via download+hash.",
          ),
        ),
      );
      const lastDownloadIndex = world.calls.indexOf(downloads.at(-1));
      const makePublicIndex = world.calls.findIndex(
        (call) =>
          call.command === "gh" &&
          call.args[0] === "api" &&
          call.args[2] === "PATCH" &&
          call.args.includes("-F") &&
          call.args.includes("draft=false"),
      );
      assert.ok(makePublicIndex > lastDownloadIndex, "downloaded verification must finish before promotion");
    },
  );
});

scenario("missing digest with tampered downloaded bytes fails closed and rolls back", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        for (const asset of world.releases.at(-1).assets) delete asset.digest;
        const asset = world.releases.at(-1).assets.find((entry) => entry.name === ASSET_NAMES[0]);
        asset.content = "tampered upload bytes";
        return created;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(
        result.error,
        /Downloaded release asset TauTerm_9\.9\.9_x64-setup\.exe does not match the local verified bytes/,
      );
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(countCalls(world, isVerify), 0);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.ok(logs.some((line) => line.includes("original exit status 1 is preserved")));
    },
  );
});

scenario("missing digest without a usable asset id fails closed", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        const asset = world.releases.at(-1).assets.find((entry) => entry.name === ASSET_NAMES[0]);
        delete asset.digest;
        delete asset.id;
        return created;
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.match(result.error, /neither a GitHub digest nor a usable asset id/);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
    },
  );
});

scenario("SIGTERM during release creation rolls back the draft and exits 143", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseCreate(call)) return undefined;
        const created = await world.defaultRun(call.command, call.args);
        assert.equal(created.status, 0);
        world.emitSignal("SIGTERM");
        return fail(143, "terminated by signal");
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "cancelled");
      assert.equal(result.exitCode, 143);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(result.rollback.removedReleaseIds.length, 1);
      assert.equal(result.rollback.deletedTag, true);
      assert.ok(logs.some((line) => line.includes("cancelled by SIGTERM")));
      assert.ok(logs.some((line) => line.includes("preserving exit status 143")));
      assert.equal(logs.some((line) => line.startsWith("::error::")), false);
    },
  );
});

scenario("SIGTERM during promotion after the PATCH applied rolls back the public release and exits 143", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (
          call.command === "gh" &&
          call.args[0] === "api" &&
          call.args[2] === "PATCH" &&
          call.args.includes("draft=false")
        ) {
          const patched = await world.defaultRun(call.command, call.args);
          assert.equal(patched.status, 0);
          assert.equal(world.releases[0].draft, false, "simulate the PATCH taking effect before cancellation");
          world.emitSignal("SIGTERM");
          return patched;
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "cancelled");
      assert.equal(result.exitCode, 143);
      assertCleanRemote(world);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(countCalls(world, isVerify), 0);
      assert.ok(logs.some((line) => line.includes("preserving exit status 143")));
    },
  );
});

scenario("SIGINT during public verification rolls back the public release and exits 130", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isVerify(call)) return undefined;
        assert.equal(world.releases[0].draft, false, "release is public when the interrupt arrives");
        world.emitSignal("SIGINT");
        return fail(130, "interrupted");
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "cancelled");
      assert.equal(result.exitCode, 130);
      assertCleanRemote(world);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.equal(countCalls(world, isReleaseDelete), 1);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.ok(logs.some((line) => line.includes("cancelled by SIGINT")));
    },
  );
});

scenario("cancellation before tag creation creates nothing and exits with the signal status", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (!isReleaseList(call)) return undefined;
        world.emitSignal("SIGTERM");
        return fail(143, "terminated");
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "cancelled");
      assert.equal(result.exitCode, 143);
      assert.equal(world.localTags.size, 0);
      assert.equal(world.remoteTags.size, 0);
      assert.equal(world.releases.length, 0);
      assert.equal(result.rollback.attempted, false);
      assert.equal(countCalls(world, isReleaseDelete), 0);
      assert.equal(countCalls(world, isTagDelete), 0);
      assert.ok(logs.some((line) => line.includes("Nothing created by this run to roll back")));
    },
  );
});

scenario("rollback failure keeps the original exit status and warns about the leftover objects", async () => {
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (isReleaseCreate(call)) {
          const created = await world.defaultRun(call.command, call.args);
          assert.equal(created.status, 0);
          return fail(7, "simulated upload failure");
        }
        if (isReleaseDelete(call)) {
          return fail(1, "gh: HTTP 502 Bad Gateway");
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 7, "rollback failure must not overwrite the original exit status");
      assert.equal(world.releases.length, 1, "the draft could not be removed");
      assert.equal(world.remoteTags.has(`refs/tags/${TAG}`), true, "tag cleanup is skipped while an owned release remains");
      assert.equal(countCalls(world, isReleaseDelete), 3, "rollback retries release deletion");
      assert.equal(countCalls(world, isTagDelete), 0);
      assert.equal(result.rollback.deletedTag, false);
      assert.ok(result.rollback.warnings.length > 0);
      assert.ok(logs.some((line) => line.includes("Skipped remote tag")));
      assert.ok(logs.some((line) => line.includes("original exit status 7 is preserved")));
    },
  );
});

scenario("rollback retries transient failures and treats 404 as already deleted", async () => {
  let deleteAttempts = 0;
  await withSetup(
    {
      onCall: async ({ call, world }) => {
        if (isReleaseCreate(call)) {
          const created = await world.defaultRun(call.command, call.args);
          assert.equal(created.status, 0);
          return fail(4, "simulated create failure");
        }
        if (isReleaseDelete(call)) {
          deleteAttempts += 1;
          if (deleteAttempts === 1) return fail(1, "gh: HTTP 502 Bad Gateway");
          if (deleteAttempts === 2) {
            // The release disappeared between attempts (e.g. the first delete
            // actually applied server-side); GH answers 404, which is success.
            world.releases.length = 0;
            return fail(1, "gh: Not Found (HTTP 404)");
          }
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 4);
      assert.equal(deleteAttempts, 2);
      assertCleanRemote(world);
      assert.equal(countCalls(world, isTagDelete), 1);
      assert.equal(result.rollback.deletedTag, true);
      assert.deepEqual(result.rollback.warnings, []);
      assert.ok(logs.some((line) => line.includes("attempt 1/3 failed")));
    },
  );
});

scenario("failed release-notes generation preserves status and creates nothing", async () => {
  await withSetup(
    {
      onCall: async ({ call }) => {
        if (call.command === "node" && call.args[0] === "scripts/release-notes.js") {
          return fail(6, "release notes generation failed");
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 6);
      assert.equal(world.localTags.size, 0);
      assert.equal(world.remoteTags.size, 0);
      assert.equal(world.releases.length, 0);
      assert.equal(result.rollback.attempted, false);
    },
  );
});

scenario("master advancing during builds blocks publish before any mutation", async () => {
  await withSetup({ masterSha: "d".repeat(40) }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /master advanced/);
    assert.equal(world.localTags.size, 0);
    assert.equal(world.releases.length, 0);
    assert.equal(world.remoteTags.size, 0);
    assert.equal(result.rollback.attempted, false);
  });
});

scenario("a rolled-back version is not burned: the next run attempt publishes with a new marker", async () => {
  await withSetup({ verificationFailures: ["tag"] }, async ({ world, root }) => {
    const first = await runPublish(world, root);
    assert.equal(first.result.status, "failed");
    assert.equal(first.result.exitCode, 3);
    assertCleanRemote(world);

    world.verificationFailures.clear();
    // A re-run executes on a fresh runner: no local tag survives, while the
    // remote state (release/tag) from the rolled-back attempt must be clean.
    world.localTags.clear();
    const second = await runPublish(world, root, {
      env: { GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.equal(second.result.status, "published", second.logs.join("\n"));
    assert.equal(second.result.exitCode, 0);
    assert.equal(world.releases.length, 1);
    const release = world.releases[0];
    assert.equal(release.draft, false);
    assert.equal(world.latestTag, TAG);
    assert.ok(release.body.includes("<!-- tauterm-release-run: 4242-2 -->"));
    assert.equal(release.body.includes(MARKER), false, "a later attempt must not reuse the previous attempt's marker");
    assert.equal(world.remoteTags.has(`refs/tags/${TAG}`), true);
  });
});

// ---------------------------------------------------------------------------
// Prerelease channel (decision 23): prerelease.json + dedicated channel release
// ---------------------------------------------------------------------------

function channelReleaseFixture({ version = "9.9.9-rc.9", body, prerelease = true, draft = false } = {}) {
  const manifest = manifestContent(version, "prerelease");
  return {
    id: 300,
    tag_name: CHANNEL_TAG,
    name: "TauTerm prerelease updater channel",
    body: body ?? `TauTerm prerelease updater channel\n\n${CHANNEL_MARKER}\n`,
    draft,
    prerelease,
    target_commitish: SOURCE_SHA,
    assets: [{ name: "prerelease.json", size: manifest.length, content: manifest }],
  };
}

function assertNoVersionState(world, tag) {
  assert.equal(
    world.releases.some((release) => release.tag_name === tag),
    false,
    `release ${tag} should be rolled back`,
  );
  assert.equal(
    world.remoteTags.has(`refs/tags/${tag}`),
    false,
    `version tag ${tag} should be rolled back`,
  );
}

const isTagDeleteOf = (tag) => (call) =>
  call.command === "git" && call.args[0] === "push" && call.args[2] === `:refs/tags/${tag}`;
const isChannelUpload = (call) =>
  call.command === "gh" &&
  call.args[0] === "release" &&
  call.args[1] === "upload" &&
  call.args[2] === CHANNEL_TAG;
const isChannelDownload = (call) =>
  call.command === "gh" &&
  call.args[0] === "release" &&
  call.args[1] === "download" &&
  call.args[2] === CHANNEL_TAG;
const isChannelDelete = (call) =>
  call.command === "gh" &&
  call.args[0] === "release" &&
  call.args[1] === "delete" &&
  call.args[2] === CHANNEL_TAG;

scenario("second prerelease replaces the existing channel manifest without recreating the channel release", async () => {
  const channel = channelReleaseFixture();
  await withSetup({ version: PRERELEASE_VERSION, releases: [channel] }, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(result.exitCode, 0);
    const channelRelease = world.releases.find((release) => release.tag_name === CHANNEL_TAG);
    assert.ok(channelRelease);
    assert.equal(channelRelease.id, 300, "the existing channel release must be reused, not recreated");
    assert.deepEqual(
      channelRelease.assets.map((asset) => asset.name),
      ["prerelease.json"],
    );
    const manifest = JSON.parse(channelRelease.assets[0].content);
    assert.equal(manifest.version, PRERELEASE_VERSION);
    assert.equal(manifest.channel, "prerelease");
    assert.equal(world.creates.some((release) => release.tag_name === CHANNEL_TAG), false);
    assert.equal(countCalls(world, isChannelDownload), 1);
    assert.equal(countCalls(world, isChannelUpload), 1);
    assert.equal(countCalls(world, isChannelDelete), 0);
    assert.equal(world.channelDeletes.length, 0);
    // The channel release was not the version release: only the new version
    // release was created and published.
    assert.equal(world.releases.length, 2);
    assertNoVersionState(world, TAG);
    const versionRelease = world.releases.find((release) => release.tag_name === PRERELEASE_TAG);
    assert.equal(versionRelease.draft, false);
    assert.equal(versionRelease.prerelease, true);
    assert.equal(world.latestTag, PREVIOUS_LATEST);
  });
});

scenario("channel endpoint verification failure restores the previous channel manifest and rolls back the prerelease", async () => {
  const channel = channelReleaseFixture({ version: "9.9.9-rc.9" });
  await withSetup(
    { version: PRERELEASE_VERSION, releases: [channel], verificationFailures: ["prerelease-channel"] },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 3);
      assert.equal(world.releases.length, 1);
      assert.equal(world.releases[0].tag_name, CHANNEL_TAG);
      assertNoVersionState(world, PRERELEASE_TAG);
      const restored = JSON.parse(
        world.releases[0].assets.find((asset) => asset.name === "prerelease.json").content,
      );
      assert.equal(restored.version, "9.9.9-rc.9", "the previous channel manifest must be back in place");
      assert.equal(countCalls(world, isChannelDownload), 1);
      assert.equal(countCalls(world, isChannelUpload), 2, "new manifest upload + restore upload");
      assert.equal(countCalls(world, isChannelDelete), 0);
      assert.equal(result.rollback.channelPointerRestored, true);
      assert.equal(result.rollback.channelReleaseDeleted, false);
      assert.deepEqual(result.rollback.warnings, []);
      assert.equal(countCalls(world, isTagDeleteOf(PRERELEASE_TAG)), 1);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.ok(logs.some((line) => line.includes("Restored the previous")));
    },
  );
});

scenario("channel failure on the first prerelease deletes the channel release created by this run and rolls back", async () => {
  await withSetup(
    { version: PRERELEASE_VERSION, verificationFailures: ["prerelease-channel"] },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 3);
      assert.equal(world.releases.length, 0, "channel release and version release must both be removed");
      assert.equal(world.remoteTags.size, 0, "channel tag and version tag must both be removed");
      assert.deepEqual(world.channelDeletes, [CHANNEL_TAG]);
      assert.equal(countCalls(world, isChannelUpload), 1);
      assert.equal(result.rollback.channelReleaseDeleted, true);
      assert.equal(result.rollback.channelPointerRestored, true);
      assert.deepEqual(result.rollback.warnings, []);
      assert.equal(countCalls(world, isTagDeleteOf(PRERELEASE_TAG)), 1);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.ok(logs.some((line) => line.includes("Rolled back prerelease channel release")));
    },
  );
});

scenario("failure before the channel update leaves the existing channel untouched", async () => {
  const channel = channelReleaseFixture({ version: "9.9.9-rc.9" });
  await withSetup(
    { version: PRERELEASE_VERSION, releases: [channel], verificationFailures: ["prerelease-tag"] },
    async ({ world, root }) => {
      const { result } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 3);
      assertNoVersionState(world, PRERELEASE_TAG);
      assert.equal(world.releases.length, 1);
      assert.equal(world.releases[0].tag_name, CHANNEL_TAG);
      const unchanged = JSON.parse(world.releases[0].assets[0].content);
      assert.equal(unchanged.version, "9.9.9-rc.9");
      assert.equal(countCalls(world, isChannelDownload), 0);
      assert.equal(countCalls(world, isChannelUpload), 0);
      assert.equal(countCalls(world, isChannelDelete), 0);
      assert.equal(result.rollback.channelPointerRestored, false);
      assert.equal(result.rollback.channelReleaseDeleted, false);
      assert.deepEqual(result.rollback.warnings, []);
    },
  );
});

scenario("channel restore failure keeps the published prerelease in place and preserves the exit status", async () => {
  const channel = channelReleaseFixture({ version: "9.9.9-rc.9" });
  await withSetup(
    {
      version: PRERELEASE_VERSION,
      releases: [channel],
      verificationFailures: ["prerelease-channel"],
      onCall: async ({ call }) => {
        if (
          call.command === "gh" &&
          call.args[0] === "release" &&
          call.args[1] === "upload" &&
          call.args[2] === CHANNEL_TAG &&
          String(call.args[3]).includes("previous-channel-manifest")
        ) {
          return fail(1, "gh: HTTP 502 Bad Gateway");
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 3, "rollback failure must not overwrite the original status");
      assert.equal(result.rollback.channelPointerRestored, false);
      assert.ok(result.rollback.warnings.some((line) => line.includes("Failed to restore")));
      assert.ok(result.rollback.warnings.some((line) => line.includes("Skipped cleanup of release")));
      // The version release and tag are deliberately kept: the channel still
      // points at this version, so deleting it would leave a dangling manifest.
      const versionRelease = world.releases.find((release) => release.tag_name === PRERELEASE_TAG);
      assert.ok(versionRelease);
      assert.equal(versionRelease.draft, false);
      assert.equal(versionRelease.prerelease, true);
      assert.equal(world.remoteTags.has(`refs/tags/${PRERELEASE_TAG}`), true);
      assert.equal(countCalls(world, isChannelUpload), 4, "1 new upload + 3 restore retries");
      assert.equal(countCalls(world, isTagDeleteOf(PRERELEASE_TAG)), 0);
      assert.equal(countCalls(world, isChannelDelete), 0);
      assert.equal(world.latestTag, PREVIOUS_LATEST);
      assert.ok(logs.some((line) => line.includes("original exit status 3 is preserved")));
    },
  );
});

scenario("reserved channel release with unexpected state is never overwritten", async () => {
  const foreign = {
    id: 310,
    tag_name: CHANNEL_TAG,
    name: "Not our channel",
    body: "Maintained by someone else; no channel marker here.",
    draft: false,
    prerelease: true,
    target_commitish: SOURCE_SHA,
    assets: [{ name: "prerelease.json", size: 2, content: "{}" }],
  };
  await withSetup({ version: PRERELEASE_VERSION, releases: [foreign] }, async ({ world, root }) => {
    const { result } = await runPublish(world, root);
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /reserved prerelease channel release .* is not in the expected published prerelease state/);
    assert.deepEqual(world.releases, [foreign], "foreign channel release must be untouched");
    assertNoVersionState(world, PRERELEASE_TAG);
    assert.equal(countCalls(world, isChannelUpload), 0);
    assert.equal(countCalls(world, isChannelDownload), 0);
    assert.equal(countCalls(world, isChannelDelete), 0);
    assert.equal(world.channelDeletes.length, 0);
    assert.equal(countCalls(world, isTagDeleteOf(PRERELEASE_TAG)), 1);
    assert.deepEqual(result.rollback.warnings, []);
  });
});

scenario("stable publish never reads or updates the prerelease channel", async () => {
  const channel = channelReleaseFixture({ version: "9.9.10-rc.9" });
  await withSetup({ releases: [channel] }, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root);
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(result.exitCode, 0);
    assert.equal(world.latestTag, TAG);
    const channelAfter = world.releases.find((release) => release.tag_name === CHANNEL_TAG);
    assert.equal(JSON.parse(channelAfter.assets[0].content).version, "9.9.10-rc.9");
    assert.equal(countCalls(world, isChannelUpload), 0);
    assert.equal(countCalls(world, isChannelDownload), 0);
    assert.equal(countCalls(world, isChannelDelete), 0);
    assert.equal(world.releases.length, 2);
    const verifyCalls = world.calls.filter(isVerify);
    assert.equal(verifyCalls.length, 2);
    assert.equal(verifyCalls.every((call) => call.args[1].endsWith("/latest.json")), true);
    assert.equal(world.creates.some((release) => release.tag_name === CHANNEL_TAG), false);
  });
});

scenario("prerelease assets carrying stable latest.json are rejected before any mutation", async () => {
  await withSetup(
    {
      version: PRERELEASE_VERSION,
      assetNames: [`TauTerm_${PRERELEASE_VERSION}_x64-setup.exe`, "latest.json"],
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "failed");
      assert.equal(result.exitCode, 1);
      assert.match(result.error, /missing the prerelease channel manifest prerelease\.json/);
      assert.equal(world.calls.length, 0, "local channel validation must fail before any command");
      assert.equal(world.releases.length, 0);
      assert.equal(world.localTags.size, 0);
      assert.equal(result.rollback.attempted, false);
      assert.ok(logs.some((line) => line.includes("Release channel: prerelease")));
    },
  );
});

scenario("PRERELEASE flag disagreeing with the version channel fails before any command", async () => {
  await withSetup({}, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root, { env: { PRERELEASE: "true" } });
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /disagrees with version 9\.9\.9/);
    assert.equal(world.calls.length, 0);
    assert.equal(result.rollback.attempted, false);
    assert.ok(logs.some((line) => line.includes("::error::PRERELEASE=true disagrees")));
  });
});

scenario("SIGINT during prerelease channel verification restores the channel manifest and exits 130", async () => {
  const channel = channelReleaseFixture({ version: "9.9.9-rc.9" });
  await withSetup(
    {
      version: PRERELEASE_VERSION,
      releases: [channel],
      onCall: async ({ call, world }) => {
        if (
          isVerify(call) &&
          call.args[1].includes(`/releases/download/${CHANNEL_TAG}/prerelease.json`)
        ) {
          world.emitSignal("SIGINT");
          return fail(130, "interrupted");
        }
        return undefined;
      },
    },
    async ({ world, root }) => {
      const { result, logs } = await runPublish(world, root);
      assert.equal(result.status, "cancelled");
      assert.equal(result.exitCode, 130);
      assert.equal(world.releases.length, 1);
      assert.equal(world.releases[0].tag_name, CHANNEL_TAG);
      const restored = JSON.parse(world.releases[0].assets[0].content);
      assert.equal(restored.version, "9.9.9-rc.9");
      assertNoVersionState(world, PRERELEASE_TAG);
      assert.equal(countCalls(world, isChannelUpload), 2);
      assert.equal(result.rollback.channelPointerRestored, true);
      assert.ok(logs.some((line) => line.includes("cancelled by SIGINT")));
      assert.equal(world.latestTag, PREVIOUS_LATEST);
    },
  );
});

let passed = 0;
for (const { name, fn } of scenarios) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
    process.exitCode = 1;
    break;
  }
}
if (process.exitCode !== 1) {
  console.log(`\n✅ ${passed} release publish tests passed.`);
}
