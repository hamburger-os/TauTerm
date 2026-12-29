#!/usr/bin/env node
// Publish a fully verified GitHub Release with fail-closed rollback.
//
// Ownership rules (the whole point of this script):
// - A release is owned by this run only when its body carries this run's marker
//   comment (`<!-- tauterm-release-run: <run-id>-<run-attempt> -->`). The marker
//   is written before `gh release create` starts, so a draft that exists despite
//   the command failing (partial upload, lost response, timeout) is still found
//   and deleted on rollback. Success of `gh release create` is never trusted as
//   the first evidence that the release exists.
// - A tag is owned by this run only when the remote ref still points at the
//   exact annotated tag object created in this run. Pre-existing tags are never
//   deleted, and rollback never removes a foreign tag.
// - Releases without the marker are never deleted or overwritten. An existing
//   published release, or a draft with assets, blocks publishing outright. Only
//   stale drafts with zero assets are removed, before anything is created and
//   after re-checking the release list.
// - Before any remote mutation, local SHA256SUMS must cover every staged asset
//   and match the local bytes. After upload and before promotion, every remote
//   asset's name, non-zero size and SHA-256 is verified against the local bytes
//   (GitHub asset digest when present; otherwise downloaded and hashed). Any
//   mismatch fails closed and rolls back through the same ownership rules.
// - SIGINT/SIGTERM before finalization runs the same rollback and exits with
//   128+signal (130/143). Rollback problems are warnings; they never replace the
//   original failure or cancellation exit status.

import { spawn } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRERELEASE_CHANNEL_MARKER,
  PRERELEASE_CHANNEL_TAG,
  assertUpdaterManifestChannel,
  prereleaseChannelReleaseNotes,
  resolveUpdaterChannel,
  updaterManifestUrl,
} from "./lib/updater-trust.js";
import {
  COM0COM_SOURCE_ASSET_NAME,
  sha256File,
  verifyCom0comSource,
} from "./verify-com0com-source.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const MARKER_PREFIX = "tauterm-release-run";
const CHECKSUMS_FILE = "SHA256SUMS";

export class PublishError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "PublishError";
    this.exitCode = Number.isInteger(exitCode) && exitCode > 0 ? exitCode : 1;
  }
}

export class CancelledError extends Error {
  constructor(signal) {
    super(`Cancelled by ${signal}`);
    this.name = "CancelledError";
    this.signal = signal;
  }
}

class NonRetryableError extends Error {
  constructor(message) {
    super(message);
    this.name = "NonRetryableError";
  }
}

export function signalExitCode(signal) {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    default:
      return 1;
  }
}

const processSignals = {
  on(signal, handler) {
    process.on(signal, handler);
  },
  off(signal, handler) {
    process.off(signal, handler);
  },
};

function formatCommand(command, args) {
  return [command, ...args]
    .map((part) => (/[\s"'$`\\]/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

function summarize(text) {
  return String(text ?? "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-8)
    .join("\n");
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readEnvironment(env) {
  for (const key of ["GITHUB_REPOSITORY", "TAG", "VERSION", "SOURCE_SHA", "PRERELEASE"]) {
    if (!String(env[key] ?? "").trim()) {
      throw new PublishError(`Missing required environment variable ${key}.`);
    }
  }
  const repo = String(env.GITHUB_REPOSITORY).trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new PublishError(`GITHUB_REPOSITORY must be owner/repo, got: ${repo}`);
  }
  const tag = String(env.TAG).trim();
  const version = String(env.VERSION).trim();
  const sourceSha = String(env.SOURCE_SHA).trim();
  if (!/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(version)) {
    throw new PublishError(`Unsupported release version: ${version}`);
  }
  if (tag !== `v${version}`) {
    throw new PublishError(`TAG (${tag}) must equal v${version}.`);
  }
  if (!/^[0-9a-f]{40,64}$/i.test(sourceSha)) {
    throw new PublishError(`SOURCE_SHA is not a full commit id: ${sourceSha || "<empty>"}`);
  }
  if (env.PRERELEASE !== "true" && env.PRERELEASE !== "false") {
    throw new PublishError(`PRERELEASE must be "true" or "false", got: ${String(env.PRERELEASE)}`);
  }
  const channel = resolveUpdaterChannel(version);
  const prerelease = env.PRERELEASE === "true";
  if ((channel.channel === "prerelease") !== prerelease) {
    throw new PublishError(
      `PRERELEASE=${env.PRERELEASE} disagrees with version ${version}, which belongs to the ${channel.channel} updater channel.`,
    );
  }
  const runToken = `${String(env.GITHUB_RUN_ID ?? "").trim() || "local"}-${String(env.GITHUB_RUN_ATTEMPT ?? "").trim() || "1"}`;
  if (!/^[A-Za-z0-9._-]+$/.test(runToken)) {
    throw new PublishError(`Unsupported release run token: ${runToken}`);
  }
  return {
    repo,
    tag,
    version,
    sourceSha,
    prerelease,
    channel: channel.channel,
    manifestFile: channel.manifestFile,
    otherManifestFile: channel.otherManifestFile,
    manifestUrl: updaterManifestUrl(repo, version),
    endpointUrl: updaterManifestUrl(repo, version, { endpoint: true }),
    runToken,
    marker: `<!-- ${MARKER_PREFIX}: ${runToken} -->`,
  };
}

function readLocalAssets(releaseAssetsDir) {
  let entries;
  try {
    entries = readdirSync(releaseAssetsDir, { withFileTypes: true });
  } catch (error) {
    throw new PublishError(`Release assets directory is not readable (${releaseAssetsDir}): ${error.message}`);
  }
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareNames);
  if (names.length === 0) {
    throw new PublishError(`Release assets directory contains no files: ${releaseAssetsDir}`);
  }
  for (const name of names) {
    if (statSync(join(releaseAssetsDir, name)).size <= 0) {
      throw new PublishError(`Release asset is empty: ${name}`);
    }
  }
  return names;
}

// Local gate before any remote mutation: SHA256SUMS must exist, must cover
// exactly the staged asset set (every file except itself), and every recorded
// hash must match the staged bytes. The manifest is generated by
// assemble-release.js; re-verifying it here means a corrupted or truncated
// local copy fails before a tag is created or anything is uploaded.
function verifyLocalChecksums(releaseAssetsDir, localAssets) {
  if (!localAssets.includes(CHECKSUMS_FILE)) {
    throw new PublishError(
      `Staged release assets are missing ${CHECKSUMS_FILE}; refusing to publish bytes that are not covered by a checksum manifest.`,
    );
  }
  const manifestPath = join(releaseAssetsDir, CHECKSUMS_FILE);
  let raw;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (error) {
    throw new PublishError(`Local ${CHECKSUMS_FILE} is not readable: ${error.message}`);
  }
  const entries = new Map();
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+$/, "");
    if (!line.trim()) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      throw new PublishError(
        `Local ${CHECKSUMS_FILE} line ${index + 1} is malformed: ${JSON.stringify(line.slice(0, 120))}`,
      );
    }
    const digest = match[1].toLowerCase();
    const name = match[2];
    if (!name || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new PublishError(
        `Local ${CHECKSUMS_FILE} line ${index + 1} does not name a plain release asset file: ${JSON.stringify(name)}`,
      );
    }
    if (name === CHECKSUMS_FILE) {
      throw new PublishError(`Local ${CHECKSUMS_FILE} must not list itself.`);
    }
    if (entries.has(name)) {
      throw new PublishError(`Local ${CHECKSUMS_FILE} lists ${name} more than once.`);
    }
    if (!localAssets.includes(name)) {
      throw new PublishError(
        `Local ${CHECKSUMS_FILE} lists ${name}, which is not a staged release asset; refusing inconsistent evidence.`,
      );
    }
    entries.set(name, digest);
  }
  const coveredNames = localAssets.filter((name) => name !== CHECKSUMS_FILE).sort(compareNames);
  const uncovered = coveredNames.filter((name) => !entries.has(name));
  if (uncovered.length > 0) {
    throw new PublishError(
      `Local ${CHECKSUMS_FILE} does not cover staged release asset(s): ${uncovered.join(", ")}.`,
    );
  }
  for (const name of coveredNames) {
    const expected = entries.get(name);
    let actual;
    try {
      actual = sha256File(join(releaseAssetsDir, name));
    } catch (error) {
      throw new PublishError(`Could not hash staged release asset ${name}: ${error.message}`);
    }
    if (actual !== expected) {
      throw new PublishError(
        `Local ${CHECKSUMS_FILE} entry for ${name} does not match the staged bytes: manifest ${expected}, actual ${actual}.`,
      );
    }
  }
  return coveredNames.length;
}

// The corresponding-source archive is pinned by GPL provenance, not just by
// transport integrity. When present, verify the pin before any remote mutation;
// assemble-release.js and the release workflow enforce the same pin.
function verifyPinnedCom0comSource(releaseAssetsDir, localAssets, log) {
  if (!localAssets.includes(COM0COM_SOURCE_ASSET_NAME)) return false;
  try {
    const verified = verifyCom0comSource(join(releaseAssetsDir, COM0COM_SOURCE_ASSET_NAME));
    log(
      `Pinned com0com corresponding source ${COM0COM_SOURCE_ASSET_NAME} verified (SHA-256 ${verified.sha256.toUpperCase()}).`,
    );
    return true;
  } catch (error) {
    throw new PublishError(`Pinned com0com corresponding source verification failed: ${error.message}`);
  }
}

function readLocalChannelManifest(releaseAssetsDir, localAssets, config) {
  if (!localAssets.includes(config.manifestFile)) {
    throw new PublishError(
      `Staged release assets are missing the ${config.channel} channel manifest ${config.manifestFile}.`,
    );
  }
  if (localAssets.includes(config.otherManifestFile)) {
    throw new PublishError(
      `Staged release assets must not contain the other channel manifest ${config.otherManifestFile}.`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(releaseAssetsDir, config.manifestFile), "utf8"));
  } catch (error) {
    throw new PublishError(
      `Local updater manifest ${config.manifestFile} is not valid JSON: ${error.message}`,
    );
  }
  try {
    assertUpdaterManifestChannel(manifest, { version: config.version, channel: config.channel });
  } catch (error) {
    throw new PublishError(`Local updater manifest ${config.manifestFile} is invalid: ${error.message}`);
  }
  return manifest;
}

