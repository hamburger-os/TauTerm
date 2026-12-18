/**
 * Pure catalog projections for the Session Library sidebar.
 *
 * Rules made explicit here (all derived, never written back to the library):
 * - An asset has exactly one primary folder (`folderId`); that is the only place
 *   it appears in the folders view (D10).
 * - Folder structure is defensive: unknown/empty parent links move the folder to
 *   the root (orphan), self-parent links and parent cycles are broken
 *   deterministically by promoting the smallest folder id in the cycle to root.
 *   Each folder is visited at most once, so corrupt data can never recurse
 *   forever or make a folder unreachable.
 * - Sibling ordering: folders first, then sessions, at every level. Sibling
 *   folders and sessions are sorted by the requested mode:
 *     "natural" (default): numeric-aware, locale-independent natural order;
 *     "name": case-insensitive plain lexicographic order (10 before 2);
 *     "recent": sessions by lastUsedAt desc; folders by updatedAt desc; then natural.
 * - Counts: a folder row's `childCount` is its number of DIRECT visible children
 *   (child folders + direct sessions); `assetCount` is the recursive number of
 *   sessions in its whole subtree. A session row's `activeCount` comes from the
 *   supplied runtime projection and is never stored on the summary.
 * - `visibleSessionIds`: omitted/null means no filter. When supplied, sessions are
 *   pruned to the set, folders whose subtree has no visible session are omitted,
 *   ancestors of visible sessions are force-expanded, and counts describe the
 *   visible subset. This makes search/filter results reachable inside folders.
 * - View modes: "folders" emits folder/session rows; "flat" emits all visible
 *   sessions sorted globally; "protocol" emits protocol group rows grouped by
 *   `pluginId` (only groups with visible sessions); "tag" emits tag group rows
 *   (only tags with visible sessions, plus a trailing untagged group when
 *   applicable). Group rows are expanded unless their key is in
 *   `collapsedGroupKeys`; sessions inside a group appear once per group, at
 *   depth 1. Tag view can show the same session in several tag groups.
 */
import {
  compareNaturalText,
  readActiveCount,
  type Folder,
  type LibrarySnapshot,
  type SessionSummary,
  type Tag,
} from "./session-library.ts";
import type { SessionLibraryViewMode } from "./session-library.ts";

export type LibrarySortMode = "natural" | "recent" | "name";

/** A set of ids or an array of ids; helper inputs accept both. */
export type LibraryIdCollection = ReadonlySet<string> | readonly string[];

/** Group key of the untagged bucket in "tag" view. */
export const UNTAGGED_TAG_GROUP_KEY = "tag:__untagged__";

/** Key prefix of tag groups; the suffix is the tag id (or "__untagged__"). */
export const TAG_GROUP_KEY_PREFIX = "tag:";
/** Key prefix of protocol groups; the suffix is the pluginId. */
export const PROTOCOL_GROUP_KEY_PREFIX = "protocol:";

function toIdSet(ids: LibraryIdCollection | null | undefined): ReadonlySet<string> | null {
  if (ids === undefined || ids === null) return null;
  if (Array.isArray(ids)) return new Set(ids);
  return ids as ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Locale-independent natural comparator (numeric runs compared as numbers). */
export function compareNatural(left: string, right: string): number {
  return compareNaturalText(left, right);
}

/**
 * Locale-independent plain lexicographic name comparator (case-insensitive first,
 * then original code units). Unlike natural order, "item10" sorts before "item2".
 */
export function compareNamesLexicographic(left: string, right: string): number {
  const a = left.normalize("NFC");
  const b = right.normalize("NFC");
  const lowerA = a.toLowerCase();
  const lowerB = b.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  return compareCodeUnits(a, b);
}

export function compareSessionSummaries(
  left: SessionSummary,
  right: SessionSummary,
  sortMode: LibrarySortMode = "natural",
): number {
  if (sortMode === "recent") {
    const leftUsed = left.lastUsedAt ?? Number.NEGATIVE_INFINITY;
    const rightUsed = right.lastUsedAt ?? Number.NEGATIVE_INFINITY;
    if (leftUsed !== rightUsed) return leftUsed > rightUsed ? -1 : 1;
    return compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id);
  }
  if (sortMode === "name") {
    return compareNamesLexicographic(left.name, right.name) || compareCodeUnits(left.id, right.id);
  }
  return compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id);
}

