import { useTranslation } from "react-i18next";
import type { ViewSwitcherOverlayState } from "../../hooks/useViewSwitcher";
import styles from "./ViewSwitcherOverlay.module.css";

interface ViewSwitcherOverlayProps {
  state: ViewSwitcherOverlayState;
}

/** Transient Ctrl+Tab overlay (D36); focus stays in the terminal, so it is a live status, not a modal. */
export default function ViewSwitcherOverlay({ state }: ViewSwitcherOverlayProps) {
  const { t } = useTranslation();
  if (!state.open || state.candidates.length === 0) return null;
  return (
    <div className={styles.overlay} data-testid="view-switcher-overlay" aria-live="polite">
      <div className={`${styles.panel} liquid-glass`} role="status">
        <div className={styles.title}>{t("viewSwitcher.title")}</div>
        <ul className={styles.list}>
          {state.candidates.map((candidate, index) => (
            <li
              key={candidate.viewId}
              className={`${styles.item} liquid-interactive-row`}
              data-current={index === state.selectedIndex}
              aria-selected={index === state.selectedIndex}
            >
              <span className={styles.itemText}>
                <span className={styles.itemTitle}>
                  {candidate.title}
                  {candidate.current && <span className={styles.currentMark}>{t("viewSwitcher.current")}</span>}
                </span>
                {candidate.subtitle && <span className={styles.itemSubtitle}>{candidate.subtitle}</span>}
              </span>
              <span className={styles.itemMeta}>
                {[candidate.paneLabel, candidate.stateLabel].filter(Boolean).join(" · ")}
              </span>
            </li>
          ))}
        </ul>
        <div className={styles.hint}>{t("viewSwitcher.hint")}</div>
      </div>
    </div>
  );
}
