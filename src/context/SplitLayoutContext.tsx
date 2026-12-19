import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSession, type ConnectInstanceRequest } from "./SessionContext";
import { useSessionLibrary } from "./SessionLibraryContext";
import i18n from "../i18n";
import { formatAppError } from "../utils/appError";
import {
  MAX_WORKSPACE_PANES,
  activateSessionInLayout,
  clearPaneInLayout,
  closePaneInLayout,
  collectPaneIds,
  computeDividerGeometries,
  computePaneRects,
  countPanes,
  createInitialSplitLayout,
  selectPaneInLayout,
  setSplitRatioInLayout,
  splitPaneInLayout,
  type DividerGeometry,
  type LayoutNode,
  type PaneId,
  type PaneRect,
  type SplitEdge,
  type SplitLayoutState,
} from "../core/split-layout";
import {
  WORKSPACE_LAYOUT_KEY,
  WORKSPACE_LAYOUT_V1_BACKUP_KEY,
  canPersistWorkspaceLayout,
  classifyPersistedWorkspaceLayout,
  parsePersistedWorkspaceLayout,
  planLegacyV1LayoutReset,
  planWorkspaceRestore,
  serializeWorkspaceLayout,
  type ParsedWorkspaceLayout,
} from "../core/workspace-layout";
import { pluginRegistry } from "../core/plugin-registry";
import type { LibrarySnapshot, SessionSummary } from "../core/session-library";
import type { TabInfo } from "../core/session-state";
import {
  applyViewRebind,
  buildPlaceholderTabs,
  buildViewRefResolver,
  computeRestoredChannelRebind,
  isLiveOrOpenedInstance,
  planAssetSync,
  planGroupChannelMaterialization,
  pruneUnknownViews,
} from "./workspaceRestore";

export interface OpenAssetOptions {
  newInstance?: boolean;
  paneId?: PaneId;
  /** For `availability: "always"` workbenches, force a live connection instead of opening offline. */
  connect?: boolean;
}

export interface TemporarySessionRequest {
  endpoint: string;
  params: Record<string, unknown>;
  name: string;
  pluginId: string;
  transferEnabled?: boolean;
  transferProtocol?: string;
  sendBarEnabled?: boolean;
}

export interface SplitLayoutContextValue {
  state: SplitLayoutState;
  paneRects: Record<PaneId, PaneRect>;
  dividers: DividerGeometry[];
  paneCount: number;
  /** Current view/session id → Pane id (derived; one view occupies at most one Pane). */
  sessionToPane: Record<string, PaneId>;
  selectPane: (paneId: PaneId) => void;
  splitPane: (paneId: PaneId, edge: SplitEdge) => void;
  clearPane: (paneId: PaneId) => void;
  closePane: (paneId: PaneId) => void;
  resizeSplit: (splitId: string, ratio: number) => void;
  /** Explicit legacy focus: activate a view (assigns to selected Pane if hidden). */
  activateSession: (sessionId: string) => void;
  /** Focus a running/restored instance; children are focused individually. */
  focusInstance: (instanceId: string) => void;
  /** Focus a view id, selecting its Pane or placing it into the selected Pane. */
  focusView: (viewId: string | null) => void;
  /** Open a saved asset (D20/D32): focus a live instance, reconnect a restored group, or create a new instance. */
  openAsset: (assetId: string, options?: OpenAssetOptions) => Promise<boolean>;
  /** Explicitly reconnect the restored placeholder in the exact Pane that owns `viewId`. */
  connectRestoredView: (viewId: string) => Promise<boolean>;
  /** Quick-connect a temporary instance (no asset, no secrets saved). */
  openTemporarySession: (request: TemporarySessionRequest) => Promise<string | null>;
  /** Reconnect a disconnected instance using captured target (original) or latest saved config (latest). */
  reconnectInstance: (instanceId: string, mode: "original" | "latest") => Promise<boolean>;
  /** Move a view to another Pane (D37): swaps with the target Pane's view, keeping one Pane per view. */
  moveViewToPane: (viewId: string, targetPaneId: PaneId) => boolean;
  /**
   * Exit guard integration (D51): once ordered shutdown has succeeded, local
   * runtime tabs must be cleared without the auto-saver overwriting the
   * restore layout with empty Panes. Suspending also cancels a pending write.
   */
  setWorkspacePersistenceSuspended: (suspended: boolean) => void;
  /** True when the instance's saved asset revision is newer than the one it captured. */
  hasPendingUpdate: (instanceId: string) => boolean;
}

const SplitLayoutContext = createContext<SplitLayoutContextValue | null>(null);

let nextPaneNumber = 2;
let nextSplitNumber = 1;

function generateId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function hasSplitId(node: LayoutNode, splitId: string): boolean {
  if (node.type === "pane") return false;
  if (node.id === splitId) return true;
  return hasSplitId(node.first, splitId) || hasSplitId(node.second, splitId);
}

function makePaneId(root: LayoutNode): PaneId {
  const existing = new Set(collectPaneIds(root));
  let candidate: PaneId;
  do {
    candidate = `pane-${nextPaneNumber++}`;
  } while (existing.has(candidate));
  return candidate;
}

function makeSplitId(root: LayoutNode): string {
  let candidate: string;
  do {
    candidate = `split-${nextSplitNumber++}`;
  } while (hasSplitId(root, candidate));
  return candidate;
}

interface RestorePlanCache {
  parsed: ParsedWorkspaceLayout;
  tabs: TabInfo[];
  assignments: Record<PaneId, string | null>;
  selectedPaneId: PaneId;
  selectedViewId: string | null;
  warnings: number;
}

