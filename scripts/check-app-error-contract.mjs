#!/usr/bin/env node
/**
 * AppError / i18n / raw-error contract check.
 *
 * Fails closed when any of these invariants break:
 *
 * 1. Backend error codes. Every error code the Rust backend can put in an `AppError` must have a
 *    sentence in BOTH `src/i18n/locales/en-US.json` and `zh-CN.json` under `appErrors.*`.
 *    Code provenance: all string literals in `src-tauri/src/**` that are shaped like error codes and
 *    use a known module prefix (or one of the non-prefixed RTT/shared codes), every literal first
 *    argument of `AppError::new("...")`, `AppError::internal(...)`, and `AppError::new(CONST)` where
 *    `CONST` resolves to a `const ...: &str = "..."`.
 *    In addition to direct `AppError::new("...")` literals and `AppError::internal(...)`, the
 *    module-prefixed literal net covers codes emitted through helpers and mappings:
 *    `LocalShellError::new("localshell_*", ...)`, `RttErrorCode::as_str()` (including non-prefixed
 *    RTT codes such as `probe_permission_denied` / `invalid_config`), `SftpErrorCode::app_code()`,
 *    and `fallback_code` arguments passed to shared session-error mappers.
 *
 * 2. Composed error interpolation. Rust error codes whose localized sentence interpolates values
 *    (for example `host`/`port`, `path`, `protocol`, `max_channels`, `max_bytes`, `timeout_secs`,
 *    `file`, `plugin_id`, `theme`, `max_mb`, `encoding`, `value`) must keep the same placeholder
 *    set in en-US and zh-CN (`{{name}}`); the UI only ever interpolates values the backend passes
 *    through `AppError.params` (or frontend `frontendError(code, params)`).
 *
 * 3. Frontend-authored codes. Every `frontendError("ui_...")` in `src/**` must have copy in both
 *    locales. `ui_*` codes are reserved for frontend validation so they can never collide with a
 *    backend code.
 *
 * 4. Locale drift. en-US and zh-CN `appErrors` must have identical key sets and non-empty strings.
 *    Existing keys are never dropped: the check only requires the Rust/frontend code sets to be a
 *    subset of both catalogs.
 *
 * 5. Raw-error rendering. User-visible surfaces must call `formatAppError` / `sftpErrorMessage` /
 *    feature i18n templates and never convert a caught error with `String(error)`,
 *    `${error}` / `${error.message}`, or read `error.message` for display. The allowlist below is
 *    limited to the envelope implementation and diagnostic/log-only helpers; adding a file there
 *    requires a written reason.
 *
 * 5b. Event-payload errors. `file-transfer:finished` (`error`, `results[].error`),
 *    `file-transfer:progress.file_error`, `iperf-server-status` / `iperf-test-done.error`,
 *    `trdp-event.error`, `script-run-state.error`, `tftp-transfer-done.error` and
 *    `tftp-server-status.error` use the same `AppError { code, params?, detail }` wire envelope as
 *    command rejections. Rust event `"error":` fields must be an `AppError` expression (a typed
 *    `error` variable, `AppError::new`, or a `*_error` mapping helper) — string literals, `format!`
 *    and other raw expressions fail. `trdp-event` free-form bridge JSON is normalized at the Rust
 *    forwarding boundary. Migrated event consumers must render through `formatAppError` /
 *    `sftpErrorMessage`; the table below pins each consumer's localized call and bans raw payload
 *    error rendering (see `EVENT_ERROR_CONSUMERS`).
 *
 * 6. Code-only classification. The former message-substring classification sites (Local Shell
 *    elevation/argument/environment errors, journald errors, SFTP errors, SSH host-key staleness,
 *    RTT probe permission) and the auto-reply run log/toast path must not decide behavior by
 *    matching error/log text. They may only compare `AppError.code` values.
 *
 * Non-code allowlist: module-prefixed string literals in Rust that are NOT error codes (JSON
 * field names, option values, transport operation names, command names in architecture tests).
 * Keeping this list explicit means a new module-prefixed literal either becomes an appErrors key
 * or is consciously classified as non-error data.
 *
 * Usage:
 *   node scripts/check-app-error-contract.mjs [--root <dir>]
 *
 * Deterministic and dependency-free; the self-test lives in `scripts/test-app-error-contract.mjs`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Prefixes reserved for backend AppError codes (module-scoped stable identifiers). */
