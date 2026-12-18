import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { useShortcuts } from "../../shortcuts/useShortcuts";
import type { ShortcutActionId } from "../../shortcuts/actionIds";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useSession } from "../../context/SessionContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import {
  projectSessionRuntime,
  queryLibraryRows,
  sessionRuntimeProjectionKey,
  type LibraryRow,
  type SessionQueryFilters,
} from "../../core/session-library-query";
import { computeVirtualWindow } from "../../core/virtual-window";
import type { SessionLibraryViewMode } from "../../core/session-library";
import { pluginRegistry } from "../../core/plugin-registry";
import { getConnectionTypeLabel } from "../Layout/sessionPresentation";
import { useModalFocus } from "../common/useModalFocus";
import styles from "./CommandPalette.module.css";

export type CommandPaletteMode = "commands" | "sessions";

interface CommandItem {
  id: ShortcutActionId;
  label: string;
  category: string;
  shortcut?: string;
}

interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  mode?: CommandPaletteMode;
  onExecute?: (commandId: ShortcutActionId) => void;
}

interface QuickFilters {
  type: string;
  tag: string;
  folder: string;
  status: string;
  favorite: boolean;
}

const EMPTY_QUICK_FILTERS: QuickFilters = { type: "", tag: "", folder: "", status: "", favorite: false };
const QUICK_ROW_HEIGHT = 70;
const QUICK_VIRTUAL_THRESHOLD = 80;
const QUICK_OVERSCAN = 6;
const QUICK_VIEWPORT_FALLBACK = 336;

function folderPathMap(folders: readonly { id: string; name: string; parentId: string | null }[]): Map<string, string> {
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const result = new Map<string, string>();
  for (const folder of folders) {
    const parts: string[] = [];
    const seen = new Set<string>();
    let current: { id: string; name: string; parentId: string | null } | undefined = folder;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      parts.unshift(current.name);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    result.set(folder.id, parts.join(" / "));
  }
  return result;
}

/**
 * Shared floating overlay for two distinct queries (D34):
 * - `commands`: the shortcut registry (Ctrl+Shift+P);
 * - `sessions`: saved Session Library summaries (Ctrl+P Quick Open); assets are
 *   never registered as global commands.
 *
 * Both modes share the same overlay, focus trap, Escape handling and styling.
 */
