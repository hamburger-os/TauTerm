import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useTransfer } from "../../context/TransferContext";
import { useToast } from "../../context/ToastContext";
import RightSidebarPanel from "../../components/RightSidebar/RightSidebarPanel";
import type { SerialControlRequest } from "../../core/generated/SerialControlRequest";
import type { SerialControlResponse } from "../../core/generated/SerialControlResponse";
import type { SerialModemStatus } from "../../core/generated/SerialModemStatus";
import { formatAppError } from "../../utils/appError";
import styles from "./SerialControlPanel.module.css";

const MODEM_POLL_INTERVAL_MS = 250;
const MODEM_POLL_FAILURE_THRESHOLD = 3;
const BREAK_DURATIONS = [100, 250, 500] as const;

interface SerialLineState {
  dtr: boolean;
  rts: boolean;
  breakActive: boolean;
}

const DEFAULT_LINE_STATE: SerialLineState = { dtr: false, rts: false, breakActive: false };

// Persist output line state per live runtimeId across right-sidebar collapse/remount;
// new connections get a fresh runtimeId so stale state never carries across reconnects.
const lineStateByRuntime = new Map<string, SerialLineState>();

function readLineState(runtimeId: string | null): SerialLineState {
  if (!runtimeId) return DEFAULT_LINE_STATE;
  return lineStateByRuntime.get(runtimeId) ?? DEFAULT_LINE_STATE;
}

