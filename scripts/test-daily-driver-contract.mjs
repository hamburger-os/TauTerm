import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_HIGHLIGHT_PROFILES,
  MAX_HIGHLIGHT_PATTERN_LEN,
  buildSearchRegex,
  normalizeHighlightProfiles,
  normalizeSessionHighlightOverrides,
  resolveEffectiveHighlightRules,
  rollRowMatchKeys,
  scanLineMatches,
} from "../src/core/terminal-highlights.ts";
import {
  isManifestBroadcastEligible,
  planBroadcastDispatch,
  reconcileBroadcastTargets,
} from "../src/core/broadcast-input.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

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
  assert.equal(lineMatches[0].col, 5);
  assert.equal(lineMatches[0].length, 4);
  assert.equal(lineMatches[1].col, 0);
  assert.equal(lineMatches[1].length, "boot fail then PANIC at 0x10 (x)".length);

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

// 5. Source wiring checks: lossless decoration engine + Serial control panel
{
  const serialPlugin = readFileSync(resolve(root, "src", "plugins", "serial", "index.ts"), "utf8");
  assert.match(serialPlugin, /serial-control-lines/);
  const controlPanel = readFileSync(resolve(root, "src", "plugins", "serial", "SerialControlPanel.tsx"), "utf8");
  assert.match(controlPanel, /rtsLockedByFlowControl/);
  assert.match(controlPanel, /defaultExpanded=\{false\}/);
  const broadcastCtx = readFileSync(resolve(root, "src", "context", "BroadcastContext.tsx"), "utf8");
  assert.doesNotMatch(broadcastCtx, /set_config|localStorage/, "Broadcast state must remain in-memory and never persist across restarts");
}

console.log("daily-driver contracts: Regex search, lossless Highlights/Triggers, Broadcast Input safety, and Serial control panel passed.");
