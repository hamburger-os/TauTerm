// Behavior tests for the frontend diagnostic bridge's technical error formatter.
//
// The bridge writes to the System Log and crash diagnostics; it must keep AppError's stable
// code, params and technical detail readable instead of turning the envelope into
// "[object Object]" (which previously hid terminal.resize / session I/O failures).

import assert from "node:assert/strict";
import { formatDiagnosticError } from "../src/utils/runtimeDiagnostics.ts";

const tests = [];
function test(name, fn) {
  try {
    fn();
    console.log("ok - " + name);
  } catch (error) {
    console.error("not ok - " + name + "\n  " + error.message);
    tests.push(error);
  }
}

test("AppError envelope serializes code and technical detail", () => {
  const text = formatDiagnosticError({
    code: "session_io_unavailable",
    detail: "当前会话没有 I/O 能力",
  });
  assert.equal(text, "session_io_unavailable | 当前会话没有 I/O 能力");
  assert.doesNotMatch(text, /\[object Object\]/);
});

test("AppError envelope keeps params before detail", () => {
  assert.equal(
    formatDiagnosticError({
      code: "transfer_partial_failure",
      params: { failed: "1" },
      detail: "1 of 2 files failed",
    }),
    'transfer_partial_failure | {"failed":"1"} | 1 of 2 files failed',
  );
});

test("AppError envelope without detail or params still yields the code", () => {
  assert.equal(formatDiagnosticError({ code: "transfer_cancelled" }), "transfer_cancelled");
});

test("Error instances keep the existing stack/message behavior", () => {
  const text = formatDiagnosticError(new TypeError("boom"));
  assert.match(text, /TypeError: boom/);
});

test("strings and primitive values are unchanged", () => {
  assert.equal(formatDiagnosticError("plain detail"), "plain detail");
  assert.equal(formatDiagnosticError(42), "42");
});

test("unknown objects become JSON instead of [object Object]", () => {
  assert.equal(formatDiagnosticError({ unexpected: true }), '{"unexpected":true}');
});

test("very long detail is bounded", () => {
  const text = formatDiagnosticError({ code: "session_resize_failed", detail: "x".repeat(10_000) });
  assert.equal(text.length, 4000);
  assert.match(text, /^session_resize_failed \| x+$/);
});

if (tests.length > 0) {
  console.error(`\n${tests.length} runtime diagnostic formatter test(s) failed.`);
  process.exit(1);
}
console.log("\nAll runtime diagnostic formatter checks passed.");