function chooseSummary(snapshot: LibrarySnapshot | null, assetId: string): SessionSummary | undefined {
  return snapshot?.sessions.find(session => session.id === assetId);
}

function normalizeDetailParams(detail: { pluginId: string; params: Record<string, unknown> }): Record<string, unknown> {
  const plugin = pluginRegistry.get(detail.pluginId);
  return plugin?.normalizeConnectionParams?.(detail.params) ?? detail.params;
}

function resolveOptionsFromDetail(detail: { pluginId: string; transferEnabled: boolean; transferProtocol: string | null; sendBarEnabled: boolean }) {
  return pluginRegistry.resolveSessionOptions(detail.pluginId, {
    transferEnabled: detail.transferEnabled,
    transferProtocol: detail.transferProtocol ?? undefined,
    sendBarEnabled: detail.sendBarEnabled,
  });
}

/**
 * Coalescing key for `openAsset` requests. Only duplicate requests that target
 * the same Pane for the same asset with the same intent may share one in-flight
 * promise: two different Panes opening the same asset concurrently must run
 * independently, and `connect` (force live) / `newInstance` take different
 * branches inside `openAsset`.
 */
function openAssetInFlightKey(assetId: string, options: OpenAssetOptions, selectedPaneId: PaneId): string {
  const targetPaneId = options.paneId ?? selectedPaneId;
  return `${targetPaneId}\u0000${assetId}\u0000${options.connect === true ? "connect" : "default"}\u0000${options.newInstance === true ? "new" : "default"}`;
}