export const ERROR_CODE_PREFIXES = [
  "session_",
  "plugin_",
  "credential_",
  "config_",
  "theme_",
  "log_",
  "script_",
  "transfer_",
  "vport_",
  "check_",
  "files_",
  "ipc_",
  "diagnostics_",
  "localshell_",
  "ssh_",
  "sftp_",
  "journald_",
  "ftp_",
  "tftp_",
  "serial_",
  "telnet_",
  "modbus_",
  "trdp_",
  "iperf_",
  "network_",
  "rtt_",
  "probe_",
  "target_",
  "firmware_",
  "jlink_",
  "scheduler_",
  "operation_",
  "capture_",
  "signal_",
];

/** Backend codes without a module prefix (base envelope + RTT enums). */
export const NON_PREFIXED_CODES = new Set([
  "unknown",
  "internal",
  "permission_denied",
  "cancelled",
  "invalid_config",
  "backend_fault",
  "core_not_found",
  "unsupported_wire_protocol",
]);

/**
 * Module-prefixed Rust string literals that are data/identifiers, not AppError codes.
 * Keep sorted and grouped; each entry needs a reason.
 */
export const NON_CODE_LITERALS = new Set([
  // Startup health item ids / persistence scopes.
  "config_persistence",
  "config_quarantined",
  "plugin_persistence",
  // Credential/keyring identifiers.
  "credential_account",
  // Virtual-port driver payload/status names.
  "files_missing",
  "files_present",
  // RTT parameter keys and enum values (request IDs, not AppError codes).
  "firmware_path",
  "jlink_channels",
  "jlink_existing",
  "jlink_port",
  "probe_rs",
  "probe_selector",
  // Command names / architecture-contract grep needles.
  "iperf_server_start",
  "journald_query_cmd",
  "network_udp_send",
  "sftp_list_dir_cmd",
  "sftp_open_directory",
  "tftp_server_start",
  // Config keys / feature flags / telemetry field names.
  "journald_enabled",
  "network_peer_registry",
  "network_send",
  "network_aggregate_backpressure",
  "network_aggregate_overflow",
  "plugin_error_code",
  "plugin_id",
  "session_data_pump",
  "session_id",
  "sftp_cache",
  "transfer_enabled",
  "transfer_id",
  "transfer_protocol",
  "trdp_capture",
  "trdp_workspace",
  // TRDP bridge capture JSON field/method names & evidence capture archive metadata values (not error codes).
  "capture_frame",
  "capture_id",
  "capture_interfaces",
  "capture_progress",
  "capture_release",
  "capture_start",
  "capture_stop",
  "session_closed",
  "target_cycles",
  // Runtime guard usage-holder/work-lease kind tokens (not error codes).
  "iperf_client",
  "modbus_watch",
  "session_log",
  "sftp_browser",
  "sftp_save",
  // Session Library schema column and committed change-kind identifiers (data, not
  // AppError codes). User-facing failures use the session_library_* error enum.
  "target_digest",
  "session_created",
  "session_updated",
  "session_deleted",
  "sessions_deleted",
  "session_duplicated",
  "session_definition_updated",
  "session_favorite",
  "session_moved",
  "session_tags",
  "session_used",
  // Serial/Telnet/SSH transport operation names (TransportError.operation, event tags).
  "serial_config",
  "serial_configure_timeouts",
  "serial_control",
  "serial_break_release",
  "serial_flush",
  "serial_number",
  "serial_open",
  "serial_pulse_break",
  "serial_pulse_break_release",
  "serial_read",
  "serial_read_modem_status",
  "serial_set_break",
  "serial_set_dtr",
  "serial_set_rts",
  "serial_write",
  "ssh_close",
  "ssh_resize_terminal",
  "ssh_trusted_connection",
  "ssh_write",
  "telnet_flush",
  "telnet_naws",
  "telnet_read",
  "telnet_write",
]);

