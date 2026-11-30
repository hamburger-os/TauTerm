/**
 * Terminal production-bundle contract gate.
 *
 * TauTerm ships a *minified* xterm build, and the terminal must survive every
 * sequence an application can legally send it. v0.6.11 froze every terminal that
 * ran vim: Vite's minifier (esbuild 0.25, implicit `modules` → es2020 target) turned
 * xterm's `requestMode` into `(S => …)(void 0 || (i = {}))`, so the first DECRQM
 * (`CSI Ps $ p`) threw `ReferenceError: i is not defined`. The throw escaped
 * xterm's WriteBuffer loop, which is only rescheduled while its queue is empty:
 * the queue stays non-empty, so the terminal never parses another byte. The screen
 * froze at the vim frame while the PTY kept receiving input — every source-level
 * test, the type checker, and the package itself stayed green because the published
 * xterm library is correct and only the bundled artifact is not.
 *
 * This gate therefore loads the real `dist` chunk, constructs a terminal, and drives
 * it the way a full-screen application does. It is behavior-based on purpose: it does
 * not depend on how the chunk was minified or which target lowered it. It does depend
 * on the dedicated `xterm` manual chunk declared in `vite.config.ts`, so renaming or
 * inlining that chunk means updating this gate.
 *
 * Run automatically at the end of `npm run build`; run standalone with
 * `npm run check:terminal-bundle` (requires a previous build).
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const ASSETS = path.join(ROOT, "dist", "assets");
const WRITE_TIMEOUT_MS = 2_000;

function fail(lines) {
  console.error("Terminal bundle check failed:\n");
  for (const line of lines) console.error(`- ${line}`);
  process.exit(1);
}

let chunkName;
try {
  const candidates = readdirSync(ASSETS).filter(name => /^xterm-.*\.js$/.test(name));
  if (candidates.length !== 1) {
    fail([
      `expected exactly one xterm bundle in dist/assets, found ${candidates.length}` +
        `${candidates.length ? ` (${candidates.join(", ")})` : ""}`,
    ]);
  }
  chunkName = candidates[0];
} catch {
  fail(["dist/assets is missing: run `npm run build` before this gate"]);
}

const chunkPath = path.join(ASSETS, chunkName);

/*
 * xterm is a browser library, so the gate supplies the smallest DOM surface it needs
 * while importing and constructing a terminal (the renderer is never opened; the
 * probe exercises the parser and the model). This is deliberately not jsdom: the gate
 * must stay dependency-free and must never be the reason a build needs new packages.
 */
function createElement(tag = "div") {
  const node = {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    className: "",
    textContent: "",
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild(child) { node.children.push(child); return child; },
    removeChild(child) { return child; },
    insertBefore(child) { node.children.push(child); return child; },
    remove() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
    getBoundingClientRect: () => ({ width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }),
    getContext: () => null,
    ownerDocument: null,
  };
  return node;
}

globalThis.window = globalThis;
globalThis.document = {
  createElement,
  createElementNS: (_namespace, tag) => createElement(tag),
  addEventListener() {},
  removeEventListener() {},
  documentElement: {
    style: { setProperty() {}, getPropertyValue: () => "" },
    appendChild() {},
  },
  body: { appendChild() {}, append() {} },
  fonts: { ready: Promise.resolve() },
  querySelectorAll: () => [],
  querySelector: () => null,
  hasFocus: () => true,
};
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.MutationObserver = class {
  observe() {}
  disconnect() {}
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "", fontFamily: "", fontSize: "13px" });
globalThis.devicePixelRatio = 1;

/** Exceptions thrown by xterm's asynchronous write loop, not by this script. */
const uncaught = [];
process.on("uncaughtException", error => {
  uncaught.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
});
process.on("unhandledRejection", reason => {
  uncaught.push(reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason));
});

function describeUncaught() {
  return uncaught.length > 0 ? `uncaught exception: ${uncaught.join(" | ")}` : "no exception was raised";
}

/** Resolves when xterm finished parsing the chunk, rejects when it never does. */
function writeChunk(term, data) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `the bundled terminal stopped parsing after ${JSON.stringify(data)} (${describeUncaught()})`,
      ));
    }, WRITE_TIMEOUT_MS);
    term.write(data, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

let Terminal;
try {
  const module = await import(pathToFileURL(chunkPath).href);
  Terminal = Object.values(module).find(
    candidate =>
      typeof candidate === "function" &&
      candidate.prototype &&
      typeof candidate.prototype.write === "function" &&
      typeof candidate.prototype.open === "function",
  );
} catch (error) {
  fail([`${chunkName} could not be loaded: ${error instanceof Error ? error.message : String(error)}`]);
}

if (!Terminal) {
  fail([`${chunkName} does not export an xterm Terminal class`]);
}

const replies = [];
let terminal;
try {
  terminal = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 10 });
  terminal.onData(data => replies.push(data));
} catch (error) {
  fail([`${chunkName} could not construct a terminal: ${error instanceof Error ? error.message : String(error)}`]);
}

try {
  // A full-screen program probes the terminal before it draws anything: vim/less
  // query DECRQM, then set the cursor style, then rely on ordinary output.
  await writeChunk(terminal, "\x1b[?1$p");
  await writeChunk(terminal, "\x1b[2026$p");
  await writeChunk(terminal, "\x1b[2 q");
  await writeChunk(terminal, "bundle-alive");
} catch (error) {
  fail([`${chunkName}: ${error instanceof Error ? error.message : String(error)}`]);
}

const line0 = terminal.buffer?.active?.getLine(0)?.translateToString(true) ?? "";
const failures = [];
if (!replies.includes("\x1b[?1;2$y")) {
  failures.push(`${chunkName}: private DECRQM (CSI ?1 $ p) got no DECRPM reply (replies: ${JSON.stringify(replies)})`);
}
if (!replies.includes("\x1b[2026;0$y")) {
  failures.push(`${chunkName}: ANSI DECRQM (CSI 2026 $ p) got no DECRPM reply (replies: ${JSON.stringify(replies)})`);
}
if (uncaught.length > 0) {
  failures.push(`${chunkName}: ${describeUncaught()}`);
}
if (!line0.includes("bundle-alive")) {
  failures.push(`${chunkName}: output stopped reaching the screen after the probe sequences (line 0: ${JSON.stringify(line0)})`);
}

if (failures.length > 0) fail(failures);

console.log(
  `Terminal bundle check passed: ${chunkName} answers DECRQM, survives cursor-style commands and keeps rendering output.`,
);
process.exit(0);
