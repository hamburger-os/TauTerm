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
  RUNTIME_GUARD_COMMANDS,
  buildDisconnectSummaryLines,
  buildExitSummaryLines,
  createUnknownExitDecision,
  evaluateDisconnectGuard,
  evaluateExitGuard,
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
  roots,
  ...overrides,
});

/* ── DTO sanitization / task aggregation ─────────────────────────────────── */
assert.equal(RUNTIME_GUARD_COMMANDS.summary, "get_runtime_guard_summary");
assert.equal(RUNTIME_GUARD_COMMANDS.shutdown, "shutdown_all_sessions_for_exit");
const sanitized = sanitizeRuntimeGuardSummary({
  activeRootCount: "bad",
  activeTaskCount: -4,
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

/* ── D51 exit decision ───────────────────────────────────────────────────── */
const unsavedEditor = { id: "shared-session-editor", title: "Shared session editor", detail: "Unsaved draft" };
let exit = evaluateExitGuard(summary([root("clean-live")]), []);
assert.equal(exit.shouldPrompt, false, "connected roots without tasks do NOT prompt; exit goes straight to destroy");
assert.equal(exit.reason, "none");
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
assert.match(service, /invoke<unknown>\(RUNTIME_GUARD_COMMANDS\.shutdown, \{ stopActiveWork \}\)/);
assert.match(service, /sanitizeRuntimeGuardSummary/);
assert.match(service, /sanitizeShutdownResult/);

const sessionContext = await source("src/context/SessionContext.tsx");
assert.match(sessionContext, /disconnect: \(sessionId: string, options\?: DisconnectGuardOptions\) => Promise<boolean>/);
assert.match(sessionContext, /if \(!options\?\.skipTaskGuard\)/, "only explicit bypass skips the unified task preflight");
assert.match(sessionContext, /const allowed = await confirmDisconnectGuard\(sessionId\)/);
assert.match(sessionContext, /resolveRootSessionId\(tabsRef\.current, sessionId\)/, "child disconnects resolve to their owning root");
assert.match(sessionContext, /evaluateDisconnectGuard\(summary, rootSessionId\)/);
assert.match(sessionContext, /if \(!decision\.shouldPrompt\) return true;/, "no tasks → silent direct disconnect");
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
assert.match(app, /if \(!decision\.shouldPrompt\) \{[\s\S]*?await getCurrentWindow\(\)\.destroy\(\);/, "clean exit destroys directly without a protection dialog");
assert.match(app, /shutdownAllSessionsForExit\(true\)/, "confirmed exit explicitly authorizes stopping active work");
assert.match(sessionContext, /stopActiveWork: true/, "confirmed disconnects pass explicit backend stop authorization");
assert.match(app, /if \(!cleanup\.allSucceeded\) \{[\s\S]*?setExitGuard\(\{ decision: nextDecision, busy: false, error: errorText \}\);/);
assert.match(app, /setWorkspacePersistenceSuspended\(true\)/);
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
assert.match(app, /if \(!editorState \|\| !editorDirty\) return \[\];/, "only dirty shared editors count as unsaved content");
assert.match(app, /disconnect\(root\.id, \{ skipTaskGuard: true \}\)/, "delete dialog already confirmed tasks; its disconnect uses explicit bypass");
assert.equal((app.match(/disconnect\(root\.id, \{ skipTaskGuard: true \}\)/g) ?? []).length, 2, "both delete disconnect paths (workspace-owned + normal) bypass a duplicate prompt");
assert.match(app, /const guardRoot = deleteGuardRoots\[root\.id\]/);
assert.match(app, /scriptCount: guardRoot \? scriptCount : undefined/);
assert.match(app, /deleteGuardRoots/);
assert.match(app, /const handleCloseRequested = useCallback/);
assert.match(app, /if \(exitCheckBusyRef\.current \|\| exitGuardRef\.current\) return;/, "close requests are re-entry guarded");
assert.match(app, /if \(!current \|\| current\.busy\) return;/);
assert.match(app, /if \(!current \|\| current\.busy\) return;[\s\S]*?if \(current\.decision\.reason === "unknown"\)/);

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
assert.match(splitLayout, /setWorkspacePersistenceSuspended: \(suspended: boolean\) => void/);
assert.match(splitLayout, /const persistenceSuspendedRef = useRef\(false\)/);
assert.match(splitLayout, /if \(persistenceSuspendedRef\.current\) return;/);
assert.match(splitLayout, /if \(persistenceSuspendedRef\.current\) return;\s*\n\s*if \(!persistTimerRef\.current\) return;/, "unmount flush is suppressed after ordered exit cleanup");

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

console.log("runtime guards: disconnect preflight, exit protection, cleanup planning, shared dialog and wiring contracts passed.");
