import { createContext, useContext, useEffect, useReducer, useState, type ReactNode } from "react";
import type {
  SendBarMode,
  NewlineMode,
  SendMode,
  BasicSendHistoryEntry,
  AutoReplyConfig,
  ScriptRecord,
} from "./types";
import { ASSET_KEYS, loadAsset, subscribeAsset } from "./assetStore";
import { normalizeBasicHistory, pushBasicHistory } from "./basicHistory";

// ── State ────────────────────────────────────────────

export interface SendBarState {
  mode: SendBarMode;
  /** 当前占有发送栏执行权的模式；从启动请求发出到停止/失败完成期间保持锁定。 */
  executionMode: SendBarMode | null;
  basic: {
    inputText: string;
    newlineMode: NewlineMode;
    sendMode: SendMode;
    repeatEnabled: boolean;
    repeatInterval: number;
    sendHistory: BasicSendHistoryEntry[];
  };
  command: {
    /** Per-session selection. The global asset key is only a default for a new SendBar. */
    activeConfigId: string;
    selectedIds: Set<string>;
    loopCount: number;
  };
  autoReply: {
    configs: AutoReplyConfig[];
    activeConfigId: string;
    isRunning: boolean;
  };
  script: {
    scripts: ScriptRecord[];
    activeScriptId: string | null;
    /** Per-session editor draft. Shared asset updates must never overwrite it implicitly. */
    drafts: Record<string, { code: string; base: ScriptRecord }>;
    isRunning: boolean;
  };
  /** 共享脚本日志 — 始终由 Provider 层监听，不依赖面板模式焦点 */
  scriptLogs: string[];
}

const initialBasicState = (): SendBarState["basic"] => ({
  inputText: "",
  newlineMode: "crlf",
  sendMode: "text",
  repeatEnabled: false,
  repeatInterval: 1000,
  sendHistory: [],
});

function buildInitialState(): SendBarState {
  return {
    mode: "basic",
    executionMode: null,
    basic: initialBasicState(),
    command: {
      activeConfigId: "",
      selectedIds: new Set<string>(),
      loopCount: 1,
    },
    autoReply: {
      configs: [],
      activeConfigId: "",
      isRunning: false,
    },
    script: {
      scripts: [],
      activeScriptId: null,
      drafts: {},
      isRunning: false,
    },
    scriptLogs: [],
  };
}

// ── Actions ──────────────────────────────────────────

export type SendBarAction =
  | { type: "SET_MODE"; mode: SendBarMode }
  | { type: "OPEN_CONVERTED_SCRIPT"; id: string }
  | { type: "SET_EXECUTION_MODE"; owner: SendBarMode; running: boolean }
  // Basic
  | { type: "SET_INPUT_TEXT"; text: string }
  | { type: "SET_NEWLINE_MODE"; mode: NewlineMode }
  | { type: "SET_SEND_MODE"; mode: SendMode }
  | { type: "SET_REPEAT_ENABLED"; enabled: boolean }
  | { type: "SET_REPEAT_INTERVAL"; ms: number }
  | { type: "SET_SEND_HISTORY"; entries: BasicSendHistoryEntry[] }
  | { type: "ADD_SEND_HISTORY"; entry: Omit<BasicSendHistoryEntry, "updatedAt"> & { updatedAt?: number } }
  | { type: "RESET_BASIC" }
  // Command
  | { type: "SET_ACTIVE_COMMAND_CONFIG"; id: string }
  | { type: "TOGGLE_COMMAND_SELECT"; id: string }
  | { type: "CLEAR_COMMAND_SELECTION" }
  | { type: "SELECT_ALL_COMMANDS"; ids: string[] }
  | { type: "SET_LOOP_COUNT"; count: number }
  // AutoReply
  | { type: "SET_AUTO_REPLY_CONFIGS"; configs: AutoReplyConfig[] }
  | { type: "SET_ACTIVE_AUTO_REPLY_CONFIG"; id: string }
  | { type: "SET_AUTO_REPLY_RUNNING"; running: boolean }
  // Script
  | { type: "SET_SCRIPTS"; scripts: ScriptRecord[] }
  | { type: "SET_ACTIVE_SCRIPT"; id: string | null }
  | { type: "SET_SCRIPT_DRAFT"; id: string; code: string; base: ScriptRecord }
  | { type: "CLEAR_SCRIPT_DRAFT"; id: string }
  | { type: "SCRIPT_DRAFT_SAVED"; previous: ScriptRecord; base: ScriptRecord }
  | { type: "SCRIPT_DRAFT_COPIED"; previous: ScriptRecord; copy: ScriptRecord }
  | { type: "SET_SCRIPT_RUNNING"; running: boolean }
  // Shared script logs (always-on listener in SendBarInner)
  | { type: "APPEND_SCRIPT_LOG"; message: string }
  | { type: "CLEAR_SCRIPT_LOGS" };

