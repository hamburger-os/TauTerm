import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const defaultRoot = path.resolve("src-tauri/src");
const riskyPatterns = [
  ["filesystem", /\bstd::fs::/],
  ["subprocess", /\bstd::process::Command\b/],
  ["thread join", /\.join\(\)/],
  ["session persistence", /\b(?:load_from_disk|replace_saved_sessions|_transactional)\b/],
  ["credential backend", /\.credential_store\b/],
  ["config persistence", /\.config_store\.(?:set|set_batch|delete)\b/],
  ["driver/platform probing", /\.(?:install_driver|install_driver_elevated|cleanup_orphans|cleanup_endpoints_elevated|detect_driver)\b/],
];

function rustFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

/** Replace comments and string/char literal contents with spaces while preserving offsets. */
export function maskRustNonCode(source) {
  const out = source.split("");
  const blank = (start, end) => {
    for (let index = start; index < end; index += 1) {
      if (out[index] !== "\n") out[index] = " ";
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      let end = i + 2;
      while (end < source.length && source[end] !== "\n") end += 1;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let end = i + 2;
      let depth = 1;
      while (end < source.length && depth > 0) {
        if (source[end] === "/" && source[end + 1] === "*") { depth += 1; end += 2; }
        else if (source[end] === "*" && source[end + 1] === "/") { depth -= 1; end += 2; }
        else end += 1;
      }
      blank(i, end);
      i = end;
      continue;
    }
    const rawPrefix = ch === "r" && (next === '"' || next === "#")
      ? i + 1
      : ch === "b" && next === "r" && (source[i + 2] === '"' || source[i + 2] === "#")
        ? i + 2
        : -1;
    if (rawPrefix >= 0) {
      let cursor = rawPrefix;
      let hashes = 0;
      while (source[cursor] === "#") { hashes += 1; cursor += 1; }
      if (source[cursor] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        cursor += 1;
        const end = source.indexOf(closing, cursor);
        const stop = end === -1 ? source.length : end + closing.length;
        blank(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === "b" && next === '"') {
      let end = i + 2;
      while (end < source.length) {
        if (source[end] === "\\") end += 2;
        else if (source[end] === '"') { end += 1; break; }
        else end += 1;
      }
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      while (end < source.length) {
        if (source[end] === "\\") end += 2;
        else if (source[end] === '"') { end += 1; break; }
        else end += 1;
      }
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      if (source[i + 1] === "\\") {
        let end = i + 2;
        if (source[end] === "u" && source[end + 1] === "{") {
          const closing = source.indexOf("}", end + 2);
          end = closing === -1 ? end : closing + 1;
        } else {
          end += 1;
        }
        if (source[end] === "'") {
          end += 1;
          blank(i, end);
          i = end;
          continue;
        }
      } else if (source[i + 2] === "'" && source[i + 1] !== "\n") {
        blank(i, i + 3);
        i += 3;
        continue;
      }
      // A lifetime/label such as 'static is code, not a char literal.
    }
    i += 1;
  }
  return out.join("");
}

export function commandBlocks(source) {
  const blocks = [];
  let searchFrom = 0;
  while (true) {
    const attr = source.indexOf("#[tauri::command", searchFrom);
    if (attr < 0) break;
    const attrEnd = source.indexOf("]", attr);
    if (attrEnd < 0) break;
    const tail = source.slice(attrEnd + 1);
    const signature = tail.match(/pub\s+(async\s+)?fn\s+([A-Za-z0-9_]+)/);
    if (!signature || signature.index == null) break;
    const sigStart = attrEnd + 1 + signature.index;
    const bodyStart = source.indexOf("{", sigStart);
    if (bodyStart < 0) break;
    let depth = 0;
    let end = bodyStart;
    for (; end < source.length; end += 1) {
      const ch = source[end];
      if (ch === "{") depth += 1;
      if (ch === "}") {
        depth -= 1;
        if (depth === 0) { end += 1; break; }
      }
    }
    blocks.push({
      name: signature[2],
      isAsync: Boolean(signature[1]),
      body: source.slice(sigStart, end),
      offset: sigStart,
    });
    searchFrom = end;
  }
  return blocks;
}

function findMatchingParen(maskedSource, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < maskedSource.length; index += 1) {
    if (maskedSource[index] === "(") depth += 1;
    else if (maskedSource[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Full source spans of blocking-wrapper calls; risky operations must fall inside one of them. */
export function blockingCallSpans(maskedSource) {
  const spans = [];
  const callPattern = /\b(?:spawn_blocking|run_library_blocking|with_virtual_port_backend)\s*\(/g;
  let match;
  while ((match = callPattern.exec(maskedSource))) {
    const before = maskedSource.slice(Math.max(0, match.index - 24), match.index);
    if (/\bfn\s+$/.test(before)) continue; // helper definition, not a call
    const open = match.index + match[0].length - 1;
    const close = findMatchingParen(maskedSource, open);
    if (close >= 0) spans.push([match.index, close + 1]);
  }
  return spans;
}

export function validateSource(file, source) {
  const violations = [];
  for (const command of commandBlocks(source)) {
    const masked = maskRustNonCode(command.body);
    const spans = blockingCallSpans(masked);
    for (const [label, pattern] of riskyPatterns) {
      const globalPattern = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
      let match;
      while ((match = globalPattern.exec(masked))) {
        const insideBlockingCall = command.isAsync
          && spans.some(([start, end]) => match.index >= start && match.index < end);
        if (insideBlockingCall) continue;
        const line = source.slice(0, command.offset + match.index).split("\n").length;
        const mode = command.isAsync ? "async command, blocking operation outside wrapper" : "sync command";
        violations.push(`${path.relative(".", file)}:${line} ${command.name} (${mode}): ${label}`);
        break;
      }
    }
  }
  return violations;
}

function checkRepo() {
  const root = defaultRoot;
  const violations = [];
  for (const file of rustFiles(root)) {
    violations.push(...validateSource(file, fs.readFileSync(file, "utf8")));
  }

  // Confirmed transport writes/resizes and child teardown are high-frequency or blocking operations.
  // Their only WebView command definitions live in the dedicated async IPC boundary; commands must
  // not grow a second synchronous/legacy implementation that can accidentally be registered again.
  const libSource = fs.readFileSync(path.join(root, "lib.rs"), "utf8");
  const ipcSource = fs.readFileSync(path.join(root, "ipc_transport.rs"), "utf8");
  const commandFiles = rustFiles(root).filter(file => {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    return rel === "commands.rs" || rel.startsWith("commands/");
  });
  const ipcCommands = new Map(commandBlocks(ipcSource).map(command => [command.name, command]));
  const legacyCommands = new Set(
    commandFiles.flatMap(file => commandBlocks(fs.readFileSync(file, "utf8")).map(command => command.name)),
  );
  const transportIpcCommands = ["write_data", "resize_pty", "close_channel"];

  for (const name of transportIpcCommands) {
    if (!libSource.includes(`ipc_transport::${name}`)) {
      violations.push(`src-tauri/src/lib.rs: invoke handler must route ${name} through ipc_transport`);
    }
    if (libSource.includes(`commands::${name},`)) {
      violations.push(`src-tauri/src/lib.rs: ${name} must not be routed through commands`);
    }
    if (legacyCommands.has(name)) {
      violations.push(`src-tauri/src/commands.rs: superseded command ${name} must not be reintroduced`);
    }

    const command = ipcCommands.get(name);
    if (!command) {
      violations.push(`src-tauri/src/ipc_transport.rs: missing ${name}`);
      continue;
    }
    if (!command.isAsync) {
      violations.push(`src-tauri/src/ipc_transport.rs: ${name} must remain async`);
    }
    if (/\.join\(\)/.test(command.body) && blockingCallSpans(maskRustNonCode(command.body)).length === 0) {
      violations.push(`src-tauri/src/ipc_transport.rs: ${name} joins a thread outside spawn_blocking`);
    }
  }

  if (violations.length) {
    console.error("Potentially blocking Tauri command contract failed:");
    for (const violation of violations) console.error("  - " + violation);
    process.exit(1);
  }
  console.log("Tauri blocking-command contract passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkRepo();
}
