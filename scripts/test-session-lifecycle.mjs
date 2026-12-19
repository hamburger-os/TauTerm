import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { AsyncRequestScope, RuntimeEventCursor, compareRuntimeIds } from "../src/core/session-lifecycle.ts";
import { initialSessionState, sessionReducer } from "../src/core/session-state.ts";
import * as sessionViews from "../src/core/session-views.ts";
import { initialTransferState, transferReducer, latestActiveTaskForSession } from "../src/core/transfer-state.ts";

const tab = (runtimeId, extra = {}) => ({
  id: "saved", runtimeId, name: "Session", connection_type: "dummy", pluginId: "dummy",
  endpoint: "local", state: "connected", stats: { txBytes: 0, rxBytes: 0 }, connectedAt: 1, ...extra,
});
let sessions = sessionReducer(initialSessionState, { type: "SESSION_CONNECTED", tab: tab("1") });
sessions = sessionReducer(sessions, { type: "SESSION_DISCONNECTED", id: "saved", runtimeId: "1" });
assert.equal(sessions.tabs[0].state, "disconnected");
const disconnected = sessions;
sessions = sessionReducer(sessions, { type: "SESSION_CONNECTED", tab: tab("1") });
assert.strictEqual(sessions, disconnected, "a delayed connected event must not resurrect a closed runtime");
sessions = sessionReducer(sessions, { type: "SESSION_CONNECTED", tab: tab("2", { savedSessionId: "asset-1", instanceGroupId: "group-1" }) });
const reconnected = sessions;
assert.strictEqual(sessionReducer(sessions, { type: "SESSION_CONNECTED", tab: tab("2") }), sessions,
  "duplicate connected events must not reset statistics or change selection");
for (const action of [
  { type: "SESSION_DISCONNECTED", id: "saved", runtimeId: "1" },
  { type: "SESSION_CONNECTED", tab: tab("1") },
  { type: "UPDATE_TAB_STATS", id: "saved", runtimeId: "1", stats: { txBytes: 900, rxBytes: 900 } },
  { type: "SESSION_CONNECTED", tab: tab("1", { id: "old-child", parentId: "saved" }) },
]) {
  sessions = sessionReducer(sessions, action);
  assert.equal(sessions.tabs.length, 1);
  assert.equal(sessions.tabs[0].runtimeId, "2");
  assert.equal(sessions.tabs[0].state, "connected");
  assert.equal(sessions.tabs[0].stats.rxBytes, 0);
}
assert.equal(compareRuntimeIds("9007199254740993", "9007199254740992"), 1, "u64 identities retain ordering beyond JS Number precision");
sessions = sessionReducer(sessions, { type: "SESSION_CONNECTED", tab: tab("2", { id: "child", parentId: "saved", channelIndex: 0, instanceGroupId: "group-1", savedSessionId: "asset-1", name: "Shell child" }) });
assert.equal(sessions.tabs.length, 2, "children belong to their root runtime");
assert.equal(sessions.activeTabId, "child", "a newly opened channel becomes the active view");
const childClosed = sessionReducer(sessions, { type: "REMOVE_CHILD", id: "child", parentId: "saved" });
assert.equal(childClosed.tabs[0].state, "connected", "child removal cannot infer the parent connection state");
assert.equal(childClosed.activeTabId, "saved", "closing the active child falls back to its root context");
const rootClosed = sessionReducer(sessions, { type: "SESSION_DISCONNECTED", id: "saved", runtimeId: "2" });
assert.equal(rootClosed.tabs.find(item => item.id === "saved").state, "disconnected");
const rootClosedChild = rootClosed.tabs.find(item => item.id === "child");
assert.equal(rootClosedChild.restored, true, "non-retained child channels become restored placeholders");
assert.equal(rootClosedChild.state, "disconnected");
assert.equal(rootClosedChild.runtimeId, null, "a restored channel placeholder has no runtime identity");
assert.equal(rootClosedChild.savedSessionId, "asset-1", "the placeholder keeps its saved-session link for group reconnect");
assert.equal(rootClosedChild.channelIndex, 0);
assert.equal(rootClosedChild.params, undefined, "restored placeholder does not keep captured connection params");
assert.equal(rootClosed.activeTabId, "child", "the restored channel view stays the active target in its Pane");

// Root reconnect keeps restored channel placeholders alive; the connecting root never
// steals an existing active view. The channel event then rebinds the placeholder.
const rootReconnected = sessionReducer(rootClosed, {
  type: "SESSION_CONNECTED",
  tab: tab("4", { savedSessionId: "asset-1", instanceGroupId: "group-1", isContainer: true }),
});
assert.equal(rootReconnected.tabs.find(item => item.id === "saved").state, "connected");
assert.equal(rootReconnected.tabs.some(item => item.id === "child" && item.restored === true), true,
  "restored placeholders survive until the backend channel identities arrive");
assert.equal(rootReconnected.activeTabId, "child", "root reconnect does not steal selection from the restored view");
const rebound = sessionReducer(rootReconnected, {
  type: "SESSION_CONNECTED",
  tab: tab("4", {
    id: "child-new", parentId: "saved", runtimeId: "4", channelIndex: 0,
    instanceGroupId: "group-1", savedSessionId: "asset-1", state: "connected", name: "Rebound shell",
  }),
});
assert.equal(rebound.tabs.some(item => item.id === "child"), false, "rebind replaces the placeholder view id");
const reboundChild = rebound.tabs.find(item => item.id === "child-new");
assert.equal(reboundChild.runtimeId, "4");
assert.equal(reboundChild.restored, false);
assert.equal(reboundChild.savedSessionId, "asset-1", "a rebound channel inherits its group's saved-session link");
assert.equal(reboundChild.name, "Rebound shell", "a rebound channel takes the backend child name, not the placeholder label");
assert.equal(rebound.tabs.filter(item => item.parentId === "saved").length, 1, "rebind never duplicates channels");
assert.equal(rebound.activeTabId, "child-new", "the active restored view follows the rebound runtime child id");

// Background root disconnect must not steal selection from another Pane/root.
let withOtherRoot = sessionReducer(rebound, {
  type: "SESSION_CONNECTED",
  tab: tab("9", { id: "other", name: "Other root", savedSessionId: "asset-2" }),
});
withOtherRoot = sessionReducer(withOtherRoot, { type: "SET_ACTIVE", id: "other" });
assert.equal(sessionReducer(withOtherRoot, { type: "SESSION_DISCONNECTED", id: "saved", runtimeId: "4" }).activeTabId,
  "other", "disconnecting a background root does not steal selection");
const processExit = { kind: "process_exited", reason: "exit 23", exit_code: 23, retain_terminal: true };
const retained = sessionReducer(sessions, { type: "SET_TAB_DISCONNECTED", id: "child", info: processExit });
const rootEof = { kind: "remote_eof", reason: "all terminals closed", retain_terminal: true };
const retainedRootClosed = sessionReducer(retained, { type: "SESSION_DISCONNECTED", id: "saved", runtimeId: "2", info: rootEof });
assert.strictEqual(retainedRootClosed.tabs.find(item => item.id === "child").disconnectInfo, processExit,
  "container EOF preserves the child's specific exit reason and code");
assert.equal(retainedRootClosed.activeTabId, "child", "retaining the terminal retains its active context");
sessions = sessionReducer(sessions, { type: "SESSION_CONNECTED", tab: tab("3") });
assert.equal(sessions.tabs.length, 1, "a new root does not inherit children from an old runtime");

