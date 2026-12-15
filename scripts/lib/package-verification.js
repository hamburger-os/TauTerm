// Pure helpers shared by the package-level install/upgrade verification scripts.
//
// Nothing in this module touches the host: versions, release selection, SHA256SUMS,
// application-log evidence and the platform check transcript are parsed here so they can be
// unit-tested on any developer machine. The platform scripts (`verify-installed-package.ps1`,
// `verify-installed-package.sh`, `verify-installed-package.mjs macos`) only perform OS mutations
// on GitHub-hosted runners and hand the raw evidence back to these helpers.

export const RELEASE_VERSION_SOURCE = String.raw`\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?`;
const RELEASE_VERSION = new RegExp(`^${RELEASE_VERSION_SOURCE}$`);
const RELEASE_TAG = new RegExp(`^v(${RELEASE_VERSION_SOURCE})$`);
const COMPARABLE_VERSION =
  /^v?(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-(alpha|beta|rc)\.(\d+))?$/;

/** Return the version part of a release tag (`v0.6.16` -> `0.6.16`), or null. */
export function parseReleaseTag(tag) {
  const match = RELEASE_TAG.exec(String(tag ?? "").trim());
  return match ? match[1] : null;
}

/** Strip an optional leading `v` from a version; null when it is not a release version. */
export function normalizeVersion(value) {
  const text = String(value ?? "").trim().replace(/^v/, "");
  return RELEASE_VERSION.test(text) ? text : null;
}

