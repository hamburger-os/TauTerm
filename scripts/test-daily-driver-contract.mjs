import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "@xterm/headless";
import {
  BUILTIN_HIGHLIGHT_PROFILES,
  MAX_HIGHLIGHT_PATTERN_LEN,
  MAX_SEARCH_MATCHES,
  SEARCH_LARGE_BUFFER_ROWS,
  SEARCH_QUERY_DEBOUNCE_MS,
  SEARCH_REFRESH_MIN_INTERVAL_MS,
  SEARCH_RESIZE_MAX_SETTLE_MS,
  SEARCH_RESIZE_SETTLE_MS,
  buildCellSpans,
  buildSearchRegex,
  createSearchScanScheduler,
  normalizeHighlightProfiles,
  normalizeSessionHighlightOverrides,
  reconcileSearchMatchIndex,
  refreshSearchScan,
  resolveEffectiveHighlightRules,
  rollRowMatchKeys,
  scanLineMatches,
  scanSearchBuffer,
  scanSettledHistory,
  searchQueryScanDelayMs,
  searchRefreshDelayMs,
  searchResizeScanDelayMs,
  textRangeToCellRange,
} from "../src/core/terminal-highlights.ts";
import {
  isManifestBroadcastEligible,
  planBroadcastDispatch,
  reconcileBroadcastTargets,
} from "../src/core/broadcast-input.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const { Terminal } = pkg;

// 1. Terminal Regex search & highlight compiler safety
{
  const literal = buildSearchRegex("err[0]+", { caseSensitive: false, isRegex: false });
  assert.equal(literal.error, null);
  assert.ok(literal.regex?.test("ERR[0]+ found"));
  assert.equal(literal.regex?.test("err000"), false);

  const regex = buildSearchRegex("\\bERR-\\d{3}\\b", { caseSensitive: true, isRegex: true });
  assert.equal(regex.error, null);
  assert.ok(regex.regex?.test("status ERR-404"));
  assert.equal(regex.regex?.test("status err-404"), false);

  const invalid = buildSearchRegex("([unclosed", { caseSensitive: false, isRegex: true });
  assert.equal(invalid.regex, null);
  assert.equal(invalid.error, "invalid_regex");

  const oversized = buildSearchRegex("a".repeat(MAX_HIGHLIGHT_PATTERN_LEN + 1), {
    caseSensitive: false,
    isRegex: true,
  });
  assert.equal(oversized.regex, null);
  assert.equal(oversized.error, "pattern_too_long");
}

// 2. Highlight profile resolution & lossless line scanning (including zero-length safety)
{
  const personal = normalizeHighlightProfiles([
    {
      id: "p1",
      name: "Custom",
      enabledByDefault: true,
      updatedAt: 100,
      rules: [
        {
          id: "r1",
          name: "Error",
          enabled: true,
          pattern: "FAIL",
          isRegex: false,
          caseSensitive: false,
          scope: "match",
          color: "red",
          actions: { count: true, toast: true, sound: false, captureMarker: true },
          cooldownMs: 500,
        },
        {
          id: "r2",
          name: "ZeroLengthGuard",
          enabled: true,
          pattern: "(?=x)",
          isRegex: true,
          caseSensitive: true,
          scope: "match",
          color: "blue",
          actions: { count: true, toast: false, sound: false, captureMarker: false },
          cooldownMs: 0,
        },
        {
          id: "r3",
          name: "PanicLine",
          enabled: true,
          pattern: "PANIC",
          isRegex: false,
          caseSensitive: true,
          scope: "line",
          color: "yellow",
          actions: { count: true, toast: false, sound: false, captureMarker: false },
          cooldownMs: 0,
        },
      ],
    },
  ]);

  const inherited = resolveEffectiveHighlightRules(personal, { mode: "inherit" });
  assert.equal(inherited.length, 3);
  const disabled = resolveEffectiveHighlightRules(personal, { mode: "disabled" });
  assert.equal(disabled.length, 0);
  const customBuiltin = resolveEffectiveHighlightRules(personal, {
    mode: "custom",
    profileIds: [BUILTIN_HIGHLIGHT_PROFILES[0].id],
  });
  assert.ok(customBuiltin.length >= 3);

  const lineMatches = scanLineMatches("boot fail then PANIC at 0x10 (x)", inherited);
  assert.equal(lineMatches.length, 2);
  assert.equal(lineMatches[0].textStart, 5);
  assert.equal(lineMatches[0].textLength, 4);
  assert.equal(lineMatches[1].textStart, 0);
  assert.equal(lineMatches[1].textLength, "boot fail then PANIC at 0x10 (x)".length);

  const overrides = normalizeSessionHighlightOverrides({
    "asset-1": { mode: "custom", profileIds: ["p1", ""] },
    "asset-2": { mode: "disabled" },
  });
  assert.deepEqual(overrides["asset-1"], { mode: "custom", profileIds: ["p1"] });
  assert.deepEqual(overrides["asset-2"], { mode: "disabled" });

  // Full-scrollback roll: row-indexed dedup state must follow rows, not stay on stale indices.
  const beforeRoll = new Map([
    [0, new Set(["old-top"])],
    [5, new Set(["watermark-line"])],
    [9, new Set(["last-line"])],
  ]);
  const afterRoll = rollRowMatchKeys(beforeRoll, 1);
  assert.equal(afterRoll.has(9), false, "rows rolled out of the top are dropped from the key map");
  assert.equal(afterRoll.get(4), beforeRoll.get(5), "watermark content keeps its own keys");
  assert.equal(afterRoll.get(8), beforeRoll.get(9), "last line content keeps its own keys");
  assert.deepEqual([...rollRowMatchKeys(beforeRoll, 0).keys()], [0, 5, 9]);
}