// Q3: restored channel placeholders bind by their saved logical slot. A group whose saved
// slots start higher than 0 must not let an auto-created channel 0 steal its selected view.
{
  const restoredSlots = [
    { id: "slot-root", runtimeId: null, name: "Slots", connection_type: "dummy", pluginId: "dummy", endpoint: "host:22", state: "disconnected", stats: { txBytes: 0, rxBytes: 0 }, connectedAt: null, savedSessionId: "asset-slots", instanceGroupId: "g-slots", restored: true },
    { id: "slot-ch2", runtimeId: null, name: "Channel 3", connection_type: "dummy", pluginId: "dummy", endpoint: "host:22", state: "disconnected", stats: { txBytes: 0, rxBytes: 0 }, connectedAt: null, parentId: "slot-root", channelIndex: 2, savedSessionId: "asset-slots", instanceGroupId: "g-slots", restored: true },
    { id: "slot-ch5", runtimeId: null, name: "Channel 6", connection_type: "dummy", pluginId: "dummy", endpoint: "host:22", state: "disconnected", stats: { txBytes: 0, rxBytes: 0 }, connectedAt: null, parentId: "slot-root", channelIndex: 5, savedSessionId: "asset-slots", instanceGroupId: "g-slots", restored: true },
  ];
  let slotState = sessionReducer(initialSessionState, { type: "RESTORE_WORKSPACE", tabs: restoredSlots, activeTabId: "slot-ch2" });
  slotState = sessionReducer(slotState, {
    type: "SESSION_CONNECTED",
    tab: tab("9", { id: "slot-root", savedSessionId: "asset-slots", instanceGroupId: "g-slots", isContainer: true }),
  });
  assert.equal(slotState.activeTabId, "slot-ch2", "root reconnect keeps the selected restored channel view");
  slotState = sessionReducer(slotState, {
    type: "SESSION_CONNECTED",
    tab: tab("9", { id: "stray-ch0", parentId: "slot-root", channelIndex: 0, savedSessionId: "asset-slots", instanceGroupId: "g-slots", name: "Channel 1" }),
  });
  assert.equal(slotState.activeTabId, "slot-ch2", "an auto-created channel 0 cannot steal the selected restored view");
  assert.equal(slotState.tabs.find(item => item.id === "slot-ch2").restored, true, "saved slot 2 stays pending until its own slot arrives");
  slotState = sessionReducer(slotState, {
    type: "SESSION_CONNECTED",
    tab: tab("9", { id: "live-slot2", parentId: "slot-root", channelIndex: 2, savedSessionId: "asset-slots", instanceGroupId: "g-slots", name: "Channel 3" }),
  });
  assert.equal(slotState.tabs.some(item => item.id === "slot-ch2"), false, "saved slot 2 placeholder is rebound by channelIndex");
  assert.equal(slotState.tabs.find(item => item.id === "live-slot2").restored, false);
  assert.equal(slotState.activeTabId, "live-slot2", "the selected restored view follows its rebound channel");
  slotState = sessionReducer(slotState, {
    type: "SESSION_CONNECTED",
    tab: tab("9", { id: "live-slot5", parentId: "slot-root", channelIndex: 5, savedSessionId: "asset-slots", instanceGroupId: "g-slots", name: "Channel 6" }),
  });
  assert.equal(slotState.tabs.some(item => item.id === "slot-ch5"), false, "saved slot 5 placeholder is rebound by channelIndex");
  assert.equal(slotState.tabs.find(item => item.id === "live-slot5").channelIndex, 5);
  assert.equal(slotState.activeTabId, "live-slot2", "a background rebound channel does not steal selection");
  slotState = sessionReducer(slotState, {
    type: "SESSION_CONNECTED",
    tab: tab("9", { id: "live-slot6", parentId: "slot-root", channelIndex: 6, savedSessionId: "asset-slots", instanceGroupId: "g-slots", name: "Channel 7" }),
  });
  assert.equal(slotState.activeTabId, "live-slot6", "a new channel after all saved slots are bound activates normally");
}

// Q3: direct reconnect of an instance whose processed child views survived a retained root
// disconnect turns them into slot placeholders that the materialized channels rebind.
{
  let processed = sessionReducer(initialSessionState, {
    type: "SESSION_CONNECTED",
    tab: tab("90", { id: "reconnect-root", savedSessionId: "asset-p", instanceGroupId: "g-p", isContainer: true }),
  });
  processed = sessionReducer(processed, {
    type: "SESSION_CONNECTED",
    tab: tab("90", { id: "old-ch2", parentId: "reconnect-root", channelIndex: 2, savedSessionId: "asset-p", instanceGroupId: "g-p", name: "Channel 3" }),
  });
  processed = sessionReducer(processed, {
    type: "SESSION_CONNECTED",
    tab: tab("90", { id: "old-ch5", parentId: "reconnect-root", channelIndex: 5, savedSessionId: "asset-p", instanceGroupId: "g-p", name: "Channel 6" }),
  });
  // A retained root disconnect keeps the processed child rows disconnected, not placeholders.
  processed = sessionReducer(processed, { type: "SESSION_DISCONNECTED", id: "reconnect-root", runtimeId: "90", info: rootEof });
  assert.equal(processed.tabs.find(item => item.id === "old-ch2").restored, false);
  assert.equal(processed.tabs.find(item => item.id === "old-ch2").state, "disconnected");
  // Direct reconnect with a new runtime converts them into restored slot placeholders.
  processed = sessionReducer(processed, {
    type: "SESSION_CONNECTED",
    tab: tab("91", { id: "reconnect-root", savedSessionId: "asset-p", instanceGroupId: "g-p", isContainer: true }),
  });
  const converted = processed.tabs.find(item => item.id === "old-ch2");
  assert.equal(converted.restored, true, "a retained processed child view survives root reconnect as a slot placeholder");
  assert.equal(converted.runtimeId, null);
  assert.equal(converted.channelIndex, 2);
  processed = sessionReducer(processed, {
    type: "SESSION_CONNECTED",
    tab: tab("91", { id: "new-ch2", parentId: "reconnect-root", channelIndex: 2, savedSessionId: "asset-p", instanceGroupId: "g-p", name: "Channel 3" }),
  });
  assert.equal(processed.tabs.some(item => item.id === "old-ch2"), false, "the converted slot 2 view is rebound");
  assert.equal(processed.tabs.find(item => item.id === "new-ch2").channelIndex, 2);
  assert.equal(processed.tabs.find(item => item.id === "old-ch5").restored, true, "missing processed slots stay restored until materialized");
}

// Saved-asset links survive keep-config delete; detach vs remove-instances are distinct.
const boundSessions = sessionReducer(
  sessionReducer(initialSessionState, {
    type: "SESSION_CONNECTED",
    tab: tab("5", { id: "root-a", savedSessionId: "asset-a", instanceGroupId: "group-a", isContainer: true, configRevision: 2 }),
  }),
  {
    type: "SESSION_CONNECTED",
    tab: tab("5", { id: "root-a-child", parentId: "root-a", savedSessionId: "asset-a", instanceGroupId: "group-a", channelIndex: 0, state: "connected" }),
  },
);
const detachedKeep = sessionReducer(boundSessions, { type: "DETACH_SAVED_ASSETS", savedSessionIds: ["asset-a"], removeInstances: false });
assert.equal(detachedKeep.tabs.length, 2, "keep-config delete keeps running root and child instances");
assert.equal(detachedKeep.tabs.every(item => item.savedSessionId === null), true, "keep-config detaches live instances from the deleted asset");
const detachedRemove = sessionReducer(boundSessions, { type: "DETACH_SAVED_ASSETS", savedSessionIds: ["asset-a"], removeInstances: true });
assert.equal(detachedRemove.tabs.length, 0, "disconnect-and-delete removes every bound instance view");
assert.equal(detachedRemove.activeTabId, null);
const boundBack = sessionReducer(detachedKeep, { type: "BIND_INSTANCE_TO_ASSET", sessionId: "root-a", savedSessionId: "asset-b", configRevision: 3, definitionRevision: 4 });
assert.equal(boundBack.tabs.find(item => item.id === "root-a").savedSessionId, "asset-b");
assert.equal(boundBack.tabs.find(item => item.id === "root-a-child").savedSessionId, "asset-b", "binding a root binds its channels");
assert.equal(boundBack.tabs.find(item => item.id === "root-a").configRevision, 3);
assert.equal(boundBack.tabs.find(item => item.id === "root-a").definitionRevision, 4, "backend bind aligns the captured definition revision");

