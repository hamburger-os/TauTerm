import { ACTION_IDS, type ShortcutActionId } from "./actionIds.ts";
import {
  findShortcut,
  validateBinding,
  type ShortcutAction,
  type ShortcutBindingFailure,
} from "./shortcut-keys.ts";

export type { ShortcutAction, ShortcutBindingFailure } from "./shortcut-keys";

/**
 * 默认快捷键配置（不可变，用于"重置为默认值"）。
 *
 * 终端复制/粘贴由 TauTerm 宿主明确拥有：默认 Ctrl+Shift+C / Ctrl+Shift+V
 * 进入 Shortcut Registry；Ctrl+Insert / Shift+Insert 与 macOS Meta+C / Meta+V
 * 作为终端兼容别名在 Terminal renderer 内处理，不占用可配置 action。
 */
export const DEFAULT_SHORTCUTS: ShortcutAction[] = [
  // Session
  { id: ACTION_IDS.SESSION_NEW, keys: "Ctrl+Shift+N", descriptionKey: "settings.shortcutsAction_newSession", description: "新建会话", category: "Session" },
  { id: ACTION_IDS.SESSION_CLOSE, keys: "Ctrl+Shift+W", descriptionKey: "settings.shortcutsAction_closeSession", description: "关闭当前会话", category: "Session" },
  { id: ACTION_IDS.SESSION_NEXT, keys: "Ctrl+Tab", descriptionKey: "settings.shortcutsAction_nextTab", description: "下一个视图（最近使用顺序）", category: "Session" },
  { id: ACTION_IDS.SESSION_PREV, keys: "Ctrl+Shift+Tab", descriptionKey: "settings.shortcutsAction_prevTab", description: "上一个视图（最近使用顺序）", category: "Session" },
  // Terminal
  { id: ACTION_IDS.TERMINAL_COPY, keys: "Ctrl+Shift+C", descriptionKey: "settings.shortcutsAction_terminalCopy", description: "复制", category: "Terminal" },
  { id: ACTION_IDS.TERMINAL_PASTE, keys: "Ctrl+Shift+V", descriptionKey: "settings.shortcutsAction_terminalPaste", description: "粘贴", category: "Terminal" },
  { id: ACTION_IDS.TERMINAL_SEARCH, keys: "Ctrl+F", descriptionKey: "settings.shortcutsAction_terminalSearch", description: "终端搜索", category: "Terminal" },
  { id: ACTION_IDS.TERMINAL_SELECT_ALL, keys: "Ctrl+Shift+A", descriptionKey: "settings.shortcutsAction_terminalSelectAll", description: "全选", category: "Terminal" },
  // Clear = "drop the screen and its scrollback", never a byte-stream clear: the
  // remote `clear` command follows VT semantics (ED2 keeps saved lines, only ED3
  // removes them), so the two actions must not share a name. Ctrl+Shift+K mirrors
  // Konsole's "clear scrollback" habit and stays away from the copy/paste chords.
  { id: ACTION_IDS.TERMINAL_CLEAR, keys: "Ctrl+Shift+K", descriptionKey: "settings.shortcutsAction_terminalClear", description: "清屏并清除历史", category: "Terminal" },
  // RIS is disruptive to a running full-screen application, so Reset ships without
  // a default chord: the right-click menu and command palette reach it explicitly.
  { id: ACTION_IDS.TERMINAL_RESET, keys: "", descriptionKey: "settings.shortcutsAction_terminalReset", description: "重置终端", category: "Terminal" },
  // Workspace. Splits stay reachable from the Pane menu, the command palette and
  // this registry, but they deliberately ship without a default chord: Ctrl+Shift
  // + digit belongs to full-screen applications, and a silently stolen chord is a
  // worse default than an unbound action the user can record in Settings.
  { id: ACTION_IDS.WORKSPACE_SPLIT_RIGHT, keys: "", descriptionKey: "settings.shortcutsAction_splitRight", description: "向右分屏", category: "Workspace" },
  { id: ACTION_IDS.WORKSPACE_SPLIT_DOWN, keys: "", descriptionKey: "settings.shortcutsAction_splitDown", description: "向下分屏", category: "Workspace" },
  // Application
  { id: ACTION_IDS.PALETTE_OPEN, keys: "Ctrl+Shift+P", descriptionKey: "settings.shortcutsAction_openPalette", description: "打开命令面板", category: "Application" },
  { id: ACTION_IDS.QUICK_OPEN, keys: "Ctrl+P", descriptionKey: "settings.shortcutsAction_quickOpen", description: "快速打开保存的会话", category: "Application" },
  { id: ACTION_IDS.SIDEBAR_TOGGLE, keys: "Ctrl+Shift+B", descriptionKey: "settings.shortcutsAction_toggleSidebar", description: "切换左侧栏", category: "Application" },
  { id: ACTION_IDS.RIGHT_SIDEBAR_TOGGLE, keys: "Ctrl+Shift+E", descriptionKey: "settings.shortcutsAction_toggleRightSidebar", description: "切换右侧栏", category: "Application" },
  { id: ACTION_IDS.SERIAL_REFRESH, keys: "Ctrl+Shift+R", descriptionKey: "settings.shortcutsAction_refreshPorts", description: "刷新端口列表", category: "Application" },
  { id: ACTION_IDS.CAPTURE_OPEN_REPLAY, keys: "", descriptionKey: "settings.shortcutsAction_openCaptureReplay", description: "打开抓包回放", category: "Application" },
];

