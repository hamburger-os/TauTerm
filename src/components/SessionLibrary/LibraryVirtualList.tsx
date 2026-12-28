import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from "react";
import { flushSync } from "react-dom";
import type { LibraryRow } from "../../core/session-library-query";
import styles from "./SessionLibrary.module.css";

export const LIBRARY_ROW_HEIGHT = 46;
const VIRTUAL_THRESHOLD = 160;
const OVERSCAN = 8;

export interface LibraryVirtualListHandle {
  scrollToRowIndex: (index: number) => void;
  querySelector: <E extends HTMLElement = HTMLElement>(selector: string) => E | null;
}

interface LibraryVirtualListProps {
  rows: readonly LibraryRow[];
  ariaLabel: string;
  filterResetKey: string;
  /** Roving tab-stop/focused row, kept mounted even when wheel scrolling moves it out of overscan. */
  activeRowKey?: string | null;
  emptyContent: ReactNode | null;
  renderRow: (row: LibraryRow, index: number) => ReactNode;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

/**
 * Isolated virtualized viewport for the Session Library catalog.
 *
 * Owns `scrollTop` and `viewportHeight` locally so high-frequency wheel/thumb scrolling
 * across 10k+ sessions only re-renders the ~20 visible rows and never cascades through
 * SessionLibraryPanel's toolbar, query memos, selection bar, or dialog trees.
 */
const LibraryVirtualList = memo(forwardRef<LibraryVirtualListHandle, LibraryVirtualListProps>(
  function LibraryVirtualList(
    { rows, ariaLabel, filterResetKey, activeRowKey = null, emptyContent, renderRow, onKeyDown },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(480);

    useEffect(() => {
      const element = containerRef.current;
      if (!element) return;
      const update = () => setViewportHeight(element.clientHeight || 480);
      update();
      const observer = new ResizeObserver(update);
      observer.observe(element);
      return () => observer.disconnect();
    }, []);

    useEffect(() => {
      setScrollTop(0);
      const element = containerRef.current;
      if (element) element.scrollTop = 0;
    }, [filterResetKey]);

    useImperativeHandle(ref, () => ({
      scrollToRowIndex(index: number) {
        const container = containerRef.current;
        if (!container) return;
        const top = index * LIBRARY_ROW_HEIGHT;
        const bottom = top + LIBRARY_ROW_HEIGHT;
        if (top < container.scrollTop) container.scrollTop = top;
        else if (bottom > container.scrollTop + container.clientHeight) {
          container.scrollTop = bottom - container.clientHeight;
        }
        setScrollTop(container.scrollTop);
      },
      querySelector<E extends HTMLElement = HTMLElement>(selector: string) {
        return containerRef.current?.querySelector<E>(selector) ?? null;
      },
    }), []);

    const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
      const next = event.currentTarget.scrollTop;
      // A thumb jump beyond the mounted rows would paint an empty viewport
      // before the deferred scroll update. Keep ordinary scrolling batched.
      if (rows.length >= VIRTUAL_THRESHOLD &&
          Math.abs(next - scrollTop) >= viewportHeight + OVERSCAN * LIBRARY_ROW_HEIGHT) {
        flushSync(() => setScrollTop(next));
      } else {
        setScrollTop(next);
      }
    }, [rows.length, scrollTop, viewportHeight]);

    const virtual = rows.length >= VIRTUAL_THRESHOLD;
    const start = virtual ? Math.max(0, Math.floor(scrollTop / LIBRARY_ROW_HEIGHT) - OVERSCAN) : 0;
    const visibleCount = Math.max(1, Math.ceil(viewportHeight / LIBRARY_ROW_HEIGHT));
    const end = virtual ? Math.min(rows.length, start + visibleCount + OVERSCAN * 2) : rows.length;
    const visibleRows = virtual ? rows.slice(start, end) : rows;
    const activeIndex = useMemo(() => (
      virtual && activeRowKey ? rows.findIndex(row => row.key === activeRowKey) : -1
    ), [rows, activeRowKey, virtual]);
    const detachedActiveRow = (
      activeIndex >= 0 && (activeIndex < start || activeIndex >= end)
    ) ? rows[activeIndex] : null;

    return (
      <div
        ref={containerRef}
        data-testid="library-rows"
        className={styles.list}
        aria-label={ariaLabel}
        onScroll={handleScroll}
        onKeyDown={onKeyDown}
      >
        {emptyContent !== null ? (
          emptyContent
        ) : (
          <div
            className={styles.rowsCanvas}
            style={virtual ? { height: rows.length * LIBRARY_ROW_HEIGHT, position: "relative" } : undefined}
          >
            {virtual ? (
              <>
                {visibleRows.map((row, offset) => {
                  const index = start + offset;
                  return (
                    <div
                      key={row.key}
                      style={{
                        position: "absolute",
                        top: index * LIBRARY_ROW_HEIGHT,
                        left: 0,
                        right: 0,
                      }}
                    >
                      {renderRow(row, index)}
                    </div>
                  );
                })}
                {detachedActiveRow && (
                  <div
                    key={detachedActiveRow.key}
                    style={{
                      position: "absolute",
                      top: activeIndex * LIBRARY_ROW_HEIGHT,
                      left: 0,
                      right: 0,
                    }}
                  >
                    {/* Same parent as windowed rows: React preserves the focused DOM node when the
                        active row moves outside the overscan window. */}
                    {renderRow(detachedActiveRow, activeIndex)}
                  </div>
                )}
              </>
            ) : (
              visibleRows.map((row, index) => renderRow(row, index))
            )}
          </div>
        )}
      </div>
    );
  },
));

export default LibraryVirtualList;
