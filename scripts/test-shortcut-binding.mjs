/**
 * Shortcut binding contract.
 *
 * A shortcut binding is terminal input taken away from the program running in the
 * terminal. The terminal is a full keyboard surface, so a binding without a Ctrl/Alt
 * modifier (`:`, `Up`, `F5`) would silently swallow vim's command line or cursor keys.
 *
 * The rules live in `src/shortcuts/shortcut-keys.ts` as pure functions, so this test
 * exercises them directly; the storage path is asserted in
 * `scripts/test-terminal-clipboard.mjs` (which reads the registry source).
 */
import assert from "node:assert/strict";
import {
  buildKeyString,
  findShortcut,
  isBindableShortcut,
  isTerminalReservedShortcut,
  validateBinding,
} from "../src/shortcuts/shortcut-keys.ts";

// 1. Which chords may ever be bound.
for (const keys of [":", "Up", "F5", "Shift+A", "Shift+Up", "Space"]) {
  assert.equal(isBindableShortcut(keys), false, `${JSON.stringify(keys)} must not be bindable`);
}
for (const keys of ["", "Ctrl+A", "Alt+Up", "Ctrl+Shift+N"]) {
  assert.equal(isBindableShortcut(keys), true, `${JSON.stringify(keys)} must be bindable`);
}
assert.equal(isTerminalReservedShortcut("Ctrl+C"), true);
assert.equal(isBindableShortcut("Ctrl+C"), true, "reserved keys are bindable in form, rejected separately");

// 2. A chord is only ever captured for a registered, legal binding.
const actions = [
  { id: "session.new", keys: "Ctrl+Shift+N", description: "New session", category: "Session" },
  { id: "session.close", keys: "Ctrl+Shift+W", description: "Close session", category: "Session" },
  { id: "terminal.reset", keys: "", description: "Reset terminal", category: "Terminal" },
  // Poisoned persisted data: the matcher must ignore it instead of trusting storage.
  { id: "poison.plain", keys: ":", description: "Poison", category: "Terminal" },
  { id: "poison.arrow", keys: "Up", description: "Poison", category: "Terminal" },
];
const event = (key, extra = {}) => ({
  key,
  code: extra.code ?? "",
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...extra,
});
assert.equal(findShortcut(actions, event(":", { code: "Semicolon" })), null, "':' must reach the PTY");
assert.equal(findShortcut(actions, event("ArrowUp", { code: "ArrowUp" })), null, "arrow keys must reach the PTY");
assert.equal(findShortcut(actions, event("F5", { code: "F5" })), null, "function keys must reach the PTY");
assert.equal(findShortcut(actions, event("c", { code: "KeyC", ctrlKey: true })), null, "reserved chords stay out");
assert.equal(
  findShortcut(actions, event("N", { code: "KeyN", ctrlKey: true, shiftKey: true }))?.id,
  "session.new",
  "a registered chord must still match",
);
assert.equal(findShortcut(actions, event("Shift")), null, "modifier-only keydown is not a chord");
assert.equal(buildKeyString(event("ArrowUp", { code: "ArrowUp" })), "Up");

// 3. validateBinding owns the rejection order and reasons.
assert.deepEqual(validateBinding(actions, "session.new", ":"), { reason: "no-modifier" });
assert.deepEqual(validateBinding(actions, "session.new", "Ctrl+C"), { reason: "reserved" });
const duplicate = validateBinding(actions, "session.new", "Ctrl+Shift+W");
assert.equal(duplicate?.reason, "duplicate");
assert.equal(duplicate?.action.id, "session.close");
assert.equal(validateBinding(actions, "session.new", "Ctrl+Alt+F12"), null, "a legal binding must be accepted");
assert.equal(validateBinding(actions, "session.new", ""), null, "unbinding stays legal");

console.log("shortcut binding check passed: modifier-less, reserved and duplicate bindings are refused; stored poison is never captured.");
