/**
 * Workspace Layout persistence, version 2 (Phase 3 / D26-D29).
 *
 * Persisted shape (camelCase, stored in ConfigStore under `workspace.layout`):
 *
 *   {
 *     "version": 2,
 *     "root": <Split tree with 1..MAX_WORKSPACE_PANES panes and ratios>,
 *     "assignments": { "<paneId>": ConnectionRef | null, ... },
 *     "selectedPaneId": "<paneId>"
 *   }
 *
 * A persisted assignment is a `ConnectionRef { savedSessionId, groupId,
 * channelIndex }` — never a runtime SessionId, ViewId, auth context, process id
 * or configuration copy. Consequently:
 * - the same saved asset may occupy several Panes as independent instances
 *   (different `groupId`) or as channels of one connection instance (same
 *   `groupId`, different `channelIndex`);
 * - the same complete triple may appear at most once in a layout;
 * - version 1 payloads are never migrated (`parsePersistedWorkspaceLayout`
 *   returns null): they stored runtime SessionIds, not `ConnectionRef`s. Startup
 *   recognises a structurally valid v1 payload, preserves the raw original
 *   under `workspace.layout.v1.backup` (only when no backup exists yet), deletes
 *   the active key and starts from a default layout. Corrupt or unknown
 *   (non-v1) payloads stay fail-closed and are never overwritten (D14).
 *
 * Parsing/planning are pure. `planWorkspaceRestore` only produces placeholders
 * and assignments; it never connects, spawns, runs scripts or starts transfers
 * (D26). Panes whose saved asset is missing from the library are cleared (D29),
 * while every other Pane keeps its restored reference.
 */
import {
  MAX_WORKSPACE_PANES,
  collectPaneIds,
  type LayoutNode,
  type PaneId,
  type SplitLayoutState,
} from "./split-layout.ts";
import {
  connectionRefKey,
  normalizeConnectionRef,
  type ConnectionRef,
  type RestoredViewPlaceholder,
  type RestoreWarning,
  type ViewRefResolver,
  type WorkspaceRestorePlan,
} from "./session-views.ts";
import type { LibrarySnapshot } from "./session-library.ts";

export const WORKSPACE_LAYOUT_VERSION = 2;
export type WorkspaceLayoutVersion = 2;

/** ConfigStore key of the active persisted Workspace layout. */
export const WORKSPACE_LAYOUT_KEY = "workspace.layout";
/** ConfigStore key that preserves the raw legacy v1 payload before reset. */
export const WORKSPACE_LAYOUT_V1_BACKUP_KEY = "workspace.layout.v1.backup";
/** Version marker written by TauTerm <= v0.6.18 (runtime SessionIds per Pane). */
export const LEGACY_WORKSPACE_LAYOUT_VERSION = 1;

/** Maximum recursion depth that can still yield a valid tree under the Pane cap. */
const MAX_WORKSPACE_TREE_DEPTH = MAX_WORKSPACE_PANES;

/**
 * A failed startup read never grants permission to overwrite the persisted
 * Workspace. `libraryStatus` replaces the old catalog status once SessionContext
 * owns the Session Library snapshot; both must be ready and restoration finished.
 */
export function canPersistWorkspaceLayout(
  layoutStatus: "loading" | "ready" | "error",
  libraryStatus: "loading" | "ready" | "error",
  restoring: boolean,
): boolean {
  return layoutStatus === "ready" && libraryStatus === "ready" && !restoring;
}

/** Persisted wire shape, version 2. */
export interface PersistedWorkspaceLayoutV2 {
  version: WorkspaceLayoutVersion;
  root: LayoutNode;
  assignments: Record<PaneId, ConnectionRef | null>;
  selectedPaneId: PaneId;
}

/** Parsed geometry/selection state plus the persisted connection refs per Pane. */
export interface WorkspaceLayoutSnapshot {
  /** Split geometry and selection. Parsing yields `assignments[paneId] = null` until a restore plan exists. */
  state: SplitLayoutState;
  /** Persisted connection reference per Pane (null = empty Pane). */
  refs: Record<PaneId, ConnectionRef | null>;
}

/**
 * Parse result: `.state` (SplitLayoutState with viewIds in `assignments` once
 * restored) and `.refs` (persisted ConnectionRefs). No legacy state mirrors are
 * exposed; callers must consume this `{ state, refs }` shape.
 */
