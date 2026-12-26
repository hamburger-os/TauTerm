import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useCapture } from "../../context/CaptureContext";
import { useSession } from "../../context/SessionContext";
import { formatCaptureBytes } from "../../core/evidence-capture";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import styles from "./CaptureControl.module.css";

const SIZE_LIMIT_PRESETS_MB = [64, 256, 1024, 4096] as const;

/**
 * Topbar Evidence Capture pill & popover control.
 *
 * - Inactive: compact ghost button to start capture on the active session or open
 *   an existing `.tauterm-capture.jsonl` archive for read-only replay.
 * - Recording: prominent danger pill with live byte/gap counters, quick marker entry,
 *   and one-click stop.
 */
export default function CaptureControl() {
  const { t } = useTranslation();
  const { state: sessionState } = useSession();
  const {
    activeCaptures,
    recentCaptures,
    busy,
    startCapture,
    stopCapture,
    addMarker,
    openReplayDialog,
    openReplayById,
    exportCaptureCopy,
  } = useCapture();

  const activeTab = sessionState.tabs.find(tab => tab.id === sessionState.activeTabId) ?? null;
  const activeSessionCapture = activeTab ? activeCaptures[activeTab.id] ?? null : null;
  const anyActiveCount = Object.keys(activeCaptures).length;
  const canStartOnActive = Boolean(activeTab && activeTab.state === "connected" && !activeSessionCapture);

  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; right: number }>({ top: 40, right: 16 });
  const [sizeLimitMb, setSizeLimitMb] = useState<number>(256);
  const [markerLabel, setMarkerLabel] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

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
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleStart = useCallback(async (choosePath: boolean) => {
    if (!activeTab) return;
    await startCapture(activeTab.id, {
      choosePath,
      maxBytes: sizeLimitMb * 1024 * 1024,
    });
  }, [activeTab, sizeLimitMb, startCapture]);

  const handleStopActive = useCallback(async () => {
    if (!activeSessionCapture) return;
    await stopCapture(activeSessionCapture.sessionId);
  }, [activeSessionCapture, stopCapture]);

  const handleAddMarker = useCallback(async () => {
    if (!activeSessionCapture || !markerLabel.trim()) return;
    const ok = await addMarker(activeSessionCapture.sessionId, markerLabel);
    if (ok) setMarkerLabel("");
  }, [activeSessionCapture, addMarker, markerLabel]);

  const handleOpenReplayDialog = useCallback(async () => {
    setOpen(false);
    await openReplayDialog();
  }, [openReplayDialog]);

  const handleOpenRecentReplay = useCallback(async (captureId: string) => {
    setOpen(false);
    await openReplayById(captureId);
  }, [openReplayById]);

  const isRecordingCurrent = Boolean(activeSessionCapture);

  return (
    <div className={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="capture-toggle"
        className={`${styles.trigger} ${
          isRecordingCurrent
            ? `${styles.triggerActive} liquid-glass-danger-button`
            : "liquid-glass-ghost-button"
        }`}
        onClick={handleToggleOpen}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={isRecordingCurrent ? t("capture.recordingTooltip") : t("capture.title")}
      >
        {isRecordingCurrent ? (
          <>
            <span className={styles.recDot} aria-hidden="true" />
            <span className={styles.activeLabel}>
              {t("capture.recBadge", { size: formatCaptureBytes(activeSessionCapture!.totalBytes) })}
            </span>
          </>
        ) : (
          <>
            <Icon name="log" size="sm" />
            {anyActiveCount > 0 && (
              <span className={styles.bgBadge}>{anyActiveCount}</span>
            )}
          </>
        )}
      </button>

      {isRecordingCurrent && (
        <button
          type="button"
          data-testid="capture-stop-quick"
          className={`${styles.stopBtn} liquid-glass-danger-button`}
          onClick={() => void handleStopActive()}
          disabled={busy}
          aria-label={t("capture.stop")}
          title={t("capture.stop")}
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
          aria-label={t("capture.title")}
          data-testid="capture-popover"
        >
          <div className={styles.header}>
            <span className={styles.title}>{t("capture.title")}</span>
            <p className={styles.hint}>{t("capture.description")}</p>
          </div>

          {activeSessionCapture ? (
            <div className={styles.activeSection}>
              <div className={styles.statsGrid}>
                <div className={styles.statCell}>
                  <span className={styles.statLabel}>{t("capture.events")}</span>
                  <span className={styles.statValue}>{activeSessionCapture.totalEvents}</span>
                </div>
                <div className={styles.statCell}>
                  <span className={styles.statLabel}>{t("capture.size")}</span>
                  <span className={styles.statValue}>
                    {formatCaptureBytes(activeSessionCapture.totalBytes)}
                  </span>
                </div>
                <div className={styles.statCell}>
                  <span className={styles.statLabel}>{t("capture.markers")}</span>
                  <span className={styles.statValue}>{activeSessionCapture.markerCount}</span>
                </div>
                <div className={styles.statCell}>
                  <span className={styles.statLabel}>{t("capture.gaps")}</span>
                  <span className={activeSessionCapture.gapCount > 0 ? styles.statWarn : styles.statValue}>
                    {activeSessionCapture.gapCount}
                  </span>
                </div>
              </div>

              <div className={styles.markerRow}>
                <input
                  type="text"
                  className={`${styles.markerInput} liquid-glass-input`}
                  placeholder={t("capture.markerPlaceholder")}
                  value={markerLabel}
                  onChange={event => setMarkerLabel(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleAddMarker();
                    }
                  }}
                  aria-label={t("capture.addMarker")}
                />
                <GlassButton
                  size="sm"
                  variant="secondary"
                  disabled={!markerLabel.trim()}
                  onClick={() => void handleAddMarker()}
                >
                  {t("capture.addMarker")}
                </GlassButton>
              </div>

              <GlassButton
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => void handleStopActive()}
              >
                {t("capture.stop")}
              </GlassButton>
            </div>
          ) : (
            <div className={styles.startSection}>
              <div className={styles.limitRow}>
                <label className={styles.limitLabel} htmlFor="capture-size-limit">
                  {t("capture.sizeLimit")}
                </label>
                <select
                  id="capture-size-limit"
                  className={`${styles.limitSelect} liquid-glass-input liquid-glass-select`}
                  value={sizeLimitMb}
                  onChange={event => setSizeLimitMb(Number(event.target.value))}
                >
                  {SIZE_LIMIT_PRESETS_MB.map(mb => (
                    <option key={mb} value={mb}>
                      {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                    </option>
                  ))}
                </select>
              </div>

              <div className={styles.actionRow}>
                <GlassButton
                  size="sm"
                  variant="primary"
                  disabled={!canStartOnActive || busy}
                  onClick={() => void handleStart(false)}
                >
                  {t("capture.start")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="secondary"
                  disabled={!canStartOnActive || busy}
                  onClick={() => void handleStart(true)}
                >
                  {t("capture.startChoosePath")}
                </GlassButton>
              </div>

              {!canStartOnActive && (
                <div className={styles.emptyHint}>{t("capture.connectSessionFirst")}</div>
              )}
            </div>
          )}

          <div className={styles.divider} />

          <div className={styles.replaySection}>
            <div className={styles.sectionHeader}>
              <span className={styles.sectionTitle}>{t("capture.replayHeading")}</span>
              <GlassButton
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void handleOpenReplayDialog()}
              >
                {t("capture.openArchive")}
              </GlassButton>
            </div>

            {recentCaptures.length > 0 && (
              <div className={styles.recentList}>
                {recentCaptures.slice(0, 3).map(item => (
                  <div key={item.captureId} className={`${styles.recentRow} liquid-interactive-row`}>
                    <div className={styles.recentMeta}>
                      <span className={styles.recentEvents}>
                        {t("capture.recentSummary", {
                          events: item.totalEvents,
                          size: formatCaptureBytes(item.totalBytes),
                        })}
                      </span>
                      {item.gapCount > 0 && (
                        <span className={styles.gapPill}>
                          {t("capture.gapBadge", { count: item.gapCount })}
                        </span>
                      )}
                    </div>
                    <div className={styles.recentActions}>
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void handleOpenRecentReplay(item.captureId)}
                      >
                        {t("capture.replay")}
                      </GlassButton>
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void exportCaptureCopy(item.captureId)}
                      >
                        {t("capture.export")}
                      </GlassButton>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
