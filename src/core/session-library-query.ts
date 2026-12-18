/**
 * D35 shared multi-keyword search + structured filters, pure over a snapshot
 * (or a plain summary array). No React/i18n/plugin-registry dependency.
 *
 * Query language (whitespace-separated, AND):
 *   word            keyword; matched case-insensitively against name, id, endpoint, targetDigest
 *   "two words"     quoted keyword/filter value keeps spaces; backslash escapes work inside quotes
 *   type:ssh        pluginId equals value (case-insensitive)
 *   tag:prod        tag id, or tag name (exact, case-insensitive); repeat for AND
 *   folder:"Work"   folder id, exact name, or name substring; also matches descendants;
 *                   repeat for AND
 *   status:active   derived runtime status: active | connecting | idle
 *   favorite:true   true/false (also 1/0, yes/no)
 *   is:favorite     shorthand for favorite:true
 * A filter key with an empty value (`tag:` / `folder:""` / `status:`) is ignored.
 * Unknown `key:value` text is an ordinary keyword; unknown `is:*` is ignored.
 * Values that cannot be satisfied (`status:bogus`, `favorite:maybe`) yield no results.
 *
 * Scoring: for every keyword the best match across the four fields is weighted
 * exact = 100, prefix = 10, substring = 1; a session's score is the sum over
 * keywords. All keywords must match at least one field (AND). Higher score first;
 * ties break by active count desc, derived status (active > connecting > idle),
 * favorite, lastUsedAt desc (never-used last), natural name, then id.
 * Activity/status come from the supplied runtime projections and are never stored.
 */
import {
  compareNaturalText,
  normalizeLibraryName,
  readActiveCount,
  SESSION_RUNTIME_STATUSES,
  type Folder,
  type LibrarySnapshot,
  type SessionRuntimeStatus,
  type SessionSummary,
  type Tag,
} from "./session-library.ts";
import type { SessionLibraryViewMode } from "./session-library.ts";
import {
  buildVisibleLibraryRows,
  buildLibrarySnapshotIndex,
  getLibrarySnapshotIndex,
  type LibraryFolderStructure,
  type LibraryIdCollection,
  type LibraryRow,
  type LibrarySessionSearchText,
  type LibrarySnapshotIndex,
  type LibrarySortMode,
} from "./session-library-projection.ts";
import { isLiveOrOpenedInstance } from "./session-lifecycle.ts";

export const SESSION_MATCH_SCORE_EXACT = 100;
export const SESSION_MATCH_SCORE_PREFIX = 10;
export const SESSION_MATCH_SCORE_SUBSTRING = 1;

export type { SessionRuntimeStatus };

/** Structured filter chips; equivalent to the query tokens of the same name. */
export interface SessionQueryFilters {
  type?: string;
  tag?: string;
  folder?: string;
  status?: string;
  favorite?: boolean;
}

/** Input for `queryLibrary*` helpers; shared by search and combined rows. */
export interface SessionQueryInput {
  query?: string;
  filters?: SessionQueryFilters;
  activeBySavedId?: Readonly<Record<string, number>>;
  statusBySavedId?: Readonly<Record<string, SessionRuntimeStatus>>;
  expandedFolderIds?: LibraryIdCollection;
}

/** Structural subset of a Session view tab needed for the derived runtime projection. */
export interface SessionRuntimeProjectionTab {
  savedSessionId?: string | null;
  restored?: boolean;
  state?: string;
  offlineOpened?: boolean;
}

export interface SessionRuntimeProjection {
  activeBySavedId: Record<string, number>;
  statusBySavedId: Record<string, SessionRuntimeStatus>;
}

/**
 * Project open runtime views onto saved assets for the library panel and Quick
 * Open. This uses the shared lifecycle definition (`isLiveOrOpenedInstance`):
 * restored placeholders and disconnected/zombie tabs are not instances;
 * offline-opened workbenches count as active. Status precedence is
 * active > connecting > idle and never downgrades an active instance.
 */