// A library snapshot rename refreshes restored placeholder and live-root labels.
const synced = sessionReducer(rootClosed, {
  type: "SYNC_ASSET_SUMMARIES",
  assets: [{ id: "asset-1", name: "Renamed asset", endpoint: "new-endpoint.example:22" }],
});
assert.equal(synced.tabs.find(item => item.id === "child").name, "Shell child", "restored channel placeholders keep their channel label; the parent asset name is shown by the hierarchy");
assert.equal(synced.tabs.find(item => item.id === "child").endpoint, "new-endpoint.example:22");
assert.equal(synced.tabs.find(item => item.id === "saved").name, "Renamed asset", "a detached live root keeps the edited asset display name in sync");

const started = (id, runtime = "2") => ({ session_id: "saved", runtime_id: runtime, transfer_id: id, protocol: "sftp", direction: "send" });
const progress = (id, runtime = "2") => ({ ...started(id, runtime), kind: "progress", file_name: "file.bin", bytes_done: 4, bytes_total: 8,
  bytes_per_second: 4, file_index: 0, total_files: 1, aggregate_bytes: 4, aggregate_total: 8, file_success: null, file_error: null });
const finished = (id, runtime = "2") => ({ ...started(id, runtime), success: true, cancelled: false, error: null, results: [] });
let transfers = transferReducer(initialTransferState, { type: "TASK_STARTED", payload: started("job") });
transfers = transferReducer(transfers, { type: "TASK_FINISHED", payload: finished("job") });
const terminal = transfers;
assert.strictEqual(transferReducer(transfers, { type: "TASK_PROGRESS", payload: progress("job") }), terminal, "late progress cannot restart a terminal task");
transfers = transferReducer(transfers, { type: "TASK_ACKNOWLEDGED", payload: started("job"), initialFiles: [{ fileName: "late.bin", status: "pending", bytesTransferred: 0, totalBytes: 8 }] });
assert.equal(transfers.tasksById.job.phase, "completed");
assert.equal(transfers.tasksById.job.files[0].status, "skipped", "an ACK arriving after finished must not leave pending files");
transfers = transferReducer(transfers, { type: "TASK_STARTED", payload: started("new-job", "3") });
transfers = transferReducer(transfers, { type: "TASK_DISCARD_SESSION", sessionId: "saved", runtimeId: "2" });
assert.equal(latestActiveTaskForSession(transfers, "saved")?.transferId, "new-job", "old disconnect preserves new-runtime activity");
transfers = transferReducer(transfers, { type: "TASK_FINISHED", payload: finished("new-job", "2") });
assert.equal(transfers.tasksById["new-job"].phase, "preparing", "wrong-runtime terminal event is ignored");
let sameRuntime = transferReducer(initialTransferState, { type: "TASK_STARTED", payload: started("A") });
sameRuntime = transferReducer(sameRuntime, { type: "TASK_FINISHED", payload: finished("A") });
sameRuntime = transferReducer(sameRuntime, { type: "TASK_STARTED", payload: started("B") });
const onlyB = sameRuntime;
sameRuntime = transferReducer(sameRuntime, { type: "TASK_ACKNOWLEDGED", payload: started("A") });
sameRuntime = transferReducer(sameRuntime, { type: "TASK_PROGRESS", payload: progress("A") });
assert.strictEqual(sameRuntime, onlyB, "a retired task cannot be recreated by its delayed ACK or progress");
assert.equal(reconnected.tabs[0].state, "connected", "transfer state cannot change connection health");

const cursor = new RuntimeEventCursor();
assert.equal(cursor.accept("1", true), true);
assert.equal(cursor.accept("1", false), true);
assert.equal(cursor.accept("1", true), false);
assert.equal(cursor.accept("2", true), true);
assert.equal(cursor.accept("1", false), false);
assert.equal(cursor.matches("2"), true);

// Resolve real promises out of order against the same production scope used by plugin queries.
const scope = new AsyncRequestScope();
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const results = [];
const first = deferred(); const firstCurrent = scope.begin();
const old = first.promise.then(value => { if (firstCurrent()) results.push(value); });
scope.invalidate(); // disconnect, including keepAlive stores
const second = deferred(); const secondCurrent = scope.begin();
const next = second.promise.then(value => { if (secondCurrent()) results.push(value); });
second.resolve("current"); first.resolve("retired");
await Promise.all([old, next]);
assert.deepEqual(results, ["current"]);
const earlier = scope.begin(); const latest = scope.begin();
assert.equal(earlier(), false, "only the latest status request can commit");
assert.equal(latest(), true);
scope.invalidate(); // permanent release
assert.equal(latest(), false);
assert.equal(new AsyncRequestScope().begin()(), true, "recreating an ID uses a distinct scope, without ABA");

// Execute the real plugin store; only Tauri IPC/event delivery is replaced.
function loadModule(path, requireMock) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  runInNewContext(code, { exports, require: requireMock, console, setTimeout, clearTimeout, Uint8Array, TextDecoder, TextEncoder, atob, btoa });
  return exports;
}
const noImports = name => { throw new Error(`Unexpected import: ${name}`); };
const lifecycle = loadModule("../src/core/session-lifecycle.ts", noImports);
// SessionContext encodes IPC payloads with the production base64 helpers; load the real module
// so the session-data frames in this test still decode exactly as they do at runtime.
const byteCodec = loadModule("../src/utils/byteCodec.ts", noImports);
// SessionContext routes disconnect through the runtime guard (D25); the pure
// projection module is safe to execute directly. No disconnect() call is made
// by this event-ordering harness, so the guard service is an inert stub here.
const runtimeGuard = loadModule("../src/core/runtime-guard.ts", noImports);

// SessionLibraryContext event ingress ordering: import publishes one authoritative
// embedded snapshot with resyncRequired:true; it must be applied directly, while
// malformed/gapped events still route to the authoritative resync path.
const libraryStateModule = await import("../src/core/session-library-state.ts");
const libraryEventModule = loadModule("../src/context/sessionLibraryEvent.ts", name => {
  if (name.includes("session-library-state")) return libraryStateModule;
  return noImports(name);
});
const librarySummary = id => ({
  id, name: id, pluginId: "ssh", endpoint: `${id}.example.com:22`, targetDigest: `digest-${id}`,
  folderId: null, favorite: false, tagIds: [], transferEnabled: false, transferProtocol: null,
  sendBarEnabled: false, createdAt: 100, updatedAt: 100, lastUsedAt: null, useCount: 0,
  revision: 1, definitionRevision: 1,
});
const libraryChange = (sequence, extra = {}) => ({
  sequence, kind: "test", upsertedSessions: [], removedSessionIds: [],
  upsertedFolders: [], removedFolderIds: [], upsertedTags: [], removedTagIds: [],
  resyncRequired: false, ...extra,
});
let libraryEventState = libraryStateModule.snapshotLoaded(libraryStateModule.initialSessionLibraryState, {
  sequence: 1, folders: [], tags: [], sessions: [librarySummary("a")],
});
libraryEventState = libraryEventModule.applySessionLibraryEvent(
  libraryEventState,
  libraryChange(2, { upsertedSessions: [librarySummary("b")] }),
);
assert.equal(libraryEventState.appliedSequence, 2);
assert.equal(libraryEventState.highestObservedSequence, 2);
assert.equal(libraryEventState.snapshot.sessions.length, 2, "a gap-free library delta is folded into the snapshot");
const gappedState = libraryEventModule.applySessionLibraryEvent(libraryEventState, libraryChange(4, { upsertedSessions: [librarySummary("gap")] }));
assert.equal(gappedState.needsResync, true, "a sequence gap requests an authoritative resync");
assert.equal(gappedState.highestObservedSequence, 4, "a gap event advances the observation watermark");
const importedState = libraryEventModule.applySessionLibraryEvent(gappedState, libraryChange(6, {
  kind: "library_imported",
  resyncRequired: true,
  snapshot: { sequence: 6, folders: [], tags: [], sessions: [librarySummary("imported")] },
}));
assert.equal(importedState.status, "ready");
assert.equal(importedState.appliedSequence, 6, "an embedded import snapshot is applied directly");
assert.equal(importedState.highestObservedSequence, 6);
assert.equal(importedState.snapshot.sessions[0].id, "imported", "import apply replaces the catalog with the authoritative snapshot");
assert.equal(importedState.needsResync, false);
const malformedImportState = libraryEventModule.applySessionLibraryEvent(importedState, libraryChange(7, {
  resyncRequired: true,
  snapshot: { sequence: 7, folders: [], tags: [], sessions: [{ name: "missing id" }] },
}));
assert.equal(malformedImportState.needsResync, true, "a malformed embedded snapshot falls back to resync");
assert.equal(malformedImportState.highestObservedSequence, 7, "a malformed resync event still advances the watermark");
assert.equal(malformedImportState.appliedSequence, 6);

