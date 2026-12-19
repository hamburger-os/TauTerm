/**
 * Pure reducer for the Session Library catalog.
 *
 * The reducer is the single owner of snapshot/sequence ordering:
 *
 * - `highestObservedSequence` is a monotonic high-water mark of every
 *   structurally valid event sequence observed from the backend (including a
 *   gap or explicit resync request while `needsResync` is already true) plus
 *   every accepted snapshot. `snapshotLoaded` accepts a snapshot only when
 *   `snapshot.sequence >= highestObservedSequence` (and `>= appliedSequence`),
 *   so a refresh result read before a newer commit can never silently drop that
 *   commit or clear `needsResync`. The mark never moves backwards.
 * - `snapshotLoaded`: accepts a valid authoritative snapshot covering the
 *   watermark and atomically replaces the catalog, clearing `needsResync` and any
 *   load error. A lagging snapshot result is ignored (identity-preserving), so a
 *   slow initial load or an in-flight refresh can never overwrite newer
 *   incremental state.
 * - `changeReceived`: consumes one committed transaction event. Every
 *   structurally valid event advances `highestObservedSequence` first. Duplicate
 *   and stale events (`sequence <= appliedSequence`) are ignored. Only the exact
 *   next sequence (`appliedSequence + 1`) is applied as a delta; a gap or an
 *   explicit `resyncRequired` leaves all data untouched and marks
 *   `needsResync = true` while keeping `appliedSequence` (the caller then
 *   requests a fresh snapshot). A delta clears `needsResync` only when no higher
 *   sequence has already been observed; a newer observed event while a resync is
 *   pending returns a new state carrying the raised watermark so the owner can
 *   schedule a follow-up fetch. Tag deletion is mirrored into every session's
 *   `tagIds` so the catalog never keeps a dangling association.
 * - `loadFailed`: records an error but NEVER clears the last good snapshot, so
 *   the UI can keep rendering it and layout persistence stays blocked.
 * - `resyncRequested`: lets the owner flag a required snapshot refetch.
 *
 * No React, no i18n, no I/O. Inputs are treated as immutable; changed arrays
 * and changed session objects are copied, untouched entries keep identity.
 */
import type {
  Folder,
  LibraryChange,
  LibrarySnapshot,
  SessionSummary,
  Tag,
} from "./session-library.ts";

export type SessionLibraryLoadStatus = "loading" | "ready" | "error";

export interface SessionLibraryState {
  status: SessionLibraryLoadStatus;
  /** Last good snapshot. Retained on load failure; null until the first snapshot. */
  snapshot: LibrarySnapshot | null;
  /** Last load failure message (already user-presentable); null when healthy. */
  error: string | null;
  /** Sequence of the catalog currently represented by `snapshot` (0 before first snapshot). */
  appliedSequence: number;
  /**
   * Monotonic high-water mark of every observed committed sequence (events and
   * accepted snapshots). A snapshot/embedded snapshot below this mark is stale:
   * accepting it would drop an already-observed commit.
   */
  highestObservedSequence: number;
  /** A sequence gap or explicit resync was observed; the owner must fetch a snapshot. */
  needsResync: boolean;
}

export const initialSessionLibraryState: SessionLibraryState = Object.freeze({
  status: "loading",
  snapshot: null,
  error: null,
  appliedSequence: 0,
  highestObservedSequence: 0,
  needsResync: false,
});

/* -------------------------------------------------------------------------- */
/* Structural validation (only what the reducer relies on).                     */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasId(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0;
}

function hasValidTagIds(value: unknown): boolean {
  if (!isRecord(value) || !("tagIds" in value) || value.tagIds === undefined) return true;
  return Array.isArray(value.tagIds) && value.tagIds.every(tagId => typeof tagId === "string");
}

function isEntryList(value: unknown, extra?: (entry: unknown) => boolean): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(entry => hasId(entry) && (extra ? extra(entry) : true));
}

function isIdList(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every(id => typeof id === "string" && id.length > 0);
}

/** Defensive snapshot check: sequence + array shapes + entry ids. */
export function isLibrarySnapshot(value: unknown): value is LibrarySnapshot {
  if (!isRecord(value) || !isSequence(value.sequence)) return false;
  if (!Array.isArray(value.folders) || !Array.isArray(value.tags) || !Array.isArray(value.sessions)) {
    return false;
  }
  return (
    value.folders.every(hasId)
    && value.tags.every(hasId)
    && value.sessions.every(entry => hasId(entry) && hasValidTagIds(entry))
  );
}

/**
 * Defensive change check. `kind` is informational and not required for ordering,
 * so it is not part of validity; the sequence and payload arrays are. An embedded
 * `snapshot` is deliberately not validated here: `changeReceived` re-validates it
 * and treats a malformed/stale embedded snapshot as a resync request instead of
 * silently ignoring a committed sequence.
 */