export type ParsedWorkspaceLayout = WorkspaceLayoutSnapshot;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLayoutNode(
  value: unknown,
  paneIds: Set<string>,
  splitIds: Set<string>,
  depth: number,
): LayoutNode | null {
  // Bound recursion before walking a hostile/corrupt deeply nested payload.
  if (depth > MAX_WORKSPACE_TREE_DEPTH) return null;
  if (!isRecord(value) || typeof value.type !== "string" || typeof value.id !== "string" || !value.id) {
    return null;
  }

  if (value.type === "pane") {
    if (paneIds.has(value.id) || paneIds.size >= MAX_WORKSPACE_PANES) return null;
    paneIds.add(value.id);
    return { type: "pane", id: value.id };
  }

  if (value.type !== "split") return null;
  if (splitIds.has(value.id)) return null;
  if (value.direction !== "horizontal" && value.direction !== "vertical") return null;
  if (typeof value.ratio !== "number" || !Number.isFinite(value.ratio)) return null;
  if (value.ratio < 0.05 || value.ratio > 0.95) return null;

  splitIds.add(value.id);
  const first = parseLayoutNode(value.first, paneIds, splitIds, depth + 1);
  const second = parseLayoutNode(value.second, paneIds, splitIds, depth + 1);
  if (!first || !second) return null;

  return {
    type: "split",
    id: value.id,
    direction: value.direction,
    ratio: value.ratio,
    first,
    second,
  };
}

function countLayoutPanes(node: LayoutNode): number {
  if (node.type === "pane") return 1;
  return countLayoutPanes(node.first) + countLayoutPanes(node.second);
}

/**
 * Defensively parse a persisted v2 Workspace layout.
 *
 * Returns null for missing/corrupt JSON, v1 or unknown versions, invalid trees
 * (wrong ratio/direction/depth/duplicate ids), more than MAX_WORKSPACE_PANES
 * Panes, invalid refs, a groupId bound to two different saved assets, or a
 * complete `(savedSessionId, groupId, channelIndex)` triple used by two Panes.
 * Never throws on corrupt input and never writes back.
 */
export function parsePersistedWorkspaceLayout(raw: string | null): ParsedWorkspaceLayout | null {
  if (typeof raw !== "string" || raw.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || parsed.version !== WORKSPACE_LAYOUT_VERSION) return null;

  const paneIds = new Set<string>();
  const splitIds = new Set<string>();
  const root = parseLayoutNode(parsed.root, paneIds, splitIds, 0);
  if (
    !root
    || paneIds.size < 1
    || paneIds.size > MAX_WORKSPACE_PANES
    || countLayoutPanes(root) !== paneIds.size
  ) {
    return null;
  }

  if (typeof parsed.selectedPaneId !== "string" || !paneIds.has(parsed.selectedPaneId)) return null;
  if (!isRecord(parsed.assignments)) return null;

  const treePaneIds = collectPaneIds(root);
  const assignments: Record<PaneId, string | null> = {};
  const refs: Record<PaneId, ConnectionRef | null> = {};
  const savedSessionIdByGroupId = new Map<string, string>();
  const seenRefKeys = new Set<string>();

  for (const paneId of treePaneIds) {
    assignments[paneId] = null;
    const rawRef = parsed.assignments[paneId];
    if (rawRef === null || rawRef === undefined) {
      refs[paneId] = null;
      continue;
    }
    const ref = normalizeConnectionRef(rawRef);
    if (!ref) return null;

    // A connection group belongs to exactly one saved asset.
    const groupSavedId = savedSessionIdByGroupId.get(ref.groupId);
    if (groupSavedId === undefined) {
      savedSessionIdByGroupId.set(ref.groupId, ref.savedSessionId);
    } else if (groupSavedId !== ref.savedSessionId) {
      return null;
    }

    // One complete (savedSessionId, groupId, channelIndex) may occupy at most one Pane.
    const key = connectionRefKey(ref);
    if (seenRefKeys.has(key)) return null;
    seenRefKeys.add(key);
    refs[paneId] = ref;
  }

  const state: SplitLayoutState = {
    root,
    assignments,
    selectedPaneId: parsed.selectedPaneId,
  };
  return { state, refs };
}

/**
 * Recognise a structurally valid v1 layout written by TauTerm <= v0.6.18.
 *
 * v1 stored runtime SessionIds per Pane, so it cannot become a v2
 * `ConnectionRef` layout without inventing identities. This validator only
 * confirms that the raw payload really is a legacy v1 layout (old tree shape,
 * one Session per Pane, valid selection); its assignments are never migrated or
 * returned to runtime. Truncated/corrupt v1 payloads are NOT legacy: they stay
 * fail-closed so the on-disk evidence is preserved.
 */
