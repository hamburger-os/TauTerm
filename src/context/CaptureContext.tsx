import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import type { EvidenceCaptureStatus } from "../core/generated/EvidenceCaptureStatus";
import type { ReplayOpenResult } from "../core/generated/ReplayOpenResult";
import {
  applyCapturePoll,
  applyCaptureStarted,
  applyCaptureStopped,
  rememberFinishedCapture,
} from "../core/evidence-capture";
import { useSession } from "./SessionContext";
import { useToast } from "./ToastContext";
import { formatAppError, toAppError } from "../utils/appError";

const MAX_RECENT_CAPTURES = 5;
const LIVE_POLL_INTERVAL_MS = 1000;

interface CaptureMarkerCustomEventDetail {
  sessionId?: string;
  label?: string;
  ruleId?: string;
}

interface CaptureContextValue {
  /** Currently open read-only replay archive, or null when closed. */
  activeReplay: ReplayOpenResult | null;
  /** Whether a capture start/stop/open operation is in flight. */
  busy: boolean;
  startCapture: (
    sessionId: string,
    options?: { choosePath?: boolean; maxBytes?: number },
  ) => Promise<EvidenceCaptureStatus | null>;
  stopCapture: (sessionId: string) => Promise<EvidenceCaptureStatus | null>;
  addMarker: (sessionId: string, label: string) => Promise<boolean>;
  openReplayDialog: () => Promise<ReplayOpenResult | null>;
  openReplayById: (captureId: string) => Promise<ReplayOpenResult | null>;
  closeReplay: () => Promise<void>;
  exportCaptureCopy: (sourceId: string) => Promise<string | null>;
}

interface CaptureStatusContextValue {
  /** Active captures keyed by sessionId. */
  activeCaptures: Record<string, EvidenceCaptureStatus>;
  /** Recently stopped captures available for immediate Replay or Export Copy. */
  recentCaptures: RecentCapture[];
}

const CaptureContext = createContext<CaptureContextValue | null>(null);
const CaptureStatusContext = createContext<CaptureStatusContextValue | null>(null);

function isSameStatus(previous: EvidenceCaptureStatus, next: EvidenceCaptureStatus): boolean {
  return previous.captureId === next.captureId
    && previous.sessionId === next.sessionId
    && previous.runtimeId === next.runtimeId
    && previous.path === next.path
    && previous.active === next.active
    && previous.totalEvents === next.totalEvents
    && previous.totalBytes === next.totalBytes
    && previous.gapCount === next.gapCount
    && previous.markerCount === next.markerCount
    && previous.maxBytes === next.maxBytes
    && previous.truncated === next.truncated
    && previous.endReason === next.endReason;
}

function isSameStatusMap(
  previous: Record<string, EvidenceCaptureStatus>,
  next: Record<string, EvidenceCaptureStatus>,
): boolean {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (previousKeys.length !== nextKeys.length) return false;
  return nextKeys.every(key => {
    const oldItem = previous[key];
    return Boolean(oldItem) && isSameStatus(oldItem, next[key]);
  });
}

function stopOutcomeType(status: EvidenceCaptureStatus): "success" | "warning" | "error" {
  if (status.truncated) return "warning";
  if (status.endReason === "io_error") return "error";
  return "success";
}