// 3. Broadcast Input eligibility derived strictly from canonical plugin manifests
{
  const manifestsDir = resolve(root, "src", "plugin-manifests");
  const eligible = new Set();
  const ineligible = new Set();
  for (const file of readdirSync(manifestsDir).filter(name => name.endsWith(".json"))) {
    const manifest = JSON.parse(readFileSync(resolve(manifestsDir, file), "utf8"));
    if (isManifestBroadcastEligible(manifest)) eligible.add(manifest.id);
    else ineligible.add(manifest.id);
  }
  for (const id of ["serial", "ssh", "telnet", "local-shell", "network", "rtt"]) {
    assert.ok(eligible.has(id), `expected ${id} to be broadcast-eligible`);
  }
  for (const id of ["ftp", "iperf", "modbus", "tftp", "trdp"]) {
    assert.ok(ineligible.has(id), `expected ${id} to be excluded from broadcast input`);
  }
}

// 4. Broadcast reconciliation & explicit skip reasons
{
  const rec = reconcileBroadcastTargets(true, new Set(["s1", "s2"]), new Set(["s1"]));
  assert.equal(rec.active, true);
  assert.deepEqual([...rec.targetIds], ["s1"]);
  assert.equal(rec.changed, true);

  const allGone = reconcileBroadcastTargets(true, new Set(["s1"]), new Set());
  assert.equal(allGone.active, false);
  assert.equal(allGone.targetIds.size, 0);

  const candidates = new Map([
    ["ok", { id: "ok", name: "MCU-1", connected: true, supportsInteractiveInput: true, transferExclusive: false, scriptLocked: false }],
    ["xfer", { id: "xfer", name: "MCU-2", connected: true, supportsInteractiveInput: true, transferExclusive: true, scriptLocked: false }],
    ["script", { id: "script", name: "MCU-3", connected: true, supportsInteractiveInput: true, transferExclusive: false, scriptLocked: true }],
    ["disc", { id: "disc", name: "MCU-4", connected: false, supportsInteractiveInput: true, transferExclusive: false, scriptLocked: false }],
    ["tftp", { id: "tftp", name: "TFTP", connected: true, supportsInteractiveInput: false, transferExclusive: false, scriptLocked: false }],
  ]);
  const plan = planBroadcastDispatch(["ok", "xfer", "script", "disc", "tftp", "missing"], candidates);
  assert.deepEqual(plan.sendIds, ["ok"]);
  assert.deepEqual(
    plan.skipped.map(item => `${item.id}:${item.reason}`),
    [
      "xfer:transfer_exclusive",
      "script:script_locked",
      "disc:disconnected",
      "tftp:unsupported",
      "missing:disconnected",
    ],
  );
}

