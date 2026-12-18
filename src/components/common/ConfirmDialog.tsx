import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useTranslation } from "react-i18next";
import GlassButton from "./GlassButton";
import Icon from "./Icon";
import { useModalFocus } from "./useModalFocus";
import styles from "./ConfirmDialog.module.css";

export type ConfirmDialogIntent = "primary" | "danger";
export type ConfirmDialogSize = "compact" | "default";

interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  message?: ReactNode;
  children?: ReactNode;
  intent?: ConfirmDialogIntent;
  size?: ConfirmDialogSize;
  busy?: boolean;
  /** Optional stable selectors for domain dialogs built on this shared shell. */
  testId?: string;
  cancelTestId?: string;
  confirmTestId?: string;
  dialogAttributes?: Record<string, string>;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * TauTerm 两按钮确认框的唯一公共实现。
 *
 * 文案合同固定为“取消 / 确认”（由 common.cancel / common.confirm 国际化），
 * 调用方只提供要确认的业务内容与危险级别，避免各模块再次产生不同的
 * Delete / Continue / Paste Anyway 等确认动作文案和不同的弹窗壳实现。
 */
export default function ConfirmDialog({
  open,
  title,
  message,
  children,
  intent = "primary",
  size = "default",
  busy = false,
  testId,
  cancelTestId,
  confirmTestId,
  dialogAttributes,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const id = useId().replace(/:/g, "");
  const titleId = `confirm-dialog-title-${id}`;
  const messageId = `confirm-dialog-message-${id}`;

  useModalFocus(dialogRef, { open, busy, onDismiss: onCancel });

  // 队列型确认（例如多个 SSH 主机密钥请求）可能在保持 open=true 的同时
  // 替换标题/正文。若上一项通过“确认”按钮完成，焦点会留在同一按钮 DOM 上；
  // 新一项必须重新回到安全的“取消”动作，避免 Enter/Space 连续接受下一项。
  useEffect(() => {
    if (!open || busy) return;
    const frame = requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      const confirmAction = dialog?.querySelector<HTMLButtonElement>('[data-action="confirm"]');
      if (confirmAction && document.activeElement === confirmAction) {
        dialog
          ?.querySelector<HTMLButtonElement>('[data-action="cancel"]:not(:disabled)')
          ?.focus();
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, message, open, title]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className={`${styles.overlay} glass-overlay`}
          initial={reducedMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.12 }}
          onMouseDown={(event) => {
            if (!busy && event.target === event.currentTarget) onCancel();
          }}
        >
          <motion.div
            ref={dialogRef}
            className={`${styles.dialog} ${size === "compact" ? styles.compact : ""} liquid-glass`}
            role="alertdialog"
            aria-modal="true"
            aria-busy={busy || undefined}
            aria-labelledby={titleId}
            aria-describedby={message ? messageId : undefined}
            data-testid={testId}
            {...dialogAttributes}
            tabIndex={-1}
            initial={reducedMotion ? false : { opacity: 0, scale: 0.97, y: 6 }}
            animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: reducedMotion ? 0 : 0.12 }}
          >
            <div className={styles.header}>
              <span className={styles.warningIcon} aria-hidden="true">
                <Icon name="warning" size="md" />
              </span>
              <div className={styles.headerText}>
                <h3 id={titleId} className={styles.title}>{title}</h3>
                {message && <div id={messageId} className={styles.message}>{message}</div>}
              </div>
            </div>

            {children && <div className={styles.body}>{children}</div>}

            <div className={styles.footer}>
              <GlassButton
                type="button"
                variant="ghost"
                size="md"
                className={styles.actionButton}
                data-action="cancel"
                data-modal-focus
                data-testid={cancelTestId}
                disabled={busy}
                onClick={onCancel}
              >
                {t("common.cancel")}
              </GlassButton>
              <GlassButton
                type="button"
                variant={intent}
                size="md"
                className={styles.actionButton}
                data-action="confirm"
                data-testid={confirmTestId}
                loading={busy}
                onClick={onConfirm}
              >
                {t("common.confirm")}
              </GlassButton>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
