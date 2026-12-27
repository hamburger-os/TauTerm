import { useTranslation } from "react-i18next";
import ConfirmDialog from "../common/ConfirmDialog";
import type { DisconnectGuardDecision, ExitGuardDecision, RuntimeGuardActivity } from "../../core/runtime-guard";
import styles from "./WorkGuardDialog.module.css";

export type WorkGuardRequest =
  | { kind: "disconnect"; decision: DisconnectGuardDecision }
  | { kind: "exit"; decision: ExitGuardDecision };

interface WorkGuardDialogProps {
  open: boolean;
  request: WorkGuardRequest | null;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Shared active-work confirmation (D25 disconnect preflight + D51 exit guard).
 *
 * This is a binary confirmation: it composes the shared ConfirmDialog shell and
 * fixed Cancel/Confirm action labels. The business consequences live in the
 * title, description and task details below. Escape/overlay dismissal is
 * disabled while an ordered shutdown is running; failures keep the dialog and
 * window open so the user can retry or cancel.
 */
export default function WorkGuardDialog({
  open,
  request,
  busy = false,
  error = null,
  onCancel,
  onConfirm,
}: WorkGuardDialogProps) {
  const { t } = useTranslation();
  if (!open || !request) return null;
  const activityLabel = (activity: RuntimeGuardActivity) => {
    switch (activity.kind) {
      case "transfer": return t("workGuard.transferCount", { count: activity.count });
      case "script": return t("workGuard.scriptCount", { count: activity.count });
      case "journald": return t("workGuard.journaldCount", { count: activity.count });
      case "modbus_watch": return t("workGuard.modbusWatchCount", { count: activity.count });
      case "trdp_capture": return t("workGuard.trdpCaptureCount", { count: activity.count });
      case "iperf_client": return t("workGuard.iperfClientCount", { count: activity.count });
      case "sftp_save": return t("workGuard.sftpSaveCount", { count: activity.count });
      case "evidence_capture": return t("workGuard.evidenceCaptureCount", { count: activity.count });
    }
  };

  const isDisconnect = request.kind === "disconnect";
  const disconnectDecision = request.kind === "disconnect" ? request.decision : null;
  const exitDecision = request.kind === "exit" ? request.decision : null;
  const disconnectRoot = disconnectDecision?.root ?? null;

  const title = isDisconnect
    ? t("workGuard.disconnectTitle")
    : exitDecision?.reason === "unsaved"
      ? t("workGuard.exitUnsavedTitle")
      : t("workGuard.exitTitle");
  const description = isDisconnect
    ? t("workGuard.disconnectDescription", { name: disconnectRoot?.name ?? "" })
    : exitDecision?.reason === "unsaved"
      ? t("workGuard.exitUnsavedDescription")
      : exitDecision?.reason === "unknown"
        ? t("workGuard.exitUnknownDescription")
        : exitDecision?.reason === "both"
          ? t("workGuard.exitBothDescription", { count: exitDecision.activeTaskCount })
          : t("workGuard.exitTasksDescription", { count: exitDecision?.activeTaskCount ?? 0 });

  return (
    <ConfirmDialog
      open
      title={title}
      message={description}
      intent="danger"
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
      testId="work-guard-dialog"
      cancelTestId="work-guard-cancel"
      confirmTestId="work-guard-confirm"
      dialogAttributes={{ "data-guard-kind": request.kind }}
    >
      {disconnectDecision?.root && (
        <div className={styles.section}>
          <div className={styles.instanceName}>{disconnectDecision.root.name}</div>
          <div className={styles.taskList} data-testid="work-guard-task-list">
            {disconnectDecision.transfers > 0 && (
              <span className={styles.taskChip} data-task-kind="transfer">
                {t("workGuard.transferCount", { count: disconnectDecision.transfers })}
              </span>
            )}
            {disconnectDecision.scripts > 0 && (
              <span className={styles.taskChip} data-task-kind="script">
                {t("workGuard.scriptCount", { count: disconnectDecision.scripts })}
              </span>
            )}
            {disconnectDecision.otherTasks > 0 && (() => {
              const specificOther = disconnectDecision.root.activities.filter(
                activity => activity.kind !== "transfer" && activity.kind !== "script",
              );
              if (specificOther.length === 0) {
                return (
                  <span className={styles.taskChip} data-task-kind="other">
                    {t("workGuard.otherCount", { count: disconnectDecision.otherTasks })}
                  </span>
                );
              }
              return specificOther.map((activity, index) => (
                <span
                  key={`${activity.kind}:${activity.label ?? index}`}
                  className={styles.taskChip}
                  data-task-kind={activity.kind}
                >
                  {activityLabel(activity)}
                </span>
              ));
            })()}
          </div>
          <p className={styles.note}>{t("workGuard.disconnectNote")}</p>
        </div>
      )}

      {exitDecision && (
        <>
          {exitDecision.items.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>
                {t("workGuard.activeTasksHeading", { count: exitDecision.items.length })}
              </div>
              <div className={styles.taskList} data-testid="work-guard-task-list">
                {exitDecision.items.map(item => (
                  <details key={item.sessionId} className={styles.item} data-testid={`work-guard-item-${item.sessionId}`}>
                    <summary className={styles.itemSummary}>
                      <span className={styles.itemName}>{item.name}</span>
                      <span className={styles.itemCounts}>
                        {item.transfers > 0 && <span className={styles.taskChip}>{t("workGuard.transferCount", { count: item.transfers })}</span>}
                        {item.scripts > 0 && <span className={styles.taskChip}>{t("workGuard.scriptCount", { count: item.scripts })}</span>}
                        {item.otherTasks > 0 && <span className={styles.taskChip}>{t("workGuard.otherCount", { count: item.otherTasks })}</span>}
                      </span>
                    </summary>
                    <div className={styles.itemDetails}>
                      <div>{t("workGuard.itemState", { state: t(`session.${item.state}`) })}</div>
                      {item.childCount > 0 && <div>{t("workGuard.childCount", { count: item.childCount })}</div>}
                      {item.transferActive && <div>{t("workGuard.transferActive")}</div>}
                      {item.activities.map((activity, index) => (
                        <div key={`${activity.kind}:${activity.label ?? index}`}>
                          {activityLabel(activity)}
                          {activity.label ? ` — ${activity.label}` : ""}
                        </div>
                      ))}
                    </div>
                  </details>
                ))}
              </div>
              <div className={styles.hint}>{t("workGuard.detailsHint")}</div>
            </div>
          )}

          {exitDecision.items.length === 0 && exitDecision.activeTaskCount > 0 && (
            <div className={styles.section}>
              <div className={styles.note}>{t("workGuard.emptyTaskList", { count: exitDecision.activeTaskCount })}</div>
            </div>
          )}

          {exitDecision.unsavedEditors.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionTitle}>
                {t("workGuard.unsavedHeading", { count: exitDecision.unsavedEditors.length })}
              </div>
              <ul className={styles.unsavedList} data-testid="work-guard-unsaved-list">
                {exitDecision.unsavedEditors.map(editor => (
                  <li key={editor.id} className={styles.unsavedItem}>
                    <div className={styles.itemName}>{editor.title}</div>
                    {editor.detail && <div className={styles.itemDetails}>{editor.detail}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {exitDecision.cleanConnectedRoots > 0 && (
            <div className={styles.hint}>{t("workGuard.cleanRootsNote", { count: exitDecision.cleanConnectedRoots })}</div>
          )}
          {exitDecision.reason !== "unknown" && <p className={styles.note}>{t("workGuard.exitNote")}</p>}
        </>
      )}

      {error && (
        <div className={styles.error} role="alert" data-testid="work-guard-error">
          {error}
        </div>
      )}
    </ConfirmDialog>
  );
}
