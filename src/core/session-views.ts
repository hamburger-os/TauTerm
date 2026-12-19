/**
 * Pure view / connection-group identity model shared by the Workspace layout and
 * the runtime view registry.
 *
 * A persisted layout stores connection references, never process runtime state:
 *
 *   ConnectionRef = (savedSessionId, groupId, channelIndex)
 *
 * - `savedSessionId` identifies the durable saved asset.
 * - `groupId` identifies one connection instance of that asset. All views of one
 *   independent instance (root + SSH child channels) share the same `groupId`.
 *   Opening the same saved asset twice yields two independent instances with
 *   different `groupId`s.
 * - `channelIndex` is `null` for the root view and a non-negative integer for a
 *   child channel inside that connection instance.
 *
 * A complete triple must occur at most once in a persisted layout; distinct
 * views of the same saved asset are distinguished by `groupId` or `channelIndex`.
 */
import type { PaneId } from "./split-layout.ts";

export type SavedSessionId = string;
export type ViewId = string;
export type GroupId = string;

/** The concrete connection a view restores. Contains no secrets or runtime IDs. */
export interface ConnectionRef {
  readonly savedSessionId: SavedSessionId;
  readonly groupId: GroupId;
  /** null = root view; >= 0 = child channel index within this connection instance. */
  readonly channelIndex: number | null;
}

/** Resolves an in-memory view assignment to its persisted connection reference. */
export type ViewRefResolver = (viewId: ViewId) => ConnectionRef | null;

export type RestoredViewKind = "root" | "channel";

/**
 * Pure description of one placeholder produced by restore planning. The
 * placeholder is not a live session: no connection, process, script or transfer
 * is started for it. SessionContext materializes tabs/runtime views from these
 * only after an explicit user action (or for offline workbenches when opened).
 */
export interface RestoredViewPlaceholder {
  /** Fresh view identity allocated by the planner's `generateViewId`. */
  readonly viewId: ViewId;
  readonly savedSessionId: SavedSessionId;
  readonly groupId: GroupId;
  /** null for the group's root placeholder; the channel index for child placeholders. */
  readonly channelIndex: number | null;
  readonly kind: RestoredViewKind;
  /** Channel placeholders point at their group's root placeholder; root placeholders use null. */
  readonly placeholderParentId: ViewId | null;
  /** Channel placeholders carry the same non-negative channel index as `channelIndex`; root uses null. */
  readonly placeholderChannelIndex: number | null;
  /** Canonical persisted reference this placeholder stands for. */
  readonly ref: ConnectionRef;
}

/** Non-fatal notes emitted while planning a restore. */
export interface RestoreWarning {
  /** A pane referenced a saved asset that no longer exists in the library; its assignment was cleared. */
  readonly code: "missing_saved_session";
  readonly savedSessionId: SavedSessionId;
  readonly paneIds: PaneId[];
}

/** Pure restore plan. It performs no side effects and is safe to compute during startup. */
export interface WorkspaceRestorePlan {
  /**
   * Placeholder views in deterministic order: for each connection group (first
   * reference in Split Tree pane order) the root placeholder first, then its
   * referenced channel placeholders in ascending `channelIndex` order. A root
   * placeholder with no persisted root reference is included but unassigned.
   */
  readonly tabs: RestoredViewPlaceholder[];
  /** Pane → placeholder `viewId` (or null when the pane was empty or its asset is missing). */
  readonly assignments: Record<PaneId, ViewId | null>;
  readonly selectedPaneId: PaneId;
  /** Placeholder assigned to the selected pane, or null. */
  readonly selectedViewId: ViewId | null;
  readonly warnings: RestoreWarning[];
}

/** Alias kept for call sites that prefer the shorter domain name. */
export type RestorePlan = WorkspaceRestorePlan;

/**
 * In-memory view instance for the runtime view registry. `ref` is null for a
 * temporary/unsaved instance (or before any connection is associated); such a
 * view resolves to `null` and is never written into a persisted layout.
 */
export interface ViewInstance {
  readonly viewId: ViewId;
  readonly ref: ConnectionRef | null;
  /** Runtime session currently bound to the view; null while not connected. */
  readonly sessionId: string | null;
}

/* -------------------------------------------------------------------------- */
/* Reference helpers                                                            */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural validation used by parse/serialize and resolver hardening. */
export function isValidConnectionRef(value: unknown): value is ConnectionRef {
  if (!isRecord(value)) return false;
  if (typeof value.savedSessionId !== "string" || value.savedSessionId.length === 0) return false;
  if (typeof value.groupId !== "string" || value.groupId.length === 0) return false;
  if (value.channelIndex === null) return true;
  return typeof value.channelIndex === "number"
    && Number.isSafeInteger(value.channelIndex)
    && value.channelIndex >= 0;
}

