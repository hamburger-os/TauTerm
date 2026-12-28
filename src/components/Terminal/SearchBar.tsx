import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence } from "framer-motion";
import type { IMarker, Terminal as XTerm } from "@xterm/xterm";
import Icon from "../common/Icon";
import {
  buildSearchRegex,
  createSearchScanScheduler,
  MAX_SEARCH_MATCHES,
  reconcileSearchMatchIndex,
  refreshSearchScan,
  scanSettledHistory,
  searchRefreshDelayMs,
  type SearchMatch,
  type SearchScanState,
} from "../../core/terminal-highlights";
import styles from "./SearchBar.module.css";

interface SearchBarProps {
  isOpen: boolean;
  onClose: () => void;
  terminal: XTerm | null;
  /** 上次会话保存的搜索关键字（由父组件管理生命周期） */
  savedQuery?: string;
  /** 上次会话保存的大小写标志 */
  savedCaseSensitive?: boolean;
  /** 上次会话保存的正则标志 */
  savedIsRegex?: boolean;
  /** 搜索栏关闭时，父组件保存当前搜索状态 */
  onSaveState?: (query: string, caseSensitive: boolean, isRegex: boolean) => void;
  /** 打开高亮与触发规则弹窗 */
  onOpenHighlights?: () => void;
  /** 当前启用的高亮规则数量 */
  activeHighlightCount?: number;
  /** 终端视口 DOM ref — 用于计算 portal 定位坐标 */
  viewportRef?: React.RefObject<HTMLDivElement | null>;
}

interface SearchResults {
  /** Terminal instance these matches were computed from. */
  terminal: XTerm | null;
  /** Compiled pattern these matches belong to. */
  regex: RegExp | null;
  matches: SearchMatch[];
  truncated: boolean;
  /** Automatic live refresh was deferred; earlier rows may not be reflected. */
  stale: boolean;
}

const EMPTY_RESULTS: SearchResults = {
  terminal: null,
  regex: null,
  matches: [],
  truncated: false,
  stale: false,
};
const EMPTY_MATCHES: SearchMatch[] = [];

/**
 * 终端搜索覆盖层
 *
 * 使用 xterm.js buffer API 扫描终端内容，
 * 实现真实的高亮、导航和滚动到匹配位置。
 */
