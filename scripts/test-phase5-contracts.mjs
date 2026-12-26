/**
 * Phase 5 pure contracts: Ctrl+Tab MRU/frozen cycling, batch patch projection,
 * import decision mapping, and the shared Phase 5 UI wiring.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  buildViewSwitcherOrder,
  collectOpenViewIds,
  firstCycleIndex,
  nextCycleIndex,
  recordViewActivation,
  stepIndex,
  stepViewOrder,
} from "../src/core/view-switcher.ts";
import {
  EMPTY_BATCH_EDIT_DRAFT,
  batchPatchChangesConfig,
  buildBatchExpectedRevisions,
  buildBatchUpdatePatch,
  hasBatchPatch,
  normalizeTagInput,
} from "../src/core/session-library-batch.ts";
import {
  buildImportDecisions,
  defaultImportActions,
  setAllConflictActions,
  summarizeImportPreview,
} from "../src/core/session-library-exchange.ts";
import { ACTION_IDS } from "../src/shortcuts/actionIds.ts";
import {
  parseModbusDefinition,
  parseServerFault,
  parseServerModel,
  parseWatchRows,
} from "../src/plugins/modbus/definition.ts";
import { isSessionLibraryConflict } from "../src/services/sessionLibraryService.ts";
import {
  encodeAssetsPayload,
  encodeFolderPayload,
  encodeViewPayload,
  hasPotentialDragPayload,
  readDragPayload,
  writeDragPayload,
} from "../src/core/session-dnd.ts";

// The real registry is constructed on import; give it a tiny localStorage stub.
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { DEFAULT_SHORTCUTS } = await import("../src/shortcuts/registry.ts");

const ROOT = process.cwd();
const source = rel => readFile(path.join(ROOT, rel), "utf8");

/* ── D36 Ctrl+Tab MRU / frozen cycle ─────────────────────────────────────── */
assert.deepEqual(collectOpenViewIds(["a", "b", "c", "d"], ["b", "d"], "b"), ["b", "d"], "only Pane-placed views (or the active view) participate");
assert.deepEqual(collectOpenViewIds(["a", "b", "c"], ["c"], "a"), ["a", "c"], "the active view participates even before its first Pane placement");
assert.deepEqual(collectOpenViewIds(["a", "b"], [], null), []);
assert.deepEqual(buildViewSwitcherOrder(["a", "b", "c"], ["c", "x", "a"]), ["c", "a", "b"], "MRU prefix first, then remaining tabs in their order");
assert.deepEqual(buildViewSwitcherOrder(["a", "b"], []), ["a", "b"], "initial cycle order is tabs order");
assert.deepEqual(recordViewActivation(["b", "a"], "c"), ["c", "b", "a"]);
assert.deepEqual(recordViewActivation(["b", "a"], "a"), ["a", "b"]);
assert.equal(stepIndex(1, 1, 3), 2);
assert.equal(stepIndex(2, 1, 3), 0);
assert.equal(stepIndex(0, -1, 3), 2);

// Initial order follows tabs order: [A,B,C] with active B; first Tab → C, Shift+Tab → A.
assert.equal(firstCycleIndex(["a", "b", "c"], "b", 1), 2, "first Tab advances from the active view in tabs order");
assert.equal(firstCycleIndex(["a", "b", "c"], "b", -1), 0, "first Shift+Tab moves backward from the active view");
assert.equal(firstCycleIndex(["a", "b", "c"], null, 1), 0);
assert.equal(firstCycleIndex(["a", "b", "c"], null, -1), 2);
assert.equal(firstCycleIndex([], "a", 1), -1);

// Frozen order while holding: candidate list/order must not be recomputed.
const frozen = ["a", "b", "c"];
let selected = firstCycleIndex(frozen, "b", 1);
assert.equal(frozen[selected], "c");
selected = nextCycleIndex(selected, 1, frozen.length);
assert.equal(frozen[selected], "a", "repeat Tab wraps within the frozen order");
selected = nextCycleIndex(selected, 1, frozen.length);
assert.equal(frozen[selected], "b");
selected = nextCycleIndex(selected, -1, frozen.length);
assert.equal(frozen[selected], "a", "Shift+Tab reverses within the same frozen order");
assert.deepEqual(frozen, ["a", "b", "c"], "cycling never mutates the frozen order");