function sendBarReducer(state: SendBarState, action: SendBarAction): SendBarState {
  switch (action.type) {
    case "SET_MODE":
      return state.executionMode === null ? { ...state, mode: action.mode } : state;
    case "OPEN_CONVERTED_SCRIPT":
      if (state.executionMode !== null || state.mode !== "auto-reply") return state;
      return { ...state, mode: "script", script: { ...state.script, activeScriptId: action.id } };
    case "SET_EXECUTION_MODE":
      if (action.running) return { ...state, executionMode: action.owner };
      return state.executionMode === action.owner ? { ...state, executionMode: null } : state;

    // Basic
    case "SET_INPUT_TEXT":
      return { ...state, basic: { ...state.basic, inputText: action.text } };
    case "SET_NEWLINE_MODE":
      return { ...state, basic: { ...state.basic, newlineMode: action.mode } };
    case "SET_SEND_MODE":
      return { ...state, basic: { ...state.basic, sendMode: action.mode } };
    case "SET_REPEAT_ENABLED":
      return { ...state, basic: { ...state.basic, repeatEnabled: action.enabled } };
    case "SET_REPEAT_INTERVAL":
      return { ...state, basic: { ...state.basic, repeatInterval: action.ms } };
    case "SET_SEND_HISTORY":
      return {
        ...state,
        basic: { ...state.basic, sendHistory: action.entries },
      };
    case "ADD_SEND_HISTORY": {
      const next = pushBasicHistory(state.basic.sendHistory, action.entry);
      return {
        ...state,
        basic: { ...state.basic, sendHistory: next },
      };
    }
    case "RESET_BASIC":
      return {
        ...state,
        basic: {
          ...initialBasicState(),
          sendHistory: state.basic.sendHistory,
        },
      };

    // Command
    case "SET_ACTIVE_COMMAND_CONFIG":
      return { ...state, command: { ...state.command, activeConfigId: action.id } };
    case "TOGGLE_COMMAND_SELECT": {
      const next = new Set(state.command.selectedIds);
      if (next.has(action.id)) next.delete(action.id);
      else next.add(action.id);
      return { ...state, command: { ...state.command, selectedIds: next } };
    }
    case "CLEAR_COMMAND_SELECTION":
      return { ...state, command: { ...state.command, selectedIds: new Set<string>() } };
    case "SELECT_ALL_COMMANDS":
      return { ...state, command: { ...state.command, selectedIds: new Set(action.ids) } };
    case "SET_LOOP_COUNT":
      return { ...state, command: { ...state.command, loopCount: action.count } };

    // AutoReply
    case "SET_AUTO_REPLY_CONFIGS":
      return { ...state, autoReply: { ...state.autoReply, configs: action.configs } };
    case "SET_ACTIVE_AUTO_REPLY_CONFIG":
      return { ...state, autoReply: { ...state.autoReply, activeConfigId: action.id } };
    case "SET_AUTO_REPLY_RUNNING":
      return { ...state, autoReply: { ...state.autoReply, isRunning: action.running } };

    // Script
    case "SET_SCRIPTS":
      return { ...state, script: { ...state.script, scripts: action.scripts } };
    case "SET_ACTIVE_SCRIPT":
      return { ...state, script: { ...state.script, activeScriptId: action.id } };
    case "SET_SCRIPT_DRAFT":
      return {
        ...state,
        script: {
          ...state.script,
          drafts: { ...state.script.drafts, [action.id]: { code: action.code, base: action.base } },
        },
      };
    case "CLEAR_SCRIPT_DRAFT": {
      const drafts = { ...state.script.drafts };
      delete drafts[action.id];
      return { ...state, script: { ...state.script, drafts } };
    }
    case "SCRIPT_DRAFT_SAVED": {
      const { base } = action;
      const draft = state.script.drafts[base.id];
      if (!draft || draft.base !== action.previous) return state;
      if (draft.code === base.code) {
        return sendBarReducer(state, { type: "CLEAR_SCRIPT_DRAFT", id: base.id });
      }
      return sendBarReducer(state, { type: "SET_SCRIPT_DRAFT", id: base.id, base, code: draft.code });
    }
    case "SCRIPT_DRAFT_COPIED": {
      const { previous, copy } = action;
      const draft = state.script.drafts[previous.id];
      if (!draft || draft.base !== previous) return state;
      const cleared = sendBarReducer(state, { type: "CLEAR_SCRIPT_DRAFT", id: previous.id });
      return draft.code === copy.code ? cleared : sendBarReducer(cleared, {
        type: "SET_SCRIPT_DRAFT", id: copy.id, base: copy, code: draft.code,
      });
    }
    case "SET_SCRIPT_RUNNING":
      return { ...state, script: { ...state.script, isRunning: action.running } };

    // Shared script logs
    case "APPEND_SCRIPT_LOG":
      return {
        ...state,
        scriptLogs: [...state.scriptLogs.slice(-499), action.message],
      };
    case "CLEAR_SCRIPT_LOGS":
      return { ...state, scriptLogs: [] };
    default:
      return state;
  }
}

