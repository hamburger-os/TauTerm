/**
 * D25/D51 runtime guard contracts:
 * - disconnect preflight (root/child task resolution, no-task silence, bypass wiring),
 * - exit guard (clean direct close, tasks, unsaved editor, failure retention, cleanup),
 * - shared WorkGuardDialog/theme/aria contracts and backend command wiring.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  GUARD_STALE_ERROR_CODE,
  RUNTIME_GUARD_COMMANDS,
  buildDisconnectSummaryLines,
  buildExitSummaryLines,
  createUnknownExitDecision,
  evaluateDisconnectGuard,
  evaluateExitGuard,
  guardRootConfirmationStillCovers,
  guardRootWorkCoveredBy,
  guardWorkVector,
  isGuardConflictError,
  isGuardStaleError,
  listLocalRuntimeRootIds,
  planExitCleanup,
  resolveRootSessionId,
  rootHasActiveTasks,
  rootTaskCounts,
  sanitizeRuntimeGuardSummary,
  sanitizeShutdownResult,
} from "../src/core/runtime-guard.ts";

const ROOT = process.cwd();
const source = rel => readFile(path.join(ROOT, rel), "utf8");

const root = (id, overrides = {}) => ({
  sessionId: id,
  runtimeId: `runtime-${id}`,
  name: `Session ${id}`,
  pluginId: "ssh",
  savedSessionId: null,
  state: "connected",
  transferActive: false,
  pendingTransferCount: 0,
  runningScripts: 0,
  childCount: 0,
  activities: [],
  ...overrides,
});
const summary = (roots, overrides = {}) => ({
  activeRootCount: roots.filter(item => item.state === "connected").length,
  activeTaskCount: roots.reduce((sum, item) => sum + item.pendingTransferCount + item.runningScripts, 0),
  guardRevision: 7,
  roots,
  ...overrides,
});

/* ── DTO sanitization / task aggregation ─────────────────────────────────── */
assert.equal(RUNTIME_GUARD_COMMANDS.summary, "get_runtime_guard_summary");
assert.equal(RUNTIME_GUARD_COMMANDS.shutdown, "shutdown_all_sessions_for_exit");
const sanitized = sanitizeRuntimeGuardSummary({
  activeRootCount: "bad",
  activeTaskCount: -4,
  guardRevision: "12",
  roots: [
    null,
    { sessionId: "" },
    {
      sessionId: "r1", runtimeId: "rt1", name: "Root 1", pluginId: "ssh", savedSessionId: null,
      state: "weird", transferActive: true, pendingTransferCount: -2, runningScripts: "3",
      childCount: "2", activities: [{ kind: "transfer", count: 2 }, { kind: "script", count: 1 }, { kind: "bogus", count: 9 }, { kind: "script", count: 0 }],
    },
  ],
});
assert.equal(sanitized.roots.length, 1, "invalid roots are dropped");
assert.equal(sanitized.roots[0].state, "connected", "unknown state falls back to connected");
assert.equal(sanitized.roots[0].pendingTransferCount, 2, "activity totals back up missing transfer counts");
assert.equal(sanitized.roots[0].runningScripts, 3, "string script counts are coerced to positive integers");
assert.deepEqual(sanitized.roots[0].activities.map(item => item.kind), ["transfer", "script"], "transfer activities sort before scripts and malformed kinds are dropped");
assert.equal(sanitized.activeRootCount, 1, "missing activeRootCount is derived");
assert.equal(sanitized.activeTaskCount, 5, "missing activeTaskCount is derived from sanitized roots");
assert.equal(sanitized.guardRevision, 12, "the backend guard revision is preserved as a number");
assert.equal(sanitizeRuntimeGuardSummary({}).guardRevision, 0, "missing guardRevision falls back to 0");
assert.equal(sanitizeRuntimeGuardSummary({ guardRevision: -3 }).guardRevision, 0, "negative guardRevision is rejected");
assert.equal(sanitizeRuntimeGuardSummary({ guardRevision: "bogus" }).guardRevision, 0, "malformed guardRevision is rejected");
assert.equal(GUARD_STALE_ERROR_CODE, "session_guard_stale");
assert.equal(isGuardStaleError({ code: "session_guard_stale", detail: "changed" }), true);
assert.equal(isGuardStaleError({ code: "session_work_active" }), false);
assert.equal(isGuardStaleError(new Error("session_guard_stale")), false, "only the structured envelope code counts");
assert.equal(isGuardStaleError(null), false);
assert.equal(isGuardConflictError({ code: "session_guard_stale" }), true);
assert.equal(isGuardConflictError({ code: "session_work_active" }), true, "uncovered active work is a guard conflict too");
assert.equal(isGuardConflictError({ code: "session_cleanup_failed" }), false);
assert.equal(isGuardConflictError(null), false);
const pluginTasks = sanitizeRuntimeGuardSummary({
  roots: [{
    sessionId: "plugin-root", runtimeId: "1", state: "connected", draining: true,
    pendingTransferCount: 0, runningScripts: 0,
    activities: [
      { kind: "journald", label: "journald stream", count: 1 },
      { kind: "modbus_watch", count: 2 },
      { kind: "trdp_capture", count: 1 },
      { kind: "other-plugin", count: 9 },
    ],
  }],
});
assert.deepEqual(pluginTasks.roots[0].activities.map(item => item.kind), ["journald", "modbus_watch", "trdp_capture"]);
assert.equal(pluginTasks.roots[0].draining, true);
assert.equal(pluginTasks.activeTaskCount, 4, "registered plugin work is authoritative guard work");
assert.equal(rootTaskCounts(pluginTasks.roots[0]).total, 4);
assert.equal(evaluateDisconnectGuard(pluginTasks, "plugin-root").otherTasks, 4);
const newWorkKinds = sanitizeRuntimeGuardSummary({
  roots: [{
    sessionId: "new-work", runtimeId: "1", state: "connected",
    activities: [
      { kind: "iperf_client", count: 1 },
      { kind: "sftp_save", count: 2 },
    ],
  }],
});
assert.deepEqual(
  newWorkKinds.roots[0].activities.map(item => item.kind),
  ["iperf_client", "sftp_save"],
  "iPerf client tests and in-flight SFTP saves are recognized guard work",
);
assert.equal(newWorkKinds.activeTaskCount, 3);
const parsedShutdown = sanitizeShutdownResult({ closedRoots: "2", failed: [{ sessionId: "r1", message: "locked" }, { sessionId: "" }, null] });
assert.deepEqual(parsedShutdown, { closedRoots: 2, failed: [{ sessionId: "r1", message: "locked" }] });
assert.deepEqual(sanitizeShutdownResult(null), { closedRoots: 0, failed: [] });