// Q8: resync events carrying stale embedded snapshots must never apply them or
// clear needsResync. The event's own sequence still advances the watermark.
const staleEmbeddedResync = libraryEventModule.applySessionLibraryEvent(importedState, libraryChange(8, {
  kind: "library_imported",
  resyncRequired: true,
  snapshot: { sequence: 7, folders: [], tags: [], sessions: [librarySummary("stale")] },
}));
assert.equal(staleEmbeddedResync.appliedSequence, 6, "a stale embedded snapshot never replaces the catalog");
assert.equal(staleEmbeddedResync.highestObservedSequence, 8, "the resync event still advances the watermark");
assert.equal(staleEmbeddedResync.needsResync, true, "a stale embedded snapshot cannot clear needsResync");
assert.equal(staleEmbeddedResync.snapshot.sessions[0].id, "imported");

const laggingResync = libraryEventModule.applySessionLibraryEvent(gappedState, libraryChange(5, {
  resyncRequired: true,
  snapshot: { sequence: 4, folders: [], tags: [], sessions: [librarySummary("lagging")] },
}));
assert.equal(laggingResync.appliedSequence, 2, "a gap keeps the catalog untouched until a covering snapshot arrives");
assert.equal(laggingResync.highestObservedSequence, 5, "the event sequence outranks its lagging embedded snapshot");
assert.equal(laggingResync.needsResync, true);
assert.equal(laggingResync.snapshot, gappedState.snapshot);

// Once an embedded resync snapshot covers the event and the prior watermark, it
// is applied directly and clears the pending resync.
const coveredResync = libraryEventModule.applySessionLibraryEvent(gappedState, libraryChange(5, {
  resyncRequired: true,
  snapshot: { sequence: 5, folders: [], tags: [], sessions: [librarySummary("covered")] },
}));
assert.equal(coveredResync.status, "ready");
assert.equal(coveredResync.appliedSequence, 5);
assert.equal(coveredResync.highestObservedSequence, 5);
assert.equal(coveredResync.needsResync, false);
assert.equal(coveredResync.snapshot.sessions[0].id, "covered");

// Real SessionLibraryProvider harness: only React scheduling and the Tauri event
// boundary are replaced. Snapshot IPC is a manual deferred queue so an in-flight
// refresh can be raced against a newer committed event deterministically.
function createSessionLibraryHarness() {
  const handlers = new Map();
  const snapshotRequests = [];
  const recordedLibraryStates = [];
  const effects = [];
  const react = {
    createContext: () => ({ Provider: "provider" }),
    useContext: () => null,
    useCallback: callback => callback,
    useRef: value => ({ current: value }),
    useEffect: effect => { effects.push(effect); },
    useMemo: factory => factory(),
    useState: initial => {
      let value = typeof initial === "function" ? initial() : initial;
      return [value, next => {
        value = typeof next === "function" ? next(value) : next;
        if (value && typeof value === "object" && "appliedSequence" in value && "needsResync" in value) {
          recordedLibraryStates.push(value);
        }
      }];
    },
  };
  const context = loadModule("../src/context/SessionLibraryContext.tsx", name => {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx: (_type, props) => ({ props }) };
    if (name === "@tauri-apps/api/event") return { listen: async (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    } };
    if (name === "../core/session-library-state") return libraryStateModule;
    if (name === "./sessionLibraryEvent") return libraryEventModule;
    if (name === "../core/session-library") return { SESSION_LIBRARY_CHANGED_EVENT: "session-library-changed" };
    if (name === "../core/session-library-selection") return { pruneLibrarySelection: previous => previous };
    if (name === "../services/sessionLibraryService") return {
      sessionLibraryService: {
        snapshot: () => new Promise((resolve, reject) => { snapshotRequests.push({ resolve, reject }); }),
      },
    };
    if (name === "../utils/appError") return { formatAppError: () => "formatted error" };
    return noImports(name);
  });
  context.SessionLibraryProvider({ children: null });
  const cleanups = effects.map(effect => effect());
  return {
    cleanups,
    emit(change) {
      const handler = handlers.get("session-library-changed");
      assert.ok(handler, "SessionLibraryProvider must subscribe to session-library-changed");
      handler({ payload: change });
    },
    latestState() {
      return recordedLibraryStates.at(-1);
    },
    pendingSnapshot() {
      const request = snapshotRequests.shift();
      assert.ok(request, "expected a pending session_library_snapshot request");
      return request;
    },
    snapshotCount() {
      return snapshotRequests.length;
    },
  };
}
const librarySnapshot = (sequence, ids) => ({
  sequence, folders: [], tags: [], sessions: ids.map(id => librarySummary(id)),
});

// Q8 regression: 10 applied -> gap event 12 starts a refresh that reads 12 ->
// commit 13 arrives while that refresh is in flight -> the stale snapshot 12 is
// rejected and a follow-up fetch loads 13. The reducer and provider must not
// permanently lose commit 13.
{
  const harness = createSessionLibraryHarness();
  try {
    await flush();
    assert.equal(harness.snapshotCount(), 1, "mount fetches one snapshot after subscribing");
    harness.pendingSnapshot().resolve(librarySnapshot(10, ["s10"]));
    await flush();
    let state = harness.latestState();
    assert.equal(state.status, "ready");
    assert.equal(state.appliedSequence, 10);
    assert.equal(state.highestObservedSequence, 10);
    assert.equal(state.needsResync, false);

    // Gap event 12 schedules an authoritative refresh; the backend read for that
    // refresh returns sequence 12 (covering the missing 11 and event 12).
    harness.emit(libraryChange(12, { upsertedSessions: [librarySummary("s12")] }));
    assert.equal(harness.snapshotCount(), 1, "a gap starts exactly one refresh");
    state = harness.latestState();
    assert.equal(state.appliedSequence, 10);
    assert.equal(state.highestObservedSequence, 12);
    assert.equal(state.needsResync, true);

    // Commit 13 is observed while that refresh is still in flight.
    harness.emit(libraryChange(13, { upsertedSessions: [librarySummary("s13")] }));
    state = harness.latestState();
    assert.equal(state.appliedSequence, 10, "the gap still blocks delta application");
    assert.equal(state.highestObservedSequence, 13, "the in-flight event still advances the watermark");
    assert.equal(state.needsResync, true);

    // The in-flight refresh returns snapshot 12. It predates observed commit 13,
    // so it is rejected and the provider immediately issues a follow-up fetch.
    harness.pendingSnapshot().resolve(librarySnapshot(12, ["s10", "s12"]));
    await flush();
    state = harness.latestState();
    assert.equal(state.appliedSequence, 10, "a stale refresh snapshot is not applied");
    assert.equal(state.snapshot.sessions.some(session => session.id === "s12"), false);
    assert.equal(state.needsResync, true, "a stale refresh snapshot never clears needsResync");
    assert.equal(state.highestObservedSequence, 13);
    assert.equal(harness.snapshotCount(), 1, "a follow-up refresh is scheduled after the stale result");

    // The follow-up snapshot covers commit 13; the catalog catches up and the
    // resync flag clears without needing event 13 to be replayed.
    harness.pendingSnapshot().resolve(librarySnapshot(13, ["s10", "s12", "s13"]));
    await flush();
    state = harness.latestState();
    assert.equal(state.status, "ready");
    assert.equal(state.appliedSequence, 13);
    assert.equal(state.highestObservedSequence, 13);
    assert.equal(state.needsResync, false);
    assert.deepEqual(state.snapshot.sessions.map(session => session.id), ["s10", "s12", "s13"]);
    assert.equal(harness.snapshotCount(), 0, "no further refresh is needed once the catalog covers the watermark");
  } finally {
    for (const cleanup of harness.cleanups) cleanup?.();
  }
}

