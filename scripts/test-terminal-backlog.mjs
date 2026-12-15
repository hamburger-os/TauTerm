// Contract tests for the terminal output backlog helpers (src/core/terminal-backlog.ts).
//
// These are the invariants the "terminal froze after sleep/minimise" fix rests on: the pending
// buffer is bounded below xterm's hard write limit, the catch-up flush is sliced without
// corrupting text, and the stall watchdog's allowance grows with the queued backlog.

import assert from "node:assert/strict";
import {
  MAX_FLUSH_SLICE_BYTES,
  MAX_PENDING_TEXT_BYTES,
  PIPELINE_STALL_BASE_MS,
  beginStallWatch,
  backlogMarker,
  chunkBytesForFlush,
  chunkTextForFlush,
  noteStallProgress,
  pipelineStallBudgetMs,
  stallExpired,
  utf8ByteLength,
} from "../src/core/terminal-backlog.ts";

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}`);
    console.error(error);
  }
}

check("pending cap stays below xterm's 50 MB single-write rejection threshold", () => {
  assert.ok(MAX_PENDING_TEXT_BYTES > 0);
  assert.ok(MAX_PENDING_TEXT_BYTES < 50 * 1024 * 1024);
  assert.ok(MAX_FLUSH_SLICE_BYTES <= MAX_PENDING_TEXT_BYTES);
});

check("text slices are bounded and concatenate back to the original", () => {
  const text = "abcdefghij".repeat(1000);
  const slices = chunkTextForFlush(text, 128);
  assert.ok(slices.length > 1);
  for (const slice of slices) assert.ok(slice.length <= 128);
  assert.equal(slices.join(""), text);
});

check("text slices never split a UTF-16 surrogate pair", () => {
  // Put an emoji so that its high surrogate lands exactly on the slice boundary.
  const prefix = "a".repeat(127);
  const text = `${prefix}\u{1F600}tail`;
  const slices = chunkTextForFlush(text, 128);
  assert.equal(slices.join(""), text);
  for (const slice of slices) {
    const last = slice.charCodeAt(slice.length - 1);
    const splitsPair = last >= 0xd800 && last <= 0xdbff;
    assert.equal(splitsPair, false, "slice ends with a lone high surrogate");
  }
});

check("empty text produces no slices", () => {
  assert.deepEqual(chunkTextForFlush(""), []);
});

check("byte slices cover the buffer exactly without copying", () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);
  const slices = chunkBytesForFlush(bytes, 256);
  assert.equal(slices.length, 4);
  let offset = 0;
  for (const slice of slices) {
    assert.ok(slice.length <= 256);
    assert.equal(slice.buffer, bytes.buffer, "slices must be views over the same buffer");
    for (const byte of slice) {
      assert.equal(byte, bytes[offset]);
      offset += 1;
    }
  }
  assert.equal(offset, bytes.length);
});

check("stall budget is the base for idle/small queues", () => {
  assert.equal(pipelineStallBudgetMs(0), PIPELINE_STALL_BASE_MS);
  assert.equal(pipelineStallBudgetMs(-5), PIPELINE_STALL_BASE_MS);
  assert.equal(pipelineStallBudgetMs(Number.NaN), PIPELINE_STALL_BASE_MS);
  assert.equal(pipelineStallBudgetMs(1024), PIPELINE_STALL_BASE_MS);
});

check("stall budget grows with the queued backlog", () => {
  const small = pipelineStallBudgetMs(64 * 1024);
  const large = pipelineStallBudgetMs(8 * 1024 * 1024);
  assert.ok(large > small, "a larger backlog must get at least as much grace");
  // 8 MB at the conservative 256 B/ms bound with a 3x safety margin is ~96 s, not 5 s.
  assert.ok(large >= 90_000, `8 MB backlog budget was ${large} ms`);
});

check("the overflow marker names the dropped byte count", () => {
  assert.match(backlogMarker(4096), /dropped 4096 bytes/);
  assert.ok(backlogMarker(1).startsWith("\r\n[TauTerm]"));
});

check("UTF-8 accounting counts wire bytes, not UTF-16 code units", () => {
  const samples = ["", "abc", "é", "中文", "😀😀", "\ud800", "a\u0301"];
  const encoder = new TextEncoder();
  for (const sample of samples) {
    assert.equal(utf8ByteLength(sample), encoder.encode(sample).length, JSON.stringify(sample));
  }
  assert.equal(utf8ByteLength("中文"), 6);
});

check("a dead pipeline cannot extend its deadline with new arrivals", () => {
  // 1 MB/s arrives for 8 s without a single write callback. The base 5 s allowance must still
  // expire; growing queued bytes alone must not move the deadline (the previous formula did,
  // and at >85 KB/s the watchdog could be starved indefinitely).
  let watch = beginStallWatch(0);
  for (let now = 0; now <= 8_000; now += 250) {
    const arrivedBytes = 8 * 1024 * 1024 * (now / 8_000);
    assert.equal(stallExpired(watch, now), now >= PIPELINE_STALL_BASE_MS, `t=${now}`);
    // Arrivals update the backlog number, not the watch.
    assert.ok(arrivedBytes >= 0);
  }
  watch = noteStallProgress(8_000, 0);
  assert.equal(stallExpired(watch, 13_000), true);
});

check("progress with a large remaining backlog buys exactly one scaled allowance", () => {
  const eightMb = 8 * 1024 * 1024;
  const watch = noteStallProgress(1_000, eightMb);
  assert.ok(watch.budgetMs >= 90_000, `budget ${watch.budgetMs}`);
  assert.equal(stallExpired(watch, 1_000 + watch.budgetMs - 1), false);
  assert.equal(stallExpired(watch, 1_000 + watch.budgetMs), true);
});

if (failures > 0) {
  console.error(`${failures} terminal backlog check(s) failed.`);
  process.exit(1);
}
console.log("terminal backlog checks passed.");