// ── Context ──────────────────────────────────────────

interface SendBarContextValue {
  state: SendBarState;
  dispatch: React.Dispatch<SendBarAction>;
  assetsReady: boolean;
}

const SendBarContext = createContext<SendBarContextValue | null>(null);

export function SendBarProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(sendBarReducer, buildInitialState());
  const [assetsReady, setAssetsReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadAsset<AutoReplyConfig[]>(ASSET_KEYS.autoReplyConfigs).catch(() => null),
      loadAsset<ScriptRecord[]>(ASSET_KEYS.scripts).catch(() => null),
      loadAsset<BasicSendHistoryEntry[]>(ASSET_KEYS.basicHistory).catch(() => null),
    ]).then(([storedConfigs, storedScripts, storedHistory]) => {
      if (cancelled) return;

      const autoReplyConfigs = storedConfigs ?? [];
      const scripts = storedScripts ?? [];
      const history = normalizeBasicHistory(storedHistory);

      dispatch({ type: "SET_AUTO_REPLY_CONFIGS", configs: autoReplyConfigs });
      dispatch({ type: "SET_ACTIVE_AUTO_REPLY_CONFIG", id: autoReplyConfigs[0]?.id ?? "" });
      dispatch({ type: "SET_SCRIPTS", scripts });
      dispatch({ type: "SET_ACTIVE_SCRIPT", id: scripts[0]?.id ?? null });
      dispatch({ type: "SET_SEND_HISTORY", entries: history });
      setAssetsReady(true);
    });

    return () => { cancelled = true; };
  }, []);

  // Asset definitions are global; active selections, drafts and execution ownership are session-local.
  useEffect(() => {
    const unsubscribeConfigs = subscribeAsset<AutoReplyConfig[]>(
      ASSET_KEYS.autoReplyConfigs,
      value => dispatch({ type: "SET_AUTO_REPLY_CONFIGS", configs: value ?? [] }),
    );

    const unsubscribeScripts = subscribeAsset<ScriptRecord[]>(
      ASSET_KEYS.scripts,
      value => dispatch({ type: "SET_SCRIPTS", scripts: value ?? [] }),
    );

    const unsubscribeHistory = subscribeAsset<BasicSendHistoryEntry[]>(
      ASSET_KEYS.basicHistory,
      value => dispatch({ type: "SET_SEND_HISTORY", entries: normalizeBasicHistory(value) }),
    );

    return () => {
      unsubscribeConfigs();
      unsubscribeScripts();
      unsubscribeHistory();
    };
  }, []);

  return (
    <SendBarContext.Provider value={{ state, dispatch, assetsReady }}>
      {children}
    </SendBarContext.Provider>
  );
}

export function useSendBar() {
  const ctx = useContext(SendBarContext);
  if (!ctx) throw new Error("useSendBar must be used within SendBarProvider");
  return ctx;
}