/** Files allowed to read/format raw error text, with the reason it is not user-visible copy. */
export const RAW_ERROR_ALLOWLIST = new Map([
  ["src/utils/appError.ts", "AppError envelope implementation (toAppError / appErrorDetail)."],
  ["src/utils/runtimeDiagnostics.ts", "Technical detail for System Log / crash diagnostics only."],
  ["src/utils/updaterError.ts", "Updater failure classifier and diagnostic detail; UI uses localized updaterError.* keys."],
  ["src/core/terminal-renderer.ts", "WebGL fallback diagnostic logged to the console; no user-facing error text."],
]);

/** Files that must classify failures by `AppError.code`, never by message substrings. */
export const CODE_CLASSIFICATION_FILES = [
  "src/plugins/local-shell/index.ts",
  "src/components/JournaldViewer/hooks/journaldClient.ts",
  "src/services/sftpErrors.ts",
  "src/plugins/ssh/SshHostKeyGate.tsx",
  "src/plugins/rtt/index.tsx",
  "src/components/SendBar/AutoReplyPanel.tsx",
  "src/components/SendBar/useScriptRun.ts",
];

/**
 * Text inspection of error/log values in the classification files. Matching a literal error
 * message is forbidden; comparing the stable code (`code === "sftp_not_found"`,
 * `code.startsWith("sftp_")`) is allowed.
 */
