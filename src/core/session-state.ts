import type { ConnectionStatus } from "./session-lifecycle.ts";
import { compareRuntimeIds } from "./session-lifecycle.ts";
export type { ConnectionStatus } from "./session-lifecycle.ts";

export interface DisconnectInfo {
  kind: "user_requested" | "remote_eof" | "io_error" | "device_removed" | "process_exited";
  reason: string;
  exit_code?: number | null;
  retain_terminal: boolean;
}

/** I/O 运行时统计 */
export interface SessionStats {
  txBytes: number;
  rxBytes: number;
  /** UDP 会话级累计 RX 报文数（无对端模型，报文计数语义明确） */
  rxPackets?: number;
  /** UDP 会话级累计 TX 报文数 */
  txPackets?: number;
}

/**
 * One runtime/opened view row in the Workspace.
 *
 * `id` is a runtime SessionId for live instances (or a restored placeholder view id
 * until that placeholder is materialized). Saved assets live in the Session Library
 * and are referenced through `savedSessionId`; restored placeholders never connect
 * on their own.
 */
export interface TabInfo {
  runtimeId: string | null;
  id: string;
  name: string;
  connection_type: string;
  endpoint: string;
  state: ConnectionStatus;
  /** 插件标识符 */
  pluginId: string;
  /** 连接参数（恢复会话/重连时用于回填配置） */
  params?: Record<string, unknown>;
  /** I/O 实时统计 */
  stats: SessionStats;
  /** 连接建立时的时间戳 (Date.now()) */
  connectedAt: number | null;
  /** 异常断开时保留终端现场所需的结构化原因；仅驻留于当前进程内。 */
  disconnectInfo?: DisconnectInfo;
  /** 是否启用文件传输子系统；缺省值由插件 definition 决定。 */
  transferEnabled?: boolean;
  /** 文件传输协议 ID */
  transferProtocol?: string;
  /** 是否启用发送栏；缺省值由插件 manifest/definition 决定。 */
  sendBarEnabled?: boolean;
  /** 父会话 ID；非空表示通用子 channel。 */
  parentId?: string | null;
  /** 子 channel 在父会话中的自动编号（从 0 开始） */
  channelIndex?: number;
  /** 子 channel 是否以提升权限运行；仅对声明对应能力的插件有意义。 */
  elevated?: boolean;
  /** 根会话是否是可创建多个子终端的容器。 */
  isContainer?: boolean;
  /**
   * Session Library asset this view belongs to. `null` means a temporary instance
   * (quick connect) or an instance detached after its asset was deleted.
   */
  savedSessionId?: string | null;
  /**
   * Frontend connection-group identity. Root and all child channels of one
   * independent instance share it; another instance of the same saved asset gets
   * a different value. Used to persist Workspace v2 connection refs.
   */
  instanceGroupId?: string | null;
  /** True while this row is only a restored placeholder: never connected/opened. */
  restored?: boolean;
  /** True for an `availability: "always"` workbench explicitly opened offline. */
  offlineOpened?: boolean;
  /** Saved asset revision captured by this instance (D07 update marker). */
  configRevision?: number | null;
  /** Plugin definition revision captured by this instance. */
  definitionRevision?: number | null;
}

/** connect() 参数对象 */
export interface ConnectOptions {
  endpoint: string;
  params: Record<string, unknown>;
  name?: string;
  pluginId: string;
  transferEnabled?: boolean;
  transferProtocol?: string;
  sendBarEnabled?: boolean;
  initialElevated?: boolean;
  sessionId?: string;
  savedSessionId?: string | null;
  preserveCaptured?: boolean;
}

export interface ConnectionTypeInfo {
  id: string;
  label: string;
  available: boolean;
  description: string;
  icon: string;
  content_type: string;
}

export interface EndpointInfo {
  name: string;
  description: string;
  connection_type: string;
  params?: Record<string, unknown>;
}

export interface SessionState {
  tabs: TabInfo[];
  activeTabId: string | null;
  connectionTypes: ConnectionTypeInfo[];
  endpoints: EndpointInfo[];
  error: string | null;
}

export interface AssetSummaryPatch {
  id: string;
  name: string;
  endpoint: string;
}