export function SplitLayoutProvider({ children }: { children: ReactNode }) {
  const {
    state: sessionState,
    setActiveTab,
    restoreWorkspaceTabs,
    syncAssetSummaries,
    detachSavedAssets,
    connectInstance,
    reconnectSession,
    registerOfflineInstance,
    patchTabMeta,
    removeInstanceTabs,
    reportError,
  } = useSession();
  const library = useSessionLibrary();
  const [state, setState] = useState<SplitLayoutState>(() => createInitialSplitLayout());
  const stateRef = useRef(state);
  stateRef.current = state;
  const sessionRef = useRef(sessionState);
  sessionRef.current = sessionState;
  const tabsRef = useRef(sessionState.tabs);
  tabsRef.current = sessionState.tabs;
  const libraryRef = useRef(library);
  libraryRef.current = library;

  const [layoutLoadStatus, setLayoutLoadStatus] = useState<"loading" | "ready" | "error">("loading");
  const [restoreComplete, setRestoreComplete] = useState(false);
  const parsedRef = useRef<ParsedWorkspaceLayout | null>(null);
  const layoutReadRef = useRef<Promise<string | null> | null>(null);
  const restoreCacheRef = useRef<RestorePlanCache | null>(null);
  const previousTabsRef = useRef<TabInfo[]>([]);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSerializedRef = useRef<string | null>(null);
  const pendingSerializedRef = useRef<string | null>(null);
  const persistenceSuspendedRef = useRef(false);
  const openInFlightRef = useRef<Map<string, Promise<boolean>>>(new Map());

  const applyLayout = useCallback((updater: (current: SplitLayoutState) => SplitLayoutState): SplitLayoutState => {
    const next = updater(stateRef.current);
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return next;
  }, []);

  // ── Startup: layout read (never blocks a failed read into an overwrite) ──
  useEffect(() => {
    let cancelled = false;
    const startup = async () => {
      try {
        const promise = layoutReadRef.current ??= invoke<string | null>("get_config", { key: WORKSPACE_LAYOUT_KEY });
        const rawLayout = await promise;
        if (cancelled) return;

        const kind = classifyPersistedWorkspaceLayout(rawLayout);
        // A missing layout is a fresh install and may be saved normally. A valid
        // v2 layout is restored below. Corrupt/unknown payloads stay fail-closed:
        // start with an in-memory default but never autosave over the evidence.
        if (kind === "invalid") {
          console.warn("SplitLayoutContext: 已保存的 Workspace Layout 无法解析（损坏或未知版本），已禁止自动保存以保留磁盘原内容");
          setLayoutLoadStatus("error");
          reportError(i18n.t("session.workspaceLayoutInvalid", {
            defaultValue: "The saved workspace layout is invalid or from an unsupported version. Automatic layout saving is paused to preserve the on-disk layout; this session starts with a default workspace and will not overwrite it.",
          }));
          return;
        }

        if (kind === "legacy-v1") {
          // v1 stored runtime SessionIds and its refs are intentionally not
          // migrated. Preserve the raw payload (without overwriting an existing
          // backup), then remove the active key and start from a default layout.
          // A failed backup read/write or delete leaves the active key untouched
          // and keeps autosave fail-closed.
          try {
            const existingBackup = await invoke<unknown>("get_config", { key: WORKSPACE_LAYOUT_V1_BACKUP_KEY });
            if (cancelled) return;
            const reset = planLegacyV1LayoutReset(rawLayout, existingBackup);
            if (!reset) {
              setLayoutLoadStatus("error");
              reportError(i18n.t("session.workspaceLayoutInvalid", {
                defaultValue: "The saved workspace layout is invalid or from an unsupported version. Automatic layout saving is paused to preserve the on-disk layout; this session starts with a default workspace and will not overwrite it.",
              }));
              return;
            }
            if (reset.action === "backup-and-delete") {
              await invoke("set_config", { key: reset.backupKey, value: reset.raw });
              if (cancelled) return;
            }
            await invoke("delete_config", { key: reset.deleteKey });
            if (cancelled) return;
            parsedRef.current = null;
            restoreCacheRef.current = null;
            setLayoutLoadStatus("ready");
            reportError(i18n.t("session.workspaceLayoutReset", {
              key: reset.backupKey,
              defaultValue: "The previous workspace layout was backed up and reset to a fresh layout. Backup key: {{key}}.",
            }));
          } catch (error) {
            if (cancelled) return;
            console.warn("SplitLayoutContext: 旧版 Workspace Layout 备份/重置失败，保留当前布局并禁止自动保存:", error);
            setLayoutLoadStatus("error");
            reportError(i18n.t("session.workspaceLayoutResetFailed", {
              error: formatAppError(error),
              defaultValue: "Failed to reset the previous workspace layout: {{error}}. The saved layout was left in place and automatic layout saving is paused to preserve it. Restart the app to retry.",
            }));
          }
          return;
        }

        parsedRef.current = parsePersistedWorkspaceLayout(rawLayout);
        setLayoutLoadStatus("ready");
      } catch (error) {
        if (cancelled) return;
        console.warn("SplitLayoutContext: 读取 Workspace Layout 失败，已禁止自动保存:", error);
        setLayoutLoadStatus("error");
        reportError(i18n.t("session.workspaceLoadFailed", {
          error: formatAppError(error),
          defaultValue: "Failed to load the workspace layout: {{error}}. Automatic layout saving is paused to preserve the on-disk layout. Restart the app to retry.",
        }));
      }
    };
    void startup();
    return () => { cancelled = true; };
  }, [reportError]);

  // ── Startup: wait for BOTH layout and library snapshot, then plan placeholders ──
  useEffect(() => {
    if (layoutLoadStatus !== "ready" || library.status !== "ready" || !library.snapshot || restoreComplete) return;
    const parsed = parsedRef.current;
    if (parsed) {
      let cache = restoreCacheRef.current;
      if (!cache || cache.parsed !== parsed) {
        const plan = planWorkspaceRestore(parsed, library.snapshot, generateId);
        const tabs = buildPlaceholderTabs(plan, library.snapshot);
        cache = {
          parsed,
          tabs,
          assignments: { ...plan.assignments },
          selectedPaneId: parsed.state.selectedPaneId,
          selectedViewId: plan.selectedViewId ?? null,
          warnings: plan.warnings.length,
        };
        restoreCacheRef.current = cache;
      }
      const restoredState: SplitLayoutState = {
        root: parsed.state.root,
        assignments: { ...cache.assignments },
        selectedPaneId: cache.selectedPaneId,
      };
      stateRef.current = restoredState;
      setState(restoredState);
      restoreWorkspaceTabs(cache.tabs, cache.selectedViewId);
      previousTabsRef.current = cache.tabs;
      if (cache.warnings > 0) {
        console.warn("SplitLayoutContext: restored layout referenced missing saved sessions; affected Panes were left empty.");
      }
    }
    setRestoreComplete(true);
  }, [layoutLoadStatus, library.status, library.snapshot, restoreComplete, restoreWorkspaceTabs]);

  // ── Reconcile runtime tabs → views (rebind restored children, prune missing views, follow active) ──
  useEffect(() => {
    if (!restoreComplete) {
      previousTabsRef.current = sessionState.tabs;
      return;
    }
    const previousTabs = previousTabsRef.current;
    previousTabsRef.current = sessionState.tabs;

    let next = stateRef.current;
    let changed = false;

    const rebind = computeRestoredChannelRebind(previousTabs, sessionState.tabs);
    if (rebind.size > 0) {
      const rebound = applyViewRebind(next, rebind);
      if (rebound !== next) { next = rebound; changed = true; }
    }

    const pruned = pruneUnknownViews(next, sessionState.tabs);
    if (pruned !== next) { next = pruned; changed = true; }

    const activeId = sessionState.activeTabId;
    const tabsById = new Map(sessionState.tabs.map(tab => [tab.id, tab]));
    if (activeId && tabsById.has(activeId)) {
      const existingPane = Object.entries(next.assignments).find(([, viewId]) => viewId === activeId)?.[0];
      if (existingPane) {
        if (next.selectedPaneId !== existingPane) {
          next = { ...next, selectedPaneId: existingPane };
          changed = true;
        }
      } else {
        const activated = activateSessionInLayout(next, activeId);
        if (activated !== next) { next = activated; changed = true; }
      }
    } else {
      const selectedView = next.assignments[next.selectedPaneId] ?? null;
      if (selectedView) {
        setActiveTab(selectedView, { notifyBackend: false });
      } else if (sessionState.activeTabId !== null) {
        setActiveTab(null, { notifyBackend: false });
      }
    }

    if (changed) {
      stateRef.current = next;
      setState(next);
    }

    // A successful library snapshot may rename assets or remove deleted ones.
    const currentLibrary = libraryRef.current;
    if (currentLibrary.status === "ready" && currentLibrary.snapshot) {
      const syncPlan = planAssetSync(sessionState.tabs, currentLibrary.snapshot);
      if (syncPlan.missingSavedSessionIds.length > 0) {
        detachSavedAssets(syncPlan.missingSavedSessionIds);
      }
      if (syncPlan.summaries.length > 0) {
        syncAssetSummaries(syncPlan.summaries);
      }
    }
  }, [sessionState.tabs, sessionState.activeTabId, restoreComplete, library.status, library.snapshot, setActiveTab, detachSavedAssets, syncAssetSummaries]);

  const setWorkspacePersistenceSuspended = useCallback((suspended: boolean) => {
    persistenceSuspendedRef.current = suspended;
    if (!suspended) return;
    // Flush a layout change that was already debounced before exit; the cleared
    // runtime projection that follows must never overwrite it with empty Panes.
    const beforeExit = pendingSerializedRef.current;
    pendingSerializedRef.current = null;
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (beforeExit !== null && beforeExit !== lastSerializedRef.current) {
      lastSerializedRef.current = beforeExit;
      void invoke("set_config", { key: WORKSPACE_LAYOUT_KEY, value: beforeExit }).catch(error => {
        console.warn("SplitLayoutContext: 保存 Workspace Layout 失败:", error);
      });
    }
  }, []);

  // ── Auto-save v2 layout: stable serialized signature (stats updates don't reschedule) ──
  useEffect(() => {
    if (persistenceSuspendedRef.current) return;
    if (!restoreComplete) return;
    if (!canPersistWorkspaceLayout(layoutLoadStatus, library.status, false)) {
      pendingSerializedRef.current = null;
      if (persistTimerRef.current) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
      return;
    }
    const serialized = serializeWorkspaceLayout(state, buildViewRefResolver(sessionState.tabs));
    if (serialized === lastSerializedRef.current) {
      // Returned to the last persisted layout before the debounce fired: drop the
      // pending write instead of saving a redundant older value.
      if (pendingSerializedRef.current !== null) {
        pendingSerializedRef.current = null;
        if (persistTimerRef.current) {
          clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }
      }
      return;
    }
    // High-frequency stats updates re-run this effect with the same serialized
    // layout signature. Treat the pending write as owned by the existing timer;
    // do NOT clear/reschedule it from a cleanup function.
    if (serialized === pendingSerializedRef.current) return;
    pendingSerializedRef.current = serialized;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      const toWrite = pendingSerializedRef.current;
      pendingSerializedRef.current = null;
      if (toWrite === null || toWrite === lastSerializedRef.current) return;
      lastSerializedRef.current = toWrite;
      void invoke("set_config", { key: WORKSPACE_LAYOUT_KEY, value: toWrite }).catch(error => {
        console.warn("SplitLayoutContext: 保存 Workspace Layout 失败:", error);
      });
    }, 160);
  }, [state, sessionState.tabs, layoutLoadStatus, library.status, restoreComplete]);

  // Component teardown: flush an already-debounced pending layout instead of
  // losing the last layout change when the app window closes.
  useEffect(() => () => {
    if (persistenceSuspendedRef.current) return;
    if (!persistTimerRef.current) return;
    clearTimeout(persistTimerRef.current);
    persistTimerRef.current = null;
    const toWrite = pendingSerializedRef.current;
    pendingSerializedRef.current = null;
    if (toWrite === null || toWrite === lastSerializedRef.current) return;
    lastSerializedRef.current = toWrite;
    void invoke("set_config", { key: WORKSPACE_LAYOUT_KEY, value: toWrite }).catch(() => {});
  }, []);

  const focusView = useCallback((viewId: string | null) => {
    if (viewId === null) {
      setActiveTab(null);
      return;
    }
    if (!sessionRef.current.tabs.some(tab => tab.id === viewId)) return;
    const current = stateRef.current;
    const existingPane = Object.entries(current.assignments).find(([, assigned]) => assigned === viewId)?.[0] ?? null;
    let next = current;
    if (existingPane) {
      if (current.selectedPaneId !== existingPane) next = { ...current, selectedPaneId: existingPane };
    } else {
      next = activateSessionInLayout(current, viewId);
    }
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    setActiveTab(viewId, { notifyBackend: true });
  }, [setActiveTab]);

  const focusInstance = useCallback((instanceId: string) => {
    const tabs = sessionRef.current.tabs;
    const tab = tabs.find(item => item.id === instanceId);
    if (!tab) return;
    let targetId = tab.id;
    if (!tab.parentId) {
      const children = tabs.filter(item => item.parentId === tab.id);
      const assignments = stateRef.current.assignments;
      const rootAssigned = Object.values(assignments).includes(tab.id);
      if (children.length > 0 && !rootAssigned) {
        const selectedAssignment = assignments[stateRef.current.selectedPaneId] ?? null;
        const selectedChild = children.find(child => child.id === selectedAssignment);
        const placedChild = children.find(child => Object.values(assignments).includes(child.id));
        // Prefer the group member currently shown in the selected Pane, else any
        // placed child, else the first channel placeholder/terminal.
        targetId = (selectedChild ?? placedChild ?? children[0]).id;
      }
    }
    focusView(targetId);
  }, [focusView]);

  const selectPane = useCallback((paneId: PaneId) => {
    const current = stateRef.current;
    if (!collectPaneIds(current.root).includes(paneId)) return;
    const next = applyLayout(state => selectPaneInLayout(state, paneId));
    const assignment = next.assignments[paneId] ?? null;
    setActiveTab(assignment, { notifyBackend: true });
  }, [applyLayout, setActiveTab]);

  const splitPane = useCallback((paneId: PaneId, edge: SplitEdge) => {
    const next = applyLayout(current => {
      if (countPanes(current.root) >= MAX_WORKSPACE_PANES) return current;
      const panes = collectPaneIds(current.root);
      if (!panes.includes(paneId)) return current;
      return splitPaneInLayout(current, paneId, edge, makePaneId(current.root), makeSplitId(current.root));
    });
    if (next.selectedPaneId !== paneId) setActiveTab(next.assignments[next.selectedPaneId] ?? null, { notifyBackend: false });
  }, [applyLayout, setActiveTab]);

  const clearPane = useCallback((paneId: PaneId) => {
    const next = applyLayout(current => clearPaneInLayout(current, paneId));
    if (next.selectedPaneId === paneId) setActiveTab(null, { notifyBackend: true });
  }, [applyLayout, setActiveTab]);

  const closePane = useCallback((paneId: PaneId) => {
    const current = stateRef.current;
    const result = closePaneInLayout(current, paneId);
    if (!result) return;
    stateRef.current = result.state;
    setState(result.state);
    if (current.selectedPaneId === paneId) {
      setActiveTab(result.selectedSessionId, { notifyBackend: true });
    }
  }, [setActiveTab]);

  const resizeSplit = useCallback((splitId: string, ratio: number) => {
    applyLayout(current => setSplitRatioInLayout(current, splitId, ratio));
  }, [applyLayout]);

  const activateSession = useCallback((sessionId: string) => {
    focusInstance(sessionId);
  }, [focusInstance]);

  const assignViewToPane = useCallback((viewId: string, paneId?: PaneId) => {
    const current = stateRef.current;
    const targetPane = paneId && Object.prototype.hasOwnProperty.call(current.assignments, paneId)
      ? paneId
      : current.selectedPaneId;
    const alreadyAssignedPane = Object.entries(current.assignments).find(([, assigned]) => assigned === viewId)?.[0];
    let next = current;
    if (alreadyAssignedPane) {
      if (current.selectedPaneId !== alreadyAssignedPane) next = { ...current, selectedPaneId: alreadyAssignedPane };
    } else if (current.assignments[targetPane] !== viewId || current.selectedPaneId !== targetPane) {
      next = { ...current, assignments: { ...current.assignments, [targetPane]: viewId }, selectedPaneId: targetPane };
    }
    if (next !== stateRef.current) {
      stateRef.current = next;
      setState(next);
    }
    return targetPane;
  }, []);

  const connectRestoredGroup = useCallback(async (
    assetId: string,
    restoredTabs: TabInfo[],
    options: OpenAssetOptions,
  ): Promise<boolean> => {
    const tabs = sessionRef.current.tabs;
    const current = stateRef.current;
    const groupIds: string[] = [];
    for (const tab of restoredTabs) {
      if (tab.instanceGroupId && !groupIds.includes(tab.instanceGroupId)) groupIds.push(tab.instanceGroupId);
    }
    const preferredPane = options.paneId && Object.prototype.hasOwnProperty.call(current.assignments, options.paneId)
      ? options.paneId
      : current.selectedPaneId;
    const preferredAssignment = current.assignments[preferredPane] ?? null;
    const groupId = groupIds.find(id => tabs.some(tab => tab.instanceGroupId === id && tab.id === preferredAssignment))
      ?? groupIds.find(id => Object.values(current.assignments).some(viewId => tabs.some(tab => tab.instanceGroupId === id && tab.id === viewId)))
      ?? groupIds[0];
    if (!groupId) return false;
    const groupTabs = tabs.filter(tab => tab.instanceGroupId === groupId);
    const rootTab = groupTabs.find(tab => !tab.parentId);
    if (!rootTab) return false;
    // Saved channel placeholders own the logical slots for this group. The lowest slot is
    // created as the connector's first channel; the remaining slots are opened explicitly by
    // connectInstance after the root runtime exists (no auto-created channel 0 stealing Panes).
    const channelPlan = planGroupChannelMaterialization(groupTabs, rootTab.id);
    const savedChannelIndexes = channelPlan.initialChannelIndex === null
      ? []
      : [channelPlan.initialChannelIndex, ...channelPlan.remainingChannelIndexes];

    let detail;
    try {
      detail = await libraryRef.current.service.get(assetId);
    } catch (error) {
      reportError(formatAppError(error));
      return false;
    }

    // Focus an existing Pane in this group; channel-only groups focus a channel.
    let targetViewId: string | null = null;
    const selectedAssigned = current.assignments[preferredPane] ?? null;
    if (selectedAssigned && groupTabs.some(tab => tab.id === selectedAssigned)) {
      targetViewId = selectedAssigned;
    } else {
      for (const paneId of collectPaneIds(current.root)) {
        const assigned = current.assignments[paneId] ?? null;
        if (assigned && groupTabs.some(tab => tab.id === assigned)) { targetViewId = assigned; break; }
      }
    }
    if (!targetViewId) {
      // Channel-bearing groups focus a channel view (the root container has no
      // terminal content of its own); a plain root placeholder focuses itself.
      const channelTab = groupTabs.find(tab => tab.parentId);
      const focusTab = channelTab ?? rootTab;
      assignViewToPane(focusTab.id, preferredPane);
      targetViewId = focusTab.id;
    }
    focusView(targetViewId);

    const params = normalizeDetailParams(detail);
    const instanceOptions = resolveOptionsFromDetail(detail);
    const connectPromise = connectInstance({
      sessionId: rootTab.id,
      savedSessionId: assetId,
      preserveCaptured: false,
      endpoint: detail.endpoint,
      params,
      name: detail.name,
      pluginId: detail.pluginId,
      transferEnabled: instanceOptions.transferEnabled,
      transferProtocol: instanceOptions.transferProtocol,
      sendBarEnabled: instanceOptions.sendBarEnabled,
      instanceGroupId: groupId,
      initialChannelIndex: channelPlan.initialChannelIndex,
      channelIndexes: savedChannelIndexes,
      configRevision: detail.revision,
      definitionRevision: detail.definitionRevision,
    });
    const connectedId = await connectPromise;
    return Boolean(connectedId);
  }, [assignViewToPane, connectInstance, focusView, reportError]);

  const openTemporarySession = useCallback(async (request: TemporarySessionRequest): Promise<string | null> => {
    const sessionId = generateId();
    const groupId = generateId();
    const plugin = pluginRegistry.get(request.pluginId);
    const normalizedParams = plugin?.normalizeConnectionParams?.(request.params) ?? request.params;
    const options = pluginRegistry.resolveSessionOptions(request.pluginId, {
      transferEnabled: request.transferEnabled,
      transferProtocol: request.transferProtocol,
      sendBarEnabled: request.sendBarEnabled,
    });
    const targetPane = stateRef.current.selectedPaneId;
    const connectPromise = connectInstance({
      sessionId,
      savedSessionId: null,
      preserveCaptured: false,
      endpoint: request.endpoint,
      params: normalizedParams,
      name: request.name,
      pluginId: request.pluginId,
      transferEnabled: options.transferEnabled,
      transferProtocol: options.transferProtocol,
      sendBarEnabled: options.sendBarEnabled,
      instanceGroupId: groupId,
    });
    assignViewToPane(sessionId, targetPane);
    setActiveTab(sessionId, { notifyBackend: false });
    const connectedId = await connectPromise;
    if (!connectedId) {
      removeInstanceTabs([sessionId]);
      return null;
    }
    return connectedId;
  }, [assignViewToPane, connectInstance, removeInstanceTabs, setActiveTab]);

  /**
   * `availability: "always"` workspaces (TFTP / iperf / FTP workbench) do not
   * have a backend connect handle. An explicit Open of a restored placeholder
   * therefore turns it into an offline-opened workbench in place: no
   * connect_session, no credential access, no plugin runtime store registration.
   */
  const openRestoredOfflineWorkbench = useCallback(async (
    assetId: string,
    restoredTabs: TabInfo[],
    options: OpenAssetOptions,
  ): Promise<boolean> => {
    const tabs = sessionRef.current.tabs;
    const current = stateRef.current;
    const groupIds: string[] = [];
    for (const tab of restoredTabs) {
      if (tab.instanceGroupId && !groupIds.includes(tab.instanceGroupId)) groupIds.push(tab.instanceGroupId);
    }
    const preferredPane = options.paneId && Object.prototype.hasOwnProperty.call(current.assignments, options.paneId)
      ? options.paneId
      : current.selectedPaneId;
    const preferredAssignment = current.assignments[preferredPane] ?? null;
    const groupId = groupIds.find(id => tabs.some(tab => tab.instanceGroupId === id && tab.id === preferredAssignment))
      ?? groupIds[0];
    if (!groupId) return false;
    const groupTabs = tabs.filter(tab => tab.instanceGroupId === groupId);
    const rootTab = groupTabs.find(tab => !tab.parentId);
    if (!rootTab) return false;
    let detail;
    try {
      detail = await libraryRef.current.service.get(assetId);
    } catch (error) {
      reportError(formatAppError(error));
      return false;
    }
    const params = normalizeDetailParams(detail);
    const instanceOptions = resolveOptionsFromDetail(detail);
    let targetViewId: string | null = Object.values(stateRef.current.assignments).includes(rootTab.id) ? rootTab.id : null;
    if (!targetViewId) {
      assignViewToPane(rootTab.id, preferredPane);
      targetViewId = rootTab.id;
    }
    focusView(targetViewId);
    patchTabMeta(rootTab.id, {
      restored: false,
      offlineOpened: true,
      runtimeId: null,
      state: "disconnected",
      name: detail.name,
      endpoint: detail.endpoint,
      pluginId: detail.pluginId,
      connection_type: detail.pluginId,
      params,
      transferEnabled: instanceOptions.transferEnabled,
      transferProtocol: instanceOptions.transferProtocol,
      sendBarEnabled: instanceOptions.sendBarEnabled,
      savedSessionId: assetId,
      configRevision: detail.revision,
      definitionRevision: detail.definitionRevision,
    });
    void libraryRef.current.service.markUsed(assetId).catch(error => {
      console.warn("SessionLibrary: markUsed failed", error);
    });
    return true;
  }, [assignViewToPane, focusView, patchTabMeta, reportError]);

  const openAsset = useCallback(async (assetId: string, options: OpenAssetOptions = {}): Promise<boolean> => {
    // Bind an implicit target Pane at click time. The async library fetch must not let a later
    // Pane selection redirect this open while a second request computes a different coalescing
    // key and runs independently.
    const targetPaneId = options.paneId ?? stateRef.current.selectedPaneId;
    const inFlightKey = openAssetInFlightKey(assetId, options, targetPaneId);
    const existingRequest = openInFlightRef.current.get(inFlightKey);
    if (existingRequest) return existingRequest;
    const work = (async (): Promise<boolean> => {
      const scopedOptions: OpenAssetOptions = options.paneId === targetPaneId
        ? options
        : { ...options, paneId: targetPaneId };
      const currentLibrary = libraryRef.current;
      const summary = chooseSummary(currentLibrary.snapshot, assetId);
      if (!summary) {
        reportError(i18n.t("sessionLibrary.assetMissing", {
          defaultValue: "This saved session no longer exists in the library.",
        }));
        return false;
      }
      const tabs = sessionRef.current.tabs;
      const bound = tabs.filter(tab => tab.savedSessionId === assetId);
      const live = bound.filter(isLiveOrOpenedInstance);
      const restored = bound.filter(tab => tab.restored);

      if (!scopedOptions.newInstance) {
        // A Pane-scoped open (restored-pane Connect or an explicit target Pane) must
        // first reconnect that Pane's own placeholder group. Generic live-instance
        // focus would otherwise jump to a different Pane working on the same asset.
        const paneAssignment = scopedOptions.paneId ? stateRef.current.assignments[scopedOptions.paneId] ?? null : null;
        const paneRestored = paneAssignment ? restored.find(tab => tab.id === paneAssignment) : null;
        if (paneRestored) {
          const restoredPlugin = pluginRegistry.get(summary.pluginId);
          if (restoredPlugin?.workspace?.availability === "always" && scopedOptions.connect !== true) {
            return openRestoredOfflineWorkbench(assetId, restored, scopedOptions);
          }
          const ok = await connectRestoredGroup(assetId, restored, scopedOptions);
          if (ok) return true;
          // Stay on the explicit placeholder; never substitute another group/instance.
          return false;
        }
        if (live.length > 0) {
          const candidate = [...live].sort((left, right) => {
            const leftTime = left.connectedAt ?? 0;
            const rightTime = right.connectedAt ?? 0;
            if (leftTime !== rightTime) return rightTime - leftTime;
            if ((left.offlineOpened ? 1 : 0) !== (right.offlineOpened ? 1 : 0)) return (right.offlineOpened ? 1 : 0) - (left.offlineOpened ? 1 : 0);
            return tabs.indexOf(right) - tabs.indexOf(left);
          })[0];
          focusInstance(candidate.id);
          return true;
        }
        if (restored.length > 0) {
          const restoredPlugin = pluginRegistry.get(summary.pluginId);
          if (restoredPlugin?.workspace?.availability === "always" && scopedOptions.connect !== true) {
            return openRestoredOfflineWorkbench(assetId, restored, scopedOptions);
          }
          const ok = await connectRestoredGroup(assetId, restored, scopedOptions);
          if (ok) return true;
          // If the restored placeholder failed to connect, stay on the placeholder
          // (no implicit new instance / target substitution).
          return false;
        }
      }

      const plugin = pluginRegistry.get(summary.pluginId);
      let detail;
      try {
        detail = await currentLibrary.service.get(assetId);
      } catch (error) {
        reportError(formatAppError(error));
        return false;
      }
      const params = normalizeDetailParams(detail);
      const instanceOptions = resolveOptionsFromDetail(detail);
      const sessionId = generateId();
      const groupId = generateId();
      const availability = plugin?.workspace?.availability;
      const openOffline = availability === "always" && scopedOptions.connect !== true;
      const baseTab: TabInfo = {
        id: sessionId,
        runtimeId: null,
        name: detail.name,
        connection_type: detail.pluginId,
        endpoint: detail.endpoint,
        state: openOffline ? "disconnected" : "connecting",
        pluginId: detail.pluginId,
        params,
        stats: { txBytes: 0, rxBytes: 0 },
        connectedAt: null,
        transferEnabled: instanceOptions.transferEnabled,
        transferProtocol: instanceOptions.transferProtocol,
        sendBarEnabled: instanceOptions.sendBarEnabled,
        parentId: null,
        elevated: false,
        isContainer: false,
        savedSessionId: assetId,
        instanceGroupId: groupId,
        restored: false,
        offlineOpened: openOffline,
        configRevision: detail.revision,
        definitionRevision: detail.definitionRevision,
      };

      if (openOffline) {
        registerOfflineInstance(baseTab, false);
        assignViewToPane(sessionId, scopedOptions.paneId);
        setActiveTab(sessionId, { notifyBackend: false });
        void currentLibrary.service.markUsed(assetId).catch(error => {
          console.warn("SessionLibrary: markUsed failed", error);
        });
        return true;
      }

      const connectPromise = connectInstance({
        sessionId,
        savedSessionId: assetId,
        preserveCaptured: false,
        endpoint: detail.endpoint,
        params,
        name: detail.name,
        pluginId: detail.pluginId,
        transferEnabled: instanceOptions.transferEnabled,
        transferProtocol: instanceOptions.transferProtocol,
        sendBarEnabled: instanceOptions.sendBarEnabled,
        instanceGroupId: groupId,
        configRevision: detail.revision,
        definitionRevision: detail.definitionRevision,
      });
      assignViewToPane(sessionId, scopedOptions.paneId);
      setActiveTab(sessionId, { notifyBackend: false });
      const connectedId = await connectPromise;
      return Boolean(connectedId);
    })();
    openInFlightRef.current.set(inFlightKey, work);
    try {
      return await work;
    } finally {
      openInFlightRef.current.delete(inFlightKey);
    }
  }, [assignViewToPane, connectInstance, connectRestoredGroup, focusInstance, openRestoredOfflineWorkbench, registerOfflineInstance, reportError, setActiveTab]);

  const connectRestoredView = useCallback(async (viewId: string): Promise<boolean> => {
    const tab = sessionRef.current.tabs.find(item => item.id === viewId);
    if (!tab?.restored || !tab.savedSessionId) return false;
    const paneId = Object.entries(stateRef.current.assignments)
      .find(([, assigned]) => assigned === viewId)?.[0];
    return openAsset(tab.savedSessionId, paneId ? { paneId } : {});
  }, [openAsset]);

  const reconnectInstance = useCallback(async (instanceId: string, mode: "original" | "latest"): Promise<boolean> => {
    let tab = sessionRef.current.tabs.find(item => item.id === instanceId);
    if (!tab) return false;
    if (tab.restored) {
      if (!tab.savedSessionId) return false;
      return connectRestoredView(instanceId);
    }
    // An explicit apply-latest stops the workspace-owned roles and disconnects the
    // handle first; the reducer may not have published `disconnected` to this
    // ref when the caller immediately asks to reconnect. Wait for that brief
    // transition instead of returning false and leaving the instance stopped.
    if (tab.state === "disconnecting") {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const latest = sessionRef.current.tabs.find(item => item.id === instanceId);
        if (!latest) return false;
        if (latest.state !== "disconnecting") {
          tab = latest;
          break;
        }
      }
    }
    if (tab.state === "connected" || tab.state === "connecting") return true;
    if (tab.state !== "disconnected") return false;

    if (mode === "original") {
      const connectedId = await reconnectSession(instanceId, tab.elevated === true);
      return Boolean(connectedId);
    }

    // Apply latest saved configuration and reconnect the same SessionId.
    if (!tab.savedSessionId) {
      reportError(i18n.t("sessionLibrary.latestUnavailableTemporary", {
        defaultValue: "This instance is no longer linked to a saved session; apply latest configuration is unavailable.",
      }));
      return false;
    }
    let detail;
    try {
      detail = await libraryRef.current.service.get(tab.savedSessionId);
    } catch (error) {
      reportError(formatAppError(error));
      return false;
    }
    const params = normalizeDetailParams(detail);
    const instanceOptions = resolveOptionsFromDetail(detail);
    const connectedId = await connectInstance({
      sessionId: tab.id,
      savedSessionId: tab.savedSessionId,
      preserveCaptured: false,
      endpoint: detail.endpoint,
      params,
      name: detail.name,
      pluginId: detail.pluginId,
      transferEnabled: instanceOptions.transferEnabled,
      transferProtocol: instanceOptions.transferProtocol,
      sendBarEnabled: instanceOptions.sendBarEnabled,
      initialElevated: tab.elevated === true,
      instanceGroupId: tab.instanceGroupId ?? null,
      configRevision: detail.revision,
      definitionRevision: detail.definitionRevision,
    });
    return Boolean(connectedId);
  }, [connectInstance, connectRestoredView, openAsset, reconnectSession, reportError]);

  const hasPendingUpdate = useCallback((instanceId: string): boolean => {
    const tab = sessionRef.current.tabs.find(item => item.id === instanceId);
    if (!tab || tab.restored || !tab.savedSessionId) return false;
    if (typeof tab.configRevision !== "number") return false;
    const summary = chooseSummary(libraryRef.current.snapshot, tab.savedSessionId);
    return Boolean(summary && summary.revision > tab.configRevision);
  }, []);

  const moveViewToPane = useCallback((viewId: string, targetPaneId: PaneId): boolean => {
    const current = stateRef.current;
    if (!tabsRef.current.some(tab => tab.id === viewId)) return false;
    if (!Object.prototype.hasOwnProperty.call(current.assignments, targetPaneId)) return false;
    const sourcePane = Object.entries(current.assignments).find(([, assigned]) => assigned === viewId)?.[0] ?? null;
    if (sourcePane === targetPaneId) {
      focusView(viewId);
      return true;
    }
    const targetView = current.assignments[targetPaneId] ?? null;
    const assignments = { ...current.assignments, [targetPaneId]: viewId };
    if (sourcePane) assignments[sourcePane] = targetView;
    const next: SplitLayoutState = { ...current, assignments, selectedPaneId: targetPaneId };
    stateRef.current = next;
    setState(next);
    setActiveTab(viewId, { notifyBackend: true });
    return true;
  }, [focusView, setActiveTab]);

  const paneRects = useMemo(() => computePaneRects(state.root), [state.root]);
  const dividers = useMemo(() => computeDividerGeometries(state.root), [state.root]);
  const paneCount = useMemo(() => countPanes(state.root), [state.root]);
  const sessionToPane = useMemo(() => {
    const result: Record<string, PaneId> = {};
    for (const [paneId, viewId] of Object.entries(state.assignments)) {
      if (viewId) result[viewId] = paneId;
    }
    return result;
  }, [state.assignments]);

  const value = useMemo<SplitLayoutContextValue>(() => ({
    state,
    paneRects,
    dividers,
    paneCount,
    sessionToPane,
    selectPane,
    splitPane,
    clearPane,
    closePane,
    resizeSplit,
    activateSession,
    focusInstance,
    focusView,
    openAsset,
    connectRestoredView,
    openTemporarySession,
    reconnectInstance,
    moveViewToPane,
    setWorkspacePersistenceSuspended,
    hasPendingUpdate,
  }), [
    state,
    paneRects,
    dividers,
    paneCount,
    sessionToPane,
    selectPane,
    splitPane,
    clearPane,
    closePane,
    resizeSplit,
    activateSession,
    focusInstance,
    focusView,
    openAsset,
    connectRestoredView,
    openTemporarySession,
    reconnectInstance,
    moveViewToPane,
    setWorkspacePersistenceSuspended,
    hasPendingUpdate,
  ]);

  return <SplitLayoutContext.Provider value={value}>{children}</SplitLayoutContext.Provider>;
}

export function useSplitLayout(): SplitLayoutContextValue {
  const value = useContext(SplitLayoutContext);
  if (!value) throw new Error("useSplitLayout must be used within SplitLayoutProvider");
  return value;
}

export function getSessionPane(layout: SplitLayoutState, sessionId: string): PaneId | null {
  return Object.entries(layout.assignments).find(([, viewId]) => viewId === sessionId)?.[0] ?? null;
}

export type { LayoutNode, PaneId, PaneRect, SplitEdge, SplitLayoutState, ConnectInstanceRequest };
