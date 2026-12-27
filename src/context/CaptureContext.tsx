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
  /** Active captures keyed by sessionId. */
  activeCaptures: Record<string, EvidenceCaptureStatus>;
  /** Recently stopped captures available for immediate Replay or Export Copy. */
  recentCaptures: EvidenceCaptureStatus[];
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

const CaptureContext = createContext<CaptureContextValue | null>(null);

export function CaptureProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { getSessionRuntimeId } = useSession();
  const { showToast } = useToast();

  const [activeCaptures, setActiveCaptures] = useState<Record<string, EvidenceCaptureStatus>>({});
  const [recentCaptures, setRecentCaptures] = useState<EvidenceCaptureStatus[]>([]);
  const [activeReplay, setActiveReplay] = useState<ReplayOpenResult | null>(null);
  const [busy, setBusy] = useState(false);

  const activeCapturesRef = useRef(activeCaptures);
  activeCapturesRef.current = activeCaptures;
  const activeReplayRef = useRef(activeReplay);
  activeReplayRef.current = activeReplay;

  const pushRecent = useCallback((status: EvidenceCaptureStatus) => {
    setRecentCaptures(prev => {
      const filtered = prev.filter(item => item.captureId !== status.captureId);
      return [status, ...filtered].slice(0, MAX_RECENT_CAPTURES);
    });
  }, []);

  // Hydrate any active captures on mount.
  useEffect(() => {
    let cancelled = false;
    void invoke<EvidenceCaptureStatus[]>("evidence_capture_status")
      .then(list => {
        if (cancelled) return;
        const map: Record<string, EvidenceCaptureStatus> = {};
        for (const item of list) {
          if (item.active) map[item.sessionId] = item;
        }
        setActiveCaptures(map);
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
      setActiveCaptures(prev => ({ ...prev, [status.sessionId]: status }));
    }).then(unlisten => {
      if (disposed) unlisten();
      else unlisteners.push(unlisten);
    });

    void listen<EvidenceCaptureStatus>("evidence-capture-stopped", event => {
      if (disposed) return;
      const status = event.payload;
      setActiveCaptures(prev => {
        const current = prev[status.sessionId];
        if (!current || current.captureId !== status.captureId) return prev;
        const next = { ...prev };
        delete next[status.sessionId];
        return next;
      });
      pushRecent(status);
      if (status.truncated) {
        showToast("warning", t("capture.truncatedToast"));
      } else if (status.endReason === "io_error") {
        showToast("error", t("capture.ioErrorToast"));
      }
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
          const map: Record<string, EvidenceCaptureStatus> = {};
          for (const item of list) {
            if (item.active) map[item.sessionId] = item;
          }
          setActiveCaptures(map);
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
      setActiveCaptures(prev => ({ ...prev, [status.sessionId]: status }));
      showToast("success", t("capture.startedToast"));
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
      setActiveCaptures(prev => {
        const current = prev[sessionId];
        if (!current || current.captureId !== status.captureId) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      pushRecent(status);
      showToast("success", t("capture.stoppedToast", { count: status.totalEvents }));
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
    activeCaptures,
    recentCaptures,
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
    activeCaptures,
    recentCaptures,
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

  return <CaptureContext.Provider value={value}>{children}</CaptureContext.Provider>;
}

export function useCapture(): CaptureContextValue {
  const ctx = useContext(CaptureContext);
  if (!ctx) throw new Error("useCapture must be used within CaptureProvider");
  return ctx;
}
