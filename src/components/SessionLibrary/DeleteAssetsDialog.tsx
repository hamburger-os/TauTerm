import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { ConnectionStatus } from "../../core/session-lifecycle";
import GlassButton from "../common/GlassButton";
import ConfirmDialog from "../common/ConfirmDialog";
import { useModalFocus } from "../common/useModalFocus";
import styles from "./SessionLibrary.module.css";

export type AssetDeleteMode = "keep-config" | "disconnect-and-delete";

export interface DeleteAssetAffectedInstance {
  id: string;
  name: string;
  state: ConnectionStatus;
  hasActiveTask?: boolean;
  /** Runtime guard summary counts (preferred over transfer-context fallback). */
  transferCount?: number;
  scriptCount?: number;
}

interface DeleteAssetsDialogProps {
  open: boolean;
  assetNames: string[];
  instances: DeleteAssetAffectedInstance[];
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (mode: AssetDeleteMode) => void;
}

/**
 * Business choice for deleting saved sessions (D08/D25).
 *
 * Without affected instances deletion is a binary confirmation and uses the
 * shared ConfirmDialog shell with fixed Cancel/Confirm labels. With instances,
 * the two mutually exclusive business outcomes ("keep instances as temporary"
 * vs "disconnect and delete") form an option group in the body; Cancel is the
 * single footer action, not a third peer in the choice group.
 */
export default function DeleteAssetsDialog({
  open,
  assetNames,
  instances,
  busy = false,
  onCancel,
  onConfirm,
}: DeleteAssetsDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, { open, busy, onDismiss: onCancel, focusKey: "delete-assets" });

  if (!open) return null;
  const totalTransfers = instances.reduce((sum, instance) => sum + (instance.transferCount ?? 0), 0);
  const totalScripts = instances.reduce((sum, instance) => sum + (instance.scriptCount ?? 0), 0);
  const totalTasks = totalTransfers + totalScripts;
  const taskCount = instances.filter(instance => instance.hasActiveTask).length;
  const visibleNames = assetNames.slice(0, 5);
  const extraCount = Math.max(0, assetNames.length - visibleNames.length);
  const title = t("sessionLibrary.deleteTitle", { count: assetNames.length });
  const message = t("sessionLibrary.deleteMessage");
  const nameChips = visibleNames.length > 0 && (
    <div className={styles.deleteNameList}>
      {visibleNames.map(name => <span key={name} className={styles.deleteNameChip}>{name}</span>)}
      {extraCount > 0 && <span className={styles.deleteNameChip}>+{extraCount}</span>}
    </div>
  );

  if (instances.length === 0) {
    return (
      <ConfirmDialog
        open
        title={title}
        message={message}
        intent="danger"
        busy={busy}
        onCancel={onCancel}
        onConfirm={() => onConfirm("keep-config")}
        testId="delete-assets-dialog"
        confirmTestId="delete-keep-config"
      >
        {nameChips}
      </ConfirmDialog>
    );
  }

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.deleteDialog} liquid-glass`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        data-testid="delete-assets-dialog"
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{title}</h3>
        <p className={styles.dialogText}>{message}</p>
        {nameChips}
        <div className={styles.dialogSection}>
          <div className={styles.dialogSectionTitle}>{t("sessionLibrary.affectedInstances")}</div>
          <ul className={styles.instanceList}>
            {instances.map(instance => (
              <li key={instance.id} className={styles.instanceListItem}>
                <span className={styles.instanceListName}>{instance.name}</span>
                <span className={styles.instanceListState}>
                  {t(`session.${instance.state}`)}
                  {(instance.transferCount ?? 0) > 0 ? ` · ${t("workGuard.transferCount", { count: instance.transferCount ?? 0 })}` : ""}
                  {(instance.scriptCount ?? 0) > 0 ? ` · ${t("workGuard.scriptCount", { count: instance.scriptCount ?? 0 })}` : ""}
                  {instance.hasActiveTask && (instance.transferCount ?? 0) === 0 && (instance.scriptCount ?? 0) === 0
                    ? ` · ${t("session.transferring")}`
                    : ""}
                </span>
              </li>
            ))}
          </ul>
          {totalTasks > 0 && (
            <div className={styles.dialogWarning} role="status">
              {t("sessionLibrary.activeTasksSummary", { transfers: totalTransfers, scripts: totalScripts })}
            </div>
          )}
          {totalTasks === 0 && taskCount > 0 && (
            <div className={styles.dialogWarning} role="status">
              {t("sessionLibrary.activeTasksNotice", { count: taskCount })}
            </div>
          )}
        </div>
        <div className={styles.deleteChoices} role="group" aria-label={t("sessionLibrary.deleteChoicesLabel")}>
          <GlassButton
            type="button"
            variant="secondary"
            data-testid="delete-keep-config"
            onClick={() => onConfirm("keep-config")}
            disabled={busy}
          >
            {t("sessionLibrary.deleteKeep")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="danger"
            data-testid="delete-disconnect-and-delete"
            onClick={() => onConfirm("disconnect-and-delete")}
            disabled={busy}
            loading={busy}
          >
            {t("sessionLibrary.deleteDisconnect")}
          </GlassButton>
        </div>
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onCancel} disabled={busy} data-modal-focus>
            {t("common.cancel")}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