export function projectSessionRuntime(
  tabs: readonly SessionRuntimeProjectionTab[],
): SessionRuntimeProjection {
  const activeBySavedId: Record<string, number> = {};
  const statusBySavedId: Record<string, SessionRuntimeStatus> = {};
  for (const tab of tabs) {
    const assetId = tab.savedSessionId;
    if (!assetId || tab.restored) continue;
    if (!isLiveOrOpenedInstance(tab)) {
      // A disconnected/zombie tab is not an active instance, but an explicit
      // idle status keeps the status map consistent with active counts.
      if (statusBySavedId[assetId] === undefined) statusBySavedId[assetId] = "idle";
      continue;
    }
    activeBySavedId[assetId] = (activeBySavedId[assetId] ?? 0) + 1;
    const current = statusBySavedId[assetId];
    // Priority: active > connecting > idle, independent of tab order.
    if (tab.state === "connected" || tab.offlineOpened === true) {
      statusBySavedId[assetId] = "active";
    } else if (tab.state === "connecting" || tab.state === "disconnecting") {
      if (current !== "active") statusBySavedId[assetId] = "connecting";
    } else if (current === undefined) {
      statusBySavedId[assetId] = "idle";
    }
  }
  return { activeBySavedId, statusBySavedId };
}

/**
 * Stable memo key for the runtime projection: only lifecycle-relevant tab
 * fields participate, so high-frequency session-stats ticks do not invalidate
 * catalog query/projection memoization.
 */
export function sessionRuntimeProjectionKey(
  tabs: readonly SessionRuntimeProjectionTab[],
): string {
  const parts: string[] = [];
  for (const tab of tabs) {
    parts.push(JSON.stringify([
      tab.savedSessionId ?? null,
      tab.restored === true,
      tab.state ?? null,
      tab.offlineOpened === true,
    ]));
  }
  return parts.join("\u001e");
}

export interface ParsedSessionQuery {
  /** Normalized keywords (NFC, trimmed, deduped case-insensitively). */
  keywords: string[];
  filters: {
    types: string[];
    tags: string[];
    folders: string[];
    /** Lowercased; only valid runtime statuses are stored. */
    statuses: SessionRuntimeStatus[];
    favorites: boolean[];
  };
  /** A valued filter cannot be satisfied (e.g. status:bogus); result is empty. */
  unsatisfiable: boolean;
}

export interface SessionSearchResult {
  session: SessionSummary;
  score: number;
}

/** Optional library metadata needed to resolve tag/folder filters by name/subtree. */
export interface SessionSearchLibrary {
  tags?: readonly Tag[];
  folders?: readonly Folder[];
}

export interface SessionLibraryRowsQuery extends SessionQueryInput {
  viewMode?: SessionLibraryViewMode;
  sortMode?: LibrarySortMode;
  collapsedGroupKeys?: LibraryIdCollection;
}

export interface SessionQueryView {
  /** Sorted search hits when a query/filter is active; empty while browsing (use `rows`). */
  results: SessionSearchResult[];
  /** Projected rows for the requested view mode (`folders` by default). */
  rows: LibraryRow[];
  /** Ids that should be treated as visible; used as the row filter only when `filtering` is true. */
  visibleSessionIds: string[];
  /** True when at least one keyword or filter constraint is active. */
  filtering: boolean;
  parsed: ParsedSessionQuery;
}

/* -------------------------------------------------------------------------- */
/* Query parsing                                                                */
/* -------------------------------------------------------------------------- */

const BOOLEAN_FILTER_VALUES: Readonly<Record<string, boolean>> = {
  true: true,
  "1": true,
  yes: true,
  on: true,
  false: false,
  "0": false,
  no: false,
  off: false,
};

function parseBooleanFilterValue(value: string): boolean | null {
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(BOOLEAN_FILTER_VALUES, key)
    ? BOOLEAN_FILTER_VALUES[key]
    : null;
}

/** Whitespace tokenizer with single/double quote and backslash-escape support. */
export function tokenizeSessionQuery(query: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasContent = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < query.length; index += 1) {
    const ch = query[index];
    if (quote) {
      if (ch === "\\" && index + 1 < query.length) {
        index += 1;
        current += query[index];
        hasContent = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
        hasContent = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasContent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasContent || current.length > 0) {
        tokens.push(current);
        current = "";
        hasContent = false;
      }
      continue;
    }
    current += ch;
    hasContent = true;
  }
  if (hasContent || current.length > 0) tokens.push(current);
  return tokens;
}

