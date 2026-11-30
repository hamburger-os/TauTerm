import { ACTION_IDS, type ShortcutActionId } from "./actionIds";
import {
  findShortcut,
  isBindableShortcut,
  isTerminalReservedShortcut,
  validateBinding,
  type ShortcutAction,
  type ShortcutBindingFailure,
} from "./shortcut-keys";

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
  { id: ACTION_IDS.SESSION_NEXT, keys: "Ctrl+Tab", descriptionKey: "settings.shortcutsAction_nextTab", description: "下一个标签页", category: "Session" },
  { id: ACTION_IDS.SESSION_PREV, keys: "Ctrl+Shift+Tab", descriptionKey: "settings.shortcutsAction_prevTab", description: "上一个标签页", category: "Session" },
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
  { id: ACTION_IDS.SIDEBAR_TOGGLE, keys: "Ctrl+Shift+B", descriptionKey: "settings.shortcutsAction_toggleSidebar", description: "切换左侧栏", category: "Application" },
  { id: ACTION_IDS.RIGHT_SIDEBAR_TOGGLE, keys: "Ctrl+Shift+E", descriptionKey: "settings.shortcutsAction_toggleRightSidebar", description: "切换右侧栏", category: "Application" },
  { id: ACTION_IDS.SERIAL_REFRESH, keys: "Ctrl+Shift+R", descriptionKey: "settings.shortcutsAction_refreshPorts", description: "刷新端口列表", category: "Application" },
];

const STORAGE_KEY = "tauterm-shortcuts";

/**
 * 快捷键注册表
 *
 * 集中管理所有快捷键绑定。支持自定义绑定、冲突检测、localStorage 持久化。
 */
class ShortcutRegistry {
  private shortcuts: Map<string, ShortcutAction> = new Map();

  constructor() {
    this.loadFromStorage();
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

    target.keys = newKeys;
    this.saveToStorage();
    return null;
  }

  /** 匹配键盘事件到注册的快捷键（守卫在 `findShortcut` 内，无法被绕过）。 */
  match(event: KeyboardEvent): ShortcutAction | null {
    return findShortcut(this.shortcuts.values(), event);
  }

  getAll(): ShortcutAction[] {
    return Array.from(this.shortcuts.values());
  }

  /** 按 category 分组返回快捷键，用于设置面板展示 */
  getByCategory(): Map<string, ShortcutAction[]> {
    const grouped = new Map<string, ShortcutAction[]>();
    for (const s of this.shortcuts.values()) {
      const list = grouped.get(s.category) || [];
      list.push(s);
      grouped.set(s.category, list);
    }
    return grouped;
  }

  /** 重置所有快捷键为默认值 */
  resetAll(): void {
    this.shortcuts.clear();
    for (const s of DEFAULT_SHORTCUTS) {
      this.shortcuts.set(s.id, { ...s });
    }
    this.saveToStorage();
  }

  // ── 持久化 ───────────────────────────────────

  private loadFromStorage(): void {
    // 合法的 action ID 集合（用于过滤已删除的旧快捷键）
    const validIds = new Set(DEFAULT_SHORTCUTS.map(s => s.id));

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const data: ShortcutAction[] = JSON.parse(raw);
        let hasInvalid = false;
        for (const s of data) {
          if (validIds.has(s.id) && isBindableShortcut(s.keys) && !isTerminalReservedShortcut(s.keys)) {
            this.shortcuts.set(s.id, s);
          } else {
            hasInvalid = true;
          }
        }
        // 合并缺失的默认快捷键（如新增的快捷键尚未写入用户的 localStorage）
        let hasMissing = false;
        for (const defaultShortcut of DEFAULT_SHORTCUTS) {
          if (!this.shortcuts.has(defaultShortcut.id)) {
            this.shortcuts.set(defaultShortcut.id, { ...defaultShortcut });
            hasMissing = true;
          }
        }
        if (hasInvalid || hasMissing) {
          this.saveToStorage();
        }
        return;
      }
    } catch (e) {
      console.warn("[ShortcutRegistry] Failed to load from localStorage, using defaults", e);
    }
    // 无存储数据或解析失败 → 使用默认值
    this.loadDefaults();
  }

  private loadDefaults(): void {
    for (const s of DEFAULT_SHORTCUTS) {
      this.shortcuts.set(s.id, { ...s });
    }
  }

  private saveToStorage(): void {
    try {
      const data = Array.from(this.shortcuts.values());
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn("[ShortcutRegistry] Failed to save to localStorage", e);
    }
  }
}

export const shortcutRegistry = new ShortcutRegistry();
