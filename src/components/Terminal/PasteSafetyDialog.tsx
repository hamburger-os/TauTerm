import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { analyzeTerminalPaste, buildTerminalPastePreview } from "../../utils/terminalClipboard";
import ConfirmDialog from "../common/ConfirmDialog";
import styles from "./PasteSafetyDialog.module.css";

interface PasteSafetyDialogProps {
  text: string | null;
  broadcastTargetNames?: string[];
  onConfirm: () => void;
  onCancel: () => void;
}

export default function PasteSafetyDialog({
  text,
  broadcastTargetNames = [],
  onConfirm,
  onCancel,
}: PasteSafetyDialogProps) {
  const { t } = useTranslation();

  const analysis = useMemo(
    () => analyzeTerminalPaste(text ?? ""),
    [text],
  );
  const preview = useMemo(
    () => buildTerminalPastePreview(text ?? ""),
    [text],
  );
  const isBroadcast = broadcastTargetNames.length > 1;

  return (
    <ConfirmDialog
      open={text !== null}
      title={isBroadcast
        ? t("broadcast.pasteWarningTitle", { count: broadcastTargetNames.length })
        : t("terminal.pasteWarningTitle")}
      message={isBroadcast
        ? t("broadcast.pasteWarningMessage", {
          count: broadcastTargetNames.length,
          lines: analysis.contentLineCount,
        })
        : t("terminal.pasteWarningMessage", {
          lines: analysis.contentLineCount,
        })}
      intent={isBroadcast ? "danger" : undefined}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <div className={styles.content}>
        {isBroadcast && (
          <div className={styles.broadcastTargets} role="alert">
            <div className={styles.broadcastTargetsLabel}>
              {t("broadcast.pasteTargetsLabel", { count: broadcastTargetNames.length })}
            </div>
            <div className={styles.broadcastTargetsList}>
              {broadcastTargetNames.join(" · ")}
            </div>
          </div>
        )}
        <div className={styles.meta}>
          {t("terminal.pasteWarningMeta", {
            lines: analysis.contentLineCount,
            characters: analysis.characterCount,
          })}
        </div>

        <div className={styles.previewLabel}>{t("terminal.pasteWarningPreview")}</div>
        <pre className={`${styles.preview} liquid-control-surface`}>
          {preview.preview}
          {preview.truncated ? "\n…" : ""}
        </pre>
      </div>
    </ConfirmDialog>
  );
}