// Q8 startup race: a gap observed while the initial snapshot read is in flight
// must not be cleared by the older snapshot; the provider follows up.
{
  const harness = createSessionLibraryHarness();
  try {
    await flush();
    assert.equal(harness.snapshotCount(), 1, "mount fetches one snapshot after subscribing");
    harness.emit(libraryChange(2, { upsertedSessions: [librarySummary("s2")] }));
    let state = harness.latestState();
    assert.equal(state.appliedSequence, 0);
    assert.equal(state.highestObservedSequence, 2);
    assert.equal(state.needsResync, true);

    harness.pendingSnapshot().resolve(librarySnapshot(1, ["s1"]));
    await flush();
    state = harness.latestState();
    assert.equal(state.snapshot, null, "the pre-event initial snapshot is rejected");
    assert.equal(state.appliedSequence, 0);
    assert.equal(state.needsResync, true);
    assert.equal(harness.snapshotCount(), 1, "the initial refresh schedules a follow-up for the observed gap");

    harness.pendingSnapshot().resolve(librarySnapshot(2, ["s2"]));
    await flush();
    state = harness.latestState();
    assert.equal(state.appliedSequence, 2);
    assert.equal(state.highestObservedSequence, 2);
    assert.equal(state.needsResync, false);
    assert.deepEqual(state.snapshot.sessions.map(session => session.id), ["s2"]);
    assert.equal(harness.snapshotCount(), 0);
  } finally {
    for (const cleanup of harness.cleanups) cleanup?.();
  }
}

// A refresh snapshot that already covers the event observed while it was in
// flight is accepted, and no redundant follow-up fetch is issued.
{
  const harness = createSessionLibraryHarness();
  try {
    await flush();
    harness.pendingSnapshot().resolve(librarySnapshot(10, ["s10"]));
    await flush();
    harness.emit(libraryChange(12, { upsertedSessions: [librarySummary("s12")] }));
    assert.equal(harness.snapshotCount(), 1);
    harness.emit(libraryChange(13, { upsertedSessions: [librarySummary("s13")] }));
    harness.emit(libraryChange(12, { upsertedSessions: [librarySummary("s12")] }));
    harness.pendingSnapshot().resolve(librarySnapshot(13, ["s10", "s12", "s13"]));
    await flush();
    const state = harness.latestState();
    assert.equal(state.appliedSequence, 13);
    assert.equal(state.highestObservedSequence, 13);
    assert.equal(state.needsResync, false);
    assert.equal(harness.snapshotCount(), 0, "a covering in-flight snapshot needs no extra follow-up fetch");
  } finally {
    for (const cleanup of harness.cleanups) cleanup?.();
  }
}

// Run the production event ingress, with only React scheduling and Tauri boundaries replaced.
const sessionHandlers = new Map();
const sessionEffects = [];
const ipcCalls = [];
const connectOutcomes = [];
const getTabsOutcomes = [];
const openChannelOutcomes = [];
const sessionContext = loadModule("../src/context/SessionContext.tsx", name => {
  if (name === "react") return {
    createContext: () => ({ Provider: "provider" }), useContext: () => null,
    useCallback: callback => callback, useRef: value => ({ current: value }),
    useEffect: effect => sessionEffects.push(effect),
    useState: initial => {
      let value = typeof initial === "function" ? initial() : initial;
      return [value, next => { value = typeof next === "function" ? next(value) : next; }];
    },
  };
  if (name === "react/jsx-runtime") return { jsx: (_type, props) => ({ props }) };
  if (name.includes("session-lifecycle")) return lifecycle;
  if (name.includes("runtime-guard")) return runtimeGuard;
  if (name.includes("runtimeGuardService")) return {
    getRuntimeGuardSummary: async () => ({ activeRootCount: 0, activeTaskCount: 0, roots: [] }),
    shutdownAllSessionsForExit: async () => ({ closedRoots: 0, failed: [] }),
  };
  if (name.includes("byteCodec")) return byteCodec;
  if (name.includes("session-state")) return { initialSessionState, sessionReducer };
  if (name.includes("session-views")) return sessionViews;
  if (name.includes("sessionLibraryService")) return {
    sessionLibraryService: {
      get: async id => ({
        id,
        name: "Bound asset",
        pluginId: "dummy",
        endpoint: "new-host:22",
        params: { bound: true },
        transferEnabled: false,
        transferProtocol: null,
        sendBarEnabled: false,
        revision: 7,
        definitionRevision: 0,
      }),
      bindInstance: async (sessionId, savedSessionId) => ({
        savedSessionId,
        definition: {},
        revision: 4,
        persisted: true,
      }),
      updateConfig: async () => { throw new Error("sessionLibraryService.updateConfig is not used by lifecycle event tests"); },
    },
  };
  if (name.includes("plugin-registry")) return { pluginRegistry: { get: () => undefined, resolveSessionOptions: () => ({}) } };
  if (name.includes("usePluginSessionStore")) return { releaseSessionStore: () => {} };
  if (name.includes("i18n")) return { default: { t: key => key } };
  if (name.includes("utils/appError")) return { formatAppError: () => "formatted error", appErrorDetail: () => "formatted detail" };
  if (name.includes("utils/localError")) return { frontendError: code => ({ code }) };
  if (name === "@tauri-apps/api/core") return { invoke: (command, args) => {
    ipcCalls.push({ command, args });
    if (command === "connect_session") {
      const outcome = connectOutcomes.shift();
      if (outcome?.mode === "reject") return Promise.reject(outcome.error ?? new Error("connect failed"));
      return Promise.resolve(outcome?.runtimeId ?? "runtime-new");
    }
    if (command === "get_tabs") {
      const outcome = getTabsOutcomes.shift();
      if (outcome?.mode === "reject") return Promise.reject(outcome.error ?? new Error("get_tabs failed"));
      return Promise.resolve(outcome ?? []);
    }
    if (command === "open_channel") {
      const outcome = openChannelOutcomes.shift();
      if (outcome?.mode === "reject") return Promise.reject(outcome.error ?? new Error("open channel failed"));
      return Promise.resolve(outcome?.channelId ?? `channel-${args.channelIndex}`);
    }
    return new Promise(() => {});
  } };
  if (name === "@tauri-apps/api/event") return { listen: async (event, handler) => {
    sessionHandlers.set(event, handler); return () => sessionHandlers.delete(event);
  } };
  return noImports(name);
});
const contextValue = sessionContext.SessionProvider({ children: null }).props.value;
const sessionCleanups = sessionEffects.map(effect => effect());
await flush();
const sessionEvent = (name, payload) => {
  assert.ok(sessionHandlers.has(name), `production listener missing: ${name}`);
  sessionHandlers.get(name)({ payload });
};
const connectedPayload = (id, runtimeId, parentId = null) => ({
  session_id: id, runtime_id: runtimeId, parent_id: parentId,
  plugin_id: "dummy", connection_type: "dummy", endpoint: "local", params: {},
});
const delivered = [];
contextValue.onSessionData((id, bytes) => delivered.push([id, new TextDecoder().decode(bytes)]));
sessionEvent("session-connected", connectedPayload("root", "1"));
sessionEvent("session-connected", connectedPayload("terminal", "1", "root"));
sessionEvent("channel-closed", { channel_id: "terminal", parent_id: "root", runtime_id: "1", disconnect_info: processExit });
sessionEvent("session-disconnected", { session_id: "root", runtime_id: "1", disconnect_info: rootEof });
sessionEvent("session-data", { session_id: "terminal", runtime_id: "1", data_b64: btoa("final diagnostic") });
assert.deepEqual(delivered, [["terminal", "final diagnostic"]], "EOF cannot discard a current-runtime queued tail batch");
sessionEvent("session-connected", connectedPayload("root", "2"));
sessionEvent("session-data", { session_id: "terminal", runtime_id: "1", data_b64: btoa("retired child") });
sessionEvent("session-data", { session_id: "root", runtime_id: "1", data_b64: btoa("retired root") });
assert.equal(delivered.length, 1, "reconnect still rejects all retired-runtime batches");