// 5. Cell-accurate columns for wide CJK/emoji/combining cells (real xterm buffer)
{
  const terminal = new Terminal({ cols: 30, rows: 4, scrollback: 3, allowProposedApi: true });
  const write = (data) => new Promise(done => terminal.write(data, done));
  await write("A中B😀Ce\u0301x\r\n");

  const line = terminal.buffer.active.getLine(0);
  assert.ok(line, "headless terminal did not produce a buffer line");
  const text = line.translateToString(true);
  assert.equal(text, "A中B😀Ce\u0301x");

  // xterm's own cell grid is the source of truth for display widths: the CJK glyph spans two
  // cells, the combining sequence shares one cell, and the astral emoji is one UTF-16 pair in
  // one cell (xterm 6's default width table treats this emoji as narrow).
  assert.equal(line.getCell(1)?.getWidth(), 2);
  assert.equal(line.getCell(2)?.getWidth(), 0);
  assert.equal(line.getCell(4)?.getWidth(), 1);
  assert.equal(line.getCell(6)?.getChars(), "e\u0301");

  const spans = buildCellSpans(line);
  assert.deepEqual(
    spans.slice(0, 7).map(span => [span.textStart, span.col, span.width]),
    [
      [0, 0, 1], // A
      [1, 1, 2], // 中: two columns for one UTF-16 code unit
      [2, 3, 1], // B
      [3, 4, 1], // 😀: two UTF-16 code units in one cell
      [5, 5, 1], // C
      [6, 6, 1], // e + combining acute share one cell
      [8, 7, 1], // x
    ],
  );
  const trimmedSpans = buildCellSpans(line, text.length);
  assert.equal(trimmedSpans[trimmedSpans.length - 1].textEnd, text.length, "trimmed spans stop at the trimmed text");
  assert.deepEqual(textRangeToCellRange(trimmedSpans, 0, text.length), { col: 0, width: 8 });

  const scan = (pattern) => {
    const compiled = buildSearchRegex(pattern, { caseSensitive: true, isRegex: false });
    assert.equal(compiled.error, null);
    return scanSearchBuffer(terminal.buffer.active, compiled.regex, { maxMatches: 100 }).matches;
  };
  assert.deepEqual(scan("中"), [{ line: 0, col: 1, length: 2 }]);
  assert.deepEqual(scan("B😀C"), [{ line: 0, col: 3, length: 3 }], "string offsets must not be used as cell columns");
  assert.deepEqual(scan("x"), [{ line: 0, col: 7, length: 1 }], "the combining mark must not shift later columns");
  assert.deepEqual(scan("\u0301"), [{ line: 0, col: 6, length: 1 }], "a lone combining mark widens to its whole cell");

  const verification = scanSettledHistory(terminal.buffer.active, /中/g);
  assert.equal(verification.next().done, false);
  assert.deepEqual(verification.next().value.matches, scan("中"));

  // Highlight rules share the mapping: UTF-16 text offsets -> terminal cell range.
  const compiledRule = {
    profileId: "test",
    rule: {
      id: "r1",
      name: "Wide",
      enabled: true,
      pattern: "B😀C",
      isRegex: false,
      caseSensitive: true,
      scope: "match",
      color: "red",
      actions: { count: true, toast: false, sound: false, captureMarker: false },
      cooldownMs: 0,
    },
    regex: buildSearchRegex("B😀C", { caseSensitive: true, isRegex: false }).regex,
  };
  const highlightMatches = scanLineMatches(text, [compiledRule]);
  assert.equal(highlightMatches.length, 1);
  assert.equal(highlightMatches[0].textStart, 2);
  assert.equal(highlightMatches[0].textLength, 4);
  assert.deepEqual(
    textRangeToCellRange(
      spans,
      highlightMatches[0].textStart,
      highlightMatches[0].textStart + highlightMatches[0].textLength,
    ),
    { col: 3, width: 3 },
  );
  assert.deepEqual(
    textRangeToCellRange(spans, 0, text.length),
    { col: 0, width: 8 },
    "a whole-line decoration spans the trimmed cells only",
  );
  assert.equal(textRangeToCellRange(spans, text.length, text.length), null);
  terminal.dispose();
}