// MRU order after a real focus change: active view moves to front; next Tab targets the next MRU entry.
const mru = recordViewActivation(["a", "b", "c"], "c");
const mruOrder = buildViewSwitcherOrder(["a", "b", "c"], mru);
assert.deepEqual(mruOrder, ["c", "a", "b"]);
assert.equal(mruOrder[firstCycleIndex(mruOrder, "c", 1)], "a", "Ctrl+Tab targets the next most-recent view");
assert.equal(mruOrder[firstCycleIndex(mruOrder, "c", -1)], "b", "reverse targets the least-recent side");
assert.equal(stepViewOrder(mruOrder, "c", 1), "a", "command palette uses the same MRU order");
assert.equal(stepViewOrder(mruOrder, "c", -1), "b");
assert.equal(stepViewOrder([], "a", 1), null);

/* ── D37 drag/drop payloads (custom MIME + text/plain fallback) ───────────── */
const createDragData = () => ({
  store: new Map(),
  get types() { return [...this.store.keys()]; },
  setData(format, value) { this.store.set(format, value); },
  getData(format) { return this.store.get(format) ?? ""; },
});
const placeTransfer = createDragData();
writeDragPayload(placeTransfer, { kind: "assets", ids: ["a", "b", "a", ""] });
assert.deepEqual(readDragPayload(placeTransfer), { kind: "assets", ids: ["a", "b"] }, "custom MIME carries selected asset ids; fallback text is also set");
assert.equal(placeTransfer.getData("text/plain"), "tauterm-assets:a,b");
assert.equal(hasPotentialDragPayload(placeTransfer), true);
const folderTransfer = createDragData();
writeDragPayload(folderTransfer, { kind: "folder", folderId: "f1" });
assert.deepEqual(readDragPayload(folderTransfer), { kind: "folder", folderId: "f1" });
const viewTransfer = createDragData();
writeDragPayload(viewTransfer, { kind: "view", viewId: "tab-1" });
assert.deepEqual(readDragPayload(viewTransfer), { kind: "view", viewId: "tab-1" });
const fallbackAssets = createDragData();
fallbackAssets.setData("text/plain", "tauterm-assets:x,y");
assert.deepEqual(readDragPayload(fallbackAssets), { kind: "assets", ids: ["x", "y"] }, "text/plain fallback works when custom MIME types are lost");
const fallbackView = createDragData();
fallbackView.setData("text/plain", "tauterm-view:tab-9");
assert.deepEqual(readDragPayload(fallbackView), { kind: "view", viewId: "tab-9" });
assert.equal(readDragPayload(createDragData()), null);
assert.deepEqual(JSON.parse(encodeAssetsPayload(["a"]).value), ["a"]);
assert.equal(encodeFolderPayload("f").mime, "application/x-tauterm-library-folder");
assert.equal(encodeViewPayload("v").mime, "application/x-tauterm-workspace-view");

/* ── D40 batch edit: checked fields only ─────────────────────────────────── */
assert.deepEqual(buildBatchUpdatePatch(EMPTY_BATCH_EDIT_DRAFT), {}, "no checked field → empty patch");
assert.equal(hasBatchPatch({}), false);
assert.equal(batchPatchChangesConfig({}), false);
assert.equal(batchPatchChangesConfig({ transferEnabled: true }), true);
assert.equal(batchPatchChangesConfig({ sendBarEnabled: false }), true);
assert.equal(batchPatchChangesConfig({ favorite: true, folderId: null, addTags: ["x"] }), false);

assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, folderEnabled: true, folderId: null }),
  { folderId: null },
  "enabled root folder writes an explicit null",
);
assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, folderEnabled: true, folderId: "f1", favoriteEnabled: true, favoriteValue: false }),
  { folderId: "f1", favorite: false },
);
assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, transferEnabledEnabled: true, transferEnabled: false }),
  { transferEnabled: false },
  "explicit false option is included when checked",
);
assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, sendBarEnabledEnabled: true, sendBarEnabled: true }),
  { sendBarEnabled: true },
);
assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, addTagsEnabled: true, addTags: [" beta ", "alpha", "beta", ""], removeTagsEnabled: true, removeTags: ["ALPHA"] }),
  { addTags: ["beta"], removeTags: ["ALPHA"] },
  "tag names are trimmed, deduped case-insensitively; remove wins over the same add",
);
assert.deepEqual(
  buildBatchUpdatePatch({ ...EMPTY_BATCH_EDIT_DRAFT, addTags: ["ignored"] }),
  {},
  "tag text is ignored unless its field checkbox is checked",
);
assert.deepEqual(normalizeTagInput(["  a   b ", "A B", "", "c"]), ["a b", "c"]);
const revisions = buildBatchExpectedRevisions(["a", "b"], new Map([["a", { revision: 3 }], ["b", { revision: 5 }]]));
assert.deepEqual(revisions, { a: 3, b: 5 });
assert.equal(buildBatchExpectedRevisions(["a", "missing"], [{ id: "a", revision: 3 }]), undefined, "missing revision disables the guarded batch");

/* ── D48 import decisions ────────────────────────────────────────────────── */
const preview = {
  formatVersion: 1,
  digest: "d",
  folderCount: 1,
  tagCount: 0,
  missingPlugins: [],
  warnings: [],
  sessions: [
    { index: 0, name: "fresh", pluginId: "ssh", endpoint: "a", conflicts: false, existingId: null, existingRevision: null, existingDefinitionRevision: null, existingPluginId: null, differences: [], valid: true, reason: null },
    { index: 1, name: "conflict", pluginId: "ssh", endpoint: "b", conflicts: true, existingId: "local-b", existingRevision: 7, existingDefinitionRevision: 4, existingPluginId: "ssh", differences: ["endpoint"], valid: true, reason: null },
    { index: 2, name: "invalid", pluginId: "missing", endpoint: "c", conflicts: true, existingId: "local-c", existingRevision: 3, existingDefinitionRevision: 1, existingPluginId: "missing", differences: [], valid: false, reason: "missing_plugin" },
  ],
};
assert.deepEqual(defaultImportActions(preview), ["create", "create", "skip"], "non-conflict defaults to create; invalid defaults to skip");
const defaultDecisions = buildImportDecisions(preview, defaultImportActions(preview));
assert.deepEqual(defaultDecisions, [
  { index: 0, action: "create" },
  { index: 1, action: "create" },
  { index: 2, action: "skip" },
]);
assert.deepEqual(buildImportDecisions(preview, ["skip", "replace", "replace"]), [
  { index: 0, action: "skip" },
  { index: 1, action: "replace", expectedRevision: 7, expectedDefinitionRevision: 4 },
  { index: 2, action: "skip" },
], "invalid items always skip; replace maps to the explicit local choice");
assert.deepEqual(buildImportDecisions(preview, ["create", "replace", "create"]).length, 3, "every index receives a decision (omitted decisions mean skip on the backend)");
const nonConflictReplace = { ...preview, sessions: [{ ...preview.sessions[0], conflicts: true, existingId: null }] };
assert.deepEqual(buildImportDecisions(nonConflictReplace, ["replace"]), [{ index: 0, action: "skip" }], "replace without an existing local asset is downgraded to skip");
const crossPluginReplace = { ...preview, sessions: [{ ...preview.sessions[1], existingPluginId: "modbus" }] };
assert.deepEqual(
  buildImportDecisions(crossPluginReplace, ["replace"]),
  [{ index: 0, action: "skip" }],
  "replace never changes an asset plugin; a different-plugin archive entry can only be created new or skipped",
);
assert.deepEqual(
  setAllConflictActions(crossPluginReplace, ["create"], "replace"),
  ["skip"],
  "bulk replace skips conflicting assets owned by another plugin",
);
assert.deepEqual(setAllConflictActions(preview, ["create", "create", "skip"], "replace"), ["create", "replace", "skip"]);
assert.deepEqual(setAllConflictActions(preview, ["create", "create", "skip"], "skip"), ["create", "skip", "skip"]);
assert.deepEqual(setAllConflictActions(preview, ["skip", "replace", "skip"], "create"), ["skip", "create", "skip"]);
assert.deepEqual(summarizeImportPreview(preview), { total: 3, conflicts: 2, invalid: 1, creatable: 2 });