const transferRoot = root("transfer-root", { pendingTransferCount: 2, transferActive: true });
const scriptRoot = root("script-root", { runningScripts: 3, childCount: 2 });
const cleanRoot = root("clean-root", { state: "disconnected" });
assert.equal(rootHasActiveTasks(transferRoot), true);
assert.equal(rootHasActiveTasks(scriptRoot), true);
assert.equal(rootHasActiveTasks(cleanRoot), false);
assert.deepEqual(rootTaskCounts(transferRoot), { transfers: 2, scripts: 0, total: 2 });
assert.deepEqual(rootTaskCounts(scriptRoot), { transfers: 0, scripts: 3, total: 3 });
assert.equal(rootTaskCounts(root("activity-only", { activities: [{ kind: "transfer", count: 4 }, { kind: "script", count: 2 }] })).total, 6, "activity breakdown alone still counts as active work");

/* ── D25 disconnect preflight ─────────────────────────────────────────────── */
const summaryWithTasks = summary([transferRoot, scriptRoot, cleanRoot]);
let decision = evaluateDisconnectGuard(summaryWithTasks, "transfer-root");
assert.equal(decision.shouldPrompt, true);
assert.equal(decision.transfers, 2);
assert.equal(decision.scripts, 0);
assert.deepEqual(buildDisconnectSummaryLines(decision), [{ scope: "transfer-root", kind: "transfer", count: 2 }]);
decision = evaluateDisconnectGuard(summaryWithTasks, "script-root");
assert.equal(decision.shouldPrompt, true);
assert.equal(decision.scripts, 3);
assert.deepEqual(buildDisconnectSummaryLines(decision), [{ scope: "script-root", kind: "script", count: 3 }]);
decision = evaluateDisconnectGuard(summaryWithTasks, "clean-root");
assert.equal(decision.shouldPrompt, false, "a root without pending tasks disconnects silently");
assert.deepEqual(buildDisconnectSummaryLines(decision), []);
decision = evaluateDisconnectGuard(summaryWithTasks, "unknown-root");
assert.equal(decision.shouldPrompt, false, "missing root never blocks disconnect");
assert.equal(decision.root, null);
assert.equal(decision.guardRevision, 7, "disconnect decisions carry the backend snapshot revision used as the confirmation token");

// Child/channel view resolves to its owning root; the backend summary lists roots only.
const tabs = [
  { id: "script-root" },
  { id: "child-1", parentId: "script-root" },
  { id: "grandchild", parentId: "child-1" },
  { id: "transfer-root" },
  { id: "clean-child", parentId: "clean-root" },
];
assert.equal(resolveRootSessionId(tabs, "grandchild"), "script-root");
assert.equal(resolveRootSessionId(tabs, "child-1"), "script-root");
assert.equal(resolveRootSessionId(tabs, "clean-child"), "clean-root");
assert.equal(resolveRootSessionId(tabs, "not-in-tabs"), "not-in-tabs");
const childDecision = evaluateDisconnectGuard(summaryWithTasks, resolveRootSessionId(tabs, "grandchild"));
assert.equal(childDecision.shouldPrompt, true, "disconnecting a child of a busy root prompts with the root tasks");
assert.equal(childDecision.root?.sessionId, "script-root");
assert.equal(childDecision.scripts, 3);
assert.equal(evaluateDisconnectGuard(summaryWithTasks, resolveRootSessionId(tabs, "clean-child")).shouldPrompt, false);

/* ── Confirmation coverage for explicit delete confirmations ─────────────── */
assert.deepEqual(guardWorkVector(transferRoot), { transfer: 2, script: 0 });
const pluginWorkRoot = root("plugin-work", { activities: [{ kind: "journald", count: 2 }, { kind: "modbus_watch", count: 1 }] });
assert.deepEqual(guardWorkVector(pluginWorkRoot), { transfer: 0, script: 0, journald: 2, modbus_watch: 1 });
assert.equal(guardRootWorkCoveredBy(transferRoot, root("transfer-root", { pendingTransferCount: 1, transferActive: true })), true, "less work than confirmed is covered");
assert.equal(guardRootWorkCoveredBy(transferRoot, root("transfer-root", { pendingTransferCount: 3, transferActive: true })), false, "more work than confirmed is not covered");
assert.equal(guardRootWorkCoveredBy(pluginWorkRoot, root("plugin-work", { activities: [{ kind: "journald", count: 3 }] })), false, "a larger activity count is not covered");
assert.equal(guardRootWorkCoveredBy(pluginWorkRoot, root("plugin-work", { activities: [{ kind: "journald", count: 2 }, { kind: "trdp_capture", count: 1 }] })), false, "a new work kind is not covered");
assert.equal(guardRootWorkCoveredBy(transferRoot, root("transfer-root")), true, "a now-clean root is covered");
assert.equal(guardRootWorkCoveredBy(null, root("new-root", { runningScripts: 1 })), false, "new work without a confirmed snapshot is not covered");
  assert.equal(guardRootWorkCoveredBy(transferRoot, root("transfer-root", { runtimeId: "runtime-other", pendingTransferCount: 1 })), false, "a reconnected runtime generation is not covered by the old confirmation");
  assert.equal(
    guardRootConfirmationStillCovers(transferRoot, root("transfer-root", { pendingTransferCount: 1, transferActive: true }), 7, 7),
    true,
    "work covered by an unchanged guard revision can reuse the explicit confirmation",
  );
  assert.equal(
    guardRootConfirmationStillCovers(transferRoot, root("transfer-root", { pendingTransferCount: 1, transferActive: true }), 7, 8),
    false,
    "a newer guard revision with live work must re-prompt even when per-kind counts stayed covered",
  );
  assert.equal(
    guardRootConfirmationStillCovers(transferRoot, root("transfer-root"), 7, 8),
    true,
    "a root with no work left can rebind the fresh revision after earlier roots changed it",
  );
  assert.equal(
    guardRootConfirmationStillCovers(null, root("new-root", { runningScripts: 1 }), 7, 7),
    false,
    "live work without a confirmed root is never covered",
  );

