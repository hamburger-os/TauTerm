/**
 * D25/D51 runtime guard rules.
 *
 * Pure projection over the backend's authoritative runtime summary:
 * - active disconnect preflight (transfer/script tasks for a root or child),
 * - exit protection (tasks + unsaved shared editor),
 * - shutdown cleanup planning.
 *
 * No runtime state is stored here; callers pass the summary they just read.
 */

export type RuntimeGuardRootState = "connected" | "disconnected";
export const RUNTIME_GUARD_ACTIVITY_KINDS = ["transfer", "script", "journald", "modbus_watch", "trdp_capture"] as const;
export type RuntimeGuardActivityKind = typeof RUNTIME_GUARD_ACTIVITY_KINDS[number];

export interface RuntimeGuardActivity {
  kind: RuntimeGuardActivityKind;
  label?: string | null;
  count: number;
}

export interface RuntimeGuardRoot {
  sessionId: string;
  runtimeId: string;
  name: string;
  pluginId: string;
  savedSessionId: string | null;
  state: RuntimeGuardRootState;
  transferActive: boolean;
  pendingTransferCount: number;
  runningScripts: number;
  childCount: number;
  activities: RuntimeGuardActivity[];
  draining?: boolean;
}

export interface RuntimeGuardSummary {
  activeRootCount: number;
  activeTaskCount: number;
  roots: RuntimeGuardRoot[];
}

export interface ShutdownFailure {
  sessionId: string;
  message: string;
}

export interface ShutdownAllResult {
  closedRoots: number;
  failed: ShutdownFailure[];
}

export const RUNTIME_GUARD_COMMANDS = {
  summary: "get_runtime_guard_summary",
  shutdown: "shutdown_all_sessions_for_exit",
} as const;

export interface UnsavedEditorInfo {
  id: string;
  title: string;
  detail?: string;
}

export type DisconnectGuardOptions = {
  /** Explicit bypass for a path whose own dialog already confirmed stopping tasks (delete flow). */
  skipTaskGuard?: boolean;
};

function toCount(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.floor(numeric);
}

function normalizeActivities(raw: unknown): RuntimeGuardActivity[] {
  if (!Array.isArray(raw)) return [];
  const result: RuntimeGuardActivity[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const kind = typeof record.kind === "string" && (RUNTIME_GUARD_ACTIVITY_KINDS as readonly string[]).includes(record.kind)
      ? record.kind as RuntimeGuardActivityKind
      : null;
    const count = toCount(record.count);
    const label = typeof record.label === "string" && record.label ? record.label : null;
    if (kind && count > 0) result.push({ kind, label, count });
  }
  const order = (kind: RuntimeGuardActivityKind) => RUNTIME_GUARD_ACTIVITY_KINDS.indexOf(kind);
  return result.sort((a, b) => order(a.kind) - order(b.kind) || (a.label ?? "").localeCompare(b.label ?? ""));
}

function normalizeRoot(raw: unknown): RuntimeGuardRoot | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== "string" || !record.sessionId) return null;
  const activities = normalizeActivities(record.activities);
  const activityTransfer = activities.filter(activity => activity.kind === "transfer").reduce((sum, activity) => sum + activity.count, 0);
  const activityScript = activities.filter(activity => activity.kind === "script").reduce((sum, activity) => sum + activity.count, 0);
  return {
    sessionId: record.sessionId,
    runtimeId: typeof record.runtimeId === "string" ? record.runtimeId : String(record.runtimeId ?? ""),
    name: typeof record.name === "string" && record.name ? record.name : record.sessionId,
    pluginId: typeof record.pluginId === "string" ? record.pluginId : "",
    savedSessionId: typeof record.savedSessionId === "string" && record.savedSessionId ? record.savedSessionId : null,
    state: record.state === "disconnected" ? "disconnected" : "connected",
    transferActive: record.transferActive === true,
    pendingTransferCount: Math.max(toCount(record.pendingTransferCount), activityTransfer),
    runningScripts: Math.max(toCount(record.runningScripts), activityScript),
    childCount: toCount(record.childCount),
    activities,
    draining: record.draining === true,
  };
}