function compareFolders(left: Folder, right: Folder, sortMode: LibrarySortMode): number {
  if (sortMode === "recent") {
    const leftUpdated = left.updatedAt ?? Number.NEGATIVE_INFINITY;
    const rightUpdated = right.updatedAt ?? Number.NEGATIVE_INFINITY;
    if (leftUpdated !== rightUpdated) return leftUpdated > rightUpdated ? -1 : 1;
    return compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id);
  }
  if (sortMode === "name") {
    return compareNamesLexicographic(left.name, right.name) || compareCodeUnits(left.id, right.id);
  }
  return compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id);
}

/* -------------------------------------------------------------------------- */
/* Folder structure index                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Structural index of the folder forest, built BEFORE ordering/expansion.
 * `effectiveParentByFolderId` is the parent actually used for rendering after
 * orphan/cycle repair; `Folder.parentId` itself is never modified.
 */
export interface LibraryFolderStructure {
  readonly folderById: Map<string, Folder>;
  readonly sessionById: Map<string, SessionSummary>;
  /** Repaired parent per valid folder: null = root. */
  readonly effectiveParentByFolderId: Map<string, string | null>;
  /** Child folder ids per parent folder id (only folders that have children are populated). */
  readonly childFolderIdsByFolderId: Map<string, string[]>;
  /** Root-level folder ids (effective parent null), natural order by folder name then id. */
  readonly rootFolderIds: string[];
  /** Direct session ids per effective folder id; null bucket holds root sessions. */
  readonly directSessionIdsByFolderId: Map<string | null, string[]>;
  /** Effective primary folder per session (null = root; unknown folderIds fall back to root). */
  readonly effectiveFolderIdBySessionId: Map<string, string | null>;
  /** Folders whose declared parent does not exist (moved to root). */
  readonly orphanFolderIds: string[];
  /** Folders promoted to root to break a self-reference or parent cycle. */
  readonly cycleBrokenFolderIds: string[];
  readonly duplicateFolderIds: string[];
  readonly duplicateSessionIds: string[];
}

/** Folded search fields for one saved session; normalization happens once per snapshot. */
export interface LibrarySessionSearchText {
  readonly name: string;
  readonly id: string;
  readonly endpoint: string;
  readonly targetDigest: string;
}

/**
 * Snapshot-scoped catalog index. Built lazily once per snapshot object and reused
 * by query/search/row projection. Snapshots are immutable by contract (the state
 * reducers create a new snapshot object on every accepted change).
 */
export interface LibrarySnapshotIndex {
  readonly structure: LibraryFolderStructure;
  /** Unique valid folders in snapshot order. */
  readonly folders: readonly Folder[];
  /** Unique valid sessions in snapshot order. */
  readonly sessions: readonly SessionSummary[];
  /** Unique valid tags in snapshot order. */
  readonly tags: readonly Tag[];
  /** Unique valid tags ordered for display (natural name, then id). */
  readonly sortedTags: readonly Tag[];
  /** Tag ids attached to each session (deduped, snapshot order). */
  readonly tagIdsBySessionId: ReadonlyMap<string, readonly string[]>;
  /** Session ids per tag id in session order (includes unknown tag ids). */
  readonly sessionIdsByTagId: ReadonlyMap<string, readonly string[]>;
  /** Session ids per plugin id in session order. */
  readonly sessionIdsByPluginId: ReadonlyMap<string, readonly string[]>;
  /** Sessions with no tag id matching a known snapshot tag, in session order. */
  readonly untaggedSessionIds: readonly string[];
  /** Pre-normalized search fields per session id. */
  readonly searchTextBySessionId: ReadonlyMap<string, LibrarySessionSearchText>;
}

/** Loose snapshot input accepted by the index/projection builders. */
export interface LibrarySnapshotIndexInput {
  readonly folders?: readonly Folder[];
  readonly sessions?: readonly SessionSummary[];
  readonly tags?: readonly Tag[];
}

/**
 * Build the defensive folder/session index. Complexity O(F + S + F log F);
 * duplicate ids keep the first occurrence. Never mutates the snapshot.
 */