export const MESSAGE_TEXT_CLASSIFICATION_PATTERN =
  /\b(?:raw|message|errorMessage|errorText|detail|errText|logMessage|payload\.error|payload\.message|lastMsg|error|err|cause)\s*\.\s*(?:includes|startsWith|endsWith|indexOf|lastIndexOf|match|search)\s*\(/g;

/** Raw-error conversion patterns forbidden on user-visible surfaces. */
export const FORBIDDEN_PATTERNS = [
  {
    id: "String(error)",
    // String(error), String(e), String(cause), String(probeError), String(err), ...
    regex: /\bString\(\s*(?:error|err|err2|cause|failure|problem|reason|e|[A-Za-z_$][A-Za-z0-9_$]*(?:Error|Err))\s*\)/g,
    message: "convert errors with formatAppError(error) (or a feature i18n template), not String(error)",
  },
  {
    id: "error.message",
    // error.message, e.message, cause.message, invokeError.message, probeError.message, ...
    regex: /\b(?:error|err|err2|cause|failure|problem|e|invokeError|probeError|requestError|downloadError|saveError|loadError|decodeError|hexError|refreshError|listenerError|startError|stopError|queryError|[A-Za-z_$][A-Za-z0-9_$]*(?:Error|Err))\.message\b/g,
    message: "read technical context with appErrorDetail(error) for tooltips/logs; render formatAppError(error) for users",
  },
  {
    id: "template interpolation",
    // `${error}`, `${String(error)}`, `${error.message}`, `${e}`, `${cause}`, ...
    regex: /\$\{\s*(?:String\(\s*)?(?:error|err|err2|cause|failure|problem|reason|e|[A-Za-z_$][A-Za-z0-9_$]*(?:Error|Err))(?:\.message)?\s*\)?\s*\}/g,
    message: "interpolate formatAppError(error) into feature i18n templates; never interpolate a raw error value",
  },
];

/**
 * Rust event payload `"error":` fields may only use these envelope-bearing expressions.
 * A bare `error` (or `error.clone()`) is accepted because every producer types it as
 * `AppError` / `Option<AppError>`; raw strings, `format!(...)`, and unrelated variables fail.
 */
const EVENT_ERROR_ENVELOPE_EXPRESSION =
  /^(?:null|error(?:\.clone\(\))?|(?:Some\()?(?:AppError::(?:new|internal)|[A-Za-z0-9_:]+_error)\(.*)$/s;

/**
 * Migrated event consumers. Each entry requires the localized call that renders the event error
 * and lists raw-rendering patterns that must not come back. Files absent from a fixture root are
 * skipped, so partial fixtures still exercise the rest of the contract.
 */
export const EVENT_ERROR_CONSUMERS = [
  {
    file: "src/App.tsx",
    require: /showToast\("error",\s*formatAppError\(transferState\.error\)\)/,
    forbid: [{ regex: /showToast\("error",\s*transferState\.error\s*\)/g, message: "format the transfer error with formatAppError before showing it" }],
  },
  {
    file: "src/context/TransferContext.tsx",
    require: /throw payload\?\.error \?\? fallback/,
    forbid: [{ regex: /new Error\(\s*payload\??\.error/g, message: "rethrow the AppError envelope instead of wrapping it in a plain Error" }],
  },
  {
    file: "src/components/Transmission/TransmissionPanel.tsx",
    require: /formatAppError\(error\)/,
    forbid: [{ regex: /\{\s*error\s*\}/g, message: "render formatAppError(error) with appErrorDetail(error) in the title" }],
  },
  {
    file: "src/components/FileTransfer/progress/PerFileList.tsx",
    require: /formatAppError\(entry\.error\)/,
    forbid: [{ regex: /\{\s*entry\.error\s*\}/g, message: "render formatAppError(entry.error) with appErrorDetail(entry.error) in the title" }],
  },
  {
    file: "src/components/FileManager/TransferProgressBar.tsx",
    require: /formatAppError\(error\)/,
    forbid: [{ regex: /\{\s*error\s*\}/g, message: "render formatAppError(error) with appErrorDetail(error) in the title" }],
  },
  {
    file: "src/services/sftpErrors.ts",
    require: /formatAppError\(value\)/,
    forbid: [{ regex: /return\s+value\.message/g, message: "pass the value through formatAppError instead of returning raw Error.message" }],
  },
  {
    file: "src/plugins/iperf/IperfRecordList.tsx",
    require: /formatAppError\(r\.error\)/,
    forbid: [
      { regex: /\br\.error\s*\|\|/g, message: "render formatAppError(r.error), not the raw event error" },
      { regex: /\{\s*r\.error\s*\}/g, message: "render formatAppError(r.error), not the raw event error" },
    ],
  },
  {
    file: "src/plugins/iperf/IperfRecordDetail.tsx",
    require: /formatAppError\(record\.error\)/,
    forbid: [
      { regex: /\{\s*record\.error\s*(?:\|\||\?\?)?\s*\}/g, message: "render formatAppError(record.error) with appErrorDetail(record.error) in the title" },
      { regex: /\{\s*record\.error\s*\|\|/g, message: "render formatAppError(record.error), not the raw event error fallback" },
    ],
  },
  {
    file: "src/plugins/iperf/IperfClientPanel.tsx",
    require: /formatAppError\(error\)/,
    forbid: [{ regex: /\{\s*error\s*\}/g, message: "render formatAppError(error) with appErrorDetail(error) in the title" }],
  },
  {
    file: "src/plugins/iperf/IperfServerPanel.tsx",
    require: /formatAppError\(serverError\)/,
    forbid: [{ regex: /\{\s*serverError\s*\}/g, message: "render formatAppError(serverError) with appErrorDetail(serverError) in the title" }],
  },
  {
    file: "src/plugins/tftp/TftpTransferList.tsx",
    require: /formatAppError\(tf\.error\)/,
    forbid: [{ regex: /\{\s*tf\.error\s*\}/g, message: "render formatAppError(tf.error) with appErrorDetail(tf.error) in the title" }],
  },
  {
    file: "src/plugins/tftp/TftpServerPanel.tsx",
    require: /formatAppError\(serverError\)/,
    forbid: [{ regex: /\{\s*serverError\s*\}/g, message: "render formatAppError(serverError) with appErrorDetail(serverError) in the title" }],
  },
  {
    file: "src/plugins/trdp/TrdpMonitorView.tsx",
    require: /setError\(formatAppError\(payload\.error\)\)/,
    forbid: [{ regex: /setError\(\s*payload\.error\s*\)/g, message: "localize the event error with formatAppError(payload.error)" }],
  },
  {
    file: "src/plugins/trdp/TrdpSessionView.tsx",
    require: /setError\(formatAppError\(payload\.error\)\)/,
    forbid: [{ regex: /setError\(\s*payload\.error\s*\)/g, message: "localize the event error with formatAppError(payload.error)" }],
  },
  {
    file: "src/components/SendBar/useScriptRun.ts",
    require: /onError\(payload\.error\)/,
    forbid: [{ regex: /onError\(\s*formatAppError\(/g, message: "pass the AppError envelope to the consumer so each surface can localize and keep detail" }],
  },
  {
    file: "src/components/SendBar/AutoReplyPanel.tsx",
    require: /showToast\("error",\s*formatAppError\(error\)\)/,
    forbid: [{ regex: /showToast\("error",\s*error\s*\)/g, message: "localize the script-run error before showing the toast" }],
  },
  {
    file: "src/components/SendBar/ScriptEditor.tsx",
    require: /appErrorDetail\(error\)/,
    forbid: [{ regex: /APPEND_SCRIPT_LOG",\s*message:\s*error\b/g, message: "log formatAppError(error) with the technical appErrorDetail(error), not the raw envelope" }],
  },
];

/** Required base codes that formatAppError itself depends on. */
const REQUIRED_BASE_CODES = ["unknown", "internal", "permission_denied"];

const CODE_SHAPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

export function isErrorCodeLiteral(value) {
  if (NON_PREFIXED_CODES.has(value)) return true;
  if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)) return false;
  return ERROR_CODE_PREFIXES.some(prefix => value.startsWith(prefix));
}

function walkFiles(directory, predicate, results = []) {
  if (!existsSync(directory)) return results;
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkFiles(full, predicate, results);
    else if (predicate(full)) results.push(full);
  }
  return results;
}

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function placeholdersOf(text) {
  const names = new Set();
  for (const match of String(text).matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

/** Return `{ body, index }` for every function whose name matches `names` (brace-matched). */
function functionBodies(text, names) {
  const results = [];
  const definition = new RegExp(`fn\\s+(?:${names})\\s*\\([^)]*\\)[^{]*\\{`, "g");
  for (const match of text.matchAll(definition)) {
    let depth = 0;
    const bodyStart = match.index + match[0].length;
    for (let index = bodyStart - 1; index < text.length; index += 1) {
      if (text[index] === "{") depth += 1;
      else if (text[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          results.push({ body: text.slice(bodyStart, index), index: match.index });
          break;
        }
      }
    }
  }
  return results;
}

/**
 * Extract every backend error code the Rust source can place in an AppError.
 *
 * Returns `{ codes: Map<code, Set<location>>, problems: string[] }`.
 */
export function extractRustErrorCodes(root) {
  const rustRoot = path.join(root, "src-tauri", "src");
  const files = walkFiles(rustRoot, file => file.endsWith(".rs"));
  const problems = [];
  if (files.length === 0) {
    problems.push("src-tauri/src contains no Rust sources to scan");
    return { codes: new Map(), problems };
  }

  const texts = files.map(file => [file, readFileSync(file, "utf8")]);
  const consts = new Map();
  for (const [, text] of texts) {
    for (const match of text.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*:\s*&(?:'static\s+)?str\s*=\s*"([^"]+)"/g)) {
      consts.set(match[1], match[2]);
    }
  }

  const codes = new Map();
  const add = (code, location) => {
    if (!codes.has(code)) codes.set(code, new Set());
    codes.get(code).add(location);
  };

  for (const [file, text] of texts) {
    const rel = relative(root, file);

    // (1) Explicit AppError::new("literal", ...) first arguments, including multi-line calls.
    for (const match of text.matchAll(/AppError::new\(\s*"((?:[^"\\]|\\.)*)"/g)) {
      const code = match[1].replace(/\\(.)/g, "$1");
      if (!CODE_SHAPE.test(code) || code.includes(" ")) {
        problems.push(`${rel}:${lineOf(text, match.index)}: AppError::new literal "${code}" is not a snake_case error code`);
        continue;
      }
      add(code, `${rel}:${lineOf(text, match.index)}`);
    }

    // (2) AppError::internal(...) always maps to the shared `internal` code.
    for (const match of text.matchAll(/\bAppError::internal\(/g)) {
      add("internal", `${rel}:${lineOf(text, match.index)}`);
    }

    // (3) AppError::new(CONST, ...) resolved through `const CONST: &str = "..."`.
    for (const match of text.matchAll(/AppError::new\(\s*([A-Z][A-Z0-9_]*)\s*,/g)) {
      const resolved = consts.get(match[1]);
      const location = `${rel}:${lineOf(text, match.index)}`;
      if (resolved === undefined) {
        problems.push(`${location}: cannot resolve AppError::new(${match[1]}) to a string constant`);
      } else {
        add(resolved, location);
      }
    }

    // (4) Broad net: every module-prefixed / known non-prefixed code-shaped string literal.
    // Covers codes passed through helpers (`AppError::new(code, ...)`, enum `as_str`/`app_code`,
    // `fallback_code` arguments) without needing to resolve each helper call individually.
    for (const match of text.matchAll(/"([a-z][a-z0-9]*(?:_[a-z0-9]+)*)"/g)) {
      const code = match[1];
      if (NON_CODE_LITERALS.has(code)) continue;
      if (!isErrorCodeLiteral(code)) continue;
      add(code, `${rel}:${lineOf(text, match.index)}`);
    }

    // (5) LocalShellError::new("localshell_*", ...) — the shell plugin's structured error carrier.
    for (const match of text.matchAll(/LocalShellError::new\(\s*"([a-z][a-z0-9_]*)"/g)) {
      add(match[1], `${rel}:${lineOf(text, match.index)}`);
    }

    // (6) Error-code mapping bodies: RttErrorCode::as_str(), SftpErrorCode::app_code(), etc. in
    // *error*.rs files. Collected explicitly so codes outside the module-prefix convention (for
    // example a future single-word RTT code) cannot slip through the broad literal net.
    if (/(?:^|\/)error[^/]*\.rs$/i.test(rel)) {
      for (const fn of functionBodies(text, "as_str|app_code|error_code|code")) {
        const baseLine = lineOf(text, fn.index);
        for (const match of fn.body.matchAll(/"([a-z][a-z0-9_]*)"/g)) {
          const code = match[1];
          if (NON_CODE_LITERALS.has(code)) continue;
          add(code, `${rel}:${baseLine} (mapping)`);
        }
      }
    }
  }

  return { codes, problems };
}

/** Extract `frontendError("ui_*")` codes from TypeScript/TSX sources. */
export function extractFrontendErrorCodes(root) {
  const srcRoot = path.join(root, "src");
  const files = walkFiles(
    srcRoot,
    file => /\.(ts|tsx)$/.test(file) && !file.includes(`${path.sep}i18n${path.sep}`),
  );
  const problems = [];
  if (files.length === 0) problems.push("src contains no TypeScript sources to scan");
  const codes = new Map();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const rel = relative(root, file);
    for (const match of text.matchAll(/frontendError\(\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const code = match[1] ?? match[2];
      const location = `${rel}:${lineOf(text, match.index)}`;
      if (!code.startsWith("ui_")) {
        problems.push(`${location}: frontendError() must use a ui_* code (got "${code}")`);
        continue;
      }
      if (!codes.has(code)) codes.set(code, new Set());
      codes.get(code).add(location);
    }
  }
  return { codes, problems };
}

/** Scan TypeScript/TSX for forbidden raw-error conversion patterns. */
export function findRawErrorRendering(root) {
  const srcRoot = path.join(root, "src");
  const files = walkFiles(srcRoot, file => /\.(ts|tsx)$/.test(file));
  const failures = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (RAW_ERROR_ALLOWLIST.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    for (const pattern of FORBIDDEN_PATTERNS) {
      pattern.regex.lastIndex = 0;
      for (const match of text.matchAll(pattern.regex)) {
        failures.push(
          `${rel}:${lineOf(text, match.index)}: raw error rendering "${match[0].trim()}" — ${pattern.message}`,
        );
      }
    }
  }
  return failures;
}

/**
 * Remove `#[cfg(test)] mod tests { ... }` blocks so fixture JSON in unit tests is not mistaken
 * for a Rust event producer. Brace matching is string-aware (test fixtures embed JSON strings).
 */
export function stripRustTestModules(text) {
  let output = "";
  let cursor = 0;
  while (cursor < text.length) {
    const match = /#\[cfg\(test\)\]\s*(?:pub\s+)?mod\s+[A-Za-z0-9_]+\s*\{/.exec(text.slice(cursor));
    if (!match) {
      output += text.slice(cursor);
      break;
    }
    const start = cursor + match.index;
    output += text.slice(cursor, start);
    let index = start + match[0].length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; index < text.length; index += 1) {
      const ch = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    cursor = index + 1;
  }
  return output;
}

/** Extract the right-hand expression of every `"error":` field in Rust source. */
function eventErrorExpressions(text) {
  const results = [];
  const marker = /"error"\s*:\s*/g;
  let match;
  while ((match = marker.exec(text))) {
    const start = match.index + match[0].length;
    let index = start;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; index < text.length; index += 1) {
      const ch = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "(" || ch === "{" || ch === "[") {
        depth += 1;
      } else if (ch === ")" || ch === "}" || ch === "]") {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === "," && depth === 0) {
        break;
      }
    }
    results.push({ expression: text.slice(start, index).trim(), index: match.index });
  }
  return results;
}

/**
 * Event `"error":` fields must carry an AppError expression, never a raw string/format value.
 * Scans Rust sources outside `#[cfg(test)]` test modules; see `EVENT_ERROR_ENVELOPE_EXPRESSION`.
 */
export function findRawEventErrorFields(root) {
  const rustRoot = path.join(root, "src-tauri", "src");
  const files = walkFiles(rustRoot, file => file.endsWith(".rs"));
  const failures = [];
  let checked = 0;
  for (const file of files) {
    const rel = relative(root, file);
    const text = stripRustTestModules(readFileSync(file, "utf8"));
    for (const { expression, index } of eventErrorExpressions(text)) {
      checked += 1;
      if (EVENT_ERROR_ENVELOPE_EXPRESSION.test(expression)) continue;
      failures.push(
        `${rel}:${lineOf(text, index)}: event "error" field must carry an AppError envelope (got "${expression.slice(0, 80)}") — ` +
        "use AppError::new, a *_error mapping helper, or a typed Option<AppError>",
      );
    }
  }
  return { failures, checked };
}

/** Migrated event consumers must render localized copy and never raw payload error values. */
export function findRawEventErrorConsumers(root) {
  const failures = [];
  for (const consumer of EVENT_ERROR_CONSUMERS) {
    const file = path.join(root, ...consumer.file.split("/"));
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    if (!consumer.require.test(text)) {
      failures.push(
        `${consumer.file}: missing localized event-error rendering — render event errors with formatAppError(...)`,
      );
    }
    for (const { regex, message } of consumer.forbid) {
      regex.lastIndex = 0;
      for (const match of text.matchAll(regex)) {
        failures.push(
          `${consumer.file}:${lineOf(text, match.index)}: raw event error rendering "${match[0].trim()}" — ${message}`,
        );
      }
    }
  }
  return failures;
}

/** Reject error/log message-substring classification in the migrated classification modules. */
export function findMessageTextClassification(root) {
  const failures = [];
  for (const rel of CODE_CLASSIFICATION_FILES) {
    const file = path.join(root, ...rel.split("/"));
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    MESSAGE_TEXT_CLASSIFICATION_PATTERN.lastIndex = 0;
    for (const match of text.matchAll(MESSAGE_TEXT_CLASSIFICATION_PATTERN)) {
      failures.push(
        `${rel}:${lineOf(text, match.index)}: error/log message-substring classification "${match[0].trim()}" — ` +
        "classify by AppError.code instead of matching localized or technical text",
      );
    }
  }
  return failures;
}

/** Validate the appErrors catalogs and return drift/missing-key/placeholder problems. */
export function validateLocales(root) {
  const problems = [];
  const catalogs = {};
  for (const language of ["en-US", "zh-CN"]) {
    const file = path.join(root, "src", "i18n", "locales", `${language}.json`);
    if (!existsSync(file)) {
      problems.push(`missing locale catalog: ${relative(root, file)}`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      problems.push(`${relative(root, file)}: invalid JSON (${error.message})`);
      continue;
    }
    if (!parsed.appErrors || typeof parsed.appErrors !== "object" || Array.isArray(parsed.appErrors)) {
      problems.push(`${relative(root, file)}: missing appErrors object`);
      continue;
    }
    const catalog = {};
    for (const [key, value] of Object.entries(parsed.appErrors)) {
      if (typeof value !== "string" || value.trim().length === 0) {
        problems.push(`${relative(root, file)}: appErrors.${key} must be a non-empty string`);
        continue;
      }
      catalog[key] = value;
    }
    catalogs[language] = catalog;
  }
  for (const code of REQUIRED_BASE_CODES) {
    for (const language of ["en-US", "zh-CN"]) {
      if (catalogs[language] && !(code in catalogs[language])) {
        problems.push(`${language} appErrors is missing required base code "${code}"`);
      }
    }
  }
  const en = catalogs["en-US"];
  const zh = catalogs["zh-CN"];
  if (en && zh) {
    for (const key of Object.keys(en)) {
      if (!(key in zh)) problems.push(`appErrors.${key} exists in en-US but is missing from zh-CN`);
    }
    for (const key of Object.keys(zh)) {
      if (!(key in en)) problems.push(`appErrors.${key} exists in zh-CN but is missing from en-US`);
    }
    for (const key of Object.keys(en)) {
      if (!(key in zh)) continue;
      const enParams = placeholdersOf(en[key]).join(",");
      const zhParams = placeholdersOf(zh[key]).join(",");
      if (enParams !== zhParams) {
        problems.push(
          `appErrors.${key} placeholders drift between locales (en-US: [${enParams}], zh-CN: [${zhParams}])`,
        );
      }
    }
  }
  return { catalogs, problems };
}

/** Run the whole contract check against `root`; returns `{ errors, stats }`. */
export function checkAppErrorContract(root) {
  const errors = [];
  const { catalogs, problems: localeProblems } = validateLocales(root);
  errors.push(...localeProblems);

  const rust = extractRustErrorCodes(root);
  errors.push(...rust.problems);
  const frontend = extractFrontendErrorCodes(root);
  errors.push(...frontend.problems);
  errors.push(...findRawErrorRendering(root));
  const eventErrorFields = findRawEventErrorFields(root);
  errors.push(...eventErrorFields.failures);
  errors.push(...findRawEventErrorConsumers(root));
  errors.push(...findMessageTextClassification(root));

  const en = catalogs["en-US"] ?? {};
  const zh = catalogs["zh-CN"] ?? {};
  for (const [code, locations] of [...rust.codes].sort(([a], [b]) => a.localeCompare(b))) {
    const where = [...locations][0];
    if (!(code in en)) errors.push(`AppError code "${code}" (${where}) is missing from en-US appErrors`);
    if (!(code in zh)) errors.push(`AppError code "${code}" (${where}) is missing from zh-CN appErrors`);
  }
  for (const [code, locations] of [...frontend.codes].sort(([a], [b]) => a.localeCompare(b))) {
    const where = [...locations][0];
    if (!(code in en)) errors.push(`frontendError code "${code}" (${where}) is missing from en-US appErrors`);
    if (!(code in zh)) errors.push(`frontendError code "${code}" (${where}) is missing from zh-CN appErrors`);
  }

  return {
    errors,
    stats: {
      rustFiles: walkFiles(path.join(root, "src-tauri", "src"), file => file.endsWith(".rs")).length,
      backendCodes: rust.codes.size,
      frontendCodes: frontend.codes.size,
      localeKeys: Object.keys(en).length,
      nonCodeLiterals: NON_CODE_LITERALS.size,
      rawAllowlist: RAW_ERROR_ALLOWLIST.size,
      classificationFiles: CODE_CLASSIFICATION_FILES.length,
      eventErrorFields: eventErrorFields.checked,
      eventErrorConsumers: EVENT_ERROR_CONSUMERS.length,
    },
  };
}

function parseArgs(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root requires a directory");
      root = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${argv[index]}`);
    }
  }
  return path.resolve(root);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  try {
    const root = parseArgs(process.argv.slice(2));
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new Error(`root directory does not exist: ${root}`);
    }
    const { errors, stats } = checkAppErrorContract(root);
    if (errors.length > 0) {
      console.error(`AppError contract failed with ${errors.length} problem(s):`);
      for (const error of errors) console.error(`- ${error}`);
      process.exit(1);
    }
    console.log(
      `AppError contract passed: ${stats.backendCodes} backend codes + ${stats.frontendCodes} frontend codes covered by ` +
      `${stats.localeKeys} aligned appErrors keys across en-US / zh-CN; ${stats.rustFiles} Rust files scanned; ` +
      `no raw error rendering outside ${stats.rawAllowlist} documented diagnostic helpers; ` +
      `${stats.classificationFiles} classification surfaces are code-only; ` +
      `${stats.eventErrorFields} Rust event "error" fields are AppError expressions; ` +
      `${stats.eventErrorConsumers} migrated event consumers render localized copy only.`,
    );
  } catch (error) {
    console.error(`AppError contract check failed to run: ${error.message}`);
    process.exit(1);
  }
}