export function isLegacyV1WorkspaceLayout(raw: string | null): boolean {
  if (typeof raw !== "string" || raw.length === 0) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || parsed.version !== LEGACY_WORKSPACE_LAYOUT_VERSION) return false;

  const paneIds = new Set<string>();
  const splitIds = new Set<string>();
  const root = parseLayoutNode(parsed.root, paneIds, splitIds, 0);
  if (
    !root
    || paneIds.size < 1
    || paneIds.size > MAX_WORKSPACE_PANES
    || countLayoutPanes(root) !== paneIds.size
  ) {
    return false;
  }

  if (typeof parsed.selectedPaneId !== "string" || !paneIds.has(parsed.selectedPaneId)) return false;
  if (!isRecord(parsed.assignments)) return false;

  const assignedSessionIds = new Set<string>();
  for (const paneId of collectPaneIds(root)) {
    const assigned = parsed.assignments[paneId];
    if (assigned !== null && assigned !== undefined && typeof assigned !== "string") return false;
    const sessionId = typeof assigned === "string" && assigned.length > 0 ? assigned : null;
    if (!sessionId) continue;
    // v1 allowed one runtime Session in at most one Pane; duplicates were rejected
    // by its parser, so a payload violating that is corrupt rather than legacy.
    if (assignedSessionIds.has(sessionId)) return false;
    assignedSessionIds.add(sessionId);
  }
  return true;
}

export type PersistedWorkspaceLayoutKind = "absent" | "valid" | "legacy-v1" | "invalid";

/**
 * Distinguish "no layout has ever been saved" (safe to start fresh), a valid
 * v2 layout, a structurally valid v0.6.18 v1 layout (eligible for a backed-up
 * reset), and a corrupted/unknown payload, which must block autosave so this
 * process never overwrites the on-disk evidence with a default pane.
 */
export function classifyPersistedWorkspaceLayout(raw: string | null): PersistedWorkspaceLayoutKind {
  if (typeof raw !== "string" || raw.length === 0) return "absent";

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "invalid";
  }
  if (!isRecord(parsed)) return "invalid";

  if (parsed.version === WORKSPACE_LAYOUT_VERSION) {
    return parsePersistedWorkspaceLayout(raw) ? "valid" : "invalid";
  }
  if (parsed.version === LEGACY_WORKSPACE_LAYOUT_VERSION) {
    return isLegacyV1WorkspaceLayout(raw) ? "legacy-v1" : "invalid";
  }
  return "invalid";
}

export type LegacyV1LayoutResetPlan =
  | {
    /** Preserve the raw payload under the backup key first, then delete the active key. */
    action: "backup-and-delete";
    backupKey: typeof WORKSPACE_LAYOUT_V1_BACKUP_KEY;
    deleteKey: typeof WORKSPACE_LAYOUT_KEY;
    raw: string;
  }
  | {
    /** A backup already exists and must not be overwritten; only delete the active key. */
    action: "delete-only";
    backupKey: typeof WORKSPACE_LAYOUT_V1_BACKUP_KEY;
    deleteKey: typeof WORKSPACE_LAYOUT_KEY;
  };

/**
 * Pure startup plan for a legacy v1 layout.
 *
 * `existingBackup` is whatever is currently stored under
 * `workspace.layout.v1.backup` (`null`/`undefined` when absent). An existing
 * backup is never overwritten. Returns null unless `raw` is a valid legacy v1
 * payload, so non-v1/corrupt input keeps the existing fail-closed handling.
 */
export function planLegacyV1LayoutReset(
  raw: string | null,
  existingBackup: unknown,
): LegacyV1LayoutResetPlan | null {
  if (!isLegacyV1WorkspaceLayout(raw)) return null;
  const backupExists = existingBackup !== null && existingBackup !== undefined;
  if (backupExists) {
    return {
      action: "delete-only",
      backupKey: WORKSPACE_LAYOUT_V1_BACKUP_KEY,
      deleteKey: WORKSPACE_LAYOUT_KEY,
    };
  }
  return {
    action: "backup-and-delete",
    backupKey: WORKSPACE_LAYOUT_V1_BACKUP_KEY,
    deleteKey: WORKSPACE_LAYOUT_KEY,
    raw: raw as string,
  };
}

