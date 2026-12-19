import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  MAX_WORKSPACE_PANES,
  activateSessionInLayout,
  clearPaneInLayout,
  closePaneInLayout,
  collectPaneIds,
  computePaneRects,
  countPanes,
  createInitialSplitLayout,
  findPaneForSession,
  pruneAssignments,
  remapRemovedChildrenToDisconnectedRoots,
  setSplitRatioInLayout,
  splitPaneInLayout,
} from "../src/core/split-layout.ts";
import {
  LEGACY_WORKSPACE_LAYOUT_VERSION,
  WORKSPACE_LAYOUT_KEY,
  WORKSPACE_LAYOUT_V1_BACKUP_KEY,
  WORKSPACE_LAYOUT_VERSION,
  canPersistWorkspaceLayout,
  classifyPersistedWorkspaceLayout,
  isLegacyV1WorkspaceLayout,
  parsePersistedWorkspaceLayout,
  planLegacyV1LayoutReset,
  planWorkspaceRestore,
  serializeWorkspaceLayout,
} from "../src/core/workspace-layout.ts";
import {
  allocateChannelIndex,
  collectInstanceChannelIndexes,
  createChannelViewInstance,
  createRootViewInstance,
  createViewRefResolver,
  normalizeChannelIndex,
  normalizeChannelIndexes,
  planChannelMaterialization,
} from "../src/core/session-views.ts";

// Failed or incomplete startup I/O must preserve yesterday's on-disk layout. Both read orders
// are exercised; an empty-but-successful library is ready, while a failed read is never empty.
const previousDiskLayout = '{"saved":"yesterday"}';
for (const statuses of [
  ["loading", "loading"], ["loading", "ready"], ["ready", "loading"],
  ["error", "ready"], ["ready", "error"], ["error", "error"],
]) {
  let disk = previousDiskLayout;
  if (canPersistWorkspaceLayout(statuses[0], statuses[1], false)) {
    disk = serializeWorkspaceLayout(createInitialSplitLayout(), () => null);
  }
  assert.equal(disk, previousDiskLayout, `startup ${statuses.join("/")} must not overwrite disk`);
}
assert.equal(canPersistWorkspaceLayout("ready", "ready", true), false, "restoration owns selection until finished");
assert.equal(canPersistWorkspaceLayout("ready", "ready", false), true, "successful empty library permits normal persistence");
assert.equal(canPersistWorkspaceLayout("ready", "loading", false), false, "library still loading blocks persistence");
assert.equal(canPersistWorkspaceLayout("ready", "error", false), false, "library load error blocks persistence even with a retained snapshot");

// Four-way classification: absent / valid v2 / structurally valid legacy v1 / invalid.
// Only a structurally valid v0.6.18 v1 payload is eligible for the backed-up reset; corrupt
// v1, malformed v2 and unknown versions stay fail-closed so autosave never overwrites them.
assert.equal(classifyPersistedWorkspaceLayout(null), "absent");
assert.equal(classifyPersistedWorkspaceLayout(""), "absent");
assert.equal(classifyPersistedWorkspaceLayout("{broken"), "invalid");
assert.equal(classifyPersistedWorkspaceLayout('{"version":1,"root":{}}'), "invalid", "a truncated/corrupt v1 payload is not legacy");
assert.equal(classifyPersistedWorkspaceLayout('{"version":3,"root":null}'), "invalid", "unknown layout versions stay fail-closed");
assert.equal(classifyPersistedWorkspaceLayout('{"version":2,"root":{}}'), "invalid", "malformed v2 stays fail-closed");
assert.equal(WORKSPACE_LAYOUT_VERSION, 2);
assert.equal(LEGACY_WORKSPACE_LAYOUT_VERSION, 1);
assert.equal(WORKSPACE_LAYOUT_KEY, "workspace.layout");
assert.equal(WORKSPACE_LAYOUT_V1_BACKUP_KEY, "workspace.layout.v1.backup");

// Realistic TauTerm v0.6.18 v1 payload: three panes, two splits, runtime SessionIds per
// Pane (duplicate child channels of one SSH root were collapsed to the selected Pane by
// v1's serializer) and a selected Pane. Its refs are never migrated; only backed up + reset.
const legacyV1LayoutV0618 = JSON.stringify({
  version: 1,
  root: {
    type: "split",
    id: "split-1",
    direction: "horizontal",
    ratio: 0.63,
    first: { type: "pane", id: "pane-1" },
    second: {
      type: "split",
      id: "split-2",
      direction: "vertical",
      ratio: 0.5,
      first: { type: "pane", id: "pane-2" },
      second: { type: "pane", id: "pane-3" },
    },
  },
  assignments: {
    "pane-1": "9a7d6c5e-1b2c-4d5e-8f90-1234567890ab",
    "pane-2": null,
    "pane-3": "0f1e2d3c-4b5a-4968-8776-655443322110",
  },
  selectedPaneId: "pane-3",
});
const freshV2 = serializeWorkspaceLayout(createInitialSplitLayout("p1"), () => null);
assert.equal(classifyPersistedWorkspaceLayout(freshV2), "valid");
assert.equal(isLegacyV1WorkspaceLayout(legacyV1LayoutV0618), true, "the real v0.6.18 fixture is recognised as legacy v1");
assert.equal(classifyPersistedWorkspaceLayout(legacyV1LayoutV0618), "legacy-v1");
assert.equal(isLegacyV1WorkspaceLayout(freshV2), false);
assert.equal(isLegacyV1WorkspaceLayout(null), false);
assert.equal(isLegacyV1WorkspaceLayout("{}"), false);
const corruptV1WithDuplicateSessions = JSON.stringify({
  version: 1,
  root: {
    type: "split",
    id: "dup-split",
    direction: "horizontal",
    ratio: 0.5,
    first: { type: "pane", id: "dup-p1" },
    second: { type: "pane", id: "dup-p2" },
  },
  assignments: { "dup-p1": "same-session", "dup-p2": "same-session" },
  selectedPaneId: "dup-p1",
});
assert.equal(isLegacyV1WorkspaceLayout(corruptV1WithDuplicateSessions), false, "corrupt v1 with duplicate Sessions is not legacy");
assert.equal(classifyPersistedWorkspaceLayout(corruptV1WithDuplicateSessions), "invalid", "corrupt v1 stays fail-closed instead of being backed up and reset");

// Pure reset plan: back up the raw original under the dedicated key only when absent, then
// delete the active key. An existing backup is never overwritten.
assert.deepEqual(planLegacyV1LayoutReset(legacyV1LayoutV0618, null), {
  action: "backup-and-delete",
  backupKey: "workspace.layout.v1.backup",
  deleteKey: "workspace.layout",
  raw: legacyV1LayoutV0618,
});
assert.deepEqual(planLegacyV1LayoutReset(legacyV1LayoutV0618, '{"earlier":"backup"}'), {
  action: "delete-only",
  backupKey: "workspace.layout.v1.backup",
  deleteKey: "workspace.layout",
});
assert.equal(planLegacyV1LayoutReset(freshV2, null), null, "v2 is never backed up/deleted");
assert.equal(planLegacyV1LayoutReset("{broken", null), null, "corrupt layouts are never backed up/deleted");
assert.equal(planLegacyV1LayoutReset('{"version":2,"root":{}}', null), null);