export default function SearchBar({
  isOpen,
  onClose,
  terminal,
  savedQuery = "",
  savedCaseSensitive = false,
  savedIsRegex = false,
  onSaveState,
  onOpenHighlights,
  activeHighlightCount = 0,
  viewportRef,
}: SearchBarProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState(savedQuery);
  const [caseSensitive, setCaseSensitive] = useState(savedCaseSensitive);
  const [isRegex, setIsRegex] = useState(savedIsRegex);
  const [matchIndex, setMatchIndex] = useState(0);
  const [results, setResults] = useState<SearchResults>(EMPTY_RESULTS);
  const inputRef = useRef<HTMLInputElement>(null);
  const markersRef = useRef<ReturnType<XTerm["registerMarker"]>[]>([]);
  const prevOpenRef = useRef(isOpen);
  // Live scan state. `scanMarkerRef` anchors `scanStateRef.anchorRow` so xterm's scrollback
  // trims shift row-indexed matches with their content; `scanScrollMarkerRef` anchors a
  // scrollback row so viewport-local scrolls are told apart from whole-scrollback trims.
  const scanStateRef = useRef<SearchScanState | null>(null);
  const scanMarkerRef = useRef<IMarker | null>(null);
  const scanScrollMarkerRef = useRef<IMarker | null>(null);
  const scanCostRef = useRef(0);
  const requestRescanRef = useRef<(() => void) | null>(null);

  // 根据 viewportRef 计算固定定位坐标（portal 到 body 后使用 position:fixed）
  const [barPos, setBarPos] = useState<{ top: number; right: number }>({ top: 0, right: 0 });

  const updateBarPos = useCallback(() => {
    if (!viewportRef?.current) return;
    const rect = viewportRef.current.getBoundingClientRect();
    setBarPos({ top: rect.top, right: window.innerWidth - rect.right });
  }, [viewportRef]);

  useEffect(() => {
    if (!isOpen) return;
    updateBarPos();
    let rafId: number | null = null;
    const handleResize = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateBarPos);
    };
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [isOpen, updateBarPos]);

  useEffect(() => {
    if (isOpen && !prevOpenRef.current) {
      // 搜索栏刚打开：恢复父组件保存的搜索状态并聚焦
      setQuery(savedQuery);
      setCaseSensitive(savedCaseSensitive);
      setIsRegex(savedIsRegex);
      setMatchIndex(1);
      inputRef.current?.focus();
    }
    prevOpenRef.current = isOpen;
  }, [isOpen, savedQuery, savedCaseSensitive, savedIsRegex]);

  const compiledSearch = useMemo(
    () => (isOpen ? buildSearchRegex(query, { caseSensitive, isRegex }) : { regex: null, error: null }),
    [isOpen, query, caseSensitive, isRegex],
  );

  const regex = compiledSearch.regex;
  // Results are keyed by terminal and compiled pattern so a render never mixes matches
  // computed for an older query/terminal with the current one while a new scan is pending.
  const resultsCurrent = regex !== null && results.terminal === terminal && results.regex === regex;
  const matches = resultsCurrent ? results.matches : EMPTY_MATCHES;
  const truncated = resultsCurrent && results.truncated;
  const stale = resultsCurrent && results.stale;
  const totalMatches = matches.length;
  const isScanning = isOpen && Boolean(query) && !compiledSearch.error && !resultsCurrent;
  const currentIndex = totalMatches > 0 ? Math.min(Math.max(matchIndex, 1), totalMatches) : 1;
  const currentMatch = totalMatches > 0 ? matches[currentIndex - 1] ?? null : null;
  const currentLine = currentMatch?.line ?? -1;
  const currentCol = currentMatch?.col ?? 0;
  const currentLength = currentMatch?.length ?? 0;

  // Streaming output only rescans the rewritten tail. A full rescan is reserved for query
  // changes, buffer switches, resizes, and rewrites above the anchor. On very large buffers,
  // write-triggered automatic full rescans (rewrites above the anchor, lost markers) are deferred
  // to the explicit refresh button; query changes, resets and resizes stay debounced but do rescan
  // after their delay so the active query follows a resize/reflow. The scheduling rules live in
  // `createSearchScanScheduler` so resize deferral/coalescing and write throttling are testable.
  useEffect(() => {
    if (!isOpen || !terminal || !regex) {
      scanStateRef.current = null;
      requestRescanRef.current = null;
      setResults(prev => (prev === EMPTY_RESULTS ? prev : EMPTY_RESULTS));
      return;
    }

    let cancelled = false;
    const disposables: Array<{ dispose(): void }> = [];

    const currentCursorRow = () => {
      const active = terminal.buffer.active;
      return Math.max(0, Math.min(active.length - 1, active.baseY + active.cursorY));
    };

    const disposeMarkers = () => {
      const anchorMarker = scanMarkerRef.current;
      const scrollMarker = scanScrollMarkerRef.current;
      scanMarkerRef.current = null;
      scanScrollMarkerRef.current = null;
      for (const marker of [anchorMarker, scrollMarker]) {
        if (!marker) continue;
        try { marker.dispose(); } catch { /* ignore */ }
      }
    };

    const placeMarkers = (state: SearchScanState) => {
      disposeMarkers();
      const cursorRow = currentCursorRow();
      try {
        scanMarkerRef.current = terminal.registerMarker(state.anchorRow - cursorRow);
      } catch {
        scanMarkerRef.current = null;
      }
      if (state.scrollAnchorRow >= 0) {
        try {
          scanScrollMarkerRef.current = terminal.registerMarker(state.scrollAnchorRow - cursorRow);
        } catch {
          scanScrollMarkerRef.current = null;
        }
      }
    };

    const publish = (state: SearchScanState, droppedLeadingMatches: number) => {
      if (cancelled) return;
      scanStateRef.current = state;
      placeMarkers(state);
      if (droppedLeadingMatches > 0) {
        // Keep the selected match stable when leading matches roll off the top.
        setMatchIndex(prev => Math.max(1, prev - droppedLeadingMatches));
      }
      setResults({ terminal, regex, matches: state.matches, truncated: state.truncated, stale: false });
    };

    let verification: ReturnType<typeof setTimeout> | undefined;
    const cancelVerification = () => clearTimeout(verification);
    const verifyHistory = (state: SearchScanState) => {
      if (!state.guardStartRow) return;
      const scan = scanSettledHistory(terminal.buffer.active, regex);
      const step = () => {
        if (cancelled || scanStateRef.current !== state) return;
        const result = scan.next();
        if (!result.done) {
          verification = setTimeout(step, 0);
          return;
        }
        const checked = result.value;
        if (checked.truncated !== state.truncated || checked.matches.length !== state.matches.length ||
            checked.matches.some((match, index) => {
              const old = state.matches[index];
              return match.line !== old.line || match.col !== old.col || match.length !== old.length;
            })) publish(checked, 0);
      };
      verification = setTimeout(step, 800);
    };

    const runScan = (forceFull: boolean) => {
      cancelVerification();
      if (cancelled) return;
      const active = terminal.buffer.active;
      const previous = scanStateRef.current;
      const anchorMarker = scanMarkerRef.current;
      const scrollMarker = scanScrollMarkerRef.current;
      const watermarkRow = anchorMarker && !anchorMarker.isDisposed ? anchorMarker.line : -1;
      const scrollMarkerRow = scrollMarker && !scrollMarker.isDisposed ? scrollMarker.line : -1;
      const startedAt = performance.now();
      const outcome = refreshSearchScan(previous, active, regex, {
        maxMatches: MAX_SEARCH_MATCHES,
        fullScan: forceFull,
        watermarkRow,
        scrollMarkerRow,
      });
      const duration = performance.now() - startedAt;
      if (cancelled) return;
      if (outcome.kind === "deferred") {
        scanCostRef.current = 0;
        setResults(prev => (
          prev.terminal === terminal && prev.regex === regex
            ? (prev.stale ? prev : { ...prev, stale: true })
            : { terminal, regex, matches: [], truncated: false, stale: true }
        ));
        return;
      }
      // Automatic full rescans (in-place rewrites on medium buffers) and unusually heavy
      // incremental ticks back off later refresh ticks; query changes and explicit refreshes
      // must not throttle streaming, so only their own duration is ignored.
      const automaticHeavyScan = !forceFull && previous !== null && (outcome.fullRescan || duration > 8);
      scanCostRef.current = automaticHeavyScan ? duration : 0;
      publish(outcome.state, outcome.droppedLeadingMatches);
      if (!outcome.fullRescan) verifyHistory(outcome.state);
    };

    const scheduler = createSearchScanScheduler({
      getBufferRows: () => terminal.buffer.active.length,
      scan: forceFull => runScan(forceFull),
      getRefreshDelayMs: () => searchRefreshDelayMs(scanCostRef.current),
    });
    requestRescanRef.current = () => scheduler.refreshNow();

    // Row identity is lost on buffer switch/clear/reset, and a resize reflows every row. Drop
    // the scan state and visible results immediately, but let the scheduler decide when to
    // rescan: a resize is always debounced/coalesced (never a synchronous scan per frame), and
    // the clamp effect keeps `matchIndex` while results are transiently unavailable.
    const invalidateAndSchedule = (kind: "reset" | "resize") => {
      if (cancelled) return;
      disposeMarkers();
      scanStateRef.current = null;
      setResults(prev => (prev === EMPTY_RESULTS ? prev : EMPTY_RESULTS));
      if (kind === "resize") scheduler.noteResize();
      else scheduler.noteReset();
    };

    disposables.push(
      terminal.onWriteParsed(() => { cancelVerification(); scheduler.noteWrite(); }),
      terminal.buffer.onBufferChange(() => invalidateAndSchedule("reset")),
      terminal.onResize(() => invalidateAndSchedule("resize")),
      terminal.onScroll(() => {
        // Host-side clear() resets the buffer without a write event and disposes markers;
        // it also moves the cursor above the anchor. Plain viewport scrolling leaves the
        // cursor untouched, so it never invalidates the incremental scan.
        const cursorAboveAnchor = scanStateRef.current !== null
          && currentCursorRow() < scanStateRef.current.anchorRow;
        if (scanMarkerRef.current?.isDisposed || cursorAboveAnchor) invalidateAndSchedule("reset");
      }),
    );

    scanCostRef.current = 0;
    scheduler.noteInitial();

    return () => {
      cancelled = true;
      cancelVerification();
      scheduler.dispose();
      for (const disposable of disposables) disposable.dispose();
      disposeMarkers();
      requestRescanRef.current = null;
    };
  }, [isOpen, terminal, regex]);

  useEffect(() => {
    // While a rescan is pending (results not current), keep the selected ordinal so a resize or
    // buffer switch does not jump the selection to the first match.
    setMatchIndex(prev => reconcileSearchMatchIndex(prev, resultsCurrent ? totalMatches : null));
  }, [resultsCurrent, totalMatches]);

  // 更新滚动条 markers（仅当前视口内可见行）。当前匹配的滚动与选区由下方导航 effect 负责，
  // 避免每次流式刷新重新 select 而打断用户选区。
  useEffect(() => {
    markersRef.current.forEach(d => d.dispose());
    markersRef.current = [];

    if (!isOpen || !terminal || totalMatches === 0 || !query) return;

    try {
      const buffer = terminal.buffer.active;
      const viewportTop = buffer.viewportY;
      const viewportBottom = buffer.viewportY + terminal.rows - 1;

      matches.forEach((m) => {
        // 仅注册当前视口内可见行的 marker，避免大缓冲区中注册数千个标记
        if (m.line < viewportTop || m.line > viewportBottom) return;

        const marker = terminal.registerMarker(
          -(buffer.baseY + buffer.cursorY - m.line)
        );
        markersRef.current.push(marker);
      });
    } catch {
      // markers API 错误，忽略
    }
  }, [isOpen, matches, terminal, query, totalMatches]);

  // 导航到当前匹配
  useEffect(() => {
    if (!terminal || currentLine < 0) return;

    try {
      const buffer = terminal.buffer.active;
      // 计算行在视口中的位置或滚动
      const absoluteLine = currentLine;
      const viewportTop = buffer.baseY;
      const viewportBottom = buffer.baseY + terminal.rows - 1;

      if (absoluteLine < viewportTop || absoluteLine > viewportBottom) {
        // 需要滚动：将目标行放在视口中间
        terminal.scrollToLine(absoluteLine - Math.floor(terminal.rows / 2));
      }

      // 选中匹配文本以高亮显示
      const viewportLine = absoluteLine - buffer.viewportY;
      if (viewportLine >= 0 && viewportLine < terminal.rows) {
        terminal.select(currentCol, absoluteLine, currentLength);
      }
    } catch {
      // 忽略选择错误
    }
    // Depend on the selected match's coordinates rather than its object identity so tail-only
    // streaming updates do not re-scroll or re-select while the selected match is unchanged.
    // `resultsCurrent` re-applies the preserved selection after a resize/buffer-switch rescan
    // (results are transiently unavailable, then return with the same ordinal).
  }, [currentLine, currentCol, currentLength, terminal, query, resultsCurrent]);

  // 关闭时清理
  useEffect(() => {
    return () => {
      markersRef.current.forEach(d => d.dispose());
      markersRef.current = [];
      try { terminal?.select(0, 0, 0); } catch { /* ignore */ }
    };
  }, [terminal, isOpen]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    const onActivatableControl = Boolean(
      target?.closest("button, a[href], [role='button'], [role='link']"),
    );
    if (e.key === "Escape") {
      onSaveState?.(query, caseSensitive, isRegex);
      onClose();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      onSaveState?.(query, caseSensitive, isRegex);
      onClose();
    } else if (e.key === "Enter") {
      // Container-level Enter handling must not cancel native Enter activation of a focused
      // button (close, regex/case toggles, highlights, previous/next).
      if (onActivatableControl) return;
      e.preventDefault();
      if (totalMatches === 0) return;
      if (e.shiftKey) {
        // 上一个匹配
        setMatchIndex(prev => (prev > 1 ? prev - 1 : totalMatches));
      } else {
        // 下一个匹配
        setMatchIndex(prev => (prev < totalMatches ? prev + 1 : 1));
      }
    }
  }, [onClose, onSaveState, query, caseSensitive, isRegex, totalMatches]);

  const handleClose = useCallback(() => {
    onSaveState?.(query, caseSensitive, isRegex);
    onClose();
  }, [onClose, onSaveState, query, caseSensitive, isRegex]);

  const handleRefresh = useCallback(() => {
    setMatchIndex(1);
    requestRescanRef.current?.();
  }, []);

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="search-bar"
          className={`${styles.bar} liquid-glass-float liquid-glass-sampling`}
          style={{ position: "fixed", top: barPos.top, right: barPos.right }}
          role="search"
          aria-label={t("search.terminalPlaceholder") || "Find in terminal..."}
          aria-busy={isScanning || undefined}
          onKeyDown={handleKeyDown}
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -10 }}
        >
          <input
            ref={inputRef}
            className={`${styles.input} liquid-glass-input ${compiledSearch.error ? styles.inputInvalid : ""}`}
            type="text"
            placeholder={t("search.terminalPlaceholder") || "Find in terminal..."}
            aria-label={t("search.terminalPlaceholder") || "Find in terminal..."}
            aria-invalid={Boolean(compiledSearch.error) || undefined}
            title={compiledSearch.error === "pattern_too_long"
              ? t("highlights.patternTooLong")
              : compiledSearch.error
                ? t("search.invalidRegex")
                : undefined}
            value={query}
            onChange={(e) => { setQuery(e.target.value); setMatchIndex(1); }}
          />
          <span
            className={`${styles.count} ${compiledSearch.error ? styles.countError : ""}`}
            title={compiledSearch.error === "pattern_too_long"
              ? t("highlights.patternTooLong")
              : compiledSearch.error
                ? t("search.invalidRegex")
                : truncated
                  ? t("search.truncated", { count: totalMatches })
                  : undefined}
          >
            {compiledSearch.error === "pattern_too_long"
              ? t("highlights.patternTooLong")
              : compiledSearch.error
                ? t("search.invalidRegex")
                : totalMatches > 0
                  ? `${currentIndex}/${totalMatches}${truncated ? "+" : ""}`
                  : isScanning
                    ? "…"
                    : query
                      ? "0/0"
                      : ""}
          </span>
          <button
            type="button"
            className={`${styles.btn} liquid-glass-button ${caseSensitive ? styles.active : ""}`}
            onClick={() => { setCaseSensitive(!caseSensitive); setMatchIndex(1); }}
            aria-pressed={caseSensitive}
            aria-label={t("search.caseSensitive", { defaultValue: "Case sensitive" })}
            title={t("search.caseSensitive", { defaultValue: "Case sensitive" })}
          >
            Aa
          </button>
          <button
            type="button"
            data-testid="search-regex-toggle"
            className={`${styles.btn} liquid-glass-button ${isRegex ? styles.active : ""}`}
            onClick={() => { setIsRegex(!isRegex); setMatchIndex(1); }}
            aria-pressed={isRegex}
            aria-label={t("search.regex")}
            title={t("search.regex")}
          >
            .*
          </button>
          {stale && (
            <button
              type="button"
              data-testid="search-refresh-btn"
              className={`${styles.btn} liquid-glass-button ${styles.active}`}
              onClick={handleRefresh}
              aria-label={`${t("search.refresh")}: ${t("search.stale")}`}
              title={`${t("search.refresh")} — ${t("search.stale")}`}
            >
              <Icon name="refresh" size="sm" />
            </button>
          )}
          {onOpenHighlights && (
            <button
              type="button"
              data-testid="search-highlights-btn"
              className={`${styles.btn} liquid-glass-button ${activeHighlightCount > 0 ? styles.active : ""}`}
              onClick={onOpenHighlights}
              aria-label={t("highlights.title")}
              title={t("highlights.title")}
            >
              <Icon name="appearance" size="xs" />
            </button>
          )}
          <button
            type="button"
            className={`${styles.btn} liquid-glass-button`}
            aria-label={t("search.previous", { defaultValue: "Previous match" })}
            onClick={() => setMatchIndex(prev => prev > 1 ? prev - 1 : totalMatches)}
          >
            <Icon name="chevron-up" size="sm" />
          </button>
          <button
            type="button"
            className={`${styles.btn} liquid-glass-button`}
            aria-label={t("search.next", { defaultValue: "Next match" })}
            onClick={() => setMatchIndex(prev => prev < totalMatches ? prev + 1 : 1)}
          >
            <Icon name="chevron-down" size="sm" />
          </button>
          <button
            type="button"
            className={`${styles.btn} liquid-glass-button`}
            aria-label={t("common.close")}
            onClick={handleClose}
          >
            <Icon name="close" size="sm" />
          </button>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
