/**
 * Pure selection model for the Session Library directory.
 *
 * Selection is scoped to the active query/filter result set:
 * - `pruneLibrarySelection` intersects a selection with the new result set when
 *   the query or filters change;
 * - view/sort/collapse changes do not alter the scope, so they keep selection;
 * - selected assets hidden by a collapsed folder or group remain part of the
 *   effective selection and are reported through `hiddenCount` for bulk-action
 *   confirmations.
 */

export interface LibrarySelectionSummary {
  /** Selected ids intersected with the active query/filter result set. */
  readonly effectiveIds: string[];
  /** Effective selected ids that are not currently rendered as session rows. */
  readonly hiddenIds: string[];
  readonly hiddenCount: number;
  /** True when the effective selection set equals the rendered session id set. */
  readonly allRenderedSelected: boolean;
  /** True when at least one session row is rendered. */
  readonly canSelectAllRendered: boolean;
}

function asIdSet(ids: Iterable<string>): ReadonlySet<string> {
  return ids instanceof Set ? (ids as ReadonlySet<string>) : new Set(ids);
}

/**
 * Intersect a selection with a scope (the active query/filter result ids).
 * Returns the original Set reference when nothing is pruned so callers can
 * avoid state updates.
 */
export function pruneLibrarySelection(
  selected: ReadonlySet<string>,
  scopeIds: Iterable<string>,
): ReadonlySet<string> {
  const scope = asIdSet(scopeIds);
  let changed = false;
  for (const id of selected) {
    if (!scope.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return selected;
  const next = new Set<string>();
  for (const id of selected) {
    if (scope.has(id)) next.add(id);
  }
  return next;
}

/** Set equality (not count equality) for selection and select-all comparisons. */
export function areLibrarySelectionsEqual(
  left: Iterable<string>,
  right: Iterable<string>,
): boolean {
  const leftSet = asIdSet(left);
  const rightSet = asIdSet(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const id of leftSet) {
    if (!rightSet.has(id)) return false;
  }
  return true;
}

/**
 * Resolve the valid/effective selection for the current filter result and the
 * set of session ids currently rendered as rows (after collapse).
 */
export function summarizeLibrarySelection(
  selected: ReadonlySet<string>,
  scopeIds: Iterable<string>,
  renderedSessionIds: Iterable<string>,
): LibrarySelectionSummary {
  const scope = asIdSet(scopeIds);
  const rendered = asIdSet(renderedSessionIds);
  const effectiveIds: string[] = [];
  const hiddenIds: string[] = [];
  const effectiveSet = new Set<string>();
  for (const id of selected) {
    if (!scope.has(id)) continue;
    effectiveIds.push(id);
    effectiveSet.add(id);
    if (!rendered.has(id)) hiddenIds.push(id);
  }
  let allRenderedSelected = rendered.size > 0 && effectiveSet.size === rendered.size;
  if (allRenderedSelected) {
    for (const id of rendered) {
      if (!effectiveSet.has(id)) {
        allRenderedSelected = false;
        break;
      }
    }
  }
  return {
    effectiveIds,
    hiddenIds,
    hiddenCount: hiddenIds.length,
    allRenderedSelected,
    canSelectAllRendered: rendered.size > 0,
  };
}
