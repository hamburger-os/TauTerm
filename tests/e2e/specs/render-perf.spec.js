// Real-WebView rendering / throughput benchmark (performance gate input, not a PR test).
//
// Run with `npm run test:e2e:perf` (or `TAUTERM_E2E_PERF=1 npm run test:e2e`).
// This spec is env-gated so the default Runtime E2E selection (23 runtime tests + 2
// fault-injection tests) and the fault-injection selection are unchanged.
//
// What is measured, all inside the real E2E TauTerm WebView:
//   * flood: 10,000 deterministic terminal lines (~450 KB) delivered over a real
//     loopback Telnet connection. `parseMs` runs from the fixture write to the
//     fixture receiving xterm's DSR reply to a query placed after the last line,
//     so it proves every byte reached and was parsed by the real terminal.
//   * flood paint (CPU/DOM surface only): the timestamp when the final marker line
//     is present in the rendered `.xterm-rows` DOM, i.e. actually painted; the
//     WebGL surface does not expose text in the DOM, so for it the benchmark
//     records parse completion plus the compositor's rAF frame-gap cadence.
//   * frame cadence: rAF frame gaps during the flood window (write -> DSR reply
//     + 250 ms), including the longest single gap and gaps over 50 ms.
//   * long tasks: PerformanceObserver("longtask") is calibrated with a deliberate
//     250 ms main-thread block. WebView2 159 does not emit longtask entries even
//     for that block, so the calibration is recorded and the gate relies on frame
//     gaps rather than pretending long-task evidence exists.
//   * echo: real SendBar UI click -> loopback fixture echo with a unique marker +
//     DSR -> parse completion at the fixture and, on the DOM surface, the marker's
//     paint timestamp.
//
// The spec writes a measurement JSON (TAUTERM_PERF_OUTPUT or
// .cache/e2e/artifacts/render-perf-measurement.json). The gate in
// scripts/check-render-perf.mjs turns that file into a pass/fail verdict.
// Measurements are also logged so a failed run still shows its numbers.

import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";

import { dismissStartupHealthNotifications } from "../helpers/notifications.mjs";
import {
  MEASUREMENT_KIND,
  SCHEMA_VERSION,
  SURFACE_KEYS,
  VISUAL_SETTINGS,
  WORKLOAD,
  echoSentinel,
  echoTokenBase,
  floodPayloadBytes,
  floodSentinel,
  makeEchoToken,
  makeFloodPayload,
  makeNonce,
  summarize,
  workloadDescriptor,
  workloadSignature,
} from "../perf/policy.mjs";
import {
  createRenderPerfFixture,
  dataSince,
  firstChunkAfter,
  waitForDsr,
} from "../helpers/render-perf.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const artifactsDir = path.join(repoRoot, ".cache/e2e/artifacts");
const outputPath = process.env.TAUTERM_PERF_OUTPUT || path.join(artifactsDir, "render-perf-measurement.json");
const LONG_TASK_BUSY_LOOP_MS = 250;
const DSR_TIMEOUT_MS = 15_000;
const PAINT_TIMEOUT_MS = 2_000;
const FLOOD_SETTLE_MS = 250;

// Loopback Telnet fixture shared by the flood/echo probes (assigned in `before`).
let fixture = null;

const testId = id => $(`[data-testid="${id}"]`);

