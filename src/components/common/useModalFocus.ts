import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

const modalStack: Array<{ modal: HTMLElement; layer: number }> = [];
const focusableSelector = [
  "button", "input", "select", "textarea", "a[href]", "summary", "[tabindex]",
].join(",");

function topModal() {
  let top: (typeof modalStack)[number] | undefined;
  for (const entry of modalStack) {
    if (!top || entry.layer >= top.layer) top = entry;
  }
  return top?.modal;
}

export function useModalFocus(
  ref: RefObject<HTMLElement>,
  { open, busy, onDismiss, focusKey }: {
    open: boolean;
    busy: boolean;
    onDismiss: () => void;
    focusKey?: string;
  },
) {
  const current = useRef({ busy, onDismiss });
  useLayoutEffect(() => {
    current.current = { busy, onDismiss };
  }, [busy, onDismiss]);

  useLayoutEffect(() => {
    const modal = ref.current;
    if (!open || !modal) return;
    const trigger = document.activeElement;
    const overlay = modal.closest(".glass-overlay") ?? modal;
    const entry = { modal, layer: Number(getComputedStyle(overlay).zIndex) || 0 };
    modalStack.push(entry);

    const onKeyDown = (event: KeyboardEvent) => {
      if (topModal() !== modal) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!current.current.busy) current.current.onDismiss();
        return;
      }
      // WebKitGTK can preserve Tab's physical code when Shift+Tab has no logical key.
      const isTab = event.key === "Tab" || (event.key === "Unidentified" && event.code === "Tab");
      if (!isTab) return;
      const controls = [...modal.querySelectorAll<HTMLElement>(focusableSelector)].filter(
        element => element.tabIndex >= 0 && !element.matches(":disabled")
          && element.getClientRects().length > 0
          && getComputedStyle(element).visibility === "visible",
      );
      const index = controls.indexOf(document.activeElement as HTMLElement);
      if (index >= 0 && (event.shiftKey ? index > 0 : index < controls.length - 1)) return;

      event.preventDefault();
      ((event.shiftKey ? controls[controls.length - 1] : controls[0]) ?? modal).focus();
    };
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      const wasTop = topModal() === modal;
      modalStack.splice(modalStack.indexOf(entry), 1);
      if (!wasTop) return;

      const parentModal = topModal();
      requestAnimationFrame(() => {
        if (topModal() !== parentModal) return;
        if (trigger instanceof HTMLElement && trigger.isConnected && (!parentModal || parentModal.contains(trigger))) {
          trigger.focus();
        } else {
          parentModal?.focus();
        }
      });
    };
  }, [open, ref]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const modal = ref.current;
      if (!modal || topModal() !== modal) return;
      const initial = busy ? null : modal.querySelector<HTMLElement>("[data-modal-focus]:not(:disabled)");
      (initial ?? modal).focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, focusKey, open, ref]);
}