// ── D23/D48: connect_session request semantics (saved latest / preserved original / temporary / Save-As bind) ──
const eventConnected = (sessionId, runtimeId, extra = {}) => sessionEvent("session-connected", {
  session_id: sessionId,
  runtime_id: runtimeId,
  plugin_id: "dummy",
  connection_type: "dummy",
  endpoint: "local",
  params: {},
  saved_session_id: null,
  ...extra,
});
const lastConnectCall = () => {
  for (let index = ipcCalls.length - 1; index >= 0; index -= 1) {
    if (ipcCalls[index].command === "connect_session") return ipcCalls[index].args.request;
  }
  throw new Error("connect_session was not invoked");
};
// Saved asset, new independent instance: preserveCaptured=false + savedSessionId + fresh SessionId UUID.
connectOutcomes.push({ runtimeId: "runtime-10" });
const newSavedResult = await contextValue.connectInstance({
  sessionId: "uuid-a", savedSessionId: "asset-1", preserveCaptured: false,
  endpoint: "host:22", params: {}, name: "Asset A", pluginId: "dummy", configRevision: 4, definitionRevision: 2,
});
assert.equal(newSavedResult, "runtime-10");
assert.deepEqual(
  { sessionId: lastConnectCall().sessionId, savedSessionId: lastConnectCall().savedSessionId, preserveCaptured: lastConnectCall().preserveCaptured },
  { sessionId: "uuid-a", savedSessionId: "asset-1", preserveCaptured: false },
  "new saved instance connects with its fresh SessionId and explicit latest-config semantics",
);
eventConnected("uuid-a", "10", { saved_session_id: "asset-1", name: "Asset A" });
sessionEvent("session-disconnected", { session_id: "uuid-a", runtime_id: "10", reason: "network lost", disconnect_info: null });

// Original reconnect for a previously connected handle: preserveCaptured=true + matching savedSessionId.
connectOutcomes.push({ runtimeId: "runtime-11" });
const originalResult = await contextValue.reconnectSession("uuid-a");
assert.equal(originalResult, "runtime-11");
assert.equal(lastConnectCall().preserveCaptured, true, "original reconnect must preserve the captured target");
assert.equal(lastConnectCall().savedSessionId, "asset-1", "preserved reconnect passes the matching saved link");
assert.equal(lastConnectCall().sessionId, "uuid-a", "preserved reconnect reuses the same runtime SessionId");
eventConnected("uuid-a", "11", { saved_session_id: "asset-1" });

// Temporary instance: connect with savedSessionId null, then Save-As binds the existing runtime handle in the backend.
connectOutcomes.push({ runtimeId: "runtime-20" });
await contextValue.connectInstance({
  sessionId: "uuid-b", savedSessionId: null, preserveCaptured: false,
  endpoint: "temp-host:22", params: { draft: 1 }, name: "Temporary", pluginId: "dummy",
});
assert.equal(lastConnectCall().savedSessionId, null, "temporary instances never pass a savedSessionId");
eventConnected("uuid-b", "20", { saved_session_id: null });
assert.equal(await contextValue.bindInstanceToAsset("uuid-b", "asset-new", 7, 4), true);
sessionEvent("session-disconnected", { session_id: "uuid-b", runtime_id: "20", reason: "closed", disconnect_info: null });
connectOutcomes.push({ runtimeId: "runtime-21" });
const boundResult = await contextValue.reconnectSession("uuid-b");
assert.equal(boundResult, "runtime-21");
assert.equal(lastConnectCall().preserveCaptured, true, "after backend bind, original reconnect preserves the captured temporary target");
assert.equal(lastConnectCall().savedSessionId, "asset-new", "the preserved reconnect carries the newly bound saved asset");
assert.equal(lastConnectCall().endpoint, "local", "preserved reconnect keeps the captured event target instead of loading latest config");
eventConnected("uuid-b", "21", { saved_session_id: "asset-new", name: "Bound asset" });

// A failed first attempt leaves a disconnected tab with no backend handle; its retry uses latest config, not preserveCaptured.
connectOutcomes.push({ mode: "reject", error: new Error("dial failed") });
const failedFirst = await contextValue.connectInstance({
  sessionId: "uuid-c", savedSessionId: "asset-new", preserveCaptured: false,
  endpoint: "bad-host:22", params: { draft: 2 }, name: "Failed first", pluginId: "dummy",
});
assert.equal(failedFirst, null);
connectOutcomes.push({ runtimeId: "runtime-22" });
const recoveredResult = await contextValue.reconnectSession("uuid-c");
assert.equal(recoveredResult, "runtime-22");
assert.equal(lastConnectCall().preserveCaptured, false, "a never-connected instance has no captured handle to preserve");
assert.equal(lastConnectCall().savedSessionId, "asset-new");
assert.equal(lastConnectCall().endpoint, "new-host:22");
eventConnected("uuid-c", "22", { saved_session_id: "asset-new" });

// ── Q3: workspace-owned channel slots materialize restored groups and direct reconnects ──
ipcCalls.length = 0;
connectOutcomes.length = 0;
getTabsOutcomes.length = 0;
openChannelOutcomes.length = 0;
const openChannelCalls = () => ipcCalls.filter(call => call.command === "open_channel");
const openChannelArgs = () => openChannelCalls().map(call => ({
  sessionId: call.args.sessionId,
  runtimeId: call.args.runtimeId,
  elevated: call.args.elevated,
  channelIndex: call.args.channelIndex,
}));
const resetWorkspace = (tabs, activeTabId = null) => {
  contextValue.restoreWorkspaceTabs(tabs, activeTabId);
};
const restoredRootTab = (id, groupId, extra = {}) => ({
  id, runtimeId: null, name: "Saved slots", connection_type: "dummy", pluginId: "dummy", endpoint: "host:22",
  state: "disconnected", params: {}, stats: { txBytes: 0, rxBytes: 0 }, connectedAt: null,
  parentId: null, elevated: false, savedSessionId: "asset-slots", instanceGroupId: groupId,
  restored: true, offlineOpened: false, configRevision: 1, definitionRevision: 0, ...extra,
});
const restoredChannelTab = (id, rootId, channelIndex, extra = {}) => ({
  id, runtimeId: null, name: `Channel ${channelIndex + 1}`, connection_type: "dummy", pluginId: "dummy", endpoint: "host:22",
  state: "disconnected", stats: { txBytes: 0, rxBytes: 0 }, connectedAt: null,
  parentId: rootId, channelIndex, elevated: false, savedSessionId: "asset-slots",
  instanceGroupId: "group-slots", restored: true, offlineOpened: false, configRevision: 1, definitionRevision: 0, ...extra,
});

