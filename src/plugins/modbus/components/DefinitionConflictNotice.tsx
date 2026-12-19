import { useTranslation } from "react-i18next";
import styles from "../Modbus.module.css";

/**
 * Shown when a definition write lost the optimistic revision CAS
 * (`session_library_conflict`). The local draft stays visible; autosave/apply stays stopped until
 * the user explicitly reloads the authoritative Session Library definition.
 */
export default function DefinitionConflictNotice({
  onReload,
  busy = false,
  testId = "modbus-definition-conflict",
}: {
  onReload: () => void;
  busy?: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.conflict} role="alert" data-testid={testId}>
      <span>{t("appErrors.session_library_conflict")}</span>
      <button
        type="button"
        className="liquid-glass-button"
        onClick={onReload}
        disabled={busy}
      >
        {t("sessionLibrary.reloadFromServer")}
      </button>
    </div>
  );
}