function buildFolderStructureUncached(
  snapshot: LibrarySnapshotIndexInput,
): LibraryFolderStructure {
  const folderById = new Map<string, Folder>();
  const duplicateFolderIds: string[] = [];
  for (const folder of snapshot.folders ?? []) {
    if (!isRecord(folder) || typeof folder.id !== "string" || folder.id.length === 0) continue;
    if (folderById.has(folder.id)) {
      duplicateFolderIds.push(folder.id);
      continue;
    }
    folderById.set(folder.id, folder);
  }

  const sessionById = new Map<string, SessionSummary>();
  const duplicateSessionIds: string[] = [];
  for (const session of snapshot.sessions ?? []) {
    if (!isRecord(session) || typeof session.id !== "string" || session.id.length === 0) continue;
    if (sessionById.has(session.id)) {
      duplicateSessionIds.push(session.id);
      continue;
    }
    sessionById.set(session.id, session);
  }

  // Step 1: validate raw parent links (missing parent -> root/orphan, self-parent -> cycle break).
  const effectiveParentByFolderId = new Map<string, string | null>();
  const orphanFolderIds: string[] = [];
  const cycleBrokenFolderIds: string[] = [];
  for (const [folderId, folder] of folderById) {
    const rawParent: unknown = folder.parentId;
    if (rawParent === null || rawParent === undefined) {
      effectiveParentByFolderId.set(folderId, null);
      continue;
    }
    if (typeof rawParent !== "string" || rawParent.length === 0) {
      effectiveParentByFolderId.set(folderId, null);
      orphanFolderIds.push(folderId);
      continue;
    }
    if (rawParent === folderId) {
      effectiveParentByFolderId.set(folderId, null);
      cycleBrokenFolderIds.push(folderId);
      continue;
    }
    if (!folderById.has(rawParent)) {
      effectiveParentByFolderId.set(folderId, null);
      orphanFolderIds.push(folderId);
      continue;
    }
    effectiveParentByFolderId.set(folderId, rawParent);
  }

  // Step 2: detect cycles in the parent-pointer forest and break each cycle by
  // promoting its smallest id (natural order) to the root. Iterative on purpose:
  // hand-edited/corrupt folders may be arbitrarily deep.
  const mark = new Map<string, 1 | 2>(); // 1 = on current path, 2 = done
  const folderIdsInOrder = [...folderById.keys()].sort(compareNaturalText);
  for (const startId of folderIdsInOrder) {
    if (mark.get(startId) === 2) continue;
    const path: string[] = [];
    const indexOnPath = new Map<string, number>();
    let current: string | null = startId;
    while (current !== null && mark.get(current) !== 2) {
      const seenAt = indexOnPath.get(current);
      if (seenAt !== undefined) {
        const cycle = path.slice(seenAt);
        let breaker = cycle[0];
        for (const member of cycle) {
          if (compareNaturalText(member, breaker) < 0) breaker = member;
        }
        effectiveParentByFolderId.set(breaker, null);
        cycleBrokenFolderIds.push(breaker);
        break;
      }
      indexOnPath.set(current, path.length);
      path.push(current);
      current = effectiveParentByFolderId.get(current) ?? null;
    }
    for (const member of path) mark.set(member, 2);
  }
  orphanFolderIds.sort(compareNaturalText);
  cycleBrokenFolderIds.sort(compareNaturalText);

  // Step 3: build child buckets and root list (natural order for deterministic structure).
  const childrenByParent = new Map<string, string[]>();
  for (const folderId of folderIdsInOrder) {
    const parentId = effectiveParentByFolderId.get(folderId) ?? null;
    if (parentId === null) continue;
    let bucket = childrenByParent.get(parentId);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentId, bucket);
    }
    bucket.push(folderId);
  }
  const compareFolderIds = (leftId: string, rightId: string): number =>
    compareFolders(folderById.get(leftId)!, folderById.get(rightId)!, "natural");
  for (const bucket of childrenByParent.values()) bucket.sort(compareFolderIds);
  const rootFolderIds = folderIdsInOrder.filter(id => (effectiveParentByFolderId.get(id) ?? null) === null);
  rootFolderIds.sort(compareFolderIds);
  const childFolderIdsByFolderId = new Map<string, string[]>();
  for (const folderId of folderIdsInOrder) {
    childFolderIdsByFolderId.set(folderId, childrenByParent.get(folderId) ?? []);
  }

  // Step 4: bucket sessions by effective primary folder (unknown folder -> root so
  // the asset never disappears from the sidebar).
  const directSessionIdsByFolderId = new Map<string | null, string[]>();
  directSessionIdsByFolderId.set(null, []);
  const effectiveFolderIdBySessionId = new Map<string, string | null>();
  for (const [sessionId, session] of sessionById) {
    const declared: unknown = session.folderId;
    const effective = typeof declared === "string" && folderById.has(declared) ? declared : null;
    effectiveFolderIdBySessionId.set(sessionId, effective);
    let bucket = directSessionIdsByFolderId.get(effective);
    if (!bucket) {
      bucket = [];
      directSessionIdsByFolderId.set(effective, bucket);
    }
    bucket.push(sessionId);
  }

  return {
    folderById,
    sessionById,
    effectiveParentByFolderId,
    childFolderIdsByFolderId,
    rootFolderIds,
    directSessionIdsByFolderId,
    effectiveFolderIdBySessionId,
    orphanFolderIds,
    cycleBrokenFolderIds,
    duplicateFolderIds,
    duplicateSessionIds,
  };
}