function parseReleaseList(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? "").trim() || "[]");
  } catch (error) {
    throw new PublishError(`GitHub Releases response is not valid JSON: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new PublishError("GitHub Releases response must be a JSON array.");
  }
  // `gh api --paginate --slurp` returns an array of pages; tolerate a flat
  // release array as well so the parser is easy to exercise in isolation.
  const releases = parsed.every((entry) => Array.isArray(entry)) ? parsed.flat() : parsed;
  if (!releases.every((release) => release && typeof release === "object" && typeof release.tag_name === "string")) {
    throw new PublishError("GitHub Releases response contains an unexpected entry.");
  }
  return releases;
}

function parseRemoteRefs(stdout) {
  const refs = new Map();
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [sha, ref] = line.split(/\s+/);
    if (!sha || !ref) throw new PublishError(`Unexpected git ls-remote output: ${line}`);
    refs.set(ref, sha);
  }
  return refs;
}

function describeReleases(releases) {
  return releases
    .map(
      (release) =>
        `id=${release.id ?? "?"} draft=${release.draft === true} assets=${
          Array.isArray(release.assets) ? release.assets.length : "unknown"
        }`,
    )
    .join("; ");
}

function isDeletableEmptyDraft(release) {
  return (
    release.draft === true &&
    Array.isArray(release.assets) &&
    release.assets.length === 0 &&
    (typeof release.id === "number" || typeof release.id === "string")
  );
}

export function defaultCommandRunner() {
  return function run(command, args, { cwd, env, signal, stdoutFile } = {}) {
    return new Promise((resolvePromise, reject) => {
      let child;
      try {
        child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        reject(error);
        return;
      }
      let stdout = "";
      let stderr = "";
      let outputStream = null;
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        cleanup();
        const settle = () => {
          if (error) reject(error);
          else resolvePromise(value);
        };
        if (outputStream) {
          if (error) {
            outputStream.destroy();
            settle();
          } else {
            // Wait for the redirected bytes to flush before the caller hashes
            // the file; otherwise a fast close could race a short read.
            outputStream.end(settle);
          }
        } else {
          settle();
        }
      };
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // The child already exited.
        }
      };
      if (stdoutFile) {
        // Binary-safe download path: stream stdout straight into a file so the
        // SHA-256 fallback never decodes asset bytes through a string.
        outputStream = createWriteStream(stdoutFile);
        outputStream.on("error", (error) => finish(null, error));
        child.stdout?.on("error", (error) => finish(null, error));
        child.stdout?.pipe(outputStream);
      } else {
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk) => {
          stdout += chunk;
        });
      }
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      child.on("error", (error) => finish(null, error));
      child.on("close", (code, closeSignal) =>
        finish({
          status: typeof code === "number" ? code : 1,
          stdout,
          stderr,
          signal: closeSignal ?? null,
        }),
      );
    });
  };
}

/**
 * Publish the verified release.
 *
 * @param {object} [options]
 * @param {Record<string,string>} [options.env]
 * @param {string} [options.root] repository root (also the command cwd)
 * @param {string} [options.releaseAssetsDir] local verified artifacts directory
 * @param {(command: string, args: string[], context: object) => Promise<{status:number,stdout:string,stderr:string}>} [options.run]
 * @param {{on(signal: string, handler: Function): void, off(signal: string, handler: Function): void}} [options.signals]
 * @param {Function} [options.log]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {number} [options.retryDelayMs]
 * @param {number} [options.maxRollbackAttempts]
 */
export async function publishRelease(options = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? REPO_ROOT;
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const signals = options.signals ?? processSignals;
  const run = options.run ?? defaultCommandRunner();
  const sleep = options.sleep ?? ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));
  const retryDelayMs = options.retryDelayMs ?? 2000;
  const maxRollbackAttempts = options.maxRollbackAttempts ?? 3;
  const releaseAssetsDir = options.releaseAssetsDir ?? resolve(root, env.RELEASE_ASSETS_DIR || "release-assets");

  const outcome = {
    status: "failed",
    exitCode: 1,
    error: null,
    rollback: {
      attempted: false,
      removedReleaseIds: [],
      deletedTag: false,
      channelPointerRestored: false,
      channelReleaseDeleted: false,
      warnings: [],
    },
  };

  let config;
  try {
    config = readEnvironment(env);
  } catch (error) {
    log(`::error::${error.message}`);
    outcome.error = error.message;
    return outcome;
  }

  const state = {
    cancelledSignal: null,
    finalized: false,
    tagObjectSha: null,
    tagPushAttempted: false,
    releaseCreateAttempted: false,
    // Prerelease channel pointer (dedicated `updater-prerelease` release).
    channelReleaseExistedBefore: false,
    channelPointerUpdateAttempted: false,
    channelPreviousManifestExisted: false,
    channelPreviousManifestPath: null,
  };

  log(`Release channel: ${config.channel} (manifest ${config.manifestFile}).`);

  const abortController = new AbortController();
  const onSignal = (signal) => {
    if (state.cancelledSignal) return;
    state.cancelledSignal = signal;
    log(
      `::warning::Release publish received ${signal}; aborting the active command and rolling back objects created by this run.`,
    );
    abortController.abort();
  };
  signals.on("SIGINT", onSignal);
  signals.on("SIGTERM", onSignal);

  let tempDir = null;

  const hasMarker = (release) =>
    typeof release?.body === "string" && release.body.includes(config.marker);

  // Rollback helper: never throws, never checks cancellation, never uses the
  // abort signal. Returns { status, stdout, stderr } for every command.
  const rawExec = async (command, args) => {
    log(`$ ${formatCommand(command, args)}`);
    try {
      const result = await run(command, args, { cwd: root, env, signal: undefined });
      if (!result || typeof result.status !== "number") {
        return { status: 1, stdout: "", stderr: "command runner returned an invalid result" };
      }
      return result;
    } catch (error) {
      return { status: 1, stdout: "", stderr: String(error?.message ?? error) };
    }
  };

  // Publish helper: cancellation turns any in-flight or next command into a
  // CancelledError once the runner settles. `stdoutFile` opts into a
  // binary-safe stdout redirect (used only to hash downloaded release assets).
  const exec = async (command, args, { stdoutFile } = {}) => {
    if (state.cancelledSignal) throw new CancelledError(state.cancelledSignal);
    log(`$ ${formatCommand(command, args)}`);
    let result;
    try {
      result = await run(command, args, {
        cwd: root,
        env,
        signal: abortController.signal,
        ...(stdoutFile ? { stdoutFile } : {}),
      });
    } catch (error) {
      if (state.cancelledSignal) throw new CancelledError(state.cancelledSignal);
      throw new PublishError(`Failed to run ${command}: ${error.message}`);
    }
    if (state.cancelledSignal) throw new CancelledError(state.cancelledSignal);
    if (!result || typeof result.status !== "number") {
      throw new PublishError(`Command runner returned an invalid result for ${command}.`);
    }
    return result;
  };

  const mustRun = async (command, args, label, options) => {
    const result = await exec(command, args, options);
    if (result.status !== 0) {
      throw new PublishError(
        `${label} failed with exit status ${result.status}${result.stderr?.trim() ? `:\n${summarize(result.stderr)}` : ""}`,
        result.status || 1,
      );
    }
    return result;
  };

  async function listReleases(executor) {
    const result = await executor("gh", [
      "api",
      "--paginate",
      "--slurp",
      `repos/${config.repo}/releases?per_page=100`,
    ]);
    if (result.status !== 0) {
      throw new PublishError(
        `Listing GitHub Releases failed with exit status ${result.status}${result.stderr?.trim() ? `:\n${summarize(result.stderr)}` : ""}`,
        result.status || 1,
      );
    }
    return parseReleaseList(result.stdout);
  }

  async function readRemoteTag(executor, tag) {
    const result = await executor("git", ["ls-remote", "origin", `refs/tags/${tag}`]);
    if (result.status !== 0) {
      throw new PublishError(
        `Checking remote tag ${tag} failed with exit status ${result.status}${result.stderr?.trim() ? `:\n${summarize(result.stderr)}` : ""}`,
        result.status || 1,
      );
    }
    const refs = parseRemoteRefs(result.stdout);
    const objectSha = refs.get(`refs/tags/${tag}`) ?? null;
    const peeledSha = refs.get(`refs/tags/${tag}^{}`) ?? null;
    return { objectSha, peeledSha, exists: objectSha !== null };
  }

  async function readRemoteMaster(executor) {
    const result = await executor("git", ["ls-remote", "origin", "refs/heads/master"]);
    if (result.status !== 0) {
      throw new PublishError(
        `Checking remote master failed with exit status ${result.status}${result.stderr?.trim() ? `:\n${summarize(result.stderr)}` : ""}`,
        result.status || 1,
      );
    }
    const refs = parseRemoteRefs(result.stdout);
    const sha = refs.get("refs/heads/master");
    if (!sha) {
      throw new PublishError("Remote master ref was not returned; refusing to publish from an unverifiable source.");
    }
    return sha;
  }

  async function preflight() {
    const masterSha = await readRemoteMaster(exec);
    if (masterSha !== config.sourceSha) {
      throw new PublishError(
        `master advanced to ${masterSha} during release builds; expected ${config.sourceSha}. Refusing to publish.`,
      );
    }
    const existingTag = await readRemoteTag(exec, config.tag);
    if (existingTag.exists) {
      throw new PublishError(
        `Remote tag ${config.tag} already exists (${existingTag.objectSha}). Release tags are immutable; this run will not delete or move a tag it did not create.`,
      );
    }

    let releases = await listReleases(exec);
    let matching = releases.filter((release) => release.tag_name === config.tag);
    const blockers = matching.filter((release) => !isDeletableEmptyDraft(release));
    if (blockers.length > 0) {
      throw new PublishError(
        `A GitHub Release for ${config.tag} already exists and will not be deleted or overwritten (${describeReleases(blockers)}). ` +
          "Clean it up manually only after confirming no release run owns it.",
      );
    }

    // Explicit stale-empty-draft cleanup. Nothing has been created by this run
    // yet; only drafts with zero assets are removed, never published releases
    // and never drafts that carry assets.
    for (const draft of matching) {
      const id = encodeURIComponent(String(draft.id));
      log(
        `Removing stale empty draft release ${draft.id} for ${config.tag} (draft with zero assets, present before this run created anything).`,
      );
      await mustRun(
        "gh",
        ["api", "--method", "DELETE", `repos/${config.repo}/releases/${id}`],
        `Deleting stale empty draft release ${draft.id}`,
      );
    }
    if (matching.length > 0) {
      releases = await listReleases(exec);
      matching = releases.filter((release) => release.tag_name === config.tag);
      if (matching.length > 0) {
        throw new PublishError(
          `A GitHub Release for ${config.tag} exists after stale empty-draft cleanup (${describeReleases(matching)}); ` +
            "refusing to create a tag or release while it may belong to another run.",
        );
      }
    }
  }

  async function createAndPushTag() {
    await mustRun("git", ["config", "user.name", "github-actions[bot]"], "Configuring git user.name");
    await mustRun(
      "git",
      ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
      "Configuring git user.email",
    );
    await mustRun(
      "git",
      ["tag", "-a", config.tag, config.sourceSha, "-m", `TauTerm ${config.tag}`],
      `Creating annotated tag ${config.tag}`,
    );
    const local = await mustRun(
      "git",
      ["rev-parse", `refs/tags/${config.tag}`],
      `Reading local tag object ${config.tag}`,
    );
    const tagObjectSha = local.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(tagObjectSha)) {
      throw new PublishError(`Unexpected local tag object id: ${tagObjectSha || "<empty>"}`);
    }
    state.tagObjectSha = tagObjectSha;
    state.tagPushAttempted = true;

    const push = await exec("git", ["push", "origin", `refs/tags/${config.tag}`]);
    if (push.status !== 0) {
      throw new PublishError(
        `Pushing tag ${config.tag} failed with exit status ${push.status}${push.stderr?.trim() ? `:\n${summarize(push.stderr)}` : ""}`,
        push.status || 1,
      );
    }
    const remote = await readRemoteTag(exec, config.tag);
    if (!remote.exists) {
      throw new PublishError(`Tag ${config.tag} is not present on the remote after push.`);
    }
    if (remote.objectSha !== state.tagObjectSha) {
      throw new PublishError(
        `Remote tag ${config.tag} points to ${remote.objectSha}, not the tag object created by this run (${state.tagObjectSha}); refusing to treat it as ours.`,
      );
    }
    if (remote.peeledSha && remote.peeledSha !== config.sourceSha) {
      throw new PublishError(
        `Tag ${config.tag} peels to ${remote.peeledSha}, expected ${config.sourceSha}.`,
      );
    }
  }

  async function verifyDraftRelease(localAssets) {
    const releases = await listReleases(exec);
    const matching = releases.filter((release) => release.tag_name === config.tag);
    const owned = matching.filter((release) => hasMarker(release));
    if (matching.length !== 1 || owned.length !== 1) {
      throw new PublishError(
        `Expected exactly one draft release for ${config.tag} carrying this run's marker; found ${matching.length} release(s) for the tag and ${owned.length} owned by this run.`,
      );
    }
    const release = owned[0];
    if (release.draft !== true) {
      throw new PublishError(`Release ${config.tag} is not a draft after creation.`);
    }
    if (release.prerelease !== config.prerelease) {
      throw new PublishError(
        `Draft release ${config.tag} has prerelease=${String(release.prerelease)}, expected ${String(config.prerelease)}.`,
      );
    }
    if (typeof release.id !== "number" && typeof release.id !== "string") {
      throw new PublishError(`Draft release ${config.tag} has no usable id.`);
    }
    if (!Array.isArray(release.assets)) {
      throw new PublishError(`Draft release ${config.tag} response has no assets array.`);
    }
    if (release.assets.some((asset) => !asset || !(asset.size > 0))) {
      throw new PublishError(`Draft release ${config.tag} contains a zero-byte or malformed asset.`);
    }
    const remoteNames = release.assets.map((asset) => String(asset.name ?? "")).sort(compareNames);
    const localNames = [...localAssets].sort(compareNames);
    if (JSON.stringify(remoteNames) !== JSON.stringify(localNames)) {
      throw new PublishError(
        `Uploaded release asset set differs from the verified local artifact set. Local: [${localNames.join(", ")}]; remote: [${remoteNames.join(", ")}].`,
      );
    }
    return release;
  }

  // Post-upload, pre-promotion byte verification. Every remote asset name must
  // match the staged set, every remote asset must be non-empty and the same
  // size as the local file, and its SHA-256 must match the local bytes:
  // - when GitHub exposes the release asset digest, compare that digest;
  // - otherwise download the exact uploaded asset through the asset API and
  //   hash the downloaded bytes (binary-safe stdout redirect).
  // Any mismatch throws before promotion, so the normal rollback path removes
  // the marker-owned draft and the run-owned tag.
  async function verifyUploadedAssets(release, localAssets) {
    const localByName = new Map();
    for (const name of localAssets) {
      const path = join(releaseAssetsDir, name);
      let size;
      let sha256;
      try {
        size = statSync(path).size;
        sha256 = sha256File(path);
      } catch (error) {
        throw new PublishError(`Could not re-read local release asset ${name} for upload verification: ${error.message}`);
      }
      if (size <= 0) {
        throw new PublishError(`Local release asset ${name} is empty; refusing to promote unverifiable bytes.`);
      }
      localByName.set(name, { name, path, size, sha256 });
    }

    const remoteByName = new Map();
    for (const asset of release.assets) {
      const name = String(asset?.name ?? "");
      if (!name || remoteByName.has(name)) {
        throw new PublishError(
          `Draft release ${config.tag} contains a duplicate or unnamed asset; refusing to promote.`,
        );
      }
      remoteByName.set(name, asset);
    }
    const missingRemote = [...localByName.keys()].filter((name) => !remoteByName.has(name));
    const unexpectedRemote = [...remoteByName.keys()].filter((name) => !localByName.has(name));
    if (missingRemote.length > 0 || unexpectedRemote.length > 0) {
      throw new PublishError(
        `Uploaded release asset set differs from the verified local artifact set. ` +
          `Missing remote: [${missingRemote.join(", ")}]; unexpected remote: [${unexpectedRemote.join(", ")}].`,
      );
    }

    const downloadRoot = join(tempDir, "uploaded-assets");
    let digestVerified = 0;
    let downloadedVerified = 0;
    for (const name of [...localByName.keys()].sort(compareNames)) {
      const expected = localByName.get(name);
      const asset = remoteByName.get(name);
      if (!(asset.size > 0)) {
        throw new PublishError(`Uploaded release asset ${name} has no non-zero size; refusing to promote.`);
      }
      if (asset.size !== expected.size) {
        throw new PublishError(
          `Uploaded release asset ${name} size mismatch: remote ${asset.size} bytes, local ${expected.size} bytes. Refusing to promote.`,
        );
      }
      const rawDigest = typeof asset.digest === "string" ? asset.digest.trim() : "";
      if (rawDigest !== "") {
        const match = /^sha256:([0-9a-fA-F]{64})$/.exec(rawDigest);
        if (!match) {
          throw new PublishError(
            `Uploaded release asset ${name} has an unsupported GitHub digest "${rawDigest}"; refusing to promote.`,
          );
        }
        const remoteSha = match[1].toLowerCase();
        if (remoteSha !== expected.sha256) {
          throw new PublishError(
            `Uploaded release asset ${name} SHA-256 mismatch: GitHub reports ${remoteSha}, local bytes hash to ${expected.sha256}. Refusing to promote.`,
          );
        }
        digestVerified += 1;
        continue;
      }

      // GitHub did not expose a digest for this asset. Fetch the uploaded bytes
      // through the release-asset API (draft assets are not reachable by tag)
      // and hash them locally.
      if (typeof asset.id !== "number" && typeof asset.id !== "string") {
        throw new PublishError(
          `Uploaded release asset ${name} has neither a GitHub digest nor a usable asset id; cannot verify uploaded bytes.`,
        );
      }
      const assetId = encodeURIComponent(String(asset.id));
      const downloadDir = join(downloadRoot, encodeURIComponent(name));
      mkdirSync(downloadDir, { recursive: true });
      const downloadPath = join(downloadDir, name);
      const downloaded = await exec(
        "gh",
        [
          "api",
          "-H",
          "Accept: application/octet-stream",
          `repos/${config.repo}/releases/assets/${assetId}`,
        ],
        { stdoutFile: downloadPath },
      );
      if (downloaded.status !== 0) {
        throw new PublishError(
          `Downloading uploaded release asset ${name} for SHA-256 verification failed with exit status ${downloaded.status}${downloaded.stderr?.trim() ? `:\n${summarize(downloaded.stderr)}` : ""}`,
          downloaded.status || 1,
        );
      }
      if (!existsSync(downloadPath)) {
        throw new PublishError(`Downloaded release asset ${name} was not written; cannot verify uploaded bytes.`);
      }
      const downloadedStats = statSync(downloadPath);
      if (!downloadedStats.isFile() || downloadedStats.size <= 0) {
        throw new PublishError(`Downloaded release asset ${name} is missing or empty; cannot verify uploaded bytes.`);
      }
      const downloadedSha = sha256File(downloadPath);
      if (downloadedStats.size !== expected.size || downloadedSha !== expected.sha256) {
        throw new PublishError(
          `Downloaded release asset ${name} does not match the local verified bytes: remote ${downloadedStats.size} bytes/${downloadedSha}, local ${expected.size} bytes/${expected.sha256}. Refusing to promote.`,
        );
      }
      downloadedVerified += 1;
      log(`Verified uploaded asset ${name} by downloading and hashing (GitHub digest unavailable).`);
    }

    const verifiedCount = localByName.size;
    log(
      `Verified ${verifiedCount} uploaded release asset(s) against local bytes: ${digestVerified} via GitHub digest, ${downloadedVerified} via download+hash.`,
    );
    return { verifiedCount, digestVerified, downloadedVerified };
  }

  function isOwnedPrereleaseChannelRelease(release) {
    return (
      release.tag_name === PRERELEASE_CHANNEL_TAG &&
      release.draft !== true &&
      release.prerelease === true &&
      typeof release.body === "string" &&
      release.body.includes(PRERELEASE_CHANNEL_MARKER)
    );
  }

  // Replace the manifest asset on the dedicated `updater-prerelease` channel
  // release (creating that release on first use) and verify the public channel
  // endpoint. The channel release is shared infrastructure, not a per-run
  // object: rollback restores its previous manifest asset (or removes the
  // release if this run created it) but never touches the channel tag/asset
  // state in any other way.
  async function updatePrereleaseChannel() {
    const releases = await listReleases(exec);
    const matches = releases.filter((release) => release.tag_name === PRERELEASE_CHANNEL_TAG);
    if (matches.length > 1) {
      throw new PublishError(
        `Multiple GitHub Releases exist for the reserved prerelease channel tag ${PRERELEASE_CHANNEL_TAG}; refusing to update the channel.`,
      );
    }
    let channelRelease = matches[0] ?? null;

    if (channelRelease) {
      if (!isOwnedPrereleaseChannelRelease(channelRelease)) {
        throw new PublishError(
          `The reserved prerelease channel release ${PRERELEASE_CHANNEL_TAG} is not in the expected published prerelease state with the channel marker; refusing to replace its manifest.`,
        );
      }
      state.channelReleaseExistedBefore = true;
    } else {
      // Record the update attempt before creating anything: if creation's
      // response is lost, rollback still finds the marker-owned channel
      // release and removes it again.
      state.channelPointerUpdateAttempted = true;
      const channelNotesFile = join(tempDir, "prerelease-channel.md");
      writeFileSync(channelNotesFile, prereleaseChannelReleaseNotes(), "utf8");
      const created = await exec("gh", [
        "release",
        "create",
        PRERELEASE_CHANNEL_TAG,
        "--target",
        config.sourceSha,
        "--title",
        "TauTerm prerelease updater channel",
        "--notes-file",
        channelNotesFile,
        "--prerelease",
        "--latest=false",
      ]);
      if (created.status !== 0) {
        throw new PublishError(
          `Creating prerelease channel release ${PRERELEASE_CHANNEL_TAG} failed with exit status ${created.status}${created.stderr?.trim() ? `:\n${summarize(created.stderr)}` : ""}`,
          created.status || 1,
        );
      }
      const afterCreate = await listReleases(exec);
      const createdMatches = afterCreate.filter((release) => release.tag_name === PRERELEASE_CHANNEL_TAG);
      if (createdMatches.length !== 1 || !isOwnedPrereleaseChannelRelease(createdMatches[0])) {
        throw new PublishError(
          `Prerelease channel release ${PRERELEASE_CHANNEL_TAG} was not created in the expected published prerelease state; refusing to upload a channel manifest.`,
        );
      }
      channelRelease = createdMatches[0];
    }

    const channelAssets = Array.isArray(channelRelease.assets) ? channelRelease.assets : null;
    if (!channelAssets) {
      throw new PublishError(
        `Prerelease channel release ${PRERELEASE_CHANNEL_TAG} has no readable assets list; refusing to replace its manifest.`,
      );
    }
    const previousAsset = channelAssets.find((asset) => asset?.name === config.manifestFile) ?? null;
    if (previousAsset) {
      // Capture the previous manifest BEFORE replacing it so rollback can
      // restore the channel pointer if this publish fails.
      state.channelPreviousManifestExisted = true;
      const downloadDir = join(tempDir, "previous-channel-manifest");
      mkdirSync(downloadDir, { recursive: true });
      const previousPath = join(downloadDir, config.manifestFile);
      const downloaded = await exec("gh", [
        "release",
        "download",
        PRERELEASE_CHANNEL_TAG,
        "--pattern",
        config.manifestFile,
        "--dir",
        downloadDir,
        "--clobber",
      ]);
      if (downloaded.status !== 0 || !existsSync(previousPath) || statSync(previousPath).size <= 0) {
        throw new PublishError(
          `Could not capture the existing prerelease channel manifest before replacing it${downloaded.status ? ` (exit ${downloaded.status})` : ""}.`,
          downloaded.status || 1,
        );
      }
      state.channelPreviousManifestPath = previousPath;
    }

    // From here on the channel asset may be mutated.
    state.channelPointerUpdateAttempted = true;
    const upload = await exec("gh", [
      "release",
      "upload",
      PRERELEASE_CHANNEL_TAG,
      join(releaseAssetsDir, config.manifestFile),
      "--clobber",
    ]);
    if (upload.status !== 0) {
      throw new PublishError(
        `Uploading ${config.manifestFile} to the prerelease channel failed with exit status ${upload.status}${upload.stderr?.trim() ? `:\n${summarize(upload.stderr)}` : ""}`,
        upload.status || 1,
      );
    }

    await mustRun(
      "node",
      ["scripts/verify-published-updater.js", config.endpointUrl, config.version, config.tag],
      "Verifying the prerelease channel updater endpoint",
    );
  }

  async function promoteRelease(release) {
    const releaseEndpoint = `repos/${config.repo}/releases/${encodeURIComponent(String(release.id))}`;
    if (config.prerelease) {
      await mustRun(
        "gh",
        [
          "api",
          "--method",
          "PATCH",
          releaseEndpoint,
          "-F",
          "draft=false",
          "-F",
          "prerelease=true",
          "-f",
          "make_latest=false",
        ],
        `Publishing pre-release ${config.tag}`,
      );

      // Publish + verify the tag-scoped prerelease manifest first, then update
      // and verify the dedicated prerelease channel pointer. The release is
      // not finalized until both endpoints verify.
      await mustRun(
        "node",
        ["scripts/verify-published-updater.js", config.manifestUrl, config.version, config.tag],
        "Verifying the tag-scoped public prerelease updater endpoint",
      );
      await updatePrereleaseChannel();
      state.finalized = true;
      return;
    }

    // Make tag-scoped assets public first, but keep the previous stable
    // release as /releases/latest until the public bytes are verified.
    await mustRun(
      "gh",
      ["api", "--method", "PATCH", releaseEndpoint, "-F", "draft=false", "-F", "prerelease=false", "-f", "make_latest=false"],
      `Making ${config.tag} public without changing latest`,
    );

    await mustRun(
      "node",
      [
        "scripts/verify-published-updater.js",
        config.manifestUrl,
        config.version,
        config.tag,
      ],
      "Verifying the tag-scoped public updater endpoint",
    );

    // Only a fully verified stable release may become the updater target.
    await mustRun(
      "gh",
      ["api", "--method", "PATCH", releaseEndpoint, "-f", "make_latest=true"],
      `Promoting ${config.tag} to latest`,
    );

    const latestResult = await mustRun("gh", ["api", `repos/${config.repo}/releases/latest`], "Reading /releases/latest");
    let latest;
    try {
      latest = JSON.parse(latestResult.stdout);
    } catch (error) {
      throw new PublishError(`GitHub /releases/latest response is not valid JSON: ${error.message}`);
    }
    if (latest?.tag_name !== config.tag) {
      throw new PublishError(
        `/releases/latest is ${String(latest?.tag_name ?? "<missing>")}, expected ${config.tag}.`,
      );
    }

    await mustRun(
      "node",
      [
        "scripts/verify-published-updater.js",
        config.endpointUrl,
        config.version,
        config.tag,
      ],
      "Verifying the /releases/latest updater endpoint",
    );
    state.finalized = true;
  }

  async function retryRollback(label, attemptFn) {
    let lastError;
    for (let attempt = 1; attempt <= maxRollbackAttempts; attempt += 1) {
      try {
        const value = await attemptFn(attempt);
        return { ok: true, value };
      } catch (error) {
        lastError = error;
        if (error instanceof NonRetryableError) break;
        if (attempt < maxRollbackAttempts) {
          log(
            `::warning::Rollback ${label} attempt ${attempt}/${maxRollbackAttempts} failed: ${error.message}`,
          );
          await sleep(retryDelayMs);
        }
      }
    }
    return { ok: false, error: lastError };
  }

  function isNotFound(result) {
    return /HTTP 404\b|\b404 Not Found\b|\bNot Found\b/i.test(`${result.stderr ?? ""}\n${result.stdout ?? ""}`);
  }

  async function rollbackOwnedObjects() {
    const rollback = {
      attempted: true,
      removedReleaseIds: [],
      deletedTag: false,
      channelPointerRestored: false,
      channelReleaseDeleted: false,
      warnings: [],
    };
    const warn = (message) => {
      rollback.warnings.push(message);
    };
    let ownedReleaseCleanupFailed = false;
    let channelCleanupFailed = false;

    // 0. Restore the shared prerelease channel pointer before removing the
    //    release it points at. The channel release is shared infrastructure:
    //    if this run created it, rollback deletes that owned release and its
    //    channel tag; otherwise it restores the previous manifest asset (or
    //    removes the asset it added if there was no previous manifest). If the
    //    pointer cannot be restored, the version release/tag is kept in place
    //    so clients never see a channel manifest pointing at deleted assets.
    if (state.channelPointerUpdateAttempted) {
      let channelReleases = null;
      try {
        channelReleases = await listReleases(rawExec);
      } catch (error) {
        channelCleanupFailed = true;
        warn(`Could not list GitHub Releases while rolling back the prerelease channel: ${error.message}`);
      }
      if (channelReleases) {
        const channelMatches = channelReleases.filter(
          (release) => release.tag_name === PRERELEASE_CHANNEL_TAG,
        );
        if (channelMatches.length > 1) {
          channelCleanupFailed = true;
          warn(
            `Multiple releases exist for the reserved prerelease channel tag ${PRERELEASE_CHANNEL_TAG}; leaving the channel untouched for manual recovery.`,
          );
        } else if (!state.channelReleaseExistedBefore) {
          // The channel release did not exist before this run; if it exists now
          // with the channel marker, this run created it (even if the create
          // response was lost). Delete the owned release and its channel tag.
          const channelRelease = channelMatches[0];
          if (channelRelease) {
            if (!isOwnedPrereleaseChannelRelease(channelRelease)) {
              channelCleanupFailed = true;
              warn(
                `Reserved prerelease channel release ${PRERELEASE_CHANNEL_TAG} exists without this workflow's channel marker; leaving it untouched.`,
              );
            } else {
              const deleted = await retryRollback(
                `delete prerelease channel release ${PRERELEASE_CHANNEL_TAG}`,
                async () => {
                  const result = await rawExec("gh", [
                    "release",
                    "delete",
                    PRERELEASE_CHANNEL_TAG,
                    "--yes",
                    "--cleanup-tag",
                  ]);
                  if (result.status === 0) return;
                  const after = await listReleases(rawExec);
                  if (!after.some((release) => release.tag_name === PRERELEASE_CHANNEL_TAG)) return;
                  throw new PublishError(
                    `gh release delete ${PRERELEASE_CHANNEL_TAG} failed with exit status ${result.status}${result.stderr?.trim() ? `: ${summarize(result.stderr)}` : ""}`,
                    result.status || 1,
                  );
                },
              );
              if (deleted.ok) {
                rollback.channelReleaseDeleted = true;
                rollback.channelPointerRestored = true;
                log(
                  `Rolled back prerelease channel release ${PRERELEASE_CHANNEL_TAG} created by this run.`,
                );
              } else {
                channelCleanupFailed = true;
                warn(
                  `Failed to delete prerelease channel release ${PRERELEASE_CHANNEL_TAG} created by this run: ${deleted.error.message}`,
                );
              }
            }
          }
        } else {
          // The channel release existed before this run: restore its previous
          // manifest asset (or remove the one this run added).
          const channelRelease = channelMatches[0];
          if (!channelRelease) {
            channelCleanupFailed = true;
            warn(
              `Prerelease channel release ${PRERELEASE_CHANNEL_TAG} disappeared during rollback; could not restore its manifest asset.`,
            );
          } else if (state.channelPreviousManifestExisted) {
            if (!state.channelPreviousManifestPath) {
              channelCleanupFailed = true;
              warn(
                `The previous prerelease channel manifest was not captured before the channel update; leaving ${config.tag} in place so the channel does not point at deleted assets.`,
              );
            } else {
              const previousManifestPath = state.channelPreviousManifestPath;
              const restored = await retryRollback("restore previous prerelease channel manifest", async () => {
                const result = await rawExec("gh", [
                  "release",
                  "upload",
                  PRERELEASE_CHANNEL_TAG,
                  previousManifestPath,
                  "--clobber",
                ]);
                if (result.status !== 0) {
                  throw new PublishError(
                    `gh release upload (restore) failed with exit status ${result.status}${result.stderr?.trim() ? `: ${summarize(result.stderr)}` : ""}`,
                    result.status || 1,
                  );
                }
              });
              if (restored.ok) {
                rollback.channelPointerRestored = true;
                log(
                  `Restored the previous ${config.manifestFile} asset on the prerelease channel after the failed ${config.tag} publish.`,
                );
              } else {
                channelCleanupFailed = true;
                warn(
                  `Failed to restore the previous prerelease channel manifest: ${restored.error.message}`,
                );
              }
            }
          } else {
            const removed = await retryRollback("remove prerelease channel manifest", async () => {
              const result = await rawExec("gh", [
                "release",
                "delete-asset",
                PRERELEASE_CHANNEL_TAG,
                config.manifestFile,
                "--yes",
              ]);
              if (result.status === 0) return;
              if (/not found|HTTP 404\b/i.test(`${result.stderr ?? ""}\n${result.stdout ?? ""}`)) return;
              throw new PublishError(
                `gh release delete-asset failed with exit status ${result.status}${result.stderr?.trim() ? `: ${summarize(result.stderr)}` : ""}`,
                result.status || 1,
              );
            });
            if (removed.ok) {
              rollback.channelPointerRestored = true;
              log(
                `Removed ${config.manifestFile} from the prerelease channel; the channel had no manifest before this run.`,
              );
            } else {
              channelCleanupFailed = true;
              warn(
                `Failed to remove ${config.manifestFile} from the prerelease channel: ${removed.error.message}`,
              );
            }
          }
        }
      }
    }

    if (channelCleanupFailed) {
      warn(
        `Skipped cleanup of release ${config.tag} and tag ${config.tag} because the prerelease channel pointer could not be restored; the published prerelease was kept so the channel stays consistent. Fix the channel release manually, then remove the leftover version release/tag if needed.`,
      );
      return rollback;
    }

    // 1. Delete releases owned by this run; the marker is in the body, so even
    //    a release created by a `gh release create` call that exited non-zero
    //    (or whose response was lost) is found here.
    if (state.releaseCreateAttempted) {
      let releases = null;
      try {
        releases = await listReleases(rawExec);
      } catch (error) {
        ownedReleaseCleanupFailed = true;
        warn(`Could not list GitHub Releases while rolling back: ${error.message}`);
      }
      if (releases) {
        const owned = releases.filter(
          (release) => release.tag_name === config.tag && hasMarker(release),
        );
        for (const release of owned) {
          if (typeof release.id !== "number" && typeof release.id !== "string") {
            ownedReleaseCleanupFailed = true;
            warn(`Owned release for ${config.tag} has no usable id; could not delete it.`);
            continue;
          }
          const id = encodeURIComponent(String(release.id));
          const deleted = await retryRollback(`delete release ${release.id}`, async () => {
            const result = await rawExec("gh", [
              "api",
              "--method",
              "DELETE",
              `repos/${config.repo}/releases/${id}`,
            ]);
            if (result.status === 0 || isNotFound(result)) return;
            throw new PublishError(
              `gh release delete failed with exit status ${result.status}${result.stderr?.trim() ? `: ${summarize(result.stderr)}` : ""}`,
              result.status || 1,
            );
          });
          if (deleted.ok) {
            rollback.removedReleaseIds.push(release.id);
            log(`Rolled back release ${release.id} created by this run (tag ${release.tag_name}).`);
          } else {
            ownedReleaseCleanupFailed = true;
            warn(`Failed to delete release ${release.id} created by this run: ${deleted.error.message}`);
          }
        }
      }
    }

    // 2. Delete the tag only when this run created the exact tag object and no
    //    owned release still needs it. Never delete a foreign or moved tag.
    if (state.tagPushAttempted && state.tagObjectSha) {
      if (ownedReleaseCleanupFailed) {
        warn(
          `Skipped remote tag ${config.tag} cleanup because a release created by this run could not be removed; remove the leftover release and then the tag manually.`,
        );
      } else {
        const deleted = await retryRollback(`delete tag ${config.tag}`, async () => {
          const before = await readRemoteTag(rawExec, config.tag);
          if (!before.exists) return false;
          if (before.objectSha !== state.tagObjectSha) {
            throw new NonRetryableError(
              `Remote tag ${config.tag} now points to ${before.objectSha}, not the tag object created by this run (${state.tagObjectSha}); leaving it untouched.`,
            );
          }
          const result = await rawExec("git", ["push", "origin", `:refs/tags/${config.tag}`]);
          if (result.status === 0) return true;
          const after = await readRemoteTag(rawExec, config.tag);
          if (!after.exists) return true;
          if (after.objectSha !== state.tagObjectSha) {
            throw new NonRetryableError(
              `Remote tag ${config.tag} changed while rolling back; leaving it untouched.`,
            );
          }
          throw new PublishError(
            `git push --delete ${config.tag} failed with exit status ${result.status}${result.stderr?.trim() ? `: ${summarize(result.stderr)}` : ""}`,
            result.status || 1,
          );
        });
        if (deleted.ok) {
          if (deleted.value === true) {
            rollback.deletedTag = true;
            log(`Rolled back remote tag ${config.tag} created by this run.`);
          }
        } else {
          warn(`Failed to delete remote tag ${config.tag} created by this run: ${deleted.error.message}`);
        }
      }
    }

    return rollback;
  }

  try {
    // Local validation before any remote mutation.
    const localAssets = readLocalAssets(releaseAssetsDir);
    const coveredCount = verifyLocalChecksums(releaseAssetsDir, localAssets);
    log(
      `Local ${CHECKSUMS_FILE} covers all ${coveredCount} staged release asset(s) and matches their bytes.`,
    );
    verifyPinnedCom0comSource(releaseAssetsDir, localAssets, log);
    readLocalChannelManifest(releaseAssetsDir, localAssets, config);
    const notesResult = await mustRun(
      "node",
      ["scripts/release-notes.js", config.version],
      "Generating release notes from CHANGELOG.md",
    );
    if (!notesResult.stdout.trim()) {
      throw new PublishError("release-notes.js produced empty release notes; refusing to publish.");
    }
    tempDir = mkdtempSync(join(tmpdir(), "tauterm-publish-"));
    const notesFile = join(tempDir, "release-notes.md");
    // Append the ownership marker before any remote object exists. The marker
    // is an HTML comment, hidden in rendered release notes, and lets rollback
    // identify this run's draft independently of command exit status.
    writeFileSync(notesFile, `${notesResult.stdout.trimEnd()}\n\n${config.marker}\n`, "utf8");

    await preflight();
    await createAndPushTag();

    state.releaseCreateAttempted = true;
    const createArgs = [
      config.tag,
      "--target",
      config.sourceSha,
      "--title",
      config.tag,
      "--notes-file",
      notesFile,
      "--draft",
    ];
    if (config.prerelease) createArgs.push("--prerelease");
    for (const name of localAssets) createArgs.push(join(releaseAssetsDir, name));

    const created = await exec("gh", ["release", "create", ...createArgs]);
    if (created.status !== 0) {
      throw new PublishError(
        `Creating draft release ${config.tag} failed with exit status ${created.status}${created.stderr?.trim() ? `:\n${summarize(created.stderr)}` : ""}`,
        created.status || 1,
      );
    }

    const release = await verifyDraftRelease(localAssets);
    // Verify every uploaded asset name, size and SHA-256 before anything becomes
    // public or is promoted to latest. A mismatch throws here and the catch
    // block rolls back the marker-owned draft and the run-owned tag.
    await verifyUploadedAssets(release, localAssets);
    await promoteRelease(release);

    state.finalized = true;
    outcome.status = "published";
    outcome.exitCode = 0;
    log(`Published ${config.prerelease ? "pre-release" : "stable release"} ${config.tag}.`);
  } catch (error) {
    const cancelled =
      error instanceof CancelledError || (!(error instanceof PublishError) && state.cancelledSignal);
    if (cancelled) {
      const signal = state.cancelledSignal ?? error.signal ?? "SIGTERM";
      outcome.status = "cancelled";
      outcome.exitCode = signalExitCode(signal);
      outcome.error = `Release publish cancelled by ${signal}.`;
      log(`::warning::Release publish cancelled by ${signal}; preserving exit status ${outcome.exitCode}.`);
    } else {
      outcome.status = "failed";
      outcome.exitCode = error instanceof PublishError ? error.exitCode : 1;
      outcome.error = error?.message ?? String(error);
      log(`::error::${outcome.error}`);
    }

    if (!state.finalized && (state.releaseCreateAttempted || state.tagPushAttempted)) {
      log(
        `::warning::Rolling back objects created by this run; the original exit status ${outcome.exitCode} is preserved.`,
      );
      const rollback = await rollbackOwnedObjects();
      outcome.rollback = rollback;
      for (const warning of rollback.warnings) log(`::warning::${warning}`);
      log(
        `Rollback finished: removed release(s) [${rollback.removedReleaseIds.join(", ") || "none"}], deleted tag=${rollback.deletedTag}, channelPointerRestored=${rollback.channelPointerRestored}, channelReleaseDeleted=${rollback.channelReleaseDeleted}, warnings=${rollback.warnings.length}.`,
      );
    } else if (!state.finalized) {
      log("Nothing created by this run to roll back.");
    }
  } finally {
    signals.off("SIGINT", onSignal);
    signals.off("SIGTERM", onSignal);
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Temporary notes cleanup must never affect the publish result.
      }
    }
  }

  return outcome;
}

async function main() {
  const result = await publishRelease();
  if (result.status !== "published") {
    process.exitCode = result.exitCode;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Unexpected release publish failure: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
