import { createContext, useContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { pluginRegistry } from "../core/plugin-registry";
import { formatAppError } from "../utils/appError";
import { releaseSessionStore } from "../hooks/usePluginSessionStore";
import i18n from "../i18n";
import { AsyncRequestScope } from "../core/session-lifecycle";
import { decodeBase64, encodeBase64 } from "../utils/byteCodec";
import { sessionLibraryService } from "../services/sessionLibraryService";
import type { AssetSummaryPatch } from "./workspaceRestore";
import {
  evaluateDisconnectGuard,
  resolveRootSessionId,
  type DisconnectGuardDecision,
  type DisconnectGuardOptions,
} from "../core/runtime-guard";
import { getRuntimeGuardSummary } from "../services/runtimeGuardService";

import {
  initialSessionState, sessionReducer,
  type SessionAction, type SessionState, type TabInfo,
  type DisconnectInfo, type ConnectionTypeInfo, type EndpointInfo,
} from "../core/session-state";
export type { TabInfo, SessionStats, ConnectionStatus, DisconnectInfo, ConnectOptions, ConnectionTypeInfo, EndpointInfo } from "../core/session-state";
export type { DisconnectGuardDecision, DisconnectGuardOptions } from "../core/runtime-guard";

// ── Types ───────────────────────────────────────────

export interface ConnectInstanceRequest {
  /** Runtime SessionId (or a restored root placeholder id) this operation targets. */
  sessionId: string;
  savedSessionId?: string | null;
  preserveCaptured?: boolean;
  endpoint: string;
  params: Record<string, unknown>;
  name?: string;
  pluginId: string;
  transferEnabled?: boolean;
  transferProtocol?: string;
  sendBarEnabled?: boolean;
  initialElevated?: boolean;
  /** Connection group for a brand-new independent instance; existing rows keep theirs. */
  instanceGroupId?: string | null;
  configRevision?: number | null;
  definitionRevision?: number | null;
}

interface SessionContextValue {
  state: SessionState;
  fetchConnectionTypes: () => Promise<void>;
  refreshEndpoints: (pluginId?: string, force?: boolean) => Promise<void>;
  /** Low-level connect for a new/restored/disconnected instance (does not create assets). */
  connectInstance: (request: ConnectInstanceRequest) => Promise<string | null>;
  /** Reconnect a disconnected instance using its captured target (original semantics). */
  reconnectSession: (sessionId: string, initialElevated?: boolean) => Promise<string | null>;
  /**
   * Disconnect a live view through the unified active-task preflight (D25).
   * `skipTaskGuard` is only for flows whose own dialog already confirmed
   * stopping tasks (delete "disconnect and delete").
   */
  disconnect: (sessionId: string, options?: DisconnectGuardOptions) => Promise<boolean>;
  /**
   * Run only the shared task preflight (for workspace-owned menu disconnects
   * that stop plugin roles before releasing the underlying Session handle).
   */
  confirmDisconnectGuard: (sessionId: string) => Promise<boolean>;
  /** App registers the single shared task-confirm surface; null clears it. */
  setDisconnectTaskConfirmHandler: (handler: ((decision: DisconnectGuardDecision) => Promise<boolean>) | null) => void;
  /** Remove runtime/opened tabs and release their plugin stores (no library changes). */
  removeInstanceTabs: (sessionIds: string[]) => void;
  /** Remove one view tab and release store (quick-connect failure cleanup). */
  removeTab: (sessionId: string) => void;
  detachSavedAssets: (savedSessionIds: string[], options?: { removeInstances?: boolean }) => void;
  bindInstanceToAsset: (
    sessionId: string,
    savedSessionId: string,
    configRevision?: number | null,
    definitionRevision?: number | null,
  ) => Promise<boolean>;
  patchTabMeta: (sessionId: string, patch: Partial<TabInfo>) => void;
  registerOfflineInstance: (tab: TabInfo, activate?: boolean) => void;
  restoreWorkspaceTabs: (tabs: TabInfo[], activeTabId: string | null) => void;
  syncAssetSummaries: (assets: AssetSummaryPatch[]) => void;
  setActiveTab: (sessionId: string | null, options?: { notifyBackend?: boolean }) => void;
  sendData: (sessionId: string, data: string | Uint8Array) => Promise<void>;
  switchTab: (sessionId: string | null) => Promise<void>;
  patchSessionParams: (sessionId: string, params: Record<string, unknown>) => void;
  /** Compatibility helper for plugin-owned config normalization (Modbus); updates the asset without reconnecting. */
  reconfigureSession: (sessionId: string, endpoint: string, params: Record<string, unknown>, name?: string, transferEnabled?: boolean, transferProtocol?: string, sendBarEnabled?: boolean, pluginId?: string) => Promise<void>;
  openChannel: (parentSessionId: string, elevated?: boolean) => Promise<string | null>;
  closeChannel: (channelId: string, parentId: string) => Promise<void>;
  /** Single terminal data consumer. Pass null when the consumer unmounts. */
  onSessionData: (callback: ((sessionId: string, data: Uint8Array) => void) | null) => void;
  /** Single local-echo consumer. Pass null when the consumer unmounts. */
  onDataSent: (callback: ((sessionId: string, data: Uint8Array) => void) | null) => void;
  subscribeDataSent: (callback: (sessionId: string, data: Uint8Array) => void) => () => void;
  isSessionConnected: (sessionId: string) => boolean;
  isSessionRuntimeCurrent: (sessionId: string, runtimeId: string) => boolean;
  getSessionRuntimeId: (sessionId: string) => string | null;
  sendToTarget: (containerId: string, data: string | Uint8Array) => Promise<void>;
  updateSessionStats: (sessionId: string, txBytes: number, rxBytes: number, rxPackets?: number, txPackets?: number) => void;
  onSessionDisconnect: (callback: (sessionId: string, reason?: string) => void) => void;
  clearError: () => void;
  reportError: (message: string) => void;
  startSessionLog: (sessionId: string) => Promise<string>;
  stopSessionLog: (sessionId: string) => Promise<void>;
  loggingSessions: Set<string>;
  logStatuses: Map<string, { fileName: string; bytesWritten: number }>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

interface SessionConnectedPayload {
  session_id: string;
  runtime_id: string;
  saved_session_id?: string | null;
  endpoint: string;
  connection_type?: string;
  plugin_id: string;
  name?: string;
  params?: Record<string, unknown>;
  connected_at?: number | null;
  transfer_enabled?: boolean;
  transfer_protocol?: string | null;
  send_bar_enabled?: boolean;
  parent_id?: string | null;
  channel_index?: number;
  elevated?: boolean;
  is_container?: boolean;
  definition_revision?: number | null;
  savedSessionId?: string | null;
}

interface SessionDisconnectedPayload {
  session_id: string;
  runtime_id: string;
  reason?: string;
  disconnect_info?: DisconnectInfo;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(initialSessionState);
  const stateRef = useRef(state);
  const dispatch = useCallback((action: SessionAction) => {
    const next = sessionReducer(stateRef.current, action);
    stateRef.current = next;
    setState(next);
  }, []);
  const operationScopes = useRef(new Map<string, AsyncRequestScope>());
  const pendingOperations = useRef(new Set<string>());
  const disconnectConfirmHandlerRef = useRef<((decision: DisconnectGuardDecision) => Promise<boolean>) | null>(null);
  const disconnectPreflightRef = useRef(new Set<string>());
  const scopeFor = (sessionId: string) => {
    let scope = operationScopes.current.get(sessionId);
    if (!scope) { scope = new AsyncRequestScope(); operationScopes.current.set(sessionId, scope); }
    return scope;
  };
  const dataCallbackRef = useRef<((sessionId: string, data: Uint8Array) => void) | null>(null);
  const sentDataCallbackRef = useRef<((sessionId: string, data: Uint8Array) => void) | null>(null);
  const sentDataSubscribersRef = useRef<Set<(sessionId: string, data: Uint8Array) => void>>(new Set());
  const disconnectCallbackRef = useRef<((sessionId: string, reason?: string) => void) | null>(null);
  const tabsRef = { get current() { return stateRef.current.tabs; } };
  const lastActiveChildRef = useRef<Map<string, string>>(new Map());
  const endpointRefreshesRef = useRef<Map<string, Promise<EndpointInfo[]>>>(new Map());
  const endpointRefreshCompletedAtRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const activeId = state.activeTabId;
    if (!activeId) return;
    const activeTab = state.tabs.find(tab => tab.id === activeId);
    if (activeTab?.parentId) lastActiveChildRef.current.set(activeTab.parentId, activeTab.id);
  }, [state.activeTabId, state.tabs]);

  const [loggingSessions, setLoggingSessions] = useState<Set<string>>(new Set());
  const [logStatuses, setLogStatuses] = useState<Map<string, { fileName: string; bytesWritten: number }>>(new Map());

  const startSessionLog = useCallback(async (sessionId: string): Promise<string> => {
    try {
      await invoke<string>("start_session_log", { sessionId });
      setLoggingSessions(prev => new Set(prev).add(sessionId));
      const statuses: Array<{ session_id: string; file_name: string; bytes_written: number }> = await invoke("get_log_status");
      setLogStatuses(new Map(statuses.map(s => [s.session_id, { fileName: s.file_name, bytesWritten: s.bytes_written }])));
      return sessionId;
    } catch (e) {
      dispatch({
        type: "SET_ERROR",
        error: i18n.t("session.startLogFailed", { error: formatAppError(e) }),
      });
      throw e;
    }
  }, []);

  const stopSessionLog = useCallback(async (sessionId: string) => {
    try {
      await invoke("stop_session_log", { sessionId });
      setLoggingSessions(prev => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
      setLogStatuses(prev => {
        const next = new Map(prev);
        next.delete(sessionId);
        return next;
      });
    } catch (e) {
      dispatch({
        type: "SET_ERROR",
        error: i18n.t("session.stopLogFailed", { error: formatAppError(e) }),
      });
    }
  }, []);

  const fetchConnectionTypes = useCallback(async () => {
    try {
      const types = await invoke<ConnectionTypeInfo[]>("get_connection_types");
      dispatch({ type: "SET_CONNECTION_TYPES", types });
    } catch (e) {
      dispatch({ type: "SET_ERROR", error: formatAppError(e) });
    }
  }, []);

  const refreshEndpoints = useCallback(async (pluginId?: string, force = false) => {
    const discoverableIds = pluginRegistry.getByCapability("endpoint_discovery").map(plugin => plugin.manifest.id);
    const pluginIds = pluginId ? (discoverableIds.includes(pluginId) ? [pluginId] : []) : discoverableIds;
    await Promise.all(pluginIds.map(async currentPluginId => {
      const lastCompleted = endpointRefreshCompletedAtRef.current.get(currentPluginId) ?? 0;
      if (!force && Date.now() - lastCompleted < 5000) return;
      let pending = endpointRefreshesRef.current.get(currentPluginId);
      if (!pending) {
        pending = invoke<EndpointInfo[]>("enumerate_endpoints", { pluginId: currentPluginId });
        endpointRefreshesRef.current.set(currentPluginId, pending);
      }
      try {
        const endpoints = await pending;
        endpointRefreshCompletedAtRef.current.set(currentPluginId, Date.now());
        dispatch({ type: "REPLACE_ENDPOINTS_FOR_PLUGIN", pluginId: currentPluginId, endpoints });
      } catch (e) {
        console.warn(`Endpoint discovery failed for ${currentPluginId}:`, e);
      } finally {
        if (endpointRefreshesRef.current.get(currentPluginId) === pending) endpointRefreshesRef.current.delete(currentPluginId);
      }
    }));
  }, []);

  const connectInstance = useCallback(async (request: ConnectInstanceRequest): Promise<string | null> => {
    const sessionId = request.sessionId;
    const pluginId = request.pluginId;
    const plugin = pluginRegistry.get(pluginId);
    const normalizedParams = plugin?.normalizeConnectionParams?.(request.params) ?? request.params;
    const sessionOptions = pluginRegistry.resolveSessionOptions(pluginId, {
      transferEnabled: request.transferEnabled,
      transferProtocol: request.transferProtocol,
      sendBarEnabled: request.sendBarEnabled,
    });
    const existingTab = tabsRef.current.find(tab => tab.id === sessionId);
    if (pendingOperations.current.has(sessionId)) return null;
    if (existingTab && existingTab.state !== "disconnected") return null;

    const isCurrent = scopeFor(sessionId).begin();
    pendingOperations.current.add(sessionId);
    dispatch({ type: "SET_ERROR", error: null });

    // Protocol-owned connection preflight runs before the runtime handle exists. Network uses it
    // to install its session/runtime event cursors before the backend can emit connected, peer and
    // early-data events; TFTP uses the same hook for its exposure confirmation. Skipping this on a
    // freshly opened asset (as opposed to only on reconnect) loses early bytes and peer routing.
    if (plugin?.reconnectGuard) {
      try {
        const guard = await plugin.reconnectGuard({
          sessionId,
          endpoint: request.endpoint,
          params: normalizedParams,
        });
        if (!guard.ok) {
          if (isCurrent()) dispatch({ type: "SET_ERROR", error: guard.message });
          pendingOperations.current.delete(sessionId);
          return null;
        }
      } catch (error) {
        if (isCurrent()) {
          dispatch({ type: "SET_ERROR", error: plugin.formatSessionError?.(error, "connect") ?? formatAppError(error) });
        }
        pendingOperations.current.delete(sessionId);
        return null;
      }
    }

    const savedSessionId = request.savedSessionId !== undefined
      ? request.savedSessionId
      : (existingTab?.savedSessionId ?? null);
    const instanceGroupId = existingTab?.instanceGroupId
      ?? request.instanceGroupId
      ?? sessionId;
    const name = request.name ?? existingTab?.name
      ?? pluginRegistry.getSessionDefaultName(pluginId, normalizedParams, request.endpoint);
    const connectingTab: TabInfo = {
      ...(existingTab ?? {}),
      id: sessionId,
      runtimeId: existingTab?.runtimeId ?? null,
      name,
      connection_type: pluginId,
      endpoint: request.endpoint,
      state: "connecting",
      pluginId,
      params: normalizedParams,
      stats: existingTab?.stats ?? { txBytes: 0, rxBytes: 0 },
      connectedAt: existingTab?.connectedAt ?? null,
      disconnectInfo: undefined,
      transferEnabled: sessionOptions.transferEnabled,
      transferProtocol: sessionOptions.transferProtocol,
      sendBarEnabled: sessionOptions.sendBarEnabled,
      parentId: existingTab?.parentId ?? null,
      channelIndex: existingTab?.channelIndex,
      elevated: request.initialElevated ? true : existingTab?.elevated,
      isContainer: existingTab?.isContainer,
      savedSessionId,
      instanceGroupId,
      restored: false,
      offlineOpened: existingTab?.offlineOpened ?? false,
      configRevision: request.configRevision !== undefined ? request.configRevision : (existingTab?.configRevision ?? null),
      definitionRevision: request.definitionRevision !== undefined ? request.definitionRevision : (existingTab?.definitionRevision ?? null),
    };
    dispatch({ type: "TAB_CONNECTING", tab: connectingTab, activate: false });

    try {
      return await invoke<string>("connect_session", {
        request: {
          endpoint: request.endpoint,
          params: normalizedParams,
          name,
          pluginId,
          transferEnabled: sessionOptions.transferEnabled,
          transferProtocol: sessionOptions.transferProtocol ?? null,
          sendBarEnabled: sessionOptions.sendBarEnabled,
          sessionId,
          initialElevated: request.initialElevated ?? false,
          savedSessionId,
          preserveCaptured: request.preserveCaptured === true,
        },
      });
    } catch (e) {
      if (isCurrent() && tabsRef.current.find(tab => tab.id === sessionId)?.state === "connecting") {
        if (existingTab) {
          // Failed reconnect/restore returns to the exact pre-attempt instance so a
          // preserved retry keeps its captured target and an offline-opened or
          // restored placeholder keeps its original state/labels.
          dispatch({ type: "PATCH_TAB_META", id: sessionId, patch: { ...existingTab, state: "disconnected", runtimeId: null } });
        } else {
          dispatch({ type: "SET_TAB_STATE", id: sessionId, state: "disconnected" });
        }
        const error = plugin?.formatSessionError?.(e, "connect") ?? formatAppError(e);
        dispatch({ type: "SET_ERROR", error });
      }
      return null;
    } finally {
      if (isCurrent()) pendingOperations.current.delete(sessionId);
    }
  }, []);

  const reconnectSession = useCallback(async (sessionId: string, initialElevated = false): Promise<string | null> => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab || tab.state !== "disconnected" || tab.restored || !tab.params) return null;
    // A backend runtime handle only exists after a successful connection. Offline-
    // opened workbenches and failed first attempts have no captured handle yet, so
    // their first connect must use the latest saved config (or the supplied
    // temporary params) instead of the preserved-capture mismatch path. Save As
    // from a temporary instance binds that existing handle in the backend.
    const hasCapturedHandle = tab.connectedAt !== null && tab.connectedAt !== undefined;
    if (!hasCapturedHandle && tab.savedSessionId) {
      try {
        const detail = await sessionLibraryService.get(tab.savedSessionId);
        const plugin = pluginRegistry.get(detail.pluginId);
        const params = plugin?.normalizeConnectionParams?.(detail.params) ?? detail.params;
        const options = pluginRegistry.resolveSessionOptions(detail.pluginId, {
          transferEnabled: detail.transferEnabled,
          transferProtocol: detail.transferProtocol ?? undefined,
          sendBarEnabled: detail.sendBarEnabled,
        });
        return connectInstance({
          sessionId: tab.id,
          savedSessionId: tab.savedSessionId,
          preserveCaptured: false,
          endpoint: detail.endpoint,
          params,
          name: detail.name,
          pluginId: detail.pluginId,
          transferEnabled: options.transferEnabled,
          transferProtocol: options.transferProtocol,
          sendBarEnabled: options.sendBarEnabled,
          initialElevated: initialElevated || tab.elevated === true,
          instanceGroupId: tab.instanceGroupId ?? null,
          configRevision: detail.revision,
          definitionRevision: detail.definitionRevision,
        });
      } catch (error) {
        dispatch({ type: "SET_ERROR", error: formatAppError(error) });
        return null;
      }
    }
    return connectInstance({
      sessionId: tab.id,
      savedSessionId: tab.savedSessionId ?? null,
      preserveCaptured: hasCapturedHandle,
      endpoint: tab.endpoint,
      params: tab.params,
      name: tab.name,
      pluginId: tab.pluginId,
      transferEnabled: tab.transferEnabled,
      transferProtocol: tab.transferProtocol,
      sendBarEnabled: tab.sendBarEnabled,
      initialElevated: initialElevated || tab.elevated === true,
      instanceGroupId: tab.instanceGroupId ?? null,
      configRevision: tab.configRevision ?? null,
      definitionRevision: tab.definitionRevision ?? null,
    });
  }, [connectInstance]);

  const setDisconnectTaskConfirmHandler = useCallback((handler: ((decision: DisconnectGuardDecision) => Promise<boolean>) | null) => {
    disconnectConfirmHandlerRef.current = handler;
  }, []);

  const confirmDisconnectGuard = useCallback(async (sessionId: string): Promise<boolean> => {
    if (disconnectPreflightRef.current.has(sessionId)) return false;
    disconnectPreflightRef.current.add(sessionId);
    try {
      const rootSessionId = resolveRootSessionId(tabsRef.current, sessionId);
      let summary: Awaited<ReturnType<typeof getRuntimeGuardSummary>>;
      try {
        summary = await getRuntimeGuardSummary();
      } catch (error) {
        dispatch({
          type: "SET_ERROR",
          error: i18n.t("session.guardCheckFailed", { error: formatAppError(error) }),
        });
        return false;
      }
      const decision = evaluateDisconnectGuard(summary, rootSessionId);
      if (!decision.shouldPrompt) return true;
      const handler = disconnectConfirmHandlerRef.current;
      if (!handler) return false;
      try {
        return await handler(decision);
      } catch (error) {
        console.warn("Disconnect task confirmation failed:", error);
        return false;
      }
    } finally {
      disconnectPreflightRef.current.delete(sessionId);
    }
  }, [dispatch]);

  const disconnect = useCallback(async (sessionId: string, options?: DisconnectGuardOptions): Promise<boolean> => {
    const initialTab = tabsRef.current.find(item => item.id === sessionId);
    if (initialTab?.state === "disconnected") return true;
    if (!initialTab?.runtimeId || initialTab.state !== "connected" || pendingOperations.current.has(sessionId)) return false;
    if (!options?.skipTaskGuard) {
      const allowed = await confirmDisconnectGuard(sessionId);
      if (!allowed) return false;
      // The runtime may have disconnected/changed ownership while the task
      // confirmation was open; reconcile against the latest local projection.
      const latest = tabsRef.current.find(item => item.id === sessionId);
      if (latest?.state === "disconnected") return true;
      if (!latest?.runtimeId || latest.state !== "connected" || latest.runtimeId !== initialTab.runtimeId || pendingOperations.current.has(sessionId)) return false;
    }
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab?.runtimeId || tab.state !== "connected" || pendingOperations.current.has(sessionId)) return false;
    const isCurrent = scopeFor(sessionId).begin();
    pendingOperations.current.add(sessionId);
    dispatch({ type: "SET_TAB_STATE", id: sessionId, state: "disconnecting" });
    try {
      const ack = await invoke<{ session_id: string; runtime_id: string }>("disconnect_session", {
        sessionId,
        runtimeId: tab.runtimeId,
        // Reaching this point means the shared task guard (or a delete flow's own explicit
        // confirmation) already confirmed stopping active work. The backend still authoritatively
        // rejects stale/race work that appeared after confirmation.
        stopActiveWork: true,
      });
      if (!isCurrent() || tabsRef.current.find(item => item.id === sessionId)?.runtimeId !== ack.runtime_id) return false;
      dispatch({ type: "SESSION_DISCONNECTED", id: sessionId, runtimeId: ack.runtime_id });
      return true;
    } catch (error) {
      // Reconcile from the authoritative runtime snapshot, never infer connected from failure.
      try {
        const snapshot = await invoke<Array<{ id: string; runtimeId: string; state: string }>>("get_tabs");
        const pending = tabsRef.current.find(item => item.id === sessionId);
        if (isCurrent() && pending?.runtimeId === tab.runtimeId && pending.state === "disconnecting") {
          const current = snapshot.find(item => item.id === sessionId);
          if (!current) dispatch({ type: "SESSION_DISCONNECTED", id: sessionId, runtimeId: tab.runtimeId });
          else if (current.runtimeId === tab.runtimeId && current.state === "connected") dispatch({ type: "SET_TAB_STATE", id: sessionId, state: "connected" });
        }
      } catch { /* Preserve the pending state when runtime authority cannot be reached. */ }
      if (isCurrent()) dispatch({
        type: "SET_ERROR",
        error: i18n.t("session.disconnectFailed", { error: formatAppError(error) }),
      });
      return false;
    } finally {
      if (isCurrent()) pendingOperations.current.delete(sessionId);
    }
  }, [confirmDisconnectGuard]);

  const removeInstanceTabs = useCallback((sessionIds: string[]) => {
    if (sessionIds.length === 0) return;
    const idSet = new Set(sessionIds);
    const affected = tabsRef.current.filter(tab => idSet.has(tab.id) || (tab.parentId && idSet.has(tab.parentId)));
    dispatch({ type: "REMOVE_TABS", ids: [...idSet] });
    for (const tab of affected) {
      try { pluginRegistry.get(tab.pluginId)?.runtimeStore?.release?.(tab.id); } catch { /* best effort */ }
      releaseSessionStore(tab.id);
      operationScopes.current.get(tab.id)?.invalidate();
      operationScopes.current.delete(tab.id);
      pendingOperations.current.delete(tab.id);
    }
  }, []);

  const removeTab = useCallback((sessionId: string) => {
    removeInstanceTabs([sessionId]);
  }, [removeInstanceTabs]);

  const detachSavedAssets = useCallback((savedSessionIds: string[], options: { removeInstances?: boolean } = {}) => {
    if (savedSessionIds.length === 0) return;
    const removeInstances = options.removeInstances === true;
    const ids = new Set(savedSessionIds);
    const affected = tabsRef.current.filter(tab => tab.savedSessionId && ids.has(tab.savedSessionId));
    dispatch({ type: "DETACH_SAVED_ASSETS", savedSessionIds, removeInstances });
    if (removeInstances) {
      for (const tab of affected) {
        try { pluginRegistry.get(tab.pluginId)?.runtimeStore?.release?.(tab.id); } catch { /* best effort */ }
        releaseSessionStore(tab.id);
        operationScopes.current.get(tab.id)?.invalidate();
        operationScopes.current.delete(tab.id);
        pendingOperations.current.delete(tab.id);
      }
    }
  }, []);

  const bindInstanceToAsset = useCallback(async (
    sessionId: string,
    savedSessionId: string,
    configRevision?: number | null,
    definitionRevision?: number | null,
  ): Promise<boolean> => {
    try {
      // Bind the backend runtime handle first: only then is the temporary
      // instance really attached to the new asset (definition persistence and
      // reconnect-original semantics depend on it).
      const bound = await sessionLibraryService.bindInstance(sessionId, savedSessionId);
      dispatch({
        type: "BIND_INSTANCE_TO_ASSET",
        sessionId,
        savedSessionId,
        configRevision,
        definitionRevision: bound.revision ?? definitionRevision,
      });
      return true;
    } catch (cause) {
      dispatch({ type: "SET_ERROR", error: formatAppError(cause) });
      return false;
    }
  }, []);

  const patchTabMeta = useCallback((sessionId: string, patch: Partial<TabInfo>) => {
    dispatch({ type: "PATCH_TAB_META", id: sessionId, patch });
  }, []);

  const registerOfflineInstance = useCallback((tab: TabInfo, activate = false) => {
    dispatch({ type: "ADD_TAB", tab, activate });
  }, []);

  const restoreWorkspaceTabs = useCallback((tabs: TabInfo[], activeTabId: string | null) => {
    dispatch({ type: "RESTORE_WORKSPACE", tabs, activeTabId });
  }, []);

  const syncAssetSummaries = useCallback((assets: AssetSummaryPatch[]) => {
    if (assets.length === 0) return;
    dispatch({ type: "SYNC_ASSET_SUMMARIES", assets });
  }, []);

  const writeData = useCallback(async (sessionId: string, data: string | Uint8Array, owner: TabInfo) => {
    const identity = owner.runtimeId;
    if (!identity) throw new Error(i18n.t("session.sendFailed", { error: i18n.t("session.disconnected") }));
    const isText = typeof data === "string";
    const bytes = isText ? new TextEncoder().encode(data) : data;
    // Base64 instead of a JSON number array: the array form is ~5x larger and blocked the
    // WebView main thread for seconds on a multi-megabyte paste.
    const written = await invoke<string>("write_data", { sessionId, runtimeId: identity, data: encodeBase64(bytes), transcode: isText });
    const writtenBytes = decodeBase64(written);
    if (tabsRef.current.find(tab => tab.id === owner.id)?.runtimeId !== identity) return writtenBytes;
    sentDataCallbackRef.current?.(sessionId, writtenBytes);
    sentDataSubscribersRef.current.forEach(callback => callback(sessionId, writtenBytes));
    return writtenBytes;
  }, []);

  /**
   * Writes are serialized per session in call order. Firing independent IPC invokes and
   * awaiting them later lets two keystrokes reach the transport out of order; a promise chain
   * keeps ordering while still allowing callers to await their own write.
   */
  const txQueuesRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const sendData = useCallback((sessionId: string, data: string | Uint8Array): Promise<void> => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab || tab.state !== "connected") return Promise.resolve();
    const previous = txQueuesRef.current.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        await writeData(sessionId, data, tab);
      })
      .catch((error) => {
        dispatch({
          type: "SET_ERROR",
          error: i18n.t("session.sendFailed", { error: formatAppError(error) }),
        });
        throw error;
      });
    // Keep the chain alive after a rejection; the caller still observes its own failure.
    txQueuesRef.current.set(sessionId, next.catch(() => undefined));
    return next;
  }, [writeData]);

  const setActiveTab = useCallback((sessionId: string | null, options: { notifyBackend?: boolean } = {}) => {
    dispatch({ type: "SET_ACTIVE", id: sessionId });
    if (!sessionId || options.notifyBackend === false) return;
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab || tab.restored) return;
    void invoke("switch_active_session", { sessionId }).catch(() => {
      // A restored/offline Session may not exist in the backend runtime yet.
    });
  }, []);

  const switchTab = useCallback(async (sessionId: string | null) => {
    if (sessionId === null) {
      dispatch({ type: "SET_ACTIVE", id: null });
      return;
    }
    const tabs = tabsRef.current;
    const targetTab = tabs.find(tab => tab.id === sessionId);
    let resolvedSessionId = sessionId;
    if (targetTab?.parentId) {
      lastActiveChildRef.current.set(targetTab.parentId, targetTab.id);
    } else if (targetTab) {
      const children = tabs.filter(tab => tab.parentId === targetTab.id);
      if (children.length > 0) {
        const rememberedId = lastActiveChildRef.current.get(targetTab.id);
        const remembered = rememberedId ? children.find(child => child.id === rememberedId) : undefined;
        resolvedSessionId = remembered?.id ?? children[0].id;
        lastActiveChildRef.current.set(targetTab.id, resolvedSessionId);
      }
    }
    dispatch({ type: "SET_ACTIVE", id: resolvedSessionId });
    const resolvedTab = tabs.find(tab => tab.id === resolvedSessionId);
    if (resolvedTab && !resolvedTab.restored) {
      try {
        await invoke("switch_active_session", { sessionId: resolvedSessionId });
      } catch (_e) {
        // Restored/offline Session may not exist in the backend runtime yet.
      }
    }
  }, []);

  const reconfigureSession = useCallback(async (
    sessionId: string,
    endpoint: string,
    params: Record<string, unknown>,
    name?: string,
    transferEnabled?: boolean,
    transferProtocol?: string,
    sendBarEnabled?: boolean,
    pluginId?: string,
  ) => {
    const tab = tabsRef.current.find(t => t.id === sessionId);
    if (!tab || tab.restored) return;
    const effectivePluginId = pluginId || tab.pluginId;
    const plugin = pluginRegistry.get(effectivePluginId);
    if (!effectivePluginId || !plugin) {
      dispatch({ type: "SET_ERROR", error: i18n.t("session.pluginUnknown") });
      return;
    }
    const effectiveName = name?.trim() || tab.name;
    const normalizedParams = plugin.normalizeConnectionParams?.(params) ?? params;
    const sessionOptions = pluginRegistry.resolveSessionOptions(effectivePluginId, {
      transferEnabled: transferEnabled ?? tab.transferEnabled,
      transferProtocol: transferProtocol ?? tab.transferProtocol,
      sendBarEnabled: sendBarEnabled ?? tab.sendBarEnabled,
    });

    if (tab.savedSessionId) {
      try {
        const detail = await sessionLibraryService.get(tab.savedSessionId);
        const updated = await sessionLibraryService.updateConfig({
          savedSessionId: tab.savedSessionId,
          expectedRevision: detail.revision,
          name: effectiveName,
          pluginId: effectivePluginId,
          endpoint,
          params: normalizedParams,
          transferEnabled: sessionOptions.transferEnabled,
          transferProtocol: sessionOptions.transferProtocol ?? null,
          sendBarEnabled: sessionOptions.sendBarEnabled,
        });
        if (tabsRef.current.find(t => t.id === sessionId)) {
          dispatch({
            type: "UPDATE_TAB_CONFIG",
            id: sessionId,
            endpoint: updated.endpoint,
            params: updated.params,
            name: updated.name,
            transferEnabled: updated.transferEnabled,
            transferProtocol: updated.transferProtocol ?? undefined,
            sendBarEnabled: updated.sendBarEnabled,
            pluginId: updated.pluginId,
            configRevision: updated.revision,
          });
        }
      } catch (e) {
        dispatch({
          type: "SET_ERROR",
          error: i18n.t("session.saveConfigFailed", { error: formatAppError(e) }),
        });
      }
      return;
    }

    // Temporary instance: normalize its captured configuration locally only.
    if (tabsRef.current.find(t => t.id === sessionId)) {
      const persistedParams = plugin.persistedConnectionParams?.(normalizedParams, sessionId) ?? normalizedParams;
      dispatch({
        type: "UPDATE_TAB_CONFIG",
        id: sessionId,
        endpoint,
        params: persistedParams,
        name: effectiveName,
        transferEnabled: sessionOptions.transferEnabled,
        transferProtocol: sessionOptions.transferProtocol,
        sendBarEnabled: sessionOptions.sendBarEnabled,
        pluginId: effectivePluginId,
      });
    }
  }, []);

  const patchSessionParams = useCallback((id: string, params: Record<string, unknown>) => {
    dispatch({ type: "PATCH_TAB_PARAMS", id, params });
  }, []);

  const openChannel = useCallback(async (parentSessionId: string, elevated = false): Promise<string | null> => {
    try {
      const runtimeId = tabsRef.current.find(tab => tab.id === parentSessionId)?.runtimeId;
      if (!runtimeId) return null;
      return await invoke<string>("open_channel", { sessionId: parentSessionId, runtimeId, elevated });
    } catch (e) {
      const parent = tabsRef.current.find(tab => tab.id === parentSessionId);
      const plugin = parent ? pluginRegistry.get(parent.pluginId) : undefined;
      const error = plugin?.formatSessionError?.(e, "open_channel") ?? formatAppError(e);
      dispatch({ type: "SET_ERROR", error });
      return null;
    }
  }, []);

  const closeChannel = useCallback(async (channelId: string, parentId: string) => {
    const runtimeId = tabsRef.current.find(tab => tab.id === parentId)?.runtimeId;
    if (!runtimeId) return;
    const resetCounter = !tabsRef.current.some(tab => tab.parentId === parentId && tab.id !== channelId);
    try {
      await invoke("close_channel", { sessionId: channelId, runtimeId, parentId, resetCounter });
      if (tabsRef.current.find(tab => tab.id === parentId)?.runtimeId === runtimeId) dispatch({ type: "REMOVE_CHILD", id: channelId, parentId });
    } catch (e) {
      dispatch({
        type: "SET_ERROR",
        error: i18n.t("session.closeChannelFailed", { error: formatAppError(e) }),
      });
    }
  }, []);

  const clearError = useCallback(() => dispatch({ type: "SET_ERROR", error: null }), []);
  const reportError = useCallback((message: string) => dispatch({ type: "SET_ERROR", error: message }), []);

  // The terminal view owns readiness buffering (`PendingSessionData`): it keeps
  // bytes until the tab exists and its xterm write callback is registered, so a
  // session that starts before the host is ready cannot lose its startup
  // sequences. SessionContext only routes live data and never keeps a second,
  // unbounded copy of it.
  const onSessionData = useCallback(
    (callback: ((sessionId: string, data: Uint8Array) => void) | null) => {
      dataCallbackRef.current = callback;
    },
    [],
  );
  const onDataSent = useCallback(
    (callback: ((sessionId: string, data: Uint8Array) => void) | null) => {
      sentDataCallbackRef.current = callback;
    },
    [],
  );
  const subscribeDataSent = useCallback((callback: (sessionId: string, data: Uint8Array) => void) => {
    sentDataSubscribersRef.current.add(callback);
    return () => { sentDataSubscribersRef.current.delete(callback); };
  }, []);

  const isSessionConnected = useCallback((sessionId: string): boolean => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    return tab?.state === "connected";
  }, []);
  const getSessionRuntimeId = useCallback((sessionId: string): string | null => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    return tab?.state === "connected" ? tab.runtimeId : null;
  }, []);
  const isSessionRuntimeCurrent = useCallback((sessionId: string, runtimeId: string): boolean => {
    return getSessionRuntimeId(sessionId) === runtimeId;
  }, [getSessionRuntimeId]);

  const sendToTarget = useCallback(async (sessionId: string, data: string | Uint8Array) => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab?.runtimeId || tab.state !== "connected") return;
    const plugin = pluginRegistry.get(tab.pluginId);
    try {
      if (plugin?.sendData) {
        await plugin.sendData({
          sessionId,
          runtimeId: tab.runtimeId,
          params: tab.params ?? {},
          data,
          sendDefault: (targetId, payload) => writeData(targetId, payload, tab),
        });
      } else {
        await writeData(sessionId, data, tab);
      }
    } catch (error) {
      dispatch({
        type: "SET_ERROR",
        error: i18n.t("session.sendFailed", { error: formatAppError(error) }),
      });
      throw error;
    }
  }, [writeData]);

  const updateSessionStats = useCallback((sessionId: string, txBytes: number, rxBytes: number, rxPackets?: number, txPackets?: number) => {
    const tab = tabsRef.current.find(item => item.id === sessionId);
    if (!tab?.runtimeId || tab.state !== "connected") return;
    dispatch({
      type: "UPDATE_TAB_STATS",
      id: sessionId,
      runtimeId: tab.runtimeId,
      stats: { txBytes, rxBytes, ...(rxPackets !== undefined ? { rxPackets } : {}), ...(txPackets !== undefined ? { txPackets } : {}) },
      connectedAt: undefined,
    });
  }, []);
  const onSessionDisconnect = useCallback((callback: (sessionId: string, reason?: string) => void) => { disconnectCallbackRef.current = callback; }, []);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: UnlistenFn[] = [];
    (async () => {
      const u1 = await listen<{ session_id: string; runtime_id: string; data_b64: string }>("session-data", event => {
        const tab = tabsRef.current.find(tab => tab.id === event.payload.session_id);
        // A batch queued before EOF may arrive after the same runtime's disconnect event.
        if (!tab || tab.runtimeId !== event.payload.runtime_id) return;
        const data = decodeBase64(event.payload.data_b64);
        dataCallbackRef.current?.(event.payload.session_id, data);
      });
      if (cancelled) { u1(); return; }
      unlisteners.push(u1);

      const u2 = await listen<SessionConnectedPayload>("session-connected", event => {
        const payload = event.payload;
        const sid = payload.session_id;
        const eventPluginId = payload.plugin_id;
        if (!sid || !eventPluginId) return;
        const plugin = pluginRegistry.get(eventPluginId);
        const existingTab = tabsRef.current.find(tab => tab.id === sid);
        const parentId = payload.parent_id ?? null;
        const parentTab = parentId ? tabsRef.current.find(tab => tab.id === parentId) : undefined;
        const eventParams = plugin?.normalizeConnectionParams?.(payload.params ?? {}) ?? (payload.params ?? {});
        const workspaceControls = plugin?.workspace?.connectionControls === "workspace";
        const eventOptions = pluginRegistry.resolveSessionOptions(eventPluginId, {
          transferEnabled: payload.transfer_enabled ?? existingTab?.transferEnabled ?? parentTab?.transferEnabled,
          transferProtocol: payload.transfer_protocol ?? existingTab?.transferProtocol ?? parentTab?.transferProtocol,
          sendBarEnabled: payload.send_bar_enabled ?? existingTab?.sendBarEnabled ?? parentTab?.sendBarEnabled,
        });
        const savedSessionId = payload.saved_session_id !== undefined
          ? payload.saved_session_id
          : (payload.savedSessionId !== undefined
            ? payload.savedSessionId
            : (existingTab?.savedSessionId ?? parentTab?.savedSessionId ?? null));
        const instanceGroupId = existingTab?.instanceGroupId ?? parentTab?.instanceGroupId ?? null;
        const eventName = payload.name
          || existingTab?.name
          || plugin?.manifest.name
          || eventPluginId;
        dispatch({
          type: "SESSION_CONNECTED",
          tab: {
            id: sid,
            runtimeId: payload.runtime_id,
            name: eventName,
            connection_type: payload.connection_type ?? eventPluginId,
            endpoint: payload.endpoint,
            state: "connected",
            pluginId: eventPluginId,
            params: workspaceControls
              ? (existingTab?.params ?? eventParams)
              : eventParams,
            stats: { txBytes: 0, rxBytes: 0 },
            connectedAt: payload.connected_at ?? Date.now(),
            transferEnabled: eventOptions.transferEnabled,
            transferProtocol: eventOptions.transferProtocol,
            sendBarEnabled: eventOptions.sendBarEnabled,
            parentId,
            channelIndex: payload.channel_index ?? existingTab?.channelIndex,
            elevated: payload.elevated ?? existingTab?.elevated,
            isContainer: payload.is_container ?? existingTab?.isContainer,
            savedSessionId,
            instanceGroupId,
            restored: false,
            offlineOpened: existingTab?.offlineOpened ?? false,
            configRevision: existingTab?.configRevision ?? parentTab?.configRevision ?? null,
            definitionRevision: payload.definition_revision ?? existingTab?.definitionRevision ?? parentTab?.definitionRevision ?? null,
          },
        });
      });
      if (cancelled) { u2(); return; }
      unlisteners.push(u2);

      const u2e = await listen<{ channel_id: string; parent_id: string; runtime_id: string; disconnect_info?: DisconnectInfo }>("channel-closed", event => {
        if (tabsRef.current.find(tab => tab.id === event.payload.channel_id)?.runtimeId !== event.payload.runtime_id) return;
        if (event.payload.disconnect_info?.retain_terminal) dispatch({ type: "SET_TAB_DISCONNECTED", id: event.payload.channel_id, info: event.payload.disconnect_info });
        else dispatch({ type: "REMOVE_CHILD", id: event.payload.channel_id, parentId: event.payload.parent_id });
      });
      if (cancelled) { u2e(); return; }
      unlisteners.push(u2e);

      const u3 = await listen<SessionDisconnectedPayload>("session-disconnected", event => {
        const sid = event.payload.session_id;
        if (tabsRef.current.find(tab => tab.id === sid)?.runtimeId !== event.payload.runtime_id) return;
        dispatch({ type: "SESSION_DISCONNECTED", id: sid, runtimeId: event.payload.runtime_id, info: event.payload.disconnect_info });
        disconnectCallbackRef.current?.(sid, event.payload.reason);
        setLoggingSessions(prev => {
          if (!prev.has(sid)) return prev;
          const next = new Set(prev);
          next.delete(sid);
          invoke("stop_session_log", { sessionId: sid }).catch(() => {});
          return next;
        });
        setLogStatuses(prev => {
          const next = new Map(prev);
          next.delete(sid);
          return next;
        });
      });
      if (cancelled) { u3(); return; }
      unlisteners.push(u3);

      // `session-switched` is intentionally not consumed: explicit focus (Pane
      // selection / workspace actions) owns activeTabId, never a backend echo that
      // could steal directory selection or the current SendBar target.

      const u8 = await listen<{ session_id?: string; sessionId?: string; runtime_id?: string; runtimeId?: string; name: string }>("session-renamed", event => {
        const sid = event.payload.session_id ?? event.payload.sessionId;
        if (!sid) return;
        const tab = tabsRef.current.find(item => item.id === sid);
        if (!tab) return;
        const rid = event.payload.runtime_id ?? event.payload.runtimeId;
        if (rid && tab.runtimeId && tab.runtimeId !== rid) return;
        dispatch({ type: "RENAME_TAB", id: sid, name: event.payload.name });
      });
      if (cancelled) { u8(); return; }
      unlisteners.push(u8);

      const u9 = await listen<{ tab_id: string; runtime_id: string; tx_bytes: number; rx_bytes: number; connected_at?: number | null }>("session-stats", event => {
        dispatch({ type: "UPDATE_TAB_STATS", id: event.payload.tab_id, runtimeId: event.payload.runtime_id, stats: { txBytes: event.payload.tx_bytes, rxBytes: event.payload.rx_bytes }, connectedAt: event.payload.connected_at });
      });
      if (cancelled) { u9(); return; }
      unlisteners.push(u9);
    })().catch(e => console.error("SessionContext: 事件监听器注册失败:", e));

    return () => {
      cancelled = true;
      unlisteners.forEach(unlisten => unlisten());
    };
  }, []);

  const hasActiveLogs = loggingSessions.size > 0;
  useEffect(() => {
    if (!hasActiveLogs) return;
    const interval = setInterval(async () => {
      try {
        const statuses: Array<{ session_id: string; file_name: string; bytes_written: number }> = await invoke("get_log_status");
        setLogStatuses(new Map(statuses.map(s => [s.session_id, { fileName: s.file_name, bytesWritten: s.bytes_written }])));
        setLoggingSessions(new Set(statuses.map(s => s.session_id)));
      } catch (_e) {
        // best-effort status refresh
      }
    }, 5000);
    return () => clearInterval(interval);
  }, [hasActiveLogs]);

  useEffect(() => {
    void fetchConnectionTypes();
  }, [fetchConnectionTypes]);

  return (
    <SessionContext.Provider value={{
      state,
      fetchConnectionTypes,
      refreshEndpoints,
      connectInstance,
      reconnectSession,
      disconnect,
      confirmDisconnectGuard,
      setDisconnectTaskConfirmHandler,
      removeInstanceTabs,
      removeTab,
      detachSavedAssets,
      bindInstanceToAsset,
      patchTabMeta,
      registerOfflineInstance,
      restoreWorkspaceTabs,
      syncAssetSummaries,
      setActiveTab,
      sendData,
      switchTab,
      patchSessionParams,
      reconfigureSession,
      openChannel,
      closeChannel,
      onSessionData,
      onDataSent,
      subscribeDataSent,
      isSessionConnected,
      isSessionRuntimeCurrent,
      getSessionRuntimeId,
      sendToTarget,
      updateSessionStats,
      onSessionDisconnect,
      clearError,
      reportError,
      startSessionLog,
      stopSessionLog,
      loggingSessions,
      logStatuses,
    }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used within SessionProvider");
  return ctx;
}