// Restored group whose saved slots start at 2/5: slot 2 becomes the connector's first channel
// (initialChannelIndex) and slot 5 is opened explicitly with the root runtime id from get_tabs.
{
  const rootId = "restore-root";
  resetWorkspace([
    restoredRootTab(rootId, "group-slots"),
    restoredChannelTab("restore-ch2", rootId, 2),
    restoredChannelTab("restore-ch5", rootId, 5),
  ], "restore-ch2");
  connectOutcomes.push({ runtimeId: rootId });
  getTabsOutcomes.push([{ id: rootId, runtimeId: "runtime-30", state: "connected" }]);
  const result = await contextValue.connectInstance({
    sessionId: rootId, savedSessionId: "asset-slots", preserveCaptured: false,
    endpoint: "host:22", params: {}, name: "Saved slots", pluginId: "dummy",
    initialChannelIndex: 2, channelIndexes: [2, 5],
  });
  assert.equal(result, rootId, "connect_session returns the root SessionId");
  assert.equal(lastConnectCall().initialChannelIndex, 2, "lowest saved slot is the initial channel index, not auto 0");
  assert.equal(ipcCalls.some(call => call.command === "get_tabs"), true, "remaining slots resolve the root runtime via get_tabs");
  assert.deepEqual(openChannelArgs(), [
    { sessionId: rootId, runtimeId: "runtime-30", elevated: false, channelIndex: 5 },
  ], "remaining saved slot opens explicitly with the saved channelIndex and root runtimeId");
  assert.equal(openChannelCalls().some(call => call.args.channelIndex === 0), false, "no auto channel 0 is opened for a higher-slot group");
  // Materialized children bind the restored placeholders by their saved slots.
  eventConnected(rootId, "runtime-30", { saved_session_id: "asset-slots", name: "Saved slots", is_container: true });
  sessionEvent("session-connected", {
    session_id: "live-ch2", runtime_id: "runtime-30", parent_id: rootId, channel_index: 2,
    plugin_id: "dummy", connection_type: "dummy", endpoint: "host:22", params: {},
    saved_session_id: "asset-slots",
  });
  sessionEvent("session-connected", {
    session_id: "live-ch5", runtime_id: "runtime-30", parent_id: rootId, channel_index: 5,
    plugin_id: "dummy", connection_type: "dummy", endpoint: "host:22", params: {},
    saved_session_id: "asset-slots",
  });
}

// Direct reconnect of a disconnected instance with existing processed child views (retained
// non-restored disconnected rows) derives the saved slots from those views, sends the lowest
// as initialChannelIndex, and opens the remaining slots explicitly.
{
  ipcCalls.length = 0;
  const rootId = "direct-root";
  resetWorkspace([
    restoredRootTab(rootId, "group-direct", { restored: false, state: "disconnected", connectedAt: 1 }),
    restoredChannelTab("direct-ch2", rootId, 2, {
      restored: false, state: "disconnected", runtimeId: "runtime-old", connectedAt: 1,
      instanceGroupId: "group-direct", savedSessionId: "asset-slots",
    }),
    restoredChannelTab("direct-ch5", rootId, 5, {
      restored: false, state: "disconnected", runtimeId: "runtime-old", connectedAt: 1,
      instanceGroupId: "group-direct", savedSessionId: "asset-slots",
    }),
  ]);
  connectOutcomes.push({ runtimeId: rootId });
  getTabsOutcomes.push([{ id: rootId, runtimeId: "runtime-31", state: "connected" }]);
  const result = await contextValue.reconnectSession(rootId);
  assert.equal(result, rootId);
  assert.equal(lastConnectCall().preserveCaptured, true, "direct reconnect keeps captured-target semantics");
  assert.equal(lastConnectCall().initialChannelIndex, 2, "direct reconnect uses the lowest existing channel slot");
  assert.deepEqual(openChannelArgs(), [
    { sessionId: rootId, runtimeId: "runtime-31", elevated: false, channelIndex: 5 },
  ], "direct reconnect explicitly opens the remaining processed channel slot");
  // The new root generation converts the processed views to placeholders, then rebinds them by slot.
  eventConnected(rootId, "runtime-31", { saved_session_id: "asset-slots", is_container: true });
  sessionEvent("session-connected", {
    session_id: "direct-live-ch2", runtime_id: "runtime-31", parent_id: rootId, channel_index: 2,
    plugin_id: "dummy", connection_type: "dummy", endpoint: "host:22", params: {},
    saved_session_id: "asset-slots",
  });
  sessionEvent("session-connected", {
    session_id: "direct-live-ch5", runtime_id: "runtime-31", parent_id: rootId, channel_index: 5,
    plugin_id: "dummy", connection_type: "dummy", endpoint: "host:22", params: {},
    saved_session_id: "asset-slots",
  });
}

// A failed runtime lookup must not turn into a silent partial restore: the root connect still
// succeeds, no slot is opened with a guessed runtime, and the provider reports the incomplete
// channel materialization instead of pretending every saved channel came back.
{
  ipcCalls.length = 0;
  const rootId = "restore-no-tabs";
  resetWorkspace([
    restoredRootTab(rootId, "group-no-tabs"),
    restoredChannelTab("restore-no-tabs-ch2", rootId, 2),
    restoredChannelTab("restore-no-tabs-ch5", rootId, 5),
  ]);
  connectOutcomes.push({ runtimeId: rootId });
  getTabsOutcomes.push({ mode: "reject", error: new Error("get_tabs failed") });
  const result = await contextValue.connectInstance({
    sessionId: rootId, savedSessionId: "asset-slots", preserveCaptured: false,
    endpoint: "host:22", params: {}, name: "Saved slots", pluginId: "dummy",
    initialChannelIndex: 2, channelIndexes: [2, 5],
  });
  assert.equal(result, rootId, "the root connect result is still reported after a failed channel lookup");
  assert.equal(openChannelCalls().length, 0, "remaining saved slots are never opened with a guessed runtime id");
}

// Fresh connect without any existing channel view keeps historical auto channel numbering.
{
  ipcCalls.length = 0;
  resetWorkspace([]);
  connectOutcomes.push({ runtimeId: "fresh-root" });
  const result = await contextValue.connectInstance({
    sessionId: "fresh-root", savedSessionId: null, preserveCaptured: false,
    endpoint: "host:22", params: {}, name: "Fresh", pluginId: "dummy",
  });
  assert.equal(result, "fresh-root");
  assert.equal(lastConnectCall().initialChannelIndex, null, "fresh connects keep backend auto slot allocation");
  assert.equal(openChannelCalls().length, 0, "fresh connects open no explicit channels");
  assert.equal(ipcCalls.some(call => call.command === "get_tabs"), false, "fresh connects do not need a get_tabs lookup");
}

  for (const cleanup of sessionCleanups) cleanup?.();

