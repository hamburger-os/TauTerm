/**
 * 共享 DOM 工具函数
 */

export const modalDialogSelector = '[aria-modal="true"]';
const tabStopSelector = 'button, input, select, textarea, a[href], summary, [tabindex]';

export function isTabKey(event: KeyboardEvent): boolean {
  // WebKitGTK can preserve Tab's physical code when Shift+Tab has no logical key.
  return event.key === "Tab" || (event.key === "Unidentified" && event.code === "Tab");
}

export function getTabStops(container: HTMLElement): HTMLElement[] {
  const controls = [...container.querySelectorAll<HTMLElement>(tabStopSelector)].filter(
    element => element.tabIndex >= 0 && !element.matches(":disabled")
      && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible",
  );
  const selectedRadios = controls.filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && element.type === "radio" && element.checked,
  );

  // Native Tab navigation skips the other members of a named, selected radio group.
  return controls.filter(element =>
    !(element instanceof HTMLInputElement && element.type === "radio" && element.name && !element.checked
      && selectedRadios.some(selected => selected.name === element.name && selected.form === element.form)),
  );
}

/** 检测当前焦点是否在输入框内（INPUT / TEXTAREA / contentEditable） */
export function isInputFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  // xterm.js uses a hidden textarea for keyboard capture;
  // shortcuts should still work when the terminal is focused
  if (el instanceof HTMLElement && el.closest(".xterm")) {
    return false;
  }
  const tag = (el as HTMLElement).tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || (el as HTMLElement).isContentEditable;
}