export type SessionAction =
  | { type: "SESSION_CONNECTED"; tab: TabInfo }
  | { type: "SESSION_DISCONNECTED"; id: string; runtimeId: string; info?: DisconnectInfo }
  | { type: "ADD_TAB"; tab: TabInfo; activate?: boolean }
  | { type: "TAB_CONNECTING"; tab: TabInfo; activate?: boolean }
  | { type: "REMOVE_TAB"; id: string }
  | { type: "REMOVE_CHILD"; id: string; parentId: string }
  | { type: "REMOVE_TABS"; ids: string[]; cascade?: boolean }
  | { type: "RENAME_TAB"; id: string; name: string }
  | { type: "REORDER_TABS"; ids: string[] }
  | { type: "SET_ACTIVE"; id: string | null }
  | { type: "SET_CONNECTION_TYPES"; types: ConnectionTypeInfo[] }
  | { type: "SET_ENDPOINTS"; endpoints: EndpointInfo[] }
  | { type: "REPLACE_ENDPOINTS_FOR_PLUGIN"; pluginId: string; endpoints: EndpointInfo[] }
  | { type: "SET_ERROR"; error: string | null }
  | { type: "SET_TAB_STATE"; id: string; state: ConnectionStatus }
  | { type: "SET_TAB_DISCONNECTED"; id: string; info?: DisconnectInfo }
  | { type: "UPDATE_TAB_STATS"; id: string; runtimeId: string; stats: SessionStats; connectedAt?: number | null }
  | { type: "UPDATE_TAB_CONFIG"; id: string; endpoint: string; params: Record<string, unknown>; name: string; transferEnabled?: boolean; transferProtocol?: string; sendBarEnabled?: boolean; pluginId?: string; connectedAt?: number | null; configRevision?: number | null; definitionRevision?: number | null }
  | { type: "PATCH_TAB_PARAMS"; id: string; params: Record<string, unknown> }
  | { type: "PATCH_TAB_META"; id: string; patch: Partial<TabInfo> }
  | { type: "RESTORE_WORKSPACE"; tabs: TabInfo[]; activeTabId: string | null }
  | { type: "SYNC_ASSET_SUMMARIES"; assets: AssetSummaryPatch[] }
  | { type: "BIND_INSTANCE_TO_ASSET"; sessionId: string; savedSessionId: string; configRevision?: number | null; definitionRevision?: number | null }
  | { type: "DETACH_SAVED_ASSETS"; savedSessionIds: string[]; removeInstances?: boolean }
  | { type: "REMOVE_ALL_CHILDREN"; parentId: string }
  | { type: "CLEAR_TABS" };

export const initialSessionState: SessionState = {
  tabs: [],
  activeTabId: null,
  connectionTypes: [],
  endpoints: [],
  error: null,
};

function emptyStats(): SessionStats {
  return { txBytes: 0, rxBytes: 0 };
}

