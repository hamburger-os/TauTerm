import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/* 6. ConnectDialog async detail guard: token invalidated on reset/target change. */
{
  const dialog = read("src/components/Layout/ConnectDialog.tsx");
  assert.match(dialog, /const detailRequestRef = useRef\(0\);/);
  assert.match(dialog, /\+\+detailRequestRef\.current;/, "open/mode/target reset invalidates pending detail loads");
  assert.match(dialog, /const requestId = \+\+detailRequestRef\.current;/);
  assert.match(dialog, /requestId !== detailRequestRef\.current \|\| editAssetIdRef\.current !== targetAssetId/);
  assert.match(dialog, /setLoadedDetailAssetId\(detail\.id\)/);
  assert.match(dialog, /const detailReadyForEdit = !isEdit/);
  assert.match(dialog, /expectedRevision: loadedRevision/);
  assert.doesNotMatch(dialog, /loadedRevision \?\? editAsset\?\.revision \?\? 0/, "a missing/invalid detail revision must never fall back to a summary revision");
  assert.match(dialog, /if \([^\n]*submitToken !== detailRequestRef\.current \|\| submitEditAssetId !== editAssetIdRef\.current\) return;/);
  assert.match(dialog, /service\.getDefinition\(sourceSessionId\)[\s\S]*?submitToken !== detailRequestRef\.current/);
  assert.match(dialog, /service\.getDefinition\(editAssetId\)[\s\S]*?submitToken !== detailRequestRef\.current/);
}

/* 2. Scoped selection wiring + hidden count + destructive confirmation. */
{
  const panel = read("src/components/SessionLibrary/SessionLibraryPanel.tsx");
  assert.match(panel, /summarizeLibrarySelection\(selectedAssetIds, scopeSessionIds, visibleSessionIds\)/);
  assert.match(panel, /pruneSelectionToScope\(scopeSessionIds\)/);
  assert.match(panel, /data-testid="selection-hidden-count"/);
  assert.match(panel, /disabled=\{!selectionSummary\.canSelectAllRendered \|\| selectionSummary\.allRenderedSelected\}/);
  assert.match(panel, /requestDeleteSelected\(effectiveSelectedIds, selectionSummary\.hiddenCount\)/);
  assert.match(panel, /kind: "delete-hidden"/);
  assert.match(panel, /selectedIds=\{effectiveSelectedIds\}/);
  assert.match(panel, /setBatchConnectIds\(effectiveSelectedIds\)/);
  assert.match(panel, /setBatchEditIds\(effectiveSelectedIds\)/);
  const context = read("src/context/SessionLibraryContext.tsx");
  assert.match(context, /pruneSelectionToScope/);
  assert.match(context, /pruneLibrarySelection\(previous, scope\)/);
}

/* 3. Snapshot index, lifecycle-key memoization and Quick Open virtualization wiring. */
{
  const projection = read("src/core/session-library-projection.ts");
  assert.match(projection, /new WeakMap<object, LibrarySnapshotIndex>\(\)/);
  assert.match(projection, /getLibrarySnapshotIndex/);
  assert.match(projection, /sessionIdsByTagId/);
  assert.match(projection, /searchTextBySessionId/);
  const query = read("src/core/session-library-query.ts");
  assert.match(query, /searchLibraryIndex\(getLibrarySnapshotIndex\(snapshot\)/);
  assert.match(query, /sessionRuntimeProjectionKey/);
  assert.match(query, /isLiveOrOpenedInstance/);
  const panel = read("src/components/SessionLibrary/SessionLibraryPanel.tsx");
  assert.match(panel, /sessionRuntimeProjectionKey\(sessionState\.tabs\)/);
  const palette = read("src/components/CommandPalette/CommandPalette.tsx");
  assert.match(palette, /computeVirtualWindow\(/);
  assert.match(palette, /quick-open-virtual-canvas/);
  assert.match(palette, /sessionRuntimeProjectionKey\(sessionState\.tabs\)/);
  assert.match(palette, /quick-open-entry/);
  assert.match(palette, /QUICK_ROW_HEIGHT/);
}

/* 7. Multi-asset tag editing is one batchUpdate transaction with mixed tri-state UI. */
{
  const panel = read("src/components/SessionLibrary/SessionLibraryPanel.tsx");
  assert.match(panel, /await service\.batchUpdate\(ids, result\.patch\)/);
  assert.doesNotMatch(panel, /for \(const \[assetId, tagNames\] of Object\.entries\(changes\)\)/);
  const dialogs = read("src/components/SessionLibrary/LibraryDialogs.tsx");
  assert.match(dialogs, /computeLibraryTagStates/);
  assert.match(dialogs, /buildLibraryTagEditResult/);
  assert.match(dialogs, /indeterminate = state === "some"/);
  assert.match(dialogs, /tagsMixed/);
  const batch = read("src/core/session-library-batch.ts");
  assert.match(batch, /computeLibraryTagStates/);
  assert.match(batch, /computeLibraryTagPatch/);
}

/* 8. Legacy plugin fields no longer persisted; saved params are sanitized. */
{
  const modbus = read("src/plugins/modbus/model.ts");
  assert.match(modbus, /stripLegacyModbusParams/);
  assert.match(modbus, /delete clean\.server_fault/);
  assert.match(modbus, /delete clean\.watch_rows/);
  assert.match(modbus, /delete clean\.server_model/);
  assert.doesNotMatch(modbus, /server_fault:\s*\{[\s\S]*?no_response/);
  const trdp = read("src/plugins/trdp/model.ts");
  assert.match(trdp, /stripLegacyTrdpParams/);
  assert.match(trdp, /delete clean\.trdp_workspace/);
  const trdpView = read("src/plugins/trdp/TrdpSessionView.tsx");
  assert.doesNotMatch(trdpView, /params\?\.trdp_workspace/);
  assert.doesNotMatch(trdpView, /configuredWorkspace/);
}

/* Locale key alignment for the new UI strings. */
{
  const en = JSON.parse(read("src/i18n/locales/en-US.json"));
  const zh = JSON.parse(read("src/i18n/locales/zh-CN.json"));
  for (const key of ["tagsMixed", "tagsMixedHint", "selectedHiddenCount", "deleteHiddenTitle", "deleteHiddenMessage"]) {
    assert.equal(typeof en.sessionLibrary[key], "string", `en-US sessionLibrary.${key}`);
    assert.equal(typeof zh.sessionLibrary[key], "string", `zh-CN sessionLibrary.${key}`);
  }
}

/* 5. Dead service wrappers are removed; service factory remains. */
{
  const service = read("src/services/sessionLibraryService.ts");
  assert.match(service, /export const sessionLibraryService/);
  assert.match(service, /export function createSessionLibraryService/);
  assert.doesNotMatch(service, /export const sessionLibrarySnapshot/);
  assert.doesNotMatch(service, /export const sessionLibraryGet\b/);
}

console.log("frontend-hardening contract: selection, index, dialog race, batch tags, legacy fields and i18n wiring passed");