/** Parse the query string and structured filter chips into one AND constraint set. */
export function parseSessionQuery(query = "", explicitFilters?: SessionQueryFilters): ParsedSessionQuery {
  const parsed: ParsedSessionQuery = {
    keywords: [],
    filters: {
      types: [],
      tags: [],
      folders: [],
      statuses: [],
      favorites: [],
    },
    unsatisfiable: false,
  };
  const seenKeywords = new Set<string>();

  const applyFilter = (key: string, rawValue: string): void => {
    const value = rawValue.trim();
    if (value.length === 0) return; // empty valued filter does not participate
    switch (key) {
      case "type":
        parsed.filters.types.push(value);
        return;
      case "tag":
        parsed.filters.tags.push(value);
        return;
      case "folder":
        parsed.filters.folders.push(value);
        return;
      case "status": {
        const status = value.toLowerCase();
        if ((SESSION_RUNTIME_STATUSES as readonly string[]).includes(status)) {
          parsed.filters.statuses.push(status as SessionRuntimeStatus);
        } else {
          parsed.unsatisfiable = true;
        }
        return;
      }
      case "favorite": {
        const favorite = parseBooleanFilterValue(value);
        if (favorite === null) parsed.unsatisfiable = true;
        else parsed.filters.favorites.push(favorite);
        return;
      }
      default:
        return;
    }
  };

  for (const token of tokenizeSessionQuery(query)) {
    let consumed = false;
    const colon = token.indexOf(":");
    if (colon > 0) {
      const key = token.slice(0, colon).toLowerCase();
      const value = token.slice(colon + 1);
      if (key === "is") {
        consumed = true;
        if (value.trim().toLowerCase() === "favorite") parsed.filters.favorites.push(true);
      } else if (
        key === "type" || key === "tag" || key === "folder"
        || key === "status" || key === "favorite"
      ) {
        consumed = true;
        applyFilter(key, value);
      }
    }
    if (consumed) continue;

    const keyword = token.normalize("NFC").trim();
    if (keyword.length === 0) continue;
    const folded = keyword.toLowerCase();
    if (seenKeywords.has(folded)) continue;
    seenKeywords.add(folded);
    parsed.keywords.push(keyword);
  }

  if (explicitFilters) {
    applyFilter("type", explicitFilters.type ?? "");
    applyFilter("tag", explicitFilters.tag ?? "");
    applyFilter("folder", explicitFilters.folder ?? "");
    applyFilter("status", explicitFilters.status ?? "");
    if (typeof explicitFilters.favorite === "boolean") {
      parsed.filters.favorites.push(explicitFilters.favorite);
    }
  }

  return parsed;
}

/** True when the parsed query carries at least one active keyword or filter. */
export function isSessionQueryFiltering(parsed: ParsedSessionQuery): boolean {
  return (
    parsed.unsatisfiable
    || parsed.keywords.length > 0
    || parsed.filters.types.length > 0
    || parsed.filters.tags.length > 0
    || parsed.filters.folders.length > 0
    || parsed.filters.statuses.length > 0
    || parsed.filters.favorites.length > 0
  );
}

/* -------------------------------------------------------------------------- */
/* Runtime status projection                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Derived runtime status for a saved asset. An explicit runtime status map wins;
 * otherwise an active-instance count > 0 means "active", else "idle".
 */
export function resolveRuntimeStatus(
  savedSessionId: string,
  activeBySavedId?: Readonly<Record<string, number>> | null,
  statusBySavedId?: Readonly<Record<string, SessionRuntimeStatus>> | null,
): SessionRuntimeStatus {
  if (statusBySavedId && Object.prototype.hasOwnProperty.call(statusBySavedId, savedSessionId)) {
    const explicit = statusBySavedId[savedSessionId];
    if (explicit === "active" || explicit === "connecting" || explicit === "idle") return explicit;
  }
  return readActiveCount(activeBySavedId, savedSessionId) > 0 ? "active" : "idle";
}