/* ── D51 exit decision ───────────────────────────────────────────────────── */
const unsavedEditor = { id: "shared-session-editor", title: "Shared session editor", detail: "Unsaved draft" };
let exit = evaluateExitGuard(summary([root("clean-live")]), []);
assert.equal(exit.shouldPrompt, false, "connected roots without tasks do NOT prompt; exit goes straight to destroy");
assert.equal(exit.reason, "none");
assert.equal(exit.guardRevision, 7, "exit decisions carry the snapshot revision for the backend shutdown token");
assert.equal(exit.cleanConnectedRoots, 1);
assert.equal(exit.activeTaskCount, 0);

exit = evaluateExitGuard(summary([root("clean-live")]), [unsavedEditor]);
assert.equal(exit.shouldPrompt, true, "unsaved shared editor prompts even without tasks");
assert.equal(exit.reason, "unsaved");
assert.equal(exit.items.length, 0);
assert.deepEqual(exit.unsavedEditors, [unsavedEditor]);
assert.deepEqual(buildExitSummaryLines(exit), [{ scope: "shared-session-editor", kind: "unsaved", count: 1 }]);

exit = evaluateExitGuard(summaryWithTasks, []);
assert.equal(exit.shouldPrompt, true);
assert.equal(exit.reason, "tasks");
assert.equal(exit.items.length, 2);
assert.equal(exit.activeTaskCount, 5);
assert.equal(exit.cleanConnectedRoots, 0);
assert.deepEqual(exit.items.map(item => [item.sessionId, item.transfers, item.scripts, item.totalTasks]), [
  ["transfer-root", 2, 0, 2],
  ["script-root", 0, 3, 3],
]);
assert.deepEqual(buildExitSummaryLines(exit), [
  { scope: "transfer-root", kind: "transfer", count: 2 },
  { scope: "script-root", kind: "script", count: 3 },
]);

exit = evaluateExitGuard(summaryWithTasks, [unsavedEditor]);
assert.equal(exit.reason, "both");
assert.equal(exit.shouldPrompt, true);
assert.equal(buildExitSummaryLines(exit).length, 3);

exit = evaluateExitGuard(summary([], { activeRootCount: 1, activeTaskCount: 4 }), []);
assert.equal(exit.shouldPrompt, true, "activeTaskCount alone is authoritative even if no root details are available");
assert.equal(exit.reason, "tasks");
assert.equal(exit.items.length, 0);
assert.equal(exit.activeTaskCount, 4);

exit = evaluateExitGuard(summary([cleanRoot, root("quiet", { pendingTransferCount: 0 })]), []);
assert.equal(exit.shouldPrompt, false, "disconnected/closed clean roots and clean live roots do not prompt");

const unknown = createUnknownExitDecision([unsavedEditor]);
assert.equal(unknown.shouldPrompt, true, "guard read failure keeps the window open with an explicit error dialog");
assert.equal(unknown.reason, "unknown");
assert.equal(unknown.guardRevision, 0);
assert.deepEqual(unknown.unsavedEditors, [unsavedEditor]);

/* ── Shutdown cleanup planning ───────────────────────────────────────────── */
const localRoots = listLocalRuntimeRootIds([
  { id: "transfer-root" },
  { id: "script-root" },
  { id: "child-1", parentId: "script-root" },
  { id: "restored-placeholder", restored: true },
]);
assert.deepEqual(localRoots, ["transfer-root", "script-root"], "only non-restored roots are local runtime instances");
const failedShutdown = sanitizeShutdownResult({ closedRoots: 1, failed: [{ sessionId: "script-root", message: "busy" }] });
let plan = planExitCleanup(summaryWithTasks, failedShutdown, localRoots);
assert.equal(plan.allSucceeded, false);
assert.equal(plan.clearRuntimeProjection, false, "partial failure must NOT clear the runtime projection");
assert.deepEqual(plan.removeRootSessionIds, []);
assert.deepEqual(plan.failedSessionIds, ["script-root"]);
assert.equal(plan.failed[0].message, "busy");

const okShutdown = sanitizeShutdownResult({ closedRoots: 2, failed: [] });
plan = planExitCleanup(summaryWithTasks, okShutdown, localRoots);
assert.equal(plan.allSucceeded, true);
assert.equal(plan.clearRuntimeProjection, true);
assert.deepEqual(plan.removeRootSessionIds, ["transfer-root", "script-root"]);
assert.deepEqual(plan.failed, []);
// Idempotent backend retry: closedRoots=0 with no failures still clears safely.
const retryPlan = planExitCleanup(summaryWithTasks, sanitizeShutdownResult({ closedRoots: 0, failed: [] }), localRoots);
assert.equal(retryPlan.clearRuntimeProjection, true);
assert.deepEqual(retryPlan.removeRootSessionIds, ["transfer-root", "script-root"]);

