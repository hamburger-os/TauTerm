import { type ReactNode, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "./useModalFocus";
import styles from "./ToolDialog.module.css";

interface ToolDialogProps {
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
}

export default function ToolDialog({ title, busy = false, onClose, children, actions }: ToolDialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModalFocus(ref, { open: true, busy, onDismiss: onClose });
  return createPortal(
    <div className={styles.overlay + " glass-overlay"} onClick={event => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div ref={ref} className={styles.dialog + " liquid-glass"} tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy || undefined}>
        <h2 id={titleId} className={styles.title}>{title}</h2>
        <div className={styles.content}>{children}</div>
        <div className={styles.actions}>{actions}</div>
      </div>
    </div>,
    document.body,
  );
}
