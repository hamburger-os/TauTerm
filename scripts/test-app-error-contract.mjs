#!/usr/bin/env node
/**
 * Self-tests for `scripts/check-app-error-contract.mjs`.
 *
 * Each case writes a tiny throwaway repository under the OS temp directory, runs the real checker
 * against it, and asserts the exit code and diagnostic. The final case runs the checker against
 * this repository so the fixture behaviour and the shipped contract are verified together.
 *
 * Run: node scripts/test-app-error-contract.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const CHECKER = path.join(REPO_ROOT, "scripts", "check-app-error-contract.mjs");

const BASE_EN = {
  unknown: "The operation failed.",
  internal: "TauTerm hit an internal error.",
  permission_denied: "The operating system denied the operation.",
};
const BASE_ZH = {
  unknown: "操作失败。",
  internal: "TauTerm 内部错误。",
  permission_denied: "操作系统拒绝了该操作。",
};

const DEFAULT_RUST = [
  'const DEMO_CONST: &str = "demo_const_failed";',
  "fn demo() -> AppError {",
  '    let _session_id = "session_id";',
  '    AppError::new("session_demo_failed", "demo detail")',
  "}",
  "fn demo2() -> AppError { AppError::new(DEMO_CONST, \"demo\") }",
  "fn demo3() -> AppError { AppError::internal(\"demo\") }",
  "",
].join("\n");

const DEFAULT_TS = "export const ok = (error: unknown) => formatAppError(error);\n";

function write(root, relativePath, content) {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/**
 * @param {object} options
 * @param {string} [options.rust]
 * @param {Record<string,string>} [options.rustFiles] extra Rust files (relative path -> content)
 * @param {Record<string,string>} [options.ts] file-relative-path -> content
 * @param {Record<string,string>} [options.extraEn]
 * @param {Record<string,string>} [options.extraZh]
 * @param {string[]} [options.removeEn]
 * @param {string[]} [options.removeZh]
 * @param {boolean} [options.skipRust]
 * @param {boolean} [options.skipTs]
 */
function createFixture(options = {}) {
  const {
    rust = DEFAULT_RUST,
    rustFiles = {},
    ts = { "src/app.ts": DEFAULT_TS },
    extraEn = {},
    extraZh = {},
    removeEn = [],
    removeZh = [],
    skipRust = false,
    skipTs = false,
  } = options;
  const root = mkdtempSync(path.join(tmpdir(), "tauterm-app-error-"));
  if (!skipRust) write(root, "src-tauri/src/lib.rs", rust);
  for (const [file, content] of Object.entries(rustFiles)) write(root, file, content);
  if (!skipTs) {
    for (const [file, content] of Object.entries(ts)) write(root, file, content);
  }
  const remove = new Set();
  for (const key of removeEn) remove.add(`en:${key}`);
  for (const key of removeZh) remove.add(`zh:${key}`);
  const en = { ...BASE_EN };
  const zh = { ...BASE_ZH };
  if (!skipRust) {
    en.session_demo_failed = "The demo operation failed.";
    zh.session_demo_failed = "演示操作失败。";
    en.demo_const_failed = "The const demo failed.";
    zh.demo_const_failed = "常量演示失败。";
  }
  for (const [key, value] of Object.entries(extraEn)) en[key] = value;
  for (const [key, value] of Object.entries(extraZh)) zh[key] = value;
  for (const key of removeEn) delete en[key];
  for (const key of removeZh) delete zh[key];
  write(root, "src/i18n/locales/en-US.json", JSON.stringify({ appErrors: en }, null, 2));
  write(root, "src/i18n/locales/zh-CN.json", JSON.stringify({ appErrors: zh }, null, 2));
  return root;
}

