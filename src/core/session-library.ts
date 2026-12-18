/**
 * Frontend contracts for the Session Library (Phase 3 pure model).
 *
 * This module is React/i18n-free. Every DTO is camelCase on the wire; the command
 * names and argument keys are owned by `src/services/sessionLibraryService.ts`.
 * The library is the durable catalog (saved assets, folders, tags); runtime
 * instances, activity and "recent" order are derived elsewhere and never written
 * back through these types.
 */

/** View modes the sidebar can switch between. Only the selection is remembered by the UI. */
export type SessionLibraryViewMode = "folders" | "protocol" | "tag" | "flat";

export const SESSION_LIBRARY_VIEW_MODES: readonly SessionLibraryViewMode[] = [
  "folders",
  "protocol",
  "tag",
  "flat",
];

export const DEFAULT_SESSION_LIBRARY_VIEW_MODE: SessionLibraryViewMode = "folders";

/** Event emitted by Rust after every committed library transaction. */
export const SESSION_LIBRARY_CHANGED_EVENT = "session-library-changed";

/** Structured filter keys shared by query text (`tag:foo`) and visible filter chips. */
export type SessionLibraryFilterType = "type" | "tag" | "folder" | "status" | "favorite";

export const SESSION_LIBRARY_FILTER_TYPES: readonly SessionLibraryFilterType[] = [
  "type",
  "tag",
  "folder",
  "status",
  "favorite",
];

/** Derived runtime states used by the `status:` filter. Never persisted in the library. */
export type SessionRuntimeStatus = "active" | "connecting" | "idle";

export const SESSION_RUNTIME_STATUSES: readonly SessionRuntimeStatus[] = [
  "active",
  "connecting",
  "idle",
];

/** Saved configuration summary. Runtime target/process state is deliberately absent. */
export interface SessionSummary {
  id: string;
  name: string;
  pluginId: string;
  endpoint: string;
  targetDigest: string;
  folderId: string | null;
  favorite: boolean;
  tagIds: string[];
  transferEnabled: boolean;
  transferProtocol: string | null;
  sendBarEnabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  useCount: number;
  revision: number;
  definitionRevision: number;
}

/** Full saved asset, including plugin-owned parameters. Loaded on demand, never indexed. */
export interface SessionDetail extends SessionSummary {
  params: Record<string, unknown>;
}