export default function CommandPalette({ isOpen, onClose, mode = "commands", onExecute }: CommandPaletteProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const shortcuts = useShortcuts();
  const { snapshot } = useSessionLibrary();
  const { state: sessionState } = useSession();
  const { openAsset } = useSplitLayout();
  const isSessions = mode === "sessions";

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [filters, setFilters] = useState<QuickFilters>(EMPTY_QUICK_FILTERS);
  const [quickScrollTop, setQuickScrollTop] = useState(0);
  const [quickViewportHeight, setQuickViewportHeight] = useState(QUICK_VIEWPORT_FALLBACK);

  useModalFocus(dialogRef, { open: isOpen, busy: false, onDismiss: onClose, focusKey: mode });

  const allCommands: CommandItem[] = useMemo(() => shortcuts.map(s => ({
    id: s.id,
    label: s.descriptionKey ? t(s.descriptionKey) : s.description,
    category: s.category,
    shortcut: s.keys,
  })), [shortcuts, t]);

  const filteredCommands = useMemo(() => {
    if (!query.trim()) return allCommands;
    const q = query.toLowerCase();
    return allCommands.filter(command =>
      command.label.toLowerCase().includes(q)
      || command.id.toLowerCase().includes(q)
      || command.category.toLowerCase().includes(q)
    );
  }, [query, allCommands]);

  const grouped = useMemo(() => {
    const map = new Map<string, CommandItem[]>();
    for (const command of filteredCommands) {
      const list = map.get(command.category) ?? [];
      list.push(command);
      map.set(command.category, list);
    }
    return map;
  }, [filteredCommands]);

  const quickFilters = useMemo<SessionQueryFilters>(() => {
    const result: SessionQueryFilters = {};
    if (filters.type) result.type = filters.type;
    if (filters.tag) result.tag = filters.tag;
    if (filters.folder) result.folder = filters.folder;
    if (filters.status) result.status = filters.status;
    if (filters.favorite) result.favorite = true;
    return result;
  }, [filters]);

  // Quick Open and the library panel consume the same derived runtime projection
  // so status filters/active counts never diverge between the two surfaces.
  // Lifecycle-only key keeps session-stats ticks from invalidating the catalog query.
  const runtimeProjectionKey = useMemo(
    () => sessionRuntimeProjectionKey(sessionState.tabs),
    [sessionState.tabs],
  );
  const runtimeProjection = useMemo(
    () => projectSessionRuntime(sessionState.tabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runtimeProjectionKey],
  );

  const quickResult = useMemo(() => {
    if (!isSessions || !snapshot) return null;
    return queryLibraryRows(snapshot, {
      query,
      filters: quickFilters,
      ...runtimeProjection,
      viewMode: "flat" as SessionLibraryViewMode,
      sortMode: "recent",
    });
  }, [isSessions, snapshot, query, quickFilters, runtimeProjection]);

  const sessionRows = useMemo(
    () => (quickResult?.rows ?? []).filter((row): row is Extract<LibraryRow, { type: "session" }> => row.type === "session"),
    [quickResult],
  );

  const quickVirtual = isSessions && sessionRows.length >= QUICK_VIRTUAL_THRESHOLD;
  const quickWindow = useMemo(
    () => computeVirtualWindow(
      sessionRows.length,
      QUICK_ROW_HEIGHT,
      quickScrollTop,
      quickViewportHeight,
      QUICK_OVERSCAN,
    ),
    [sessionRows.length, quickScrollTop, quickViewportHeight],
  );
  const quickSlice = quickVirtual ? sessionRows.slice(quickWindow.start, quickWindow.end) : sessionRows;

  const folderPaths = useMemo(() => folderPathMap(snapshot?.folders ?? []), [snapshot]);
  const typeOptions = useMemo(() => pluginRegistry.getByCapability("connection").map(plugin => ({
    id: plugin.manifest.id,
    label: getConnectionTypeLabel(plugin.manifest.id, t),
  })), [t]);

  const itemCount = isSessions ? sessionRows.length : filteredCommands.length;

  useEffect(() => {
    if (!isOpen) return;
    setQuery("");
    setSelectedIndex(0);
    setFilters(EMPTY_QUICK_FILTERS);
    setQuickScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [isOpen, mode]);

  useEffect(() => {
    setSelectedIndex(0);
    setQuickScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, filters]);

  useEffect(() => {
    if (!isOpen || !isSessions) return;
    const element = listRef.current;
    if (!element) return;
    const update = () => setQuickViewportHeight(element.clientHeight || QUICK_VIEWPORT_FALLBACK);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isOpen, isSessions]);

  useEffect(() => {
    if (!isOpen || !isSessions) return;
    const element = listRef.current;
    if (!element) return;
    const rowTop = selectedIndex * QUICK_ROW_HEIGHT;
    const rowBottom = rowTop + QUICK_ROW_HEIGHT;
    const viewportTop = element.scrollTop;
    const viewportBottom = viewportTop + (element.clientHeight || QUICK_VIEWPORT_FALLBACK);
    let nextScrollTop = viewportTop;
    if (rowTop < viewportTop) nextScrollTop = rowTop;
    else if (rowBottom > viewportBottom) nextScrollTop = rowBottom - (element.clientHeight || QUICK_VIEWPORT_FALLBACK);
    if (nextScrollTop !== viewportTop) {
      element.scrollTop = Math.max(0, nextScrollTop);
      setQuickScrollTop(element.scrollTop);
    }
  }, [selectedIndex, isOpen, isSessions]);

  const handleSelectCommand = useCallback((command: CommandItem) => {
    onExecute?.(command.id);
    onClose();
  }, [onExecute, onClose]);

  const openSessionAt = useCallback((index: number) => {
    const row = sessionRows[index];
    if (!row) return;
    onClose();
    void openAsset(row.summary.id);
  }, [sessionRows, openAsset, onClose]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex(previous => itemCount === 0 ? 0 : Math.min(previous + 1, itemCount - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex(previous => Math.max(previous - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (isSessions) {
        openSessionAt(selectedIndex);
      } else {
        const command = filteredCommands[selectedIndex];
        if (command) handleSelectCommand(command);
      }
    }
  }, [itemCount, isSessions, selectedIndex, filteredCommands, sessionRows, handleSelectCommand, openSessionAt]);

  const updateFilter = useCallback(<K extends keyof QuickFilters>(key: K, value: QuickFilters[K]) => {
    setFilters(previous => ({ ...previous, [key]: value }));
  }, []);

  const paletteTitle = isSessions ? t("quickOpen.title") : t("palette.placeholder");
  const inputTestId = isSessions ? "quick-open-input" : "command-palette-input";
  const overlayTestId = isSessions ? "quick-open-overlay" : "command-palette-overlay";

  const renderSessionRow = (row: Extract<LibraryRow, { type: "session" }>, index: number) => {
    const summary = row.summary;
    const path = summary.folderId ? (folderPaths.get(summary.folderId) ?? "") : "";
    return (
      <div
        key={row.key}
        data-testid="quick-open-entry"
        data-asset-id={summary.id}
        data-row-index={index}
        role="option"
        aria-selected={index === selectedIndex}
        className={`${styles.item} ${styles.quickItem} liquid-interactive-row`}
        data-current={index === selectedIndex}
        style={{ height: QUICK_ROW_HEIGHT, boxSizing: "border-box" }}
        onClick={() => openSessionAt(index)}
        onMouseEnter={() => setSelectedIndex(index)}
      >
        <span className={styles.quickText}>
          <span className={styles.quickNameLine}>
            <span className={styles.itemLabel}>{summary.name}</span>
            {summary.favorite && <span className={styles.quickFavorite}>★</span>}
            {row.activeCount > 0 && (
              <span className={styles.quickActive}>{t("sessionLibrary.activeInstances", { count: row.activeCount })}</span>
            )}
          </span>
          <span className={styles.quickEndpoint}>{summary.endpoint}</span>
          <span className={styles.quickPath}>
            {getConnectionTypeLabel(summary.pluginId, t)}
            {path ? ` · ${path}` : ` · ${t("sessionLibrary.moveToRoot")}`}
            {` · ${row.activeCount > 0 ? t("sessionLibrary.statusActive") : t("sessionLibrary.statusIdle")}`}
          </span>
        </span>
      </div>
    );
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          data-testid={overlayTestId}
          className={`${styles.overlay} glass-overlay`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.12, ease: [0.4, 0, 0.2, 1] }}
          onClick={onClose}
        >
          <motion.div
            initial={reducedMotion ? false : { y: -20, scale: 0.97, opacity: 0 }}
            animate={{ y: 0, scale: 1, opacity: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { y: -20, scale: 0.97, opacity: 0 }}
            transition={{ duration: reducedMotion ? 0 : 0.11, ease: [0.4, 0, 0.2, 1] }}
            onClick={(event) => event.stopPropagation()}
          >
            <div
              ref={dialogRef}
              className={`${styles.palette} ${isSessions ? styles.quickPalette : ""} liquid-glass`}
              role="dialog"
              aria-modal="true"
              aria-label={paletteTitle}
              tabIndex={-1}
            >
              <input
                ref={inputRef}
                data-modal-focus
                data-testid={inputTestId}
                className={styles.input}
                type="text"
                placeholder={isSessions ? t("quickOpen.placeholder") : t("palette.placeholder")}
                aria-label={paletteTitle}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={handleKeyDown}
              />

              {isSessions && (
                <>
                  <div className={styles.filters} data-testid="quick-open-filters">
                    <select
                      className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                      aria-label={t("sessionLibrary.filterType")}
                      title={t("sessionLibrary.filterType")}
                      value={filters.type}
                      onChange={event => updateFilter("type", event.target.value)}
                    >
                      <option value="">{t("sessionLibrary.allTypes")}</option>
                      {typeOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
                    </select>
                    <select
                      className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                      aria-label={t("sessionLibrary.filterTag")}
                      title={t("sessionLibrary.filterTag")}
                      value={filters.tag}
                      onChange={event => updateFilter("tag", event.target.value)}
                    >
                      <option value="">{t("sessionLibrary.allTags")}</option>
                      {(snapshot?.tags ?? []).map(tag => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
                    </select>
                    <select
                      className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                      aria-label={t("sessionLibrary.filterFolder")}
                      title={t("sessionLibrary.filterFolder")}
                      value={filters.folder}
                      onChange={event => updateFilter("folder", event.target.value)}
                    >
                      <option value="">{t("sessionLibrary.allFolders")}</option>
                      {(snapshot?.folders ?? []).map(folder => (
                        <option key={folder.id} value={folder.id}>{folderPaths.get(folder.id) ?? folder.name}</option>
                      ))}
                    </select>
                    <select
                      className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                      aria-label={t("sessionLibrary.filterStatus")}
                      title={t("sessionLibrary.filterStatus")}
                      value={filters.status}
                      onChange={event => updateFilter("status", event.target.value)}
                    >
                      <option value="">{t("sessionLibrary.allStatuses")}</option>
                      <option value="active">{t("sessionLibrary.statusActive")}</option>
                      <option value="connecting">{t("sessionLibrary.statusConnecting")}</option>
                      <option value="idle">{t("sessionLibrary.statusIdle")}</option>
                    </select>
                    <label className={styles.favoriteToggle}>
                      <input
                        type="checkbox"
                        checked={filters.favorite}
                        onChange={event => updateFilter("favorite", event.target.checked)}
                      />
                      <span>{t("sessionLibrary.filterFavorite")}</span>
                    </label>
                  </div>
                  <div className={styles.quickMeta} aria-live="polite">
                    <span>{t("quickOpen.resultsCount", { count: sessionRows.length })}</span>
                    {query.trim() && <span className={styles.quickQuery}>{t("quickOpen.queryLabel", { query: query.trim() })}</span>}
                    <span className={styles.quickHint}>{t("quickOpen.hint")}</span>
                  </div>
                </>
              )}

              <div
                ref={listRef}
                className={styles.list}
                data-testid={isSessions ? "quick-open-list" : "command-palette-list"}
                role="listbox"
                aria-label={paletteTitle}
                onScroll={isSessions ? event => setQuickScrollTop(event.currentTarget.scrollTop) : undefined}
              >
                {isSessions ? (
                  sessionRows.length === 0 ? (
                    <div className={styles.empty}>{snapshot ? t("quickOpen.noResults") : t("sessionLibrary.loading")}</div>
                  ) : quickVirtual ? (
                    <div
                      data-testid="quick-open-virtual-canvas"
                      style={{ height: sessionRows.length * QUICK_ROW_HEIGHT, position: "relative" }}
                    >
                      <div style={{ position: "absolute", top: quickWindow.start * QUICK_ROW_HEIGHT, left: 0, right: 0 }}>
                        {quickSlice.map((row, offset) => renderSessionRow(row, quickWindow.start + offset))}
                      </div>
                    </div>
                  ) : (
                    quickSlice.map((row, index) => renderSessionRow(row, index))
                  )
                ) : filteredCommands.length === 0 ? (
                  <div className={styles.empty}>{t("palette.noResults")}</div>
                ) : (
                  Array.from(grouped.entries()).map(([category, commands]) => (
                    <div key={category} className={styles.group}>
                      <div className={styles.groupTitle}>{category}</div>
                      {commands.map(command => {
                        const index = filteredCommands.indexOf(command);
                        return (
                          <div
                            key={command.id}
                            role="option"
                            aria-selected={index === selectedIndex}
                            className={`${styles.item} liquid-interactive-row`}
                            data-current={index === selectedIndex}
                            onClick={() => handleSelectCommand(command)}
                            onMouseEnter={() => setSelectedIndex(index)}
                          >
                            <span className={styles.itemLabel}>{command.label}</span>
                            {command.shortcut && <span className={styles.itemShortcut}>{command.shortcut}</span>}
                          </div>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