/** Defensive boundary for the backend DTO: never trust malformed counts or kinds. */
export function sanitizeRuntimeGuardSummary(raw: unknown): RuntimeGuardSummary {
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const roots = (Array.isArray(record.roots) ? record.roots : [])
    .map(normalizeRoot)
    .filter((root): root is RuntimeGuardRoot => root !== null);
  const computedActiveRoots = roots.filter(root => root.state === "connected").length;
  const computedTasks = roots.reduce((sum, root) => sum + rootTaskCounts(root).total, 0);
  return {
    activeRootCount: typeof record.activeRootCount === "number" && record.activeRootCount >= 0
      ? toCount(record.activeRootCount)
      : computedActiveRoots,
    activeTaskCount: typeof record.activeTaskCount === "number" && record.activeTaskCount >= 0
      ? toCount(record.activeTaskCount)
      : computedTasks,
    roots,
  };
}

export function sanitizeShutdownResult(raw: unknown): ShutdownAllResult {
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const failed: ShutdownFailure[] = [];
  if (Array.isArray(record.failed)) {
    for (const entry of record.failed) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.sessionId !== "string" || !item.sessionId) continue;
      failed.push({
        sessionId: item.sessionId,
        message: typeof item.message === "string" ? item.message : "",
      });
    }
  }
  return { closedRoots: toCount(record.closedRoots), failed };
}

/**
 * Resolve a child/channel view to the owning root session id. The backend
 * guard summary lists roots only; children inherit their root's task state.
 */
export function resolveRootSessionId(
  tabs: readonly { id: string; parentId?: string | null }[],
  sessionId: string,
): string {
  const byId = new Map(tabs.map(tab => [tab.id, tab]));
  let current = sessionId;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const parentId = byId.get(current)?.parentId;
    if (!parentId || seen.has(parentId)) break;
    current = parentId;
  }
  return current;
}

export function rootTaskCounts(root: RuntimeGuardRoot): { transfers: number; scripts: number; total: number } {
  const transfers = Math.max(
    root.pendingTransferCount,
    root.activities.filter(activity => activity.kind === "transfer").reduce((sum, activity) => sum + activity.count, 0),
  );
  const scripts = Math.max(
    root.runningScripts,
    root.activities.filter(activity => activity.kind === "script").reduce((sum, activity) => sum + activity.count, 0),
  );
  const activityTotal = root.activities.reduce((sum, activity) => sum + activity.count, 0);
  const total = Math.max(transfers + scripts, activityTotal);
  return { transfers, scripts, total };
}

export function rootHasActiveTasks(root: RuntimeGuardRoot): boolean {
  return rootTaskCounts(root).total > 0;
}

export interface DisconnectGuardDecision {
  shouldPrompt: boolean;
  requestedRootSessionId: string;
  root: RuntimeGuardRoot | null;
  transfers: number;
  scripts: number;
  otherTasks: number;
  totalTasks: number;
}

/**
 * Active disconnect preflight. A missing root (already gone / not a live root)
 * never blocks; only the owning root's pending transfer/script counts prompt.
 */
export function evaluateDisconnectGuard(
  summary: RuntimeGuardSummary,
  rootSessionId: string,
): DisconnectGuardDecision {
  const root = summary.roots.find(item => item.sessionId === rootSessionId) ?? null;
  const counts = root ? rootTaskCounts(root) : { transfers: 0, scripts: 0, total: 0 };
  return {
    shouldPrompt: counts.total > 0,
    requestedRootSessionId: rootSessionId,
    root,
    transfers: counts.transfers,
    scripts: counts.scripts,
    otherTasks: Math.max(0, counts.total - counts.transfers - counts.scripts),
    totalTasks: counts.total,
  };
}

export interface ExitGuardItem extends RuntimeGuardRoot {
  transfers: number;
  scripts: number;
  otherTasks: number;
  totalTasks: number;
}

export type ExitGuardReason = "none" | "tasks" | "unsaved" | "both" | "unknown";

export interface ExitGuardDecision {
  shouldPrompt: boolean;
  reason: ExitGuardReason;
  items: ExitGuardItem[];
  unsavedEditors: UnsavedEditorInfo[];
  activeTaskCount: number;
  activeRootCount: number;
  cleanConnectedRoots: number;
  totalRoots: number;
}

/**
 * Exit guard decision. Connected roots without tasks do NOT prompt: backend
 * RunEvent::Exit remains the fallback for a clean direct destroy.
 */
