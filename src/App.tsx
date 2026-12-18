import React, { useState, useCallback, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";               // 窗口状态（最大化/还原追踪）
import { AnimatePresence, motion } from "framer-motion";
import AppShell from "./components/Layout/AppShell";
import SpectrumAmbientBackground from "./components/Layout/SpectrumAmbientBackground";
import Toolbar from "./components/Layout/Toolbar";
import SessionSidebar from "./components/Layout/SessionSidebar";
import StatusBar from "./components/Layout/StatusBar";
import ResizeHandle from "./components/Layout/ResizeHandle";
import TabContentDispatcher from "./components/TabContentDispatcher";
import SendBar from "./components/SendBar/SendBar";
import { useSendBarLayout } from "./components/SendBar/useSendBarLayout";
import {
  ASSET_PERSISTENCE_ERROR_EVENT,
  type AssetPersistenceErrorDetail,
} from "./components/SendBar/assetStore";
import type { ProtocolType } from "./types/transfer";
import { useUpdater } from "./hooks/useUpdater";
import RightSidebar from "./components/RightSidebar/RightSidebar";
import SessionRightSidebar from "./components/RightSidebar/SessionRightSidebar";
import SettingsPage from "./components/Settings/SettingsPage";
import CommandPalette from "./components/CommandPalette/CommandPalette";
import ViewSwitcherOverlay from "./components/Layout/ViewSwitcherOverlay";
import { useViewSwitcher } from "./hooks/useViewSwitcher";
import ConnectDialog, { type ConnectDialogMode } from "./components/Layout/ConnectDialog";
import WorkGuardDialog from "./components/Layout/WorkGuardDialog";
import DeleteAssetsDialog, { type AssetDeleteMode, type DeleteAssetAffectedInstance } from "./components/SessionLibrary/DeleteAssetsDialog";
import { useToast } from "./context/ToastContext";
import { useSession } from "./context/SessionContext";
import { useSessionLibrary } from "./context/SessionLibraryContext";
import { useSplitLayout } from "./context/SplitLayoutContext";
import { useTransfer } from "./context/TransferContext";
import { appErrorDetail, formatAppError } from "./utils/appError";
import { useKeyboard } from "./hooks/useKeyboard";
import type { StartLayoutResize } from "./hooks/useLayoutResize";
import { useTerminalActions } from "./hooks/useTerminalActions";
import { pluginRegistry } from "./core/plugin-registry";
import type { TemplateRecord } from "./core/session-library";
import {
  createUnknownExitDecision,
  evaluateExitGuard,
  listLocalRuntimeRootIds,
  planExitCleanup,
  type DisconnectGuardDecision,
  type ExitGuardDecision,
  type RuntimeGuardRoot,
  type UnsavedEditorInfo,
} from "./core/runtime-guard";
import { getRuntimeGuardSummary, shutdownAllSessionsForExit } from "./services/runtimeGuardService";
import { usePluginSendBarVisible, usePluginSendTargetVisible } from "./core/usePluginRuntime";
import { ACTION_IDS } from "./shortcuts/actionIds";
import "./i18n/index";
import "./App.css";

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 400;
const RIGHT_SIDEBAR_MIN = 160;
const RIGHT_SIDEBAR_MAX_STATIC = 1600; // 静态后备值，实际上限由主内容区宽度动态计算
const RIGHT_SIDEBAR_DEFAULT = 260;
const RESIZE_DEBOUNCE_MS = 150;

function AppInner() {
  const { t } = useTranslation();
  // Context hooks
  const {
    state: sessionState,
    refreshEndpoints,
    disconnect,
    closeChannel,
    detachSavedAssets,
    removeInstanceTabs,
    reconnectSession,
    getSessionRuntimeId,
    setDisconnectTaskConfirmHandler,
  } = useSession();
  const { snapshot: librarySnapshot, service: libraryService } = useSessionLibrary();
  const { setWorkspacePersistenceSuspended } = useSplitLayout();
  const { state: transferState, getActiveTaskForSession } = useTransfer();
  const { registerAction, executeAction } = useKeyboard();
  // Terminal commands (copy/paste/search/select-all/clear/reset) are global actions
  // that follow the active terminal surface; see useTerminalActions.
  useTerminalActions();

  // Layout state
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const [rightSidebarWidth, setRightSidebarWidth] = useState(RIGHT_SIDEBAR_DEFAULT);
  const [isResizingRightSidebar, setIsResizingRightSidebar] = useState(false);
  const mainContentRef = useRef<HTMLDivElement>(null);
  const activeTabForBar = sessionState.tabs.find(tab => tab.id === sessionState.activeTabId);
  const activeShowSendBar = activeTabForBar
    ? pluginRegistry.resolveSendBarEnabled(activeTabForBar.pluginId, activeTabForBar.sendBarEnabled)
    : false;
  const activeSendBarVisible = usePluginSendBarVisible(
    activeTabForBar?.pluginId ?? "",
    activeTabForBar?.id ?? "",
    activeTabForBar?.params ?? {},
  );
  const activeTargetVisible = usePluginSendTargetVisible(
    activeTabForBar?.pluginId ?? "",
    activeTabForBar?.id ?? "",
    activeTabForBar?.params ?? {},
  );
  const activeShowTargetBar = activeShowSendBar && activeSendBarVisible && activeTargetVisible;
  const {
    isResizing: isResizingSendBar,
    hostStyle: sendBarHostStyle,
    onResizeStart: handleSendBarMouseDown,
  } = useSendBarLayout({
    containerRef: mainContentRef,
    showTargetBar: activeShowTargetBar,
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const { state: viewSwitcherState, switchRelative: switchViewRelative } = useViewSwitcher();
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [rightSidebarVisible, setRightSidebarVisible] = useState(true);
  useEffect(() => {
    const handleProtocolInspect = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
      if (!detail?.sessionId || detail.sessionId !== sessionState.activeTabId) return;
      setRightSidebarVisible(true);
    };
    window.addEventListener("tauterm:protocol-inspect", handleProtocolInspect);
    return () => window.removeEventListener("tauterm:protocol-inspect", handleProtocolInspect);
  }, [sessionState.activeTabId]);

  const [editorState, setEditorState] = useState<{
    mode: ConnectDialogMode;
    editAssetId?: string | null;
    sourceSessionId?: string | null;
    template?: TemplateRecord | null;
  } | null>(null);
  const [deleteRequest, setDeleteRequest] = useState<{ assetIds: string[]; folderId?: string } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteGuardRoots, setDeleteGuardRoots] = useState<Record<string, RuntimeGuardRoot>>({});
  const [editorDirty, setEditorDirty] = useState(false);
  const [disconnectGuardDecision, setDisconnectGuardDecision] = useState<DisconnectGuardDecision | null>(null);
  const disconnectGuardResolveRef = useRef<((allowed: boolean) => void) | null>(null);
  const [exitGuard, setExitGuard] = useState<{ decision: ExitGuardDecision; busy: boolean; error: string | null } | null>(null);
  const exitGuardRef = useRef(exitGuard);
  exitGuardRef.current = exitGuard;
  const exitCheckBusyRef = useRef(false);
  const destroyingRef = useRef(false);
  const handleCloseRequestedRef = useRef<() => void>(() => {});
  const sessionTabsRef = useRef(sessionState.tabs);
  sessionTabsRef.current = sessionState.tabs;
  const [isMaximized, setIsMaximized] = useState(false);

  // ── 更新器（自定义 Hook 封装完整生命周期） ──
  const {
    updateInfo,
    updaterPolicy,
    updateCheckFrequency,
    handleCheckUpdate,
    handleDownloadUpdate,
    handleInstallUpdate,
    handleRestartUpdate,
    handleRetryUpdate,
    handleCheckFrequencyChange,
    handleVersionClick,
    settingsOpen,
    setSettingsOpen,
    settingsInitialCategory,
    setSettingsInitialCategory,
  } = useUpdater();

  // Toast
  const { showToast } = useToast();

  // Event handlers
  useEffect(() => {
    if (sessionState.error) showToast("error", sessionState.error);
  }, [sessionState.error, showToast]);

  useEffect(() => {
    if (transferState.error) showToast("error", formatAppError(transferState.error));
  }, [transferState.error, showToast]);

  useEffect(() => {
    const handleAssetPersistenceError = (event: Event) => {
      const detail = (event as CustomEvent<AssetPersistenceErrorDetail>).detail;
      showToast("error", t("sendBar.assetPersistFailed", {
        defaultValue: "Engineering asset storage failed ({{operation}} · {{key}}): {{error}}",
        operation: detail.operation,
        key: detail.key,
        error: detail.error,
      }));
    };
    window.addEventListener(ASSET_PERSISTENCE_ERROR_EVENT, handleAssetPersistenceError);
    return () => {
      window.removeEventListener(ASSET_PERSISTENCE_ERROR_EVENT, handleAssetPersistenceError);
    };
  }, [showToast, t]);

  const handleSidebarMouseDown = useCallback((e: React.MouseEvent, startResize: StartLayoutResize) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    startResize(event => {
      const width = sidebarWidth + event.clientX - startX;
      setSidebarWidth(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
    }, () => setIsResizingSidebar(false));
    setIsResizingSidebar(true);
  }, [sidebarWidth]);

  const handleRightSidebarMouseDown = useCallback((e: React.MouseEvent, startResize: StartLayoutResize) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    startResize(event => {
      const container = mainContentRef.current;
      const maximum = container
        ? container.getBoundingClientRect().width * 0.8
        : RIGHT_SIDEBAR_MAX_STATIC;
      const width = rightSidebarWidth + startX - event.clientX;
      setRightSidebarWidth(Math.min(maximum, Math.max(RIGHT_SIDEBAR_MIN, width)));
    }, () => setIsResizingRightSidebar(false));
    setIsResizingRightSidebar(true);
  }, [rightSidebarWidth]);

  // 窗口最大化/还原状态追踪
  useEffect(() => {
    const appWindow = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let resizeTimer: ReturnType<typeof setTimeout>;

    // 初始状态
    appWindow.isMaximized().then(setIsMaximized).catch(() => {});

    // 监听窗口大小变化（防抖避免 IPC 风暴）
    appWindow.onResized(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(async () => {
        const maximized = await appWindow.isMaximized();
        setIsMaximized(prev => prev === maximized ? prev : maximized);
      }, RESIZE_DEBOUNCE_MS);
    }).then(fn => { unlisten = fn; });

    return () => {
      clearTimeout(resizeTimer);
      unlisten?.();
    };
  }, []);

  // ── D25: App owns the single disconnect task-confirm presentation; SessionContext
  // routes every disconnect() caller through it before touching the runtime. ──
  useEffect(() => {
    const handler = (decision: DisconnectGuardDecision) => new Promise<boolean>(resolve => {
      disconnectGuardResolveRef.current?.(false);
      disconnectGuardResolveRef.current = resolve;
      setDisconnectGuardDecision(decision);
    });
    setDisconnectTaskConfirmHandler(handler);
    return () => {
      setDisconnectTaskConfirmHandler(null);
      disconnectGuardResolveRef.current?.(false);
      disconnectGuardResolveRef.current = null;
    };
  }, [setDisconnectTaskConfirmHandler]);

  const resolveDisconnectGuard = useCallback((allowed: boolean) => {
    const resolve = disconnectGuardResolveRef.current;
    disconnectGuardResolveRef.current = null;
    setDisconnectGuardDecision(null);
    resolve?.(allowed);
  }, []);

  // Delete-confirmation task summary includes script tasks from the runtime guard.
  useEffect(() => {
    if (!deleteRequest) {
      setDeleteGuardRoots({});
      return;
    }
    setDeleteGuardRoots({});
    let cancelled = false;
    void getRuntimeGuardSummary().then(summary => {
      if (cancelled) return;
      const roots: Record<string, RuntimeGuardRoot> = {};
      for (const root of summary.roots) roots[root.sessionId] = root;
      setDeleteGuardRoots(roots);
    }).catch(() => {
      if (!cancelled) setDeleteGuardRoots({});
    });
    return () => { cancelled = true; };
  }, [deleteRequest]);

  useEffect(() => {
    if (!editorState) setEditorDirty(false);
  }, [editorState]);

  const collectUnsavedEditors = useCallback((): UnsavedEditorInfo[] => {
    if (!editorState || !editorDirty) return [];
    return [{
      id: "shared-session-editor",
      title: t("workGuard.unsavedEditorTitle"),
      detail: t("workGuard.unsavedEditorDetail"),
    }];
  }, [editorState, editorDirty, t]);

  const runExitGuardCheck = useCallback(async () => {
    if (exitCheckBusyRef.current) return;
    exitCheckBusyRef.current = true;
    const unsaved = collectUnsavedEditors();
    try {
      let summary: Awaited<ReturnType<typeof getRuntimeGuardSummary>>;
      try {
        summary = await getRuntimeGuardSummary();
      } catch (cause) {
        setExitGuard({
          decision: createUnknownExitDecision(unsaved),
          busy: false,
          error: t("workGuard.guardUnavailable", { error: formatAppError(cause) }),
        });
        return;
      }
      const decision = evaluateExitGuard(summary, unsaved);
      if (!decision.shouldPrompt) {
        // No tasks and no unsaved draft: no guard dialog, destroy without recursion.
        try {
          destroyingRef.current = true;
          await getCurrentWindow().destroy();
        } catch (cause) {
          destroyingRef.current = false;
          setExitGuard({
            decision: createUnknownExitDecision(unsaved),
            busy: false,
            error: t("workGuard.directDestroyFailed", { error: formatAppError(cause) }),
          });
        }
        return;
      }
      setExitGuard({ decision, busy: false, error: null });
    } finally {
      exitCheckBusyRef.current = false;
    }
  }, [collectUnsavedEditors, t]);

  const handleExitCancel = useCallback(() => {
    if (exitGuardRef.current?.busy) return;
    setExitGuard(null);
  }, []);

  const handleExitConfirm = useCallback(async () => {
    const current = exitGuardRef.current;
    if (!current || current.busy) return;
    if (current.decision.reason === "unknown") {
      setExitGuard(null);
      void runExitGuardCheck();
      return;
    }
    exitCheckBusyRef.current = true;
    setExitGuard(previous => previous ? { ...previous, busy: true, error: null } : previous);
    try {
      let summary: Awaited<ReturnType<typeof getRuntimeGuardSummary>> | null = null;
      try {
        summary = await getRuntimeGuardSummary();
      } catch { /* best-effort refresh before the authoritative shutdown */ }
      const result = await shutdownAllSessionsForExit(true);
      const localRoots = listLocalRuntimeRootIds(sessionTabsRef.current);
      const cleanup = planExitCleanup(
        summary ?? { activeRootCount: 0, activeTaskCount: 0, roots: [] },
        result,
        localRoots,
      );
      if (!cleanup.allSucceeded) {
        const names = new Map<string, string>();
        for (const item of current.decision.items) names.set(item.sessionId, item.name);
        for (const tab of sessionTabsRef.current) if (!names.has(tab.id)) names.set(tab.id, tab.name);
        const lines = cleanup.failed.map(({ sessionId, message: shutdownMessage }) => {
          // Backend cleanup failures are plain diagnostic strings; cap them through the shared
          // technical-detail helper instead of rendering raw error text as primary copy.
          const detail = shutdownMessage ? appErrorDetail(new Error(shutdownMessage)) : undefined;
          return t("workGuard.shutdownFailureLine", {
            name: names.get(sessionId) ?? sessionId,
            message: detail ?? t("workGuard.shutdownFailureUnknown"),
          });
        });
        const errorText = `${t("workGuard.shutdownFailed", { count: cleanup.failed.length })}\n${lines.join("\n")}`;
        let nextDecision = current.decision;
        if (summary) {
          const fresh = evaluateExitGuard(summary, collectUnsavedEditors());
          if (fresh.shouldPrompt) nextDecision = fresh;
        }
        setExitGuard({ decision: nextDecision, busy: false, error: errorText });
        return;
      }
      // Success: suspend layout persistence so clearing runtime tabs is not saved
      // as an empty layout / asset deletion, clear the projection, then destroy.
      setWorkspacePersistenceSuspended(true);
      const localTabIds = sessionTabsRef.current.filter(tab => !tab.restored).map(tab => tab.id);
      const clearIds = [...new Set([
        ...(cleanup.removeRootSessionIds.length > 0 ? cleanup.removeRootSessionIds : localRoots),
        ...localTabIds,
      ])];
      removeInstanceTabs(clearIds);
      try {
        destroyingRef.current = true;
        await getCurrentWindow().destroy();
      } catch (cause) {
        destroyingRef.current = false;
        setWorkspacePersistenceSuspended(false);
        setExitGuard({
          decision: current.decision,
          busy: false,
          error: t("workGuard.directDestroyFailed", { error: formatAppError(cause) }),
        });
      }
    } catch (cause) {
      setExitGuard({
        decision: current.decision,
        busy: false,
        error: t("workGuard.shutdownFailedGeneric", { error: formatAppError(cause) }),
      });
    } finally {
      exitCheckBusyRef.current = false;
    }
  }, [collectUnsavedEditors, removeInstanceTabs, setWorkspacePersistenceSuspended, t]);

  const handleCloseRequested = useCallback(() => {
    if (exitCheckBusyRef.current || exitGuardRef.current) return;
    void runExitGuardCheck();
  }, [runExitGuardCheck]);
  handleCloseRequestedRef.current = handleCloseRequested;

  // ── D51: single onCloseRequested listener (TitleBar close + OS close). Always
  // preventDefault synchronously; the explicit destroy() bypasses this handler. ──
  useEffect(() => {
    const appWindow = getCurrentWindow();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    appWindow.onCloseRequested((event) => {
      // An explicit destroy()/close initiated by the guard must pass through,
      // never be re-intercepted by our own listener.
      if (destroyingRef.current) return;
      event.preventDefault();
      if (cancelled) return;
      handleCloseRequestedRef.current();
    }).then(remove => {
      if (cancelled) remove();
      else unlisten = remove;
    }).catch(error => {
      console.warn("WorkGuard: failed to register window close listener:", error);
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Global actions shared by keyboard, command palette and toolbar.
  useEffect(() => {
    registerAction(ACTION_IDS.PALETTE_OPEN, () => { setQuickOpenOpen(false); setPaletteOpen(true); });
    registerAction(ACTION_IDS.QUICK_OPEN, () => { setPaletteOpen(false); setQuickOpenOpen(true); });
    registerAction(ACTION_IDS.SESSION_NEW, () => { setEditorState({ mode: "create" }); });
    registerAction(ACTION_IDS.SIDEBAR_TOGGLE, () => setSidebarVisible(v => !v));
    registerAction(ACTION_IDS.RIGHT_SIDEBAR_TOGGLE, () => setRightSidebarVisible(v => !v));
    registerAction(ACTION_IDS.SERIAL_REFRESH, refreshEndpoints);
  }, [registerAction, refreshEndpoints]);

  // Session-dependent actions re-register when the active tab set changes.
  useEffect(() => {
    registerAction(ACTION_IDS.SESSION_CLOSE, () => {
      const activeId = sessionState.activeTabId;
      if (!activeId) return;
      const activeTab = sessionState.tabs.find(tab => tab.id === activeId);
      if (activeTab?.parentId) {
        void closeChannel(activeId, activeTab.parentId);
      } else {
        void disconnect(activeId);
      }
    });
    registerAction(ACTION_IDS.SESSION_NEXT, () => {
      switchViewRelative(1);
    });
    registerAction(ACTION_IDS.SESSION_PREV, () => {
      switchViewRelative(-1);
    });
  }, [registerAction, disconnect, closeChannel, switchViewRelative, sessionState.tabs, sessionState.activeTabId]);

  // ── Asset deletion business flow (D08/D25) ──
  const deleteAssetNames = deleteRequest
    ? deleteRequest.assetIds.map(id => librarySnapshot?.sessions.find(session => session.id === id)?.name ?? id)
    : [];
  const deleteAffectedInstances: DeleteAssetAffectedInstance[] = deleteRequest
    ? (() => {
        const ids = new Set(deleteRequest.assetIds);
        const boundTabs = sessionState.tabs.filter(tab => tab.savedSessionId && ids.has(tab.savedSessionId) && !tab.restored);
        const roots = boundTabs.filter(tab => !tab.parentId);
        return roots.map(root => {
          const guardRoot = deleteGuardRoots[root.id];
          const transferCount = guardRoot?.pendingTransferCount ?? 0;
          const scriptCount = guardRoot?.runningScripts ?? 0;
          const transferFallback = Boolean(getActiveTaskForSession(root.id))
            || boundTabs.some(tab => tab.parentId === root.id && Boolean(getActiveTaskForSession(tab.id)));
          return {
            id: root.id,
            name: root.name,
            state: root.state,
            hasActiveTask: (guardRoot ? transferCount + scriptCount > 0 : false) || transferFallback,
            transferCount: guardRoot ? transferCount : undefined,
            scriptCount: guardRoot ? scriptCount : undefined,
          };
        });
      })()
    : [];

  const handleDeleteConfirm = useCallback(async (mode: AssetDeleteMode) => {
    if (!deleteRequest || deleteBusy) return;
    const assetIds = deleteRequest.assetIds;
    setDeleteBusy(true);
    try {
      const affectedRootIds = sessionState.tabs
        .filter(tab => !tab.parentId && !tab.restored && tab.savedSessionId && assetIds.includes(tab.savedSessionId))
        .map(tab => tab.id);
      if (mode === "disconnect-and-delete") {
        const roots = sessionState.tabs.filter(tab =>
          !tab.parentId && !tab.restored && tab.savedSessionId && assetIds.includes(tab.savedSessionId),
        );
        for (const root of roots) {
          const registration = pluginRegistry.get(root.pluginId);
          const menuConnection = registration?.workspace?.menuConnection;
          if (menuConnection) {
            try {
              await menuConnection.setConnected(
                { sessionId: root.id, reconnectSession, getSessionRuntimeId },
                false,
              );
            } catch (error) {
              showToast("error", t("sessionLibrary.disconnectBeforeDeleteFailed") + " " + formatAppError(error));
              return;
            }
            // Workspace-owned controls (e.g. FTP roles) stop their work in the
            // plugin runtime; the underlying Session handle is still connected.
            // Disconnect it too so deleting the asset cannot orphan a live handle.
            if (root.state !== "disconnected") {
              // The delete dialog already showed active tasks and the user chose
              // disconnect-and-delete; do not prompt a second time.
              const ok = await disconnect(root.id, { skipTaskGuard: true });
              if (!ok) {
                showToast("error", t("sessionLibrary.disconnectBeforeDeleteFailed"));
                return;
              }
            }
          } else if (root.state !== "disconnected") {
            const ok = await disconnect(root.id, { skipTaskGuard: true });
            if (!ok) {
              showToast("error", t("sessionLibrary.disconnectBeforeDeleteFailed"));
              return;
            }
          }
        }
      }
      if (assetIds.length === 1) await libraryService.remove(assetIds[0]);
      else await libraryService.batchDelete(assetIds);
      detachSavedAssets(assetIds, { removeInstances: mode === "disconnect-and-delete" });
      if (mode === "disconnect-and-delete") {
        // The library-changed event may race the explicit flow and detach missing
        // assets as "keep instances" first. Remove the affected live roots by id so
        // the user's explicit disconnect-and-delete choice is always honored.
        removeInstanceTabs(affectedRootIds);
      }
      if (deleteRequest.folderId) {
        // The recursive folder confirmation collected its descendant assets through
        // this same guard/dialog. The tree is now empty of protected assets; remove
        // its (possibly nested) empty folders and report separately if that fails.
        try {
          await libraryService.deleteFolder(deleteRequest.folderId, true);
        } catch (cause) {
          showToast("error", t("sessionLibrary.deleteFolderFailed", { error: formatAppError(cause) }));
        }
      }
      setDeleteRequest(null);
    } catch (cause) {
      showToast("error", t("sessionLibrary.deleteFailed", { error: formatAppError(cause) }));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleteRequest, deleteBusy, sessionState.tabs, libraryService, reconnectSession, getSessionRuntimeId, disconnect, detachSavedAssets, removeInstanceTabs, showToast, t]);

  const openEditorForAsset = useCallback((assetId: string) => {
    setEditorState({ mode: "edit", editAssetId: assetId });
  }, []);

  const saveInstanceAsAsset = useCallback((sessionId: string) => {
    setEditorState({ mode: "saveAs", sourceSessionId: sessionId });
  }, []);

  const requestDeleteAssets = useCallback((assetIds: string[], folderId?: string) => {
    if (assetIds.length > 0 || folderId) {
      setDeleteRequest(folderId ? { assetIds, folderId } : { assetIds });
    }
  }, []);

  return (
    <div data-testid="app-root" className="app-root">
      {/* Shared four-color ambient background (z-index: 0) */}
      <SpectrumAmbientBackground />

      {/* 顶栏 (z-index: 10) */}
      <Toolbar onAction={executeAction} isMaximized={isMaximized} />

      <div className="app-body">
        {/* 侧栏 — 全高 */}
        <AnimatePresence>
          {sidebarVisible && (
            <>
              <motion.aside
                className="sidebar liquid-glass-panel"
                style={{ width: sidebarWidth }}
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: sidebarWidth, opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={{ duration: isResizingSidebar ? 0 : 0.2 }}
              >
                <SessionSidebar
                  onNewSession={() => setEditorState({ mode: "create" })}
                  onQuickConnect={() => setEditorState({ mode: "quick" })}
                  onEditAsset={openEditorForAsset}
                  onSaveInstanceAs={saveInstanceAsAsset}
                  onRequestDeleteAssets={requestDeleteAssets}
                  onUseTemplate={(template) => setEditorState({ mode: "template", template })}
                  onSettingsClick={() => setSettingsOpen(true)}
                />
              </motion.aside>
              <ResizeHandle direction="horizontal" active={isResizingSidebar} onMouseDown={handleSidebarMouseDown} testId="left-sidebar-resize" />
            </>
          )}
        </AnimatePresence>

        {/* 主内容区：终端 + 传输面板 + 发送栏 */}
        <div className="main-content" ref={mainContentRef}>
          <div className="terminal-transmission-row">
            <main className="terminal-viewport">
              <TabContentDispatcher
                onEditAsset={openEditorForAsset}
                onSaveInstanceAs={saveInstanceAsAsset}
                onRequestDeleteAssets={requestDeleteAssets}
              />
            </main>
            {/* 右侧栏 (按会话隔离，每 tab 一个独立实例；TFTP custom 内容类型无右侧栏) */}
            <AnimatePresence>
              {rightSidebarVisible && (() => {
                // 仅为活跃 tab 计算是否有侧栏内容；custom 类型（TFTP）不显示
                const activeTab = sessionState.tabs.find(t => t.id === sessionState.activeTabId);
                const activePlugin = activeTab ? pluginRegistry.get(activeTab.pluginId) : null;
                const params = activeTab?.params ?? {};
                const defaultAvailable = activePlugin?.manifest.content_type !== "custom";
                const sidebarAvailable = activePlugin?.rightSidebar?.available?.(params) ?? defaultAvailable;
                if (!activeTab || !activePlugin || !sidebarAvailable) return null;

                return (
                <>
                  <ResizeHandle direction="horizontal" active={isResizingRightSidebar} onMouseDown={handleRightSidebarMouseDown} />
                  <motion.div
                    className="sidebar liquid-glass-panel"
                    style={{ height: "100%", width: rightSidebarWidth, overflow: "hidden" }}
                    initial={{ width: 0, opacity: 0 }}
                    animate={{ width: rightSidebarWidth, opacity: 1 }}
                    exit={{ width: 0, opacity: 0 }}
                    transition={{ duration: isResizingRightSidebar ? 0 : 0.2 }}
                  >
                    <RightSidebar>
                      {sessionState.tabs.map(tab => {
                        const tabPlugin = pluginRegistry.get(tab.pluginId);
                        const showTransmission = tabPlugin
                          ? (tabPlugin.manifest.transfer_protocols?.length ?? 0) > 0 && tab.transferEnabled !== false
                          : false;
                        const isActive = tab.id === sessionState.activeTabId;
                        return (
                          <div
                            key={tab.id}
                            style={isActive ? undefined : { display: "none" }}
                          >
                            <SessionRightSidebar
                              sessionId={tab.id}
                              pluginId={tab.pluginId}
                              params={tab.params ?? {}}
                              visible={isActive}
                              isConnected={tab.state === "connected"}
                              initialProtocol={tab.transferProtocol as ProtocolType | undefined}
                              showTransmission={showTransmission}
                            />
                          </div>
                        );
                      })}
                    </RightSidebar>
                  </motion.div>
                </>
                );
              })()}
            </AnimatePresence>
          </div>
          {sessionState.tabs.map(tab => {
            const isActive = tab.id === sessionState.activeTabId;
            // PluginManifest 是全局 SendBar 能力的唯一来源；会话配置只能在支持时关闭它。
            // SendBar 仍与连接生命周期解耦：支持它的会话断开后也保留布局，发送动作单独禁用。
            const showSendBar = pluginRegistry.resolveSendBarEnabled(tab.pluginId, tab.sendBarEnabled);
            return (
              <React.Fragment key={tab.id}>
                {(showSendBar && isActive && activeSendBarVisible) && (
                  <ResizeHandle direction="vertical" active={isResizingSendBar} onMouseDown={handleSendBarMouseDown} />
                )}
                {showSendBar && (
                  <div style={isActive && activeSendBarVisible
                    ? sendBarHostStyle
                    : { display: "none" }
                  }>
                    <SendBar
                      containerId={tab.id}
                      showTargetBar={isActive && activeShowTargetBar}
                    />
                  </div>
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      {/* 状态栏 */}
      <StatusBar
        updateInfo={updateInfo}
        onVersionClick={handleVersionClick}
      />

      {/* 设置页 (全屏覆盖层) */}
      <SettingsPage
        isOpen={settingsOpen}
        onClose={() => { setSettingsOpen(false); setSettingsInitialCategory(null); }}
        initialCategory={settingsInitialCategory}
        updateInfo={updateInfo}
        updaterPolicy={updaterPolicy}
        checkFrequency={updateCheckFrequency}
        onCheckUpdate={() => handleCheckUpdate(true)}
        onDownloadUpdate={handleDownloadUpdate}
        onInstallUpdate={handleInstallUpdate}
        onRestartUpdate={handleRestartUpdate}
        onRetryUpdate={handleRetryUpdate}
        onCheckFrequencyChange={handleCheckFrequencyChange}
      />

      {/* 命令面板 */}
      <CommandPalette
        isOpen={paletteOpen}
        mode="commands"
        onClose={() => setPaletteOpen(false)}
        onExecute={executeAction}
      />
      <CommandPalette
        isOpen={quickOpenOpen}
        mode="sessions"
        onClose={() => setQuickOpenOpen(false)}
      />
      <ViewSwitcherOverlay state={viewSwitcherState} />

      {/* 连接对话框 */}
      <ConnectDialog
        isOpen={editorState !== null}
        onClose={() => { setEditorState(null); setEditorDirty(false); }}
        mode={editorState?.mode ?? "create"}
        editAssetId={editorState?.editAssetId ?? null}
        sourceSessionId={editorState?.sourceSessionId ?? null}
        template={editorState?.template ?? null}
        onDirtyChange={setEditorDirty}
      />

      <DeleteAssetsDialog
        open={deleteRequest !== null}
        assetNames={deleteAssetNames}
        instances={deleteAffectedInstances}
        busy={deleteBusy}
        onCancel={() => { if (!deleteBusy) setDeleteRequest(null); }}
        onConfirm={(mode) => { void handleDeleteConfirm(mode); }}
      />

      <WorkGuardDialog
        open={disconnectGuardDecision !== null}
        request={disconnectGuardDecision ? { kind: "disconnect", decision: disconnectGuardDecision } : null}
        onCancel={() => resolveDisconnectGuard(false)}
        onConfirm={() => resolveDisconnectGuard(true)}
      />

      <WorkGuardDialog
        open={exitGuard !== null}
        request={exitGuard ? { kind: "exit", decision: exitGuard.decision } : null}
        busy={exitGuard?.busy ?? false}
        error={exitGuard?.error ?? null}
        onCancel={handleExitCancel}
        onConfirm={() => { void handleExitConfirm(); }}
      />

      {pluginRegistry.getAll().map(plugin => {
        const Overlay = plugin.appOverlay;
        return Overlay ? <Overlay key={plugin.manifest.id} /> : null;
      })}

    </div>
  );
}

export default function App() {
  return (
    <AppShell>
      <AppInner />
    </AppShell>
  );
}
