import { useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../common/useModalFocus";

interface SendBarModalProps {
  open: boolean;
  title: string;
  overlayClassName: string;
  modalClassName: string;
  titleClassName: string;
  onClose: () => void;
  children: ReactNode;
}

/**
 * Shared accessible modal shell for SendBar dialogs (rename, import confirmation).
 * Owns portal mounting, ARIA dialog semantics, Escape dismiss, focus trap, and focus restore.
 */
export default function SendBarModal({
  open,
  title,
  overlayClassName,
  modalClassName,
  titleClassName,
  onClose,
  children,
}: SendBarModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModalFocus(dialogRef, { open, busy: false, onDismiss: onClose });

  if (!open) return null;
  return createPortal(
    <div
      className={`${overlayClassName} glass-overlay`}
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`${modalClassName} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h3 id={titleId} className={titleClassName}>{title}</h3>
        {children}
      </div>
    </div>,
    document.body,
  );
}
