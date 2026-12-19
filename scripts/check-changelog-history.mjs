#!/usr/bin/env node
/**
 * Released CHANGELOG sections are immutable: an entry that shipped in a tagged release
 * must never be rewritten in place. New work belongs under Unreleased or the next release.
 *
 * Compares every versioned section present in a release tag's CHANGELOG with the same
 * section in the working tree. Run from a full clone (or fetch tags first); a source
 * archive without Git metadata skips this history check.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const TAG_VERSION = /^v(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)$/;
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
/**
 * History before this tag predates the immutability rule and is intentionally not
 * rewritten. From v0.6.18 onward, every section published in a tag is compared; older
 * sections that merely travel along inside a later tag snapshot are outside the rule.
 */
const IMMUTABLE_SINCE = "v0.6.18";

function git(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isGitCheckout() {
  try {
    git(["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

/** Parse `## [version] ...` sections; the heading and its body are compared verbatim. */
export function changelogSections(text) {
  const lines = text.split(/\r?\n/);
  const sections = new Map();
  let current = null;
  let buffer = [];
  const flush = () => {
    if (current !== null) {
      if (sections.has(current)) {
        throw new Error(`duplicate CHANGELOG section [${current}]`);
      }
      sections.set(current, buffer.join("\n").trim());
    }
    buffer = [];
  };
  for (const line of lines) {
    const heading = /^##\s+\[([^\]]+)\]/.exec(line);
    if (heading) {
      flush();
      current = heading[1];
      buffer = [line];
      continue;
    }
    if (current !== null) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

if (!isGitCheckout()) {
  console.log("ℹ️  CHANGELOG history check skipped: not a Git checkout.");
  process.exit(0);
}

function versionParts(tag) {
  const version = tag.slice(1);
  const [core, suffix] = version.split("-", 2);
  const [major, minor, patch] = core.split(".").map(Number);
  const prerelease = suffix ? suffix.split(".") : null;
  return { major, minor, patch, prerelease };
}

function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease.join(".").localeCompare(b.prerelease.join("."), "en", { numeric: true });
}

if (!TAG_VERSION.test(IMMUTABLE_SINCE)) {
  console.error(`❌ invalid IMMUTABLE_SINCE tag: ${IMMUTABLE_SINCE}`);
  process.exit(1);
}

const tags = git(["tag", "--list", "v*"])
  .split(/\r?\n/)
  .filter(Boolean)
  .filter((tag) => TAG_VERSION.test(tag))
  .filter((tag) => compareVersions(tag, IMMUTABLE_SINCE) >= 0);
if (tags.length === 0) {
  console.error(
    "❌ CHANGELOG history check needs release tags; fetch full history and tags (git fetch --tags).",
  );
  process.exit(1);
}

let current;
try {
  current = changelogSections(readFileSync(resolve(root, "CHANGELOG.md"), "utf8"));
} catch (error) {
  console.error(`❌ CHANGELOG.md: ${error.message}`);
  process.exit(1);
}
const failures = [];
let compared = 0;

for (const tag of tags) {
  let released;
  try {
    released = changelogSections(git(["show", `${tag}:CHANGELOG.md`]));
  } catch (error) {
    failures.push(`${tag}: cannot read CHANGELOG.md at the tag (${error.message})`);
    continue;
  }
  for (const [version, body] of released) {
    if (version === "Unreleased") continue;
    if (!RELEASE_VERSION.test(version) || compareVersions(`v${version}`, IMMUTABLE_SINCE) < 0) {
      continue;
    }
    const now = current.get(version);
    if (now === undefined) {
      failures.push(`${tag}: released section [${version}] was removed from CHANGELOG.md`);
      continue;
    }
    compared += 1;
    if (now !== body) {
      failures.push(
        `${tag}: released section [${version}] changed after publication; move new notes to Unreleased or a new version`,
      );
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`❌ ${failure}`);
  process.exit(1);
}
console.log(`✅ CHANGELOG history: ${compared} released section(s) unchanged across ${tags.length} tag(s).`);
