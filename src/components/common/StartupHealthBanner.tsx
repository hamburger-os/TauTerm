import { useTranslation } from "react-i18next";
import { useStartupHealth } from "../../context/platform-context";
import styles from "./StartupHealthBanner.module.css";

/**
 * Persistent notice about capabilities that are unavailable in this installation.
 *
 * The report comes from Rust (`get_startup_health`). Only non-ok items are listed; fatal states
 * stop startup in `runtime_health::abort_if_fatal` before the main window is shown.
 *
 * The banner is informational only and never intercepts pointer input, so it cannot block the
 * controls underneath it. It is intentionally persistent while the degraded state lasts; the
 * affected entry points keep their own capability state instead of being globally disabled.
 */
export default function StartupHealthBanner() {
  const { t } = useTranslation();
  const health = useStartupHealth();

  if (!health) return null;
  const issues = health.items.filter((item) => item.level !== "ok");
  if (issues.length === 0) return null;

  return (
    <div
      role="status"
      data-testid="startup-health-banner"
      className={`${styles.banner} liquid-glass-float liquid-glass-sampling`}
    >
      <strong>{t("startupHealth.title")}</strong>
      <ul className={styles.items}>
        {issues.map((issue) => (
          <li key={issue.id} title={issue.detail}>
            {t(`startupHealth.${issue.id}`, { defaultValue: t("startupHealth.unknown") })}
          </li>
        ))}
      </ul>
      <span className={styles.hint}>{t("startupHealth.hint")}</span>
    </div>
  );
}