function statusRank(status: SessionRuntimeStatus): number {
  return status === "active" ? 2 : status === "connecting" ? 1 : 0;
}

/* -------------------------------------------------------------------------- */
/* Filter resolution                                                            */
/* -------------------------------------------------------------------------- */

function foldLabel(value: string): string {
  return normalizeLibraryName(value).toLowerCase();
}

function resolveTagConstraintIds(tags: readonly Tag[] | undefined, value: string): Set<string> {
  const trimmed = value.trim();
  if (!tags) {
    // No tag metadata supplied: treat the value as a raw tag id.
    return new Set(trimmed.length > 0 ? [trimmed] : []);
  }
  const resolved = new Set<string>();
  for (const tag of tags) {
    if (tag.id === trimmed) resolved.add(tag.id);
  }
  if (resolved.size > 0) return resolved;
  const folded = foldLabel(trimmed);
  for (const tag of tags) {
    if (foldLabel(tag.name) === folded) resolved.add(tag.id);
  }
  return resolved;
}

function resolveFolderConstraintIds(folders: readonly Folder[] | undefined, value: string): Set<string> {
  const raw = value.trim();
  if (!folders) {
    return new Set(raw.length > 0 ? [raw] : []);
  }
  const resolved = new Set<string>();
  for (const folder of folders) {
    if (folder.id === raw) resolved.add(folder.id);
  }
  if (resolved.size > 0) return resolved;
  const folded = foldLabel(raw);
  for (const folder of folders) {
    if (foldLabel(folder.name) === folded) resolved.add(folder.id);
  }
  if (resolved.size > 0) return resolved;
  for (const folder of folders) {
    if (foldLabel(folder.name).includes(folded)) resolved.add(folder.id);
  }
  return resolved;
}

/** Expand matched folder ids to their full subtrees using repaired parent links. */
function expandFolderConstraints(
  structure: LibraryFolderStructure,
  matchedFolderIds: ReadonlySet<string>,
): Set<string> {
  const allowed = new Set<string>();
  if (matchedFolderIds.size === 0) return allowed;
  for (const folderId of structure.effectiveParentByFolderId.keys()) {
    let current: string | null | undefined = folderId;
    const guard = new Set<string>();
    while (typeof current === "string" && !guard.has(current)) {
      if (matchedFolderIds.has(current)) {
        allowed.add(folderId);
        break;
      }
      guard.add(current);
      current = structure.effectiveParentByFolderId.get(current) ?? null;
    }
  }
  return allowed;
}

/* -------------------------------------------------------------------------- */
/* Matching + scoring                                                           */
/* -------------------------------------------------------------------------- */

