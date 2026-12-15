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
import { publishRelease } from "./publish-release.mjs";

const REPO = "hamburger-os/TauTerm";
const VERSION = "9.9.9";
const TAG = `v${VERSION}`;
const SOURCE_SHA = "a".repeat(40);
const FOREIGN_TAG_SHA = "b".repeat(40);
const PREVIOUS_LATEST = "v1.0.0";
const ASSET_NAMES = ["TauTerm_9.9.9_x64-setup.exe", "latest.json"];
const MARKER = "<!-- tauterm-release-run: 4242-1 -->";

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

function createWorld(initial = {}) {
  const world = {
    masterSha: initial.masterSha ?? SOURCE_SHA,
    previousLatestTag: initial.latestTag ?? PREVIOUS_LATEST,
    latestTag: initial.latestTag ?? PREVIOUS_LATEST,
    remoteTags: new Map(initial.remoteTags ?? []),
    releases: (initial.releases ?? []).map((release) => structuredClone(release)),
    localTags: new Map(),
    nextReleaseId: initial.nextReleaseId ?? 500,
    tagCounter: 0,
    verificationFailures: new Set(initial.verificationFailures ?? []),
    onCall: initial.onCall ?? null,
    calls: [],
    deletes: [],
    tagDeletes: [],
    creates: [],
    emitSignal: () => {},
  };

  world.defaultRun = async (command, args) => {
    if (command === "git") {
      if (args[0] === "ls-remote" && args[1] === "origin") {
        const pattern = args[2];
        if (pattern === "refs/heads/master") {
          return ok(`${world.masterSha}\trefs/heads/master\n`);
        }
        if (pattern === `refs/tags/${TAG}`) {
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
        if (target === `refs/tags/${TAG}`) {
          if (world.remoteTags.has(target)) {
            return fail(1, `! [rejected] ${TAG} -> ${TAG} (already exists)\nerror: failed to push some refs`);
          }
          const local = world.localTags.get(TAG);
          if (!local) return fail(1, "fake git: no local tag to push");
          world.remoteTags.set(target, { ...local });
          return ok(`To github.com/${REPO}.git\n * [new tag] ${TAG} -> ${TAG}\n`);
        }
        if (target === `:refs/tags/${TAG}`) {
          const ref = `refs/tags/${TAG}`;
          if (!world.remoteTags.has(ref)) {
            return ok("remote: warning: deleting a non-existent ref\n");
          }
          world.remoteTags.delete(ref);
          world.tagDeletes.push(TAG);
          return ok(`To github.com/${REPO}.git\n - [deleted] ${TAG}\n`);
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
        for (let index = 1; index < args.length; index += 1) {
          const arg = args[index];
          if (arg === "--paginate" || arg === "--slurp") continue;
          if (arg === "--method") {
            method = args[(index += 1)];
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
          else assetPaths.push(arg);
        }
        if (world.releases.some((release) => release.tag_name === tag)) {
          return fail(1, `gh: Validation Failed (HTTP 422): a release already exists for tag ${tag}`);
        }
        if (!options.notesFile) return fail(1, "fake gh release create: missing --notes-file");
        const body = readFileSync(options.notesFile, "utf8");
        const assets = assetPaths.map((path) => ({
          name: basename(path),
          size: statSync(path).size,
        }));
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
        world.releases.push(release);
        world.creates.push(release);
        return ok(`https://github.com/${REPO}/releases/tag/${tag}\n`);
      }
      return fail(1, `fake gh: unexpected args ${args.join(" ")}`);
    }

    if (command === "node") {
      if (args[0] === "scripts/release-notes.js") {
        return ok(`## TauTerm ${args[1]}\n\n- Fake release change.\n`);
      }
      if (args[0] === "scripts/verify-published-updater.js") {
        const url = args[1];
        const kind = url.includes("/releases/latest/download/") ? "latest" : "tag";
        if (world.verificationFailures.has(kind)) {
          return fail(3, `fake verifier: ${kind} endpoint not ready (exit 3)`);
        }
        return ok(`OK ${kind}\n`);
      }
      return fail(1, `fake node: unexpected args ${args.join(" ")}`);
    }

    return fail(127, `fake world: unexpected command ${command} ${args.join(" ")}`);
  };

  world.run = async (command, args, context = {}) => {
    const call = { command, args, line: [command, ...args].join(" ") };
    world.calls.push(call);
    if (world.onCall) {
      const handled = await world.onCall({ call, world });
      if (handled !== undefined) return handled;
    }
    return world.defaultRun(command, args);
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
      TAG,
      VERSION,
      SOURCE_SHA,
      PRERELEASE: "false",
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
  for (const name of ASSET_NAMES) writeFileSync(join(assets, name), `content of ${name}`);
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
      [...ASSET_NAMES].sort(),
    );
    assert.deepEqual([...world.remoteTags.keys()], [`refs/tags/${TAG}`]);
    assert.equal(world.remoteTags.get(`refs/tags/${TAG}`).peeledSha, SOURCE_SHA);
    assert.equal(result.rollback.attempted, false);
    assert.equal(countCalls(world, isReleaseDelete), 0);
    assert.equal(countCalls(world, isTagDelete), 0);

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

scenario("pre-release is published without touching the stable latest channel", async () => {
  await withSetup({}, async ({ world, root }) => {
    const { result, logs } = await runPublish(world, root, { env: { PRERELEASE: "true" } });
    assert.equal(result.status, "published", logs.join("\n"));
    assert.equal(result.exitCode, 0);
    assert.equal(world.releases.length, 1);
    const release = world.releases[0];
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, true);
    assert.equal(world.latestTag, PREVIOUS_LATEST);
    assert.ok(world.creates[0].prerelease === true);
    const createCall = world.calls.find(isReleaseCreate);
    assert.ok(createCall.args.includes("--prerelease"));
    assert.equal(countCalls(world, isVerify), 0);
    const patches = world.calls.filter(
      (call) => call.command === "gh" && call.args[0] === "api" && call.args[2] === "PATCH",
    );
    assert.equal(patches.length, 1);
    assert.ok(patches[0].args.includes("make_latest=false"));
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