function round1(value) {
  return Math.round(value * 10) / 10;
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function fill(element, value) {
  await element.waitForDisplayed();
  await element.waitForEnabled();
  await browser.releaseActions();
  await browser.execute((field, text) => {
    field.focus();
    const prototype = field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, await element, value);
  await expect(element).toHaveValue(value);
}

async function visibleTestId(id) {
  let visible;
  await browser.waitUntil(async () => {
    for (const element of await $$(`[data-testid="${id}"]`)) {
      if (await element.isDisplayed()) { visible = element; return true; }
    }
    return false;
  }, { timeout: 10_000, timeoutMsg: `Visible control missing: ${id}` });
  return visible;
}

async function waitForAppReady() {
  await browser.waitUntil(
    async () => browser.execute(() => Boolean(window.__TAURI_INTERNALS__)),
    { timeout: 20_000, timeoutMsg: "Tauri IPC bridge did not initialize" },
  );
  const identifier = await browser.executeAsync(async done => {
    try { done(await window.__TAURI_INTERNALS__.invoke("plugin:app|identifier")); }
    catch (error) { done(String(error)); }
  });
  expect(identifier).toBe("com.tauterm.e2e");
  await browser.waitUntil(
    async () => browser.execute(() => document.readyState === "complete"),
    { timeout: 20_000, timeoutMsg: "TauTerm document did not finish loading" },
  );
  await browser.waitUntil(
    async () => browser.execute(() => document.querySelector('[data-testid="app-root"]') !== null),
    { timeout: 20_000, timeoutMsg: "TauTerm app root was not rendered" },
  );
}

/** Wait until the shell is interactive, not merely present in the DOM. */
async function waitForAppInteractive() {
  await waitForAppReady();
  await browser.waitUntil(async () => browser.execute(() => {
    const button = document.querySelector('[data-testid="new-session-button"]');
    return Boolean(button && !button.disabled && button.getBoundingClientRect().width > 0);
  }), { timeout: 15_000, timeoutMsg: "the new-session control did not become interactive" });
  await browser.pause(250);
}

function installErrorCollectors() {
  return browser.execute(() => {
    window.__renderPerfErrors = [];
    window.addEventListener("error", event => window.__renderPerfErrors.push(String(event.error || event.message)));
    window.addEventListener("unhandledrejection", event => window.__renderPerfErrors.push(String(event.reason)));
  });
}

async function findSessionEntry(name) {
  const entry = $(`[data-testid="session-entry"][data-session-name=${JSON.stringify(name)}]`);
  return await entry.isExisting() ? entry : null;
}

async function sessionEntry(name) {
  let entry;
  await browser.waitUntil(async () => Boolean(entry = await findSessionEntry(name)), {
    timeout: 10_000, timeoutMsg: `Session entry missing: ${name}`,
  });
  return entry;
}

async function sessionAction(name, action) {
  await browser.releaseActions();
  const entry = await sessionEntry(name);
  await entry.click();
  await entry.click({ button: "right" });
  // The Session Library asset menu opens a new running instance; the old direct "connect"
  // action is now an explicit "open" on the saved asset.
  const item = testId(`context-action-${action === "connect" ? "open" : action}`);
  await item.waitForDisplayed();
  await item.click();
  await $('[role="menu"]').waitForExist({ reverse: true });
}

async function removeSession(name) {
  const entry = await findSessionEntry(name);
  if (!entry) return;
  await sessionAction(name, "delete");
  const disconnectAndDelete = testId("delete-disconnect-and-delete");
  if (await disconnectAndDelete.isExisting()) {
    await disconnectAndDelete.click();
  } else {
    const keep = testId("delete-keep-config");
    await keep.waitForDisplayed();
    await keep.click();
  }
  await browser.waitUntil(async () => !(await findSessionEntry(name)), { timeout: 10_000 });
}

/** Pin the persisted visual preferences the benchmark depends on, through the app's own startup path. */
async function pinPreferences() {
  const originals = await browser.execute(() => ({
    "tauterm-terminal-renderer": localStorage.getItem("tauterm-terminal-renderer"),
    "tauterm-theme": localStorage.getItem("tauterm-theme"),
    "tauterm-performance-mode": localStorage.getItem("tauterm-performance-mode"),
    "tauterm-font-size": localStorage.getItem("tauterm-font-size"),
    "tauterm-buffer-lines": localStorage.getItem("tauterm-buffer-lines"),
  }));
  await browser.execute(settings => {
    localStorage.setItem("tauterm-terminal-renderer", "auto");
    localStorage.setItem("tauterm-theme", settings.theme);
    localStorage.setItem("tauterm-performance-mode", settings.performanceMode);
    localStorage.setItem("tauterm-font-size", String(settings.fontSize));
    localStorage.setItem("tauterm-buffer-lines", String(settings.bufferLines));
  }, VISUAL_SETTINGS);
  await browser.refresh();
  await waitForAppInteractive();
  await installErrorCollectors();
  const applied = await browser.execute(() => ({
    "tauterm-terminal-renderer": localStorage.getItem("tauterm-terminal-renderer"),
    "tauterm-theme": localStorage.getItem("tauterm-theme"),
    "tauterm-performance-mode": localStorage.getItem("tauterm-performance-mode"),
    "tauterm-font-size": localStorage.getItem("tauterm-font-size"),
    "tauterm-buffer-lines": localStorage.getItem("tauterm-buffer-lines"),
  }));
  const expected = {
    "tauterm-terminal-renderer": "auto",
    "tauterm-theme": VISUAL_SETTINGS.theme,
    "tauterm-performance-mode": VISUAL_SETTINGS.performanceMode,
    "tauterm-font-size": String(VISUAL_SETTINGS.fontSize),
    "tauterm-buffer-lines": String(VISUAL_SETTINGS.bufferLines),
  };
  for (const [key, value] of Object.entries(expected)) {
    if (applied[key] !== value) {
      throw new Error(`could not pin ${key}=${JSON.stringify(value)}; observed ${JSON.stringify(applied[key])}`);
    }
  }
  return originals;
}

async function restorePreferences(originals) {
  if (!originals) return;
  await browser.execute(values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
  }, originals);
}

async function cleanupPerfSessions() {
  for (const entry of await $$('[data-testid="session-entry"]')) {
    const sessionName = await entry.getAttribute("data-session-name");
    if (/^e2e (render-perf|perf explore) /.test(sessionName ?? "")) await removeSession(sessionName);
  }
}

async function createTelnetSession(fixture) {
  const name = `e2e render-perf ${Date.now()}`;
  const overlay = testId("connect-dialog-overlay");
  // The first click after a WebView refresh can land before React finishes attaching the
  // handler in the shell; retry once with diagnostics instead of hanging on a missing dialog.
  let opened = false;
  for (let attempt = 0; attempt < 2 && !opened; attempt += 1) {
    await (await visibleTestId("new-session-button")).click();
    try {
      await overlay.waitForDisplayed({ timeout: 4_000 });
      opened = true;
    } catch (error) {
      if (attempt === 1) throw error;
      const diagnostics = await browser.execute(() => ({
        bodyText: document.body.innerText.slice(0, 800),
        dialogs: document.querySelectorAll('[role="dialog"],[role="alertdialog"],[data-testid="settings-overlay"]').length,
      }));
      console.error("[render-perf] new-session dialog did not open on the first click; retrying:", JSON.stringify(diagnostics));
      await browser.pause(500);
    }
  }
  await (await visibleTestId("connection-type-telnet")).click();
  const filled = await browser.execute((host, portText) => {
    const root = document.querySelector('[data-testid="connect-dialog-overlay"]');
    const inputs = root ? [...root.querySelectorAll("input")] : [];
    const hostInput = inputs.find(input => input.type !== "number" && input.type !== "checkbox" && input.getAttribute("data-testid") !== "session-name");
    const portInput = inputs.find(input => input.type === "number");
    if (!hostInput || !portInput) return false;
    for (const [field, text] of [[hostInput, host], [portInput, portText]]) {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return true;
  }, "127.0.0.1", String(fixture.port));
  if (!filled) throw new Error("Telnet connect form did not expose host/port inputs");
  await fill(testId("session-name"), name);
  await testId("save-session").click();
  await overlay.waitForExist({ reverse: true });
  await sessionAction(name, "connect");
  const deadline = Date.now() + 15_000;
  while (!fixture.currentSocket() && Date.now() < deadline) await delay(25);
  if (!fixture.currentSocket()) throw new Error("the loopback Telnet fixture never received the session connection");
  await browser.waitUntil(async () => browser.execute(() => document.querySelector(".xterm") !== null), {
    timeout: 15_000, timeoutMsg: "the connected Telnet session did not mount an xterm surface",
  });
  // A banner byte from the peer proves the data path before the benchmark begins.
  fixture.currentSocket().write("HELLO-RENDER-PERF\r\n");
  await browser.pause(500);
  return name;
}

async function switchRendererFromSettings(policy) {
  await (await visibleTestId("app-version")).click();
  const overlay = testId("settings-overlay");
  await overlay.waitForDisplayed();
  await testId("settings-category-appearance").click();
  const clicked = await browser.execute(target => {
    const buttons = [...document.querySelectorAll('[data-testid="settings-overlay"] button[aria-pressed]')];
    const matcher = target === "cpu" ? /CPU|WebGL/i : /(自动|Auto).*(GPU|WebGL)|GPU/i;
    const candidates = buttons.filter(button => matcher.test(button.innerText));
    candidates[0]?.click();
    return candidates.map(button => button.innerText.trim());
  }, policy);
  if (clicked.length !== 1) {
    throw new Error(`expected exactly one terminal renderer option for ${policy}, found ${JSON.stringify(clicked)}`);
  }
  await browser.waitUntil(async () => browser.execute(target => {
    const xterm = document.querySelector(".xterm");
    if (!xterm) return false;
    const rows = Boolean(xterm.querySelector(".xterm-rows"));
    return target === "cpu" ? rows : !rows && xterm.querySelectorAll("canvas").length > 0;
  }, policy), { timeout: 10_000, timeoutMsg: `terminal renderer did not switch to ${policy} (clicked ${JSON.stringify(clicked)})` });
  await testId("settings-close").click();
  await overlay.waitForExist({ reverse: true });
  await browser.pause(400);
  const stored = await browser.execute(() => localStorage.getItem("tauterm-terminal-renderer"));
  if (stored !== policy) throw new Error(`renderer preference did not persist: expected ${policy}, got ${JSON.stringify(stored)}`);
}

async function readGeometry() {
  const geometry = await browser.execute(() => {
    const xterm = document.querySelector(".xterm");
    if (!xterm) return null;
    const rowsElement = xterm.querySelector(".xterm-rows");
    const screen = xterm.querySelector(".xterm-screen");
    const textarea = xterm.querySelector(".xterm-helper-textarea");
    const cellHeight = textarea ? (parseFloat(textarea.style.height) || parseFloat(textarea.style.lineHeight) || 0) : 0;
    const screenHeight = screen ? screen.getBoundingClientRect().height : 0;
    const screenWidth = screen ? screen.getBoundingClientRect().width : 0;
    const canvases = [...xterm.querySelectorAll("canvas")].map(canvas => ({ className: canvas.className, width: canvas.width, height: canvas.height }));
    const rowsPresent = Boolean(rowsElement);
    const webglCanvas = canvases.some(canvas => canvas.className !== "xterm-link-layer");
    return {
      renderer: rowsPresent ? "dom" : (webglCanvas ? "webgl" : "unknown"),
      rows: rowsPresent ? rowsElement.children.length : Math.round(screenHeight / (cellHeight || 1)),
      rowsPresent,
      cellHeight,
      screenWidth: Math.round(screenWidth * 10) / 10,
      screenHeight: Math.round(screenHeight * 10) / 10,
      canvases,
    };
  });
  if (!geometry) throw new Error("the terminal surface is not mounted");
  if (geometry.renderer === "unknown") throw new Error(`could not identify the active xterm renderer (canvases=${JSON.stringify(geometry.canvases)})`);
  if (!Number.isInteger(geometry.rows) || geometry.rows < 5) throw new Error(`unexpected terminal geometry: ${JSON.stringify(geometry)}`);
  return geometry;
}

async function installMonitor() {
  await browser.execute(() => {
    const state = window.__renderPerf = {
      timeOrigin: performance.timeOrigin,
      frames: [],
      longtasks: [],
      supportedEntryTypes: Array.isArray(PerformanceObserver.supportedEntryTypes) ? [...PerformanceObserver.supportedEntryTypes] : [],
      floodSentinel: null,
      floodPaintAt: null,
      writeAt: null,
      echoSentinel: null,
      echoPaintAt: null,
      clickAt: null,
    };
    try {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          state.longtasks.push({ start: Math.round(entry.startTime * 10) / 10, duration: Math.round(entry.duration * 10) / 10 });
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      state.observer = observer;
    } catch (error) {
      state.longtaskError = String(error);
    }
    document.addEventListener("click", event => {
      if (event.target instanceof Element && event.target.closest('[data-testid="send-button"]')) {
        state.clickAt = performance.now();
      }
    }, true);
    const tick = now => {
      state.frames.push(now);
      const rows = document.querySelector(".xterm-rows");
      if (rows) {
        // DOM renderer rows are spans; textContent is layout-free, but nbsp may replace spaces.
        const text = (rows.textContent || "").replace(/\u00a0/g, " ");
        if (state.floodPaintAt === null && state.floodSentinel && text.includes(state.floodSentinel)) state.floodPaintAt = now;
        if (state.echoPaintAt === null && state.echoSentinel && text.includes(state.echoSentinel)) state.echoPaintAt = now;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function calibrateLongTasks() {
  const result = await browser.execute(limit => {
    const state = window.__renderPerf;
    state.longtasks = [];
    const started = performance.now();
    while (performance.now() - started < limit) { /* deliberate main-thread block */ }
    return {
      busyLoopMs: Math.round(performance.now() - started),
      supportedEntryTypes: state.supportedEntryTypes,
      observerError: state.longtaskError ?? null,
    };
  }, LONG_TASK_BUSY_LOOP_MS);
  await browser.pause(250);
  result.entriesAfterBusyLoop = await browser.execute(() => window.__renderPerf.longtasks.length);
  result.usable = result.entriesAfterBusyLoop > 0;
  await browser.execute(() => { window.__renderPerf.longtasks = []; });
  return result;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function frameStats(frames, from, to) {
  const inWindow = frames.filter(timestamp => timestamp >= from && timestamp <= to);
  const gaps = [];
  for (let index = 1; index < inWindow.length; index += 1) gaps.push(inWindow[index] - inWindow[index - 1]);
  return {
    frameCount: inWindow.length,
    gaps,
    frameGapP95Ms: percentile(gaps, 0.95),
    frameGapP50Ms: percentile(gaps, 0.5),
    longestFrameGapMs: gaps.length > 0 ? Math.max(...gaps) : null,
    framesOver50Ms: gaps.filter(gap => gap > 50).length,
    framesOver100Ms: gaps.filter(gap => gap > 100).length,
  };
}

async function readRendererState() {
  return browser.execute(() => ({
    timeOrigin: window.__renderPerf.timeOrigin,
    writeAt: window.__renderPerf.writeAt,
    floodPaintAt: window.__renderPerf.floodPaintAt,
    echoPaintAt: window.__renderPerf.echoPaintAt,
    clickAt: window.__renderPerf.clickAt,
    frames: window.__renderPerf.frames,
    longtasks: window.__renderPerf.longtasks,
  }));
}

async function runFlood(geometry) {
  const nonce = makeNonce();
  const payload = makeFloodPayload(nonce);
  const sentinel = floodSentinel(nonce);
  if (Buffer.byteLength(payload) !== floodPayloadBytes()) {
    throw new Error(`flood payload size drifted: ${Buffer.byteLength(payload)} != ${floodPayloadBytes()}`);
  }
  await browser.execute(value => {
    const state = window.__renderPerf;
    state.floodSentinel = value;
    state.floodPaintAt = null;
    state.writeAt = null;
    state.longtasks = [];
  }, sentinel);
  const socket = fixture.currentSocket();
  if (!socket) throw new Error("the Telnet fixture socket is gone");
  const facts = await browser.execute(() => {
    const state = window.__renderPerf;
    state.writeAt = performance.now();
    return { writeAt: state.writeAt, timeOrigin: state.timeOrigin };
  });
  const writeWall = Date.now();
  socket.write(payload);
  const dsr = await waitForDsr(fixture, { since: writeWall - 5, timeoutMs: DSR_TIMEOUT_MS, label: "flood DSR" });
  const settleMs = Math.max(180, (dsr.at - writeWall) + FLOOD_SETTLE_MS - (Date.now() - writeWall));
  await browser.pause(settleMs);
  const snap = await readRendererState();
  if (dsr.row !== geometry.rows || dsr.col !== 1) {
    throw new Error(
      `flood ended at an unexpected cursor position: DSR row=${dsr.row} col=${dsr.col}, expected row=${geometry.rows} col=1 `
      + `(the workload assumes ${WORKLOAD.flood.lines} unwrapped lines at the pinned window size)`,
    );
  }
  const parseMs = round1(dsr.at - writeWall);
  if (!(parseMs > 0)) throw new Error(`invalid flood parse time: ${parseMs}`);
  const bytes = Buffer.byteLength(payload);
  const windowEnd = facts.writeAt + (dsr.at - writeWall) + FLOOD_SETTLE_MS;
  const frames = frameStats(snap.frames, facts.writeAt, windowEnd);
  if (frames.frameCount < 5 || frames.frameGapP95Ms === null) {
    throw new Error(`flood frame window contains too few animation frames: ${JSON.stringify({ frames: frames.frameCount, windowEnd })}`);
  }
  let paintMs = null;
  if (geometry.renderer === "dom") {
    if (snap.floodPaintAt === null) {
      throw new Error("the final flood marker never appeared in the rendered DOM rows (.xterm-rows)");
    }
    paintMs = round1((snap.timeOrigin + snap.floodPaintAt) - writeWall);
    if (!(paintMs > 0)) throw new Error(`invalid flood paint time: ${paintMs}`);
  }
  return {
    bytes,
    parseMs,
    paintMs,
    throughputMiBPerSec: round2((bytes / 1048576) / (parseMs / 1000)),
    frameCount: frames.frameCount,
    frameGapP50Ms: round1(frames.frameGapP50Ms),
    frameGapP95Ms: round1(frames.frameGapP95Ms),
    longestFrameGapMs: round1(frames.longestFrameGapMs),
    framesOver50Ms: frames.framesOver50Ms,
    framesOver100Ms: frames.framesOver100Ms,
    dsr: { row: dsr.row, col: dsr.col },
    longTasks: snap.longtasks.map(entry => ({ startMs: round1(entry.start - facts.writeAt), durationMs: round1(entry.duration) })),
  };
}

async function runEcho(geometry, sequence) {
  const token = makeEchoToken(Date.now(), sequence);
  const base = echoTokenBase(token);
  const sentinel = echoSentinel(base);
  await browser.execute(value => {
    const state = window.__renderPerf;
    state.echoSentinel = value;
    state.echoPaintAt = null;
    state.clickAt = null;
    state.longtasks = [];
  }, sentinel);
  const input = await visibleTestId("send-input");
  await fill(input, token);
  const sendButton = await visibleTestId("send-button");
  await sendButton.waitForEnabled();
  const beforeClickWall = Date.now();
  await sendButton.click();
  let click = await browser.execute(() => ({
    clickAt: window.__renderPerf.clickAt,
    timeOrigin: window.__renderPerf.timeOrigin,
  }));
  if (click.clickAt === null) {
    await browser.pause(80);
    click = await browser.execute(() => ({
      clickAt: window.__renderPerf.clickAt,
      timeOrigin: window.__renderPerf.timeOrigin,
    }));
  }
  if (click.clickAt === null) throw new Error("the SendBar send-button click was not observed in the page");
  const clickWall = click.timeOrigin + click.clickAt;
  const since = Math.min(beforeClickWall, clickWall) - 40;
  const dsr = await waitForDsr(fixture, { since, timeoutMs: 12_000, label: "echo DSR" });
  if (dsr.row !== geometry.rows || dsr.col !== 1) {
    throw new Error(`echo ended at an unexpected cursor position: DSR row=${dsr.row} col=${dsr.col}, expected row=${geometry.rows} col=1`);
  }
  if (geometry.renderer === "dom") {
    const deadline = Date.now() + PAINT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const painted = await browser.execute(() => window.__renderPerf.echoPaintAt !== null);
      if (painted) break;
      await browser.pause(20);
    }
  }
  await browser.pause(100);
  const snap = await readRendererState();
  const data = dataSince(fixture, since);
  if (!data.includes(token)) {
    throw new Error(`the fixture never received the echo request token from the UI (tail: ${JSON.stringify(data.slice(-160))})`);
  }
  const requestChunk = firstChunkAfter(fixture, since, (_chunk, text) => text.includes(token));
  const roundTripMs = round1(dsr.at - clickWall);
  if (!(roundTripMs > 0)) throw new Error(`invalid echo round-trip time: ${roundTripMs}`);
  let paintMs = null;
  if (geometry.renderer === "dom") {
    if (snap.echoPaintAt === null) throw new Error("the echoed marker never appeared in the rendered DOM rows (.xterm-rows)");
    paintMs = round1(snap.echoPaintAt - click.clickAt);
    if (!(paintMs > 0)) throw new Error(`invalid echo paint time: ${paintMs}`);
  }
  return {
    clickToFixtureMs: round1(Math.max(0, requestChunk.at - clickWall)),
    roundTripMs,
    paintMs,
    dsr: { row: dsr.row, col: dsr.col },
    tokenLength: token.length,
  };
}

function surfaceSummary(renderer, geometry, floods, echoes, longTasks) {
  const flood = {
    runs: floods.length,
    payloadBytes: floodPayloadBytes(),
    parseMs: summarize(floods.map(run => run.parseMs)),
    throughputMiBPerSec: summarize(floods.map(run => run.throughputMiBPerSec)),
    frameCount: summarize(floods.map(run => run.frameCount)),
    frameGapP50Ms: summarize(floods.map(run => run.frameGapP50Ms)),
    frameGapP95Ms: summarize(floods.map(run => run.frameGapP95Ms)),
    longestFrameGapMs: summarize(floods.map(run => run.longestFrameGapMs)),
    framesOver50Ms: summarize(floods.map(run => run.framesOver50Ms)),
    framesOver100Ms: summarize(floods.map(run => run.framesOver100Ms)),
    cursor: { endRow: geometry.rows, endCol: 1, dsrVerified: floods.every(run => run.dsr.row === geometry.rows && run.dsr.col === 1) },
  };
  if (renderer === "dom") flood.paintMs = summarize(floods.map(run => run.paintMs));
  const echo = {
    runs: echoes.length,
    clickToFixtureMs: summarize(echoes.map(run => run.clickToFixtureMs)),
    roundTripMs: summarize(echoes.map(run => run.roundTripMs)),
  };
  if (renderer === "dom") echo.paintMs = summarize(echoes.map(run => run.paintMs));
  const floodLongTasks = floods.flatMap(run => run.longTasks);
  return {
    renderer,
    geometry: { rows: geometry.rows, screenWidth: geometry.screenWidth, screenHeight: geometry.screenHeight, cellHeight: geometry.cellHeight },
    flood,
    echo,
    longTasks: {
      ...longTasks,
      observedInFlood: floodLongTasks.length,
      maxObservedDurationMs: floodLongTasks.length > 0 ? Math.max(...floodLongTasks.map(entry => entry.durationMs)) : null,
    },
  };
}

async function measureSurface(key) {
  const geometry = await readGeometry();
  if (key === "cpu" && geometry.renderer !== "dom") {
    throw new Error(`the CPU surface must use the DOM renderer, observed ${geometry.renderer}`);
  }
  const page = await browser.execute(() => ({ visibilityState: document.visibilityState, hasFocus: document.hasFocus() }));
  if (page.visibilityState !== "visible") {
    throw new Error(`the WebView page is not visible (${page.visibilityState}); frame cadence would not be representative`);
  }
  // One warm-up for each metric, discarded, so JIT/font/connection effects do not pollute the samples.
  for (let index = 0; index < WORKLOAD.warmupRuns; index += 1) {
    await runFlood(geometry);
    await runEcho(geometry, 0);
  }
  const floods = [];
  for (let index = 0; index < WORKLOAD.floodRuns; index += 1) {
    floods.push(await runFlood(geometry));
  }
  const echoes = [];
  for (let index = 0; index < WORKLOAD.echoRuns; index += 1) {
    echoes.push(await runEcho(geometry, index + 1));
  }
  return { geometry, floods, echoes };
}

function collectLocalGit() {
  const run = args => {
    try {
      return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const sha = run(["rev-parse", "HEAD"]);
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = run(["status", "--porcelain"]);
  return {
    sha: sha ?? "unknown",
    branch: branch ?? "unknown",
    dirty: status === null ? null : status.length > 0,
    dirtyFileCount: status === null ? null : status.split("\n").filter(Boolean).length,
  };
}

async function collectBuild() {
  const binary = process.env.TAUTERM_E2E_BINARY
    || path.join(repoRoot, process.platform === "win32" ? ".cache/e2e/app/tauterm.exe" : ".cache/e2e/app/tauterm");
  try {
    const info = await stat(binary);
    const bytes = await readFile(binary);
    return {
      binaryPath: path.relative(repoRoot, binary).replaceAll("\\", "/"),
      binarySha256: sha256(bytes),
      binaryMtime: info.mtime.toISOString(),
    };
  } catch (error) {
    return { binaryPath: path.relative(repoRoot, binary).replaceAll("\\", "/"), error: String(error) };
  }
}

function resolveRunnerClass() {
  const override = process.env.TAUTERM_PERF_RUNNER_CLASS?.trim();
  if (override) return { runnerClass: override, runnerClassSource: "TAUTERM_PERF_RUNNER_CLASS" };
  if (process.env.GITHUB_ACTIONS === "true") {
    return {
      runnerClass: `github-hosted-${(process.env.RUNNER_OS || os.platform()).toLowerCase()}-${process.env.ImageOS || "unknown"}`,
      runnerClassSource: "GITHUB_ACTIONS/RUNNER_OS/ImageOS",
    };
  }
  // A local baseline is machine-specific: include a short CPU slug so a different
  // desktop with the same OS build is an unbaselined environment class rather
  // than a bogus relative comparison. Hosted runners use the explicit class set
  // by the workflow (the runner image, not an individual host).
  const cpu = (os.cpus()[0]?.model ?? "unknown")
    .toLowerCase()
    .replace(/@.*$/, "")
    .replace(/\b(?:w|with)\b.*$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 4)
    .join("-") || "unknown";
  return { runnerClass: `local-${os.platform()}-${os.release()}-${cpu}`, runnerClassSource: "os.platform()/os.release()/cpu" };
}

async function collectEnvironment() {
  const page = await browser.execute(() => ({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
    visibilityState: document.visibilityState,
    hasFocus: document.hasFocus(),
  }));
  const capabilities = browser.capabilities ?? {};
  const webviewVersion = String(capabilities.browserVersion
    ?? /(?:Edg|Chrome)\/([\d.]+)/.exec(page.userAgent)?.[1]
    ?? "unknown");
  return {
    ...resolveRunnerClass(),
    host: os.hostname(),
    os: os.platform(),
    osType: os.type(),
    osRelease: os.release(),
    osVersion: typeof os.version === "function" ? os.version() : "",
    arch: os.arch(),
    cpuModel: (os.cpus()[0]?.model ?? "unknown").trim(),
    cpuCount: os.cpus().length,
    totalMemoryMiB: Math.round(os.totalmem() / 1048576),
    node: process.version,
    browser: {
      name: String(capabilities.browserName ?? "webview2"),
      version: webviewVersion,
      userAgent: page.userAgent,
    },
    webviewVersion,
    webviewMajor: Number.parseInt(webviewVersion, 10) || 0,
    display: page.screen,
    viewport: page.viewport,
    page: { visibilityState: page.visibilityState, hasFocus: page.hasFocus },
    git: collectLocalGit(),
    build: await collectBuild(),
  };
}

describe("TauTerm render/throughput performance", () => {
  let sessionName;
  let originals;
  let surfaceResults;
  let specErrors;
  let longTaskCalibration;
  let environment;
  let prefsPinned;

  before(async () => {
    surfaceResults = {};
    specErrors = [];
    prefsPinned = false;
    try {
      await waitForAppInteractive();
      await dismissStartupHealthNotifications();
      await installErrorCollectors();
      originals = await pinPreferences();
      // pinPreferences refreshes the WebView to apply the pinned settings; startup health is
      // loaded again on that fresh page, so dismiss the persistent notice once more before the
      // benchmark clicks the SendBar.
      await dismissStartupHealthNotifications();
      prefsPinned = true;
      fixture = createRenderPerfFixture();
      fixture.port = await fixture.listen();
      await cleanupPerfSessions();
      sessionName = await createTelnetSession(fixture);
      await installMonitor();
      longTaskCalibration = await calibrateLongTasks();
      environment = await collectEnvironment();
      if (environment.page.visibilityState !== "visible") {
        throw new Error(`the WebView is not visible (${environment.page.visibilityState}); refusing to benchmark frame cadence`);
      }
      // The artifact is removed up front so a stale successful run can never survive a failed one.
      await mkdir(artifactsDir, { recursive: true });
      await unlink(outputPath).catch(() => {});
    } catch (error) {
      specErrors.push(`before: ${error?.stack || error}`);
      throw error;
    }
  });

  it("measures the default (auto) terminal surface", async () => {
    try {
      const measured = await measureSurface("auto");
      if (measured.geometry.renderer !== "webgl" && measured.geometry.renderer !== "dom") {
        throw new Error(`auto surface resolved to an unknown renderer: ${measured.geometry.renderer}`);
      }
      surfaceResults.auto = surfaceSummary(measured.geometry.renderer, measured.geometry, measured.floods, measured.echoes, longTaskCalibration);
      console.log(`[render-perf] auto/${surfaceResults.auto.renderer} flood parse p50/p95=${surfaceResults.auto.flood.parseMs.p50}/${surfaceResults.auto.flood.parseMs.p95}ms, echo p95=${surfaceResults.auto.echo.roundTripMs.p95}ms`);
    } catch (error) {
      specErrors.push(`auto: ${error?.stack || error}`);
      throw error;
    }
  });

  it("measures the CPU (DOM) terminal surface", async () => {
    try {
      await switchRendererFromSettings("cpu");
      const measured = await measureSurface("cpu");
      surfaceResults.cpu = surfaceSummary(measured.geometry.renderer, measured.geometry, measured.floods, measured.echoes, longTaskCalibration);
      console.log(`[render-perf] cpu/${surfaceResults.cpu.renderer} flood parse p50/p95=${surfaceResults.cpu.flood.parseMs.p50}/${surfaceResults.cpu.flood.parseMs.p95}ms paint p95=${surfaceResults.cpu.flood.paintMs.p95}ms, echo round-trip p95=${surfaceResults.cpu.echo.roundTripMs.p95}ms paint p95=${surfaceResults.cpu.echo.paintMs.p95}ms`);
    } catch (error) {
      specErrors.push(`cpu: ${error?.stack || error}`);
      throw error;
    }
  });

  after(async () => {
    // Collect page-side runtime errors before touching the UI again.
    try {
      const pageErrors = await browser.execute(() => window.__renderPerfErrors || []);
      for (const error of pageErrors) specErrors.push(`page error: ${error}`);
    } catch { /* browser may already be gone after a fatal failure */ }

    const surfaces = {};
    for (const key of SURFACE_KEYS) {
      if (surfaceResults[key]) surfaces[key] = surfaceResults[key];
    }
    const measurement = {
      schemaVersion: SCHEMA_VERSION,
      kind: MEASUREMENT_KIND,
      generatedAt: new Date().toISOString(),
      tool: "tests/e2e/specs/render-perf.spec.js",
      command: "npm run test:e2e:perf",
      workload: { ...workloadDescriptor(), signature: workloadSignature() },
      environment,
      surfaces,
      errors: specErrors,
      longTaskCalibration,
      settingsPinned: prefsPinned,
    };
    try {
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, `${JSON.stringify(measurement, null, 2)}\n`, "utf8");
      console.log(`[render-perf] measurement written to ${outputPath} (surfaces: ${Object.keys(surfaces).join(", ") || "none"}; errors: ${specErrors.length})`);
    } catch (error) {
      console.error(`[render-perf] could not write measurement ${outputPath}: ${error}`);
    }

    try { await restorePreferences(originals); } catch (error) { console.error(`[render-perf] preference restore failed: ${error}`); }
    try { if (sessionName) await removeSession(sessionName); } catch (error) { console.error(`[render-perf] session cleanup failed: ${error}`); }
    try { await fixture?.close(); } catch (error) { console.error(`[render-perf] fixture cleanup failed: ${error}`); }
  });
});