const STORAGE_KEY = "tauterm-shortcuts";

/**
 * 快捷键注册表
 *
 * 集中管理所有快捷键绑定。支持自定义绑定、冲突检测、localStorage 持久化。
 */
class ShortcutRegistry {
  private shortcuts: Map<string, ShortcutAction> = new Map();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly ShortcutAction[];

  constructor() {
    this.loadDefaults();
    this.loadFromStorage();
    this.snapshot = Array.from(this.shortcuts.values());
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish() {
    this.snapshot = Array.from(this.shortcuts.values());
    this.saveToStorage();
    for (const listener of this.listeners) listener();
  }

  /**
   * 更新已有快捷键的按键绑定。
   *
   * 规则由 `shortcut-keys.ts` 判定，本类只负责持久化；返回拒绝原因或 null。
   */
  update(id: ShortcutActionId, newKeys: string): ShortcutBindingFailure | null {
    const target = this.shortcuts.get(id);
    if (!target) return null;

    const failure = validateBinding(this.shortcuts.values(), id, newKeys);
    if (failure) return failure;

    if (target.keys !== newKeys) {
      this.shortcuts.set(id, { ...target, keys: newKeys });
      this.publish();
    }
    return null;
  }

  /** 匹配键盘事件到注册的快捷键（守卫在 `findShortcut` 内，无法被绕过）。 */
  match(event: KeyboardEvent): ShortcutAction | null {
    return findShortcut(this.shortcuts.values(), event);
  }

  /** 按 category 分组返回快捷键，用于设置面板展示 */
  getByCategory(shortcuts: readonly ShortcutAction[]): Map<string, ShortcutAction[]> {
    const grouped = new Map<string, ShortcutAction[]>();
    for (const s of shortcuts) {
      const list = grouped.get(s.category) || [];
      list.push(s);
      grouped.set(s.category, list);
    }
    return grouped;
  }

  /** 重置所有快捷键为默认值 */
  resetAll(): void {
    this.shortcuts.clear();
    this.loadDefaults();
    this.publish();
  }

  // ── 持久化 ───────────────────────────────────

  private loadFromStorage(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw === null) return;
      const overrides: Record<string, unknown> | null = JSON.parse(raw);
      if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return;

      // Validate the complete result before installing it, so swapping two chords
      // is independent of action order and a conflict cannot leave a partial map.
      const actions: ShortcutAction[] = [];
      for (const action of DEFAULT_SHORTCUTS) {
        const keys = action.id in overrides ? overrides[action.id] : action.keys;
        if (typeof keys !== "string") return;
        actions.push({ ...action, keys });
      }
      if (actions.some(({ id, keys }) => validateBinding(actions, id, keys))) return;
      for (const action of actions) {
        this.shortcuts.set(action.id, action);
      }
    } catch (e) {
      console.warn("[ShortcutRegistry] Failed to load from localStorage, using defaults", e);
    }
  }

  private loadDefaults(): void {
    for (const s of DEFAULT_SHORTCUTS) {
      this.shortcuts.set(s.id, { ...s });
    }
  }

  private saveToStorage(): void {
    try {
      const overrides: Partial<Record<ShortcutActionId, string>> = {};
      for (const action of DEFAULT_SHORTCUTS) {
        const current = this.shortcuts.get(action.id);
        if (current && current.keys !== action.keys) overrides[action.id] = current.keys;
      }
      if (Object.keys(overrides).length) localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
      else localStorage.removeItem(STORAGE_KEY);
    } catch (e) {
      console.warn("[ShortcutRegistry] Failed to save to localStorage", e);
    }
  }
}

export const shortcutRegistry = new ShortcutRegistry();
