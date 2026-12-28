import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useBroadcast } from "../../context/BroadcastContext";
import { getTabStops, isTabKey, modalDialogSelector } from "../../utils/dom";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import styles from "./BroadcastControl.module.css";

/**
 * Topbar Broadcast Input pill & explicit target picker popover.
 *
 * Inactive state stays unobtrusive; active state renders a prominent warning pill
 * with target count and a one-click Stop control so accidental broadcasts are
 * immediately visible and reversible.
 */
export default function BroadcastControl() {
  const { t } = useTranslation();
  const {
    active,
    eligibleTabs,
    activeTargetTabs,
    visiblePaneSessionIds,
    isTarget,
    setActive,
    toggleTarget,
    selectVisibleSplitTerminals,
    stopBroadcast,
  } = useBroadcast();

  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; right: number }>({ top: 40, right: 16 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const isBroadcasting = active && activeTargetTabs.length > 0;

  const updatePos = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPopoverPos({
      top: rect.bottom + 6,
      right: Math.max(8, window.innerWidth - rect.right),
    });
  }, []);

  const handleToggleOpen = useCallback(() => {
    setOpen(prev => {
      if (!prev) updatePos();
      return !prev;
    });
  }, [updatePos]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // A modal opened above the popover (for example Command Palette) owns the focus trap.
      if (document.querySelector(modalDialogSelector)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (!isTabKey(event)) return;
      const popover = popoverRef.current;
      if (!popover) return;
      const controls = getTabStops(popover);
      if (controls.length === 0) {
        event.preventDefault();
        popover.focus();
        return;
      }
      const activeElement = document.activeElement as HTMLElement | null;
      const index = activeElement ? controls.indexOf(activeElement) : -1;
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault();
          controls[controls.length - 1].focus();
        }
      } else if (index === -1 || index === controls.length - 1) {
        event.preventDefault();
        controls[0].focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    const frame = requestAnimationFrame(() => popoverRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="broadcast-toggle"
        className={`${styles.trigger} ${isBroadcasting ? `${styles.triggerActive} liquid-glass-danger-button` : "liquid-glass-ghost-button"}`}
        onClick={handleToggleOpen}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          isBroadcasting
            ? t("broadcast.activeTooltip", { count: activeTargetTabs.length })
            : t("broadcast.title")
        }
        title={isBroadcasting ? t("broadcast.activeTooltip", { count: activeTargetTabs.length }) : t("broadcast.title")}
      >
        <Icon name="send" size="sm" />
        {isBroadcasting && (
          <span className={styles.activeLabel}>
            {t("broadcast.activeBadge", { count: activeTargetTabs.length })}
          </span>
        )}
      </button>

      {isBroadcasting && (
        <button
          type="button"
          data-testid="broadcast-stop"
          className={`${styles.stopBtn} liquid-glass-danger-button`}
          onClick={stopBroadcast}
          aria-label={t("broadcast.stop")}
          title={t("broadcast.stop")}
        >
          <Icon name="stop" size="xs" />
        </button>
      )}

      {open && createPortal(
        <div
          ref={popoverRef}
          className={`${styles.popover} liquid-glass-float liquid-glass-sampling`}
          style={{ top: popoverPos.top, right: popoverPos.right }}
          role="dialog"
          aria-label={t("broadcast.title")}
          tabIndex={-1}
          data-testid="broadcast-popover"
        >
          <div className={styles.popoverHeader}>
            <div className={styles.popoverTitleRow}>
              <span className={styles.popoverTitle}>{t("broadcast.title")}</span>
              <label
                className="liquid-glass-toggle"
                title={t("broadcast.enableToggle")}
                data-testid="broadcast-enable-toggle"
              >
                <input
                  type="checkbox"
                  data-testid="broadcast-enable"
                  checked={isBroadcasting}
                  disabled={eligibleTabs.length === 0}
                  aria-label={t("broadcast.enableToggle")}
                  onChange={event => setActive(event.target.checked)}
                />
                <div />
              </label>
            </div>
            <p className={styles.popoverHint}>{t("broadcast.safetyHint")}</p>
          </div>

          <div className={styles.quickActions}>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={eligibleTabs.filter(tab => visiblePaneSessionIds.has(tab.id)).length === 0}
              onClick={selectVisibleSplitTerminals}
            >
              {t("broadcast.selectVisiblePanes")}
            </GlassButton>
            {isBroadcasting && (
              <GlassButton size="sm" variant="danger" onClick={stopBroadcast}>
                {t("broadcast.stop")}
              </GlassButton>
            )}
          </div>

          <div className={styles.targetList}>
            {eligibleTabs.length === 0 ? (
              <div className={styles.empty}>{t("broadcast.noEligibleSessions")}</div>
            ) : (
              eligibleTabs.map(tab => {
                const checked = isTarget(tab.id);
                const inPane = visiblePaneSessionIds.has(tab.id);
                return (
                  <label key={tab.id} className={`${styles.targetRow} liquid-interactive-row`}>
                    <input
                      type="checkbox"
                      data-testid={`broadcast-target-${tab.id}`}
                      data-target-name={tab.name}
                      checked={checked}
                      onChange={() => toggleTarget(tab.id)}
                    />
                    <span className={styles.targetInfo}>
                      <span className={styles.targetName}>{tab.name}</span>
                      <span className={styles.targetMeta}>{tab.endpoint}</span>
                    </span>
                    {inPane && (
                      <span className={styles.paneTag}>{t("broadcast.inPaneTag")}</span>
                    )}
                  </label>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
