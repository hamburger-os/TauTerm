import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useSession } from "../../context/SessionContext";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import { useToast } from "../../context/ToastContext";
import { useStartupHealth } from "../../context/platform-context";
import ContextMenu, { type ContextMenuItem } from "../common/ContextMenu";
import type { ContextMenuState } from "../../hooks/useContextMenu";
import ConfirmDialog from "../common/ConfirmDialog";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import {
  LibraryNameDialog,
  LibraryDestinationDialog,
  LibraryTagsDialog,
  LibraryDeleteFolderDialog,
} from "./LibraryDialogs";
import { BatchConnectDialog, BatchEditDialog } from "./BatchDialogs";
import { ExportDialog, ImportPreviewDialog, TemplateManagerDialog } from "./LibraryPhase5Dialogs";
import {
  buildFolderStructure,
  isFolderOrDescendantOf,
  type LibrarySortMode,
  type LibraryFolderStructure,
} from "../../core/session-library-projection";
import {
  projectSessionRuntime,
  queryLibraryRows,
  sessionRuntimeProjectionKey,
  type SessionQueryFilters,
} from "../../core/session-library-query";
import type { LibraryRow } from "../../core/session-library-query";
import { summarizeLibrarySelection } from "../../core/session-library-selection";
import type { LibraryTagEditResult } from "../../core/session-library-batch";
import {
  DEFAULT_SESSION_LIBRARY_VIEW_MODE,
  SESSION_LIBRARY_VIEW_MODES,
  type ImportApplyResult,
  type ImportPreview,
  type TemplateRecord,
  type SessionLibraryViewMode,
} from "../../core/session-library";
import { pluginRegistry } from "../../core/plugin-registry";
import { getConnectionTypeLabel } from "../Layout/sessionPresentation";
import { formatAppError } from "../../utils/appError";
import { hasPotentialDragPayload, readDragPayload, writeDragPayload } from "../../core/session-dnd";
import {
  LEGACY_LIBRARY_NOTICE_ACK_KEY,
  LEGACY_LIBRARY_NOTICE_ID,
  shouldShowLegacyLibraryNotice,
  startupHealthMessageKey,
} from "../../core/startup-notices";
import styles from "./SessionLibrary.module.css";

interface SessionLibraryPanelProps {
  onEditAsset?: (assetId: string) => void;
  /** `folderId` is set for recursive folder deletion so the shared dialog also removes the folder tree. */
  onRequestDeleteAssets?: (assetIds: string[], folderId?: string) => void;
  onUseTemplate?: (template: TemplateRecord) => void;
}

const ROW_HEIGHT = 46;
const VIRTUAL_THRESHOLD = 160;
const OVERSCAN = 8;
const VIEW_MODE_STORAGE_KEY = "tauterm-session-library-view";
const SORT_MODE_STORAGE_KEY = "tauterm-session-library-sort";
const EMPTY_ID_LIST: string[] = [];

interface LibraryMenuState {
  x: number;
  y: number;
  visible: boolean;
  target:
    | { kind: "asset"; id: string }
    | { kind: "folder"; id: string; childCount: number }
    | { kind: "group"; groupKey: string; groupKind: "protocol" | "tag"; tagId: string | null; tagName: string | null; expanded: boolean }
    | null;
}

type LibraryDialogState =
  | { kind: "name"; intent: "new-folder" | "rename-folder" | "rename-asset" | "rename-tag"; targetId?: string; parentId?: string | null; initial: string }
  | { kind: "move-assets"; ids: string[]; initial: string }
  | { kind: "move-folder"; folderId: string; initial: string }
  | { kind: "tags"; ids: string[] }
  | { kind: "delete-folder"; folderId: string }
  | null;

type ConfirmState =
  | { kind: "delete-folder"; id: string; name: string }
  | { kind: "delete-tag"; id: string; name: string }
  | { kind: "delete-hidden"; ids: string[]; hiddenCount: number }
  | { kind: "reset-library" }
  | null;

function readStoredViewMode(): SessionLibraryViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (raw && (SESSION_LIBRARY_VIEW_MODES as readonly string[]).includes(raw)) {
      return raw as SessionLibraryViewMode;
    }
  } catch { /* storage unavailable */ }
  return DEFAULT_SESSION_LIBRARY_VIEW_MODE;
}

function readStoredSortMode(): LibrarySortMode {
  try {
    const raw = localStorage.getItem(SORT_MODE_STORAGE_KEY);
    if (raw === "natural" || raw === "recent" || raw === "name") return raw;
  } catch { /* storage unavailable */ }
  return "natural";
}

