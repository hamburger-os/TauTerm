import type { ShortcutActionId } from "./actionIds";

/**
 * Pure keyboard-chord vocabulary for the shortcut system.
 *
 * This module owns *what a chord means*: normalizing a `KeyboardEvent` into a stable
 * string, which chords may be bound at all, and which action (if any) owns a chord.
 * It deliberately has no state and no storage: the registry adds persistence, the
 * settings panel adds recording UI, and the terminal consumes the same rules. Keeping
 * the rules here is what makes them testable in plain Node and impossible to bypass
 * from a component.
 */

/** 动作绑定（不含状态）。 */
export interface ShortcutAction {
  id: ShortcutActionId;
  keys: string; // e.g., "Ctrl+Shift+N"
  descriptionKey?: string; // i18n key for the description (preferred for display)
  description: string;     // fallback display text
  category: string;
}

/** 从 KeyboardEvent 构建按键字符串（如 "Ctrl+Shift+N"）。 */
export function buildKeyString(event: KeyboardEvent): string {
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("Ctrl");
  if (event.shiftKey) parts.push("Shift");
  if (event.altKey) parts.push("Alt");

  const key = event.key;
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return "";
  }

  let normalizedKey = key;
  if (/^Digit[0-9]$/.test(event.code)) {
    // Shift+digit reports the shifted glyph through `event.key` ("%" for shift+5),
    // so match digits by their physical key. Letters keep `event.key`: forcing the
    // physical code would break copy/paste on AZERTY, Dvorak and other layouts.
    normalizedKey = event.code.slice(5);
  }

  const keyMap: Record<string, string> = {
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
    " ": "Space", Escape: "Esc",
  };
  parts.push(
    keyMap[normalizedKey]
      || (normalizedKey.length === 1 ? normalizedKey.toUpperCase() : normalizedKey),
  );

  return parts.join("+");
}

const TERMINAL_RESERVED_KEYS = new Set([
  "Ctrl+C",
  "Ctrl+V",
  "Ctrl+Insert",
  "Shift+Insert",
]);

/**
 * These chords have fixed terminal semantics and must not be rebound through
 * the generic shortcut editor. Meta+C / Meta+V normalize to Ctrl+C / Ctrl+V
 * in buildKeyString and are therefore covered by the same guard.
 */
export function isTerminalReservedShortcut(keys: string): boolean {
  return TERMINAL_RESERVED_KEYS.has(keys);
}

/**
 * 快捷键是否允许绑定。
 *
 * 终端是全键盘输入面：没有修饰键的按键（`:`、`Up`、`F5`）属于终端程序自己的输入。
 * 一旦被全局动作截获，xterm 就收不到它——vim 的方向键、`:` 命令行会表现成"没反应"。
 * 空串（未绑定）合法，其余必须至少含一个 Ctrl / Alt。
 */
export function isBindableShortcut(keys: string): boolean {
  if (!keys) return true;
  const parts = keys.split("+");
  if (parts.length < 2) return false;
  return parts.some(part => part === "Ctrl" || part === "Alt");
}

/** 绑定被拒绝的原因；UI 用 i18n 文案表达，本模块只做判定。 */
export type ShortcutBindingFailure =
  | { reason: "no-modifier" }
  | { reason: "reserved" }
  | { reason: "duplicate"; action: ShortcutAction };

function keysMatch(pressed: string, registered: string): boolean {
  const pressedParts = pressed.split("+").sort();
  const registeredParts = registered.split("+").sort();
  if (pressedParts.length !== registeredParts.length) return false;
  return pressedParts.every((part, index) => part === registeredParts[index]);
}

/**
 * 事件是否命中某个动作。
 *
 * 两道 fail-closed 守卫在这里而不是调用方：终端保留键永远属于 PTY；没有
 * Ctrl/Alt 的按键永远属于终端程序本身（即使持久化数据被手工改坏也不得截获）。
 */
export function findShortcut(
  actions: Iterable<ShortcutAction>,
  event: KeyboardEvent,
): ShortcutAction | null {
  const pressed = buildKeyString(event);
  if (!pressed) return null;
  if (isTerminalReservedShortcut(pressed)) return null;
  if (!isBindableShortcut(pressed)) return null;

  for (const action of actions) {
    if (!action.keys) continue;
    if (keysMatch(pressed, action.keys)) return action;
  }
  return null;
}

/**
 * 判定 `newKeys` 能否绑定给 `id`，与持久化无关。
 *
 * 判定顺序固定：终端保留键 → 必须含修饰键 → 冲突。调用方只负责把 reason 翻译成文案。
 */
export function validateBinding(
  actions: Iterable<ShortcutAction>,
  id: ShortcutActionId,
  newKeys: string,
): ShortcutBindingFailure | null {
  // 终端保留键属于输入语义不变量；即使绕过设置页直接调用也必须 fail closed。
  for (const reserved of TERMINAL_RESERVED_KEYS) {
    if (keysMatch(newKeys, reserved)) return { reason: "reserved" };
  }
  if (!isBindableShortcut(newKeys)) {
    return { reason: "no-modifier" };
  }

  // 冲突检测：检查 newKeys 是否已被其他动作占用（未绑定的动作不参与冲突）
  for (const action of actions) {
    if (action.id !== id && newKeys && keysMatch(action.keys, newKeys)) {
      return { reason: "duplicate", action };
    }
  }
  return null;
}