/** Primary folder. A saved session belongs to at most one folder (null = library root). */
export interface Folder {
  id: string;
  parentId: string | null;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface Tag {
  id: string;
  name: string;
  createdAt: number;
}

/** Authoritative catalog snapshot at a commit sequence. */
export interface LibrarySnapshot {
  sequence: number;
  folders: Folder[];
  tags: Tag[];
  sessions: SessionSummary[];
}

/**
 * Atomic delta published on `session-library-changed`.
 *
 * A batch transaction produces exactly one event. `resyncRequired` asks the
 * frontend to re-fetch a snapshot; an optional embedded snapshot is only applied
 * by the state reducer when it is a valid, non-stale authoritative replacement.
 */
export interface LibraryChange {
  sequence: number;
  kind: string;
  upsertedSessions?: SessionSummary[];
  removedSessionIds?: string[];
  upsertedFolders?: Folder[];
  removedFolderIds?: string[];
  upsertedTags?: Tag[];
  removedTagIds?: string[];
  resyncRequired?: boolean;
  snapshot?: LibrarySnapshot;
}

/** Create/update payload. `name` null/omitted asks the backend/plugin for the default name. */
export interface SessionDraft {
  name?: string | null;
  pluginId: string;
  endpoint: string;
  params: Record<string, unknown>;
  transferEnabled: boolean;
  transferProtocol?: string | null;
  sendBarEnabled: boolean;
  /** Optional durable engineering definition (template / save-as flows). */
  definition?: unknown;
}

/** `session_library_update_config` request: full config draft pinned to an asset revision. */
export interface SessionUpdateDraft extends SessionDraft {
  savedSessionId: string;
  expectedRevision: number;
}

/** Only present fields take effect on batch update. */
export interface BatchUpdatePatch {
  folderId?: string | null;
  favorite?: boolean;
  addTags?: string[];
  removeTags?: string[];
  transferEnabled?: boolean;
  sendBarEnabled?: boolean;
}

export interface BatchUpdateRequest {
  ids: string[];
  patch: BatchUpdatePatch;
  expectedRevisions?: Record<string, number>;
}

export interface DeleteSessionResult {
  savedSessionId: string;
  detachedSessionIds: string[];
}

export interface BatchDeleteResult {
  deletedIds: string[];
  detachedSessionIds: string[];
}

export interface DeleteFolderResult {
  deletedFolderIds: string[];
  detachedSessionIds: string[];
  movedSessionIds: string[];
}

export interface DeleteTagResult {
  deletedTagId: string;
}

export type BatchConnectItemStatus =
  | "executable"
  | "already_open"
  | "over_capacity"
  | "not_found"
  | "invalid";

export interface BatchConnectPlanItem {
  savedSessionId: string;
  name: string;
  status: BatchConnectItemStatus;
  reason: string | null;
  existingSessionIds: string[];
}

export interface BatchConnectPlan {
  capacity: number;
  activeRoots: number;
  slots: number;
  duplicateTargetIds: string[];
  items: BatchConnectPlanItem[];
}

/** Reusable engineering template (Phase 5 backend; types fixed now for the service surface). */
export interface TemplateRecord {
  id: string;
  name: string;
  pluginId: string;
  endpoint: string;
  params: Record<string, unknown>;
  transferEnabled: boolean;
  transferProtocol: string | null;
  sendBarEnabled: boolean;
  definition: unknown | null;
  createdAt: number;
  updatedAt: number;
}

export type ExportScope =
  | { kind: "sessions"; ids: string[] }
  | { kind: "folder"; folderId: string }
  | { kind: "all" };

export interface ExportResult {
  path: string;
  formatVersion: number;
  sessionCount: number;
  folderCount: number;
  tagCount: number;
  /** Non-fatal notes, e.g. assets skipped because a secret cannot be exported. */
  warnings: string[];
}

export type ImportConflictDecision = "create" | "replace" | "skip";

export interface ImportPreviewSession {
  index: number;
  name: string;
  pluginId: string;
  endpoint: string;
  conflicts: boolean;
  existingId: string | null;
  differences: string[];
  valid: boolean;
  reason: string | null;
}

export interface ImportPreview {
  formatVersion: number;
  digest: string;
  folderCount: number;
  tagCount: number;
  sessions: ImportPreviewSession[];
  missingPlugins: string[];
  warnings: string[];
}

export interface ImportApplyDecision {
  index: number;
  action: ImportConflictDecision;
}

export interface ImportApplyResult {
  created: string[];
  replaced: string[];
  skipped: string[];
  changedSessionIds: string[];
  warnings: string[];
}

/**
 * Result of `session_definition_get` / `session_definition_update`.
 * `savedSessionId` is null for a temporary runtime instance; `persisted` tells
 * whether the definition was actually stored against an asset.
 */
export interface SessionDefinitionState {
  savedSessionId: string | null;
  definition: unknown;
  revision: number;
  persisted: boolean;
}

export interface SessionDefinitionUpdateRequest {
  sessionId: string;
  expectedRevision: number;
  definition: unknown;
}

/* -------------------------------------------------------------------------- */
/* Pure name helpers (folder/tag normalization reused by UI and query code).    */
/* -------------------------------------------------------------------------- */

/**
 * Normalize a folder or tag label: Unicode NFC, trim ends, collapse internal
 * whitespace runs to a single ASCII space. Empty/whitespace-only input yields "".
 */
export function normalizeLibraryName(raw: string): string {
  return raw.normalize("NFC").trim().replace(/\s+/g, " ");
}

/** Trim + NFC + collapse whitespace for folder names. */
export function normalizeFolderName(raw: string): string {
  return normalizeLibraryName(raw);
}

/** Trim + NFC + collapse whitespace for tag names (leading `#` is not special). */
export function normalizeTagName(raw: string): string {
  return normalizeLibraryName(raw);
}

/**
 * Case-folded identity key for sibling-name/tag-dedupe comparisons.
 * Locale-independent on purpose: the backend remains authoritative, this helper
 * only keeps front-end previews/optimistic checks deterministic across machines.
 */
export function libraryNameKey(raw: string): string {
  return normalizeLibraryName(raw).toLowerCase();
}

interface NaturalToken {
  readonly digits: boolean;
  readonly text: string;
}

function naturalTokens(text: string): NaturalToken[] {
  const tokens: NaturalToken[] = [];
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const digits = code >= 48 && code <= 57;
    let end = index + 1;
    while (end < text.length) {
      const next = text.charCodeAt(end);
      if ((next >= 48 && next <= 57) !== digits) break;
      end += 1;
    }
    tokens.push({ digits, text: text.slice(index, end) });
    index = end;
  }
  return tokens;
}

/**
 * Stable natural comparator shared by projection and query. Locale-independent:
 * text runs compare case-insensitively first, digit runs compare numerically
 * (leading zeros only break ties), then whole strings compare by code units so
 * case-only differences stay deterministic and total.
 */
export function compareNaturalText(left: string, right: string): number {
  const a = left.normalize("NFC");
  const b = right.normalize("NFC");
  if (a === b) return 0;
  const aTokens = naturalTokens(a);
  const bTokens = naturalTokens(b);
  const count = Math.max(aTokens.length, bTokens.length);
  for (let index = 0; index < count; index += 1) {
    const ta = aTokens[index];
    const tb = bTokens[index];
    if (!ta) return -1;
    if (!tb) return 1;
    if (ta.digits !== tb.digits) return ta.digits ? -1 : 1;
    if (ta.digits) {
      const aTrim = ta.text.replace(/^0+/, "");
      const bTrim = tb.text.replace(/^0+/, "");
      if (aTrim.length !== bTrim.length) return aTrim.length < bTrim.length ? -1 : 1;
      if (aTrim !== bTrim) return aTrim < bTrim ? -1 : 1;
      if (ta.text.length !== tb.text.length) return ta.text.length < tb.text.length ? -1 : 1;
    } else {
      const lowerA = ta.text.toLowerCase();
      const lowerB = tb.text.toLowerCase();
      if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    }
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Read a derived active-instance count from a runtime projection map.
 * Missing, non-finite or non-positive values mean "no active instance".
 */
export function readActiveCount(
  activeBySavedId: Readonly<Record<string, number>> | null | undefined,
  savedSessionId: string,
): number {
  if (!activeBySavedId || !Object.prototype.hasOwnProperty.call(activeBySavedId, savedSessionId)) {
    return 0;
  }
  const count = activeBySavedId[savedSessionId];
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
}