// 6. Incremental search scan: streamed rows, trims, caps, guarded rewrites, viewport scrolls
{
  const regex = buildSearchRegex("hit", { caseSensitive: true, isRegex: false }).regex;
  assert.ok(regex);
  const write = (terminal, data) => new Promise(done => terminal.write(data, done));

  const runScenario = async ({
    chunks,
    rows = 5,
    maxMatches = 100,
    autoFullScanMaxRows,
    fullScanAt = [],
    deferredAt = [],
  }) => {
    const terminal = new Terminal({ cols: 30, rows, scrollback: 3, allowProposedApi: true });
    const cursorRow = () => {
      const buffer = terminal.buffer.active;
      return Math.max(0, Math.min(buffer.length - 1, buffer.baseY + buffer.cursorY));
    };
    let state = null;
    let marker = null;
    let scrollMarker = null;
    const stats = { trims: 0, fullRescans: 0, fullRescanAt: [], deferred: 0, sawTruncated: false };
    const placeMarkers = () => {
      marker?.dispose();
      scrollMarker?.dispose();
      const cursor = cursorRow();
      marker = terminal.registerMarker(state.anchorRow - cursor);
      scrollMarker = state.scrollAnchorRow >= 0
        ? terminal.registerMarker(state.scrollAnchorRow - cursor)
        : null;
    };
    const publish = (outcome) => {
      assert.equal(outcome.kind, "updated");
      state = outcome.state;
      placeMarkers();
      if (state.truncated) stats.sawTruncated = true;
      if (outcome.fullRescan) stats.fullRescans += 1;
      return outcome;
    };
    publish(refreshSearchScan(null, terminal.buffer.active, regex, { maxMatches }));
    stats.fullRescans = 0;

    for (const [index, chunk] of chunks.entries()) {
      await write(terminal, chunk);
      if (marker && !marker.isDisposed && marker.line < state.anchorRow) stats.trims += 1;
      const baseOptions = {
        maxMatches,
        watermarkRow: marker && !marker.isDisposed ? marker.line : -1,
        scrollMarkerRow: scrollMarker && !scrollMarker.isDisposed ? scrollMarker.line : -1,
        ...(autoFullScanMaxRows !== undefined ? { autoFullScanMaxRows } : {}),
      };
      const fresh = scanSearchBuffer(terminal.buffer.active, regex, { maxMatches });
      if (deferredAt.includes(index)) {
        const deferred = refreshSearchScan(state, terminal.buffer.active, regex, baseOptions);
        assert.equal(deferred.kind, "deferred", `step ${index} should defer the expensive full rescan`);
        stats.deferred += 1;
        // The explicit refresh affordance always recovers a fresh, complete scan.
        publish(refreshSearchScan(state, terminal.buffer.active, regex, { ...baseOptions, fullScan: true }));
        stats.fullRescanAt.push(index);
        assert.deepEqual(state, fresh);
        continue;
      }
      const options = fullScanAt.includes(index) ? { ...baseOptions, fullScan: true } : baseOptions;
      const outcome = refreshSearchScan(state, terminal.buffer.active, regex, options);
      assert.equal(outcome.kind, "updated", `step ${index} should refresh`);
      assert.deepEqual(outcome.state, fresh, `step ${index} incremental state must equal a full scan`);
      publish(outcome);
      if (outcome.fullRescan) stats.fullRescanAt.push(index);
    }
    terminal.dispose();
    return stats;
  };

  const appendChunks = [
    "hit0\r\nhit1\r\n",
    "hit2\r\nhit3\r\n",
    "hit4\r\nhit5\r\nhit6\r\n",
    "hit7\r\n",
    "more\r\nhit8\r\n",
  ];

  const streamed = await runScenario({ chunks: appendChunks });
  assert.ok(streamed.trims > 0, "scenario must exercise scrollback trimming");
  assert.equal(streamed.fullRescans, 0, "streamed appends must not rescan the whole scrollback");
  assert.equal(streamed.sawTruncated, false);

  const capped = await runScenario({ chunks: appendChunks, maxMatches: 2 });
  assert.ok(capped.trims > 0);
  assert.equal(capped.fullRescans, 0);
  assert.equal(capped.sawTruncated, true, "the match cap must report truncation");

  // A cursor-addressed rewrite above the anchor invalidates the tail-only assumption.
  const rewriteChunks = ["hit0\r\nhit1\r\nhit2\r\nhit3\r\n", "\x1b[3A\x1b[2Kzzz\r\n", "hit4\r\n", "hit5\r\nhit6\r\n"];
  const rewrote = await runScenario({ chunks: rewriteChunks });
  assert.ok(rewrote.fullRescanAt.includes(1), "a cursor rewrite above the anchor must trigger a full rescan");

  // Regression from review: ESC 7 / move up / rewrite / ESC 8 restores the cursor, so
  // xterm's onCursorMove never fires. The guard fingerprints above the anchor must catch it.
  const restoredRewrite = await runScenario({
    chunks: ["hit0\r\nhit1\r\nhit2\r\nhit3\r\n", "\x1b7\x1b[3A\x1b[2Kzzz\x1b8", "hit4\r\n"],
  });
  assert.ok(
    restoredRewrite.fullRescanAt.includes(1),
    "a cursor-save/restore intra-chunk rewrite must invalidate the anchor guard (no onCursorMove event)",
  );

  // Moving up above the anchor, rewriting, then ending BELOW the anchor fires onCursorMove with
  // the end row, which the previous cursor-min tracking could not see. The guard must catch it.
  const rewriteEndingBelow = await runScenario({
    rows: 6,
    chunks: ["hit0\r\nhit1\r\nhit2\r\n", "\x1b[2A\x1b[2Kzzz\x1b[3B", "hit3\r\n"],
  });
  assert.ok(
    rewriteEndingBelow.fullRescanAt.includes(1),
    "a rewrite that ends below the anchor must still invalidate the anchor guard",
  );

  // Viewport-local scrolls (CSI S) shift only the viewport, not scrollback. Rebase must not be
  // applied to stable scrollback matches: a single-marker scanner drops the row-0 hit here.
  const viewportScrolled = await runScenario({
    chunks: ["hit0\r\n\r\n\r\n\r\n\r\n\r\n\r\nhit7", "\x1b[1S"],
  });
  assert.ok(
    viewportScrolled.fullRescanAt.includes(1),
    "a viewport-local scroll must not rebase scrollback matches",
  );

  // Above the large-buffer threshold an automatic full rescan is deferred instead.
  const deferred = await runScenario({
    chunks: rewriteChunks,
    autoFullScanMaxRows: 2,
    deferredAt: [1],
  });
  assert.equal(deferred.deferred, 1);
  assert.ok(deferred.fullRescans >= 1, "the explicit refresh must run the deferred full scan");
  // A forced query/refresh scan is never deferred even on a "large" buffer.
  const forced = await runScenario({
    chunks: rewriteChunks,
    autoFullScanMaxRows: 2,
    fullScanAt: [1],
  });
  assert.equal(forced.deferred, 0);
  assert.ok(forced.fullRescans >= 1);

  // Alternate-buffer redraws are small but not append-only: they must be fully rescanned.
  {
    const terminal = new Terminal({ cols: 30, rows: 5, scrollback: 3, allowProposedApi: true });
    await write(terminal, "hit0\r\nhit1\r\n");
    const normalState = scanSearchBuffer(terminal.buffer.active, regex, { maxMatches: 100 });
    await write(terminal, "\x1b[?1049h");
    assert.equal(terminal.buffer.active.type, "alternate");
    await write(terminal, "alt hit\r\n");
    const outcome = refreshSearchScan(normalState, terminal.buffer.active, regex, {
      maxMatches: 100,
      watermarkRow: normalState.anchorRow,
      scrollMarkerRow: -1,
    });
    assert.equal(outcome.kind, "updated");
    assert.equal(outcome.fullRescan, true, "alternate-buffer redraws must be fully rescanned");
    assert.deepEqual(outcome.state, scanSearchBuffer(terminal.buffer.active, regex, { maxMatches: 100 }));
    terminal.dispose();
  }
}