/**
 * Persist geometry, selection and resolved connection refs as version 2.
 *
 * `resolveRef(viewId)` maps each in-memory view assignment to its persisted
 * ConnectionRef; returning null (temporary/unsaved instance, placeholder without
 * a saved asset, deleted asset) clears that Pane's reference while preserving
 * the Pane tree. If several Panes somehow resolve to the same complete triple
 * (or share a viewId), only one reference is persisted: the selected Pane wins,
 * otherwise the first Pane in Split Tree order; other Panes keep their slot but
 * serialize as null.
 */
export function serializeWorkspaceLayout(
  state: SplitLayoutState,
  resolveRef: ViewRefResolver,
): string {
  if (typeof resolveRef !== "function") {
    throw new TypeError("serializeWorkspaceLayout requires a view ref resolver function");
  }

  const paneIds = collectPaneIds(state.root);
  const resolvedByPane: Record<PaneId, ConnectionRef | null> = {};
  for (const paneId of paneIds) {
    const viewId = state.assignments[paneId];
    if (typeof viewId !== "string" || viewId.length === 0) {
      resolvedByPane[paneId] = null;
      continue;
    }
    let rawRef: unknown = null;
    try {
      rawRef = resolveRef(viewId);
    } catch {
      rawRef = null;
    }
    resolvedByPane[paneId] = normalizeConnectionRef(rawRef);
  }

  // Enforce "one complete triple per layout"; selected Pane has priority.
  const orderedPaneIds = [
    ...(paneIds.includes(state.selectedPaneId) ? [state.selectedPaneId] : []),
    ...paneIds.filter(paneId => paneId !== state.selectedPaneId),
  ];
  const seenKeys = new Set<string>();
  const assignments: Record<PaneId, ConnectionRef | null> = {};
  for (const paneId of paneIds) assignments[paneId] = null;
  for (const paneId of orderedPaneIds) {
    const ref = resolvedByPane[paneId];
    if (!ref) continue;
    const key = connectionRefKey(ref);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    assignments[paneId] = ref;
  }

  const payload: PersistedWorkspaceLayoutV2 = {
    version: WORKSPACE_LAYOUT_VERSION,
    root: state.root,
    assignments,
    selectedPaneId: state.selectedPaneId,
  };
  return JSON.stringify(payload);
}

/** Accepted library sources for restore planning: a snapshot or a set of existing saved ids. */
export type WorkspaceRestoreLibrary = Pick<LibrarySnapshot, "sessions"> | ReadonlySet<string>;

function toExistingSavedSessionIds(source: WorkspaceRestoreLibrary | null | undefined): ReadonlySet<string> {
  if (!source) return new Set<string>();
  if (source instanceof Set) return source as ReadonlySet<string>;
  const maybeSnapshot = source as { sessions?: unknown; has?: unknown };
  if (Array.isArray(maybeSnapshot.sessions)) {
    const ids = new Set<string>();
    for (const session of maybeSnapshot.sessions as SessionSummaryLike[]) {
      if (session && typeof session.id === "string" && session.id.length > 0) ids.add(session.id);
    }
    return ids;
  }
  if (typeof maybeSnapshot.has === "function") return source as ReadonlySet<string>;
  return new Set<string>();
}

interface SessionSummaryLike {
  id?: unknown;
}

function readRef(
  refs: Record<PaneId, ConnectionRef | null> | undefined,
  paneId: PaneId,
): ConnectionRef | null {
  if (!refs || !Object.prototype.hasOwnProperty.call(refs, paneId)) return null;
  return normalizeConnectionRef(refs[paneId]);
}

/**
 * Pure restore plan for a parsed v2 layout against the current library snapshot.
 *
 * - Only saved assets present in `librarySnapshot` are restored. A Pane whose
 *   saved asset is missing gets `assignments[paneId] = null` and no placeholder;
 *   the other Panes keep their refs. A `missing_saved_session` warning records
 *   the affected Panes (D29: the position stays empty after restart).
 * - Connection groups are keyed by unique `groupId` in first-reference (Split
 *   Tree pane) order. Each group always gets one root placeholder
 *   (`channelIndex: null`, `placeholderParentId: null`), even when only channel
 *   refs were persisted (then the root placeholder has no Pane assignment but is
 *   included in `tabs` so the user can connect it later).
 * - Every referenced channel index yields one child placeholder with
 *   `placeholderParentId = root placeholder viewId` and
 *   `placeholderChannelIndex = channelIndex`; channels of the same group share
 *   that root placeholder and appear in ascending index order.
 * - All placeholder ids come from `generateViewId` (deterministic in tests).
 * - No connection, process, script or transfer is started; no state is mutated.
 */
