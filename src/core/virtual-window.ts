/** Pure fixed-row-height window math shared by lightweight list virtualization. */
export interface VirtualWindow {
  /** Inclusive first index of the rendered slice. */
  readonly start: number;
  /** Exclusive end index of the rendered slice. */
  readonly end: number;
}

/** Clamp an out-of-range scroll position to the list's scrollable range. */
export function clampVirtualScrollTop(
  totalCount: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
): number {
  if (!(rowHeight > 0) || !Number.isFinite(rowHeight)) return 0;
  const total = Number.isFinite(totalCount) ? Math.max(0, Math.floor(totalCount)) : 0;
  const viewport = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;
  const maxScroll = Math.max(0, total * rowHeight - viewport);
  const requested = Number.isFinite(scrollTop) ? scrollTop : 0;
  return Math.min(Math.max(0, requested), maxScroll);
}

/**
 * Compute the visible slice [start, end) for a fixed row height, including the
 * overscan rows above and below the viewport. Deterministic and safe for zero or
 * malformed inputs.
 */
export function computeVirtualWindow(
  totalCount: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = 0,
): VirtualWindow {
  if (!(rowHeight > 0) || !Number.isFinite(rowHeight)) return { start: 0, end: 0 };
  const total = Number.isFinite(totalCount) ? Math.max(0, Math.floor(totalCount)) : 0;
  if (total === 0) return { start: 0, end: 0 };
  const top = clampVirtualScrollTop(total, rowHeight, scrollTop, viewportHeight);
  const extra = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : 0));
  const firstVisible = Math.floor(top / rowHeight);
  const viewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : rowHeight;
  const visibleCount = Math.max(1, Math.ceil(viewport / rowHeight));
  const start = Math.max(0, firstVisible - extra);
  const end = Math.min(total, firstVisible + visibleCount + extra);
  return { start, end };
}