function runChecker(root) {
  return spawnSync(process.execPath, [CHECKER, "--root", root], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

const cases = [];
function test(name, run) {
  cases.push({ name, run });
}

test("valid fixture passes (literal, const, internal, allowlisted non-code literal, ui_* code)", () => {
  const root = createFixture({
    ts: {
      "src/app.ts":
        'import { formatAppError } from "./utils/appError";\n' +
        'export const ok = (error: unknown) => formatAppError(error);\n' +
        'export const invalid = () => { throw frontendError("ui_demo_invalid"); };\n',
      // Comparing the stable semantic code is allowed; only message-text matching is rejected.
      "src/services/sftpErrors.ts":
        'export const isSftpCode = (code: string) => code.startsWith("sftp_");\n' +
        "export const sftpErrorMessage = (value: unknown) => formatAppError(value);\n",
    },
    extraEn: { ui_demo_invalid: "The demo input is invalid." },
    extraZh: { ui_demo_invalid: "演示输入无效。" },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /AppError contract passed: 3 backend codes \+ 1 frontend codes/);
    assert.match(result.stdout, /no raw error rendering outside 4 documented diagnostic helpers/);
    assert.match(result.stdout, /7 classification surfaces are code-only/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("emitted codes from LocalShellError::new and RttErrorCode/SftpErrorCode mappings are scanned", () => {
  const mappingRust = [
    DEFAULT_RUST,
    "impl RttErrorCode {",
    "    pub fn as_str(self) -> &'static str {",
    "        match self {",
    '            Self::ProbePermissionDenied => "probe_permission_denied",',
    '            Self::InvalidConfig => "invalid_config",',
    "        }",
    "    }",
    "}",
    "impl SftpErrorCode {",
    '    pub fn app_code(self) -> &\'static str { "sftp_demo_failed" }',
    "}",
    'fn elevate() -> LocalShellError { LocalShellError::new("localshell_demo_cancelled", "demo") }',
    "",
  ].join("\n");
  const emitted = {
    localshell_demo_cancelled: "The demo elevation was cancelled.",
    probe_permission_denied: "Access to the debug probe was denied.",
    invalid_config: "The RTT configuration is invalid.",
    sftp_demo_failed: "The demo SFTP operation failed.",
    fresh_fault: "The demo RTT fault occurred.",
  };
  const emittedZh = {
    localshell_demo_cancelled: "演示提权已取消。",
    probe_permission_denied: "无权访问调试探针。",
    invalid_config: "RTT 配置无效。",
    sftp_demo_failed: "演示 SFTP 操作失败。",
    fresh_fault: "演示 RTT 故障。",
  };
  // `fresh_fault` deliberately has no module prefix and is not a known shared code: only the
  // explicit *error*.rs `as_str`/`app_code` mapping scan can find it.
  const mappingFile = [
    "impl RttErrorCode {",
    "    pub fn as_str(self) -> &'static str {",
    "        match self {",
    '            Self::FreshFault => "fresh_fault",',
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");
  const failing = createFixture({
    rust: mappingRust,
    rustFiles: { "src-tauri/src/plugins/rtt/error.rs": mappingFile },
  });
  try {
    const result = runChecker(failing);
    assert.equal(result.status, 1);
    for (const code of Object.keys(emitted)) {
      assert.match(result.stderr, new RegExp(`AppError code "${code}".*missing from en-US appErrors`));
    }
  } finally {
    rmSync(failing, { recursive: true, force: true });
  }
  const passing = createFixture({
    rust: mappingRust,
    rustFiles: { "src-tauri/src/plugins/rtt/error.rs": mappingFile },
    extraEn: emitted,
    extraZh: emittedZh,
  });
  try {
    const result = runChecker(passing);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(passing, { recursive: true, force: true });
  }
});

test("message-substring classification in a classification module fails", () => {
  const root = createFixture({
    ts: {
      "src/plugins/local-shell/index.ts":
        "export function classify(errorMessage: string) {\n" +
        '  return errorMessage.includes("cancelled");\n' +
        "}\n",
    },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /src\/plugins\/local-shell\/index\.ts:2: error\/log message-substring classification "errorMessage\.includes\("/,
    );
    assert.match(result.stderr, /classify by AppError\.code/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing en-US key for a Rust AppError code fails", () => {
  const root = createFixture({ removeEn: ["session_demo_failed"] });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AppError code "session_demo_failed".*missing from en-US appErrors/);
    assert.doesNotMatch(result.stderr, /missing from zh-CN appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing zh-CN key for a Rust AppError code fails", () => {
  const root = createFixture({ removeZh: ["demo_const_failed"] });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AppError code "demo_const_failed".*missing from zh-CN appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AppError::new with a non-prefixed literal is still required in both catalogs", () => {
  const root = createFixture({
    rust: `${DEFAULT_RUST}fn demo4() -> AppError { AppError::new("custom_failure", "detail") }\n`,
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AppError code "custom_failure".*missing from en-US appErrors/);
    assert.match(result.stderr, /AppError code "custom_failure".*missing from zh-CN appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unresolved AppError::new constant fails closed", () => {
  const root = createFixture({
    rust: `${DEFAULT_RUST}fn demo4() -> AppError { AppError::new(MISSING_CODE, "detail") }\n`,
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot resolve AppError::new\(MISSING_CODE\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("code-shaped module-prefixed Rust literal outside the non-code allowlist requires a key", () => {
  const root = createFixture({
    rust: `${DEFAULT_RUST}fn demo4() { let _flag = "session_unlisted_marker"; }\n`,
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AppError code "session_unlisted_marker".*missing from en-US appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw String(error) in a user-visible surface fails", () => {
  const root = createFixture({
    ts: { "src/app.ts": 'export function fail(error: unknown) { showToast("error", String(error)); }\n' },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/app\.ts:1: raw error rendering "String\(error\)"/);
    assert.match(result.stderr, /formatAppError\(error\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("template interpolation of a raw error fails", () => {
  const root = createFixture({
    ts: {
      "src/panel.tsx":
        'export function render(error: unknown, t: (key: string) => string) { return `${t("panel.failed")}: ${error.message}`; }\n',
    },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/panel\.tsx:1: raw error rendering/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reading error.message for display fails", () => {
  const root = createFixture({
    ts: { "src/panel.ts": 'export function message(error: unknown) { return error.message; }\n' },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/panel\.ts:1: raw error rendering "error\.message"/);
    assert.match(result.stderr, /appErrorDetail\(error\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("documented diagnostic helper may read raw error text", () => {
  const root = createFixture({
    ts: {
      "src/utils/runtimeDiagnostics.ts":
        "export function detail(error: unknown) { return error instanceof Error ? error.message : String(error); }\n",
    },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the allowlist is per-file and does not hide another raw-rendering surface", () => {
  const root = createFixture({
    ts: {
      "src/utils/runtimeDiagnostics.ts": "export const detail = (error: unknown) => String(error);\n",
      "src/other.ts": "export const fail = (error: unknown) => String(error);\n",
    },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/other\.ts:1: raw error rendering "String\(error\)"/);
    assert.doesNotMatch(result.stderr, /runtimeDiagnostics/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("en-US / zh-CN key drift fails", () => {
  const root = createFixture({
    extraEn: { only_in_english: "Only in English." },
    extraZh: { only_in_chinese: "仅在中文。" },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /appErrors\.only_in_english exists in en-US but is missing from zh-CN/);
    assert.match(result.stderr, /appErrors\.only_in_chinese exists in zh-CN but is missing from en-US/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("placeholder drift between locales fails", () => {
  const root = createFixture({
    extraEn: { demo_missing_param: "Operation on {{path}} failed for {{host}}:{{port}}." },
    extraZh: { demo_missing_param: "对 {{path}} 的操作失败。" },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /appErrors\.demo_missing_param placeholders drift between locales/);
    assert.match(result.stderr, /en-US: \[host,path,port\], zh-CN: \[path\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("empty appErrors copy and missing base codes fail", () => {
  const root = createFixture({
    extraEn: { empty_copy: "" },
    extraZh: { empty_copy: "空文案。" },
    removeEn: ["unknown"],
    removeZh: ["unknown"],
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /appErrors\.empty_copy must be a non-empty string/);
    assert.match(result.stderr, /en-US appErrors is missing required base code "unknown"/);
    assert.match(result.stderr, /zh-CN appErrors is missing required base code "unknown"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("frontendError ui_* code missing from catalogs fails", () => {
  const root = createFixture({
    ts: { "src/app.ts": 'export const fail = () => { throw frontendError("ui_missing_copy"); };\n' },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /frontendError code "ui_missing_copy".*missing from en-US appErrors/);
    assert.match(result.stderr, /frontendError code "ui_missing_copy".*missing from zh-CN appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("frontendError must use a ui_* code", () => {
  const root = createFixture({
    ts: { "src/app.ts": 'export const fail = () => { throw frontendError("session_unowned"); };\n' },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /frontendError\(\) must use a ui_\* code \(got "session_unowned"\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixture without Rust sources fails instead of passing vacuously", () => {
  const root = createFixture({ skipRust: true });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src-tauri\/src contains no Rust sources to scan/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing locale catalog fails", () => {
  const root = createFixture();
  try {
    rmSync(path.join(root, "src", "i18n", "locales", "zh-CN.json"));
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing locale catalog: src\/i18n\/locales\/zh-CN\.json/);
    assert.match(result.stderr, /AppError code "session_demo_failed".*missing from zh-CN appErrors/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw string or format! event error fields fail the Rust producer scan", () => {
  const rust = [
    DEFAULT_RUST,
    "fn emit_raw(app: &tauri::AppHandle) {",
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": "raw backend failure" }));',
    "}",
    "fn emit_formatted(app: &tauri::AppHandle) {",
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": format!("boom {}", 1) }));',
    "}",
    "",
  ].join("\n");
  const root = createFixture({ rust });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /event "error" field must carry an AppError envelope/);
    assert.match(result.stderr, /raw backend failure/);
    assert.match(result.stderr, /format!\("boom/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("typed envelope expressions pass the Rust event error scan and cfg(test) fixtures are ignored", () => {
  const rust = [
    DEFAULT_RUST,
    "fn emit_typed(app: &tauri::AppHandle, error: crate::app_error::AppError) {",
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": error }));',
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": error.clone() }));',
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": Some(AppError::new("session_demo_failed", "d")) }));',
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": AppError::new("session_demo_failed", "d") }));',
    '    let _ = app.emit("demo-event", serde_json::json!({ "error": demo_event_error(format!("detail {}", 1)) }));',
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    #[test]",
    '    fn raw_fixture_is_not_a_producer() { let _ = serde_json::json!({ "error": "raw fixture" }); }',
    "}",
    "",
  ].join("\n");
  const root = createFixture({ rust });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw rendering of event error envelopes in migrated consumers fails", () => {
  const root = createFixture({
    ts: {
      "src/plugins/trdp/TrdpMonitorView.tsx":
        "export function handle(payload: any, setError: (message: string) => void) {\n" +
        "  setError(payload.error);\n" +
        "}\n",
      "src/components/FileTransfer/progress/PerFileList.tsx":
        "export const PerFileRow = ({ entry }: any) => <span>{entry.error}</span>;\n",
    },
  });
  try {
    const result = runChecker(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/plugins\/trdp\/TrdpMonitorView\.tsx:2: raw event error rendering "setError\(payload\.error\)"/);
    assert.match(result.stderr, /TrdpMonitorView\.tsx: missing localized event-error rendering/);
    assert.match(result.stderr, /src\/components\/FileTransfer\/progress\/PerFileList\.tsx:1: raw event error rendering "\{entry\.error\}"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("localized event consumers pass and raw Error.message passthrough in sftpErrors fails", () => {
  const localized = createFixture({
    ts: {
      "src/plugins/trdp/TrdpMonitorView.tsx":
        'import { formatAppError } from "../../utils/appError";\n' +
        "export function handle(payload: any, setError: (message: string) => void) {\n" +
        "  if (payload.error) setError(formatAppError(payload.error));\n" +
        "}\n",
      "src/components/FileTransfer/progress/PerFileList.tsx":
        'import { appErrorDetail, formatAppError } from "../../../utils/appError";\n' +
        "export const PerFileRow = ({ entry }: any) => (" +
        "<span title={appErrorDetail(entry.error)}>{formatAppError(entry.error)}</span>);\n",
    },
  });
  try {
    const result = runChecker(localized);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(localized, { recursive: true, force: true });
  }
  const passthrough = createFixture({
    ts: {
      "src/services/sftpErrors.ts":
        "export function sftpErrorMessage(value: unknown) {\n" +
        "  if (value instanceof Error) return value.message;\n" +
        "  return formatAppError(value);\n" +
        "}\n",
    },
  });
  try {
    const result = runChecker(passthrough);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sftpErrors\.ts:2: raw event error rendering "return value\.message"/);
  } finally {
    rmSync(passthrough, { recursive: true, force: true });
  }
});

test("the shipped repository satisfies the full contract", () => {
  const result = runChecker(REPO_ROOT);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /AppError contract passed:/);
});

let failed = 0;
for (const { name, run } of cases) {
  try {
    run();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL - ${name}`);
    console.error(error?.stack || String(error));
  }
}
if (failed > 0) {
  console.error(`app-error contract self-tests: ${failed}/${cases.length} failed`);
  process.exit(1);
}
console.log(`app-error contract self-tests: ${cases.length}/${cases.length} passed`);
