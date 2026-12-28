#!/usr/bin/env node
/**
 * Evidence Session Capture & Read-Only Replay contract tests.
 *
 * Verifies pure timeline stepping/navigation/filtering, incremental terminal history,
 * instant-playback batching, base64/hex/text decoding, protocol-inspector payload
 * projection, the 800x600 stacked-layout budget, and ensures CaptureReplayOverlay
 * reuses TerminalSurface in strictly read-only mode without bypassing Rust-owned
 * file dialogs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_REPLAY_STEP_DELAY_MS,
  REPLAY_FILTER_KINDS,
  appendReplayPage,
  buildProtocolInspectPayload,
  bytesToHexPreview,
  bytesToTextPreview,
  clampReplayCursor,
  collectReplayChunksFromPages,
  collectReplayChunksRange,
  computePlaybackDelayMs,
  decodeBase64Bytes,
  formatCaptureBytes,
  formatRelativeOffsetNs,
  locateReplayEventIndex,
  nextReplayPlaybackAction,
  nextReplayWindowOffset,
  planReplayTerminalSync,
  previousReplayWindowOffset,
  replayWindowOffsetForSeq,
  resolveReplayCursorPlacement,
  resolveReplayKindFilter,
} from "../src/core/evidence-capture.ts";
import { RUNTIME_GUARD_ACTIVITY_KINDS } from "../src/core/runtime-guard.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Formatting helpers
assert.equal(formatRelativeOffsetNs(0), "+0.000s");
assert.equal(formatRelativeOffsetNs(-500), "+0.000s");
assert.equal(formatRelativeOffsetNs(1_250_000_000), "+1.250s");
assert.equal(formatRelativeOffsetNs(65_400_000_000), "+1m 05.4s");

assert.equal(formatCaptureBytes(0), "0 B");
assert.equal(formatCaptureBytes(512), "512 B");
assert.equal(formatCaptureBytes(2048), "2.0 KB");
assert.equal(formatCaptureBytes(5 * 1024 * 1024), "5.00 MB");

// 2. Base64 & hex/text preview
const helloB64 = Buffer.from("AT+CGMI\r\n", "utf8").toString("base64");
const helloBytes = decodeBase64Bytes(helloB64);
assert.equal(helloBytes.length, 9);
assert.equal(bytesToTextPreview(helloBytes), "AT+CGMI\\r\\n");
assert.equal(bytesToHexPreview(helloBytes, 4), "41 54 2B 43 …");
assert.equal(
  Buffer.from(decodeBase64Bytes(helloB64, 4)).toString("utf8"),
  "AT+C",
  "table previews must decode only the requested Base64 prefix",
);
assert.equal(decodeBase64Bytes(helloB64, 4).length, 4);
assert.equal(decodeBase64Bytes(helloB64, 999).length, helloBytes.length);
const longPreviewB64 = Buffer.from("A".repeat(200), "utf8").toString("base64");
assert.ok(
  bytesToHexPreview(decodeBase64Bytes(longPreviewB64, 49), 48).endsWith("…"),
  "prefix-decoded hex previews must still mark truncation with an ellipsis",
);
assert.ok(
  bytesToTextPreview(decodeBase64Bytes(longPreviewB64, 111), 110).endsWith("…"),
  "prefix-decoded text previews must still mark truncation with an ellipsis",
);
const cjkPreviewB64 = Buffer.from("温".repeat(80), "utf8").toString("base64");
const cjkPreviewBytes = decodeBase64Bytes(cjkPreviewB64, 112);
const cjkPreview = bytesToTextPreview(cjkPreviewBytes, 110, cjkPreviewBytes.length > 111);
assert.ok(
  cjkPreview.endsWith("…"),
  "multi-byte text previews must report truncation even when the prefix has fewer than maxChars characters",
);
assert.doesNotMatch(
  cjkPreview,
  /\uFFFD/,
  "the preview must trim an incomplete UTF-8 sequence at the decoded-byte boundary",
);
const cjkExactBytes = decodeBase64Bytes(Buffer.from("温".repeat(37), "utf8").toString("base64"), 112);
assert.equal(cjkExactBytes.length, 111);
assert.ok(
  !bytesToTextPreview(cjkExactBytes, 110, cjkExactBytes.length > 111).includes("…"),
  "a complete multi-byte payload that fits the preview must not be marked truncated",
);

// 3. Playback speed & bounded delay clamping
assert.equal(computePlaybackDelayMs(1_000_000, 2_000_000, "instant"), 0);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 1), 500);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 2), 250);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 0.5), 1000);
assert.equal(
  computePlaybackDelayMs(0, 120_000_000_000, 1),
  MAX_REPLAY_STEP_DELAY_MS,
  "long idle gaps must clamp to MAX_REPLAY_STEP_DELAY_MS",
);

// 4. Cursor clamping & range collection (RX-only vs RX+TX)
assert.equal(clampReplayCursor(-5, 10), -1);
assert.equal(clampReplayCursor(25, 10), 9);
assert.equal(clampReplayCursor(0, 0), -1);

const sampleEvents = [
  { seq: 1, kind: "rx", wallNs: 1, monoNs: 10, payloadB64: Buffer.from("RX1").toString("base64") },
  { seq: 2, kind: "tx", wallNs: 2, monoNs: 20, payloadB64: Buffer.from("TX1").toString("base64") },
  { seq: 3, kind: "marker", wallNs: 3, monoNs: 30, label: "boot" },
  { seq: 4, kind: "rx", wallNs: 4, monoNs: 40, payloadB64: Buffer.from("RX2").toString("base64") },
];
const rxOnly = collectReplayChunksRange(sampleEvents, -1, 3, false);
assert.equal(rxOnly.length, 2);
assert.equal(Buffer.from(rxOnly[0]).toString("utf8"), "RX1");
assert.equal(Buffer.from(rxOnly[1]).toString("utf8"), "RX2");

const rxAndTx = collectReplayChunksRange(sampleEvents, -1, 3, true);
assert.equal(rxAndTx.length, 3);
assert.equal(Buffer.from(rxAndTx[1]).toString("utf8"), "TX1");

// Incremental advance (from index 1 to 3) only collects index 2..=3.
const incremental = collectReplayChunksRange(sampleEvents, 1, 3, true);
assert.equal(incremental.length, 1);
assert.equal(Buffer.from(incremental[0]).toString("utf8"), "RX2");

// 4a. Filter semantics: END is a first-class kind and survives every partial filter
assert.deepEqual(
  [...REPLAY_FILTER_KINDS].sort(),
  ["control", "end", "gap", "marker", "rx", "tx"],
  "filter chips must cover every replay event kind, including END",
);
assert.equal(
  resolveReplayKindFilter(new Set(REPLAY_FILTER_KINDS)),
  null,
  "all filter chips selected must omit the backend kinds filter",
);
const filterWithoutRx = resolveReplayKindFilter(
  new Set(REPLAY_FILTER_KINDS.filter(kind => kind !== "rx")),
);
assert.deepEqual(
  filterWithoutRx,
  ["tx", "gap", "marker", "control", "end"],
  "deselecting one chip must keep END rows in the kind filter",
);
assert.deepEqual(
  resolveReplayKindFilter(new Set(["end"])),
  ["end"],
  "an explicit END-only filter must remain expressible",
);

// 4b. Navigation resolves against the loaded window and lands on exact seqs
const windowEvents = [
  { seq: 11, kind: "rx", wallNs: 0, monoNs: 0 },
  { seq: 13, kind: "marker", wallNs: 0, monoNs: 0 },
  { seq: 14, kind: "end", wallNs: 0, monoNs: 0 },
];
assert.equal(resolveReplayCursorPlacement({ kind: "start" }, windowEvents), -1);
assert.equal(resolveReplayCursorPlacement({ kind: "end" }, windowEvents), 2);
assert.equal(resolveReplayCursorPlacement({ kind: "first" }, windowEvents), 0);
assert.equal(resolveReplayCursorPlacement({ kind: "index", index: 99 }, windowEvents), 2);
assert.equal(resolveReplayCursorPlacement({ kind: "index", index: -4 }, windowEvents), 0);
assert.equal(resolveReplayCursorPlacement({ kind: "seq", seq: 13 }, windowEvents), 1);
assert.equal(resolveReplayCursorPlacement({ kind: "seq", seq: 12 }, windowEvents), -1);
assert.equal(resolveReplayCursorPlacement({ kind: "end" }, []), -1);

assert.equal(
  nextReplayWindowOffset(0, 2000, 4500),
  2000,
  "the next window starts after the loaded window's event count",
);
assert.equal(nextReplayWindowOffset(4000, 500, 4500), null, "the final partial window has no next window");
assert.equal(
  nextReplayWindowOffset(2000, 500, 2500),
  null,
  "a loaded window that reaches the archive end has no next window",
);
assert.equal(nextReplayWindowOffset(1000, 500, 2600), 1500);
assert.equal(nextReplayWindowOffset(0, 0, 10), null);
assert.equal(previousReplayWindowOffset(4000, 2000), 2000);
assert.equal(previousReplayWindowOffset(0, 2000), 0);

assert.equal(replayWindowOffsetForSeq(1, 2000, 4500), 0);
assert.equal(replayWindowOffsetForSeq(2000, 2000, 4500), 0);
assert.equal(replayWindowOffsetForSeq(2001, 2000, 4500), 2000);
assert.equal(replayWindowOffsetForSeq(4501, 2000, 4500), 4000);

// Corrupt-line skipping leaves gaps in stored seq values (1, 2, 4, 7, 9). Jumping to seq 7
// must locate index 3 exactly instead of trusting the 1-based estimate.
const driftedSeqs = [1, 2, 4, 7, 9];
const probeIndexes = [];
const locatedDriftedIndex = await locateReplayEventIndex(driftedSeqs.length, 7, async index => {
  probeIndexes.push(index);
  return driftedSeqs[index] ?? null;
});
assert.equal(locatedDriftedIndex, 3, "seq jumps must land on the exact event after skipped corrupt lines");
assert.ok(probeIndexes.length <= 3, "exact seq lookup must use binary search, not a linear scan");
assert.equal(
  await locateReplayEventIndex(driftedSeqs.length, 4, async index => driftedSeqs[index] ?? null),
  2,
);
assert.equal(
  await locateReplayEventIndex(driftedSeqs.length, 3, async index => driftedSeqs[index] ?? null),
  -1,
  "a missing seq must resolve to -1 instead of a neighbouring event",
);
assert.equal(await locateReplayEventIndex(0, 1, async () => null), -1);

// Regression: size-limit truncation and skipped corrupt lines can leave seq values above
// totalEvents (for example END at seq = totalEvents + 1). Seq jump targets must clamp into
// the last window that actually exists, otherwise requestWindow rejects the estimate before
// the loader's exact-index resolver can run and the jump silently does nothing.
assert.equal(
  replayWindowOffsetForSeq(4001, 2000, 4000),
  2000,
  "END with seq = totalEvents + 1 must resolve to the final loadable window",
);
assert.equal(
  replayWindowOffsetForSeq(6501, 2000, 4500),
  4000,
  "large seq gaps must clamp to the last loadable window",
);
assert.equal(
  replayWindowOffsetForSeq(2001, 2000, 2000),
  0,
  "a single-window archive must still resolve a gapped seq to window 0",
);
for (const [seq, totalEvents] of [[4001, 4000], [6501, 4500], [2001, 2000], [99999, 1]]) {
  const offset = replayWindowOffsetForSeq(seq, 2000, totalEvents);
  assert.ok(
    offset >= 0 && offset < totalEvents,
    `seq jump offset for seq ${seq} in ${totalEvents} events must be a loadable page offset`,
  );
}

// Truncated final window: 4000 written events across two windows; the truncated record
// consumed seq 4000 and END was written at index 3999 with seq 4001.
const truncatedEvents = Array.from({ length: 4000 }, (_, index) => ({
  seq: index === 3999 ? 4001 : index + 1,
  kind: index === 3999 ? "end" : "rx",
  wallNs: index,
  monoNs: index,
}));
const truncatedEndSeq = 4001;
const truncatedJumpOffset = replayWindowOffsetForSeq(
  truncatedEndSeq,
  2000,
  truncatedEvents.length,
);
assert.equal(truncatedJumpOffset, 2000, "truncated END jump must load the final window");
const truncatedFinalWindow = truncatedEvents.slice(truncatedJumpOffset, truncatedJumpOffset + 2000);
assert.equal(
  resolveReplayCursorPlacement({ kind: "seq", seq: truncatedEndSeq }, truncatedFinalWindow),
  1999,
  "the END jump must land on the final event of the loaded window",
);
assert.equal(truncatedJumpOffset + 1999, truncatedEvents.length - 1);

// Heavily gapped archive: 4500 written events where seq jumps from 2500 to 6001. Clamping
// lands in the final window, which does not contain the target; the loader must still
// binary-search the exact index and reload the window that actually contains it.
const gappedFinalSeqs = Array.from(
  { length: 4500 },
  (_, index) => (index < 2500 ? index + 1 : index + 3501),
);
const gappedJumpSeq = gappedFinalSeqs[2500];
assert.equal(gappedJumpSeq, 6001);
const gappedJumpOffset = replayWindowOffsetForSeq(gappedJumpSeq, 2000, gappedFinalSeqs.length);
assert.equal(gappedJumpOffset, 4000, "gapped seq jump must clamp to the final valid window");
assert.ok(
  !gappedFinalSeqs.slice(gappedJumpOffset, gappedJumpOffset + 2000).includes(gappedJumpSeq),
  "the clamped window may not contain a heavily gapped target",
);
const gappedExactIndex = await locateReplayEventIndex(
  gappedFinalSeqs.length,
  gappedJumpSeq,
  async index => gappedFinalSeqs[index] ?? null,
);
assert.equal(gappedExactIndex, 2500, "the loader fallback must find the exact gapped seq index");
assert.equal(
  Math.floor(gappedExactIndex / 2000) * 2000,
  2000,
  "the loader fallback must reload the window that actually contains the target",
);

// 4c. Incremental terminal sync: appending a window only decodes the newly reached tail.
const decodeChunkTexts = chunks => chunks.map(chunk => Buffer.from(chunk).toString("utf8"));
const historyEvent = (seq, kind, text) => ({
  seq,
  kind,
  wallNs: seq,
  monoNs: seq * 10,
  ...(text ? { payloadB64: Buffer.from(text, "utf8").toString("base64") } : {}),
});
const historyPage0 = {
  offset: 0,
  events: [
    historyEvent(1, "rx", "A"),
    historyEvent(2, "tx", "T"),
    historyEvent(3, "rx", "B"),
  ],
};
const historyPage1 = {
  offset: 3,
  events: [historyEvent(4, "rx", "C"), historyEvent(5, "rx", "D")],
};
const appendedHistory = [historyPage0, historyPage1];
const firstRendered = { pages: [historyPage0], cursor: 2, includeTx: true };

const appendPlan = planReplayTerminalSync({
  previous: firstRendered,
  next: { pages: appendedHistory, cursor: 3, includeTx: true },
  appendedFromPages: 1,
});
assert.deepEqual(
  appendPlan,
  { mode: "incremental", fromExclusive: 2, toInclusive: 3 },
  "appending the next window must continue incrementally from the rendered cursor",
);
assert.deepEqual(
  decodeChunkTexts(
    collectReplayChunksFromPages(appendedHistory, appendPlan.fromExclusive, appendPlan.toInclusive, true),
  ),
  ["C"],
  "appending a window must not re-decode the already rendered prefix",
);

const sameHistoryAdvance = planReplayTerminalSync({
  previous: { pages: appendedHistory, cursor: 3, includeTx: true },
  next: { pages: appendedHistory, cursor: 4, includeTx: true },
  appendedFromPages: 1,
});
assert.deepEqual(sameHistoryAdvance, { mode: "incremental", fromExclusive: 3, toInclusive: 4 });
assert.deepEqual(
  decodeChunkTexts(
    collectReplayChunksFromPages(appendedHistory, sameHistoryAdvance.fromExclusive, sameHistoryAdvance.toInclusive, true),
  ),
  ["D"],
);
assert.deepEqual(
  decodeChunkTexts(collectReplayChunksFromPages(appendedHistory, 1, 3, true)),
  ["B", "C"],
  "incremental range collection must continue across page boundaries in archive order",
);
assert.deepEqual(
  planReplayTerminalSync({
    previous: null,
    next: { pages: [historyPage0], cursor: 2, includeTx: true },
    appendedFromPages: null,
  }),
  { mode: "rebuild", fromExclusive: -1, toInclusive: 2 },
  "the first render always rebuilds explicitly from a clear",
);

assert.deepEqual(
  planReplayTerminalSync({
    previous: { pages: appendedHistory, cursor: 4, includeTx: true },
    next: { pages: appendedHistory, cursor: 4, includeTx: true },
    appendedFromPages: 1,
  }),
  { mode: "incremental", fromExclusive: 4, toInclusive: 4 },
  "an unchanged cursor performs no terminal writes",
);
assert.equal(
  planReplayTerminalSync({
    previous: { pages: appendedHistory, cursor: 4, includeTx: true },
    next: { pages: appendedHistory, cursor: 1, includeTx: true },
    appendedFromPages: 1,
  }).mode,
  "rebuild",
  "moving the cursor backwards requires a clear + rebuild",
);
assert.equal(
  planReplayTerminalSync({
    previous: { pages: appendedHistory, cursor: 4, includeTx: true },
    next: { pages: appendedHistory, cursor: 4, includeTx: false },
    appendedFromPages: 1,
  }).mode,
  "rebuild",
  "toggling TX inclusion requires a full rebuild",
);
assert.equal(
  planReplayTerminalSync({
    previous: firstRendered,
    next: { pages: appendedHistory, cursor: 3, includeTx: true },
    appendedFromPages: 2,
  }).mode,
  "rebuild",
  "an append that does not match the previously rendered pages must not be treated as incremental",
);
assert.equal(
  planReplayTerminalSync({
    previous: firstRendered,
    next: {
      pages: [historyPage0, { offset: 5, events: historyPage1.events }],
      cursor: 3,
      includeTx: true,
    },
    appendedFromPages: 1,
  }).mode,
  "rebuild",
  "non-contiguous appended pages must not be treated as incremental",
);
assert.equal(
  planReplayTerminalSync({
    previous: { pages: appendedHistory, cursor: 4, includeTx: true },
    next: { pages: appendedHistory, cursor: 4, includeTx: true },
    appendedFromPages: 1,
    forceReset: true,
  }).mode,
  "rebuild",
  "an explicit terminal attachment reset must rebuild",
);

const replacementPlan = planReplayTerminalSync({
  previous: { pages: appendedHistory, cursor: 4, includeTx: true },
  next: { pages: [historyPage1], cursor: 4, includeTx: true },
  appendedFromPages: null,
});
assert.deepEqual(replacementPlan, { mode: "rebuild", fromExclusive: -1, toInclusive: 4 });
assert.deepEqual(
  decodeChunkTexts(
    collectReplayChunksFromPages([historyPage1], replacementPlan.fromExclusive, replacementPlan.toInclusive, true),
  ),
  ["C", "D"],
  "replacing the window rebuilds only the bounded loaded window",
);
assert.deepEqual(
  decodeChunkTexts(collectReplayChunksFromPages(appendedHistory, -1, 4, false)),
  ["A", "B", "C", "D"],
  "rebuilding respects TX exclusion and page offsets",
);
assert.deepEqual(
  decodeChunkTexts(collectReplayChunksFromPages([{ offset: 100, events: historyPage1.events }], -1, 100, false)),
  ["C"],
  "page-relative collection must handle a history that starts at a later window offset",
);

// 4d. Instant playback batches the loaded window instead of one timer per event.
assert.equal(
  nextReplayPlaybackAction({ speed: "instant", cursorIndex: 10, windowLength: 2000, hasNextWindow: true }),
  "batch-end",
  "instant playback must advance the whole loaded window in one update",
);
assert.equal(
  nextReplayPlaybackAction({ speed: "instant", cursorIndex: 1999, windowLength: 2000, hasNextWindow: true }),
  "advance-window",
);
assert.equal(
  nextReplayPlaybackAction({ speed: 2, cursorIndex: 1999, windowLength: 2000, hasNextWindow: true }),
  "advance-window",
  "timed playback keeps auto-advancing to the next window at the end of a loaded window",
);
assert.equal(
  nextReplayPlaybackAction({ speed: "instant", cursorIndex: 1999, windowLength: 2000, hasNextWindow: false }),
  "done",
);
assert.equal(
  nextReplayPlaybackAction({ speed: 1, cursorIndex: 10, windowLength: 2000, hasNextWindow: true }),
  "wait",
  "timed playback still schedules per-event delays",
);
assert.equal(
  nextReplayPlaybackAction({ speed: 5, cursorIndex: -1, windowLength: 2000, hasNextWindow: false }),
  "wait",
);
assert.equal(
  nextReplayPlaybackAction({ speed: "instant", cursorIndex: -1, windowLength: 1, hasNextWindow: false }),
  "batch-end",
);
assert.equal(
  nextReplayPlaybackAction({ speed: "instant", cursorIndex: -1, windowLength: 0, hasNextWindow: true }),
  "done",
);

// 5. Protocol Inspector payload handoff (binary -> HEX, AT/NMEA -> text)
const modbusB64 = Buffer.from([0x01, 0x03, 0x00, 0x00, 0x00, 0x02, 0xc4, 0x0b]).toString("base64");
assert.equal(
  buildProtocolInspectPayload({ seq: 1, kind: "rx", wallNs: 0, monoNs: 0, payloadB64: modbusB64 }),
  "01 03 00 00 00 02 C4 0B",
);
assert.equal(
  buildProtocolInspectPayload({ seq: 2, kind: "tx", wallNs: 0, monoNs: 0, payloadB64: helloB64 }),
  "AT+CGMI",
);
assert.equal(
  buildProtocolInspectPayload({ seq: 3, kind: "marker", wallNs: 0, monoNs: 0, label: "m" }),
  null,
);

// 6. WorkGuard activity kind includes evidence_capture
assert.ok(
  RUNTIME_GUARD_ACTIVITY_KINDS.includes("evidence_capture"),
  "evidence_capture must be registered in RUNTIME_GUARD_ACTIVITY_KINDS",
);

// 7. Architectural contracts: read-only replay surface & no raw path inputs in capture commands
const replaySource = readFileSync(
  path.join(ROOT, "src", "components", "Capture", "CaptureReplayOverlay.tsx"),
  "utf8",
);
assert.match(replaySource, /<TerminalSurface\b/, "CaptureReplayOverlay must reuse TerminalSurface");
assert.match(replaySource, /inputEnabled=\{false\}/, "CaptureReplayOverlay TerminalSurface must stay read-only");
assert.match(replaySource, /tauterm:protocol-inspect/, "CaptureReplayOverlay must support Protocol Inspector handoff");
assert.match(replaySource, /evidence_capture_replay_highlights/, "Replay must load the complete marker/gap index");
assert.match(replaySource, /requestWindow/, "Replay must page across timeline windows instead of stopping at 2000 events");
assert.doesNotMatch(
  replaySource,
  /list\.length >= 24/,
  "marker/gap navigation must not be truncated to the first 24 entries of a window",
);

// 7a. Loaded-window navigation (F3): the loaded window is the source of truth and navigation
// stays blocked while a fetch is in flight.
assert.match(
  replaySource,
  /const nextWindowOffset = nextReplayWindowOffset\(/,
  "auto-advance and Next Window must derive from the loaded window and its event count",
);
assert.match(
  replaySource,
  /previousReplayWindowOffset\(windowOffset, TIMELINE_WINDOW_LIMIT\)/,
  "Prev Window must step back from the loaded window offset",
);
assert.doesNotMatch(
  replaySource,
  /windowOffset \+ TIMELINE_WINDOW_LIMIT/,
  "navigation must not assume a full window ahead of the loaded offset",
);
assert.match(
  replaySource,
  /setWindowOffset\(targetOffset\)/,
  "windowOffset must advance from the loaded page target",
);
const requestWindowMatch = replaySource.match(/const requestWindow = useCallback\(([\s\S]*?)\n  \}, \[/);
assert.ok(requestWindowMatch, "requestWindow must exist");
assert.doesNotMatch(
  requestWindowMatch[1],
  /setWindowOffset\(/,
  "requestWindow must not optimistically update the loaded window offset",
);
assert.match(
  requestWindowMatch[1],
  /loadingRef\.current \|\| timelineLoading/,
  "requestWindow must refuse overlapping loads",
);
assert.match(
  requestWindowMatch[1],
  /setLoadRequest\(/,
  "requestWindow must queue the load instead of mutating windowOffset",
);
assert.ok(
  (replaySource.match(/if \([^)]*loadingRef\.current[^)]*\) return;/g) ?? []).length >= 4,
  "step, scrub, jump, and requestWindow handlers must ignore navigation while loading",
);
assert.match(replaySource, /disabled=\{timelineLoading \|\| !hasPrevWindow\}/, "Prev Window must be disabled while loading");
assert.match(replaySource, /disabled=\{timelineLoading \|\| !hasNextWindow\}/, "Next Window must be disabled while loading");
assert.match(
  replaySource,
  /navigationDisabled=\{timelineLoading\}/,
  "event table row jumps must be disabled while loading",
);
assert.match(
  replaySource,
  /disabled=\{timelineLoading\}\s+className=\{`\$\{styles\.jumpChip\}/,
  "marker/gap jump chips must be disabled while loading",
);
assert.match(replaySource, /locateReplayEventIndex\(/, "cross-window seq jumps must resolve exact indices");
assert.match(replaySource, /reloadSameOffset: true/, "a drifted seq jump must still revisit the estimated window");
assert.match(
  replaySource,
  /replayWindowOffsetForSeq\(\s*seq,\s*TIMELINE_WINDOW_LIMIT,\s*replay\.totalEvents,?\s*\)/,
  "seq jump estimates must be clamped against the archive size before requestWindow",
);

{
  let pages = [];
  for (let i = 0; i < 500; ++i) {
    const next = appendReplayPage(pages, { offset: i, events: [historyPage0.events[0]] });
    assert.ok(next.length <= 4);
    if (i > 0) {
      const plan = planReplayTerminalSync({
        previous: { pages, cursor: i - 1, includeTx: false },
        next: { pages: next, cursor: i, includeTx: false },
        appendedFromPages: pages.length,
      });
      assert.equal(plan.mode, "incremental");
      assert.equal(plan.fromExclusive, i - 1);
    }
    pages = next;
  }
  assert.equal(pages[0].offset, 496);
}

// 7b. Terminal incremental append (F4) and instant batching (F8)
assert.match(replaySource, /planReplayTerminalSync\(/, "terminal sync must plan incremental vs rebuild explicitly");
assert.match(replaySource, /collectReplayChunksFromPages\(/, "terminal history pages must be rendered by range");
assert.match(
  replaySource,
  /appendedFromPages: current\.pages\.length/,
  "appending a window must record its shared page prefix",
);
assert.doesNotMatch(
  replaySource,
  /\.\.\.current\.events/,
  "appending a window must not copy and replay the whole event history",
);
assert.match(replaySource, /nextReplayPlaybackAction\(/, "playback decisions must be centralized and testable");
assert.match(
  replaySource,
  /speed === "instant" \? \{ kind: "end" \} : \{ kind: "start" \}/,
  "instant auto-advance must jump directly to the end of the next window",
);
assert.match(
  replaySource,
  /setCursorIndex\(timelineEvents\.length - 1\)/,
  "instant playback must batch the rest of the loaded window in one cursor update",
);

// 7c. Filter semantics (F7), debounced search (F9), and offline plot freshness (F10)
assert.match(replaySource, /resolveReplayKindFilter\(selectedKinds\)/, "filter chips must resolve through the shared kind filter");
assert.match(replaySource, /const SEARCH_DEBOUNCE_MS = 250;/, "archive search must be debounced");
assert.match(replaySource, /setAppliedSearchQuery\(nextQuery\)/, "only the debounced query may trigger an archive scan");
assert.match(replaySource, /const tableBusy = tableLoading \|\| searchPending;/, "search pending state must be tracked");
assert.match(replaySource, /aria-busy=\{tableBusy\}/, "the table must expose its pending state");
assert.doesNotMatch(replaySource, /query: trimmed/, "raw keystrokes must not reach the backend search");
assert.match(
  replaySource,
  /plotResult\?\.signature === activePlotSignature/,
  "offline plot batches must be matched to the active profile signature",
);
assert.match(
  replaySource,
  /plotFailure\?\.signature === activePlotSignature/,
  "offline plot failures must be matched to the active profile signature",
);
assert.match(
  replaySource,
  /const displayedPlotBatch = currentPlotFailure === null \? currentPlotBatch : null;/,
  "a failed analysis must not display stale curves",
);
assert.match(
  replaySource,
  /setPlotFailure\(\{ signature: activePlotSignature, message \}\)/,
  "analysis failures must be recorded for the active profile",
);
assert.match(
  replaySource,
  /currentPlotFailure \? \(\s*<div className=\{styles\.offlinePlotError\} role="alert">/,
  "an analysis failure must render an inline alert instead of stale curves",
);

// 7d. Stacked layout at the 800x600 minimum window (F5): rows shrink to keep the events footer
// visible, and the split body scrolls when warning/marker rows leave even less height.
const replayCss = readFileSync(
  path.join(ROOT, "src", "components", "Capture", "CaptureReplayOverlay.module.css"),
  "utf8",
);
assert.doesNotMatch(
  replayCss,
  /minmax\(220px,\s*1fr\)/,
  "the stacked body must not force 440px of minimum pane rows at 600px window height",
);
const stackedLayout = replayCss.match(/@media \(max-width: 860px\) \{([\s\S]*?)\n\}/);
assert.ok(stackedLayout, "CaptureReplayOverlay must keep a stacked layout breakpoint");
assert.match(
  stackedLayout[1],
  /grid-template-rows:\s*minmax\(160px,\s*1fr\)\s+minmax\(160px,\s*1fr\)/,
  "stacked rows must shrink to the 160px minimum that still fits the events footer (~155px of chrome)",
);
assert.match(
  stackedLayout[1],
  /overflow-y:\s*auto/,
  "short stacked dialogs must scroll the split body instead of clipping the second pane footer",
);

const rustCommandsSource = readFileSync(
  path.join(ROOT, "src-tauri", "src", "commands", "capture.rs"),
  "utf8",
);
assert.match(rustCommandsSource, /blocking_pick_file/, "Replay open must use Rust native file dialog");
assert.match(rustCommandsSource, /blocking_save_file/, "Capture save/export must use Rust native file dialog");
assert.match(rustCommandsSource, /begin_activity_for/, "Evidence capture must register SessionStore activity lease");
assert.match(rustCommandsSource, /evidence_capture_limits/, "Capture limits must come from a backend command");
assert.match(rustCommandsSource, /evidence_capture_replay_highlights/, "Replay highlights command must be exposed");
assert.match(rustCommandsSource, /capture_unsupported/, "Unsupported plugins must be rejected instead of producing empty captures");

const captureControlSource = readFileSync(
  path.join(ROOT, "src", "components", "Layout", "CaptureControl.tsx"),
  "utf8",
);
assert.match(captureControlSource, /evidence_capture_limits/, "CaptureControl must consume backend capture limits");
assert.match(captureControlSource, /evidence_capture/, "CaptureControl must gate on the manifest evidence_capture capability");
assert.doesNotMatch(captureControlSource, /4096/, "CaptureControl must not advertise the retired 4 GB preset");

const libSource = readFileSync(path.join(ROOT, "src-tauri", "src", "lib.rs"), "utf8");
assert.match(libSource, /commands::capture::evidence_capture_limits/, "evidence_capture_limits must be registered");
assert.match(libSource, /commands::capture::evidence_capture_replay_highlights/, "highlight command must be registered");

const captureBackend = readFileSync(
  path.join(ROOT, "src-tauri", "src", "kernel", "evidence_capture.rs"),
  "utf8",
);
assert.match(captureBackend, /MAX_CAPTURE_MAX_BYTES: u64 = 512 \* 1024 \* 1024/);
assert.match(captureBackend, /MIN_CAPTURE_MAX_BYTES: u64 = 64 \* 1024 \* 1024/);
assert.match(captureBackend, /END_RECORD_RESERVE_BYTES/, "size limit must reserve room for the End record");
assert.match(captureBackend, /side_channel_backpressure/, "side-channel overflow must become an explicit gap");
assert.match(captureBackend, /unreported_gap_counts/, "close must account for undelivered transport gaps");

for (const supported of ["serial", "ssh", "telnet", "network", "local-shell", "rtt"]) {
  const manifest = JSON.parse(readFileSync(
    path.join(ROOT, "src", "plugin-manifests", `${supported}.json`),
    "utf8",
  ));
  assert.ok(manifest.capabilities.includes("evidence_capture"), `${supported} must declare evidence_capture`);
}
for (const unsupported of ["modbus", "trdp", "tftp", "iperf", "ftp"]) {
  const manifest = JSON.parse(readFileSync(
    path.join(ROOT, "src", "plugin-manifests", `${unsupported}.json`),
    "utf8",
  ));
  assert.ok(!manifest.capabilities.includes("evidence_capture"), `${unsupported} must not claim evidence_capture`);
}

console.log("[check:evidence-capture] OK (contract + read-only replay + work-guard checks passed)");