function foldForMatch(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

function matchTier(field: string, foldedKeyword: string): 0 | 1 | 2 | 3 {
  if (field.length === 0) return 0;
  if (field === foldedKeyword) return 3;
  if (field.startsWith(foldedKeyword)) return 2;
  if (field.includes(foldedKeyword)) return 1;
  return 0;
}

function scoreKeywordMatch(text: LibrarySessionSearchText, foldedKeyword: string): number {
  const best = Math.max(
    matchTier(text.name, foldedKeyword),
    matchTier(text.id, foldedKeyword),
    matchTier(text.endpoint, foldedKeyword),
    matchTier(text.targetDigest, foldedKeyword),
  );
  if (best === 3) return SESSION_MATCH_SCORE_EXACT;
  if (best === 2) return SESSION_MATCH_SCORE_PREFIX;
  if (best === 1) return SESSION_MATCH_SCORE_SUBSTRING;
  return 0;
}

function compareSearchResults(
  left: SessionSearchResult,
  right: SessionSearchResult,
  input: SessionQueryInput,
): number {
  if (left.score !== right.score) return right.score - left.score;

  const activeBySavedId = input.activeBySavedId;
  const statusBySavedId = input.statusBySavedId;

  const leftActive = readActiveCount(activeBySavedId, left.session.id);
  const rightActive = readActiveCount(activeBySavedId, right.session.id);
  if (leftActive !== rightActive) return rightActive - leftActive;

  const leftStatus = statusRank(resolveRuntimeStatus(left.session.id, activeBySavedId, statusBySavedId));
  const rightStatus = statusRank(resolveRuntimeStatus(right.session.id, activeBySavedId, statusBySavedId));
  if (leftStatus !== rightStatus) return rightStatus - leftStatus;

  const leftFavorite = left.session.favorite === true ? 1 : 0;
  const rightFavorite = right.session.favorite === true ? 1 : 0;
  if (leftFavorite !== rightFavorite) return rightFavorite - leftFavorite;

  const leftUsed = typeof left.session.lastUsedAt === "number" && Number.isFinite(left.session.lastUsedAt)
    ? left.session.lastUsedAt
    : Number.NEGATIVE_INFINITY;
  const rightUsed = typeof right.session.lastUsedAt === "number" && Number.isFinite(right.session.lastUsedAt)
    ? right.session.lastUsedAt
    : Number.NEGATIVE_INFINITY;
  if (leftUsed !== rightUsed) return rightUsed > leftUsed ? 1 : -1;

  const byName = compareNaturalText(left.session.name ?? "", right.session.name ?? "");
  if (byName !== 0) return byName;
  return left.session.id < right.session.id ? -1 : left.session.id > right.session.id ? 1 : 0;
}

/* -------------------------------------------------------------------------- */
/* Public search API                                                            */
/* -------------------------------------------------------------------------- */

interface SearchIndexOptions {
  useTagMetadata: boolean;
  useFolderMetadata: boolean;
}

function searchLibraryIndex(
  index: LibrarySnapshotIndex,
  input: SessionQueryInput,
  options: SearchIndexOptions,
): SessionSearchResult[] {
  const parsed = parseSessionQuery(input.query ?? "", input.filters);
  if (parsed.unsatisfiable) return [];

  const { activeBySavedId, statusBySavedId } = input;
  const folderStructure = options.useFolderMetadata ? index.structure : null;
  const tags = options.useTagMetadata ? index.tags : undefined;

  const tagConstraintSets: Set<string>[] = [];
  for (const tagValue of parsed.filters.tags) {
    const ids = resolveTagConstraintIds(tags, tagValue);
    if (ids.size === 0) return [];
    tagConstraintSets.push(ids);
  }

  const folderConstraintAllowed: Set<string>[] = [];
  const rawFolderConstraintIds: Set<string>[] = [];
  for (const folderValue of parsed.filters.folders) {
    if (folderStructure) {
      const matched = resolveFolderConstraintIds(index.folders, folderValue);
      if (matched.size === 0) return [];
      folderConstraintAllowed.push(expandFolderConstraints(folderStructure, matched));
    } else {
      const raw = resolveFolderConstraintIds(undefined, folderValue);
      if (raw.size === 0) return [];
      rawFolderConstraintIds.push(raw);
    }
  }

  const foldedKeywords = parsed.keywords.map(keyword => foldForMatch(keyword));
  const typeConstraints = parsed.filters.types.map(value => value.toLowerCase());
  const statusConstraints = parsed.filters.statuses;
  const favoriteConstraints = parsed.filters.favorites;

  const results: SessionSearchResult[] = [];
  for (const session of index.sessions) {
    // --- type (all type constraints must equal the pluginId) ---
    if (typeConstraints.length > 0) {
      const pluginId = typeof session.pluginId === "string" ? session.pluginId.toLowerCase() : "";
      if (!typeConstraints.every(type => pluginId === type)) continue;
    }

    // --- tag / folder (all constraints are AND) ---
    if (tagConstraintSets.length > 0) {
      const sessionTagIds = Array.isArray(session.tagIds) ? session.tagIds : [];
      if (!tagConstraintSets.every(ids => sessionTagIds.some(tagId => ids.has(tagId)))) continue;
    }
    if (folderConstraintAllowed.length > 0 && folderStructure) {
      const effectiveFolderId = folderStructure.effectiveFolderIdBySessionId.get(session.id) ?? null;
      if (effectiveFolderId === null) continue;
      if (!folderConstraintAllowed.every(allowed => allowed.has(effectiveFolderId))) continue;
    }
    if (rawFolderConstraintIds.length > 0) {
      const folderId = typeof session.folderId === "string" ? session.folderId : null;
      if (folderId === null || !rawFolderConstraintIds.every(ids => ids.has(folderId))) continue;
    }

    // --- status / favorite (derived runtime projections) ---
    if (statusConstraints.length > 0) {
      const status = resolveRuntimeStatus(session.id, activeBySavedId, statusBySavedId);
      if (!statusConstraints.every(required => required === status)) continue;
    }
    if (favoriteConstraints.length > 0) {
      const favorite = session.favorite === true;
      if (!favoriteConstraints.every(required => required === favorite)) continue;
    }

    // --- keywords (AND, scored against pre-folded index fields) ---
    let score = 0;
    let matchedAll = true;
    const searchText = index.searchTextBySessionId.get(session.id)!;
    for (const foldedKeyword of foldedKeywords) {
      const keywordScore = scoreKeywordMatch(searchText, foldedKeyword);
      if (keywordScore === 0) {
        matchedAll = false;
        break;
      }
      score += keywordScore;
    }
    if (!matchedAll) continue;

    results.push({ session, score });
  }

  results.sort((left, right) => compareSearchResults(left, right, input));
  return results;
}

/**
 * Search + filter a summary array. Pass `library` metadata (tags/folders) to
 * resolve tag names and folder names/subtrees; without it, tag/folder values are
 * matched as raw ids (and folder descendants cannot be known).
 */
export function searchSessionSummaries(
  sessions: readonly SessionSummary[],
  input: SessionQueryInput = {},
  library?: SessionSearchLibrary,
): SessionSearchResult[] {
  const index = buildLibrarySnapshotIndex({
    sessions,
    folders: library?.folders ?? [],
    tags: library?.tags ?? [],
  });
  return searchLibraryIndex(index, input, {
    useTagMetadata: Boolean(library?.tags),
    useFolderMetadata: Boolean(library?.folders),
  });
}

export interface LibrarySearchInput extends SessionQueryInput {
  sessions?: readonly SessionSummary[];
}

/** Search a library snapshot; tag/folder filters resolve against snapshot metadata. */
export function searchLibrarySessions(
  snapshot: Pick<LibrarySnapshot, "sessions" | "tags" | "folders">,
  input: SessionQueryInput = {},
): SessionSearchResult[] {
  return searchLibraryIndex(getLibrarySnapshotIndex(snapshot), input, {
    useTagMetadata: true,
    useFolderMetadata: true,
  });
}

/** Sorted matching saved session ids (convenience for selection/Quick Open callers). */
export function queryLibrarySessionIds(
  snapshot: Pick<LibrarySnapshot, "sessions" | "tags" | "folders">,
  input: SessionQueryInput = {},
): string[] {
  return searchLibrarySessions(snapshot, input).map(result => result.session.id);
}

/**
 * Integrated query + sidebar projection: search/filter and build rows for the
 * chosen view mode. `expandedFolderIds` is honored when browsing the folder tree
 * without an active query/filter; with an active filter, matching ancestors are
 * force-expanded by the projection so every hit is reachable.
 */
export function queryLibraryRows(
  snapshot: Pick<LibrarySnapshot, "sessions" | "tags" | "folders">,
  input: SessionLibraryRowsQuery = {},
): SessionQueryView {
  const index = getLibrarySnapshotIndex(snapshot);
  const parsed = parseSessionQuery(input.query ?? "", input.filters);
  const filtering = isSessionQueryFiltering(parsed);
  const results = filtering
    ? searchLibraryIndex(index, input, { useTagMetadata: true, useFolderMetadata: true })
    : [];
  const visibleSessionIds = filtering
    ? results.map(result => result.session.id)
    : index.sessions.map(session => session.id);
  const rows = buildVisibleLibraryRows(snapshot, {
    viewMode: input.viewMode ?? "folders",
    expandedFolderIds: input.expandedFolderIds,
    sortMode: input.sortMode,
    activeCountBySavedId: input.activeBySavedId,
    visibleSessionIds: filtering ? new Set(visibleSessionIds) : undefined,
    collapsedGroupKeys: input.collapsedGroupKeys,
  });
  return { results, rows, visibleSessionIds, filtering, parsed };
}

export type { LibraryRow };