/* ── Static contracts ────────────────────────────────────────────────────── */
const service = await source("src/services/runtimeGuardService.ts");
assert.match(service, /invoke<unknown>\(RUNTIME_GUARD_COMMANDS\.summary\)/);
assert.match(service, /invoke<unknown>\(RUNTIME_GUARD_COMMANDS\.shutdown, \{ stopActiveWork, guardRevision \}\)/);
assert.match(service, /guardRevision: number,/, "the exit wrapper requires the guard token");
assert.match(service, /sanitizeRuntimeGuardSummary/);
assert.match(service, /sanitizeShutdownResult/);

const sessionContext = await source("src/context/SessionContext.tsx");
assert.match(sessionContext, /disconnect: \(sessionId: string, options\?: DisconnectGuardOptions\) => Promise<boolean>/);
assert.match(sessionContext, /if \(options\?\.skipTaskGuard\)/, "only an explicit bypass reuses the caller's confirmation token");
assert.match(sessionContext, /const allowed = await confirmDisconnectGuard\(sessionId\)/);
assert.match(sessionContext, /resolveRootSessionId\(tabsRef\.current, sessionId\)/, "child disconnects resolve to their owning root");
assert.match(sessionContext, /evaluateDisconnectGuard\(summary, rootSessionId\)/);
assert.match(sessionContext, /while \(decision\.shouldPrompt\) \{/, "only a fresh snapshot with no confirmed work skips the dialog");
assert.match(sessionContext, /if \(summary\.guardRevision === decision\.guardRevision\) \{/, "a confirmation only proceeds while the backend revision still matches the shown snapshot");
assert.match(sessionContext, /disconnectConfirmationRef\.current\.set\(sessionId, \{[\s\S]*?authorizedStop: true,[\s\S]*?revision: summary\.guardRevision/, "the confirmed stop is bound to the revision of the snapshot the user saw");
assert.match(sessionContext, /stopActiveWork: token\?\.authorizedStop === true,/, "only a confirmed snapshot authorizes stopping work");
assert.match(sessionContext, /guardRevision: token\?\.revision \?\? null,/, "the disconnect command threads the guard revision token");
assert.match(sessionContext, /if \(attempt === 0 && isGuardConflictError\(error\)\) \{/, "a stale confirmation returns to the unified preflight instead of retrying blindly");
assert.match(sessionContext, /isGuardConflictError/, "stale/uncovered-work rejections are recognised by structured code");
assert.match(sessionContext, /const result = await invoke<\{[\s\S]*?rootKeptActive: boolean;[\s\S]*?activeWorkCount: number;[\s\S]*?\}>\("close_channel"/, "close_channel returns the D22 root-kept decision to the frontend");
assert.match(sessionContext, /usageHolderCount: number;/, "close_channel reports non-terminal holders separately from lossy work");
assert.match(sessionContext, /if \(result\?\.rootKeptActive\) \{/, "the frontend keeps the root projection when active work remains");
assert.match(
  sessionContext,
  /const closedId = event\.payload\.channel_id;[\s\S]*?stop_session_log"[\s\S]*?return next;/,
  "closing a logged child stops its log and releases the holder before the child tab disappears",
);
assert.match(sessionContext, /dispatch\(\{ type: "REMOVE_CHILD", id: channelId, parentId \}\);/);
assert.match(sessionContext, /disconnectConfirmHandlerRef\.current = handler/);
assert.match(sessionContext, /setDisconnectTaskConfirmHandler: \(handler:/);
assert.match(sessionContext, /guardCheckFailed/, "guard read failures block disconnect with an error instead of killing tasks");
assert.match(sessionContext, /latest\.runtimeId !== initialTab\.runtimeId/, "cancel/close races reconcile the runtime after confirmation");
assert.match(sessionContext, /confirmDisconnectGuard,/);

const activity = await source("src/components/SessionLibrary/SessionActivityPanel.tsx");
assert.match(activity, /confirmDisconnectGuard\(tab\.id\)/, "workspace-owned menu disconnects share the preflight before stopping roles");
assert.match(activity, /disconnect\(tab\.id, guardConfirmed \? \{ skipTaskGuard: true \} : undefined\)/);

const app = await source("src/App.tsx");
assert.match(app, /onCloseRequested\(\(event\) => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?handleCloseRequestedRef\.current\(\);/);
assert.match(app, /const destroyingRef = useRef\(false\)/);
assert.match(app, /if \(destroyingRef\.current\) return;[\s\S]*?event\.preventDefault\(\);/, "an explicit destroy must never be re-intercepted by our own close listener");
assert.match(app, /appWindow\.onCloseRequested\(/, "exit guard listens to the single onCloseRequested source");
assert.match(app, /\.then\(remove => \{[\s\S]*?if \(cancelled\) remove\(\);[\s\S]*?else unlisten = remove;/, "StrictMode-safe listener registration disposes late unlisteners");
assert.match(app, /return \(\) => \{[\s\S]*?cancelled = true;[\s\S]*?unlisten\?\.\(\);/);
assert.match(app, /\}, \[\]\);\s*\n\s*\/\/ Global actions/);
assert.match(app, /getRuntimeGuardSummary\(\)/);
assert.match(app, /evaluateExitGuard\(summary, unsaved\)/);
assert.match(app, /if \(!decision\.shouldPrompt\) \{[\s\S]*?await runCleanExit\(summary, decision, createUnknownExitDecision\(unsaved\)\);/, "clean exit still goes through the backend shutdown path without a protection dialog");
assert.match(app, /await shutdownAllSessionsForExit\(stopActiveWork, summary\.guardRevision\)/, "confirmed and clean exits both send the snapshot revision to backend shutdown");
assert.doesNotMatch(app, /shutdownAllSessionsForExit\(true\)/, "the old unbound boolean-only stop authorization is gone");
assert.match(app, /if \(isGuardConflictError\(cause\)\) return "stale";/, "the exit flow recognises a stale snapshot/uncovered work and re-reads/re-prompts");
assert.match(app, /if \(freshDecision\.guardRevision !== activeDecision\.guardRevision\) \{[\s\S]*?setExitGuard\(\{ decision: freshDecision, busy: false, error: null \}\);/, "work appearing while the exit dialog is open shows the fresh task list instead of applying the old confirmation");
assert.match(app, /if \(cleanup\.allSucceeded\) return "success";/, "success is reported only when backend cleanup finished without failures");
assert.match(app, /setExitGuard\(\{[\s\S]*?decision: nextDecision,[\s\S]*?busy: false,[\s\S]*?error: exitFailureText\(cleanup\.failed, nextDecision\),[\s\S]*?\}\);/, "cleanup failures keep the window open with a retryable error");
assert.match(app, /const localRoots = listLocalRuntimeRootIds\(sessionTabsRef\.current\);/);
assert.match(app, /await setWorkspacePersistenceSuspended\(true\)/);
assert.match(app, /const localTabIds = sessionTabsRef\.current\.filter\(tab => !tab\.restored\)\.map\(tab => tab\.id\)/, "cleanup includes every non-restored runtime tab, including nested children");
assert.match(app, /removeInstanceTabs\(clearIds\)/);
assert.match(app, /t\("workGuard\.shutdownFailed"/);
assert.match(app, /t\("workGuard\.shutdownFailureLine"/);
assert.match(app, /setDisconnectTaskConfirmHandler\(handler\)/);
assert.match(app, /setDisconnectTaskConfirmHandler\(null\)/);
assert.match(app, /const handler = \(decision: DisconnectGuardDecision\) => new Promise<boolean>/);
assert.match(app, /resolveDisconnectGuard\(false\)/);
assert.match(app, /resolveDisconnectGuard\(true\)/);
assert.match(app, /<WorkGuardDialog[\s\S]*?kind: "disconnect"[\s\S]*?<WorkGuardDialog[\s\S]*?kind: "exit"/);
assert.match(app, /onDirtyChange=\{setEditorDirty\}/);
assert.match(app, /const editors = collectDrafts\(\);[\s\S]*?if \(editorState && editorDirty\)/, "unsaved exit guard merges plugin drafts and only counts dirty shared editors");
assert.match(app, /const deleteDisconnectOptions = useCallback\(async \(rootId: string\) => \{[\s\S]*?guardRootConfirmationStillCovers\([\s\S]*?confirmedRoot,[\s\S]*?currentRoot,[\s\S]*?deleteGuardRevision,[\s\S]*?fresh\.guardRevision,[\s\S]*?\) \{[\s\S]*?guardRevision: fresh\.guardRevision/, "the delete flow rebinds a fresh revision only with no live work left or the confirmed guard revision still current");
assert.match(app, /disconnect\(root\.id, await deleteDisconnectOptions\(root\.id\)\)/, "delete dialog already confirmed tasks; its disconnect reuses that confirmation instead of prompting again");
assert.equal((app.match(/disconnect\(root\.id, await deleteDisconnectOptions\(root\.id\)\)/g) ?? []).length, 2, "both delete disconnect paths (workspace-owned + normal) use the coverage-bound confirmation");
assert.match(app, /guardRootConfirmationStillCovers\([\s\S]*?\) \{[\s\S]*?return \{ skipTaskGuard: true, guardRevision: fresh\.guardRevision \};[\s\S]*?\}[\s\S]*?catch[\s\S]*?return \{\};/, "work beyond the delete snapshot, or work on a moved revision, falls back to the unified preflight");
assert.match(app, /setDeleteGuardRevision\(summary\.guardRevision\)/, "the delete flow captures the confirmation revision shown with the task summary");
assert.match(app, /const guardRoot = deleteGuardRoots\[root\.id\]/);
assert.match(app, /scriptCount: guardRoot \? scriptCount : undefined/);
assert.match(app, /deleteGuardRoots/);
assert.match(app, /const handleCloseRequested = useCallback/);
assert.match(app, /if \(exitCheckBusyRef\.current \|\| exitGuardRef\.current\) return;/, "close requests are re-entry guarded");
assert.match(app, /if \(!current \|\| current\.busy\) return;/);
assert.match(app, /if \(!current \|\| current\.busy\) return;[\s\S]*?if \(current\.decision\.reason === "unknown"\)/);

/* ── Backend Q4 runtime contract ─────────────────────────────────────────── */
const sessionStore = await source("src-tauri/src/kernel/session_store.rs");
assert.match(sessionStore, /pub guard_revision: u64,[\s\S]*?pub roots: Vec<RuntimeGuardRoot>/, "guard summary exposes the monotonic guard revision");
assert.match(sessionStore, /fn bump_guard_revision\(&mut self\)/);
assert.match(sessionStore, /guard_revision: self\.guard_revision,/, "summary is produced from the authoritative store revision");
assert.match(sessionStore, /pending_exit_cleanups: Vec<PendingExitCleanup>/, "failed exit cleanups stay owned by the store for retry");
assert.match(sessionStore, /pub fn take_pending_exit_cleanups\(&mut self\) -> Vec<PendingExitCleanup>/);
assert.match(sessionStore, /pub fn restore_pending_exit_cleanups\(&mut self, pending: Vec<PendingExitCleanup>\)/);
assert.match(sessionStore, /pub fn park_pending_exit_cleanup\(&mut self, pending: PendingExitCleanup\)/);
assert.match(sessionStore, /pub async fn finish_retryable\(&mut self\) -> Result<\(\), String>/, "cleanup completion is retryable and does not consume pending resources on failure");
assert.match(sessionStore, /传输 task join 超时 \(session: \{\}\); 清理保持待重试/);
assert.match(sessionStore, /remaining\.push\(task\);/, "a timed-out transfer join handle is retained, never detached");
assert.doesNotMatch(sessionStore, /if tokio::time::timeout\(Duration::from_secs\(5\), task\)/, "the old timeout-log-and-return-Ok path is gone");
assert.match(sessionStore, /pub fn live_child_count\(&self, identity: &RuntimeIdentity\) -> Result<usize, String>/, "D22 last-terminal close counts live child users");
assert.match(sessionStore, /pub fn last_terminal_close_blockers\([\s\S]*?&self,[\s\S]*?identity: &RuntimeIdentity,[\s\S]*?\) -> Result<Option<\(usize, usize, usize\)>, String>/, "the D22 gate lives in SessionStore and includes usage holders");
assert.match(sessionStore, /pub fn admit_terminal_sub_connection\([\s\S]*?parent_identity: &RuntimeIdentity,[\s\S]*?\) -> Result<TerminalSubAdmission, TerminalSubAdmissionError>/, "terminal child admission is one atomic SessionStore commit");
assert.match(sessionStore, /pub fn acquire_usage_holder\(/, "non-terminal usage holders are a separate backend contract");
assert.match(sessionStore, /pub fn begin_activity_for\(/, "new work admission is generation-fenced");
assert.match(sessionStore, /session runtime is closed; new work is not admitted/, "closed roots reject late work instead of accepting orphaned tasks");

const pluginApplicationSource = await source("src-tauri/src/plugin_application.rs");
assert.match(pluginApplicationSource, /admit_terminal_sub_connection\(parent_identity, sub, channel_index\)/, "the production terminal commit goes through the atomic admission");
assert.doesNotMatch(pluginApplicationSource, /handle\.sub_connections\.push\(sub\)/, "production code must not bypass SessionStore child admission");
const iperfCommandsSource = await source("src-tauri/src/plugins/iperf/commands.rs");
assert.match(iperfCommandsSource, /"iperf_client"/, "a connected iPerf client test is registered as lossy work");
const sshCommandsSource = await source("src-tauri/src/plugins/ssh/commands.rs");
assert.match(sshCommandsSource, /"sftp_save"/, "an in-flight SFTP document save is registered as lossy work");
assert.match(sshCommandsSource, /begin_activity_for\([\s\S]*?"journald"/, "journald work admission is generation-fenced");
const sshSidebarSource = await source("src/plugins/ssh/SshRightSidebarPanels.tsx");
assert.match(
  sshSidebarSource,
  /useUsageHolder\(sessionId, isConnected && browserExpanded, "sftp_browser"\)/,
  "only an expanded SFTP browser view registers a usage holder, not lossy work",
);
assert.match(sshSidebarSource, /onExpandedChange=\{setBrowserExpanded\}/, "collapsing the SFTP panel releases its holder");
const usageHolderHookSource = await source("src/hooks/useUsageHolder.ts");
assert.match(usageHolderHookSource, /state\.activeTabId === sessionId/, "hidden right-sidebar panels do not keep a root alive");
assert.match(usageHolderHookSource, /invoke<number>\("acquire_usage_holder"/, "the hook acquires a lease for the exact tab runtime");
assert.match(usageHolderHookSource, /invoke\("release_usage_holder"/, "tab switch/unmount releases the holder");

const commandsSource = await source("src-tauri/src/commands.rs");
const loggingCommandsSource = await source("src-tauri/src/commands/logging.rs");
assert.match(commandsSource, /pub fn acquire_usage_holder\(/, "frontend views can register a non-terminal usage holder");
assert.match(commandsSource, /pub fn release_usage_holder\(/, "usage holders are released explicitly on view unmount");
assert.match(loggingCommandsSource, /acquire_usage_holder\(&identity, "session_log", Some\(session_id\.clone\(\)\)\)/, "a running session data log is a usage holder, not lossy work");
assert.match(loggingCommandsSource, /session_log_is_active\(&session_id\)[\s\S]*?acquire_usage_holder\(&identity, "session_log"/, "start does not install a holder for a log that was stopped concurrently");
assert.match(loggingCommandsSource, /pub async fn stop_session_log\(/, "stopping a log waits for the engine confirmation before releasing the holder");
assert.match(loggingCommandsSource, /release_usage_holders_of_kind_label\(\s*&session_id,\s*"session_log"/, "stopping one log releases only that log target's holder");
assert.match(commandsSource, /enum CloseAuthorization \{/, "closes are authorized by a bound snapshot, not a bare boolean");
assert.match(commandsSource, /Confirmed \{\s*guard_revision: u64,?\s*\}/);
assert.match(commandsSource, /fn verify_close_authorization\(/);
assert.match(commandsSource, /fn verify_exit_guard_snapshot\(/);
assert.match(commandsSource, /"session_guard_stale"/);
assert.match(commandsSource, /if expected\.is_some_and\(\|expected\| expected != store\.guard_revision\(\)\) \{[\s\S]*?stale_guard_error\(\)/, "a stale token is rejected before the drain/active-work decision");
assert.match(commandsSource, /let authorization =[\s\S]*?close_authorization_for_disconnect\(stop_active_work\.unwrap_or\(false\), guard_revision\)\?;/, "disconnect command threads the guard revision into the authoritative close");
assert.match(commandsSource, /pub\(crate\) async fn close_root_after_last_terminal\(/);
assert.match(commandsSource, /require_no_live_children: bool/, "the last-terminal path closes only when no live child remains");
assert.match(commandsSource, /last_terminal_close_blockers\(identity\)/, "the last-terminal path consumes the authoritative D22 blocker decision");
assert.match(commandsSource, /every confirmed live root in the same critical section as the/, "exit validation and draining share one critical section");
assert.match(commandsSource, /if stop_active_work && !confirmed_roots\.contains\(&identity\) \{/, "a root created after the exit confirmation is not silently drained");
assert.match(commandsSource, /let mut pending = \{[\s\S]*?store\.take_pending_exit_cleanups\(\)[\s\S]*?\};[\s\S]*?finish_shutdown_cleanups\(&mut pending, outcome\)\.await;[\s\S]*?store\.restore_pending_exit_cleanups\(pending\);/, "the exit command retries parked cleanups and restores unfinished ones");
assert.match(commandsSource, /pub async fn shutdown_all_sessions_for_exit\([\s\S]*?guard_revision: u64,/);
assert.match(commandsSource, /if !stop_active_work \{[\s\S]*?active_work_count\(identity\)[\s\S]*?session_work_active/, "clean exit is still refused when active work exists");
assert.match(commandsSource, /still_pending\.push\(item\);/, "an unfinished cleanup is kept pending instead of being dropped after its attempt");
assert.match(commandsSource, /cleanup pending after attempt \{\}: \{message\}/, "pending cleanup failures are reported per attempt");

const ipcTransport = await source("src-tauri/src/ipc_transport.rs");
assert.match(ipcTransport, /pub struct CloseChannelResult \{/);
assert.match(ipcTransport, /pub root_kept_active: bool,/);
assert.match(ipcTransport, /pub usage_holder_count: usize,/, "close_channel reports holder-only keep-open results separately from lossy work");
assert.match(ipcTransport, /let outcome = close_root_after_last_terminal\(&state, &identity\)\.await\?;/, "closing the last terminal routes the root close through the authoritative guard/drain primitive");
assert.match(ipcTransport, /if let Some\(cleanup\) = outcome\.cleanup \{[\s\S]*?cleanup\.finish_retryable\(\)\.await;[\s\S]*?store\.park_pending_exit_cleanup\(PendingExitCleanup::new\(cleanup\)\);/, "a failed last-terminal cleanup is parked for retry, not forgotten");
assert.match(ipcTransport, /root_kept_active: is_last && !root_closed,/, "the frontend is told when D22 kept the root open");
assert.doesNotMatch(ipcTransport, /let parent_cleanup = if last \{\s*let cleanup = store\s*\.close_session\(&pid\)/, "the old direct root close from close_channel is gone");

const deleteDialog = await source("src/components/SessionLibrary/DeleteAssetsDialog.tsx");
assert.match(deleteDialog, /import ConfirmDialog from "\.\.\/common\/ConfirmDialog"/, "zero-instance deletion reuses the shared binary confirmation shell");
assert.match(deleteDialog, /if \(instances\.length === 0\)[\s\S]*?<ConfirmDialog[\s\S]*?confirmTestId="delete-keep-config"/, "binary deletion uses fixed Cancel/Confirm labels");
assert.match(deleteDialog, /role="group" aria-label=\{t\("sessionLibrary\.deleteChoicesLabel"\)\}/, "multi-outcome deletion is an option group, not same-weight footer buttons");
assert.match(deleteDialog, /className=\{styles\.deleteChoices\}[\s\S]*?delete-keep-config[\s\S]*?delete-disconnect-and-delete/, "both business choices live in the option group");
assert.doesNotMatch(deleteDialog, /window\.confirm\(|window\.alert\(/, "no native browser dialogs");
assert.match(deleteDialog, /transferCount\?: number;/);
assert.match(deleteDialog, /scriptCount\?: number;/);
assert.match(deleteDialog, /t\("workGuard\.scriptCount", \{ count: instance\.scriptCount \?\? 0 \}\)/);
assert.match(deleteDialog, /t\("sessionLibrary\.activeTasksSummary", \{ transfers: totalTransfers, scripts: totalScripts \}\)/);

const connectDialog = await source("src/components/Layout/ConnectDialog.tsx");
assert.match(connectDialog, /onDirtyChange\?: \(dirty: boolean\) => void;/);
assert.match(connectDialog, /function connectionDraftSignature/);
assert.match(connectDialog, /const draftDirty = isOpen && dirtyBaseline !== null && !loadingDetail && draftSignature !== dirtyBaseline;/);
assert.match(connectDialog, /onDirtyChange\?\.\(draftDirty\)/);
assert.match(connectDialog, /setDirtyBaseline\(connectionDraftSignature\(detail\.pluginId/, "edit baseline is captured after detail load");
assert.match(connectDialog, /setDirtyBaseline\(connectionDraftSignature\(tab\.pluginId/, "save-as baseline is captured after filling from the instance");
assert.match(connectDialog, /setDirtyBaseline\(connectionDraftSignature\(template\.pluginId/, "template baseline is prefilled, not dirty");
assert.match(connectDialog, /setDirtyBaseline\(null\);\s*\n\s*setSelectedMode\(""\);/, "edit loading starts non-dirty until the baseline arrives");
assert.match(connectDialog, /setDirtyBaseline\(EMPTY_DRAFT_SIGNATURE\)/, "create/quick blank form is clean until the user acts");
assert.match(connectDialog, /import ConfirmDialog from "\.\.\/common\/ConfirmDialog"/, "the dirty-dismiss prompt reuses the shared binary confirmation shell");
assert.match(connectDialog, /import \{ isSessionLibraryConflict \} from "\.\.\/\.\.\/services\/sessionLibraryService"/, "conflict failures are classified by the stable library error code");
assert.match(connectDialog, /const showDiscardConfirm = discardIntent !== null && draftDirty;/, "the discard prompt only opens for a dirty draft");
assert.match(connectDialog, /useModalFocus\(dialogRef, \{ open: isOpen, busy: connecting, onDismiss: requestDismiss, focusKey:/, "Escape goes through the dirty guard");
assert.match(connectDialog, /if \(event\.target === event\.currentTarget\) requestDismiss\(\);/, "overlay click goes through the dirty guard");
assert.equal((connectDialog.match(/onClick=\{requestDismiss\}/g) ?? []).length, 2, "both Cancel buttons go through the dirty guard");
assert.match(connectDialog, /const requestDismiss = useCallback\(\(\) => \{\s*\n\s*if \(connecting\) return;\s*\n\s*if \(draftDirty\) \{\s*\n\s*setDiscardIntent\("close"\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*onClose\(\);/);
assert.match(connectDialog, /const confirmDiscard = useCallback\(\(\) => \{\s*\n\s*const intent = discardIntent;/, "only confirming the discard closes or goes back from the dirty editor");
assert.match(connectDialog, /onClick=\{requestBack\}/, "Back goes through the dirty guard as well");
assert.match(connectDialog, /setDiscardIntent\("back"\);/, "Back asks before discarding edited fields");
assert.match(connectDialog, /<ConfirmDialog\s*\n\s*open=\{showDiscardConfirm\}[\s\S]*?title=\{t\("sessionLibrary\.discardDraftTitle"\)\}[\s\S]*?message=\{t\("sessionLibrary\.discardDraftMessage"\)\}[\s\S]*?onConfirm=\{confirmDiscard\}/, "dirty dismissal asks to discard with fixed Cancel/Confirm labels");
assert.doesNotMatch(connectDialog, /<ConfirmDialog[\s\S]*?(?:confirmLabel|cancelLabel|confirmText|cancelText)/, "the shared shell owns the fixed Cancel/Confirm labels");
assert.match(connectDialog, /setSaveFailed\(isSessionLibraryConflict\(cause\)\);/, "only session_library_conflict sets saveFailed");
assert.doesNotMatch(connectDialog, /setSaveFailed\(true\)/, "non-conflict save errors must not offer Reload from server");

const guardDialog = await source("src/components/Layout/WorkGuardDialog.tsx");
assert.match(guardDialog, /import ConfirmDialog from "\.\.\/common\/ConfirmDialog"/, "guard is a binary confirmation and reuses the shared shell");
assert.match(guardDialog, /<ConfirmDialog[\s\S]*?intent="danger"[\s\S]*?busy=\{busy\}/);
assert.match(guardDialog, /testId="work-guard-dialog"/);
assert.match(guardDialog, /cancelTestId="work-guard-cancel"/);
assert.match(guardDialog, /confirmTestId="work-guard-confirm"/);
assert.match(guardDialog, /dialogAttributes=\{\{ "data-guard-kind": request\.kind \}\}/);
assert.match(guardDialog, /<details key=\{item\.sessionId\}/, "exit instances are expandable for details");
assert.match(guardDialog, /data-testid="work-guard-task-list"/);
assert.match(guardDialog, /data-testid="work-guard-unsaved-list"/);
assert.match(guardDialog, /data-testid="work-guard-error"/);
assert.doesNotMatch(guardDialog, /\bwindow\.confirm\(|\bwindow\.alert\(|\bwindow\.prompt\(/, "no native browser dialogs");
assert.doesNotMatch(guardDialog, /role="alertdialog"|aria-modal=|useModalFocus\(/, "the shared shell owns dialog semantics and focus, not the guard");
const confirmDialog = await source("src/components/common/ConfirmDialog.tsx");
assert.match(confirmDialog, /role="alertdialog"/);
assert.match(confirmDialog, /aria-modal="true"/);
assert.match(confirmDialog, /aria-busy=\{busy \|\| undefined\}/);
assert.match(confirmDialog, /data-testid=\{testId\}/);
assert.match(confirmDialog, /data-testid=\{cancelTestId\}/);
assert.match(confirmDialog, /data-testid=\{confirmTestId\}/);
assert.match(confirmDialog, /data-action="cancel"[\s\S]*?data-modal-focus[\s\S]*?onClick=\{onCancel\}/, "Cancel is the default safe focus");
assert.match(confirmDialog, /data-action="confirm"[\s\S]*?loading=\{busy\}/);
const guardCss = await source("src/components/Layout/WorkGuardDialog.module.css");
assert.doesNotMatch(guardCss, /z-index|\.overlay|\.dialog|\.header|\.actions/, "the shared ConfirmDialog owns the shell/layer/action layout");
assert.match(guardCss, /@media \(prefers-reduced-motion: reduce\)/);
assert.match(guardCss, /var\(--color-warning\)/, "task chips keep the warning semantic");
assert.match(guardCss, /var\(--color-error\)/);

const splitLayout = await source("src/context/SplitLayoutContext.tsx");
assert.match(splitLayout, /setWorkspacePersistenceSuspended: \(suspended: boolean\) => Promise<void>/);
assert.match(splitLayout, /const persistenceSuspendedRef = useRef\(false\)/);
assert.match(splitLayout, /if \(persistenceSuspendedRef\.current\) return;/);
assert.match(splitLayout, /if \(persistenceSuspendedRef\.current\) return;\s*\n\s*if \(persistTimerRef\.current\) clearTimeout[\s\S]*?void flushLayout\(\);/, "unmount flush is suppressed after ordered exit cleanup");

const capability = JSON.parse(await source("src-tauri/capabilities/default.json"));
assert.ok(
  capability.permissions.includes("core:window:allow-destroy"),
  "D51 requires the Tauri core:window:allow-destroy capability for the explicit close path",
);

const en = JSON.parse(await source("src/i18n/locales/en-US.json"));
const zh = JSON.parse(await source("src/i18n/locales/zh-CN.json"));
for (const key of ["workGuard", "activeTasksSummary", "guardCheckFailed"]) {
  if (key === "activeTasksSummary" || key === "guardCheckFailed") {
    assert.ok(typeof en.sessionLibrary?.[key] === "string" || typeof en.session?.[key] === "string", `en-US missing ${key}`);
    assert.ok(typeof zh.sessionLibrary?.[key] === "string" || typeof zh.session?.[key] === "string", `zh-CN missing ${key}`);
  } else {
    assert.ok(en[key] && zh[key], `missing ${key} locale namespace`);
    assert.deepEqual(Object.keys(en[key]).sort(), Object.keys(zh[key]).sort(), `${key} keys must stay aligned across locales`);
  }
}
for (const [locale, name] of [[en, "en-US"], [zh, "zh-CN"]]) {
  assert.equal(
    typeof locale.appErrors?.session_guard_stale,
    "string",
    `${name} must localize the stale-confirmation error code`,
  );
  assert.ok(locale.appErrors.session_guard_stale.length > 0);
}

console.log("runtime guards: disconnect preflight, exit protection, cleanup planning, stale-confirmation binding, D22 last-terminal protection, retryable cleanup, shared dialog and wiring contracts passed.");
