// Keep the human-readable platform document in sync with src-tauri/platform-matrix.json,
// which is the single source of truth for support floors (also embedded by Rust at build time)
// and the Windows WebView2 distribution policy (mirrored into Tauri's build config).
//
// Usage:
//   node scripts/platform-matrix.mjs            # check
//   node scripts/platform-matrix.mjs --write    # regenerate the marked block

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateWindowsWebviewPolicy } from "./lib/windows-webview-policy.js";

const root = resolve(import.meta.dirname, "..");
const matrixPath = resolve(root, "src-tauri/platform-matrix.json");
const docPath = resolve(root, "docs/community/SUPPORTED_PLATFORMS.md");
const START = "<!-- platform-matrix:start -->";
const END = "<!-- platform-matrix:end -->";

const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
const problems = [];

if (matrix.schemaVersion !== 1) problems.push(`unsupported schemaVersion ${matrix.schemaVersion}`);
if (!Array.isArray(matrix.platforms) || matrix.platforms.length === 0) {
  problems.push("platforms must be a non-empty array");
}

const required = ["id", "os", "arch", "package", "label", "runtimeDeps", "notes"];
const seen = new Set();
for (const entry of matrix.platforms ?? []) {
  for (const field of required) {
    if (typeof entry[field] !== "string" || entry[field].length === 0) {
      problems.push(`${entry.id ?? "<no id>"}: missing ${field}`);
    }
  }
  for (const floor of ["minOs", "minWebview"]) {
    if (!entry[floor]?.kind || !entry[floor]?.version) {
      problems.push(`${entry.id}: missing ${floor}.kind/version`);
    }
  }
  if (seen.has(entry.id)) problems.push(`duplicate platform id ${entry.id}`);
  seen.add(entry.id);
}

// The Windows installer policy is owned by the matrix; Tauri's effective configuration may only
// mirror it. Keeping the check here prevents a mode or version floor from being changed in one
// place and silently shipping another (for example re-embedding the offline runtime installer).
const tauriConfig = JSON.parse(readFileSync(resolve(root, "src-tauri/tauri.conf.json"), "utf8"));
const windowsOverridePath = resolve(root, "src-tauri/tauri.windows.conf.json");
const windowsOverrideConfig = existsSync(windowsOverridePath)
  ? JSON.parse(readFileSync(windowsOverridePath, "utf8"))
  : {};
problems.push(
  ...validateWindowsWebviewPolicy({
    platforms: matrix.platforms,
    tauriConfig,
    windowsOverrideConfig,
  }),
);

// The frontend build target is part of the same support contract: a JS level above what the
// declared WebView floors provide would make "supported" installations unable to run the bundle.
// Keep the Vite target and the matrix in lockstep so neither can be lowered/raised alone.
const frontendTargets = matrix.frontendTargets;
if (!Array.isArray(frontendTargets) || frontendTargets.length === 0
  || frontendTargets.some((target) => typeof target !== "string" || target.length === 0)) {
  problems.push("frontendTargets must be a non-empty array of build target names");
} else {
  const viteConfig = readFileSync(resolve(root, "vite.config.ts"), "utf8");
  const declared = viteConfig.match(/target:\s*\[([^\]]+)\]/)?.[1];
  if (!declared) {
    problems.push("vite.config.ts has no build.target declaration");
  } else {
    const viteTargets = [...declared.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    if (JSON.stringify(viteTargets) !== JSON.stringify(frontendTargets)) {
      problems.push(
        `vite.config.ts build.target [${viteTargets.join(", ")}] does not match platform-matrix frontendTargets [${frontendTargets.join(", ")}]`,
      );
    }
  }
}

export function renderMatrix(current) {
  const rows = current.platforms.map(
    (entry) =>
      `| ${entry.label} | ${entry.os} / ${entry.arch} | ${entry.package} | ` +
      `\`${entry.minOs.version}\` (${entry.minOs.kind}) | ` +
      `\`${entry.minWebview.version}\` (${entry.minWebview.kind}) | ${entry.runtimeDeps} |`,
  );
  return [
    START,
    "| 平台 | OS / 架构 | 安装包 | 最低 OS | 最低 WebView | 运行时依赖 |",
    "|---|---|---|---|---|---|",
    ...rows,
    END,
  ].join("\n");
}

const rendered = renderMatrix(matrix);
const doc = readFileSync(docPath, "utf8");
const startIndex = doc.indexOf(START);
const endIndex = doc.indexOf(END);
if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
  problems.push("SUPPORTED_PLATFORMS.md is missing the platform-matrix markers");
} else {
  const existing = doc.slice(startIndex, endIndex + END.length);
  const generated = existing.replace(existing, rendered);
  if (existing !== generated) {
    if (process.argv.includes("--write")) {
      writeFileSync(docPath, doc.replace(existing, rendered), "utf8");
      console.log("platform-matrix: regenerated the table in SUPPORTED_PLATFORMS.md");
    } else {
      problems.push(
        "SUPPORTED_PLATFORMS.md platform table is stale; run `node scripts/platform-matrix.mjs --write`",
      );
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`platform-matrix: ${problem}`);
  process.exit(1);
}
console.log(
  `platform-matrix: ${matrix.platforms.length} supported platforms consistent with SUPPORTED_PLATFORMS.md`,
);