/* ── Shortcut registry (Ctrl+P Quick Open; Ctrl+Tab view switcher) ────────── */
assert.equal(ACTION_IDS.QUICK_OPEN, "palette.quickOpen");
const quickOpenAction = DEFAULT_SHORTCUTS.find(action => action.id === ACTION_IDS.QUICK_OPEN);
assert.equal(quickOpenAction?.keys, "Ctrl+P");
assert.equal(quickOpenAction?.descriptionKey, "settings.shortcutsAction_quickOpen");
assert.equal(DEFAULT_SHORTCUTS.find(action => action.id === ACTION_IDS.PALETTE_OPEN)?.keys, "Ctrl+Shift+P", "command palette remains Ctrl+Shift+P");
assert.equal(DEFAULT_SHORTCUTS.find(action => action.id === ACTION_IDS.SESSION_NEXT)?.keys, "Ctrl+Tab");
assert.equal(DEFAULT_SHORTCUTS.find(action => action.id === ACTION_IDS.SESSION_PREV)?.keys, "Ctrl+Shift+Tab");
const ids = DEFAULT_SHORTCUTS.map(action => action.id);
assert.equal(new Set(ids).size, ids.length, "shortcut action ids stay unique");

/* ── Static wiring: shared palette, held switcher, batch/template/exchange ── */
const palette = await source("src/components/CommandPalette/CommandPalette.tsx");
assert.match(palette, /queryLibraryRows\(/, "Quick Open queries Session Library summaries, not the command registry");
assert.match(palette, /projectSessionRuntime\(/, "Quick Open consumes the same derived runtime projection as the library panel");
assert.match(palette, /\.\.\.runtimeProjection/, "Quick Open status filters and active counts use that projection");
assert.match(palette, /quick-open-input/);
assert.match(palette, /quick-open-overlay/);
assert.match(palette, /command-palette-input/);
assert.match(palette, /command-palette-overlay/);
assert.match(palette, /role="dialog"[\s\S]*?aria-modal="true"|aria-modal="true"[\s\S]*?role="dialog"/, "both palette modes share a modal dialog shell");
assert.match(palette, /useModalFocus\(/, "palette focus trap/Escape is shared through useModalFocus");
assert.doesNotMatch(palette, /onExecute.*session|session.*onExecute/, "assets are never registered as commands");

const switcherHook = await source("src/hooks/useViewSwitcher.ts");
assert.match(switcherHook, /window\.addEventListener\("keydown", onKeyDown, true\)/, "Ctrl+Tab uses a capture-phase listener so terminal/Tab defaults do not fire");
assert.match(switcherHook, /window\.addEventListener\("keyup", onKeyUp, true\)/);
assert.match(switcherHook, /shortcutRegistry\.match\(event\)/, "held cycling resolves SESSION_NEXT/PREV bindings from the shared registry");
assert.match(switcherHook, /isInputFocused\(\)/, "held cycling respects the shared text-editing guard");
assert.doesNotMatch(switcherHook, /event\.ctrlKey && event\.altKey/, "the switcher no longer hardcodes Ctrl+Tab");
assert.match(switcherHook, /firstCycleIndex/, "held cycle starts from the active view in frozen order");
assert.match(switcherHook, /nextCycleIndex/, "repeat Tab cycles through the frozen candidate list");
assert.match(switcherHook, /recordViewActivation/, "MRU only changes on real focus");
assert.match(switcherHook, /stepViewOrder/, "command palette uses the same MRU logic");
const app = await source("src/App.tsx");
assert.match(app, /registerAction\(ACTION_IDS\.QUICK_OPEN/);
assert.match(app, /switchViewRelative\(1\)/);
assert.match(app, /switchViewRelative\(-1\)/);
assert.doesNotMatch(app, /tabs\[\(idx \+ 1 \+ tabs\.length\) % tabs\.length\]/, "the old simple order-based Ctrl+Tab loop is removed");
assert.match(app, /<ViewSwitcherOverlay state=\{viewSwitcherState\}/);
assert.match(app, /mode="sessions"/);
assert.match(app, /mode="commands"/);
assert.match(app, /template=\{editorState\?\.template \?\? null\}/, "App passes the selected template snapshot into the shared editor");

const splitLayout = await source("src/context/SplitLayoutContext.tsx");
assert.match(splitLayout, /moveViewToPane: \(viewId: string, targetPaneId: PaneId\) => boolean/);
assert.match(splitLayout, /const moveViewToPane = useCallback/, "Pane view moves use a single Pane-per-view assignment swap");
const splitViewSource = await source("src/components/Layout/SplitView.tsx");
assert.match(splitViewSource, /onDropAssetsOnPane/);
assert.match(splitViewSource, /onMoveViewToPane/);
assert.match(splitViewSource, /readDragPayload\(event\.dataTransfer\)/, "Pane drops use the shared drag payload parser");
assert.match(splitViewSource, /paneDropOverlay/, "Pane drop target has visual feedback");
const activityPanel = await source("src/components/SessionLibrary/SessionActivityPanel.tsx");
assert.match(activityPanel, /writeDragPayload\(event\.dataTransfer, \{ kind: "view", viewId \}\)/);
assert.match(activityPanel, /move_to_pane:/, "view move-to-Pane is reachable from the row context menu (Shift+F10)");
const batch = await source("src/components/SessionLibrary/BatchDialogs.tsx");
assert.match(batch, /service\.batchUpdate\(assetIds, patch, expectedRevisions\)/);
assert.match(batch, /batchPatchChangesConfig\(patch\)/, "configuration fields trigger the expectedRevisions guard");
assert.match(batch, /service\.batchConnectPlan\(assetIds\)/);
assert.match(batch, /const CONNECT_CONCURRENCY = 3;/, "batch connect is bounded to three concurrent connections");
assert.match(batch, /openAsset\(item\.savedSessionId, \{ newInstance: true \}\)/);
assert.match(batch, /batch-connect-result-/);
assert.match(batch, /data-testid="batch-edit-dialog"/);
assert.match(batch, /data-testid="batch-connect-dialog"/);
assert.match(batch, /outcome: ok \? "success" : "failed"/, "per-item results keep successes when a later item fails");

const phaseDialogs = await source("src/components/SessionLibrary/LibraryPhase5Dialogs.tsx");
assert.match(phaseDialogs, /service\.listTemplates\(\)/);
assert.match(phaseDialogs, /service\.deleteTemplate\(/);
assert.match(phaseDialogs, /service\.exportLibrary\(scope\)/);
assert.match(phaseDialogs, /scope = \{ kind: "sessions", ids: \[\.\.\.selectedIds\] \}/);
assert.match(phaseDialogs, /scope = \{ kind: "folder", folderId: selectedFolderId \}/);
assert.match(phaseDialogs, /scope = \{ kind: "all" \}/);
assert.match(phaseDialogs, /service\.importApply\(preview\.digest, decisions\)/);
assert.match(phaseDialogs, /buildImportDecisions\(preview, actions\)/);
assert.match(phaseDialogs, /session_library_import_changed/, "file-changed error offers re-preview");
assert.match(phaseDialogs, /data-testid="template-manager"/);
assert.match(phaseDialogs, /data-testid="import-preview"/);
assert.match(phaseDialogs, /data-testid="export-dialog"/);
assert.doesNotMatch(phaseDialogs, /\bconfirm\(|\balert\(|\bprompt\(/, "no native browser confirmation/alert/prompt");

const panel = await source("src/components/SessionLibrary/SessionLibraryPanel.tsx");
for (const testId of ["selection-connect", "selection-edit", "selection-favorite", "selection-move", "selection-select-all"]) {
  assert.ok(panel.includes(`data-testid="${testId}"`), `selection bar exposes ${testId}`);
}
assert.match(panel, /service\.saveTemplateFromSession\(saveTemplateFor, name\)/);
assert.match(panel, /service\.importPreview\(\)/);
assert.match(panel, /service\.importRepreview\(importDialog\.digest\)/);
assert.match(panel, /onUseTemplate/);
assert.match(panel, /writeDragPayload\(event\.dataTransfer, \{ kind: "assets", ids \}\)/, "library asset rows drag the selected set or the row itself");
assert.match(panel, /dropAssetsToFolder/, "folder rows accept asset/folder drops");
assert.match(panel, /dropAssetsOnTag/, "tag groups accept asset drops");
assert.match(panel, /dropAssetsOnFavorite/, "favorite drop zone accepts asset drops");
const connectDialog = await source("src/components/Layout/ConnectDialog.tsx");
assert.match(connectDialog, /mode === "template"/);
assert.match(connectDialog, /service\.getDefinition\(sourceSessionId\)/, "save-as captures a temporary instance definition");
assert.match(connectDialog, /service\.getDefinition\(editAssetId\)/, "edit-form Save As carries the source asset's engineering definition");
assert.match(connectDialog, /await bindInstanceToAsset\(/, "temporary Save As binds the runtime handle before closing");
assert.match(connectDialog, /draftDefinition/);
assert.match(connectDialog, /definition: draftDefinition/);

assert.match(panel, /onRequestDeleteAssets\(assetIds, folderId\)/, "recursive folder delete delegates affected assets to the shared task-protected delete flow");
assert.match(panel, /isFolderOrDescendantOf\(folderStructure, session\.folderId, folderId\)/, "folder deletion collects the whole subtree");
assert.match(app, /deleteRequest\.folderId/, "the shared delete approval removes the empty folder tree after its assets");

const disconnectedMenu = await source("src/components/Layout/DisconnectedSessionContextMenu.tsx");
assert.match(disconnectedMenu, /await connectRestoredView\(tab\.id\)/, "restored-pane Connect targets exactly that Pane's placeholder");
assert.match(splitLayout, /const connectRestoredView = useCallback/, "context exposes an explicit restored-view connect action");
assert.match(splitLayout, /scopedOptions\.paneId \? stateRef\.current\.assignments\[scopedOptions\.paneId\]/, "Pane-scoped open chooses that Pane's restored group before live-instance focus");
assert.match(splitLayout, /assignViewToPane\(sessionId, scopedOptions\.paneId\)/, "an implicit target Pane captured at click time is also used for the async assignment");

/* ── Engineering definition authority, conflict + reload wiring (Q6) ─────── */
// The duplicate host command/service wrapper is gone; plugin workbenches are the single write
// path through the shared `persist_instance_definition` helper with explicit expected revisions.
const service = await source("src/services/sessionLibraryService.ts");
assert.doesNotMatch(service, /session_definition_update|updateDefinition/, "the unused duplicate definition update path is removed");
assert.match(service, /export function isSessionLibraryConflict/);
assert.match(service, /code === "session_library_conflict"/);
assert.equal(isSessionLibraryConflict({ code: "session_library_conflict" }), true);
assert.equal(isSessionLibraryConflict({ code: "session_library_invalid" }), false);
assert.equal(isSessionLibraryConflict(new Error("session_library_conflict")), false, "conflicts are classified by stable code, not message text");

const trdpView = await source("src/plugins/trdp/TrdpSessionView.tsx");
assert.match(trdpView, /command: "workspace_store"[\s\S]*expectedRevision: workspaceRevisionRef\.current/, "TRDP autosave sends the loaded expected revision");
assert.match(trdpView, /isSessionLibraryConflict\(cause\)/);
assert.match(trdpView, /if \(!workspaceLoaded \|\| workspaceConflict\) return;/, "TRDP autosave stops while a conflict is unresolved");
assert.match(trdpView, /setWorkspaceConflict\(true\)/, "a conflict keeps the draft and blocks autosave");
assert.match(trdpView, /workspaceBaselineRef\.current = null;/, "loading/reloading resets the autosave baseline");
assert.match(trdpView, /command: \{ command: "workspace_get" \}/, "reload refetches the library definition through workspace_get");
assert.match(trdpView, /data-testid="trdp-definition-conflict"/);
assert.match(trdpView, /t\("sessionLibrary\.reloadFromServer"\)/, "the conflict banner offers an explicit Reload action");
assert.match(trdpView, /typeof state\?\.revision === "number" \? state\.revision : 0/, "TRDP adopts the revision returned by the library read");

const monitorPanel = await source("src/plugins/modbus/components/MonitorPanel.tsx");
assert.match(monitorPanel, /sessionLibraryService\.getDefinition\(sessionId\)/, "Monitor reads the library definition for its rows/revision");
assert.match(monitorPanel, /invoke<ModbusDefinitionState>\("modbus_watch_set", \{[\s\S]*expectedRevision,/, "Modbus watch writes carry expectedRevision");
assert.match(monitorPanel, /isSessionLibraryConflict\(cause\)/);
assert.match(monitorPanel, /DefinitionConflictNotice/, "Modbus conflict handling offers an explicit Reload");
assert.match(monitorPanel, /reloadFromLibrary/);
assert.match(monitorPanel, /disabled=\{!connected \|\| conflict \|\| saving\}/, "conflicted Modbus drafts stop writing until reload");
assert.match(monitorPanel, /parseWatchRows\(parseModbusDefinition\(state\.definition\)\)/, "Monitor reload resets rows from the authoritative definition");
assert.match(monitorPanel, /useBoundDefinitionRevision\(runtimeId, tabDefinitionRevision/, "Save As binding adopts the new asset's definition revision");

const serverPanel = await source("src/plugins/modbus/components/ServerPanel.tsx");
assert.match(serverPanel, /sessionLibraryService\.getDefinition\(sessionId\)/);
assert.match(serverPanel, /invoke<ModbusDefinitionState>\("modbus_server_set_value", \{[\s\S]*expectedRevision,/, "Modbus server writes carry expectedRevision");
assert.match(serverPanel, /isSessionLibraryConflict\(cause\)/);
assert.match(serverPanel, /DefinitionConflictNotice/);
assert.match(serverPanel, /parseServerModel\(definition\)/, "reload resets the displayed baseline from the library definition");

const advancedPanel = await source("src/plugins/modbus/components/AdvancedPanel.tsx");
assert.match(advancedPanel, /expectedRevision, area: null, address: null, value: null, fault/, "Modbus server fault writes carry expectedRevision");
assert.match(advancedPanel, /isSessionLibraryConflict\(cause\)/);
assert.match(advancedPanel, /DefinitionConflictNotice/);
assert.match(advancedPanel, /parseServerFault\(parseModbusDefinition\(state\.definition\)\)/, "fault reload adopts the library definition");

const conflictNotice = await source("src/plugins/modbus/components/DefinitionConflictNotice.tsx");
assert.match(conflictNotice, /t\("appErrors\.session_library_conflict"\)/);
assert.match(conflictNotice, /t\("sessionLibrary\.reloadFromServer"\)/);
assert.match(conflictNotice, /role="alert"/);
assert.match(conflictNotice, /disabled=\{busy\}/);

// Modbus definition parsing mirrors the backend wire shape and rejects malformed drafts.
const parsedDefinition = parseModbusDefinition({
  watchRows: [{ id: "w1" }, { nope: true }],
  serverModel: { coils: [[0, true]], discrete_inputs: [], holding_registers: [], input_registers: [] },
  serverFault: { no_response: true, delay_ms: 120000, exception_code: 4 },
});
assert.deepEqual(parsedDefinition.watchRows, [{ id: "w1" }], "malformed watch rows are dropped");
assert.equal(parseWatchRows(parsedDefinition)?.length, 1);
assert.equal(parseServerModel(parsedDefinition)?.coils[0][1], true);
assert.deepEqual(
  parseServerFault(parsedDefinition),
  { no_response: true, delay_ms: 60000, exception_code: 4 },
  "server fault delay is clamped like the backend",
);
assert.equal(
  parseServerFault(parseModbusDefinition({ serverFault: { no_response: "yes", delay_ms: 1, exception_code: null } })),
  null,
  "a malformed server fault draft is not loaded",
);
assert.equal(
  parseServerFault(parseModbusDefinition({ serverFault: { no_response: true, delay_ms: 1, exception_code: 1.5 } })),
  null,
);
assert.deepEqual(parseModbusDefinition(null), {});
assert.equal(parseWatchRows({}), null);

console.log("phase5 contracts: Quick Open shared palette, MRU Ctrl+Tab frozen cycle, batch edit/connect, templates, import/export and definition conflict/reload wiring passed.");