function firstRootOrNull(tabs: TabInfo[]): string | null {
  return tabs.find(tab => !tab.parentId)?.id ?? null;
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case "SESSION_CONNECTED": {
      const incoming = action.tab;
      if (!incoming.runtimeId) return state;

      const existingById = state.tabs.find(current => current.id === incoming.id);
      if (existingById?.runtimeId) {
        const order = compareRuntimeIds(incoming.runtimeId, existingById.runtimeId);
        if (order <= 0) return state;
      }

      let base: TabInfo | undefined = existingById;
      let reboundFromId: string | null = null;

      // A restored child placeholder is materialized when the backend opens the
      // channel. Match it by parent + channel index (and group when available) so
      // the Pane keeps its position and the placeholder id is replaced by the real
      // child SessionId.
      if (!base && incoming.parentId && typeof incoming.channelIndex === "number") {
        const candidate = state.tabs.find(current => current.restored
          && current.parentId === incoming.parentId
          && current.channelIndex === incoming.channelIndex
          && (incoming.instanceGroupId == null || current.instanceGroupId === incoming.instanceGroupId));
        if (candidate) {
          base = candidate;
          reboundFromId = candidate.id;
        }
      }

      if (incoming.parentId) {
        const parent = state.tabs.find(current => current.id === incoming.parentId);
        if (parent?.runtimeId !== incoming.runtimeId || parent.state !== "connected") return state;
        // A child channel can only belong to a connected root runtime.
      }

      const parent = incoming.parentId
        ? state.tabs.find(current => current.id === incoming.parentId)
        : undefined;
      const savedSessionId = incoming.savedSessionId !== undefined
        ? incoming.savedSessionId
        : (base?.savedSessionId ?? parent?.savedSessionId ?? null);
      const merged: TabInfo = {
        ...(base ?? {}),
        ...incoming,
        id: incoming.id,
        runtimeId: incoming.runtimeId,
        // A rebound channel takes the backend-provided child name; a reconnected
        // root keeps the local (possibly renamed) display name.
        name: (reboundFromId ? (incoming.name || base?.name) : (base?.name ?? incoming.name)) ?? incoming.name,
        savedSessionId,
        instanceGroupId: incoming.instanceGroupId ?? base?.instanceGroupId ?? parent?.instanceGroupId ?? incoming.id,
        restored: false,
        offlineOpened: incoming.offlineOpened ?? base?.offlineOpened ?? false,
        configRevision: incoming.configRevision ?? base?.configRevision ?? parent?.configRevision ?? null,
        definitionRevision: incoming.definitionRevision ?? base?.definitionRevision ?? parent?.definitionRevision ?? null,
        stats: emptyStats(),
        connectedAt: incoming.connectedAt ?? Date.now(),
        disconnectInfo: undefined,
      };

      // An unbound child channel may only become active when it sits above every restored
      // slot still pending for its parent. An auto-created lower channel (for example channel 0
      // for a group saved at slots 2/5) must not steal a Pane from those restored views.
      const pendingRestoredSlots = incoming.parentId
        ? state.tabs
            .filter(current => current.restored
              && current.parentId === incoming.parentId
              && typeof current.channelIndex === "number")
            .map(current => current.channelIndex as number)
        : [];
      const mayActivateUnboundChild = pendingRestoredSlots.length === 0
        || (typeof incoming.channelIndex === "number"
          && incoming.channelIndex > Math.max(...pendingRestoredSlots));
      const tabs: TabInfo[] = [];
      for (const current of state.tabs) {
        if (current.id === incoming.id) continue;
        if (reboundFromId && current.id === reboundFromId) continue;
        // A fresh root runtime replaces live children from an older runtime, while restored
        // placeholders and disconnected/retained channel views survive as restored placeholders
        // so the channels materialized for their saved slots can rebind them.
        if (!incoming.parentId && current.parentId === incoming.id
          && current.runtimeId !== incoming.runtimeId && !current.restored) {
          if (current.state === "disconnected") {
            tabs.push({
              ...current,
              runtimeId: null,
              state: "disconnected",
              restored: true,
              disconnectInfo: undefined,
              params: undefined,
              connectedAt: null,
              stats: emptyStats(),
            });
          }
          continue;
        }
        tabs.push(current);
      }
      const insertAt = base
        ? state.tabs.findIndex(current => current.id === base!.id)
        : state.tabs.findIndex(current => current.id === incoming.id);
      tabs.splice(insertAt < 0 ? tabs.length : Math.min(insertAt, tabs.length), 0, merged);

      let activeTabId = state.activeTabId;
      if (reboundFromId) {
        if (activeTabId === reboundFromId || activeTabId === null) activeTabId = incoming.id;
      } else if (incoming.parentId) {
        // A newly opened child channel becomes the active view so it can be placed into the
        // selected Pane. Restored group root connections keep selection, and an auto-created
        // lower channel cannot steal a Pane while saved channel slots are still pending.
        if (mayActivateUnboundChild) activeTabId = incoming.id;
      } else if (activeTabId === null || !tabs.some(current => current.id === activeTabId)) {
        // Root connections do not steal an existing selection. When nothing is
        // selected (e.g. an empty Pane), the connected root becomes the target.
        activeTabId = incoming.id;
      }

      return { ...state, tabs, activeTabId };
    }

    case "SESSION_DISCONNECTED": {
      const tab = state.tabs.find(current => current.id === action.id);
      if (!tab || tab.runtimeId !== action.runtimeId) return state;
      const retain = action.info?.retain_terminal === true;
      const rootDisconnected = !tab.parentId;
      const tabs = state.tabs.map(current => {
        if (current.id === action.id) {
          return { ...current, state: "disconnected" as const, disconnectInfo: action.info };
        }
        if (rootDisconnected && current.parentId === action.id) {
          if (retain) {
            // Keep each child's own terminal exit reason; the root summary must
            // not overwrite a specific child exit that was already recorded.
            if (current.state === "disconnected") return current;
            return { ...current, state: "disconnected" as const, disconnectInfo: action.info };
          }
          if (current.restored) return current;
          // The child channel vanished with its root. Preserve its view as a
          // restored channel placeholder so the Pane keeps its position and a
          // later reconnect can rebind the channel (Workspace v2 refs).
          return {
            ...current,
            runtimeId: null,
            state: "disconnected" as const,
            restored: true,
            disconnectInfo: undefined,
            params: undefined,
            connectedAt: null,
            stats: emptyStats(),
          };
        }
        return current;
      });
      let activeTabId = state.activeTabId;
      if (activeTabId && !tabs.some(current => current.id === activeTabId)) {
        const parentId = tab.parentId ?? null;
        const siblings = parentId ? tabs.filter(current => current.parentId === parentId) : [];
        activeTabId = siblings[0]?.id ?? parentId ?? firstRootOrNull(tabs);
      }
      return { ...state, tabs, activeTabId };
    }

    case "ADD_TAB": {
      const tabs = [...state.tabs.filter(current => current.id !== action.tab.id), action.tab];
      const activeTabId = action.activate === false
        ? state.activeTabId
        : (action.tab.isContainer && tabs.some(current => current.parentId === action.tab.id)
          ? state.activeTabId
          : action.tab.id);
      return { ...state, tabs, activeTabId };
    }

    case "TAB_CONNECTING": {
      const incoming = action.tab;
      const existing = state.tabs.find(current => current.id === incoming.id);
      const merged: TabInfo = {
        ...(existing ?? {}),
        ...incoming,
        id: incoming.id,
        name: incoming.name || existing?.name || incoming.pluginId,
        state: "connecting",
        disconnectInfo: undefined,
        runtimeId: existing?.runtimeId ?? incoming.runtimeId ?? null,
        savedSessionId: incoming.savedSessionId !== undefined ? incoming.savedSessionId : (existing?.savedSessionId ?? null),
        instanceGroupId: incoming.instanceGroupId ?? existing?.instanceGroupId ?? null,
        restored: false,
        offlineOpened: incoming.offlineOpened ?? existing?.offlineOpened ?? false,
        configRevision: incoming.configRevision !== undefined ? incoming.configRevision : (existing?.configRevision ?? null),
        stats: existing?.stats ?? emptyStats(),
        connectedAt: existing?.connectedAt ?? null,
      };
      const insertAt = state.tabs.findIndex(current => current.id === incoming.id);
      const tabs = state.tabs.filter(current => current.id !== incoming.id);
      tabs.splice(insertAt < 0 ? tabs.length : insertAt, 0, merged);
      const activate = action.activate !== false;
      return {
        ...state,
        tabs,
        activeTabId: activate ? incoming.id : state.activeTabId,
      };
    }

    case "REMOVE_TAB": {
      const ids = new Set<string>([action.id]);
      for (const tab of state.tabs) {
        if (tab.parentId === action.id) ids.add(tab.id);
      }
      const remaining = state.tabs.filter(tab => !ids.has(tab.id));
      return {
        ...state,
        tabs: remaining,
        activeTabId: state.activeTabId && ids.has(state.activeTabId) ? firstRootOrNull(remaining) : state.activeTabId,
      };
    }

    case "REMOVE_CHILD": {
      const remaining = state.tabs.filter(tab => tab.id !== action.id);
      let activeTabId = state.activeTabId;
      if (activeTabId === action.id) {
        const siblings = remaining.filter(tab => tab.parentId === action.parentId);
        activeTabId = siblings[0]?.id
          ?? action.parentId
          ?? firstRootOrNull(remaining);
      }
      return { ...state, tabs: remaining, activeTabId };
    }

    case "REMOVE_TABS": {
      const ids = new Set<string>(action.ids);
      if (action.cascade !== false) {
        for (const tab of state.tabs) {
          if (tab.parentId && ids.has(tab.parentId)) ids.add(tab.id);
        }
      }
      const remaining = state.tabs.filter(tab => !ids.has(tab.id));
      return {
        ...state,
        tabs: remaining,
        activeTabId: state.activeTabId && ids.has(state.activeTabId) ? null : state.activeTabId,
      };
    }

    case "RENAME_TAB":
      return { ...state, tabs: state.tabs.map(tab => tab.id === action.id ? { ...tab, name: action.name } : tab) };

    case "REORDER_TABS":
      return {
        ...state,
        tabs: action.ids.map(id => state.tabs.find(tab => tab.id === id)).filter((tab): tab is TabInfo => tab !== undefined),
      };

    case "SET_ACTIVE": return { ...state, activeTabId: action.id };
    case "SET_CONNECTION_TYPES": return { ...state, connectionTypes: action.types };
    case "SET_ENDPOINTS": return { ...state, endpoints: action.endpoints };
    case "REPLACE_ENDPOINTS_FOR_PLUGIN":
      return {
        ...state,
        endpoints: [...state.endpoints.filter(endpoint => endpoint.connection_type !== action.pluginId), ...action.endpoints],
      };
    case "SET_ERROR": return { ...state, error: action.error };
    case "SET_TAB_STATE":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id
          ? { ...tab, state: action.state, disconnectInfo: undefined }
          : tab),
      };
    case "SET_TAB_DISCONNECTED":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id
          ? { ...tab, state: "disconnected", disconnectInfo: action.info }
          : tab),
      };
    case "UPDATE_TAB_STATS":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id
          && tab.runtimeId === action.runtimeId
          && tab.state === "connected"
          ? { ...tab, stats: action.stats, connectedAt: action.connectedAt ?? tab.connectedAt }
          : tab),
      };
    case "PATCH_TAB_PARAMS":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id
          ? { ...tab, params: { ...tab.params, ...action.params } }
          : tab),
      };
    case "PATCH_TAB_META":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id ? { ...tab, ...action.patch } : tab),
      };
    case "UPDATE_TAB_CONFIG":
      return {
        ...state,
        tabs: state.tabs.map(tab => tab.id === action.id
          ? {
              ...tab,
              name: action.name,
              endpoint: action.endpoint,
              params: action.params,
              transferEnabled: action.transferEnabled ?? tab.transferEnabled,
              transferProtocol: action.transferProtocol ?? tab.transferProtocol,
              sendBarEnabled: action.sendBarEnabled ?? tab.sendBarEnabled,
              pluginId: action.pluginId ?? tab.pluginId,
              connection_type: action.pluginId ?? tab.connection_type,
              connectedAt: action.connectedAt !== undefined ? action.connectedAt : tab.connectedAt,
              configRevision: action.configRevision !== undefined ? action.configRevision : tab.configRevision,
              definitionRevision: action.definitionRevision !== undefined ? action.definitionRevision : tab.definitionRevision,
            }
          : tab),
      };
    case "RESTORE_WORKSPACE": {
      const tabs = action.tabs;
      const validActive = action.activeTabId && tabs.some(tab => tab.id === action.activeTabId)
        ? action.activeTabId
        : null;
      return {
        ...state,
        tabs,
        activeTabId: validActive ?? (tabs.length === 1 && !tabs[0].parentId ? tabs[0].id : null),
      };
    }
    case "SYNC_ASSET_SUMMARIES": {
      const byId = new Map(action.assets.map(asset => [asset.id, asset]));
      let changed = false;
      const tabs = state.tabs.map(tab => {
        if (!tab.savedSessionId) return tab;
        const asset = byId.get(tab.savedSessionId);
        if (!asset) return tab;
        if (tab.restored) {
          // Restored channel placeholders keep their channel label; their parent asset
          // name is already part of the Pane title / activity hierarchy.
          const nextName = tab.parentId ? tab.name : asset.name;
          if (tab.name === nextName && tab.endpoint === asset.endpoint) return tab;
          changed = true;
          return { ...tab, name: nextName, endpoint: asset.endpoint };
        }
        if (tab.parentId || tab.name === asset.name) return tab;
        changed = true;
        return { ...tab, name: asset.name };
      });
      return changed ? { ...state, tabs } : state;
    }
    case "BIND_INSTANCE_TO_ASSET": {
      let changed = false;
      const tabs = state.tabs.map(tab => {
        const isRoot = tab.id === action.sessionId;
        const isChild = tab.parentId === action.sessionId;
        if (!isRoot && !isChild) return tab;
        changed = true;
        return {
          ...tab,
          savedSessionId: action.savedSessionId,
          configRevision: isRoot && action.configRevision !== undefined ? action.configRevision : tab.configRevision,
          definitionRevision: action.definitionRevision !== undefined ? action.definitionRevision : tab.definitionRevision,
        };
      });
      return changed ? { ...state, tabs } : state;
    }
    case "DETACH_SAVED_ASSETS": {
      const ids = new Set(action.savedSessionIds);
      if (ids.size === 0) return state;
      let tabs = state.tabs;
      if (action.removeInstances) {
        tabs = tabs.filter(tab => !(tab.savedSessionId && ids.has(tab.savedSessionId)));
      } else {
        tabs = tabs
          .filter(tab => !(tab.restored && tab.savedSessionId && ids.has(tab.savedSessionId)))
          .map(tab => tab.savedSessionId && ids.has(tab.savedSessionId)
          ? { ...tab, savedSessionId: null }
            : tab);
      }
      if (tabs === state.tabs) return state;
      return {
        ...state,
        tabs,
        activeTabId: state.activeTabId && !tabs.some(tab => tab.id === state.activeTabId)
          ? null
          : state.activeTabId,
      };
    }
    case "REMOVE_ALL_CHILDREN": {
      const childIds = new Set(state.tabs.filter(tab => tab.parentId === action.parentId).map(tab => tab.id));
      return {
        ...state,
        tabs: state.tabs.filter(tab => tab.parentId !== action.parentId),
        activeTabId: state.activeTabId && childIds.has(state.activeTabId) ? action.parentId : state.activeTabId,
      };
    }
    case "CLEAR_TABS":
      return { ...state, tabs: [], activeTabId: null };
    default:
      return state;
  }
}
