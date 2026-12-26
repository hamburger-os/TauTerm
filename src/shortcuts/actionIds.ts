/**
 * 快捷键 Action ID 常量
 *
 * 集中定义所有快捷键动作标识符，避免魔术字符串分散在代码中。
 * 使用 `as const` 确保类型安全。
 */

export const ACTION_IDS = {
  // Session
  SESSION_NEW: "session.new",
  SESSION_CLOSE: "session.close",
  SESSION_NEXT: "session.next",
  SESSION_PREV: "session.prev",
  // Terminal
  TERMINAL_COPY: "terminal.copy",
  TERMINAL_PASTE: "terminal.paste",
  TERMINAL_SEARCH: "terminal.search",
  TERMINAL_SELECT_ALL: "terminal.selectAll",
  TERMINAL_CLEAR: "terminal.clear",
  TERMINAL_RESET: "terminal.reset",

  // Workspace
  WORKSPACE_SPLIT_RIGHT: "workspace.splitRight",
  WORKSPACE_SPLIT_DOWN: "workspace.splitDown",

  // Application
  PALETTE_OPEN: "palette.open",
  QUICK_OPEN: "palette.quickOpen",
  SIDEBAR_TOGGLE: "sidebar.toggle",
  RIGHT_SIDEBAR_TOGGLE: "rightSidebar.toggle",
  SERIAL_REFRESH: "serial.refresh",
  CAPTURE_OPEN_REPLAY: "capture.openReplay",
} as const;

export type ShortcutActionId = (typeof ACTION_IDS)[keyof typeof ACTION_IDS];