function writeLineState(runtimeId: string | null, next: SerialLineState): void {
  if (!runtimeId) return;
  lineStateByRuntime.set(runtimeId, next);
  if (lineStateByRuntime.size > 64) {
    const oldest = lineStateByRuntime.keys().next().value;
    if (oldest !== undefined) lineStateByRuntime.delete(oldest);
  }
}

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
  const { getActiveTaskForSession } = useTransfer();
  const { showToast } = useToast();

  const tab = state.tabs.find(item => item.id === sessionId);
  const runtimeId = tab?.runtimeId ?? null;
  const isActiveTab = state.activeTabId === sessionId;
  const rtsLockedByFlowControl = tab?.params?.flow_control === "rts_cts";
  const activeTransfer = getActiveTaskForSession(sessionId);
  const transferExclusive = Boolean(
    activeTransfer
    && (activeTransfer.protocol === "xmodem"
      || activeTransfer.protocol === "ymodem"
      || activeTransfer.protocol === "zmodem"),
  );
  const controlsDisabled = !isConnected || transferExclusive;

  const [expanded, setExpanded] = useState(false);
  const [dtr, setDtr] = useState(() => readLineState(runtimeId).dtr);
  const [rts, setRts] = useState(() => readLineState(runtimeId).rts);
  const [breakActive, setBreakActive] = useState(() => readLineState(runtimeId).breakActive);
  const [breakDurationMs, setBreakDurationMs] = useState<number>(250);
  const [busy, setBusy] = useState(false);
  const [modemStatus, setModemStatus] = useState<SerialModemStatus | null>(null);
  const [modemStatusUnavailable, setModemStatusUnavailable] = useState(false);

  const pollInFlightRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const mountedRef = useRef(true);
  const runtimeIdRef = useRef(runtimeId);
  runtimeIdRef.current = runtimeId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Restore or reset line state when connection or runtime generation changes.
  useEffect(() => {
    pollFailuresRef.current = 0;
    setModemStatusUnavailable(false);
    if (!isConnected || !runtimeId) {
      if (runtimeId) lineStateByRuntime.delete(runtimeId);
      setDtr(false);
      setRts(false);
      setBreakActive(false);
      setModemStatus(null);
      return;
    }
    setModemStatus(null);
    const saved = readLineState(runtimeId);
    setDtr(saved.dtr);
    setRts(saved.rts);
    setBreakActive(saved.breakActive);
  }, [isConnected, runtimeId]);

  const commitLineState = useCallback((targetRuntimeId: string, patch: Partial<SerialLineState>) => {
    const merged: SerialLineState = { ...readLineState(targetRuntimeId), ...patch };
    writeLineState(targetRuntimeId, merged);
    if (mountedRef.current && runtimeIdRef.current === targetRuntimeId) {
      if (patch.dtr !== undefined) setDtr(patch.dtr);
      if (patch.rts !== undefined) setRts(patch.rts);
      if (patch.breakActive !== undefined) setBreakActive(patch.breakActive);
    }
  }, []);

  const sendControl = useCallback(async (
    request: SerialControlRequest,
  ): Promise<{ targetRuntimeId: string; response: SerialControlResponse } | null> => {
    if (!isConnected || !runtimeId || transferExclusive) return null;
    const targetRuntimeId = runtimeId;
    try {
      const response = await invoke<SerialControlResponse>("serial_control", {
        sessionId,
        runtimeId: targetRuntimeId,
        request,
      });
      if (!mountedRef.current || runtimeIdRef.current !== targetRuntimeId) return null;
      return { targetRuntimeId, response };
    } catch (error) {
      if (mountedRef.current && runtimeIdRef.current === targetRuntimeId) {
        showToast("error", formatAppError(error));
      }
      return null;
    }
  }, [isConnected, runtimeId, sessionId, showToast, transferExclusive]);

  // Poll CTS/DSR/RI/CD only while expanded, connected, active, and not holding an inline transfer.
  useEffect(() => {
    if (!expanded || !isConnected || !isActiveTab || !runtimeId || transferExclusive) return;
    let cancelled = false;
    const targetRuntimeId = runtimeId;
    pollFailuresRef.current = 0;

    const recordPollFailure = () => {
      if (cancelled || !mountedRef.current || runtimeIdRef.current !== targetRuntimeId) return;
      pollFailuresRef.current += 1;
      if (pollFailuresRef.current >= MODEM_POLL_FAILURE_THRESHOLD) {
        setModemStatus(null);
        setModemStatusUnavailable(true);
      }
    };

    const pollOnce = async () => {
      if (cancelled || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await invoke<SerialControlResponse>("serial_control", {
          sessionId,
          runtimeId: targetRuntimeId,
          request: { op: "read_modem_status" } satisfies SerialControlRequest,
        });
        if (!cancelled && mountedRef.current && runtimeIdRef.current === targetRuntimeId) {
          if (res.modemStatus) {
            pollFailuresRef.current = 0;
            setModemStatusUnavailable(false);
            setModemStatus(res.modemStatus);
          } else {
            recordPollFailure();
          }
        }
      } catch {
        // Transient busy (e.g., X/Y/ZModem lease) or disconnect; next tick retries cleanly.
        // Repeated failures surface an explicit unavailable state instead of stale/low inputs.
        recordPollFailure();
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
  }, [expanded, isConnected, isActiveTab, runtimeId, sessionId, transferExclusive]);

  const handleToggleDtr = useCallback(async () => {
    if (busy || controlsDisabled) return;
    const next = !dtr;
    setBusy(true);
    try {
      const result = await sendControl({ op: "set_dtr", asserted: next });
      if (result && typeof result.response.dtr === "boolean") {
        commitLineState(result.targetRuntimeId, { dtr: result.response.dtr });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [busy, commitLineState, controlsDisabled, dtr, sendControl]);

  const handleToggleRts = useCallback(async () => {
    if (busy || controlsDisabled || rtsLockedByFlowControl) return;
    const next = !rts;
    setBusy(true);
    try {
      const result = await sendControl({ op: "set_rts", asserted: next });
      if (result && typeof result.response.rts === "boolean") {
        commitLineState(result.targetRuntimeId, { rts: result.response.rts });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [busy, commitLineState, controlsDisabled, rts, rtsLockedByFlowControl, sendControl]);

  const handlePulseBreak = useCallback(async () => {
    if (busy || controlsDisabled || breakActive) return;
    setBusy(true);
    try {
      const result = await sendControl({ op: "pulse_break", durationMs: breakDurationMs });
      if (result) {
        commitLineState(result.targetRuntimeId, {
          breakActive: result.response.breakActive ?? false,
        });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [breakActive, breakDurationMs, busy, commitLineState, controlsDisabled, sendControl]);

  const handleToggleBreakHold = useCallback(async () => {
    if (busy || controlsDisabled) return;
    const next = !breakActive;
    setBusy(true);
    try {
      const result = await sendControl({ op: "set_break", active: next });
      if (result && typeof result.response.breakActive === "boolean") {
        commitLineState(result.targetRuntimeId, { breakActive: result.response.breakActive });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [breakActive, busy, commitLineState, controlsDisabled, sendControl]);

  const indicators: Array<{ key: keyof SerialModemStatus; label: string }> = [
    { key: "cts", label: "CTS" },
    { key: "dsr", label: "DSR" },
    { key: "ri", label: "RI" },
    { key: "cd", label: "CD" },
  ];

  const isDisabled = controlsDisabled || busy;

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
              disabled={isDisabled}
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
              disabled={isDisabled || rtsLockedByFlowControl}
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
              disabled={isDisabled || breakActive}
            >
              {BREAK_DURATIONS.map(ms => (
                <option key={ms} value={ms}>{ms} ms</option>
              ))}
            </select>
            <button
              type="button"
              data-testid="serial-break-pulse"
              className={`${styles.breakBtn} liquid-glass-button`}
              disabled={isDisabled || breakActive}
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
              disabled={isDisabled}
              onClick={() => { void handleToggleBreakHold(); }}
              title={t("serial.controlLines.breakHoldHint")}
            >
              {breakActive ? t("serial.controlLines.breakRelease") : t("serial.controlLines.breakHold")}
            </button>
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionLabel}>{t("serial.controlLines.inputs")}</div>
          <div
            className={styles.inputGrid}
            role="group"
            aria-label={t("serial.controlLines.inputs")}
          >
            {indicators.map(item => {
              const rawState = modemStatus?.[item.key];
              const active: boolean | null = typeof rawState === "boolean" ? rawState : null;
              const stateLabel = `${item.label}: ${active === null
                ? t("serial.controlLines.unknown")
                : active
                  ? t("serial.controlLines.high")
                  : t("serial.controlLines.low")}`;
              const dataState = active === null ? "unknown" : active ? "true" : "false";
              return (
                <div
                  key={item.key}
                  className={`${styles.indicator} liquid-control-surface`}
                  data-active={dataState}
                  title={stateLabel}
                  role="img"
                  aria-label={stateLabel}
                >
                  <span className={styles.stateDot} data-active={dataState} />
                  <span className={styles.indicatorName}>{item.label}</span>
                  {active === null && <span className={styles.indicatorUnknown}>—</span>}
                </div>
              );
            })}
          </div>
          {modemStatusUnavailable && (
            <div className={styles.hint} role="status" data-testid="serial-modem-unavailable">
              {t("serial.controlLines.modemStatusUnavailable")}
            </div>
          )}
        </div>
      </div>
    </RightSidebarPanel>
  );
}