export function parseComparableVersion(value) {
  const match = COMPARABLE_VERSION.exec(String(value ?? "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    fourth: match[4] === undefined ? null : Number(match[4]),
    prerelease: match[5] ? { label: match[5], number: Number(match[6]) } : null,
  };
}

function prereleaseRank(label) {
  return { alpha: 0, beta: 1, rc: 2 }[label] ?? -1;
}

/** Semver-style comparison of TauTerm release versions (prerelease < stable). */
export function compareVersions(left, right) {
  const a = parseComparableVersion(left);
  const b = parseComparableVersion(right);
  if (!a || !b) {
    throw new Error(`Cannot compare invalid versions: ${JSON.stringify(left)} vs ${JSON.stringify(right)}`);
  }
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  // Windows file metadata may carry a trailing build component (`0.6.16.0`). Treat an absent
  // component and an explicit zero as equal.
  const fourthA = a.fourth ?? 0;
  const fourthB = b.fourth ?? 0;
  if (fourthA !== fourthB) return fourthA < fourthB ? -1 : 1;
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const rankA = prereleaseRank(a.prerelease.label);
  const rankB = prereleaseRank(b.prerelease.label);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  if (a.prerelease.number !== b.prerelease.number) {
    return a.prerelease.number < b.prerelease.number ? -1 : 1;
  }
  return 0;
}

/**
 * Compare an observed version string (package metadata, file version resource, startup log or
 * Info.plist) with the expected package version. Accepts `v0.6.16`, `0.6.16` and the four-part
 * Windows form `0.6.16.0`; anything else, including extra text, does not match.
 */
export function versionsMatch(actual, expected) {
  const a = parseComparableVersion(actual);
  const b = parseComparableVersion(expected);
  if (!a || !b) return false;
  if (a.prerelease?.label !== b.prerelease?.label) return false;
  if ((a.prerelease?.number ?? null) !== (b.prerelease?.number ?? null)) return false;
  if (a.major !== b.major || a.minor !== b.minor || a.patch !== b.patch) return false;
  // Only the observed version may carry the zero build component Windows adds.
  if (a.fourth !== null && a.fourth !== 0) return false;
  if (b.fourth !== null && b.fourth !== 0) return false;
  return true;
}

/** Find exactly one asset whose name ends with `suffix`. */
export function pickReleaseAsset(release, suffix) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const matches = assets.filter((asset) => typeof asset?.name === "string" && asset.name.endsWith(suffix));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one asset ending with ${JSON.stringify(suffix)} in release ${release?.tag_name ?? "<unknown>"}, found ${matches.length}.`,
    );
  }
  return matches[0];
}

/**
 * Pick the newest published, non-prerelease release strictly older than `currentVersion` that
 * contains every required asset. Drafts and prereleases are never used as an upgrade baseline.
 */
export function selectPreviousRelease(releases, currentVersion, { requiredSuffixes = [] } = {}) {
  const current = normalizeVersion(currentVersion);
  if (!current) throw new Error(`Current version is not a release version: ${JSON.stringify(currentVersion)}`);
  if (!Array.isArray(releases)) throw new Error("Release list is not an array.");

  const skipped = [];
  const candidates = [];
  for (const release of releases) {
    const tag = String(release?.tag_name ?? "");
    const version = parseReleaseTag(tag);
    if (!version) {
      skipped.push(`${tag || "<untagged>"}: not a release tag`);
      continue;
    }
    if (release.draft === true) {
      skipped.push(`${tag}: draft`);
      continue;
    }
    if (release.prerelease === true) {
      skipped.push(`${tag}: prerelease`);
      continue;
    }
    if (compareVersions(version, current) >= 0) {
      skipped.push(`${tag}: not older than ${current}`);
      continue;
    }
    const missing = requiredSuffixes.filter((suffix) => {
      const assets = Array.isArray(release.assets) ? release.assets : [];
      return assets.filter((asset) => typeof asset?.name === "string" && asset.name.endsWith(suffix)).length !== 1;
    });
    if (missing.length > 0) {
      skipped.push(`${tag}: missing exactly-one asset for ${missing.join(", ")}`);
      continue;
    }
    candidates.push({ release, tag, version });
  }

  candidates.sort((a, b) => compareVersions(b.version, a.version));
  if (candidates.length === 0) {
    throw new Error(
      `No published stable release older than ${current}${requiredSuffixes.length ? ` with assets ${requiredSuffixes.join(", ")}` : ""} was found. ` +
        `Considered: ${skipped.join("; ") || "<none>"}`,
    );
  }
  return candidates[0];
}

/**
 * Parse a release `SHA256SUMS` file (`<64 hex>  <file name>` lines).
 * Returns a Map of file name -> lowercase digest and rejects malformed or duplicate entries.
 */
export function parseSha256Sums(text) {
  const entries = new Map();
  const lines = String(text ?? "").split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+?)\s*$/.exec(line);
    if (!match) {
      throw new Error(`SHA256SUMS line ${index + 1} is malformed: ${JSON.stringify(rawLine)}`);
    }
    const name = match[2];
    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error(`SHA256SUMS line ${index + 1} has an unsafe file name: ${JSON.stringify(name)}`);
    }
    if (entries.has(name)) {
      throw new Error(`SHA256SUMS lists ${name} more than once.`);
    }
    entries.set(name, match[1].toLowerCase());
  });
  return entries;
}

/**
 * Compare `{ name, sha256 }` observations with a release `SHA256SUMS` manifest.
 * Every observed file must be listed and match; unlisted-by-observation manifest entries are
 * ignored because jobs download only the platform artifacts they need.
 */
export function verifyChecksums(manifestText, observations) {
  const manifest = parseSha256Sums(manifestText);
  const results = observations.map(({ name, sha256 }) => {
    const expected = manifest.get(name) ?? null;
    const actual = String(sha256 ?? "").toLowerCase();
    return { name, expected, actual, ok: expected !== null && expected === actual };
  });
  return { ok: results.every((entry) => entry.ok), results };
}

// ── Application log evidence ──────────────────────────────────────────────────────────────────

const LOG_LEVEL = /^\[[^\]]+\]\s+\[(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]\s/;
const STARTUP_BANNER = /TauTerm v(\S+) 已启动/g;

// Hard failure markers: a crash (Rust panic / native abort) or a fatal startup failure. Plain
// `[ERROR]` lines are recorded as evidence but are not failures on their own: the automatic
// updater check logs a frontend error when GitHub is unreachable, which is unrelated to whether
// the installed package launched. Fatal startup failures also write `startup-fatal.txt` and log
// `TauTerm failed to start.`, so they remain hard failures.
const PROBLEM_PATTERNS = [
  { kind: "rust-panic", pattern: /thread '[^']*' panicked at/i },
  { kind: "rust-panic", pattern: /\bpanicked at\b/ },
  { kind: "rust-panic", pattern: /\bthread panic\b/i },
  { kind: "fatal-runtime", pattern: /\bfatal runtime error\b/i },
  { kind: "startup-fatal", pattern: /TauTerm failed to start\./ },
  { kind: "native-fault", pattern: /\b(?:STATUS_ACCESS_VIOLATION|STATUS_STACK_BUFFER_OVERRUN|SIGSEGV|SIGABRT)\b/ },
];

export function parseStartupBanners(text) {
  const banners = [];
  String(text ?? "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      STARTUP_BANNER.lastIndex = 0;
      let match;
      while ((match = STARTUP_BANNER.exec(line)) !== null) {
        banners.push({ line: index + 1, version: match[1], text: line.trim().slice(0, 300) });
      }
    });
  return banners;
}

/** Scan one log stream for crash/fatal/panic markers and record ERROR/WARN counts. */
export function findLogProblems(text) {
  const findings = [];
  const errorLines = [];
  let warnCount = 0;
  String(text ?? "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const level = LOG_LEVEL.exec(trimmed)?.[1];
      if (level === "ERROR") errorLines.push({ line: index + 1, text: trimmed.slice(0, 400) });
      if (level === "WARN" || level === "WARNING") warnCount += 1;
      if (level === "FATAL" || level === "CRITICAL") {
        findings.push({ line: index + 1, kind: `${level.toLowerCase()}-level`, text: trimmed.slice(0, 400) });
        return;
      }
      for (const { kind, pattern } of PROBLEM_PATTERNS) {
        if (pattern.test(trimmed)) {
          findings.push({ line: index + 1, kind, text: trimmed.slice(0, 400) });
          break;
        }
      }
    });
  return { findings, errorLines, warnCount };
}

/** Whether a file inside the crash-diagnostics directory is a crash artifact (vs. stray data). */
export function isCrashArtifactName(name) {
  const base = String(name ?? "");
  return (
    /\.dmp$/i.test(base) ||
    /(?:^|_)panic_p\d+\.txt$/i.test(base) ||
    base === "startup-fatal.txt"
  );
}

/**
 * Decide whether captured launch evidence is acceptable.
 *
 * `logFiles` / `extraFiles` are `{ name, text }`; `crashFiles` is a list of file names present in
 * the crash-diagnostics directory. Any file in that directory fails the gate: the directory is
 * only created and written for crash reports and fatal startup reports.
 */
export function evaluateLogEvidence({
  logFiles = [],
  extraFiles = [],
  crashFiles = [],
  expectedVersion,
  requireStartup = true,
  crashDirExists = false,
  requireCrashDir = true,
}) {
  const expected = normalizeVersion(expectedVersion);
  const failures = [];
  const banners = [];
  const findings = [];
  const errorLines = [];
  let warnCount = 0;

  for (const file of [...logFiles, ...extraFiles]) {
    const name = file.name ?? "<memory>";
    const scan = findLogProblems(file.text);
    for (const finding of scan.findings) findings.push({ file: name, ...finding });
    for (const errorLine of scan.errorLines) errorLines.push({ file: name, ...errorLine });
    warnCount += scan.warnCount;
  }
  for (const file of logFiles) {
    const name = file.name ?? "<memory>";
    for (const banner of parseStartupBanners(file.text)) banners.push({ file: name, ...banner });
  }

  if (!expected) failures.push(`expected version is not a release version: ${JSON.stringify(expectedVersion)}`);
  if (logFiles.length === 0) failures.push("no TauTerm system log files were captured");
  if (requireStartup && banners.length === 0) {
    failures.push("no startup banner (`TauTerm v<version> 已启动`) was found in the captured logs");
  }
  const mismatched = banners.filter((banner) => !versionsMatch(banner.version, expected ?? ""));
  if (mismatched.length > 0) {
    failures.push(
      `startup banner version mismatch: expected ${expected}, saw ${[...new Set(mismatched.map((b) => b.version))].join(", ")}`,
    );
  }
  if (findings.length > 0) {
    failures.push(
      `crash/fatal/panic markers found: ${findings.map((f) => `${f.file}:${f.line} [${f.kind}] ${f.text}`).join(" | ")}`,
    );
  }
  if (requireCrashDir && !crashDirExists) {
    failures.push("the crash-diagnostics directory was not created during launch");
  }
  if (crashFiles.length > 0) {
    failures.push(`crash/fatal artifacts present: ${crashFiles.join(", ")}`);
  }

  return {
    ok: failures.length === 0,
    expectedVersion: expected,
    failures,
    banners,
    findings,
    errorLines,
    errorCount: errorLines.length,
    warnCount,
    crashFiles,
    crashDirExists,
    logFiles: logFiles.map((file) => file.name ?? "<memory>"),
    extraFiles: extraFiles.map((file) => file.name ?? "<memory>"),
  };
}

// ── Platform catalogs and check transcripts ───────────────────────────────────────────────────

const PLATFORM_OS = { windows: "windows", linux: "linux", "macos-arm": "macos", macos: "macos" };

/** Select the updater-target catalog entries that belong to a verification platform. */
export function selectUpdaterTargets(catalog, platform) {
  const os = PLATFORM_OS[platform];
  if (!os) throw new Error(`Unknown package verification platform: ${JSON.stringify(platform)}`);
  const entries = (Array.isArray(catalog) ? catalog : []).filter((entry) => entry?.os === os);
  if (entries.length === 0) {
    throw new Error(`No updater targets are catalogued for platform ${platform} (os ${os}).`);
  }
  return entries;
}

/**
 * Parse the tab-separated transcript written by the PowerShell/bash verifiers:
 * each line is `status<TAB>name<TAB>detail` (status is pass, fail or info).
 */
export function parseChecksTsv(text) {
  const checks = [];
  const failures = [];
  const lines = String(text ?? "").split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) return;
    const [status, name, ...rest] = line.split("\t");
    if (!["pass", "fail", "info"].includes(status)) {
      throw new Error(`Check transcript line ${index + 1} has an invalid status: ${JSON.stringify(status)}`);
    }
    if (!name) throw new Error(`Check transcript line ${index + 1} has no check name.`);
    const detail = rest.join("\t").trim();
    checks.push({ status, name, detail });
    if (status === "fail") failures.push(`${name}${detail ? `: ${detail}` : ""}`);
  });
  const totals = { pass: 0, fail: 0, info: 0 };
  for (const check of checks) totals[check.status] += 1;
  return { ok: totals.fail === 0, totals, checks, failures };
}

/** Build the JSON summary written next to every platform's evidence. */
export function buildSummary({ platform, checks, details = {} }) {
  const totals = { pass: 0, fail: 0, info: 0 };
  for (const check of checks) totals[check.status] += 1;
  return {
    platform,
    generatedAt: new Date().toISOString(),
    ok: totals.fail === 0,
    totals,
    failures: checks.filter((check) => check.status === "fail").map((check) => `${check.name}${check.detail ? `: ${check.detail}` : ""}`),
    checks,
    details,
  };
}