const model = loadModule("../src/plugins/rtt/model.ts", noImports);
const handlers = new Map();
const requests = new Map();
const rtt = loadModule("../src/plugins/rtt/runtime-store.ts", name => {
  if (name.includes("session-lifecycle")) return lifecycle;
  if (name.includes("utils/appError")) return { formatAppError: () => "formatted error" };
  if (name.includes("utils/localError")) return { frontendError: code => ({ code }) };
  if (name === "./model") return model;
  if (name === "@tauri-apps/api/core") return { invoke: command => new Promise((resolve, reject) => {
    const queue = requests.get(command) ?? [];
    queue.push({ resolve, reject }); requests.set(command, queue);
  }) };
  if (name === "@tauri-apps/api/event") return { listen: async (event, handler) => {
    handlers.set(event, handler); return () => handlers.delete(event);
  } };
  return noImports(name);
});
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
const takeRequest = command => {
  const request = requests.get(command)?.shift();
  assert.ok(request, `${command} must have reached the mocked IPC boundary`);
  return request;
};
const snapshot = (phase, generation = 1) => ({ generation, phase, channels: [], last_error: null });
const query = rtt.refreshRttRuntime("s");
await flush();
handlers.get("rtt-event")({ payload: { session_id: "s", kind: "snapshot", snapshot: snapshot("faulted") } });
takeRequest("rtt_snapshot").resolve(snapshot("running"));
await query;
assert.equal(rtt.rttRuntimeStore.getSnapshot("s").snapshot.phase, "faulted", "a same-generation query cannot overwrite a later terminal event");

const oldHistory = rtt.ensureRttHistory("s", 0);
const oldSystemView = rtt.ensureSystemViewHistory("s", 0);
const oldClear = rtt.clearSystemView("s", 0);
await flush();
rtt.rttRuntimeStore.release("s");
takeRequest("rtt_history").reject(new Error("retired history"));
takeRequest("rtt_systemview_snapshot").reject(new Error("retired SystemView"));
takeRequest("rtt_systemview_history").resolve({ generation: 1, events: [] });
takeRequest("rtt_systemview_clear").resolve();
await Promise.all([oldHistory, oldSystemView, oldClear]);
assert.equal(rtt.rttRuntimeStore.getSnapshot("s").snapshot, null);
assert.equal(rtt.rttRuntimeStore.getSnapshot("s").error, null, "released requests cannot recreate the plugin store");
handlers.get("rtt-event")({ payload: { session_id: "s", kind: "snapshot", snapshot: snapshot("running") } });
assert.equal(rtt.rttRuntimeStore.getSnapshot("s").snapshot, null, "late events cannot recreate a released registration");

const earlierQuery = rtt.refreshRttRuntime("s");
await flush();
const earlierRequest = takeRequest("rtt_snapshot");
const latestQuery = rtt.refreshRttRuntime("s");
await flush();
takeRequest("rtt_snapshot").resolve(snapshot("running", 3));
await latestQuery;
earlierRequest.resolve(snapshot("running", 2));
await earlierQuery;
assert.equal(rtt.rttRuntimeStore.getSnapshot("s").snapshot.generation, 3, "new registration only accepts its latest request");
rtt.rttRuntimeStore.release("s");

const streamDisplay = loadModule("../src/utils/streamDisplay.ts", noImports);
const presentation = loadModule("../src/plugins/network/presentation.ts", name => name.includes("streamDisplay") ? streamDisplay : noImports(name));
const networkHandlers = new Map();
const networkRequests = [];
const network = loadModule("../src/plugins/network/runtime-store.ts", name => {
  if (name.includes("session-lifecycle")) return lifecycle;
  if (name.includes("utils/localError")) return { frontendError: code => ({ code }) };
  if (name.includes("streamDisplay")) return streamDisplay;
  if (name === "./presentation") return presentation;
  if (name === "@tauri-apps/api/core") return { invoke: (command, args) => new Promise(resolve => networkRequests.push({ command, args, resolve })) };
  if (name === "@tauri-apps/api/event") return { listen: async (event, callback) => {
    networkHandlers.set(event, callback); return () => networkHandlers.delete(event);
  } };
  return noImports(name);
});
const networkEvent = (name, payload) => networkHandlers.get(name)({ payload });
const connectNetwork = runtimeId => {
  networkEvent("netdbg-peer-joined", { session_id: "n", runtime_id: runtimeId, peer_id: `peer-${runtimeId}`, peer_name: "Peer", peer_addr: "127.0.0.1:1" });
  networkEvent("session-connected", { session_id: "n", runtime_id: runtimeId, plugin_id: "network", params: { transport: "tcp", encoding: "utf-8" } });
};
await network.prepareNetworkRuntime("n");
connectNetwork("1");
networkEvent("session-data", { session_id: "peer-1", runtime_id: "1", data_b64: btoa("FIRST-PACKET\n") });
assert.equal(network.getNetworkRuntime("n").frames["peer-1"][0].text, "FIRST-PACKET", "early RX is retained before any React view subscribes");
await flush();
const staleStatsQuery = networkRequests.shift();
networkEvent("session-stats", { tab_id: "peer-1", runtime_id: "1", tx_bytes: 0, rx_bytes: 100 });
staleStatsQuery.resolve({ runtime_id: "1", peers: [{ peer_id: "peer-1", name: "Peer", addr: "127.0.0.1:1", state: "connected", tx_bytes: 0, rx_bytes: 0 }] });
await flush();
assert.equal(network.getNetworkRuntime("n").peers[0].rxBytes, 100, "a stale peer query cannot roll back newer live statistics");
networkEvent("netdbg-peer-left", { session_id: "n", runtime_id: "1", peer_id: "peer-1", rx_bytes: 100 });
networkEvent("session-data", { session_id: "peer-1", runtime_id: "1", data_b64: btoa("FINAL-BATCH\n") });
assert.equal(network.getNetworkRuntime("n").frames["peer-1"].at(-1).text, "FINAL-BATCH", "a closed server peer retains routing for its final batched data");
const retiredRefresh = network.refreshNetworkPeers("n");
await flush();
const retiredPeerQuery = networkRequests.shift();
assert.equal(retiredPeerQuery.command, "list_network_peers");
networkEvent("session-data", { session_id: "peer-1", runtime_id: "1", data_b64: btoa("pending frame") });
network.networkRuntimeStore.release("n");
retiredPeerQuery.resolve({ runtime_id: "1", peers: [] });
await retiredRefresh;
networkEvent("netdbg-peer-joined", { session_id: "n", runtime_id: "1", peer_id: "retired-peer" });
await new Promise(resolve => setTimeout(resolve, 75));
assert.equal(Object.keys(network.getNetworkRuntime("n").frames).length, 0, "release cancels pending framers and rejects late peer queries/events");
await network.prepareNetworkRuntime("n");
connectNetwork("2");
networkEvent("session-data", { session_id: "peer-1", runtime_id: "1", data_b64: btoa("retired\n") });
assert.equal(Object.keys(network.getNetworkRuntime("n").frames).length, 0);
await network.sendNetworkData({ sessionId: "n", runtimeId: "2", params: { transport: "tcp" }, data: "original text", sendDefault: async () => new TextEncoder().encode("actual-wire-bytes") });
assert.equal(network.getNetworkRuntime("n").frames["peer-2"][0].text, "actual-wire-bytes", "TX projection uses confirmed wire bytes");
networkEvent("session-connected", { session_id: "n", runtime_id: "3", plugin_id: "network", params: { transport: "udp" } });
networkEvent("session-data", { session_id: "n", runtime_id: "3", source_addr: "127.0.0.1:2", data_b64: btoa("udp") });
assert.equal(network.getNetworkRuntime("n").packets[0].text, "udp");
assert.equal(network.getNetworkRuntime("n").rxPackets, 1);
network.networkRuntimeStore.release("n");
for (const request of networkRequests) request.resolve(null);
await flush();

console.log("Session lifecycle: runtime identity, child ownership, transfer terminal state, query races and real RTT/Network store regressions passed.");