export function isLibraryChange(value: unknown): value is LibraryChange {
  if (!isRecord(value) || !isSequence(value.sequence)) return false;
  if (!isEntryList(value.upsertedSessions, hasValidTagIds)) return false;
  if (!isIdList(value.removedSessionIds)) return false;
  if (!isEntryList(value.upsertedFolders)) return false;
  if (!isIdList(value.removedFolderIds)) return false;
  if (!isEntryList(value.upsertedTags)) return false;
  if (!isIdList(value.removedTagIds)) return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/* Transitions                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Advance only the observation watermark for one structurally valid observed
 * sequence; returns the same state when the sequence is invalid or not newer.
 * Used by event ingress before deciding whether an embedded snapshot covers the
 * event, and by `changeReceived` for every event.
 */
export function observeLibrarySequence(
  state: SessionLibraryState,
  sequence: number,
): SessionLibraryState {
  if (!isSequence(sequence) || sequence <= state.highestObservedSequence) return state;
  return { ...state, highestObservedSequence: sequence };
}

/** Apply a freshly fetched authoritative snapshot. */
export function snapshotLoaded(
  state: SessionLibraryState,
  snapshot: LibrarySnapshot,
): SessionLibraryState {
  if (!isLibrarySnapshot(snapshot)) return state;
  if (snapshot.sequence < state.appliedSequence) return state;
  if (snapshot.sequence < state.highestObservedSequence) return state;
  if (
    state.snapshot === snapshot
    && state.status === "ready"
    && state.error === null
    && state.appliedSequence === snapshot.sequence
    && state.highestObservedSequence === snapshot.sequence
    && !state.needsResync
  ) {
    return state;
  }
  return {
    status: "ready",
    snapshot,
    error: null,
    appliedSequence: snapshot.sequence,
    highestObservedSequence: snapshot.sequence,
    needsResync: false,
  };
}

/**
 * Record a load failure while keeping the previous snapshot (if any) for display.
 * `message` must already be a user-presentable localized string (e.g. produced by
 * `formatAppError` at the IPC boundary); the reducer never coerces unknown errors.
 */
export function loadFailed(state: SessionLibraryState, message: string): SessionLibraryState {
  if (typeof message !== "string") return state;
  if (state.status === "error" && state.error === message) return state;
  return { ...state, status: "error", error: message };
}

/** Flag that the catalog must be re-fetched; never mutates data or sequence. */
export function resyncRequested(state: SessionLibraryState): SessionLibraryState {
  return state.needsResync ? state : { ...state, needsResync: true };
}

function upsertById<T extends { id: string }>(
  existing: readonly T[],
  upserts: readonly T[] | undefined,
  removedIds: readonly string[] | undefined,
): readonly T[] {
  const upsertedById = new Map<string, T>();
  for (const entry of upserts ?? []) upsertedById.set(entry.id, entry);
  const removed = new Set(removedIds ?? []);
  if (upsertedById.size === 0 && removed.size === 0) return existing;

  const emitted = new Set<string>();
  const next: T[] = [];
  for (const entry of existing) {
    if (emitted.has(entry.id)) continue;
    emitted.add(entry.id);
    const replacement = upsertedById.get(entry.id);
    if (replacement) {
      next.push(replacement);
    } else if (!removed.has(entry.id)) {
      next.push(entry);
    }
  }
  for (const entry of upserts ?? []) {
    if (emitted.has(entry.id)) continue;
    emitted.add(entry.id);
    next.push(entry);
  }
  return next;
}

/** Exported for unit tests; applies one gap-free delta to a snapshot. */
export function applyLibraryChangeToSnapshot(
  snapshot: LibrarySnapshot,
  change: LibraryChange,
): LibrarySnapshot {
  const removedTagIds = new Set(change.removedTagIds ?? []);
  const removedSessionIds = change.removedSessionIds ?? [];
  const upsertedSessions = change.upsertedSessions ?? [];

  // Session upserts/removals: stable positions for existing ids, new ids appended.
  let sessions: SessionSummary[] = (
    upsertedSessions.length > 0 || removedSessionIds.length > 0
      ? upsertById(snapshot.sessions, upsertedSessions, removedSessionIds)
      : snapshot.sessions
  ) as SessionSummary[];

  // Tag deletion consistency: a removed tag id is stripped from EVERY session's
  // tagIds (including sessions upserted in this same event), so associations never dangle.
  if (removedTagIds.size > 0) {
    sessions = sessions.map(session => {
      if (!Array.isArray(session.tagIds)) return session;
      const kept = session.tagIds.filter(tagId => !removedTagIds.has(tagId));
      if (kept.length === session.tagIds.length) return session;
      return { ...session, tagIds: kept };
    });
  }

  const folders = upsertById<Folder>(
    snapshot.folders,
    change.upsertedFolders,
    change.removedFolderIds,
  ) as Folder[];
  const tags = upsertById<Tag>(
    snapshot.tags,
    change.upsertedTags,
    change.removedTagIds,
  ) as Tag[];

  return {
    sequence: Math.max(snapshot.sequence, change.sequence),
    folders: folders === snapshot.folders ? snapshot.folders : folders,
    tags: tags === snapshot.tags ? snapshot.tags : tags,
    sessions: sessions === snapshot.sessions ? snapshot.sessions : sessions,
  };
}

/** Consume one `session-library-changed` event. */
export function changeReceived(
  state: SessionLibraryState,
  change: LibraryChange,
): SessionLibraryState {
  if (!isLibraryChange(change)) return state;

  // Every structurally valid event is observed for ordering purposes, including
  // a gap or resync request while needsResync is already true. Returning the
  // advanced state (rather than the previous object) lets the owner detect a
  // newer observation and queue a follow-up fetch for an in-flight refresh.
  const observed = observeLibrarySequence(state, change.sequence);

  // Duplicate or stale event: the sequence was already folded into the catalog.
  if (change.sequence <= observed.appliedSequence) return observed;

  // Explicit resync request: never apply the delta, keep the sequence so the
  // authoritative snapshot fetch is not raced by later events.
  if (change.resyncRequired === true) {
    return observed.needsResync ? observed : { ...observed, needsResync: true };
  }

  // Gap: cannot prove the delta is complete relative to our snapshot.
  if (change.sequence > observed.appliedSequence + 1) {
    return observed.needsResync ? observed : { ...observed, needsResync: true };
  }

  // Exact next sequence. An embedded snapshot is authoritative only when it is
  // valid and covers this event and every previously observed sequence.
  if (change.snapshot !== undefined) {
    const embedded = change.snapshot;
    if (
      !isLibrarySnapshot(embedded)
      || embedded.sequence < change.sequence
      || embedded.sequence < observed.highestObservedSequence
      || embedded.sequence < observed.appliedSequence
    ) {
      return observed.needsResync ? observed : { ...observed, needsResync: true };
    }
    return {
      status: "ready",
      snapshot: embedded,
      error: null,
      appliedSequence: embedded.sequence,
      highestObservedSequence: embedded.sequence,
      needsResync: false,
    };
  }

  if (observed.snapshot === null) {
    // Nothing to apply the delta to yet; request the authoritative snapshot.
    return observed.needsResync ? observed : { ...observed, needsResync: true };
  }

  const snapshot = applyLibraryChangeToSnapshot(observed.snapshot, change);
  return {
    ...observed,
    snapshot,
    appliedSequence: change.sequence,
    // A higher sequence may already have been observed (e.g. a gap event arrived
    // before a late, contiguous delta). Only clear the flag when the catalog now
    // covers the full observation watermark.
    needsResync: observed.highestObservedSequence > change.sequence,
  };
}

/** Reset to the initial loading state (e.g. when leaving/rebinding the library). */
export function resetSessionLibraryState(): SessionLibraryState {
  return initialSessionLibraryState;
}

/* -------------------------------------------------------------------------- */
/* Reducer + action creators                                                    */
/* -------------------------------------------------------------------------- */

export type SessionLibraryStateAction =
  | { type: "snapshotLoaded"; snapshot: LibrarySnapshot }
  | { type: "loadFailed"; message: string }
  | { type: "changeReceived"; change: LibraryChange }
  | { type: "resyncRequested" }
  | { type: "reset" };

export const sessionLibraryActions = {
  snapshotLoaded: (snapshot: LibrarySnapshot): SessionLibraryStateAction => ({
    type: "snapshotLoaded",
    snapshot,
  }),
  /** `message` must already be localized/formatted by the caller (never raw Error objects). */
  loadFailed: (message: string): SessionLibraryStateAction => ({ type: "loadFailed", message }),
  changeReceived: (change: LibraryChange): SessionLibraryStateAction => ({
    type: "changeReceived",
    change,
  }),
  resyncRequested: (): SessionLibraryStateAction => ({ type: "resyncRequested" }),
  reset: (): SessionLibraryStateAction => ({ type: "reset" }),
};

export function sessionLibraryReducer(
  state: SessionLibraryState,
  action: SessionLibraryStateAction,
): SessionLibraryState {
  switch (action.type) {
    case "snapshotLoaded":
      return snapshotLoaded(state, action.snapshot);
    case "loadFailed":
      return loadFailed(state, action.message);
    case "changeReceived":
      return changeReceived(state, action.change);
    case "resyncRequested":
      return resyncRequested(state);
    case "reset":
      return resetSessionLibraryState();
    default:
      return state;
  }
}

/* -------------------------------------------------------------------------- */
/* Selectors                                                                    */
/* -------------------------------------------------------------------------- */

/** True when the owner should fetch a fresh snapshot to close a gap. */
export function selectResyncNeeded(state: SessionLibraryState): boolean {
  return state.needsResync;
}

/** Status to pass to `canPersistWorkspaceLayout` (load failure blocks layout writes). */
export function selectLibraryStatus(state: SessionLibraryState): SessionLibraryLoadStatus {
  return state.status;
}

/** Snapshot is safe to render (possibly stale while a retry is in flight after an error). */
export function selectLibrarySnapshot(state: SessionLibraryState): LibrarySnapshot | null {
  return state.snapshot;
}
