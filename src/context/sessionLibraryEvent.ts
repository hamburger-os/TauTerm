/**
 * Pure Session Library event ingress reducer used by SessionLibraryContext.
 *
 * Kept separate from React so the ordering rules can be exercised directly:
 * import/import-partial events publish one authoritative embedded snapshot with
 * `resyncRequired: true`; that snapshot is applied directly instead of being
 * discarded in favour of a redundant refresh. The event sequence advances the
 * observation watermark before the snapshot is considered, so a malformed or
 * lagging embedded snapshot (below the event or any previously observed
 * sequence) is never applied and falls through to the shared reducer's
 * needs-resync path with the watermark retained.
 */
import type { LibraryChange } from "../core/session-library";
import {
  changeReceived,
  isLibraryChange,
  observeLibrarySequence,
  snapshotLoaded,
  type SessionLibraryState,
} from "../core/session-library-state";

export function applySessionLibraryEvent(
  current: SessionLibraryState,
  change: LibraryChange,
): SessionLibraryState {
  // Ignore malformed payloads exactly like the shared reducer; only structurally
  // valid events may advance the watermark or supply an embedded snapshot.
  if (!isLibraryChange(change)) return current;
  // Observe this event's sequence first so an embedded snapshot is held to the
  // same watermark as a fetched refresh snapshot.
  const observed = observeLibrarySequence(current, change.sequence);
  if (change.resyncRequired === true && change.snapshot) {
    const loaded = snapshotLoaded(observed, change.snapshot);
    if (loaded !== observed) return loaded;
    // `snapshotLoaded` returns `observed` unchanged for malformed, stale, or
    // idempotently-covered snapshots. Fall through so the shared reducer keeps
    // the watermark and flags `needsResync` unless the event is already folded.
  }
  return changeReceived(observed, change);
}