function escapeAttr(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function folderPathMap(folders: { id: string; name: string; parentId: string | null }[]): Map<string, string> {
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

export default function SessionLibraryPanel({ onEditAsset, onRequestDeleteAssets, onUseTemplate }: SessionLibraryPanelProps) {
  const { t } = useTranslation();
  const { state: sessionState } = useSession();
  const {
    status,
    snapshot,
    error,
    refresh,
    service,
    selectedAssetIds,
    selectAsset,
    setSelectedAssets,
    pruneSelectionToScope,
    clearSelection,
  } = useSessionLibrary();
  const { openAsset } = useSplitLayout();
  const { showToast } = useToast();
  const startupHealth = useStartupHealth();

  const [query, setQuery] = useState("");
  const [legacyNoticeAcknowledged, setLegacyNoticeAcknowledged] = useState<boolean | null>(null);
  const [legacyNoticeAckBusy, setLegacyNoticeAckBusy] = useState(false);
  const [viewMode, setViewMode] = useState<SessionLibraryViewMode>(readStoredViewMode);
  const [sortMode, setSortMode] = useState<LibrarySortMode>(readStoredSortMode);
  const [showFilters, setShowFilters] = useState(false);
  const [filterType, setFilterType] = useState("");
  const [filterTag, setFilterTag] = useState("");
  const [filterFolder, setFilterFolder] = useState("");
  const [filterFavorite, setFilterFavorite] = useState(false);
  const [filterStatus, setFilterStatus] = useState("");
  const [expandedFolderIds, setExpandedFolderIds] = useState<Set<string>>(() => new Set());
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<Set<string>>(() => new Set());
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [menu, setMenu] = useState<LibraryMenuState>({ x: 0, y: 0, visible: false, target: null });
  const [dialog, setDialog] = useState<LibraryDialogState>(null);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [batchEditIds, setBatchEditIds] = useState<string[] | null>(null);
  const [batchConnectIds, setBatchConnectIds] = useState<string[] | null>(null);
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [saveTemplateFor, setSaveTemplateFor] = useState<string | null>(null);
  const [saveTemplateBusy, setSaveTemplateBusy] = useState(false);
  const [importDialog, setImportDialog] = useState<{ path: string; preview: ImportPreview } | null>(null);
  const [importReviewing, setImportReviewing] = useState(false);
  const [importFileBusy, setImportFileBusy] = useState(false);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Shift-range anchoring is by visual row key, not asset id: tag view may emit the
  // same asset under several groups, so an asset id cannot identify the anchor row.
  const anchorRowKeyRef = useRef<string | null>(null);

  useEffect(() => {
    try { localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode); } catch { /* storage unavailable */ }
  }, [viewMode]);

  useEffect(() => {
    try { localStorage.setItem(SORT_MODE_STORAGE_KEY, sortMode); } catch { /* storage unavailable */ }
  }, [sortMode]);

  useEffect(() => {
    let cancelled = false;
    invoke<boolean | null>("get_config", { key: LEGACY_LIBRARY_NOTICE_ACK_KEY })
      .then(value => {
        if (!cancelled) setLegacyNoticeAcknowledged(value === true);
      })
      .catch(() => {
        // If the acknowledgment cannot be read, keep the notice visible rather than
        // silently pretending the user already dismissed it.
        if (!cancelled) setLegacyNoticeAcknowledged(false);
      });
    return () => { cancelled = true; };
  }, []);

  const handleDismissLegacyNotice = useCallback(async () => {
    setLegacyNoticeAckBusy(true);
    try {
      await invoke("set_config", { key: LEGACY_LIBRARY_NOTICE_ACK_KEY, value: true });
      setLegacyNoticeAcknowledged(true);
    } catch (cause) {
      showToast("error", t("sessionLibrary.legacyNoticeAckFailed", { error: formatAppError(cause) }));
    } finally {
      setLegacyNoticeAckBusy(false);
    }
  }, [showToast, t]);

  useEffect(() => {
    const element = listRef.current;
    if (!element) return;
    const update = () => setViewportHeight(element.clientHeight || 480);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Runtime projection for active counts and status filters (never persisted).
  // Keyed only by lifecycle-relevant tab fields so session-stats ticks do not
  // invalidate the catalog query/projection memo.
  const runtimeProjectionKey = useMemo(
    () => sessionRuntimeProjectionKey(sessionState.tabs),
    [sessionState.tabs],
  );
  const runtimeProjection = useMemo(
    () => projectSessionRuntime(sessionState.tabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runtimeProjectionKey],
  );
  const { activeBySavedId, statusBySavedId } = runtimeProjection;

  const filters = useMemo<SessionQueryFilters>(() => {
    const result: SessionQueryFilters = {};
    if (filterType) result.type = filterType;
    if (filterTag) result.tag = filterTag;
    if (filterFolder) result.folder = filterFolder;
    if (filterFavorite) result.favorite = true;
    if (filterStatus) result.status = filterStatus;
    return result;
  }, [filterType, filterTag, filterFolder, filterFavorite, filterStatus]);

  const result = useMemo(() => {
    if (!snapshot) return null;
    return queryLibraryRows(snapshot, {
      query,
      filters,
      activeBySavedId,
      statusBySavedId,
      expandedFolderIds,
      viewMode,
      sortMode,
      collapsedGroupKeys,
    });
  }, [snapshot, query, filters, activeBySavedId, statusBySavedId, expandedFolderIds, viewMode, sortMode, collapsedGroupKeys]);

  const rows = result?.rows ?? [];
  const summaryById = useMemo(() => new Map((snapshot?.sessions ?? []).map(session => [session.id, session])), [snapshot]);
  const tagById = useMemo(() => new Map((snapshot?.tags ?? []).map(tag => [tag.id, tag])), [snapshot]);
  const folderById = useMemo(() => new Map((snapshot?.folders ?? []).map(folder => [folder.id, folder])), [snapshot]);
  const folderStructure = useMemo<LibraryFolderStructure>(() => buildFolderStructure(snapshot ?? { folders: [], sessions: [] }), [snapshot]);
  const folderPaths = useMemo(() => folderPathMap(snapshot?.folders ?? []), [snapshot]);
  const visibleSessionRows = useMemo(() => rows.filter(row => row.type === "session"), [rows]);
  const visibleSessionIds = useMemo(() => visibleSessionRows.map(row => row.summary.id), [visibleSessionRows]);
  const scopeSessionIds = result?.visibleSessionIds ?? EMPTY_ID_LIST;
  const selectionSummary = useMemo(
    () => summarizeLibrarySelection(selectedAssetIds, scopeSessionIds, visibleSessionIds),
    [selectedAssetIds, scopeSessionIds, visibleSessionIds],
  );
  const effectiveSelectedIds = selectionSummary.effectiveIds;
  const effectiveSelectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);
  const hiddenSelectedIdSet = useMemo(() => new Set(selectionSummary.hiddenIds), [selectionSummary.hiddenIds]);
  const selectionCount = effectiveSelectedIds.length;
  const scopeSignature = useMemo(() => JSON.stringify(scopeSessionIds), [scopeSessionIds]);

  // Prune selection only when the active query/filter result set changes. Sort,
  // view mode, collapse and selection edits keep the same scope and retain selection.
  useEffect(() => {
    if (!snapshot || !result) return;
    pruneSelectionToScope(scopeSessionIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeSignature]);

  const requestDeleteSelected = useCallback((ids: string[], hiddenCount: number) => {
    if (ids.length === 0) return;
    if (hiddenCount > 0) {
      setConfirm({ kind: "delete-hidden", ids, hiddenCount });
      return;
    }
    onRequestDeleteAssets?.(ids);
  }, [onRequestDeleteAssets]);

  const typeOptions = useMemo(() => pluginRegistry.getByCapability("connection").map(plugin => ({
    id: plugin.manifest.id,
    label: getConnectionTypeLabel(plugin.manifest.id, t),
  })), [t]);

  const filterSignature = JSON.stringify({ query, filterType, filterTag, filterFolder, filterFavorite, filterStatus, viewMode, sortMode });

  // Reset focus/scroll when the filter/view changes; Tab from the search box then
  // lands on the first matching session row (roving tabindex).
  useEffect(() => {
    setFocusedRowKey(null);
    anchorRowKeyRef.current = null;
    setScrollTop(0);
    const element = listRef.current;
    if (element) element.scrollTop = 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterSignature]);

  const tabStopKey = useMemo(() => {
    if (focusedRowKey && rows.some(row => row.key === focusedRowKey)) return focusedRowKey;
    return rows.find(row => row.type === "session")?.key ?? rows[0]?.key ?? null;
  }, [focusedRowKey, rows]);

  const virtual = rows.length >= VIRTUAL_THRESHOLD;
  const start = virtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / ROW_HEIGHT));
  const end = virtual ? Math.min(rows.length, start + visibleCount + OVERSCAN * 2) : rows.length;
  const visibleRows = virtual ? rows.slice(start, end) : rows;

  const focusRow = useCallback((row: LibraryRow, index: number) => {
    setFocusedRowKey(row.key);
    const container = listRef.current;
    if (container) {
      const top = index * ROW_HEIGHT;
      const bottom = top + ROW_HEIGHT;
      if (top < container.scrollTop) container.scrollTop = top;
      else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
      setScrollTop(container.scrollTop);
    }
    window.setTimeout(() => {
      const element = listRef.current?.querySelector<HTMLElement>(`[data-row-key="${escapeAttr(row.key)}"]`);
      element?.focus({ preventScroll: true });
    }, 0);
  }, [virtual]);

  const toggleFolder = useCallback((folderId: string) => {
    setExpandedFolderIds(previous => {
      const next = new Set(previous);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((groupKey: string) => {
    setCollapsedGroupKeys(previous => {
      const next = new Set(previous);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const selectFolder = useCallback((folderId: string) => {
    setSelectedFolderId(folderId);
    clearSelection();
    anchorRowKeyRef.current = null;
  }, [clearSelection]);

  const selectSession = useCallback((row: Extract<LibraryRow, { type: "session" }>, options: { additive?: boolean; range?: boolean }) => {
    const targetId = row.summary.id;
    if (options.range && anchorRowKeyRef.current) {
      const anchorIndex = rows.findIndex(item => item.key === anchorRowKeyRef.current);
      const targetIndex = rows.findIndex(item => item.key === row.key);
      if (anchorIndex >= 0 && targetIndex >= 0) {
        const [from, to] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
        const next = options.additive ? new Set(effectiveSelectedIds) : new Set<string>();
        for (let index = from; index <= to; index += 1) {
          const spanRow = rows[index];
          if (spanRow.type === "session") next.add(spanRow.summary.id);
        }
        setSelectedAssets(next);
        setSelectedFolderId(null);
        return;
      }
    }
    if (options.additive) {
      const next = new Set(effectiveSelectedIds);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      setSelectedAssets(next);
      anchorRowKeyRef.current = row.key;
      setSelectedFolderId(null);
      return;
    }
    selectAsset(targetId);
    anchorRowKeyRef.current = row.key;
    setSelectedFolderId(null);
  }, [rows, effectiveSelectedIds, setSelectedAssets, selectAsset]);

  const openAssetRow = useCallback((assetId: string) => {
    void openAsset(assetId);
  }, [openAsset]);

  const handleSessionClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>, row: Extract<LibraryRow, { type: "session" }>) => {
    event.stopPropagation();
    setFocusedRowKey(row.key);
    selectSession(row, { additive: event.ctrlKey || event.metaKey, range: event.shiftKey });
  }, [selectSession]);

  const openMenuAt = useCallback((x: number, y: number, target: LibraryMenuState["target"]) => {
    setMenu({ x, y, visible: true, target });
  }, []);

  const openSessionMenu = useCallback((event: ReactMouseEvent, row: Extract<LibraryRow, { type: "session" }>) => {
    event.preventDefault();
    event.stopPropagation();
    const id = row.summary.id;
    if (!effectiveSelectedSet.has(id)) {
      selectAsset(id);
      anchorRowKeyRef.current = row.key;
      setSelectedFolderId(null);
    }
    openMenuAt(event.clientX, event.clientY, { kind: "asset", id });
  }, [effectiveSelectedSet, selectAsset, openMenuAt]);

  const openFolderMenu = useCallback((event: ReactMouseEvent, row: Extract<LibraryRow, { type: "folder" }>) => {
    event.preventDefault();
    event.stopPropagation();
    selectFolder(row.folder.id);
    openMenuAt(event.clientX, event.clientY, { kind: "folder", id: row.folder.id, childCount: row.childCount });
  }, [selectFolder, openMenuAt]);

  const openGroupMenu = useCallback((event: ReactMouseEvent, row: Extract<LibraryRow, { type: "group" }>) => {
    event.preventDefault();
    event.stopPropagation();
    openMenuAt(event.clientX, event.clientY, {
      kind: "group",
      groupKey: row.groupKey,
      groupKind: row.groupKind,
      tagId: row.tagId,
      tagName: row.tagName,
      expanded: row.expanded,
    });
  }, [openMenuAt]);

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    // Track scroll position even before virtualization turns on, so crossing the row
    // threshold renders the window at the real offset instead of a blank top window.
    setScrollTop(event.currentTarget.scrollTop);
  }, []);

  const handleSearchKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const first = rows.find(row => row.type === "session") ?? rows[0];
      if (first) {
        const index = rows.findIndex(row => row.key === first.key);
        focusRow(first, index);
        if (first.type === "session") selectSession(first, {});
      }
    } else if (event.key === "Enter") {
      const firstSession = rows.find(row => row.type === "session");
      if (firstSession && firstSession.type === "session") {
        event.preventDefault();
        openAssetRow(firstSession.summary.id);
      }
    }
  }, [rows, focusRow, selectSession, openAssetRow]);

  const handleListKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select")) return;
    const currentKey = tabStopKey;
    const currentIndex = rows.findIndex(row => row.key === currentKey);
    const currentRow = currentIndex >= 0 ? rows[currentIndex] : null;

    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      if (rows.length === 0) return;
      let nextIndex = currentIndex;
      if (event.key === "ArrowDown") nextIndex = Math.min(rows.length - 1, (currentIndex < 0 ? -1 : currentIndex) + 1);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, (currentIndex < 0 ? rows.length : currentIndex) - 1);
      else if (event.key === "Home") nextIndex = 0;
      else nextIndex = rows.length - 1;
      const nextRow = rows[nextIndex];
      if (!nextRow) return;
      focusRow(nextRow, nextIndex);
      if (nextRow.type === "session") selectSession(nextRow, {});
      else if (nextRow.type === "folder") selectFolder(nextRow.folder.id);
      return;
    }
    if (event.key === "ArrowRight" && currentRow) {
      if (currentRow.type === "folder" && !currentRow.expanded) { event.preventDefault(); toggleFolder(currentRow.folder.id); }
      else if (currentRow.type === "group" && !currentRow.expanded) { event.preventDefault(); toggleGroup(currentRow.groupKey); }
      return;
    }
    if (event.key === "ArrowLeft" && currentRow) {
      if (currentRow.type === "folder" && currentRow.expanded) { event.preventDefault(); toggleFolder(currentRow.folder.id); }
      else if (currentRow.type === "group" && currentRow.expanded) { event.preventDefault(); toggleGroup(currentRow.groupKey); }
      else if (currentRow.type === "session" && currentRow.depth > 0 && currentRow.summary.folderId) {
        event.preventDefault();
        toggleFolder(currentRow.summary.folderId);
      }
      return;
    }
    if (event.key === "Enter" && currentRow) {
      event.preventDefault();
      if (currentRow.type === "session") openAssetRow(currentRow.summary.id);
      else if (currentRow.type === "folder") toggleFolder(currentRow.folder.id);
      else toggleGroup(currentRow.groupKey);
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      if (currentRow?.type === "session") {
        selectSession(currentRow, { additive: event.ctrlKey || event.metaKey });
      } else if (currentRow?.type === "folder") {
        selectFolder(currentRow.folder.id);
      }
      return;
    }
    if (event.key === "F2" && currentRow) {
      event.preventDefault();
      if (currentRow.type === "session") {
        openEditNameDialog("rename-asset", currentRow.summary.id, currentRow.summary.name);
      } else if (currentRow.type === "folder") {
        openEditNameDialog("rename-folder", currentRow.folder.id, currentRow.folder.name);
      } else if (currentRow.groupKind === "tag" && currentRow.tagId && currentRow.tagName) {
        openEditNameDialog("rename-tag", currentRow.tagId, currentRow.tagName);
      }
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      if (selectionCount > 0) {
        event.preventDefault();
        requestDeleteSelected(effectiveSelectedIds, selectionSummary.hiddenCount);
      } else if (currentRow?.type === "session") {
        event.preventDefault();
        onRequestDeleteAssets?.([currentRow.summary.id]);
      } else if (currentRow?.type === "folder") {
        event.preventDefault();
        requestFolderDelete(currentRow);
      } else if (currentRow?.type === "group" && currentRow.groupKind === "tag" && currentRow.tagId && currentRow.tagName) {
        event.preventDefault();
        setConfirm({ kind: "delete-tag", id: currentRow.tagId, name: currentRow.tagName });
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === "a" || event.key === "A")) {
      event.preventDefault();
      setSelectedAssets(visibleSessionIds);
      anchorRowKeyRef.current = visibleSessionRows[0]?.key ?? null;
      setSelectedFolderId(null);
      return;
    }
    if (event.key === "Escape") {
      if (selectionCount > 0 || selectedFolderId) {
        event.preventDefault();
        clearSelection();
        setSelectedFolderId(null);
        anchorRowKeyRef.current = null;
      }
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (!currentRow) return;
      event.preventDefault();
      const rect = (event.target as HTMLElement).getBoundingClientRect();
      const x = rect.left;
      const y = rect.bottom;
      if (currentRow.type === "session") openMenuAt(x, y, { kind: "asset", id: currentRow.summary.id });
      else if (currentRow.type === "folder") openMenuAt(x, y, { kind: "folder", id: currentRow.folder.id, childCount: currentRow.childCount });
      else openMenuAt(x, y, { kind: "group", groupKey: currentRow.groupKey, groupKind: currentRow.groupKind, tagId: currentRow.tagId, tagName: currentRow.tagName, expanded: currentRow.expanded });
    }
  }, [tabStopKey, rows, visibleSessionIds, selectionCount, effectiveSelectedIds, selectionSummary.hiddenCount, selectedFolderId, focusRow, selectSession, selectFolder, toggleFolder, toggleGroup, openAssetRow, openMenuAt, setSelectedAssets, clearSelection, onRequestDeleteAssets, requestDeleteSelected]);

  // Dialogs / commands below are referenced by the key handler above; declare them
  // as hoisted function declarations inside the component? Instead we use refs/callbacks
  // defined before this point via function declarations in the component body.
  function openEditNameDialog(intent: "new-folder" | "rename-folder" | "rename-asset" | "rename-tag", targetId?: string, initial = "", parentId?: string | null) {
    setDialog({ kind: "name", intent, targetId, parentId, initial });
  }

  function requestFolderDelete(row: Extract<LibraryRow, { type: "folder" }>) {
    if (row.childCount === 0) {
      setConfirm({ kind: "delete-folder", id: row.folder.id, name: row.folder.name });
    } else {
      setDialog({ kind: "delete-folder", folderId: row.folder.id });
    }
  }

  function openFolderDeleteDialog(folderId: string, childCount: number) {
    const folder = folderById.get(folderId);
    if (!folder) return;
    if (childCount === 0) setConfirm({ kind: "delete-folder", id: folder.id, name: folder.name });
    else setDialog({ kind: "delete-folder", folderId: folder.id });
  }

  const selectedTargetIds = useCallback((targetId: string): string[] => {
    return effectiveSelectedSet.has(targetId) && effectiveSelectedIds.length > 0 ? effectiveSelectedIds : [targetId];
  }, [effectiveSelectedIds, effectiveSelectedSet]);

  const runAssetAction = useCallback(async (action: () => Promise<void>, failureKey: string) => {
    try {
      await action();
    } catch (cause) {
      showToast("error", t(failureKey, { error: formatAppError(cause) }));
    }
  }, [showToast, t]);

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    const target = menu.target;
    if (!target) return [];
    if (target.kind === "folder") {
      return [
        { id: "new_child_folder", label: t("sessionLibrary.createChildFolder"), icon: "plus" },
        { id: "rename_folder", label: t("sessionLibrary.rename"), icon: "edit" },
        { id: "move_folder", label: t("sessionLibrary.moveToFolder"), icon: "folder" },
        { id: "delete_folder", label: t("sessionLibrary.delete"), icon: "trash", danger: true },
      ];
    }
    if (target.kind === "group") {
      const items: ContextMenuItem[] = [
        { id: "toggle_group", label: target.expanded ? t("sessionLibrary.collapseGroup") : t("sessionLibrary.expandGroup"), icon: target.expanded ? "chevron-down" : "chevron-right" },
      ];
      if (target.groupKind === "tag" && target.tagId) {
        items.push({ id: "rename_tag", label: t("sessionLibrary.renameTagAction"), icon: "edit" });
        items.push({ id: "delete_tag", label: t("sessionLibrary.deleteTagAction"), icon: "trash", danger: true });
      }
      return items;
    }
    const asset = summaryById.get(target.id);
    if (!asset) return [];
    const ids = selectedTargetIds(target.id);
    const allFavorite = ids.every(id => summaryById.get(id)?.favorite === true);
    const items: ContextMenuItem[] = [
      { id: "open", label: t("sessionLibrary.open"), icon: "play" },
      { id: "new_instance", label: t("sessionLibrary.newInstance"), icon: "plus" },
      { id: "edit", label: t("sessionLibrary.edit"), icon: "edit" },
      { id: "duplicate", label: t("sessionLibrary.duplicate"), icon: "clipboard" },
      { id: "favorite", label: allFavorite ? t("sessionLibrary.unfavorite") : t("sessionLibrary.favorite"), icon: "check" },
      { id: "move", label: t("sessionLibrary.moveToFolder"), icon: "folder" },
      { id: "tags", label: t("sessionLibrary.tags"), icon: "tag" },
      { id: "save_template", label: t("templates.saveFromAsset"), icon: "download" },
      { id: "delete", label: t("sessionLibrary.delete"), icon: "trash", danger: true },
    ];
    return items;
  }, [menu.target, summaryById, selectedTargetIds, t]);

  const handleMenuSelect = useCallback(async (itemId: string) => {
    const target = menu.target;
    if (!target) return;
    if (target.kind === "folder") {
      const folder = folderById.get(target.id);
      if (!folder) return;
      switch (itemId) {
        case "new_child_folder": openEditNameDialog("new-folder", undefined, "", folder.id); break;
        case "rename_folder": openEditNameDialog("rename-folder", folder.id, folder.name); break;
        case "move_folder": setDialog({ kind: "move-folder", folderId: folder.id, initial: folder.parentId ?? "" }); break;
        case "delete_folder": openFolderDeleteDialog(folder.id, target.childCount); break;
        default: break;
      }
      return;
    }
    if (target.kind === "group") {
      if (itemId === "toggle_group") {
        toggleGroup(target.groupKey);
      } else if (itemId === "rename_tag" && target.tagId && target.tagName) {
        openEditNameDialog("rename-tag", target.tagId, target.tagName);
      } else if (itemId === "delete_tag" && target.tagId && target.tagName) {
        setConfirm({ kind: "delete-tag", id: target.tagId, name: target.tagName });
      }
      return;
    }
    const asset = summaryById.get(target.id);
    if (!asset) return;
    const ids = selectedTargetIds(target.id);
    switch (itemId) {
      case "open":
        void openAsset(asset.id);
        break;
      case "new_instance":
        void openAsset(asset.id, { newInstance: true });
        break;
      case "edit":
        onEditAsset?.(asset.id);
        break;
      case "duplicate":
        await runAssetAction(async () => {
          const created = await service.duplicate(asset.id, null);
          selectAsset(created.id);
        }, "sessionLibrary.duplicateFailed");
        break;
      case "favorite": {
        const next = !ids.every(id => summaryById.get(id)?.favorite === true);
        await runAssetAction(async () => {
          if (ids.length === 1) await service.setFavorite(ids[0], next);
          else await service.batchUpdate(ids, { favorite: next });
        }, "sessionLibrary.favoriteFailed");
        break;
      }
      case "move": {
        const folderIds = new Set(ids.map(id => summaryById.get(id)?.folderId ?? null));
        const initial = folderIds.size === 1 ? ([...folderIds][0] ?? "") : "";
        setDialog({ kind: "move-assets", ids, initial });
        break;
      }
      case "tags":
        setDialog({ kind: "tags", ids });
        break;
      case "save_template":
        setSaveTemplateFor(asset.id);
        break;
      case "delete":
        requestDeleteSelected(ids, ids.filter(id => hiddenSelectedIdSet.has(id)).length);
        break;
      default:
        break;
    }
  }, [menu.target, folderById, summaryById, selectedTargetIds, openAsset, onEditAsset, service, selectAsset, runAssetAction, toggleGroup, requestDeleteSelected, hiddenSelectedIdSet]);

  const closeMenu = useCallback(() => setMenu(previous => ({ ...previous, visible: false })), []);

  const handleMoveAssets = useCallback(async (value: string) => {
    if (!dialog || dialog.kind !== "move-assets") return;
    const folderId = value || null;
    setDialogBusy(true);
    try {
      if (dialog.ids.length === 1) await service.move(dialog.ids[0], folderId);
      else await service.batchUpdate(dialog.ids, { folderId });
      if (folderId) setExpandedFolderIds(previous => new Set(previous).add(folderId));
      setDialog(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.moveFailed", { error: formatAppError(cause) }));
    } finally {
      setDialogBusy(false);
    }
  }, [dialog, service, showToast, t]);

  const handleMoveFolder = useCallback(async (value: string) => {
    if (!dialog || dialog.kind !== "move-folder") return;
    setDialogBusy(true);
    try {
      await service.moveFolder(dialog.folderId, value || null);
      if (value) setExpandedFolderIds(previous => new Set(previous).add(value));
      setDialog(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.moveFailed", { error: formatAppError(cause) }));
    } finally {
      setDialogBusy(false);
    }
  }, [dialog, service, showToast, t]);

  const handleNameConfirm = useCallback(async (value: string) => {
    if (!dialog || dialog.kind !== "name") return;
    setDialogBusy(true);
    try {
      switch (dialog.intent) {
        case "new-folder": {
          const created = await service.createFolder(value, dialog.parentId ?? null);
          if (created.parentId) setExpandedFolderIds(previous => new Set(previous).add(created.parentId!));
          break;
        }
        case "rename-folder":
          if (dialog.targetId) await service.renameFolder(dialog.targetId, value);
          break;
        case "rename-asset":
          if (dialog.targetId) await service.rename(dialog.targetId, value);
          break;
        case "rename-tag":
          if (dialog.targetId) await service.renameTag(dialog.targetId, value);
          break;
        default:
          break;
      }
      setDialog(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.renameFailed", { error: formatAppError(cause) }));
    } finally {
      setDialogBusy(false);
    }
  }, [dialog, service, showToast, t]);

  const handleTagsConfirm = useCallback(async (result: LibraryTagEditResult) => {
    if (!dialog || dialog.kind !== "tags") return;
    const ids = dialog.ids;
    setDialogBusy(true);
    try {
      if (ids.length === 1) {
        const tagNames = result.tagNamesByAsset[ids[0]];
        if (tagNames) await service.setTags(ids[0], tagNames);
      } else if (result.patch.addTags || result.patch.removeTags) {
        // Multi-asset edits are one library transaction, never N setTags calls.
        await service.batchUpdate(ids, result.patch);
      }
      setDialog(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.tagsFailed", { error: formatAppError(cause) }));
    } finally {
      setDialogBusy(false);
    }
  }, [dialog, service, showToast, t]);

  const handleDeleteFolderConfirm = useCallback(async (recursive: boolean) => {
    if (!dialog || dialog.kind !== "delete-folder") return;
    const folderId = dialog.folderId;
    if (recursive) {
      // Recursive folder deletion must go through the same guard/confirmation as
      // deleting the affected assets one by one (D25/D39). Only an empty subtree
      // has no asset-confirmation state to collect.
      const assetIds = (snapshot?.sessions ?? [])
        .filter(session => session.folderId && isFolderOrDescendantOf(folderStructure, session.folderId, folderId))
        .map(session => session.id);
      if (assetIds.length > 0 && onRequestDeleteAssets) {
        setDialog(null);
        onRequestDeleteAssets(assetIds, folderId);
        return;
      }
    }
    setDialogBusy(true);
    try {
      await service.deleteFolder(folderId, recursive);
      setDialog(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.deleteFolderFailed", { error: formatAppError(cause) }));
    } finally {
      setDialogBusy(false);
    }
  }, [dialog, onRequestDeleteAssets, service, showToast, snapshot, folderStructure, t]);

  const handleConfirm = useCallback(async () => {
    if (!confirm) return;
    const current = confirm;
    setConfirm(null);
    if (current.kind === "delete-hidden") {
      onRequestDeleteAssets?.(current.ids);
      return;
    }
    if (current.kind === "reset-library") {
      try {
        const result = await service.resetLibrary();
        clearSelection();
        await refresh();
        showToast("success", t("sessionLibrary.resetSuccess", { path: result.backupPath }));
      } catch (cause) {
        showToast("error", t("sessionLibrary.resetFailed", { error: formatAppError(cause) }));
      }
      return;
    }
    try {
      if (current.kind === "delete-folder") await service.deleteFolder(current.id, false);
      else await service.deleteTag(current.id);
    } catch (cause) {
      const key = current.kind === "delete-folder" ? "sessionLibrary.deleteFolderFailed" : "sessionLibrary.tagsFailed";
      showToast("error", t(key, { error: formatAppError(cause) }));
    }
  }, [confirm, onRequestDeleteAssets, service, showToast, t, clearSelection, refresh]);

  const handleImportClick = useCallback(async () => {
    if (importFileBusy) return;
    setImportFileBusy(true);
    try {
      const picked = await openFileDialog({
        title: t("exchange.importChooseFile"),
        multiple: false,
        filters: [{ name: "TauTerm Session Library", extensions: ["json"] }],
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      const preview = await service.importPreview(path);
      setImportDialog({ path, preview });
    } catch (cause) {
      showToast("error", formatAppError(cause));
    } finally {
      setImportFileBusy(false);
    }
  }, [importFileBusy, service, showToast, t]);

  const handleImportRepreview = useCallback(async () => {
    if (!importDialog || importReviewing) return;
    setImportReviewing(true);
    try {
      const preview = await service.importPreview(importDialog.path);
      setImportDialog({ path: importDialog.path, preview });
    } catch (cause) {
      showToast("error", formatAppError(cause));
    } finally {
      setImportReviewing(false);
    }
  }, [importDialog, importReviewing, service, showToast]);

  const handleImportApplied = useCallback((_result: ImportApplyResult) => {
    void refresh();
    clearSelection();
  }, [refresh, clearSelection]);

  const handleSaveTemplateConfirm = useCallback(async (name: string) => {
    if (!saveTemplateFor || saveTemplateBusy) return;
    setSaveTemplateBusy(true);
    try {
      await service.saveTemplateFromSession(saveTemplateFor, name);
      showToast("success", t("templates.saved", { name }));
      setSaveTemplateFor(null);
    } catch (cause) {
      showToast("error", t("templates.saveFailed", { error: formatAppError(cause) }));
    } finally {
      setSaveTemplateBusy(false);
    }
  }, [saveTemplateFor, saveTemplateBusy, service, showToast, t]);

  const handleFavoriteSelected = useCallback(async () => {
    const ids = effectiveSelectedIds;
    if (ids.length === 0) return;
    const allFavorite = ids.every(id => summaryById.get(id)?.favorite === true);
    try {
      await service.batchUpdate(ids, { favorite: !allFavorite });
    } catch (cause) {
      showToast("error", t("sessionLibrary.favoriteFailed", { error: formatAppError(cause) }));
    }
  }, [effectiveSelectedIds, summaryById, service, showToast, t]);

  const handleSelectAllVisible = useCallback(() => {
    setSelectedAssets(visibleSessionIds);
    anchorRowKeyRef.current = visibleSessionRows[0]?.key ?? null;
    setSelectedFolderId(null);
  }, [visibleSessionIds, visibleSessionRows, setSelectedAssets]);

  const dialogNode = (() => {
    if (!dialog) return null;
    if (dialog.kind === "name") {
      const targetSummary = dialog.targetId ? summaryById.get(dialog.targetId) : undefined;
      const targetFolder = dialog.targetId ? folderById.get(dialog.targetId) : undefined;
      const targetTag = dialog.targetId ? tagById.get(dialog.targetId) : undefined;
      if (dialog.intent === "new-folder") {
        const parentId = dialog.parentId ?? null;
        const existingNames = (snapshot?.folders ?? []).filter(folder => (folder.parentId ?? null) === parentId).map(folder => folder.name);
        return (
          <LibraryNameDialog
            open
            title={t("sessionLibrary.newFolderTitle")}
            label={t("sessionLibrary.folderNameLabel")}
            confirmLabel={t("sessionLibrary.createAction")}
            initialValue={dialog.initial}
            existingNames={existingNames}
            duplicateMessage={t("sessionLibrary.duplicateFolderName")}
            busy={dialogBusy}
            onCancel={() => setDialog(null)}
            onConfirm={value => void handleNameConfirm(value)}
          />
        );
      }
      if (dialog.intent === "rename-folder" && targetFolder) {
        const existingNames = (snapshot?.folders ?? [])
          .filter(folder => folder.id !== targetFolder.id && (folder.parentId ?? null) === (targetFolder.parentId ?? null))
          .map(folder => folder.name);
        return (
          <LibraryNameDialog
            open
            title={t("sessionLibrary.renameFolderTitle")}
            label={t("sessionLibrary.folderNameLabel")}
            confirmLabel={t("sessionLibrary.saveAction")}
            initialValue={targetFolder.name}
            existingNames={existingNames}
            duplicateMessage={t("sessionLibrary.duplicateFolderName")}
            busy={dialogBusy}
            onCancel={() => setDialog(null)}
            onConfirm={value => void handleNameConfirm(value)}
          />
        );
      }
      if (dialog.intent === "rename-asset" && targetSummary) {
        return (
          <LibraryNameDialog
            open
            title={t("sessionLibrary.renameAssetTitle")}
            label={t("sessionLibrary.assetNameLabel")}
            confirmLabel={t("sessionLibrary.saveAction")}
            initialValue={targetSummary.name}
            busy={dialogBusy}
            onCancel={() => setDialog(null)}
            onConfirm={value => void handleNameConfirm(value)}
          />
        );
      }
      if (dialog.intent === "rename-tag" && targetTag) {
        const existingNames = (snapshot?.tags ?? []).filter(tag => tag.id !== targetTag.id).map(tag => tag.name);
        return (
          <LibraryNameDialog
            open
            title={t("sessionLibrary.renameTagTitle")}
            label={t("sessionLibrary.tagNameLabel")}
            confirmLabel={t("sessionLibrary.saveAction")}
            initialValue={targetTag.name}
            existingNames={existingNames}
            duplicateMessage={t("sessionLibrary.duplicateTagName")}
            busy={dialogBusy}
            onCancel={() => setDialog(null)}
            onConfirm={value => void handleNameConfirm(value)}
          />
        );
      }
      return null;
    }
    if (dialog.kind === "move-assets") {
      const options = [
        { value: "", label: t("sessionLibrary.moveToRoot") },
        ...(snapshot?.folders ?? []).map(folder => ({ value: folder.id, label: folderPaths.get(folder.id) ?? folder.name })),
      ];
      return (
        <LibraryDestinationDialog
          open
          title={t("sessionLibrary.moveToFolderTitle")}
          label={t("sessionLibrary.moveToFolderTitle")}
          options={options}
          initialValue={dialog.initial}
          busy={dialogBusy}
          onCancel={() => setDialog(null)}
          onConfirm={value => void handleMoveAssets(value)}
        />
      );
    }
    if (dialog.kind === "move-folder") {
      const options = [
        { value: "", label: t("sessionLibrary.moveToRoot") },
        ...(snapshot?.folders ?? [])
          .filter(folder => !isFolderOrDescendantOf(folderStructure, folder.id, dialog.folderId))
          .map(folder => ({ value: folder.id, label: folderPaths.get(folder.id) ?? folder.name })),
      ];
      return (
        <LibraryDestinationDialog
          open
          title={t("sessionLibrary.moveFolderTitle")}
          label={t("sessionLibrary.moveFolderLabel")}
          options={options}
          initialValue={dialog.initial}
          busy={dialogBusy}
          onCancel={() => setDialog(null)}
          onConfirm={value => void handleMoveFolder(value)}
        />
      );
    }
    if (dialog.kind === "tags") {
      const tagNames = new Map((snapshot?.tags ?? []).map(tag => [tag.id, tag.name]));
      const initialTagNamesByAsset: Record<string, string[]> = {};
      for (const id of dialog.ids) {
        const summary = summaryById.get(id);
        initialTagNamesByAsset[id] = (summary?.tagIds ?? []).map(tagId => tagNames.get(tagId)).filter((name): name is string => Boolean(name));
      }
      return (
        <LibraryTagsDialog
          open
          count={dialog.ids.length}
          tags={snapshot?.tags ?? []}
          initialTagNamesByAsset={initialTagNamesByAsset}
          busy={dialogBusy}
          onCancel={() => setDialog(null)}
          onConfirm={result => void handleTagsConfirm(result)}
          createTag={name => service.createTag(name)}
        />
      );
    }
    if (dialog.kind === "delete-folder") {
      const folder = folderById.get(dialog.folderId) ?? null;
      return (
        <LibraryDeleteFolderDialog
          open
          folder={folder}
          busy={dialogBusy}
          onCancel={() => setDialog(null)}
          onConfirm={recursive => void handleDeleteFolderConfirm(recursive)}
        />
      );
    }
    return null;
  })();

  const handleAssetDragStart = useCallback((event: ReactDragEvent<HTMLButtonElement>, row: Extract<LibraryRow, { type: "session" }>) => {
    const ids = effectiveSelectedSet.has(row.summary.id) ? effectiveSelectedIds : [row.summary.id];
    if (ids.length === 0) return;
    event.dataTransfer.effectAllowed = "copyMove";
    writeDragPayload(event.dataTransfer, { kind: "assets", ids });
  }, [effectiveSelectedIds, effectiveSelectedSet]);

  const handleFolderDragStart = useCallback((event: ReactDragEvent<HTMLButtonElement>, folderId: string) => {
    event.dataTransfer.effectAllowed = "move";
    writeDragPayload(event.dataTransfer, { kind: "folder", folderId });
  }, []);

  const moveAssetsToFolder = useCallback(async (ids: string[], folderId: string) => {
    try {
      if (ids.length === 1) await service.move(ids[0], folderId);
      else await service.batchUpdate(ids, { folderId });
      setExpandedFolderIds(previous => new Set(previous).add(folderId));
      showToast("success", t("dnd.movedToFolder", { count: ids.length }));
    } catch (cause) {
      showToast("error", t("dnd.moveFailedDetail", { error: formatAppError(cause) }));
      void refresh();
    }
  }, [service, showToast, t, refresh]);

  const moveFolderToFolder = useCallback(async (folderId: string, targetFolderId: string) => {
    if (folderId === targetFolderId) return;
    if (isFolderOrDescendantOf(folderStructure, targetFolderId, folderId)) {
      showToast("error", t("sessionLibrary.cannotMoveIntoSelf"));
      return;
    }
    try {
      await service.moveFolder(folderId, targetFolderId);
      setExpandedFolderIds(previous => new Set(previous).add(targetFolderId));
      showToast("success", t("dnd.folderMoved"));
    } catch (cause) {
      showToast("error", t("dnd.moveFailedDetail", { error: formatAppError(cause) }));
      void refresh();
    }
  }, [folderStructure, service, showToast, t, refresh]);

  const acceptRowDragOver = useCallback((event: ReactDragEvent<HTMLElement>, key: string) => {
    if (!hasPotentialDragPayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    if (dragOverKey !== key) setDragOverKey(key);
  }, [dragOverKey]);

  const dropAssetsToFolder = useCallback(async (event: ReactDragEvent<HTMLElement>, targetFolderId: string) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverKey(null);
    const payload = readDragPayload(event.dataTransfer);
    if (!payload) return;
    if (payload.kind === "assets") await moveAssetsToFolder(payload.ids, targetFolderId);
    else if (payload.kind === "folder") await moveFolderToFolder(payload.folderId, targetFolderId);
  }, [moveAssetsToFolder, moveFolderToFolder]);

  const dropAssetsOnTag = useCallback(async (event: ReactDragEvent<HTMLElement>, tagName: string) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverKey(null);
    const payload = readDragPayload(event.dataTransfer);
    if (!payload || payload.kind !== "assets") return;
    try {
      await service.batchUpdate(payload.ids, { addTags: [tagName] });
      showToast("success", t("dnd.tagged", { count: payload.ids.length, tag: tagName }));
    } catch (cause) {
      showToast("error", t("sessionLibrary.tagsFailed", { error: formatAppError(cause) }));
    }
  }, [service, showToast, t]);

  const dropAssetsOnFavorite = useCallback(async (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOverKey(null);
    const payload = readDragPayload(event.dataTransfer);
    if (!payload || payload.kind !== "assets") return;
    try {
      await service.batchUpdate(payload.ids, { favorite: true });
      showToast("success", t("dnd.favorited", { count: payload.ids.length }));
    } catch (cause) {
      showToast("error", t("sessionLibrary.favoriteFailed", { error: formatAppError(cause) }));
    }
  }, [service, showToast, t]);

  const renderRow = (row: LibraryRow, index: number) => {
    if (row.type === "folder") {
      return (
        <div key={row.key} className={styles.row} style={{ height: ROW_HEIGHT }} data-library-row="folder">
          <button
            type="button"
            className={styles.disclosure}
            tabIndex={-1}
            aria-expanded={row.expanded}
            aria-label={t(row.expanded ? "sessionLibrary.collapseSection" : "sessionLibrary.expandSection", { name: row.folder.name })}
            onClick={event => { event.stopPropagation(); toggleFolder(row.folder.id); }}
          >
            <Icon name={row.expanded ? "chevron-down" : "chevron-right"} size="xs" />
          </button>
          <button
            type="button"
            data-row-key={row.key}
            data-row-index={index}
            tabIndex={row.key === tabStopKey ? 0 : -1}
            className={`${styles.rowButton} ${styles.folderButton} ${selectedFolderId === row.folder.id ? styles.rowSelected : ""} ${dragOverKey === `folder:${row.folder.id}` ? styles.rowDropTarget : ""} liquid-interactive-row`}
            style={{ paddingInlineStart: 4 + row.depth * 14 }}
            data-current={selectedFolderId === row.folder.id ? "true" : undefined}
            data-drop-folder={row.folder.id}
            aria-pressed={selectedFolderId === row.folder.id}
            draggable
            onDragStart={event => handleFolderDragStart(event, row.folder.id)}
            onDragEnd={() => setDragOverKey(null)}
            onDragOver={event => acceptRowDragOver(event, `folder:${row.folder.id}`)}
            onDragLeave={event => {
              if (dragOverKey === `folder:${row.folder.id}` && !event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOverKey(null);
            }}
            onDrop={event => { void dropAssetsToFolder(event, row.folder.id); }}
            onFocus={() => setFocusedRowKey(row.key)}
            onClick={() => selectFolder(row.folder.id)}
            onDoubleClick={() => toggleFolder(row.folder.id)}
            onContextMenu={event => openFolderMenu(event, row)}
          >
            <Icon name="folder" size="sm" />
            <span className={styles.rowName}>{row.folder.name}</span>
            <span className={styles.countBadge}>{row.assetCount}</span>
          </button>
        </div>
      );
    }
    if (row.type === "group") {
      const label = row.groupKind === "protocol"
        ? (row.pluginId ? getConnectionTypeLabel(row.pluginId, t) : row.groupKey)
        : (row.tagName ?? t("sessionLibrary.untagged"));
      return (
        <div key={row.key} className={styles.row} style={{ height: ROW_HEIGHT }} data-library-row="group">
          <button
            type="button"
            className={styles.disclosure}
            tabIndex={-1}
            aria-expanded={row.expanded}
            aria-label={t(row.expanded ? "sessionLibrary.collapseSection" : "sessionLibrary.expandSection", { name: label })}
            onClick={event => { event.stopPropagation(); toggleGroup(row.groupKey); }}
          >
            <Icon name={row.expanded ? "chevron-down" : "chevron-right"} size="xs" />
          </button>
          <button
            type="button"
            data-row-key={row.key}
            data-row-index={index}
            data-testid="library-group-row"
            tabIndex={row.key === tabStopKey ? 0 : -1}
            className={`${styles.rowButton} ${styles.groupButton} ${dragOverKey === `group:${row.groupKey}` ? styles.rowDropTarget : ""} liquid-interactive-row`}
            aria-expanded={row.expanded}
            onFocus={() => setFocusedRowKey(row.key)}
            onClick={() => toggleGroup(row.groupKey)}
            onContextMenu={event => openGroupMenu(event, row)}
            onDragOver={row.tagName ? event => acceptRowDragOver(event, `group:${row.groupKey}`) : undefined}
            onDragLeave={row.tagName ? event => {
              if (dragOverKey === `group:${row.groupKey}` && !event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOverKey(null);
            } : undefined}
            onDrop={row.tagName ? event => { void dropAssetsOnTag(event, row.tagName!); } : undefined}
          >
            <span className={styles.rowName}>{label}</span>
            <span className={styles.countBadge}>{row.sessionCount}</span>
          </button>
        </div>
      );
    }
    const selected = effectiveSelectedSet.has(row.summary.id);
    const activeCount = row.activeCount;
    return (
      <div key={row.key} className={styles.row} style={{ height: ROW_HEIGHT }} data-library-row="session">
        <button
          type="button"
          data-testid="session-entry"
          data-session-name={row.summary.name}
          data-asset-id={row.summary.id}
          data-row-key={row.key}
          data-row-index={index}
          tabIndex={row.key === tabStopKey ? 0 : -1}
          aria-pressed={selected}
          data-current={selected ? "true" : undefined}
          className={`${styles.rowButton} ${styles.sessionButton} ${selected ? styles.rowSelected : ""} liquid-interactive-row`}
          style={{ paddingInlineStart: 10 + row.depth * 14 }}
          title={[row.summary.name, row.summary.endpoint, getConnectionTypeLabel(row.summary.pluginId, t)].filter(Boolean).join("\n")}
            aria-description={[row.summary.endpoint, getConnectionTypeLabel(row.summary.pluginId, t)].filter(Boolean).join(" · ")}
            draggable
            onDragStart={event => handleAssetDragStart(event, row)}
            onDragEnd={() => setDragOverKey(null)}
            onFocus={() => setFocusedRowKey(row.key)}
          onClick={event => handleSessionClick(event, row)}
          onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); openAssetRow(row.summary.id); }}
          onContextMenu={event => openSessionMenu(event, row)}
        >
          <span className={styles.sessionText}>
            <span className={styles.sessionNameLine}>
              <span className={styles.rowName}>{row.summary.name}</span>
              {row.summary.favorite && <span className={styles.favoriteMark} aria-label={t("sessionLibrary.favorite")}>★</span>}
              {activeCount > 0 && (
                <span className={styles.activeBadge} title={t("sessionLibrary.activeInstances", { count: activeCount })} aria-label={t("sessionLibrary.activeInstances", { count: activeCount })}>
                  {activeCount}
                </span>
              )}
            </span>
            <span className={styles.rowSubtitle}>{row.summary.endpoint}</span>
          </span>
        </button>
      </div>
    );
  };

  const filtering = result?.filtering ?? false;
  const hasExplicitFilters = Boolean(filterType || filterTag || filterFolder || filterFavorite || filterStatus);
  const activeFilterCount = (filterType ? 1 : 0) + (filterTag ? 1 : 0) + (filterFolder ? 1 : 0) + (filterFavorite ? 1 : 0) + (filterStatus ? 1 : 0);
  const showLegacyNotice = legacyNoticeAcknowledged === false
    && shouldShowLegacyLibraryNotice(startupHealth, false);
  const legacyNoticeBody = t(startupHealthMessageKey(LEGACY_LIBRARY_NOTICE_ID), {
    defaultValue: t("startupHealth.unknown"),
  });

  return (
    <div className={styles.panel} data-testid="session-library-panel">
      {showLegacyNotice && (
        <aside
          className={styles.legacyNotice}
          data-testid="library-legacy-notice"
          aria-label={t("sessionLibrary.legacyNoticeTitle")}
        >
          <div className={styles.legacyNoticeHeader}>
            <Icon name="info" size="sm" className={styles.legacyNoticeIcon} aria-hidden="true" />
            <strong className={styles.legacyNoticeTitle}>{t("sessionLibrary.legacyNoticeTitle")}</strong>
          </div>
          <p className={styles.legacyNoticeText}>{legacyNoticeBody}</p>
          <div className={styles.legacyNoticeActions}>
            <GlassButton
              type="button"
              size="sm"
              variant="ghost"
              disabled={legacyNoticeAckBusy}
              data-testid="library-legacy-notice-dismiss"
              aria-label={t("sessionLibrary.legacyNoticeDismissAria")}
              onClick={() => { void handleDismissLegacyNotice(); }}
            >
              {t("sessionLibrary.legacyNoticeDismiss")}
            </GlassButton>
          </div>
        </aside>
      )}
      {status === "error" && (
        <div className={styles.errorBanner} role="alert">
          <span>{t("sessionLibrary.loadFailed", { error: error ?? "" })}</span>
          <GlassButton type="button" size="sm" onClick={() => void refresh()}>
            {t("sessionLibrary.retry")}
          </GlassButton>
          <GlassButton
            type="button"
            size="sm"
            variant="danger"
            data-testid="library-reset-open"
            onClick={() => setConfirm({ kind: "reset-library" })}
          >
            {t("sessionLibrary.resetAction")}
          </GlassButton>
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.searchRow}>
          <input
            data-testid="session-library-search"
            className={`${styles.searchInput} liquid-glass-input`}
            type="search"
            value={query}
            placeholder={t("sessionLibrary.searchPlaceholder")}
            aria-label={t("sessionLibrary.searchPlaceholder")}
            title={t("sessionLibrary.searchHint")}
            spellCheck={false}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          <button
            type="button"
            data-testid="new-folder-button"
            className={`${styles.iconButton} liquid-glass-button`}
            title={t("sessionLibrary.newFolder")}
            aria-label={t("sessionLibrary.newFolder")}
            onClick={() => openEditNameDialog("new-folder", undefined, "", null)}
          >
            <Icon name="folder" size="sm" />
            <span className={styles.iconButtonPlus} aria-hidden="true">+</span>
          </button>
        </div>
        <div className={styles.controlsRow}>
          <select
            data-testid="library-view-mode"
            className={`${styles.viewSelect} liquid-glass-input liquid-glass-select`}
            aria-label={t("sessionLibrary.viewModeLabel")}
            title={t("sessionLibrary.viewModeLabel")}
            value={viewMode}
            onChange={event => setViewMode(event.target.value as SessionLibraryViewMode)}
          >
            <option value="folders">{t("sessionLibrary.viewFolders")}</option>
            <option value="protocol">{t("sessionLibrary.viewProtocol")}</option>
            <option value="tag">{t("sessionLibrary.viewTag")}</option>
            <option value="flat">{t("sessionLibrary.viewFlat")}</option>
          </select>
          <select
            data-testid="library-sort-mode"
            className={`${styles.sortSelect} liquid-glass-input liquid-glass-select`}
            aria-label={t("sessionLibrary.sortLabel")}
            title={t("sessionLibrary.sortLabel")}
            value={sortMode}
            onChange={event => setSortMode(event.target.value as LibrarySortMode)}
          >
            <option value="natural">{t("sessionLibrary.sortNatural")}</option>
            <option value="recent">{t("sessionLibrary.sortRecent")}</option>
            <option value="name">{t("sessionLibrary.sortName")}</option>
          </select>
          <button
            type="button"
            data-testid="library-filters-toggle"
            className={`${styles.filterToggle} liquid-glass-button ${showFilters ? "liquid-theme-selected" : ""}`}
            aria-expanded={showFilters}
            onClick={() => setShowFilters(previous => !previous)}
          >
            {t("sessionLibrary.filters")}
            {activeFilterCount > 0 && <span className={styles.filterCount}>{activeFilterCount}</span>}
          </button>
        </div>
        <div className={styles.libraryActionsRow} data-testid="library-actions-row">
          <button
            type="button"
            data-testid="library-templates-button"
            className={`${styles.libraryActionButton} liquid-glass-button`}
            onClick={() => setTemplateManagerOpen(true)}
            title={t("templates.openManager")}
          >
            {t("sessionLibrary.templateAction")}
          </button>
          <button
            type="button"
            data-testid="library-export-button"
            className={`${styles.libraryActionButton} liquid-glass-button`}
            onClick={() => setExportOpen(true)}
            title={t("exchange.exportAction")}
          >
            {t("sessionLibrary.exportAction")}
          </button>
          <button
            type="button"
            data-testid="library-import-button"
            className={`${styles.libraryActionButton} liquid-glass-button`}
            onClick={() => void handleImportClick()}
            disabled={importFileBusy}
            title={t("exchange.importAction")}
          >
            {importFileBusy ? t("templates.loading") : t("sessionLibrary.importAction")}
          </button>
        </div>
        {showFilters && (
          <div className={styles.filterPanel}>
            <label className={styles.filterField}>
              <span>{t("sessionLibrary.filterType")}</span>
              <select
                data-testid="library-filter-type"
                className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                value={filterType}
                onChange={event => setFilterType(event.target.value)}
              >
                <option value="">{t("sessionLibrary.allTypes")}</option>
                {typeOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
            <label className={styles.filterField}>
              <span>{t("sessionLibrary.filterTag")}</span>
              <select
                data-testid="library-filter-tag"
                className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                value={filterTag}
                onChange={event => setFilterTag(event.target.value)}
              >
                <option value="">{t("sessionLibrary.allTags")}</option>
                {(snapshot?.tags ?? []).map(tag => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
              </select>
            </label>
            <label className={styles.filterField}>
              <span>{t("sessionLibrary.filterFolder")}</span>
              <select
                data-testid="library-filter-folder"
                className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                value={filterFolder}
                onChange={event => setFilterFolder(event.target.value)}
              >
                <option value="">{t("sessionLibrary.allFolders")}</option>
                {(snapshot?.folders ?? []).map(folder => (
                  <option key={folder.id} value={folder.id}>{folderPaths.get(folder.id) ?? folder.name}</option>
                ))}
              </select>
            </label>
            <label className={styles.checkboxRow}>
              <input
                data-testid="library-filter-favorite"
                type="checkbox"
                checked={filterFavorite}
                onChange={event => setFilterFavorite(event.target.checked)}
              />
              <span>{t("sessionLibrary.filterFavorite")}</span>
            </label>
            <div
              className={`${styles.dropZone} ${dragOverKey === "favorite" ? styles.rowDropTarget : ""}`}
              data-testid="library-drop-favorite"
              onDragOver={event => acceptRowDragOver(event, "favorite")}
              onDragLeave={event => {
                if (dragOverKey === "favorite" && !event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOverKey(null);
              }}
              onDrop={event => { void dropAssetsOnFavorite(event); }}
            >
              {t("dnd.dropToFavorite")}
            </div>
            <label className={styles.filterField}>
              <span>{t("sessionLibrary.filterStatus")}</span>
              <select
                data-testid="library-filter-status"
                className={`${styles.filterSelect} liquid-glass-input liquid-glass-select`}
                value={filterStatus}
                onChange={event => setFilterStatus(event.target.value)}
              >
                <option value="">{t("sessionLibrary.allStatuses")}</option>
                <option value="active">{t("sessionLibrary.statusActive")}</option>
                <option value="connecting">{t("sessionLibrary.statusConnecting")}</option>
                <option value="idle">{t("sessionLibrary.statusIdle")}</option>
              </select>
            </label>
            <div className={styles.filterActions}>
              <GlassButton type="button" size="sm" variant="ghost" data-testid="library-clear-filters" onClick={() => {
                setFilterType(""); setFilterTag(""); setFilterFolder(""); setFilterFavorite(false); setFilterStatus("");
              }} disabled={!hasExplicitFilters}>
                {t("sessionLibrary.clearFilters")}
              </GlassButton>
            </div>
          </div>
        )}
      </div>

      <div
        ref={listRef}
        data-testid="library-rows"
        className={styles.list}
        aria-label={t("sessionLibrary.libraryTitle")}
        onScroll={handleScroll}
        onKeyDown={handleListKeyDown}
      >
        {status === "loading" && !snapshot ? (
          <div className={styles.empty}>{t("sessionLibrary.loading")}</div>
        ) : status === "error" && !snapshot ? (
          <div className={styles.empty}>{t("sessionLibrary.loadFailed", { error: error ?? "" })}</div>
        ) : rows.length === 0 ? (
          <div className={styles.empty}>
            {filtering || hasExplicitFilters || query.trim() ? t("sessionLibrary.noResults") : t("sessionLibrary.emptyLibrary")}
            {(filtering || hasExplicitFilters) && <div className={styles.emptyHint}>{t("sessionLibrary.noResultsHint")}</div>}
          </div>
        ) : (
          <div className={styles.rowsCanvas} style={virtual ? { height: rows.length * ROW_HEIGHT, position: "relative" } : undefined}>
            {virtual ? (
              <div style={{ position: "absolute", top: start * ROW_HEIGHT, left: 0, right: 0 }}>
                {visibleRows.map((row, offset) => renderRow(row, start + offset))}
              </div>
            ) : (
              visibleRows.map((row, index) => renderRow(row, index))
            )}
          </div>
        )}
      </div>

      {selectionCount > 0 && (
        <div className={styles.selectionBar} data-testid="library-selection-bar" role="status">
          <div className={styles.selectionHead}>
            <span className={styles.selectionCount}>
              {t("sessionLibrary.selectedCount", { count: selectionCount })}
              {selectionSummary.hiddenCount > 0 && (
                <span className={styles.selectionHidden} data-testid="selection-hidden-count">
                  {" · "}{t("sessionLibrary.selectedHiddenCount", { count: selectionSummary.hiddenCount })}
                </span>
              )}
            </span>
            <button
              type="button"
              className={styles.selectionButton}
              data-testid="selection-clear"
              title={t("sessionLibrary.clearSelection")}
              aria-label={t("sessionLibrary.clearSelection")}
              onClick={clearSelection}
            >
              <Icon name="close" size="xs" />
            </button>
          </div>
          <div className={styles.selectionActions}>
            <button type="button" className={styles.selectionButton} data-testid="selection-select-all" onClick={handleSelectAllVisible} disabled={!selectionSummary.canSelectAllRendered || selectionSummary.allRenderedSelected}>
              {t("batch.selectAllVisible")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-connect" onClick={() => setBatchConnectIds(effectiveSelectedIds)}>
              {t("batch.connectAction")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-edit" onClick={() => setBatchEditIds(effectiveSelectedIds)}>
              {t("batch.editAction")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-favorite" onClick={() => void handleFavoriteSelected()}>
              {effectiveSelectedIds.every(id => summaryById.get(id)?.favorite === true) ? t("sessionLibrary.unfavorite") : t("sessionLibrary.favorite")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-move" onClick={() => {
              const folderIds = new Set(effectiveSelectedIds.map(id => summaryById.get(id)?.folderId ?? null));
              setDialog({ kind: "move-assets", ids: effectiveSelectedIds, initial: folderIds.size === 1 ? ([...folderIds][0] ?? "") : "" });
            }}>
              {t("sessionLibrary.moveToFolder")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-tags" onClick={() => setDialog({ kind: "tags", ids: effectiveSelectedIds })}>
              {t("sessionLibrary.tags")}
            </button>
            <button type="button" className={styles.selectionButton} data-testid="selection-delete" onClick={() => requestDeleteSelected(effectiveSelectedIds, selectionSummary.hiddenCount)}>
              {t("sessionLibrary.delete")}
            </button>
          </div>
        </div>
      )}

      <ContextMenu
        state={{ x: menu.x, y: menu.y, visible: menu.visible, session: null, extension: null } as ContextMenuState}
        items={menuItems}
        onSelect={(itemId) => { void handleMenuSelect(itemId); }}
        onClose={closeMenu}
      />

      {dialogNode}

      <BatchEditDialog
        open={batchEditIds !== null}
        assetIds={batchEditIds ?? EMPTY_ID_LIST}
        onClose={() => setBatchEditIds(null)}
        onDone={clearSelection}
      />
      <BatchConnectDialog
        open={batchConnectIds !== null}
        assetIds={batchConnectIds ?? EMPTY_ID_LIST}
        onClose={() => setBatchConnectIds(null)}
      />
      <TemplateManagerDialog
        open={templateManagerOpen}
        onClose={() => setTemplateManagerOpen(false)}
        onUseTemplate={template => onUseTemplate?.(template)}
      />
      <ExportDialog
        open={exportOpen}
        selectedIds={effectiveSelectedIds}
        selectedFolderId={selectedFolderId}
        onClose={() => setExportOpen(false)}
      />
      {importDialog && (
        <ImportPreviewDialog
          open
          path={importDialog.path}
          preview={importDialog.preview}
          reviewing={importReviewing}
          onClose={() => setImportDialog(null)}
          onApplied={handleImportApplied}
          onRepreview={() => void handleImportRepreview()}
        />
      )}
      <LibraryNameDialog
        open={saveTemplateFor !== null}
        title={t("templates.saveTitle")}
        label={t("templates.nameLabel")}
        confirmLabel={t("templates.saveAction")}
        initialValue={saveTemplateFor ? `${summaryById.get(saveTemplateFor)?.name ?? ""}` : ""}
        busy={saveTemplateBusy}
        onCancel={() => { if (!saveTemplateBusy) setSaveTemplateFor(null); }}
        onConfirm={value => void handleSaveTemplateConfirm(value)}
      />

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.kind === "delete-tag"
          ? t("sessionLibrary.deleteTagTitle")
          : confirm?.kind === "delete-hidden"
            ? t("sessionLibrary.deleteHiddenTitle")
            : confirm?.kind === "reset-library"
              ? t("sessionLibrary.resetTitle")
              : t("sessionLibrary.deleteFolderTitle")}
        message={confirm?.kind === "delete-tag"
          ? t("sessionLibrary.deleteTagMessage", { name: confirm.name })
          : confirm?.kind === "delete-hidden"
            ? t("sessionLibrary.deleteHiddenMessage", { count: confirm.ids.length, hidden: confirm.hiddenCount })
            : confirm?.kind === "reset-library"
              ? t("sessionLibrary.resetMessage")
              : confirm ? t("sessionLibrary.deleteFolderEmptyMessage", { name: confirm.name }) : ""}
        intent="danger"
        size="compact"
        onConfirm={() => { void handleConfirm(); }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
