import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useToast } from "../../context/ToastContext";
import RightSidebarPanel from "../../components/RightSidebar/RightSidebarPanel";
import type { SerialControlRequest } from "../../core/generated/SerialControlRequest";
import type { SerialControlResponse } from "../../core/generated/SerialControlResponse";
import type { SerialModemStatus } from "../../core/generated/SerialModemStatus";
import { formatAppError } from "../../utils/appError";
import styles from "./SerialControlPanel.module.css";

const MODEM_POLL_INTERVAL_MS = 250;
const BREAK_DURATIONS = [100, 250, 500] as const;

interface SerialControlPanelProps {
  sessionId: string;
  isConnected: boolean;
}

export default function SerialControlPanel({
  sessionId,
  isConnected,
}: SerialControlPanelProps) {
  const { t } = useTranslation();
  const { state } = useSession();
  const { showToast } = useToast();

  const tab = state.tabs.find(item => item.id === sessionId);
  const runtimeId = tab?.runtimeId ?? null;
  const isActiveTab = state.activeTabId === sessionId;
  const rtsLockedByFlowControl = tab?.params?.flow_control === "rts_cts";

  const [expanded, setExpanded] = useState(false);
  const [dtr, setDtr] = useState(false);
  const [rts, setRts] = useState(false);
  const [breakActive, setBreakActive] = useState(false);
  const [breakDurationMs, setBreakDurationMs] = useState<number>(250);
  const [busy, setBusy] = useState(false);
  const [modemStatus, setModemStatus] = useState<SerialModemStatus | null>(null);

  const pollInFlightRef = useRef(false);

  // Reset line state when disconnected or runtime generation changes.
  useEffect(() => {
    if (!isConnected || !runtimeId) {
      setDtr(false);
      setRts(false);
      setBreakActive(false);
      setModemStatus(null);
    }
  }, [isConnected, runtimeId]);

  const sendControl = useCallback(async (request: SerialControlRequest): Promise<SerialControlResponse | null> => {
    if (!isConnected || !runtimeId) return null;
    try {
      return await invoke<SerialControlResponse>("serial_control", {
        sessionId,
        runtimeId,
        request,
      });
    } catch (error) {
      showToast("error", formatAppError(error));
      return null;
    }
  }, [isConnected, runtimeId, sessionId, showToast]);

  // Poll CTS/DSR/RI/CD only while this panel is expanded, connected, and active.
  useEffect(() => {
    if (!expanded || !isConnected || !isActiveTab || !runtimeId) return;
    let cancelled = false;

    const pollOnce = async () => {
      if (cancelled || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await invoke<SerialControlResponse>("serial_control", {
          sessionId,
          runtimeId,
          request: { op: "read_modem_status" } satisfies SerialControlRequest,
        });
        if (!cancelled && res.modemStatus) {
          setModemStatus(res.modemStatus);
        }
      } catch {
        // Transient busy (e.g., X/Y/ZModem lease) or disconnect; next tick retries cleanly.
      } finally {
        pollInFlightRef.current = false;
      }
    };

    void pollOnce();
    const timer = setInterval(() => {
      void pollOnce();
    }, MODEM_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [expanded, isConnected, isActiveTab, runtimeId, sessionId]);

  const handleToggleDtr = useCallback(async () => {
    if (busy || !isConnected) return;
    const next = !dtr;
    setBusy(true);
    try {
      const res = await sendControl({ op: "set_dtr", asserted: next });
      if (res && typeof res.dtr === "boolean") setDtr(res.dtr);
    } finally {
      setBusy(false);
    }
  }, [busy, dtr, isConnected, sendControl]);

  const handleToggleRts = useCallback(async () => {
    if (busy || !isConnected || rtsLockedByFlowControl) return;
    const next = !rts;
    setBusy(true);
    try {
      const res = await sendControl({ op: "set_rts", asserted: next });
      if (res && typeof res.rts === "boolean") setRts(res.rts);
    } finally {
      setBusy(false);
    }
  }, [busy, isConnected, rts, rtsLockedByFlowControl, sendControl]);

  const handlePulseBreak = useCallback(async () => {
    if (busy || !isConnected || breakActive) return;
    setBusy(true);
    try {
      const res = await sendControl({ op: "pulse_break", durationMs: breakDurationMs });
      if (res) {
        setBreakActive(false);
      }
    } finally {
      setBusy(false);
    }
  }, [breakActive, breakDurationMs, busy, isConnected, sendControl]);

  const handleToggleBreakHold = useCallback(async () => {
    if (busy || !isConnected) return;
    const next = !breakActive;
    setBusy(true);
    try {
      const res = await sendControl({ op: "set_break", active: next });
      if (res && typeof res.breakActive === "boolean") setBreakActive(res.breakActive);
    } finally {
      setBusy(false);
    }
  }, [breakActive, busy, isConnected, sendControl]);

  const indicators: Array<{ key: keyof SerialModemStatus; label: string }> = [
    { key: "cts", label: "CTS" },
    { key: "dsr", label: "DSR" },
    { key: "ri", label: "RI" },
    { key: "cd", label: "CD" },
  ];

  return (
    <RightSidebarPanel
      title={t("serial.controlLines.title")}
      defaultExpanded={false}
      onExpandedChange={setExpanded}
    >
      <div className={styles.panel} data-testid="serial-control-panel">
        <div className={styles.section}>
          <div className={styles.sectionLabel}>{t("serial.controlLines.outputs")}</div>
          <div className={styles.outputRow}>
            <button
              type="button"
              data-testid="serial-dtr-toggle"
              className={`${styles.lineBtn} liquid-glass-button ${dtr ? "liquid-theme-selected" : ""}`}
              aria-pressed={dtr}
              disabled={!isConnected || busy}
              onClick={() => { void handleToggleDtr(); }}
              title={t("serial.controlLines.dtrHint")}
            >
              <span>DTR</span>
              <span className={styles.stateDot} data-active={dtr ? "true" : "false"} />
            </button>
            <button
              type="button"
              data-testid="serial-rts-toggle"
              className={`${styles.lineBtn} liquid-glass-button ${rts && !rtsLockedByFlowControl ? "liquid-theme-selected" : ""}`}
              aria-pressed={rts && !rtsLockedByFlowControl}
              disabled={!isConnected || busy || rtsLockedByFlowControl}
              onClick={() => { void handleToggleRts(); }}
              title={
                rtsLockedByFlowControl
                  ? t("serial.controlLines.rtsLockedByFlowControl")
                  : t("serial.controlLines.rtsHint")
              }
            >
              <span>RTS</span>
              <span className={styles.stateDot} data-active={rts && !rtsLockedByFlowControl ? "true" : "false"} />
            </button>
          </div>
          {rtsLockedByFlowControl && (
            <div className={styles.hint}>{t("serial.controlLines.rtsLockedByFlowControl")}</div>
          )}
        </div>

        <div className={styles.section}>
          <div className={styles.sectionLabel}>{t("serial.controlLines.breakLabel")}</div>
          <div className={styles.breakRow}>
            <select
              className={`${styles.durationSelect} liquid-glass-input liquid-glass-select`}
              aria-label={t("serial.controlLines.breakDuration")}
              value={breakDurationMs}
              onChange={event => setBreakDurationMs(Number(event.target.value))}
              disabled={!isConnected || busy || breakActive}
            >
              {BREAK_DURATIONS.map(ms => (
                <option key={ms} value={ms}>{ms} ms</option>
              ))}
            </select>
            <button
              type="button"
              data-testid="serial-break-pulse"
              className={`${styles.breakBtn} liquid-glass-button`}
              disabled={!isConnected || busy || breakActive}
              onClick={() => { void handlePulseBreak(); }}
              title={t("serial.controlLines.breakPulseHint")}
            >
              {t("serial.controlLines.breakPulse")}
            </button>
            <button
              type="button"
              data-testid="serial-break-hold"
              className={`${styles.breakBtn} ${breakActive ? "liquid-glass-danger-button" : "liquid-glass-button"}`}
              aria-pressed={breakActive}
              disabled={!isConnected || busy}
              onClick={() => { void handleToggleBreakHold(); }}
              title={t("serial.controlLines.breakHoldHint")}
            >
              {breakActive ? t("serial.controlLines.breakRelease") : t("serial.controlLines.breakHold")}
            </button>
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionLabel}>{t("serial.controlLines.inputs")}</div>
          <div className={styles.inputGrid}>
            {indicators.map(item => {
              const active = Boolean(modemStatus?.[item.key]);
              return (
                <div
                  key={item.key}
                  className={`${styles.indicator} liquid-control-surface`}
                  data-active={active ? "true" : "false"}
                  title={`${item.label}: ${active ? t("serial.controlLines.high") : t("serial.controlLines.low")}`}
                >
                  <span className={styles.stateDot} data-active={active ? "true" : "false"} />
                  <span className={styles.indicatorName}>{item.label}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </RightSidebarPanel>
  );
}