const splitLayoutContext = await (await import("node:fs/promises")).readFile("src/context/SplitLayoutContext.tsx", "utf8");
assert.match(splitLayoutContext, /const kind = classifyPersistedWorkspaceLayout\(rawLayout\);/, "startup classifies absent/valid/legacy-v1/invalid");
assert.match(
  splitLayoutContext,
  /if \(kind === "invalid"\)[\s\S]*?setLayoutLoadStatus\("error"\);[\s\S]*?workspaceLayoutInvalid/,
  "unsupported/corrupt layout blocks restore/autosave and reports why",
);
assert.match(
  splitLayoutContext,
  /if \(kind === "legacy-v1"\)[\s\S]*?invoke<unknown>\("get_config", \{ key: WORKSPACE_LAYOUT_V1_BACKUP_KEY \}\)[\s\S]*?planLegacyV1LayoutReset\(rawLayout, existingBackup\)/,
  "legacy v1 checks for an existing backup and plans the reset purely",
);
assert.match(
  splitLayoutContext,
  /if \(reset\.action === "backup-and-delete"\) \{\s*\n\s*await invoke\("set_config", \{ key: reset\.backupKey, value: reset\.raw \}\);/,
  "the raw v1 original is written under workspace.layout.v1.backup when absent",
);
assert.match(
  splitLayoutContext,
  /await invoke\("delete_config", \{ key: reset\.deleteKey \}\);/,
  "the active legacy key is removed with delete_config, never set_config with an empty string",
);
assert.doesNotMatch(splitLayoutContext, /set_config", \{ key: [^,]+,\s*value: (?:""|''|``)/, "never write an empty-string layout");
assert.match(
  splitLayoutContext,
  /setLayoutLoadStatus\("ready"\);\s*\n\s*reportError\(i18n\.t\("session\.workspaceLayoutReset", \{\s*\n\s*key: reset\.backupKey,/,
  "a successful v1 reset starts autosave and reports the backup key once",
);
assert.match(
  splitLayoutContext,
  /catch \(error\) \{\s*\n\s*if \(cancelled\) return;\s*\n\s*console\.warn\("SplitLayoutContext: 旧版 Workspace Layout 备份\/重置失败[\s\S]*?setLayoutLoadStatus\("error"\);[\s\S]*?workspaceLayoutResetFailed/,
  "a failed backup/delete keeps the active key and remains fail-closed",
);

// In-flight coalescing is Pane + intent scoped: two Panes opening the same asset concurrently
// must not share one promise, while duplicate clicks in the same Pane still coalesce.
assert.match(splitLayoutContext, /function openAssetInFlightKey\(assetId: string, options: OpenAssetOptions, selectedPaneId: PaneId\): string \{/);
assert.match(splitLayoutContext, /const targetPaneId = options\.paneId \?\? selectedPaneId;/, "in-flight target includes the Pane id");
assert.match(splitLayoutContext, /options\.connect === true \? "connect" : "default"/, "in-flight key includes connect intent");
assert.match(splitLayoutContext, /options\.newInstance === true \? "new" : "default"/, "in-flight key includes new-instance intent");
assert.match(splitLayoutContext, /const targetPaneId = options\.paneId \?\? stateRef\.current\.selectedPaneId;/, "openAsset captures an implicit target Pane at click time");
assert.match(splitLayoutContext, /const inFlightKey = openAssetInFlightKey\(assetId, options, targetPaneId\);/, "openAsset keys coalescing by the captured Pane and intent");
assert.match(splitLayoutContext, /assignViewToPane\(sessionId, scopedOptions\.paneId\)/, "the captured Pane is also used for the async assignment");
assert.doesNotMatch(splitLayoutContext, /const inFlightKey = `\$\{assetId\}/, "the asset-only in-flight key would merge different Panes");
const inFlightKeyMatch = splitLayoutContext.match(/function openAssetInFlightKey\([\s\S]*?\n\}/);
assert.ok(inFlightKeyMatch, "SplitLayoutContext must define the openAssetInFlightKey helper");
const inFlightKeyCode = ts.transpileModule(inFlightKeyMatch[0], {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const openAssetInFlightKey = runInNewContext(`${inFlightKeyCode}\nopenAssetInFlightKey;`, {});
const samePaneKey = openAssetInFlightKey("asset-1", { paneId: "pane-1" }, "pane-9");
assert.equal(samePaneKey, openAssetInFlightKey("asset-1", { paneId: "pane-1" }, "pane-9"), "same-Pane duplicate clicks still coalesce");
assert.notEqual(samePaneKey, openAssetInFlightKey("asset-1", { paneId: "pane-2" }, "pane-9"), "different Panes opening the same asset concurrently are not merged");
assert.notEqual(samePaneKey, openAssetInFlightKey("asset-1", { paneId: "pane-1", newInstance: true }, "pane-9"), "new-instance intent is not merged with a plain open");
assert.notEqual(samePaneKey, openAssetInFlightKey("asset-1", { paneId: "pane-1", connect: true }, "pane-9"), "connect intent is not merged with a plain open");
assert.notEqual(openAssetInFlightKey("asset-1", {}, "pane-1"), openAssetInFlightKey("asset-1", {}, "pane-2"), "opens without an explicit target Pane use the selected Pane");

let state = createInitialSplitLayout("p1");
assert.equal(countPanes(state.root), 1);
assert.deepEqual(state.assignments, { p1: null });
assert.equal(state.selectedPaneId, "p1");

// Sidebar click in single-pane mode assigns the clicked Session to the selected Pane.
state = activateSessionInLayout(state, "ssh-a");
assert.equal(state.assignments.p1, "ssh-a");

// Edge split preserves the old Pane, creates an empty selected Pane, and never duplicates a Session.
state = splitPaneInLayout(state, "p1", "right", "p2", "s1");
assert.equal(countPanes(state.root), 2);
assert.equal(state.selectedPaneId, "p2");
assert.equal(state.assignments.p1, "ssh-a");
assert.equal(state.assignments.p2, null);

state = activateSessionInLayout(state, "serial-com3");
assert.equal(state.assignments.p2, "serial-com3");
assert.equal(findPaneForSession(state.assignments, "serial-com3"), "p2");

// Clearing a Pane only detaches its Session. Pane geometry and selection stay intact,
// and the same Session can be assigned again immediately.
const clearRoot = state.root;
state = clearPaneInLayout(state, "p2");
assert.strictEqual(state.root, clearRoot);
assert.equal(state.selectedPaneId, "p2");
assert.equal(state.assignments.p1, "ssh-a");
assert.equal(state.assignments.p2, null);
const alreadyEmpty = clearPaneInLayout(state, "p2");
assert.strictEqual(alreadyEmpty, state);
state = activateSessionInLayout(state, "serial-com3");
assert.equal(state.assignments.p2, "serial-com3");

// Clicking a Session that is already visible focuses its existing Pane instead of cloning it.
state = activateSessionInLayout(state, "ssh-a");
assert.equal(state.selectedPaneId, "p1");
assert.deepEqual(
  Object.values(state.assignments).filter(id => id === "ssh-a"),
  ["ssh-a"],
);

// Split a leaf again: this is a recursive Split Tree, not a fixed 2/3/4 template.
state = splitPaneInLayout(state, "p1", "bottom", "p3", "s2");
assert.equal(countPanes(state.root), 3);
assert.equal(state.selectedPaneId, "p3");
assert.deepEqual(new Set(collectPaneIds(state.root)), new Set(["p1", "p2", "p3"]));

const rects = computePaneRects(state.root);
assert.equal(rects.p2.left, 0.5);
assert.equal(rects.p2.width, 0.5);
assert.equal(rects.p1.height, 0.5);
assert.equal(rects.p3.top, 0.5);

// Explicit layout quality matrix: vertical 2-pane and balanced 2x2 geometry must remain valid.
let verticalTwo = createInitialSplitLayout("v1");
verticalTwo = splitPaneInLayout(verticalTwo, "v1", "bottom", "v2", "vs1");
const verticalRects = computePaneRects(verticalTwo.root);
assert.equal(countPanes(verticalTwo.root), 2);
assert.deepEqual(verticalRects.v1, { left: 0, top: 0, width: 1, height: 0.5 });
assert.deepEqual(verticalRects.v2, { left: 0, top: 0.5, width: 1, height: 0.5 });

let grid = createInitialSplitLayout("g1");
grid = splitPaneInLayout(grid, "g1", "right", "g2", "gs1");
grid = splitPaneInLayout(grid, "g1", "bottom", "g3", "gs2");
grid = splitPaneInLayout(grid, "g2", "bottom", "g4", "gs3");
const gridRects = computePaneRects(grid.root);
assert.equal(countPanes(grid.root), MAX_WORKSPACE_PANES);
assert.deepEqual(gridRects.g1, { left: 0, top: 0, width: 0.5, height: 0.5 });
assert.deepEqual(gridRects.g3, { left: 0, top: 0.5, width: 0.5, height: 0.5 });
assert.deepEqual(gridRects.g2, { left: 0.5, top: 0, width: 0.5, height: 0.5 });
assert.deepEqual(gridRects.g4, { left: 0.5, top: 0.5, width: 0.5, height: 0.5 });
// Closing a Pane removes only the view slot and collapses its now-redundant parent split.
const closed = closePaneInLayout(state, "p3");
assert.ok(closed);
state = closed.state;
assert.equal(countPanes(state.root), 2);
assert.equal(state.selectedPaneId, "p1");
assert.equal(state.assignments.p1, "ssh-a");
assert.equal(state.assignments.p2, "serial-com3");
assert.equal("p3" in state.assignments, false);

// Divider ratios are bounded defensively.
state = setSplitRatioInLayout(state, "s1", 0.001);
assert.equal(state.root.type, "split");
assert.equal(state.root.ratio, 0.05);
state = setSplitRatioInLayout(state, "s1", 2);
assert.equal(state.root.type, "split");
assert.equal(state.root.ratio, 0.95);
// No-op resize writes preserve identity so React/persistence do not churn.
assert.strictEqual(setSplitRatioInLayout(state, "s1", 0.95), state);
assert.strictEqual(setSplitRatioInLayout(state, "missing-split", 0.5), state);

// A removed Session clears its Pane assignment but does not mutate/collapse the layout.
const beforePrunePanes = collectPaneIds(state.root);
state = pruneAssignments(state, new Set(["ssh-a"]));
assert.equal(state.assignments.p2, null);
assert.deepEqual(collectPaneIds(state.root), beforePrunePanes);

// Hard cap: no more than the shared Workspace Pane limit.
state = splitPaneInLayout(state, "p2", "bottom", "p4", "s3", MAX_WORKSPACE_PANES);
state = splitPaneInLayout(state, "p4", "right", "p5", "s4", MAX_WORKSPACE_PANES);
assert.equal(countPanes(state.root), MAX_WORKSPACE_PANES);
const capped = splitPaneInLayout(state, "p5", "bottom", "p6", "s5", MAX_WORKSPACE_PANES);
assert.strictEqual(capped, state);
assert.equal(countPanes(capped.root), MAX_WORKSPACE_PANES);

/* -------------------------------------------------------------------------- */
/* Workspace Layout v2: persisted connection refs + pure restore plan          */
/* -------------------------------------------------------------------------- */
assert.equal(WORKSPACE_LAYOUT_VERSION, 2);

const makeRef = (savedSessionId, groupId, channelIndex = null) => ({ savedSessionId, groupId, channelIndex });
const libraryOf = (...ids) => ({ sessions: ids.map(id => ({ id })) });
const makeIdGen = (prefix = "pv") => {
  let next = 0;
  return () => `${prefix}${++next}`;
};
const makeResolver = (entries) => createViewRefResolver(new Map(
  entries.map(([viewId, ref]) => [viewId, { viewId, ref, sessionId: null }]),
));
const twoPaneRoot = () => {
  let layout = createInitialSplitLayout("p1");
  layout = splitPaneInLayout(layout, "p1", "right", "p2", "s1");
  return layout;
};
const threePaneRoot = () => {
  let layout = twoPaneRoot(); // p1 | (p2 / p3)
  layout = splitPaneInLayout(layout, "p2", "bottom", "p3", "s2");
  return layout;
};
const withAssignments = (layout, assignments, selectedPaneId = layout.selectedPaneId) => ({
  ...layout,
  assignments,
  selectedPaneId,
});
const v2Payload = (layout, assignments, selectedPaneId = layout.selectedPaneId) => JSON.stringify({
  version: 2,
  root: layout.root,
  assignments,
  selectedPaneId,
});

// --- A. Same saved configuration opened twice = two independent instances ---
{
  const layout = withAssignments(twoPaneRoot(), { p1: "v-inst-a", p2: "v-inst-b" }, "p2");
  const resolver = makeResolver([
    ["v-inst-a", makeRef("ssh-a", "group-a")],
    ["v-inst-b", makeRef("ssh-a", "group-b")],
  ]);
  const raw = JSON.parse(serializeWorkspaceLayout(layout, resolver));
  assert.equal(raw.version, 2);
  assert.deepEqual(raw.assignments, { p1: makeRef("ssh-a", "group-a"), p2: makeRef("ssh-a", "group-b") });
  assert.equal(raw.selectedPaneId, "p2");
  assert.deepEqual(raw.root, layout.root);

  // Legacy ViewRefResolver integration: save from runtime view instances.
  const genGroup = makeIdGen("grp-");
  const genView = makeIdGen("view-");
  const instA = createRootViewInstance({ savedSessionId: "ssh-a", generateGroupId: genGroup, generateViewId: genView });
  const instB = createRootViewInstance({ savedSessionId: "ssh-a", generateGroupId: genGroup, generateViewId: genView });
  assert.notEqual(instA.ref.groupId, instB.ref.groupId);
  const runtimeRefs = createViewRefResolver(new Map([
    [instA.viewId, instA],
    [instB.viewId, instB],
  ]));
  const fromRuntime = JSON.parse(serializeWorkspaceLayout(
    withAssignments(twoPaneRoot(), { p1: instA.viewId, p2: instB.viewId }, "p2"),
    runtimeRefs,
  ));
  assert.deepEqual(fromRuntime.assignments, { p1: instA.ref, p2: instB.ref });
  assert.notEqual(fromRuntime.assignments.p1.groupId, fromRuntime.assignments.p2.groupId);

  const parsed = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(layout, resolver));
  assert.ok(parsed);
  assert.deepEqual(parsed.state.assignments, { p1: null, p2: null }, "parse does not materialize view ids");
  assert.deepEqual(parsed.refs, raw.assignments);
  assert.equal(parsed.state.selectedPaneId, "p2");
  assert.deepEqual(parsed.state.root, layout.root);
  // The parse result is strictly { state, refs }; legacy state mirrors are gone.
  assert.deepEqual(Object.keys(parsed).sort(), ["refs", "state"]);
  assert.equal("root" in parsed, false);
  assert.equal("assignments" in parsed, false);
  assert.equal("selectedPaneId" in parsed, false);

  const plan = planWorkspaceRestore(parsed, libraryOf("ssh-a"), makeIdGen("ind"));
  assert.deepEqual(plan.tabs.map(tab => ({
    viewId: tab.viewId,
    kind: tab.kind,
    savedSessionId: tab.savedSessionId,
    groupId: tab.groupId,
    channelIndex: tab.channelIndex,
    placeholderParentId: tab.placeholderParentId,
    placeholderChannelIndex: tab.placeholderChannelIndex,
  })), [
    { viewId: "ind1", kind: "root", savedSessionId: "ssh-a", groupId: "group-a", channelIndex: null, placeholderParentId: null, placeholderChannelIndex: null },
    { viewId: "ind2", kind: "root", savedSessionId: "ssh-a", groupId: "group-b", channelIndex: null, placeholderParentId: null, placeholderChannelIndex: null },
  ]);
  assert.notEqual(plan.tabs[0].groupId, plan.tabs[1].groupId, "independent instances keep distinct groups");
  assert.deepEqual(plan.assignments, { p1: "ind1", p2: "ind2" });
  assert.equal(plan.selectedPaneId, "p2");
  assert.equal(plan.selectedViewId, "ind2");
  assert.deepEqual(plan.warnings, []);
  assert.equal(plan.tabs[0].ref.channelIndex, null);
  assert.equal(plan.tabs[1].ref.channelIndex, null);

  // Restore library may be a snapshot-like object or a ReadonlySet of ids.
  const planFromSet = planWorkspaceRestore(parsed, new Set(["ssh-a"]), makeIdGen("ind"));
  assert.deepEqual(planFromSet, plan);
}

// --- B. Same SSH connection instance: root + several child channels share one group ---
const threePane = threePaneRoot(); // p1 | (p2 / p3)
const channelState = withAssignments(threePane, { p1: "v-root", p2: "v-ch0", p3: "v-ch2" }, "p3");
const channelResolver = makeResolver([
  ["v-root", makeRef("ssh-a", "g-one", null)],
  ["v-ch0", makeRef("ssh-a", "g-one", 0)],
  ["v-ch2", makeRef("ssh-a", "g-one", 2)],
]);
const parsedChannels = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(channelState, channelResolver));
assert.ok(parsedChannels);
assert.deepEqual(parsedChannels.refs, {
  p1: makeRef("ssh-a", "g-one", null),
  p2: makeRef("ssh-a", "g-one", 0),
  p3: makeRef("ssh-a", "g-one", 2),
});
const planChannels = planWorkspaceRestore(parsedChannels, libraryOf("ssh-a"), makeIdGen("c"));
assert.deepEqual(planChannels.tabs.map(tab => [
  tab.viewId, tab.kind, tab.channelIndex, tab.placeholderParentId, tab.placeholderChannelIndex, tab.groupId, tab.savedSessionId,
]), [
  ["c1", "root", null, null, null, "g-one", "ssh-a"],
  ["c2", "channel", 0, "c1", 0, "g-one", "ssh-a"],
  ["c3", "channel", 2, "c1", 2, "g-one", "ssh-a"],
]);
assert.deepEqual(planChannels.tabs[0].ref, makeRef("ssh-a", "g-one", null));
assert.deepEqual(planChannels.tabs[1].ref, makeRef("ssh-a", "g-one", 0));
assert.deepEqual(planChannels.tabs[2].ref, makeRef("ssh-a", "g-one", 2));
assert.deepEqual(planChannels.assignments, { p1: "c1", p2: "c2", p3: "c3" });
assert.equal(planChannels.selectedPaneId, "p3");
assert.equal(planChannels.selectedViewId, "c3");
assert.deepEqual(planChannels.warnings, []);
// All channel placeholders share the one root placeholder of their group.
assert.equal(planChannels.tabs[1].placeholderParentId, planChannels.tabs[0].viewId);
assert.equal(planChannels.tabs[2].placeholderParentId, planChannels.tabs[0].viewId);
// Plain { state, refs } snapshot input is sufficient.
assert.deepEqual(
  planWorkspaceRestore({ state: parsedChannels.state, refs: parsedChannels.refs }, libraryOf("ssh-a"), makeIdGen("c")),
  planChannels,
);

// --- C. Channel-only persisted refs still generate an unassigned root placeholder ---
{
  const layout = withAssignments(twoPaneRoot(), { p1: "v-ch-one", p2: "v-ch-zero" }, "p2");
  const resolver = makeResolver([
    ["v-ch-one", makeRef("ssh-a", "g-only", 1)],
    ["v-ch-zero", makeRef("ssh-a", "g-only", 0)],
  ]);
  const parsed = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(layout, resolver));
  assert.ok(parsed);
  assert.deepEqual(parsed.refs, {
    p1: makeRef("ssh-a", "g-only", 1),
    p2: makeRef("ssh-a", "g-only", 0),
  });
  const plan = planWorkspaceRestore(parsed, libraryOf("ssh-a"), makeIdGen("co"));
  assert.deepEqual(plan.tabs.map(tab => ({
    viewId: tab.viewId,
    kind: tab.kind,
    channelIndex: tab.channelIndex,
    placeholderParentId: tab.placeholderParentId,
    placeholderChannelIndex: tab.placeholderChannelIndex,
    groupId: tab.groupId,
  })), [
    { viewId: "co1", kind: "root", channelIndex: null, placeholderParentId: null, placeholderChannelIndex: null, groupId: "g-only" },
    { viewId: "co2", kind: "channel", channelIndex: 0, placeholderParentId: "co1", placeholderChannelIndex: 0, groupId: "g-only" },
    { viewId: "co3", kind: "channel", channelIndex: 1, placeholderParentId: "co1", placeholderChannelIndex: 1, groupId: "g-only" },
  ]);
  assert.deepEqual(plan.tabs[0].ref, makeRef("ssh-a", "g-only", null), "canonical root ref exists even when only channels were persisted");
  assert.deepEqual(plan.assignments, { p1: "co3", p2: "co2" });
  assert.equal(Object.values(plan.assignments).includes("co1"), false, "unreferenced root placeholder gets no Pane");
  assert.equal(plan.selectedPaneId, "p2");
  assert.equal(plan.selectedViewId, "co2");
  assert.deepEqual(plan.warnings, []);
  // 3 placeholders => generator called exactly 3 times (root + 2 referenced channels).
  let calls = 0;
  planWorkspaceRestore(parsed, libraryOf("ssh-a"), () => `co${++calls}`);
  assert.equal(calls, 3);
}

// --- D. Missing/deleted assets: only that Pane clears, other Panes restore ---
{
  const layout = withAssignments(threePane, { p1: "v-keep-root", p2: "v-deleted", p3: "v-keep-ch" }, "p2");
  const resolver = makeResolver([
    ["v-keep-root", makeRef("keep-root", "g-keep", null)],
    ["v-deleted", makeRef("deleted-asset", "g-del", null)],
    ["v-keep-ch", makeRef("keep-root", "g-keep", 0)],
  ]);
  const parsed = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(layout, resolver));
  assert.ok(parsed);
  const plan = planWorkspaceRestore(parsed, libraryOf("keep-root"), makeIdGen("m"));
  assert.deepEqual(plan.tabs.map(tab => [
    tab.viewId, tab.kind, tab.channelIndex, tab.placeholderParentId, tab.placeholderChannelIndex, tab.savedSessionId, tab.groupId,
  ]), [
    ["m1", "root", null, null, null, "keep-root", "g-keep"],
    ["m2", "channel", 0, "m1", 0, "keep-root", "g-keep"],
  ]);
  assert.deepEqual(plan.assignments, { p1: "m1", p2: null, p3: "m2" }, "missing asset clears only its Pane");
  assert.equal(plan.selectedPaneId, "p2");
  assert.equal(plan.selectedViewId, null, "selected Pane is empty after its asset disappeared");
  assert.deepEqual(plan.warnings, [{
    code: "missing_saved_session",
    savedSessionId: "deleted-asset",
    paneIds: ["p2"],
  }]);
  assert.deepEqual(parsed.state.root, layout.root, "geometry survives a missing asset");
  assert.equal(countPanes(parsed.state.root), 3);

  // Several missing Panes referencing the same asset are grouped in tree order; other groups vanish.
  const multiMissing = withAssignments(threePane, { p1: "v-d1", p2: "v-d2", p3: "v-keep" }, "p3");
  const multiResolver = makeResolver([
    ["v-d1", makeRef("deleted-asset", "g-d1", null)],
    ["v-d2", makeRef("deleted-asset", "g-d2", null)],
    ["v-keep", makeRef("keep-root", "g-keep", null)],
  ]);
  const parsedMulti = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(multiMissing, multiResolver));
  assert.ok(parsedMulti);
  const planMulti = planWorkspaceRestore(parsedMulti, libraryOf("keep-root"), makeIdGen("mm"));
  assert.equal(planMulti.tabs.length, 1);
  assert.deepEqual(planMulti.assignments, { p1: null, p2: null, p3: "mm1" });
  assert.equal(planMulti.selectedViewId, "mm1");
  assert.deepEqual(planMulti.warnings, [{
    code: "missing_saved_session",
    savedSessionId: "deleted-asset",
    paneIds: ["p1", "p2"],
  }]);

  // Empty library: nothing restores, all Panes empty, no warnings when nothing was referenced.
  const parsedEmptyLibrary = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(layout, resolver));
  const planEmptyLibrary = planWorkspaceRestore(parsedEmptyLibrary, libraryOf(), makeIdGen("el"));
  assert.deepEqual(planEmptyLibrary.tabs, []);
  assert.deepEqual(planEmptyLibrary.assignments, { p1: null, p2: null, p3: null });
  assert.equal(planEmptyLibrary.selectedPaneId, "p2");
  assert.equal(planEmptyLibrary.selectedViewId, null);
  assert.deepEqual(planEmptyLibrary.warnings.map(warning => warning.savedSessionId).sort(), ["deleted-asset", "keep-root"]);
}

// --- E. Deliberately empty Workspace: geometry + selection round-trip, refs stay null ---
{
  let emptyWorkspace = createInitialSplitLayout("ep1");
  emptyWorkspace = splitPaneInLayout(emptyWorkspace, "ep1", "right", "ep2", "es1");
  emptyWorkspace = setSplitRatioInLayout(emptyWorkspace, "es1", 0.41);
  emptyWorkspace = withAssignments(emptyWorkspace, { ep1: "v-temp-1", ep2: "v-temp-2" }, "ep2");
  const serialized = serializeWorkspaceLayout(emptyWorkspace, () => null);
  const parsed = parsePersistedWorkspaceLayout(serialized);
  assert.ok(parsed);
  assert.deepEqual(parsed.refs, { ep1: null, ep2: null });
  assert.equal(parsed.state.selectedPaneId, "ep2");
  assert.equal(parsed.state.root.type, "split");
  assert.equal(parsed.state.root.ratio, 0.41);
  const plan = planWorkspaceRestore(parsed, libraryOf(), makeIdGen("e"));
  assert.deepEqual(plan.tabs, []);
  assert.deepEqual(plan.assignments, { ep1: null, ep2: null });
  assert.equal(plan.selectedPaneId, "ep2");
  assert.equal(plan.selectedViewId, null);
  assert.deepEqual(plan.warnings, []);
}

// --- F. Serializer clears temp/unknown/invalid refs and resolves viewId -> ref ---
{
  let calls = 0;
  const layout = withAssignments(threePane, { p1: "v-null", p2: "v-invalid", p3: "v-throws" }, "p1");
  const resolver = (viewId) => {
    calls += 1;
    if (viewId === "v-null") return null;
    if (viewId === "v-invalid") return { savedSessionId: "ssh-a", groupId: "g", channelIndex: -1 };
    if (viewId === "v-throws") throw new Error("resolver failure");
    return null;
  };
  const serialized = serializeWorkspaceLayout(layout, resolver);
  assert.equal(calls, 3, "resolver called once per assigned Pane");
  const parsed = parsePersistedWorkspaceLayout(serialized);
  assert.ok(parsed);
  assert.deepEqual(parsed.refs, { p1: null, p2: null, p3: null });
  assert.equal(countPanes(parsed.state.root), 3, "clearing refs keeps Pane slots");
  assert.deepEqual(parsed.state.root, layout.root);
  // Unknown viewIds and missing assignments resolve to null as well.
  const sparse = withAssignments(threePane, { p1: "v-unknown", p2: null }, "p2");
  assert.deepEqual(JSON.parse(serializeWorkspaceLayout(sparse, () => null)).assignments, { p1: null, p2: null, p3: null });
}

// --- G. Serializer enforces unique complete triple (selected Pane wins, else first in tree order) ---
{
  const sharedRef = makeRef("ssh-a", "g-shared", null);
  const otherRef = makeRef("serial-b", "g-other", null);

  // Same viewId assigned to two Panes: selected Pane keeps the ref.
  const sameView = withAssignments(threePane, { p1: "v-shared", p2: "v-shared", p3: "v-other" }, "p2");
  const sameViewResolver = makeResolver([["v-shared", sharedRef], ["v-other", otherRef]]);
  const parsedSameView = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(sameView, sameViewResolver));
  assert.ok(parsedSameView);
  assert.deepEqual(parsedSameView.refs, { p1: null, p2: sharedRef, p3: otherRef });

  // Two different views resolving to the same complete triple: selected Pane among duplicates wins.
  const dupTripleResolver = makeResolver([
    ["v-d1", makeRef("ssh-a", "g-dup", 0)],
    ["v-d2", makeRef("ssh-a", "g-dup", 0)],
    ["v-keep", otherRef],
  ]);
  const selectedDuplicate = withAssignments(threePane, { p1: "v-d1", p2: "v-d2", p3: "v-keep" }, "p2");
  const parsedSelected = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(selectedDuplicate, dupTripleResolver));
  assert.ok(parsedSelected);
  assert.deepEqual(parsedSelected.refs, { p1: null, p2: makeRef("ssh-a", "g-dup", 0), p3: otherRef });

  // Selected Pane is not part of the duplicate group: first Pane in tree order keeps the triple.
  const selectedElsewhere = withAssignments(threePane, { p1: null, p2: "v-d1", p3: "v-d2" }, "p1");
  const parsedElsewhere = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(selectedElsewhere, dupTripleResolver));
  assert.ok(parsedElsewhere);
  assert.deepEqual(parsedElsewhere.refs, { p1: null, p2: makeRef("ssh-a", "g-dup", 0), p3: null });

  // Different groupId or channelIndex is not a duplicate: same saved asset can fill several Panes.
  const distinctTriples = withAssignments(twoPaneRoot(), { p1: "v-a", p2: "v-b" }, "p1");
  const distinctResolver = makeResolver([
    ["v-a", makeRef("ssh-a", "g1", 0)],
    ["v-b", makeRef("ssh-a", "g2", 0)],
  ]);
  const parsedDistinct = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(distinctTriples, distinctResolver));
  assert.ok(parsedDistinct);
  assert.deepEqual(parsedDistinct.refs, {
    p1: makeRef("ssh-a", "g1", 0),
    p2: makeRef("ssh-a", "g2", 0),
  });
}

// --- H. Pure restore plan: deterministic, no runtime IDs, no connection side effects ---
{
  const parsedBefore = JSON.stringify(parsedChannels);
  const library = libraryOf("ssh-a");
  const libraryBefore = JSON.stringify(library);
  const runA = planWorkspaceRestore(parsedChannels, library, makeIdGen("pure"));
  const runB = planWorkspaceRestore(parsedChannels, library, makeIdGen("pure"));
  assert.deepEqual(runA, runB, "same inputs + generator give the same plan");
  assert.equal(JSON.stringify(parsedChannels), parsedBefore, "planning never mutates parsed layout");
  assert.equal(JSON.stringify(library), libraryBefore, "planning never mutates library");
  for (const tab of runA.tabs) {
    assert.equal("sessionId" in tab, false, "placeholders carry no runtime session id");
    assert.equal("runtimeId" in tab, false, "placeholders carry no runtime generation");
    assert.equal(Object.values(tab).every(value => typeof value !== "function"), true);
    assert.ok(tab.kind === "root" || tab.kind === "channel");
  }
  assert.deepEqual(Object.keys(runA).sort(), ["assignments", "selectedPaneId", "selectedViewId", "tabs", "warnings"]);
  // A plan built from a parsed layout without any library entry opens nothing.
  const noLibraryPlan = planWorkspaceRestore(parsedChannels, libraryOf(), makeIdGen("pure"));
  assert.deepEqual(noLibraryPlan.tabs, []);
  assert.deepEqual(noLibraryPlan.assignments, { p1: null, p2: null, p3: null });
  // Restoring the same refs twice is stable except for generated ids (no hidden global state).
  const secondPlan = planWorkspaceRestore(parsedChannels, library, makeIdGen("pure"));
  assert.deepEqual(secondPlan.tabs.map(tab => tab.groupId), runA.tabs.map(tab => tab.groupId));
}

// --- I. Parse rejects v1, unknown versions, corrupt trees and invalid/duplicate refs ---
{
  const goodTwo = JSON.parse(v2Payload(twoPaneRoot(), { p1: null, p2: null }));
  const goodThree = JSON.parse(v2Payload(threePaneRoot(), { p1: null, p2: null, p3: null }));
  const reject = (raw, label) => {
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    assert.equal(parsePersistedWorkspaceLayout(text), null, `must reject: ${label}`);
  };
  const mutate = (base, change, label) => {
    const clone = JSON.parse(JSON.stringify(base));
    change(clone);
    reject(clone, label);
  };

  reject("not json", "invalid JSON");
  reject(null, "null raw");
  reject("", "empty raw");
  reject(JSON.stringify({ version: 1, root: { type: "pane", id: "p1" }, assignments: { p1: "ssh-a" }, selectedPaneId: "p1" }), "v1 layout");
  reject(JSON.stringify({
    version: 1,
    root: goodTwo.root,
    assignments: { p1: makeRef("ssh-a", "g1"), p2: makeRef("ssh-a", "g1") },
    selectedPaneId: "p1",
  }), "v1 layout with v2-like refs");
  mutate(goodTwo, draft => { draft.version = 3; }, "future version");
  mutate(goodTwo, draft => { delete draft.version; }, "missing version");
  mutate(goodTwo, draft => { draft.root = null; }, "null root");
  mutate(goodTwo, draft => { draft.root.ratio = 0.01; }, "ratio below 0.05");
  mutate(goodTwo, draft => { draft.root.ratio = 0.96; }, "ratio above 0.95");
  mutate(goodTwo, draft => { draft.root.direction = "diagonal"; }, "invalid split direction");
  mutate(goodTwo, draft => { draft.root.second = { type: "pane", id: "p1" }; }, "duplicate pane id");
  mutate(goodTwo, draft => { draft.root.first = { type: "pane", id: "p1" }; draft.root.second = { type: "split", id: "s1", direction: "vertical", ratio: 0.5, first: { type: "pane", id: "p2" }, second: { type: "pane", id: "p3" } }; }, "duplicate split id");
  mutate(goodTwo, draft => { draft.selectedPaneId = "missing"; }, "selectedPaneId not in tree");
  mutate(goodTwo, draft => { draft.assignments = []; }, "assignments array");
  mutate(goodTwo, draft => { delete draft.assignments; }, "assignments missing");
  mutate(goodTwo, draft => { draft.assignments = { p1: makeRef("ssh-a", "g1"), p2: makeRef("ssh-a", "g1") }; }, "duplicate complete triple across Panes");
  mutate(goodTwo, draft => { draft.assignments = { p1: makeRef("ssh-a", "g1"), p2: makeRef("ssh-b", "g1") }; }, "same groupId bound to different saved assets");
  mutate(goodTwo, draft => { draft.assignments = { p1: "ssh-a", p2: null }; }, "ref as string");
  mutate(goodTwo, draft => { draft.assignments = { p1: 42, p2: null }; }, "ref as number");
  mutate(goodTwo, draft => { draft.assignments = { p1: [], p2: null }; }, "ref as array");
  for (const [label, badRef] of [
    ["empty savedSessionId", { savedSessionId: "", groupId: "g", channelIndex: null }],
    ["empty groupId", { savedSessionId: "s", groupId: "", channelIndex: null }],
    ["negative channelIndex", { savedSessionId: "s", groupId: "g", channelIndex: -1 }],
    ["fractional channelIndex", { savedSessionId: "s", groupId: "g", channelIndex: 0.5 }],
    ["string channelIndex", { savedSessionId: "s", groupId: "g", channelIndex: "0" }],
    ["missing channelIndex", { savedSessionId: "s", groupId: "g" }],
    ["missing savedSessionId", { groupId: "g", channelIndex: null }],
  ]) {
    mutate(goodTwo, draft => { draft.assignments = { p1: badRef, p2: null }; }, `invalid ref: ${label}`);
  }

  // More than MAX_WORKSPACE_PANES Panes always rejected; four Panes still valid.
  const chainRoot = (count) => {
    let node = { type: "pane", id: `p${count}` };
    for (let index = count - 1; index >= 1; index -= 1) {
      node = {
        type: "split",
        id: `chain-${index}`,
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "pane", id: `p${index}` },
        second: node,
      };
    }
    return node;
  };
  reject({ version: 2, root: chainRoot(5), assignments: {}, selectedPaneId: "p1" }, "five Panes exceeds cap");
  reject({ version: 2, root: chainRoot(40), assignments: {}, selectedPaneId: "p1" }, "deeply nested tree exceeds cap");
  const fourChain = parsePersistedWorkspaceLayout(JSON.stringify({
    version: 2,
    root: chainRoot(4),
    assignments: {},
    selectedPaneId: "p4",
  }));
  assert.ok(fourChain, "four-Pane chain with empty assignments accepted");
  assert.equal(countPanes(fourChain.state.root), 4);
  assert.deepEqual(fourChain.refs, { p1: null, p2: null, p3: null, p4: null });
  assert.equal(fourChain.state.selectedPaneId, "p4");

  // Tolerant corners: omitted assignments are null; unknown extra Pane keys are ignored.
  const partial = parsePersistedWorkspaceLayout(v2Payload(twoPaneRoot(), {
    p1: makeRef("ssh-a", "g1", 0),
    ghost: makeRef("ssh-z", "gz"),
  }));
  assert.ok(partial);
  assert.deepEqual(partial.refs, { p1: makeRef("ssh-a", "g1", 0), p2: null });
  // Same saved asset with different groups/channels is accepted; duplicate triple with different group is not a duplicate.
  const crossGroup = parsePersistedWorkspaceLayout(v2Payload(twoPaneRoot(), {
    p1: makeRef("ssh-a", "g1", 0),
    p2: makeRef("ssh-a", "g2", 0),
  }));
  assert.ok(crossGroup);
  assert.deepEqual(crossGroup.refs, { p1: makeRef("ssh-a", "g1", 0), p2: makeRef("ssh-a", "g2", 0) });
}

// --- J. Serializer requires a resolver function; legacy Map overload is removed ---
{
  const legacyState = withAssignments(twoPaneRoot(), { p1: "runtime-1", p2: "runtime-2" }, "p2");
  const legacyMap = new Map([["runtime-1", "ssh-a"], ["runtime-2", "serial-b"]]);
  assert.throws(
    () => serializeWorkspaceLayout(legacyState, legacyMap),
    TypeError,
    "a Map is no longer accepted as a legacy resolver",
  );
  assert.throws(() => serializeWorkspaceLayout(legacyState, undefined), TypeError);
  const serialized = serializeWorkspaceLayout(legacyState, () => null);
  const raw = JSON.parse(serialized);
  assert.equal(raw.version, 2, "the serializer always emits the v2 format");
  assert.deepEqual(raw.assignments, { p1: null, p2: null });
  assert.deepEqual(raw.root, legacyState.root);
  assert.equal(raw.selectedPaneId, "p2");
  const parsed = parsePersistedWorkspaceLayout(serialized);
  assert.ok(parsed);
  assert.deepEqual(Object.keys(parsed).sort(), ["refs", "state"]);
  assert.deepEqual(parsed.refs, { p1: null, p2: null });
  const plan = planWorkspaceRestore(parsed, libraryOf("ssh-a", "serial-b"), makeIdGen("lg"));
  assert.deepEqual(plan.tabs, []);
  assert.deepEqual(plan.assignments, { p1: null, p2: null });
}

// Runtime child disappears because its parent container disconnected:
// preserve the selected Pane by remapping child -> stable disconnected root.
let disconnectedWorkspace = createInitialSplitLayout("dp1");
disconnectedWorkspace = activateSessionInLayout(disconnectedWorkspace, "shell-child-1");
disconnectedWorkspace = remapRemovedChildrenToDisconnectedRoots(
  disconnectedWorkspace,
  new Set(["shell-root"]),
  new Set(["shell-root"]),
  new Map([["shell-child-1", "shell-root"]]),
);
assert.equal(disconnectedWorkspace.assignments.dp1, "shell-root");

// Multiple children of the same disconnected root may not duplicate the root across Panes.
// The selected Pane wins the durable root assignment; the other stale child is later pruned.
let duplicateRuntime = createInitialSplitLayout("dr1");
duplicateRuntime = activateSessionInLayout(duplicateRuntime, "shell-child-a");
duplicateRuntime = splitPaneInLayout(duplicateRuntime, "dr1", "right", "dr2", "drs1");
duplicateRuntime = activateSessionInLayout(duplicateRuntime, "shell-child-b");
assert.equal(duplicateRuntime.selectedPaneId, "dr2");
duplicateRuntime = remapRemovedChildrenToDisconnectedRoots(
  duplicateRuntime,
  new Set(["shell-root"]),
  new Set(["shell-root"]),
  new Map([
    ["shell-child-a", "shell-root"],
    ["shell-child-b", "shell-root"],
  ]),
);
duplicateRuntime = pruneAssignments(duplicateRuntime, new Set(["shell-root"]));
assert.equal(duplicateRuntime.assignments.dr1, null);
assert.equal(duplicateRuntime.assignments.dr2, "shell-root");

// Closing only one child while the parent is still connected must not remap to the root.
let connectedParentWorkspace = createInitialSplitLayout("cp1");
connectedParentWorkspace = activateSessionInLayout(connectedParentWorkspace, "ssh-child-1");
connectedParentWorkspace = remapRemovedChildrenToDisconnectedRoots(
  connectedParentWorkspace,
  new Set(["ssh-root"]),
  new Set(),
  new Map([["ssh-child-1", "ssh-root"]]),
);
connectedParentWorkspace = pruneAssignments(connectedParentWorkspace, new Set(["ssh-root"]));
assert.equal(connectedParentWorkspace.assignments.cp1, null);

/* -------------------------------------------------------------------------- */
/* Q3: logical channel slots are owned by the workspace                       */
/* -------------------------------------------------------------------------- */

// Slot normalization/planning keeps saved slots verbatim (gaps included) and orders them.
assert.deepEqual(normalizeChannelIndexes([5, null, 2, 2, -1, 1.5, Number.NaN, "3", 0]), [0, 2, 5]);
assert.equal(normalizeChannelIndex(2), 2);
assert.equal(normalizeChannelIndex(0), 0);
assert.equal(normalizeChannelIndex(-1), null);
assert.equal(normalizeChannelIndex(1.5), null);
assert.equal(normalizeChannelIndex("2"), null);
assert.deepEqual(collectInstanceChannelIndexes([
  { parentId: "root-a", channelIndex: 5 },
  { parentId: "root-a", channelIndex: 2 },
  { parentId: "root-b", channelIndex: 0 },
  { parentId: "root-a", channelIndex: null },
  { parentId: null, channelIndex: null },
], "root-a"), [2, 5], "a root's saved slots survive gaps and ignore other groups");
assert.deepEqual(planChannelMaterialization([5, 2]), {
  initialChannelIndex: 2,
  remainingChannelIndexes: [5],
});
assert.deepEqual(planChannelMaterialization([]), {
  initialChannelIndex: null,
  remainingChannelIndexes: [],
});
assert.equal(
  allocateChannelIndex([0, 2]),
  3,
  "a fresh logical slot is above the highest saved slot, not the channel count",
);

// Restored placeholders for higher saved slots: the restore plan and the real TabInfo
// mapping keep channelIndex 2/5 (never renumbered to 0/1), so group connect can pass the
// lowest saved slot as the initial channel index.
{
  const layout = withAssignments(twoPaneRoot(), { p1: "v-ch5", p2: "v-ch2" }, "p1");
  const resolver = makeResolver([
    ["v-ch5", makeRef("ssh-slot", "g-slot", 5)],
    ["v-ch2", makeRef("ssh-slot", "g-slot", 2)],
  ]);
  const parsedSlots = parsePersistedWorkspaceLayout(serializeWorkspaceLayout(layout, resolver));
  assert.ok(parsedSlots);
  const planSlots = planWorkspaceRestore(parsedSlots, libraryOf("ssh-slot"), makeIdGen("sl"));
  assert.deepEqual(planSlots.tabs.map(tab => ({
    viewId: tab.viewId,
    kind: tab.kind,
    channelIndex: tab.channelIndex,
    placeholderParentId: tab.placeholderParentId,
    placeholderChannelIndex: tab.placeholderChannelIndex,
    groupId: tab.groupId,
  })), [
    { viewId: "sl1", kind: "root", channelIndex: null, placeholderParentId: null, placeholderChannelIndex: null, groupId: "g-slot" },
    { viewId: "sl2", kind: "channel", channelIndex: 2, placeholderParentId: "sl1", placeholderChannelIndex: 2, groupId: "g-slot" },
    { viewId: "sl3", kind: "channel", channelIndex: 5, placeholderParentId: "sl1", placeholderChannelIndex: 5, groupId: "g-slot" },
  ]);
  assert.deepEqual(planSlots.assignments, { p1: "sl3", p2: "sl2" });
  assert.equal(planSlots.selectedPaneId, "p1");
  assert.equal(planSlots.selectedViewId, "sl3");

  // Load the real restore helper with only i18n/lifecycle boundaries mocked.
  const loadCjsModule = (path, requireMock) => {
    const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const exports = {};
    runInNewContext(code, { exports, require: requireMock, console, setTimeout, clearTimeout, Uint8Array, TextDecoder, TextEncoder, atob, btoa });
    return exports;
  };
  const unexpectedImport = name => { throw new Error(`Unexpected import: ${name}`); };
  const sessionViewsModule = await import("../src/core/session-views.ts");
  const sessionLifecycleModule = await import("../src/core/session-lifecycle.ts");
  const restoreModule = loadCjsModule("../src/context/workspaceRestore.ts", name => {
    if (name.includes("session-views")) return sessionViewsModule;
    if (name.includes("i18n")) return { default: { t: (_key, options) => options?.defaultValue ?? _key } };
    if (name.includes("session-lifecycle")) return sessionLifecycleModule;
    return unexpectedImport(name);
  });

  const placeholders = restoreModule.buildPlaceholderTabs(planSlots, {
    sessions: [{
      id: "ssh-slot", name: "Gap SSH", endpoint: "gap.example:22", pluginId: "ssh",
      transferEnabled: true, transferProtocol: "sftp", sendBarEnabled: true,
    }],
  });
  assert.deepEqual(placeholders.map(tab => [
    tab.id, tab.parentId, tab.channelIndex, tab.restored, tab.instanceGroupId, tab.savedSessionId,
  ]), [
    ["sl1", null, undefined, true, "g-slot", "ssh-slot"],
    ["sl2", "sl1", 2, true, "g-slot", "ssh-slot"],
    ["sl3", "sl1", 5, true, "g-slot", "ssh-slot"],
  ]);
  assert.equal(placeholders[1].name, "Channel 3", "placeholder label follows saved slot 2");
  assert.equal(placeholders[2].name, "Channel 6", "placeholder label follows saved slot 5");
  assert.equal(placeholders[0].isContainer, true);
  assert.equal(placeholders[1].isContainer, undefined);

  const groupPlan = restoreModule.planGroupChannelMaterialization(placeholders, "sl1");
  assert.deepEqual(groupPlan, {
    initialChannelIndex: 2,
    remainingChannelIndexes: [5],
  }, "group connect materializes the lowest saved slot first and opens remaining slots explicitly");
  assert.equal(placeholders.some(tab => tab.channelIndex === 0), false, "no auto channel slot 0 is invented for the gap group");

  const rebound = restoreModule.computeRestoredChannelRebind(placeholders, [
    { ...placeholders[0], runtimeId: "rt-1", state: "connected", restored: false },
    { ...placeholders[1], id: "live-ch2", runtimeId: "rt-1", state: "connected", restored: false },
    { ...placeholders[2], id: "live-ch5", runtimeId: "rt-1", state: "connected", restored: false },
  ]);
  assert.deepEqual(Array.from(rebound, ([key, value]) => [key, value]), [["sl2", "live-ch2"], ["sl3", "live-ch5"]],
    "Pane assignments follow each saved slot to its materialized channel view");
  const wrongSlot = restoreModule.computeRestoredChannelRebind(placeholders, [
    { ...placeholders[1], id: "live-ch0", channelIndex: 0, runtimeId: "rt-2", state: "connected", restored: false },
  ]);
  assert.equal(wrongSlot.size, 0, "an auto-created channel 0 cannot rebind a saved slot 2 placeholder");
  const processedRebound = restoreModule.computeRestoredChannelRebind([
    { ...placeholders[1], restored: false, runtimeId: "rt-old", state: "disconnected" },
    { ...placeholders[2], restored: false, runtimeId: "rt-old", state: "disconnected" },
  ], [
    { ...placeholders[1], id: "live-ch2", channelIndex: 2, restored: false, runtimeId: "rt-new", state: "connected" },
    { ...placeholders[2], id: "live-ch5", channelIndex: 5, restored: false, runtimeId: "rt-new", state: "connected" },
  ]);
  assert.deepEqual(Array.from(processedRebound, ([key, value]) => [key, value]), [["sl2", "live-ch2"], ["sl3", "live-ch5"]],
    "processed/retained child views rebind Panes by saved slot on direct reconnect as well");
}

// Group connect wiring: SplitLayoutContext passes the lowest saved slot from the group's
// logical slots; SessionContext forwards initialChannelIndex and explicitly opens the rest
// using the root runtimeId from get_tabs (never from React state flush).
{
  const splitLayoutSource = readFileSync("src/context/SplitLayoutContext.tsx", "utf8");
  const sessionContextSource = readFileSync("src/context/SessionContext.tsx", "utf8");
  assert.match(splitLayoutSource, /const channelPlan = planGroupChannelMaterialization\(groupTabs, rootTab\.id\)/,
    "restored group connect derives logical channel slots from the group's channel views");
  assert.match(splitLayoutSource, /initialChannelIndex: channelPlan\.initialChannelIndex/,
    "restored group connect passes the lowest saved slot as the initial channel index");
  assert.match(splitLayoutSource, /channelIndexes: savedChannelIndexes/,
    "restored group connect passes the exact saved channel slot list");
  assert.match(sessionContextSource, /const savedChannelIndexes = isRootConnect && request\.channelIndexes !== undefined/,
    "connectInstance materializes the explicit saved slot list when the group connect provides it");
  assert.match(sessionContextSource, /const initialChannelIndex = normalizeChannelIndex\(request\.initialChannelIndex\)/,
    "connectInstance honors an explicit initial channel slot");
  assert.match(sessionContextSource, /collectInstanceChannelIndexes\(tabsRef\.current, sessionId\)/,
    "direct reconnect derives saved slots from existing channel views");
  assert.match(sessionContextSource, /initialChannelIndex,\n\s+savedSessionId,\n\s+preserveCaptured/,
    "connect_session request carries initialChannelIndex alongside saved-session/preserve semantics");
  assert.match(sessionContextSource, /async function materializeRestoredChannels\(/,
    "remaining saved slots are materialized only after the root connect succeeds");
  assert.match(sessionContextSource, /const tabs = await invoke<Array<\{ id: string; runtimeId\?: string \| null \}>>\("get_tabs"\)/,
    "remaining slot materialization resolves the root runtimeId through get_tabs");
  assert.match(sessionContextSource, /await invoke<string>\("open_channel", \{\s*sessionId: rootSessionId,\s*runtimeId,\s*elevated: false,\s*channelIndex,\s*\}\)/,
    "remaining saved slots open explicitly with their saved channelIndex and the root runtimeId");
}

console.log("split-layout: geometry and workspace layout v2 invariants passed");
