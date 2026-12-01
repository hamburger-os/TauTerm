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

// A mounted palette or tooltip must observe rebind and reset without being reopened.
let stored = null;
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: () => stored,
    setItem: (_, value) => { stored = value; },
    removeItem: () => { stored = null; },
  },
  configurable: true,
});
const { shortcutRegistry } = await import("../src/shortcuts/registry.ts");
const before = shortcutRegistry.getSnapshot();
const published = [];
const unsubscribe = shortcutRegistry.subscribe(() => published.push(shortcutRegistry.getSnapshot()));
const newSessionKeys = snapshot => snapshot.find(action => action.id === "session.new").keys;
assert.equal(shortcutRegistry.update("session.new", "Ctrl+Alt+F12"), null);
assert.deepEqual(JSON.parse(stored), { "session.new": "Ctrl+Alt+F12" });
assert.equal(newSessionKeys(before), "Ctrl+Shift+N", "earlier snapshots must remain immutable");
assert.equal(newSessionKeys(published[0]), "Ctrl+Alt+F12");
assert.equal(shortcutRegistry.getSnapshot(), published[0], "unchanged reads must be stable");
assert.equal(shortcutRegistry.update("session.new", "Ctrl+C").reason, "reserved");
assert.equal(published.length, 1, "rejected bindings must not publish");
shortcutRegistry.resetAll();
assert.equal(stored, null, "factory defaults do not require storage");
assert.equal(newSessionKeys(published[1]), "Ctrl+Shift+N");
unsubscribe();
shortcutRegistry.update("session.new", "Alt+F12");
assert.equal(published.length, 2);

// Each import represents a fresh window reading the current action catalog.
async function reopen(caseName, preferences) {
  stored = JSON.stringify(preferences);
  const module = await import(`../src/shortcuts/registry.ts?case=${caseName}`);
  return module.shortcutRegistry.getSnapshot();
}
const swapped = await reopen("swap", { "session.new": "Ctrl+Shift+W", "session.close": "Ctrl+Shift+N" });
assert.equal(newSessionKeys(swapped), "Ctrl+Shift+W");
assert.equal(swapped.find(action => action.id === "session.close").keys, "Ctrl+Shift+N");
for (const [name, data] of Object.entries({
  conflict: { "session.new": "Shift+Ctrl+W" },
  reserved: { "session.new": "C+Ctrl" },
  malformed: { "session.new": { category: "stale" } },
  oldArray: [{ id: "session.new", keys: "Alt+F9", description: "stale" }],
})) {
  assert.deepEqual(await reopen(name, data), before, `${name} must leave the catalog defaults intact`);
}
assert.equal(newSessionKeys(await reopen("unbound", { "session.new": "" })), "");

console.log("shortcut binding and snapshot checks passed.");
