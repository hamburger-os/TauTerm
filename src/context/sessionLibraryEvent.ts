/**
 * Pure Session Library event ingress reducer used by SessionLibraryContext.
 *
 * Kept separate from React so the ordering rules can be exercised directly:
 * import/import-partial events publish one authoritative embedded snapshot with
 * `resyncRequired: true`; that snapshot is applied directly instead of being
 * discarded in favour of a redundant refresh. Malformed or older embedded
 * snapshots fall through to the shared reducer's needs-resync path.
 */
import type { LibraryChange } from "../core/session-library";
import {
  changeReceived,
  snapshotLoaded,
  type SessionLibraryState,
} from "../core/session-library-state";

export function applySessionLibraryEvent(
  current: SessionLibraryState,
  change: LibraryChange,
): SessionLibraryState {
  if (!change || typeof change !== "object") return current;
  if (change.resyncRequired === true && change.snapshot) {
    const loaded = snapshotLoaded(current, change.snapshot);
    if (loaded !== current) return loaded;
    // `snapshotLoaded` returns the same state for malformed/older snapshots;
    // fall through so the shared reducer requests an authoritative resync.
  }
  return changeReceived(current, change);
}