/** Dedupe tag rows by id (first wins) and drop malformed entries. */
function indexTags(tags: readonly Tag[] | undefined): Tag[] {
  const seen = new Set<string>();
  const result: Tag[] = [];
  for (const tag of tags ?? []) {
    if (!isRecord(tag) || typeof tag.id !== "string" || tag.id.length === 0) continue;
    if (seen.has(tag.id)) continue;
    seen.add(tag.id);
    result.push(tag);
  }
  return result;
}

function foldSearchText(value: unknown): string {
  return typeof value === "string" && value.length > 0
    ? value.normalize("NFC").toLowerCase()
    : "";
}

/**
 * Build one reusable index for a snapshot: folder structure, tagged/tag/protocol
 * memberships and pre-folded search fields. Tag membership is built once per
 * session's own tag list, so the tag view is O(S + tag references + T log T)
 * instead of scanning every session for every tag.
 */
export function buildLibrarySnapshotIndex(
  snapshot: LibrarySnapshotIndexInput,
): LibrarySnapshotIndex {
  const structure = buildFolderStructureUncached(snapshot);
  const folders = [...structure.folderById.values()];
  const sessions = [...structure.sessionById.values()];
  const tags = indexTags(snapshot.tags);
  const sortedTags = [...tags].sort((left, right) =>
    compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id));
  const knownTagIds = new Set(tags.map(tag => tag.id));
  const tagIdsBySessionId = new Map<string, readonly string[]>();
  const sessionIdsByTagId = new Map<string, string[]>();
  const sessionIdsByPluginId = new Map<string, string[]>();
  const untaggedSessionIds: string[] = [];
  const searchTextBySessionId = new Map<string, LibrarySessionSearchText>();

  for (const session of sessions) {
    const sessionId = session.id;
    const tagIds: string[] = [];
    const seenTagIds = new Set<string>();
    const rawTagIds: unknown = session.tagIds;
    if (Array.isArray(rawTagIds)) {
      for (const rawTagId of rawTagIds) {
        if (typeof rawTagId !== "string" || seenTagIds.has(rawTagId)) continue;
        seenTagIds.add(rawTagId);
        tagIds.push(rawTagId);
        let members = sessionIdsByTagId.get(rawTagId);
        if (!members) {
          members = [];
          sessionIdsByTagId.set(rawTagId, members);
        }
        members.push(sessionId);
      }
    }
    tagIdsBySessionId.set(sessionId, tagIds);
    if (!tagIds.some(tagId => knownTagIds.has(tagId))) untaggedSessionIds.push(sessionId);

    const pluginId = session.pluginId ?? "";
    let pluginMembers = sessionIdsByPluginId.get(pluginId);
    if (!pluginMembers) {
      pluginMembers = [];
      sessionIdsByPluginId.set(pluginId, pluginMembers);
    }
    pluginMembers.push(sessionId);

    searchTextBySessionId.set(sessionId, {
      name: foldSearchText(session.name),
      id: foldSearchText(session.id),
      endpoint: foldSearchText(session.endpoint),
      targetDigest: foldSearchText(session.targetDigest),
    });
  }

  return {
    structure,
    folders,
    sessions,
    tags,
    sortedTags,
    tagIdsBySessionId,
    sessionIdsByTagId,
    sessionIdsByPluginId,
    untaggedSessionIds,
    searchTextBySessionId,
  };
}

