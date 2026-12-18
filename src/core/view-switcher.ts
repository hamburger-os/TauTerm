/**
 * Pure candidate/MRU rules for the Ctrl+Tab view switcher (D36).
 *
 * Only views currently placed in a Pane (or the active view) participate.
 * Candidate order is frozen for the duration of one held Ctrl+Tab cycle; MRU
 * order only changes when the real active view changes.
 */

export function collectOpenViewIds(
  tabIds: readonly string[],
  placedViewIds: readonly string[],
  activeViewId: string | null,
): string[] {
  const placed = new Set(placedViewIds.filter(Boolean));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of tabIds) {
    if (seen.has(id)) continue;
    if (placed.has(id) || id === activeViewId) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/** Filter/normalize the persisted MRU prefix against the current candidate set. */
export function buildViewSwitcherOrder(
  openIds: readonly string[],
  mru: readonly string[],
  limit = 16,
): string[] {
  const open = new Set(openIds);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of mru) {
    if (open.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
      if (result.length >= limit) return result;
    }
  }
  for (const id of openIds) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
      if (result.length >= limit) break;
    }
  }
  return result;
}

export function recordViewActivation(
  mru: readonly string[],
  activeViewId: string | null,
  limit = 16,
): string[] {
  if (!activeViewId) return [...mru];
  return [activeViewId, ...mru.filter(id => id !== activeViewId)].slice(0, limit);
}

export function stepIndex(currentIndex: number, direction: 1 | -1, length: number): number {
  if (length <= 0) return -1;
  const start = currentIndex >= 0 && currentIndex < length ? currentIndex : 0;
  return (start + (direction === 1 ? 1 : -1) + length) % length;
}

/**
 * First Tab/Shift+Tab from the active view: move relative to the active view's
 * position in the frozen order (not from index 0), wrapping at both ends.
 */
export function firstCycleIndex(order: readonly string[], activeViewId: string | null, direction: 1 | -1): number {
  if (order.length === 0) return -1;
  const activeIndex = activeViewId ? order.indexOf(activeViewId) : -1;
  if (activeIndex < 0) return direction === 1 ? 0 : order.length - 1;
  return (activeIndex + direction + order.length) % order.length;
}

/** Next selection while the cycle is held; wraps and keeps the frozen order. */
export function nextCycleIndex(currentIndex: number, direction: 1 | -1, length: number): number {
  if (length <= 0) return -1;
  return (currentIndex + direction + length) % length;
}

/** Direct (non-overlay) step used by command palette SESSION_NEXT/PREV. */
export function stepViewOrder(order: readonly string[], activeViewId: string | null, direction: 1 | -1): string | null {
  if (order.length === 0) return null;
  return order[firstCycleIndex(order, activeViewId, direction)] ?? null;
}