export function CaptureProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { getSessionRuntimeId } = useSession();
  const { showToast } = useToast();

  const [activeCaptures, setActiveCaptures] = useState<Record<string, EvidenceCaptureStatus>>({});
  const [recentCaptures, setRecentCaptures] = useState<RecentCapture[]>([]);
  const [activeReplay, setActiveReplay] = useState<ReplayOpenResult | null>(null);
  const [busy, setBusy] = useState(false);

  const activeCapturesRef = useRef(activeCaptures);
  activeCapturesRef.current = activeCaptures;
  const activeReplayRef = useRef(activeReplay);
  activeReplayRef.current = activeReplay;
  // Capture ids that already emitted `evidence-capture-stopped`. A capture that finishes before
  // the start command's response/`started` event is observed must never be resurrected as active.
  const finishedCaptureIdsRef = useRef<Set<string>>(new Set());

  const pushRecent = useCallback((status: EvidenceCaptureStatus) => {
    const finishedAt = Date.now();
    setRecentCaptures(prev => {
      const filtered = prev.filter(item => item.captureId !== status.captureId);
      return [{ ...status, finishedAt: prev.find(item => item.captureId === status.captureId)?.finishedAt ?? finishedAt }, ...filtered].slice(0, MAX_RECENT_CAPTURES);
    });
  }, []);

  // Hydrate any active captures on mount.
  useEffect(() => {
    let cancelled = false;
    void invoke<EvidenceCaptureStatus[]>("evidence_capture_status")
      .then(list => {
        if (cancelled) return;
        const polled = list.filter(item => item.active);
        setActiveCaptures(previous => {
          const next = applyCapturePoll(previous, finishedCaptureIdsRef.current, polled);
          return isSameStatusMap(previous, next) ? previous : next;
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Listen for backend capture lifecycle events.
  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void listen<EvidenceCaptureStatus>("evidence-capture-started", event => {
      if (disposed) return;
      const status = event.payload;
      setActiveCaptures(prev => applyCaptureStarted(prev, finishedCaptureIdsRef.current, status));
    }).then(unlisten => {
      if (disposed) unlisten();
      else unlisteners.push(unlisten);
    });

    void listen<EvidenceCaptureStatus>("evidence-capture-stopped", event => {
      if (disposed) return;
      const status = event.payload;
      finishedCaptureIdsRef.current = rememberFinishedCapture(
        finishedCaptureIdsRef.current,
        status.captureId,
      );
      setActiveCaptures(prev => applyCaptureStopped(prev, status));
      pushRecent(status);
      const outcome = stopOutcomeType(status);
      if (outcome === "warning") showToast("warning", t("capture.truncatedToast"));
      else if (outcome === "error") showToast("error", t("capture.ioErrorToast"));
      else showToast("success", t("capture.stoppedToast", { count: status.totalEvents }));
    }).then(unlisten => {
      if (disposed) unlisten();
      else unlisteners.push(unlisten);
    });

    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [pushRecent, showToast, t]);

  // Poll live byte/event/gap counters only while at least one capture is active.
  const activeCount = Object.keys(activeCaptures).length;
  useEffect(() => {
    if (activeCount === 0) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void invoke<EvidenceCaptureStatus[]>("evidence_capture_status")
        .then(list => {
          if (cancelled) return;
          const polled = list.filter(item => item.active);
          setActiveCaptures(previous => {
            const next = applyCapturePoll(previous, finishedCaptureIdsRef.current, polled);
            return isSameStatusMap(previous, next) ? previous : next;
          });
        })
        .catch(() => {});
    }, LIVE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeCount]);

  // Forward PR 1 terminal highlight trigger markers into active evidence captures.
  useEffect(() => {
    const handleTriggerMarker = (event: Event) => {
      const detail = (event as CustomEvent<CaptureMarkerCustomEventDetail>).detail;
      if (!detail?.sessionId || !detail.label) return;
      const activeCapture = activeCapturesRef.current[detail.sessionId];
      if (!activeCapture) return;
      void invoke("evidence_capture_marker", {
        sessionId: detail.sessionId,
        runtimeId: activeCapture.runtimeId,
        source: "trigger",
        label: detail.label,
        ruleId: detail.ruleId ?? null,
      }).catch(() => {});
    };
    window.addEventListener("tauterm:capture-marker", handleTriggerMarker);
    return () => window.removeEventListener("tauterm:capture-marker", handleTriggerMarker);
  }, []);

  const startCapture = useCallback(async (
    sessionId: string,
    options?: { choosePath?: boolean; maxBytes?: number },
  ): Promise<EvidenceCaptureStatus | null> => {
    const runtimeId = getSessionRuntimeId(sessionId);
    if (!runtimeId) {
      showToast("error", t("appErrors.session_not_connected"));
      return null;
    }
    setBusy(true);
    try {
      const status = await invoke<EvidenceCaptureStatus>("evidence_capture_start", {
        sessionId,
        runtimeId,
        choosePath: options?.choosePath ?? false,
        maxBytes: options?.maxBytes ?? null,
      });
      // If the backtracked `stopped` event beat the start response, keep the capture finished
      // instead of resurrecting it; the stopped event already reported the outcome.
      const alreadyFinished = finishedCaptureIdsRef.current.has(status.captureId);
      setActiveCaptures(prev => applyCaptureStarted(prev, finishedCaptureIdsRef.current, status));
      if (!alreadyFinished) showToast("success", t("capture.startedToast"));
      return status;
    } catch (error) {
      if (toAppError(error).code !== "cancelled") {
        showToast("error", formatAppError(error));
      }
      return null;
    } finally {
      setBusy(false);
    }
  }, [getSessionRuntimeId, showToast, t]);

  const stopCapture = useCallback(async (sessionId: string): Promise<EvidenceCaptureStatus | null> => {
    const activeCapture = activeCapturesRef.current[sessionId];
    const runtimeId = activeCapture?.runtimeId ?? getSessionRuntimeId(sessionId) ?? null;
    setBusy(true);
    try {
      const status = await invoke<EvidenceCaptureStatus>("evidence_capture_stop", {
        sessionId,
        runtimeId,
      });
      setActiveCaptures(prev => applyCaptureStopped(prev, status));
      // The backend's `evidence-capture-stopped` event owns recent/toast updates for both explicit
      // and automatic stops. This command only ensures the active row is gone if the response and
      // event race, so a stop is reported exactly once.
      return status;
    } catch (error) {
      showToast("error", formatAppError(error));
      return null;
    } finally {
      setBusy(false);
    }
  }, [getSessionRuntimeId, pushRecent, showToast, t]);

  const addMarker = useCallback(async (sessionId: string, label: string): Promise<boolean> => {
    const trimmed = label.trim();
    if (!trimmed) return false;
    const activeCapture = activeCapturesRef.current[sessionId];
    const runtimeId = activeCapture?.runtimeId ?? getSessionRuntimeId(sessionId) ?? null;
    try {
      await invoke("evidence_capture_marker", {
        sessionId,
        runtimeId,
        source: "user",
        label: trimmed,
        ruleId: null,
      });
      setActiveCaptures(prev => {
        const current = prev[sessionId];
        if (!current) return prev;
        return {
          ...prev,
          [sessionId]: { ...current, markerCount: current.markerCount + 1 },
        };
      });
      return true;
    } catch (error) {
      showToast("error", formatAppError(error));
      return false;
    }
  }, [getSessionRuntimeId, showToast]);

  const replaceActiveReplay = useCallback((next: ReplayOpenResult) => {
    const previous = activeReplayRef.current;
    setActiveReplay(next);
    if (previous && previous.replayId !== next.replayId) {
      void invoke("evidence_capture_close_replay", { replayId: previous.replayId }).catch(() => {});
    }
  }, []);

  const openReplayDialog = useCallback(async (): Promise<ReplayOpenResult | null> => {
    setBusy(true);
    try {
      const opened = await invoke<ReplayOpenResult | null>("evidence_capture_open_replay_dialog");
      if (!opened) return null;
      replaceActiveReplay(opened);
      return opened;
    } catch (error) {
      if (toAppError(error).code !== "cancelled") {
        showToast("error", formatAppError(error));
      }
      return null;
    } finally {
      setBusy(false);
    }
  }, [replaceActiveReplay, showToast]);

  const openReplayById = useCallback(async (captureId: string): Promise<ReplayOpenResult | null> => {
    setBusy(true);
    try {
      const opened = await invoke<ReplayOpenResult>("evidence_capture_open_replay_by_id", {
        captureId,
      });
      replaceActiveReplay(opened);
      return opened;
    } catch (error) {
      showToast("error", formatAppError(error));
      return null;
    } finally {
      setBusy(false);
    }
  }, [replaceActiveReplay, showToast]);

  const closeReplay = useCallback(async () => {
    const current = activeReplayRef.current;
    setActiveReplay(null);
    if (current) {
      await invoke("evidence_capture_close_replay", { replayId: current.replayId }).catch(() => {});
    }
  }, []);

  const exportCaptureCopy = useCallback(async (sourceId: string): Promise<string | null> => {
    setBusy(true);
    try {
      const dest = await invoke<string | null>("evidence_capture_export_copy", { captureId: sourceId });
      if (!dest) return null;
      showToast("success", t("capture.exportedToast"));
      return dest;
    } catch (error) {
      if (toAppError(error).code !== "cancelled") {
        showToast("error", formatAppError(error));
      }
      return null;
    } finally {
      setBusy(false);
    }
  }, [showToast, t]);

  const value = useMemo<CaptureContextValue>(() => ({
    activeReplay,
    busy,
    startCapture,
    stopCapture,
    addMarker,
    openReplayDialog,
    openReplayById,
    closeReplay,
    exportCaptureCopy,
  }), [
    activeReplay,
    busy,
    startCapture,
    stopCapture,
    addMarker,
    openReplayDialog,
    openReplayById,
    closeReplay,
    exportCaptureCopy,
  ]);

  const statusValue = useMemo<CaptureStatusContextValue>(() => ({
    activeCaptures,
    recentCaptures,
  }), [activeCaptures, recentCaptures]);

  return (
    <CaptureContext.Provider value={value}>
      <CaptureStatusContext.Provider value={statusValue}>
        {children}
      </CaptureStatusContext.Provider>
    </CaptureContext.Provider>
  );
}

export function useCapture(): CaptureContextValue {
  const ctx = useContext(CaptureContext);
  if (!ctx) throw new Error("useCapture must be used within CaptureProvider");
  return ctx;
}

export function useCaptureStatus(): CaptureStatusContextValue {
  const ctx = useContext(CaptureStatusContext);
  if (!ctx) throw new Error("useCaptureStatus must be used within CaptureProvider");
  return ctx;
}

type RecentCapture = EvidenceCaptureStatus & { finishedAt: number };