const snapshotIndexCache = new WeakMap<object, LibrarySnapshotIndex>();

/**
 * Return the snapshot-scoped index. Cached in a WeakMap keyed by the snapshot
 * object so the index is shared by search, query and projection without keeping
 * old snapshots alive. Callers must not mutate snapshot arrays in place.
 */
export function getLibrarySnapshotIndex(
  snapshot: LibrarySnapshotIndexInput,
): LibrarySnapshotIndex {
  const key = snapshot as object;
  const cached = snapshotIndexCache.get(key);
  if (cached) return cached;
  const index = buildLibrarySnapshotIndex(snapshot);
  snapshotIndexCache.set(key, index);
  return index;
}

/**
 * Build the defensive folder/session index. Complexity O(F + S + F log F);
 * duplicate ids keep the first occurrence. Never mutates the snapshot.
 */
export function buildFolderStructure(
  snapshot: LibrarySnapshotIndexInput,
): LibraryFolderStructure {
  return getLibrarySnapshotIndex(snapshot).structure;
}

/**
 * True when `folderId` is `ancestorId` or lives in its effective subtree.
 * Safe for unknown ids (returns false). Iterative parent walk.
 */
export function isFolderOrDescendantOf(
  structure: LibraryFolderStructure,
  folderId: string,
  ancestorId: string,
): boolean {
  let current: string | null | undefined = folderId;
  const guard = new Set<string>();
  while (typeof current === "string" && !guard.has(current)) {
    if (current === ancestorId) return true;
    guard.add(current);
    current = structure.effectiveParentByFolderId.get(current) ?? null;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Row types                                                                    */
/* -------------------------------------------------------------------------- */

export interface LibraryFolderRow {
  readonly type: "folder";
  /** Unique row key within one projection result. */
  readonly key: string;
  readonly folder: Folder;
  readonly depth: number;
  /** Whether children are currently rendered (requested or force-expanded by a filter). */
  readonly expanded: boolean;
  /** Number of direct visible children: child folders + direct sessions. */
  readonly childCount: number;
  /** Recursive number of visible sessions in this folder's subtree. */
  readonly assetCount: number;
}

export interface LibrarySessionRow {
  readonly type: "session";
  /** Unique row key within one projection result (includes the group in grouped views). */
  readonly key: string;
  readonly summary: SessionSummary;
  readonly depth: number;
  /** Derived active instance count for this saved asset (0 when none). */
  readonly activeCount: number;
}

export interface LibraryGroupRow {
  readonly type: "group";
  readonly key: string;
  /** Stable key also used by `collapsedGroupKeys`: "protocol:<pluginId>" or "tag:<tagId>" / untagged key. */
  readonly groupKey: string;
  readonly groupKind: "protocol" | "tag";
  readonly pluginId: string | null;
  readonly tagId: string | null;
  readonly tagName: string | null;
  readonly depth: 0;
  readonly expanded: boolean;
  /** Number of visible sessions in this group (a session can appear in several tag groups). */
  readonly sessionCount: number;
  /** Sum of derived active counts across the rows in this group. */
  readonly activeCount: number;
}

/** Unified row shape returned by `buildVisibleLibraryRows`. Switch on `row.type`. */
export type LibraryRow = LibraryFolderRow | LibrarySessionRow | LibraryGroupRow;

export type FolderTreeRow = LibraryFolderRow | LibrarySessionRow;

/* -------------------------------------------------------------------------- */
/* Folders view                                                                 */
/* -------------------------------------------------------------------------- */

export interface FlattenFolderRowsOptions {
  /** Folder ids whose children are rendered. Omitted = everything collapsed. */
  expandedFolderIds?: LibraryIdCollection;
  sortMode?: LibrarySortMode;
  activeCountBySavedId?: Readonly<Record<string, number>>;
  /** Optional search/filter result ids; when supplied folders auto-expand to reveal matches. */
  visibleSessionIds?: LibraryIdCollection | null;
}

function makeSessionRow(
  summary: SessionSummary,
  depth: number,
  activeBySavedId: Readonly<Record<string, number>> | undefined,
  key = `session:${summary.id}`,
): LibrarySessionRow {
  return {
    type: "session",
    key,
    summary,
    depth,
    activeCount: readActiveCount(activeBySavedId, summary.id),
  };
}

/**
 * Flatten the folder tree to visible rows in DFS order (folders before sessions).
 * Works iteratively so deeply nested (or hand-edited) folder chains cannot
 * overflow the call stack; the structure builder already guarantees a forest.
 */
export function flattenFolderRows(
  snapshot: Pick<LibrarySnapshot, "folders" | "sessions">,
  options: FlattenFolderRowsOptions = {},
): FolderTreeRow[] {
  const structure = getLibrarySnapshotIndex(snapshot).structure;
  const {
    sortMode = "natural",
    activeCountBySavedId,
    visibleSessionIds,
  } = options;
  const expandedSet = toIdSet(options.expandedFolderIds);
  const visibleSet = toIdSet(visibleSessionIds);
  const filtering = visibleSet !== null;

  const folderComparator = (leftId: string, rightId: string): number =>
    compareFolders(structure.folderById.get(leftId)!, structure.folderById.get(rightId)!, sortMode);
  const sessionComparator = (leftId: string, rightId: string): number =>
    compareSessionSummaries(structure.sessionById.get(leftId)!, structure.sessionById.get(rightId)!, sortMode);

  const directVisibleSessionIds = (folderId: string | null): string[] => {
    const bucket = structure.directSessionIdsByFolderId.get(folderId) ?? [];
    if (!filtering) return bucket;
    return bucket.filter(id => visibleSet!.has(id));
  };

  // Pre-order traversal of the repaired forest (iterative), then reverse-accumulate
  // recursive visible-asset counts and per-folder direct cardinalities.
  const preOrder: string[] = [];
  const stack: string[] = [...structure.rootFolderIds].reverse();
  while (stack.length > 0) {
    const folderId = stack.pop()!;
    preOrder.push(folderId);
    const children = structure.childFolderIdsByFolderId.get(folderId) ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  const subtreeAssetCount = new Map<string, number>();
  for (let index = preOrder.length - 1; index >= 0; index -= 1) {
    const folderId = preOrder[index];
    let count = directVisibleSessionIds(folderId).length;
    for (const childId of structure.childFolderIdsByFolderId.get(folderId) ?? []) {
      count += subtreeAssetCount.get(childId) ?? 0;
    }
    subtreeAssetCount.set(folderId, count);
  }
  const includedFolderIds = (folderId: string): boolean =>
    !filtering || (subtreeAssetCount.get(folderId) ?? 0) > 0;
  const expandedFor = (folderId: string): boolean =>
    expandedSet?.has(folderId) === true || (filtering && (subtreeAssetCount.get(folderId) ?? 0) > 0);

  const rows: FolderTreeRow[] = [];
  // Task stack (LIFO): folders are pushed after sessions so they pop first.
  type Task =
    | { kind: "folder"; folderId: string; depth: number }
    | { kind: "session"; sessionId: string; depth: number };
  const tasks: Task[] = [];

  const rootSessions = directVisibleSessionIds(null).slice().sort(sessionComparator);
  for (let index = rootSessions.length - 1; index >= 0; index -= 1) {
    tasks.push({ kind: "session", sessionId: rootSessions[index], depth: 0 });
  }
  const rootFolders = structure.rootFolderIds.filter(includedFolderIds).slice().sort(folderComparator);
  for (let index = rootFolders.length - 1; index >= 0; index -= 1) {
    tasks.push({ kind: "folder", folderId: rootFolders[index], depth: 0 });
  }

  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if (task.kind === "session") {
      const summary = structure.sessionById.get(task.sessionId)!;
      rows.push(makeSessionRow(summary, task.depth, activeCountBySavedId));
      continue;
    }
    const folder = structure.folderById.get(task.folderId)!;
    const visibleDirectSessionIds = directVisibleSessionIds(task.folderId);
    const includedChildFolderIds = (structure.childFolderIdsByFolderId.get(task.folderId) ?? [])
      .filter(includedFolderIds);
    const expanded = expandedFor(task.folderId);
    rows.push({
      type: "folder",
      key: `folder:${folder.id}`,
      folder,
      depth: task.depth,
      expanded,
      childCount: includedChildFolderIds.length + visibleDirectSessionIds.length,
      assetCount: subtreeAssetCount.get(task.folderId) ?? 0,
    });
    if (!expanded) continue;

    const sortedSessions = visibleDirectSessionIds.slice().sort(sessionComparator);
    for (let index = sortedSessions.length - 1; index >= 0; index -= 1) {
      tasks.push({ kind: "session", sessionId: sortedSessions[index], depth: task.depth + 1 });
    }
    const sortedChildren = includedChildFolderIds.slice().sort(folderComparator);
    for (let index = sortedChildren.length - 1; index >= 0; index -= 1) {
      tasks.push({ kind: "folder", folderId: sortedChildren[index], depth: task.depth + 1 });
    }
  }

  return rows;
}

/* -------------------------------------------------------------------------- */
/* Unified view modes                                                           */
/* -------------------------------------------------------------------------- */

export interface BuildVisibleLibraryRowsOptions extends FlattenFolderRowsOptions {
  viewMode: SessionLibraryViewMode;
  /** Protocol/tag groups whose key is listed here are collapsed (header only). */
  collapsedGroupKeys?: LibraryIdCollection;
}

function buildGroupedRows(
  index: LibrarySnapshotIndex,
  viewMode: "protocol" | "tag",
  options: BuildVisibleLibraryRowsOptions,
): LibraryRow[] {
  const structure = index.structure;
  const { sortMode = "natural", activeCountBySavedId } = options;
  const visibleSet = toIdSet(options.visibleSessionIds);
  const collapsedSet = toIdSet(options.collapsedGroupKeys);
  const sessionComparator = (leftId: string, rightId: string): number =>
    compareSessionSummaries(structure.sessionById.get(leftId)!, structure.sessionById.get(rightId)!, sortMode);

  const visibleMembers = (sessionIds: readonly string[]): string[] =>
    visibleSet === null ? [...sessionIds] : sessionIds.filter(id => visibleSet.has(id));

  interface GroupBucket {
    groupKey: string;
    groupKind: "protocol" | "tag";
    sortName: string;
    pluginId: string | null;
    tagId: string | null;
    tagName: string | null;
    sessionIds: string[];
  }
  const buckets: GroupBucket[] = [];

  if (viewMode === "protocol") {
    const pluginIds = [...index.sessionIdsByPluginId.keys()].sort(compareNaturalText);
    for (const pluginId of pluginIds) {
      const sessionIds = visibleMembers(index.sessionIdsByPluginId.get(pluginId) ?? []);
      if (sessionIds.length === 0) continue;
      buckets.push({
        groupKey: `${PROTOCOL_GROUP_KEY_PREFIX}${pluginId}`,
        groupKind: "protocol",
        sortName: pluginId,
        pluginId,
        tagId: null,
        tagName: null,
        sessionIds,
      });
    }
  } else {
    for (const tag of index.sortedTags) {
      const sessionIds = visibleMembers(index.sessionIdsByTagId.get(tag.id) ?? []);
      if (sessionIds.length === 0) continue;
      buckets.push({
        groupKey: `${TAG_GROUP_KEY_PREFIX}${tag.id}`,
        groupKind: "tag",
        sortName: tag.name,
        pluginId: null,
        tagId: tag.id,
        tagName: tag.name,
        sessionIds,
      });
    }
    const untaggedSessionIds = visibleMembers(index.untaggedSessionIds);
    if (untaggedSessionIds.length > 0) {
      buckets.push({
        groupKey: UNTAGGED_TAG_GROUP_KEY,
        groupKind: "tag",
        sortName: "",
        pluginId: null,
        tagId: null,
        tagName: null,
        sessionIds: untaggedSessionIds,
      });
    }
  }

  const rows: LibraryRow[] = [];
  for (const bucket of buckets) {
    const sorted = bucket.sessionIds.slice().sort(sessionComparator);
    const expanded = collapsedSet?.has(bucket.groupKey) !== true;
    const activeCount = sorted.reduce(
      (total, sessionId) => total + readActiveCount(activeCountBySavedId, sessionId),
      0,
    );
    rows.push({
      type: "group",
      key: bucket.groupKey,
      groupKey: bucket.groupKey,
      groupKind: bucket.groupKind,
      pluginId: bucket.pluginId,
      tagId: bucket.tagId,
      tagName: bucket.tagName,
      depth: 0,
      expanded,
      sessionCount: sorted.length,
      activeCount,
    });
    if (!expanded) continue;
    for (const sessionId of sorted) {
      const summary = structure.sessionById.get(sessionId)!;
      rows.push(makeSessionRow(summary, 1, activeCountBySavedId, `session:${bucket.groupKey}:${sessionId}`));
    }
  }
  return rows;
}

/**
 * Build the visible sidebar rows for the active view mode. Pure; call freely on
 * each render or memoize by snapshot/filter inputs.
 */
export function buildVisibleLibraryRows(
  snapshot: Pick<LibrarySnapshot, "folders" | "tags" | "sessions">,
  options: BuildVisibleLibraryRowsOptions,
): LibraryRow[] {
  const index = getLibrarySnapshotIndex(snapshot);
  const viewMode = options.viewMode ?? "folders";
  if (viewMode === "folders") {
    return flattenFolderRows(snapshot, options);
  }
  const structure = index.structure;
  if (viewMode === "flat") {
    const visibleSet = toIdSet(options.visibleSessionIds);
    const sortMode = options.sortMode ?? "natural";
    const sessionIds = [...structure.sessionById.keys()]
      .filter(id => visibleSet === null || visibleSet.has(id))
      .sort((leftId, rightId) =>
        compareSessionSummaries(structure.sessionById.get(leftId)!, structure.sessionById.get(rightId)!, sortMode));
    return sessionIds.map(sessionId =>
      makeSessionRow(structure.sessionById.get(sessionId)!, 0, options.activeCountBySavedId));
  }
  if (viewMode === "protocol" || viewMode === "tag") {
    return buildGroupedRows(index, viewMode, options);
  }
  return flattenFolderRows(snapshot, options);
}

/* -------------------------------------------------------------------------- */
/* Summary                                                                      */
/* -------------------------------------------------------------------------- */

export interface LibrarySummaryOptions {
  /** How many recently used sessions to include in `recentSessions` (default 5). */
  recentLimit?: number;
}

export interface LibrarySummary {
  sessionCount: number;
  folderCount: number;
  tagCount: number;
  favoriteCount: number;
  taggedSessionCount: number;
  transferEnabledCount: number;
  sendBarEnabledCount: number;
  /** Sessions with a recorded lastUsedAt, newest first; ties by natural name then id. */
  recentSessions: SessionSummary[];
  /** Newest lastUsedAt across all sessions, or null when nothing was ever used. */
  lastUsedAt: number | null;
}

/** Cheap counts + recently-used list derived from a snapshot (ids deduped, first wins). */
export function summarizeLibrary(
  snapshot: Pick<LibrarySnapshot, "folders" | "tags" | "sessions">,
  options: LibrarySummaryOptions = {},
): LibrarySummary {
  const index = getLibrarySnapshotIndex(snapshot);
  const recentLimit = Math.max(0, Math.floor(options.recentLimit ?? 5));
  let favoriteCount = 0;
  let taggedSessionCount = 0;
  let transferEnabledCount = 0;
  let sendBarEnabledCount = 0;
  let lastUsedAt: number | null = null;

  for (const session of index.sessions) {
    if (session.favorite === true) favoriteCount += 1;
    if (Array.isArray(session.tagIds) && session.tagIds.length > 0) taggedSessionCount += 1;
    if (session.transferEnabled === true) transferEnabledCount += 1;
    if (session.sendBarEnabled === true) sendBarEnabledCount += 1;
    if (typeof session.lastUsedAt === "number" && Number.isFinite(session.lastUsedAt)) {
      if (lastUsedAt === null || session.lastUsedAt > lastUsedAt) lastUsedAt = session.lastUsedAt;
    }
  }

  const recentSessions = index.sessions
    .filter(session => typeof session.lastUsedAt === "number" && Number.isFinite(session.lastUsedAt))
    .sort((left, right) => {
      const leftUsed = left.lastUsedAt ?? Number.NEGATIVE_INFINITY;
      const rightUsed = right.lastUsedAt ?? Number.NEGATIVE_INFINITY;
      if (leftUsed !== rightUsed) return leftUsed > rightUsed ? -1 : 1;
      return compareNatural(left.name, right.name) || compareCodeUnits(left.id, right.id);
    })
    .slice(0, recentLimit);

  return {
    sessionCount: index.sessions.length,
    folderCount: index.folders.length,
    tagCount: index.tags.length,
    favoriteCount,
    taggedSessionCount,
    transferEnabledCount,
    sendBarEnabledCount,
    recentSessions,
    lastUsedAt,
  };
}