export function evaluateExitGuard(
  summary: RuntimeGuardSummary,
  unsavedEditors: readonly UnsavedEditorInfo[] = [],
): ExitGuardDecision {
  const items: ExitGuardItem[] = summary.roots
    .filter(rootHasActiveTasks)
    .map(root => {
      const counts = rootTaskCounts(root);
      return {
        ...root,
        transfers: counts.transfers,
        scripts: counts.scripts,
        otherTasks: Math.max(0, counts.total - counts.transfers - counts.scripts),
        totalTasks: counts.total,
      };
    });
  const itemTasks = items.reduce((sum, item) => sum + item.totalTasks, 0);
  const activeTaskCount = Math.max(summary.activeTaskCount, itemTasks);
  const unsaved = [...unsavedEditors];
  const hasTasks = activeTaskCount > 0 || items.length > 0;
  const hasUnsaved = unsaved.length > 0;
  const reason: ExitGuardReason = hasTasks && hasUnsaved ? "both" : hasTasks ? "tasks" : hasUnsaved ? "unsaved" : "none";
  return {
    shouldPrompt: hasTasks || hasUnsaved,
    reason,
    items,
    unsavedEditors: unsaved,
    activeTaskCount,
    activeRootCount: summary.activeRootCount,
    cleanConnectedRoots: summary.roots.filter(root => root.state === "connected" && !rootHasActiveTasks(root)).length,
    totalRoots: summary.roots.length,
  };
}

/**
 * Used when the guard summary cannot be read (or direct destroy fails): the
 * window stays open with an error and only an explicit retry/cancel is offered.
 */
export function createUnknownExitDecision(unsavedEditors: readonly UnsavedEditorInfo[] = []): ExitGuardDecision {
  return {
    shouldPrompt: true,
    reason: "unknown",
    items: [],
    unsavedEditors: [...unsavedEditors],
    activeTaskCount: 0,
    activeRootCount: 0,
    cleanConnectedRoots: 0,
    totalRoots: 0,
  };
}

export interface GuardSummaryLine {
  scope: string;
  kind: "transfer" | "script" | "unsaved";
  count: number;
}

export function buildDisconnectSummaryLines(decision: DisconnectGuardDecision): GuardSummaryLine[] {
  if (!decision.root) return [];
  const scope = decision.root.sessionId;
  const lines: GuardSummaryLine[] = [];
  if (decision.transfers > 0) lines.push({ scope, kind: "transfer", count: decision.transfers });
  if (decision.scripts > 0) lines.push({ scope, kind: "script", count: decision.scripts });
  return lines;
}

export function buildExitSummaryLines(decision: ExitGuardDecision): GuardSummaryLine[] {
  const lines: GuardSummaryLine[] = [];
  for (const item of decision.items) {
    if (item.transfers > 0) lines.push({ scope: item.sessionId, kind: "transfer", count: item.transfers });
    if (item.scripts > 0) lines.push({ scope: item.sessionId, kind: "script", count: item.scripts });
  }
  for (const editor of decision.unsavedEditors) lines.push({ scope: editor.id, kind: "unsaved", count: 1 });
  return lines;
}

export interface ExitCleanupPlan {
  allSucceeded: boolean;
  clearRuntimeProjection: boolean;
  removeRootSessionIds: string[];
  failed: ShutdownFailure[];
  failedSessionIds: string[];
}

/**
 * Only a fully successful shutdown clears local runtime tabs. On failure the
 * window stays open and the dialog offers retry/cancel; nothing is cleared.
 */
export function planExitCleanup(
  summary: RuntimeGuardSummary,
  result: ShutdownAllResult,
  localRootSessionIds?: readonly string[],
): ExitCleanupPlan {
  const failed = [...result.failed];
  const allSucceeded = failed.length === 0;
  const rootIds = localRootSessionIds ?? summary.roots.map(root => root.sessionId);
  return {
    allSucceeded,
    clearRuntimeProjection: allSucceeded,
    removeRootSessionIds: allSucceeded ? [...new Set(rootIds.filter(Boolean))] : [],
    failed,
    failedSessionIds: failed.map(item => item.sessionId),
  };
}

/** Local non-restored roots are runtime instances; restored placeholders are layout only. */
export function listLocalRuntimeRootIds(tabs: readonly { id: string; parentId?: string | null; restored?: boolean }[]): string[] {
  return tabs.filter(tab => !tab.parentId && !tab.restored).map(tab => tab.id);
}