/** Returns a normalized plain copy, or null when the value is not a valid ref. */
export function normalizeConnectionRef(value: unknown): ConnectionRef | null {
  if (!isValidConnectionRef(value)) return null;
  return {
    savedSessionId: value.savedSessionId,
    groupId: value.groupId,
    channelIndex: value.channelIndex,
  };
}

/** Collision-free identity key for one complete `(savedSessionId, groupId, channelIndex)` triple. */
export function connectionRefKey(ref: ConnectionRef): string {
  return `${encodeURIComponent(ref.savedSessionId)}\u0000${encodeURIComponent(ref.groupId)}\u0000${
    ref.channelIndex === null ? "root" : String(ref.channelIndex)
  }`;
}

export function areConnectionRefsEqual(left: ConnectionRef, right: ConnectionRef): boolean {
  return (
    left.savedSessionId === right.savedSessionId
    && left.groupId === right.groupId
    && left.channelIndex === right.channelIndex
  );
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertChannelIndex(channelIndex: number): void {
  if (!Number.isSafeInteger(channelIndex) || channelIndex < 0) {
    throw new RangeError("channelIndex must be a non-negative safe integer");
  }
}

/** Root reference of a brand new independent connection instance (fresh groupId). */
export function createRootConnectionRef(
  savedSessionId: SavedSessionId,
  generateGroupId: () => GroupId,
): ConnectionRef {
  assertNonEmpty(savedSessionId, "savedSessionId");
  const groupId = generateGroupId();
  assertNonEmpty(groupId, "groupId");
  return { savedSessionId, groupId, channelIndex: null };
}

/** Child-channel reference inside an existing connection instance (shares its groupId). */
export function createChannelConnectionRef(
  groupRef: ConnectionRef,
  channelIndex: number,
): ConnectionRef {
  assertNonEmpty(groupRef.savedSessionId, "savedSessionId");
  assertNonEmpty(groupRef.groupId, "groupId");
  assertChannelIndex(channelIndex);
  return {
    savedSessionId: groupRef.savedSessionId,
    groupId: groupRef.groupId,
    channelIndex,
  };
}

/**
 * Allocate a channel index that has never been used in the group. Channel
 * indices are monotonic within a connection instance (max + 1) so a closed
 * channel's index is never reused by a later channel (no ABA for persisted refs
 * or placeholder parents).
 */
export function allocateChannelIndex(usedChannelIndexes: Iterable<number | null | undefined>): number {
  let max = -1;
  for (const index of usedChannelIndexes) {
    if (typeof index === "number" && Number.isSafeInteger(index) && index > max) max = index;
  }
  return max + 1;
}

/** One valid logical channel slot (non-negative safe integer), or null. */
export function normalizeChannelIndex(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Normalize candidate logical channel slots: valid non-negative safe integers only,
 * unique and ascending. Persisted slot order is never renumbered into 0..n-1.
 */
export function normalizeChannelIndexes(indexes: Iterable<number | null | undefined>): number[] {
  const slots = new Set<number>();
  for (const index of indexes) {
    const slot = normalizeChannelIndex(index);
    if (slot !== null) slots.add(slot);
  }
  return [...slots].sort((left, right) => left - right);
}

/** Minimal channel-view shape needed to derive Workspace-owned logical slots. */
export interface ChannelViewRow {
  readonly parentId?: string | null;
  readonly channelIndex?: number | null;
}

/**
 * Logical channel slots represented by the child views of one root instance.
 * Restored channel placeholders and processed/retained child views contribute their
 * saved `channelIndex`, so a gap (for example `[2, 5]`) stays exactly `[2, 5]`.
 */
export function collectInstanceChannelIndexes(
  rows: Iterable<ChannelViewRow>,
  rootId: string,
): number[] {
  const slots: Array<number | null | undefined> = [];
  for (const row of rows) {
    if (row.parentId === rootId) slots.push(row.channelIndex);
  }
  return normalizeChannelIndexes(slots);
}

/**
 * Materialization plan for one root connect: the lowest saved slot becomes the
 * connector's first terminal channel (`initialChannelIndex`), and the remaining
 * saved slots are opened explicitly afterwards. `initialChannelIndex: null`
 * means a fresh connection with no saved channel views (historical auto slot 0).
 */
export interface ChannelMaterializationPlan {
  readonly initialChannelIndex: number | null;
  readonly remainingChannelIndexes: number[];
}

export function planChannelMaterialization(
  channelIndexes: Iterable<number | null | undefined>,
): ChannelMaterializationPlan {
  const slots = normalizeChannelIndexes(channelIndexes);
  return {
    initialChannelIndex: slots[0] ?? null,
    remainingChannelIndexes: slots.slice(1),
  };
}

/* -------------------------------------------------------------------------- */
/* View instance factories + registry resolver                                  */
/* -------------------------------------------------------------------------- */

/**
 * Create the root view of a NEW independent connection instance of `savedSessionId`.
 * Calling this twice for the same saved asset produces two distinct groupIds,
 * because each instance owns its own runtime connection and child channels.
 */
export function createRootViewInstance(init: {
  savedSessionId: SavedSessionId;
  generateGroupId: () => GroupId;
  generateViewId: () => ViewId;
  sessionId?: string | null;
}): ViewInstance {
  const viewId = init.generateViewId();
  assertNonEmpty(viewId, "viewId");
  return {
    viewId,
    ref: createRootConnectionRef(init.savedSessionId, init.generateGroupId),
    sessionId: init.sessionId ?? null,
  };
}

/**
 * Create a child-channel view inside an existing connection instance. The
 * resulting view shares `groupId` (and `savedSessionId`) with `groupRef`; only
 * `channelIndex` differs. Use `allocateChannelIndex` with the group's existing
 * indexes to obtain a fresh index.
 */
export function createChannelViewInstance(init: {
  groupRef: ConnectionRef;
  channelIndex: number;
  generateViewId: () => ViewId;
  sessionId?: string | null;
}): ViewInstance {
  const viewId = init.generateViewId();
  assertNonEmpty(viewId, "viewId");
  return {
    viewId,
    ref: createChannelConnectionRef(init.groupRef, init.channelIndex),
    sessionId: init.sessionId ?? null,
  };
}

/** Build a `ViewRefResolver` for the runtime view registry. Temporary views resolve to null. */
export function createViewRefResolver(
  views: ReadonlyMap<ViewId, ViewInstance> | Readonly<Record<ViewId, ViewInstance>>,
): ViewRefResolver {
  const byMap = typeof (views as ReadonlyMap<ViewId, ViewInstance>).get === "function";
  return (viewId: ViewId): ConnectionRef | null => {
    const view = byMap
      ? (views as ReadonlyMap<ViewId, ViewInstance>).get(viewId)
      : (Object.prototype.hasOwnProperty.call(views, viewId)
        ? (views as Readonly<Record<ViewId, ViewInstance>>)[viewId]
        : undefined);
    if (!view || !view.ref) return null;
    return normalizeConnectionRef(view.ref);
  };
}

/** Group a list of connection refs by unique `groupId` (first-encounter order). */
export interface ConnectionRefGroup {
  readonly groupId: GroupId;
  readonly savedSessionId: SavedSessionId;
  readonly rootRef: ConnectionRef | null;
  readonly channelRefs: ConnectionRef[];
  /** Root ref first, then channel refs in ascending channel index order. */
  readonly refs: ConnectionRef[];
}

export function groupConnectionRefs(refs: Iterable<ConnectionRef>): ConnectionRefGroup[] {
  const groups = new Map<GroupId, {
    groupId: GroupId;
    savedSessionId: SavedSessionId;
    rootRef: ConnectionRef | null;
    channelByIndex: Map<number, ConnectionRef>;
  }>();
  for (const ref of refs) {
    if (!isValidConnectionRef(ref)) continue;
    let group = groups.get(ref.groupId);
    if (!group) {
      group = {
        groupId: ref.groupId,
        savedSessionId: ref.savedSessionId,
        rootRef: null,
        channelByIndex: new Map<number, ConnectionRef>(),
      };
      groups.set(ref.groupId, group);
    }
    // A groupId identifies one connection instance of one saved asset. Conflicting
    // refs are invalid input and are ignored here (the layout parser rejects them).
    if (group.savedSessionId !== ref.savedSessionId) continue;
    if (ref.channelIndex === null) {
      if (!group.rootRef) group.rootRef = ref;
    } else if (!group.channelByIndex.has(ref.channelIndex)) {
      group.channelByIndex.set(ref.channelIndex, ref);
    }
  }
  return [...groups.values()].map(group => {
    const channelRefs = [...group.channelByIndex.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([, ref]) => ref);
    return {
      groupId: group.groupId,
      savedSessionId: group.savedSessionId,
      rootRef: group.rootRef,
      channelRefs,
      refs: group.rootRef ? [group.rootRef, ...channelRefs] : channelRefs,
    };
  });
}