// 7. Search refresh scheduling: throttle bounds, resize deferral/coalescing, selection survival
{
  const regex = buildSearchRegex("hit", { caseSensitive: true, isRegex: false }).regex;
  const write = (terminal, data) => new Promise(done => terminal.write(data, done));

  assert.equal(MAX_SEARCH_MATCHES, 5000);
  assert.equal(searchRefreshDelayMs(0), SEARCH_REFRESH_MIN_INTERVAL_MS);
  assert.equal(searchRefreshDelayMs(1), SEARCH_REFRESH_MIN_INTERVAL_MS);
  assert.equal(searchRefreshDelayMs(30), 240, "slow scans should back off the next refresh tick");
  assert.equal(searchRefreshDelayMs(10_000), 1000, "backoff must stay bounded");
  assert.equal(searchQueryScanDelayMs(SEARCH_LARGE_BUFFER_ROWS), 0, "small buffers scan immediately");
  assert.equal(searchQueryScanDelayMs(SEARCH_LARGE_BUFFER_ROWS + 1), SEARCH_QUERY_DEBOUNCE_MS);

  // Resize settle delays are always > 0: a resize must never trigger a synchronous full scan,
  // even for the default 10k-row scrollback. Larger scrollbacks wait longer before rescanning.
  assert.equal(searchResizeScanDelayMs(10_000), SEARCH_RESIZE_SETTLE_MS);
  assert.equal(searchResizeScanDelayMs(SEARCH_LARGE_BUFFER_ROWS), SEARCH_RESIZE_SETTLE_MS);
  assert.equal(searchResizeScanDelayMs(30_000), 200);
  assert.ok(
    searchResizeScanDelayMs(100_000) > searchResizeScanDelayMs(20_000),
    "large-buffer resize rescans settle longer",
  );
  assert.ok(searchResizeScanDelayMs(1_000_000) <= SEARCH_RESIZE_MAX_SETTLE_MS, "resize settle stays bounded");
  assert.ok(SEARCH_RESIZE_SETTLE_MS > 0);

  // The selected ordinal survives transient result unavailability (reflow/rescan pending),
  // then clamps to the new total once results return.
  assert.equal(reconcileSearchMatchIndex(5, null), 5, "pending reflow must keep the selected ordinal");
  assert.equal(reconcileSearchMatchIndex(5, 42), 5);
  assert.equal(reconcileSearchMatchIndex(50, 42), 42);
  assert.equal(reconcileSearchMatchIndex(5, 0), 1);
  assert.equal(reconcileSearchMatchIndex(0, 42), 1);

  // Deterministic clock so scheduling contracts do not depend on wall-clock timing.
  const createManualClock = () => {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
      setTimer(callback, delayMs) {
        const id = nextId++;
        timers.set(id, { at: now + delayMs, callback });
        return id;
      },
      clearTimer(id) {
        timers.delete(id);
      },
      advance(ms) {
        const target = now + ms;
        for (;;) {
          let next = null;
          for (const [id, timer] of timers) {
            if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
          }
          if (!next) break;
          timers.delete(next.id);
          now = next.timer.at;
          next.timer.callback();
        }
        now = target;
      },
      pending() {
        return timers.size;
      },
    };
  };

  // Writes are throttled; small-buffer query/reset scans stay immediate; resizes are never
  // immediate; explicit refresh cancels pending work; dispose silences later callbacks.
  {
    const clock = createManualClock();
    const calls = [];
    const scheduler = createSearchScanScheduler({
      getBufferRows: () => 1_000,
      scan: forceFull => calls.push(forceFull),
      getRefreshDelayMs: () => 120,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    scheduler.noteWrite();
    scheduler.noteWrite();
    assert.deepEqual(calls, [], "writes are trailing-throttled");
    assert.equal(clock.pending(), 1);
    clock.advance(119);
    assert.deepEqual(calls, []);
    clock.advance(1);
    assert.deepEqual(calls, [false], "write refresh is incremental");
    scheduler.noteInitial();
    assert.deepEqual(calls, [false, true], "small-buffer query scan is immediate");
    scheduler.noteReset();
    assert.deepEqual(calls, [false, true, true], "small-buffer buffer switch/clear scan is immediate");
    scheduler.noteResize();
    assert.equal(calls.length, 3, "resize must not scan synchronously, even on a small buffer");
    scheduler.refreshNow();
    assert.deepEqual(calls, [false, true, true, true], "explicit refresh cancels pending work and scans now");
    assert.equal(clock.pending(), 0);
    scheduler.noteResize();
    scheduler.dispose();
    clock.advance(10_000);
    assert.equal(calls.length, 4, "a disposed scheduler must not scan");
  }

  // Large-buffer query and reset scans are debounced.
  {
    const clock = createManualClock();
    const calls = [];
    const scheduler = createSearchScanScheduler({
      getBufferRows: () => SEARCH_LARGE_BUFFER_ROWS + 1,
      scan: forceFull => calls.push(forceFull),
      getRefreshDelayMs: () => 120,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    scheduler.noteInitial();
    assert.deepEqual(calls, []);
    clock.advance(SEARCH_QUERY_DEBOUNCE_MS);
    assert.deepEqual(calls, [true]);
    scheduler.noteReset();
    clock.advance(SEARCH_QUERY_DEBOUNCE_MS - 1);
    assert.deepEqual(calls, [true]);
    clock.advance(1);
    assert.deepEqual(calls, [true, true]);
    scheduler.dispose();
  }

  // A default 10k-row buffer must not be full-scanned synchronously by a resize; resize events
  // coalesce, writes during reflow fold into the pending scan, and one full rescan runs after
  // the drag settles.
  {
    const terminal = new Terminal({ cols: 120, rows: 40, scrollback: 10_000, allowProposedApi: true });
    await write(terminal, Array.from({ length: 10_000 }, (_, i) => `row ${i} hit`).join("\r\n") + "\r\n");
    assert.equal(terminal.buffer.active.length, 10_001);
    const fullScanRegex = buildSearchRegex("no-such-token", { caseSensitive: true, isRegex: false }).regex;
    const clock = createManualClock();
    const scans = [];
    let scanState = null;
    const scheduler = createSearchScanScheduler({
      getBufferRows: () => terminal.buffer.active.length,
      scan: forceFull => {
        scans.push(forceFull);
        const outcome = refreshSearchScan(scanState, terminal.buffer.active, fullScanRegex, {
          maxMatches: 100,
          fullScan: forceFull,
        });
        if (outcome.kind === "updated") scanState = outcome.state;
      },
      getRefreshDelayMs: () => searchRefreshDelayMs(0),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    scheduler.noteInitial();
    assert.deepEqual(scans, [true], "initial scan for the 10k buffer");
    // SearchBar invalidates scan state on resize, then asks the scheduler to rescan.
    scanState = null;
    scheduler.noteResize();
    assert.deepEqual(scans, [true], "resize must not full-scan a default 10k buffer synchronously");
    scheduler.noteResize();
    scheduler.noteWrite();
    assert.equal(clock.pending(), 1, "resize events coalesce and pending writes are folded in");
    clock.advance(searchResizeScanDelayMs(10_001) - 1);
    assert.deepEqual(scans, [true], "the full rescan waits for the resize to settle");
    clock.advance(1);
    assert.deepEqual(scans, [true, true], "exactly one full rescan after the drag settles");
    assert.deepEqual(
      scanState,
      scanSearchBuffer(terminal.buffer.active, fullScanRegex, { maxMatches: 100 }),
      "post-resize scan matches a fresh full scan of the 10k buffer",
    );
    scheduler.dispose();
    terminal.dispose();
  }

  // Selected ordinal survives a reflow-triggered rescan: results are cleared while reflowing
  // (the clamp effect passes null), then the same ordinal is valid again in the new result set.
  {
    const terminal = new Terminal({ cols: 24, rows: 5, scrollback: 100, allowProposedApi: true });
    await write(terminal, Array.from({ length: 12 }, (_, i) => `hit-padding-${i}`).join("\r\n") + "\r\n");
    const before = scanSearchBuffer(terminal.buffer.active, regex, { maxMatches: 100 });
    const selected = 5;
    assert.ok(before.matches.length >= selected);
    terminal.resize(10, 5);
    await new Promise(done => setTimeout(done, 0));
    const after = scanSearchBuffer(terminal.buffer.active, regex, { maxMatches: 100 });
    assert.ok(after.matches.length >= selected, "reflowed buffer keeps the selected ordinal available");
    const pending = reconcileSearchMatchIndex(selected, null);
    assert.equal(pending, selected, "clearing results during reflow must not reset the selection to 1");
    const restored = reconcileSearchMatchIndex(pending, after.matches.length);
    assert.equal(restored, selected, "the same match ordinal is selected after the resize rescan");
    assert.ok(after.matches[restored - 1], "the reconciled ordinal exists in the new result set");
    terminal.dispose();
  }
}

// 8. Broadcast Input writes reuse the canonical per-session TX queue
{
  const sessionCtx = readFileSync(resolve(root, "src", "context", "SessionContext.tsx"), "utf8");
  assert.match(sessionCtx, /const enqueueSessionWrite = useCallback/, "SessionContext must own one per-session TX queue");
  const sendDataStart = sessionCtx.indexOf("const sendData = useCallback");
  const sendToTargetStart = sessionCtx.indexOf("const sendToTarget = useCallback");
  assert.ok(sendDataStart >= 0 && sendToTargetStart > sendDataStart, "both send paths must exist in SessionContext");
  assert.match(
    sessionCtx.slice(sendDataStart, sendToTargetStart),
    /enqueueSessionWrite\(sessionId, async/,
    "terminal/editor sends must use the shared per-session queue",
  );
  assert.match(
    sessionCtx.slice(sendToTargetStart, sendToTargetStart + 1600),
    /enqueueSessionWrite\(sessionId, async/,
    "target sends must use the same per-session queue as terminal sends",
  );
  const broadcastCtx = readFileSync(resolve(root, "src", "context", "BroadcastContext.tsx"), "utf8");
  assert.match(broadcastCtx, /await sendToTarget\(id, payload\)/, "broadcast dispatch must send through the canonical queue");
  assert.doesNotMatch(broadcastCtx, /createOrderedBroadcastSender|sendBroadcastTarget/, "broadcast must not keep a parallel TX queue");
  assert.doesNotMatch(
    readFileSync(resolve(root, "src", "core", "broadcast-input.ts"), "utf8"),
    /createOrderedBroadcastSender/,
    "the retired broadcast-only queue helper must not remain",
  );
}

// 9. Topbar popover focus traps must yield to an open modal
{
  for (const file of ["BroadcastControl.tsx", "CaptureControl.tsx"]) {
    const source = readFileSync(resolve(root, "src", "components", "Layout", file), "utf8");
    assert.match(source, /modalDialogSelector/, `${file} must detect a modal above the popover`);
    assert.match(
      source,
      /if \(document\.querySelector\(modalDialogSelector\)\) return;/,
      `${file} must not compete with a modal's focus trap`,
    );
  }
}

// 10. Source wiring checks: lossless decoration engine + Serial control panel
{
  const serialPlugin = readFileSync(resolve(root, "src", "plugins", "serial", "index.ts"), "utf8");
  assert.match(serialPlugin, /serial-control-lines/);
  const controlPanel = readFileSync(resolve(root, "src", "plugins", "serial", "SerialControlPanel.tsx"), "utf8");
  assert.match(controlPanel, /rtsLockedByFlowControl/);
  assert.match(controlPanel, /defaultExpanded=\{false\}/);
  const broadcastCtx = readFileSync(resolve(root, "src", "context", "BroadcastContext.tsx"), "utf8");
  assert.doesNotMatch(broadcastCtx, /set_config|localStorage/, "Broadcast state must remain in-memory and never persist across restarts");

  // SearchBar must refresh live via the incremental scanner, never by rebuilding all matches
  // from a buffer-version tick, and must keep an explicit refresh path for deferred scans.
  const searchBar = readFileSync(resolve(root, "src", "components", "Terminal", "SearchBar.tsx"), "utf8");
  assert.match(searchBar, /refreshSearchScan\(/);
  assert.match(searchBar, /createSearchScanScheduler\(/);
  assert.match(searchBar, /onWriteParsed\(\(\) => \{ cancelVerification\(\); scheduler\.noteWrite\(\); \}\)/);
  assert.doesNotMatch(searchBar, /bufferVersion/, "SearchBar must not rescan every row on a version tick");
  assert.doesNotMatch(
    searchBar,
    /onCursorMove/,
    "onCursorMove is not a reliable invalidation signal for intra-chunk rewrites",
  );
  assert.match(
    searchBar,
    /terminal\.onResize\(\(\) => invalidateAndSchedule\("resize"\)\)/,
    "resize must go through the debounced invalidation path",
  );
  assert.match(searchBar, /scheduler\.noteResize\(\)/, "resize rescans must be coalesced and deferred");
  assert.match(searchBar, /scrollMarkerRow/, "the scrollback marker must be passed to the scanner");
  assert.match(
    searchBar,
    /reconcileSearchMatchIndex\(prev, resultsCurrent \? totalMatches : null\)/,
    "the selected match ordinal must survive transient reflow",
  );
  assert.match(searchBar, /searchRefreshDelayMs\(/, "streaming refresh must stay throttled/adaptive");
  assert.match(searchBar, /search-refresh-btn/, "deferred large-buffer refreshes need an explicit affordance");
  assert.match(
    searchBar,
    /terminal\.select\(currentCol, absoluteLine, currentLength\)/,
    "search selection must use the cell-column match coordinates",
  );

  // Highlight decorations must map translated-text offsets to cell columns via the shared helpers.
  const highlightsHook = readFileSync(
    resolve(root, "src", "components", "Terminal", "useTerminalHighlights.ts"),
    "utf8",
  );
  assert.match(highlightsHook, /buildCellSpans\(line, text\.length\)/);
  assert.match(highlightsHook, /textRangeToCellRange\(cellSpans, match\.textStart/);
  assert.match(highlightsHook, /x: range\.col/);
  assert.match(highlightsHook, /width: range\.width/);
}

console.log("daily-driver contracts: Regex search, cell-accurate Highlights/Search, guarded incremental scan, resize-deferred scheduling, unified ordered Session writes, and Serial control panel passed.");