export function planWorkspaceRestore(
  parsed: WorkspaceLayoutSnapshot,
  librarySnapshot: WorkspaceRestoreLibrary | null | undefined,
  generateViewId: () => string,
): WorkspaceRestorePlan {
  const paneIds = collectPaneIds(parsed.state.root);
  const existingSavedIds = toExistingSavedSessionIds(librarySnapshot);

  interface PendingGroup {
    groupId: string;
    savedSessionId: string;
    rootRef: ConnectionRef | null;
    channelRefs: Map<number, ConnectionRef>;
    panes: Array<{ paneId: PaneId; ref: ConnectionRef }>;
  }
  const groups = new Map<string, PendingGroup>();
  const assignments: Record<PaneId, string | null> = {};
  for (const paneId of paneIds) assignments[paneId] = null;
  const missingPanesBySavedId = new Map<string, PaneId[]>();

  for (const paneId of paneIds) {
    const ref = readRef(parsed.refs, paneId);
    if (!ref) continue;
    if (!existingSavedIds.has(ref.savedSessionId)) {
      let missing = missingPanesBySavedId.get(ref.savedSessionId);
      if (!missing) {
        missing = [];
        missingPanesBySavedId.set(ref.savedSessionId, missing);
      }
      missing.push(paneId);
      continue;
    }
    let group = groups.get(ref.groupId);
    if (!group) {
      group = {
        groupId: ref.groupId,
        savedSessionId: ref.savedSessionId,
        rootRef: null,
        channelRefs: new Map<number, ConnectionRef>(),
        panes: [],
      };
      groups.set(ref.groupId, group);
    }
    // Parser rejects a groupId bound to two saved assets; tolerate hand-built
    // input by leaving the conflicting Pane empty rather than guessing.
    if (group.savedSessionId !== ref.savedSessionId) continue;
    if (ref.channelIndex === null) {
      if (!group.rootRef) group.rootRef = ref;
    } else if (!group.channelRefs.has(ref.channelIndex)) {
      group.channelRefs.set(ref.channelIndex, ref);
    }
    group.panes.push({ paneId, ref });
  }

  const tabs: RestoredViewPlaceholder[] = [];
  for (const group of groups.values()) {
    const rootViewId = generateViewId();
    // Canonical root ref even when only channel refs were persisted.
    const rootRef: ConnectionRef = group.rootRef ?? {
      savedSessionId: group.savedSessionId,
      groupId: group.groupId,
      channelIndex: null,
    };
    tabs.push({
      viewId: rootViewId,
      savedSessionId: group.savedSessionId,
      groupId: group.groupId,
      channelIndex: null,
      kind: "root",
      placeholderParentId: null,
      placeholderChannelIndex: null,
      ref: rootRef,
    });
    for (const pane of group.panes) {
      if (pane.ref.channelIndex === null) assignments[pane.paneId] = rootViewId;
    }

    const channelIndexes = [...group.channelRefs.keys()].sort((left, right) => left - right);
    for (const channelIndex of channelIndexes) {
      const channelViewId = generateViewId();
      const channelRef = group.channelRefs.get(channelIndex)!;
      tabs.push({
        viewId: channelViewId,
        savedSessionId: group.savedSessionId,
        groupId: group.groupId,
        channelIndex,
        kind: "channel",
        placeholderParentId: rootViewId,
        placeholderChannelIndex: channelIndex,
        ref: channelRef,
      });
      for (const pane of group.panes) {
        if (pane.ref.channelIndex === channelIndex) assignments[pane.paneId] = channelViewId;
      }
    }
  }

  const warnings: RestoreWarning[] = [];
  for (const [savedSessionId, paneIdsMissing] of missingPanesBySavedId) {
    warnings.push({ code: "missing_saved_session", savedSessionId, paneIds: paneIdsMissing });
  }

  const selectedPaneId = parsed.state.selectedPaneId;
  const selectedViewId = Object.prototype.hasOwnProperty.call(assignments, selectedPaneId)
    ? assignments[selectedPaneId]
    : null;

  return {
    tabs,
    assignments,
    selectedPaneId,
    selectedViewId,
    warnings,
  };
}

export type { ConnectionRef, RestoredViewPlaceholder, RestoreWarning, ViewRefResolver, WorkspaceRestorePlan };
export { connectionRefKey };
