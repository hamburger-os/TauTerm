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
 * - version 1 payloads are rejected (`parsePersistedWorkspaceLayout` returns
 *   null); the layout is not the old session library and is never migrated (D14).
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
 * Parse result. New code consumes `.state` (SplitLayoutState with viewIds in
 * `assignments` once restored) and `.refs` (persisted ConnectionRefs).
 *
 * Transitional compatibility: the object ALSO exposes `root`, `assignments` and
 * `selectedPaneId` mirroring `.state` so the not-yet-rewritten
 * `SplitLayoutContext` still compiles and runs when it treats the result as a
 * SplitLayoutState. Those mirror fields are viewIds/null, not persisted refs, so
 * the old Context cannot restore v2 references; it must be switched to
 * `.state`/`.refs` + `planWorkspaceRestore`. Do not use the mirrors in new code.
 */
export interface ParsedWorkspaceLayout extends SplitLayoutState, WorkspaceLayoutSnapshot {}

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

function attachLegacyStateMirrors(
  state: SplitLayoutState,
  refs: Record<PaneId, ConnectionRef | null>,
): ParsedWorkspaceLayout {
  const parsed = {
    state,
    refs,
    root: state.root,
    assignments: state.assignments,
    selectedPaneId: state.selectedPaneId,
  } as ParsedWorkspaceLayout;
  return parsed;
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
  return attachLegacyStateMirrors(state, refs);
}

/**
 * Distinguish "no layout has ever been saved" (safe to start fresh) from a
 * present-but-rejected layout (v1/corrupt/unknown), which must block autosave
 * so this process never overwrites the on-disk evidence with a default pane.
 */
export function classifyPersistedWorkspaceLayout(raw: string | null): "absent" | "valid" | "invalid" {
  if (typeof raw !== "string" || raw.length === 0) return "absent";
  return parsePersistedWorkspaceLayout(raw) ? "valid" : "invalid";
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
): string;
/**
 * @deprecated Transitional overload for the not-yet-rewritten SplitLayoutContext.
 * The legacy `(state, stableSessionIds)` call cannot identify connection groups
 * (independent instances vs child channels), so every assignment is written as
 * null (temporary-instance semantics). The v1 format is NOT emitted. Replace the
 * caller with a ViewRefResolver; do not add new uses of this overload.
 */
export function serializeWorkspaceLayout(
  state: SplitLayoutState,
  legacyStableSessionIds: ReadonlyMap<string, string>,
): string;
export function serializeWorkspaceLayout(
  state: SplitLayoutState,
  resolveRefOrLegacy: ViewRefResolver | ReadonlyMap<string, string>,
): string {
  // Legacy Map callers get null refs: without a ViewRefResolver there is no sound
  // way to distinguish independent instances from child channels of one connection.
  const resolveRef: ViewRefResolver = typeof resolveRefOrLegacy === "function"
    ? resolveRefOrLegacy
    : () => null;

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
