import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import type { ReplayEventItem } from "../../core/generated/ReplayEventItem";
import type { ReplayEventsPage } from "../../core/generated/ReplayEventsPage";
import type { ReplayOpenResult } from "../../core/generated/ReplayOpenResult";
import type { SignalBatchPayload } from "../../core/generated/SignalBatchPayload";
import {
  BUILTIN_EXTRACTOR_PROFILES,
  mergeExtractorProfiles,
  sanitizeStoredProfiles,
  type ExtractorProfile,
} from "../../core/signal-plotter";
import { pluginRegistry } from "../../core/plugin-registry";
import { ASSET_KEYS, loadAsset, subscribeAsset } from "../SendBar/assetStore";
import SignalPlotterCanvas from "../Tools/SignalPlotterCanvas";
import {
  buildProtocolInspectPayload,
  bytesToHexPreview,
  bytesToTextPreview,
  collectReplayChunksRange,
  computePlaybackDelayMs,
  decodeBase64Bytes,
  formatRelativeOffsetNs,
  REPLAY_FILTER_KINDS,
  REPLAY_SPEED_OPTIONS,
  type ReplayEventKind,
  type ReplaySpeed,
} from "../../core/evidence-capture";
import { useCapture } from "../../context/CaptureContext";
import { useSession } from "../../context/SessionContext";
import { useToast } from "../../context/ToastContext";
import { copyToClipboard } from "../../utils/clipboard";
import { formatAppError } from "../../utils/appError";
import TerminalSurface, { type TerminalSurfaceSource } from "../Terminal/TerminalSurface";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import { useModalFocus } from "../common/useModalFocus";
import styles from "./CaptureReplayOverlay.module.css";

const TIMELINE_WINDOW_LIMIT = 2000;
const TABLE_PAGE_LIMIT = 200;

type PendingCursor =
  | { kind: "start" }
  | { kind: "end" }
  | { kind: "first" }
  | { kind: "index"; index: number }
  | { kind: "seq"; seq: number };

interface CaptureReplayOverlayProps {
  replay: ReplayOpenResult;
  onClose: () => void;
}

function summarizeControlPayload(payload: unknown): string {
  if (payload === null || payload === undefined) return "";
  try {
    return JSON.stringify(payload);
  } catch {
    return "";
  }
}

interface ReplayTableRowProps {
  event: ReplayEventItem;
  detail: string;
  timeLabel: string;
  isCurrent: boolean;
  onJump: (seq: number) => void;
  onInspect: (event: ReplayEventItem) => void;
  inspectLabel: string;
  inspectShort: string;
}

const ReplayTableRow = memo(function ReplayTableRow({
  event,
  detail,
  timeLabel,
  isCurrent,
  onJump,
  onInspect,
  inspectLabel,
  inspectShort,
}: ReplayTableRowProps) {
  const isByteEvent = event.kind === "rx" || event.kind === "tx";
  return (
    <tr
      className={`${styles.eventRow} liquid-interactive-row`}
      data-current={isCurrent}
      tabIndex={0}
      aria-current={isCurrent ? "true" : undefined}
      onClick={() => onJump(event.seq)}
      onKeyDown={keyboardEvent => {
        if ((keyboardEvent.target as HTMLElement).closest("button")) return;
        if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") {
          keyboardEvent.preventDefault();
          onJump(event.seq);
        }
      }}
    >
      <td className={styles.colSeq}>{event.seq}</td>
      <td className={styles.colTime}>{timeLabel}</td>
      <td className={styles.colKind}>
        <span className={`${styles.kindBadge} ${styles[`kind_${event.kind}`] ?? ""}`}>
          {event.kind.toUpperCase()}
        </span>
      </td>
      <td className={styles.colDetail} title={detail}>
        <code>{detail}</code>
      </td>
      <td className={styles.colAction}>
        {isByteEvent && event.payloadB64 && (
          <button
            type="button"
            className={`${styles.inspectBtn} liquid-glass-ghost-button`}
            onClick={clickEvent => {
              clickEvent.stopPropagation();
              onInspect(event);
            }}
            title={inspectLabel}
          >
            {inspectShort}
          </button>
        )}
      </td>
    </tr>
  );
});

export default function CaptureReplayOverlay({ replay, onClose }: CaptureReplayOverlayProps) {
  const { t } = useTranslation();
  const { exportCaptureCopy } = useCapture();
  const { state: sessionState } = useSession();
  const { showToast } = useToast();

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, { open: true, busy: false, onDismiss: onClose, focusKey: replay.replayId });

  // ── Timeline state ───────────────────────────────────────────────
  const [windowOffset, setWindowOffset] = useState(0);
  const [timelineEvents, setTimelineEvents] = useState<ReplayEventItem[]>([]);
  const [terminalHistory, setTerminalHistory] = useState<{
    events: ReplayEventItem[];
    startOffset: number;
  }>({ events: [], startOffset: 0 });
  const [highlightEvents, setHighlightEvents] = useState<ReplayEventItem[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [cursorIndex, setCursorIndex] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<ReplaySpeed>(1);
  const [includeTx, setIncludeTx] = useState(false);

  // ── Filtered event table state ───────────────────────────────────
  const [selectedKinds, setSelectedKinds] = useState<Set<ReplayEventKind>>(
    () => new Set(REPLAY_FILTER_KINDS),
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [tableOffset, setTableOffset] = useState(0);
  const [tablePage, setTablePage] = useState<ReplayEventsPage | null>(null);
  const [previewMode, setPreviewMode] = useState<"text" | "hex">("text");

  // ── Offline Signal Plotter state ─────────────────────────────────
  const [rightTab, setRightTab] = useState<"events" | "plot">("events");
  const [personalProfiles, setPersonalProfiles] = useState<ExtractorProfile[]>([]);
  const [plotProfileId, setPlotProfileId] = useState<string>(BUILTIN_EXTRACTOR_PROFILES[0].id);
  const [plotBatch, setPlotBatch] = useState<SignalBatchPayload | null>(null);
  const [plotBusy, setPlotBusy] = useState(false);
  const pendingCursorRef = useRef<PendingCursor | null>(null);
  const appendHistoryRef = useRef(false);
  const loadedWindowRef = useRef<{ offset: number; events: ReplayEventItem[] } | null>(null);

  const allProfiles = useMemo(
    () => mergeExtractorProfiles(personalProfiles),
    [personalProfiles],
  );
  const activePlotProfile = useMemo(
    () => allProfiles.find(p => p.id === plotProfileId) ?? allProfiles[0],
    [allProfiles, plotProfileId],
  );

  // Load and subscribe to personal ExtractorProfiles when switching to the Signal Plot tab.
  useEffect(() => {
    if (rightTab !== "plot") return;
    let cancelled = false;
    void loadAsset<unknown>(ASSET_KEYS.extractorProfiles)
      .then(raw => {
        if (!cancelled) setPersonalProfiles(sanitizeStoredProfiles(raw));
      })
      .catch(() => {});
    const unsubscribe = subscribeAsset<unknown>(ASSET_KEYS.extractorProfiles, raw => {
      if (!cancelled) setPersonalProfiles(sanitizeStoredProfiles(raw));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [rightTab]);

  // Run Rust offline framing + extraction whenever Plot tab or profile changes.
  useEffect(() => {
    if (rightTab !== "plot") return;
    let cancelled = false;
    setPlotBusy(true);
    void invoke<SignalBatchPayload>("signal_pipeline_analyze_replay", {
      replayId: replay.replayId,
      framing: activePlotProfile.framing,
      extractor: activePlotProfile.extractor,
      maxPoints: 1000,
    })
      .then(result => {
        if (!cancelled) setPlotBatch(result);
      })
      .catch(error => {
        if (!cancelled) showToast("error", formatAppError(error));
      })
      .finally(() => {
        if (!cancelled) setPlotBusy(false);
      });
    return () => { cancelled = true; };
  }, [rightTab, replay.replayId, activePlotProfile, showToast]);

  const handleExportReplayCsv = useCallback(async () => {
    setPlotBusy(true);
    try {
      const rows = await invoke<number | null>("signal_pipeline_export_csv", {
        sessionId: null,
        replayId: replay.replayId,
        framing: activePlotProfile.framing,
        extractor: activePlotProfile.extractor,
      });
      if (rows !== null) {
        showToast("success", t("plotter.csvExportedToast", { count: rows }));
      }
    } catch (error) {
      showToast("error", formatAppError(error));
    } finally {
      setPlotBusy(false);
    }
  }, [replay.replayId, activePlotProfile, showToast, t]);

  const applyCursorPlacement = useCallback((placement: PendingCursor, events: ReplayEventItem[]) => {
    if (placement.kind === "start") {
      setCursorIndex(-1);
    } else if (placement.kind === "end") {
      setCursorIndex(events.length > 0 ? events.length - 1 : -1);
    } else if (placement.kind === "first") {
      setCursorIndex(events.length > 0 ? 0 : -1);
    } else if (placement.kind === "index") {
      setCursorIndex(events.length > 0 ? Math.min(Math.max(placement.index, 0), events.length - 1) : -1);
    } else {
      const matched = events.findIndex(item => item.seq === placement.seq);
      setCursorIndex(matched >= 0 ? matched : -1);
    }
  }, []);

  const requestWindow = useCallback((
    targetOffset: number,
    placement: PendingCursor,
    options?: { keepPlaying?: boolean; appendHistory?: boolean },
  ) => {
    if (replay.totalEvents === 0 || targetOffset < 0 || targetOffset >= replay.totalEvents) return;
    if (!options?.keepPlaying) setPlaying(false);
    if (targetOffset === windowOffset) {
      applyCursorPlacement(placement, timelineEvents);
      return;
    }
    pendingCursorRef.current = placement;
    appendHistoryRef.current = options?.appendHistory ?? false;
    setTimelineLoading(true);
    setWindowOffset(targetOffset);
  }, [applyCursorPlacement, replay.totalEvents, timelineEvents, windowOffset]);

  // Reset pagination and terminal reconstruction when the archive changes.
  useEffect(() => {
    pendingCursorRef.current = null;
    appendHistoryRef.current = false;
    loadedWindowRef.current = null;
    setWindowOffset(0);
    setTimelineEvents([]);
    setTerminalHistory({ events: [], startOffset: 0 });
    setHighlightEvents([]);
    setTableOffset(0);
    setPlaying(false);
    setCursorIndex(-1);
    setTimelineLoading(true);
  }, [replay.replayId]);

  // Load the complete marker/gap index once per archive so jumps never depend on the current window.
  useEffect(() => {
    let cancelled = false;
    void invoke<ReplayEventsPage>("evidence_capture_replay_highlights", {
      replayId: replay.replayId,
    })
      .then(page => {
        if (!cancelled) setHighlightEvents(page.events);
      })
      .catch(error => {
        if (!cancelled) showToast("error", formatAppError(error));
      });
    return () => { cancelled = true; };
  }, [replay.replayId, showToast]);

  // Load current timeline window. Playback state is preserved across automatic window advances.
  useEffect(() => {
    let cancelled = false;
    setTimelineLoading(true);
    void invoke<ReplayEventsPage>("evidence_capture_read_events", {
      replayId: replay.replayId,
      kinds: null,
      query: null,
      offset: windowOffset,
      limit: TIMELINE_WINDOW_LIMIT,
    })
      .then(page => {
        if (cancelled) return;
        setTimelineEvents(page.events);
        const previous = loadedWindowRef.current;
        if (appendHistoryRef.current && previous && previous.offset + previous.events.length === windowOffset) {
          setTerminalHistory(current => ({
            startOffset: current.startOffset,
            events: [...current.events, ...page.events],
          }));
        } else {
          setTerminalHistory({ events: page.events, startOffset: windowOffset });
        }
        loadedWindowRef.current = { offset: windowOffset, events: page.events };
        appendHistoryRef.current = false;
        const placement = pendingCursorRef.current ?? { kind: "end" as const };
        pendingCursorRef.current = null;
        applyCursorPlacement(placement, page.events);
      })
      .catch(error => {
        if (!cancelled) {
          setPlaying(false);
          showToast("error", formatAppError(error));
        }
      })
      .finally(() => {
        if (!cancelled) setTimelineLoading(false);
      });
    return () => { cancelled = true; };
  }, [replay.replayId, windowOffset, showToast, applyCursorPlacement]);

  // Load filtered table page.
  const activeKindsList = useMemo(
    () => REPLAY_FILTER_KINDS.filter(kind => selectedKinds.has(kind)),
    [selectedKinds],
  );

  useEffect(() => {
    let cancelled = false;
    const kindsArg =
      activeKindsList.length === REPLAY_FILTER_KINDS.length ? null : activeKindsList;
    const trimmed = searchQuery.trim();
    void invoke<ReplayEventsPage>("evidence_capture_read_events", {
      replayId: replay.replayId,
      kinds: kindsArg,
      query: trimmed.length > 0 ? trimmed : null,
      offset: tableOffset,
      limit: TABLE_PAGE_LIMIT,
    })
      .then(page => {
        if (!cancelled) setTablePage(page);
      })
      .catch(error => {
        if (!cancelled) showToast("error", formatAppError(error));
      });
    return () => { cancelled = true; };
  }, [replay.replayId, activeKindsList, searchQuery, tableOffset, showToast]);

  // ── Read-only TerminalSurface data adapter ───────────────────────
  const termWriterRef = useRef<((data: Uint8Array | string) => void) | null>(null);
  const renderedStateRef = useRef<{
    eventsRef: ReplayEventItem[];
    cursor: number;
    includeTx: boolean;
  }>({ eventsRef: [], cursor: -1, includeTx: false });

  const globalCursorIndex = cursorIndex >= 0 ? windowOffset + cursorIndex : -1;
  const historyCursorIndex = (() => {
    if (globalCursorIndex < 0 || terminalHistory.events.length === 0) return -1;
    const relative = globalCursorIndex - terminalHistory.startOffset;
    if (relative < 0) return -1;
    return Math.min(relative, terminalHistory.events.length - 1);
  })();

  const latestSyncRef = useRef({
    timelineEvents: terminalHistory.events,
    cursorIndex: historyCursorIndex,
    includeTx,
  });
  latestSyncRef.current = {
    timelineEvents: terminalHistory.events,
    cursorIndex: historyCursorIndex,
    includeTx,
  };

  const syncTerminal = useCallback((forceReset: boolean) => {
    const write = termWriterRef.current;
    if (!write) return;
    const { timelineEvents: evs, cursorIndex: cursor, includeTx: withTx } = latestSyncRef.current;
    const prev = renderedStateRef.current;

    const incremental =
      !forceReset
      && prev.eventsRef === evs
      && prev.includeTx === withTx
      && cursor >= prev.cursor;

    if (incremental) {
      if (cursor > prev.cursor) {
        const chunks = collectReplayChunksRange(evs, prev.cursor, cursor, withTx);
        for (const chunk of chunks) write(chunk);
      }
    } else {
      write("\x1bc");
      if (cursor >= 0) {
        const chunks = collectReplayChunksRange(evs, -1, cursor, withTx);
        for (const chunk of chunks) write(chunk);
      }
    }
    renderedStateRef.current = { eventsRef: evs, cursor, includeTx: withTx };
  }, []);

  useEffect(() => {
    syncTerminal(false);
  }, [terminalHistory, historyCursorIndex, includeTx, syncTerminal]);

  const terminalSource = useMemo<TerminalSurfaceSource>(() => ({
    input() {
      // Replay terminal is strictly read-only.
    },
    attach(write) {
      termWriterRef.current = write;
      syncTerminal(true);
      return () => {
        if (termWriterRef.current === write) termWriterRef.current = null;
      };
    },
  }), [syncTerminal]);

  // ── Playback loop ────────────────────────────────────────────────
  useEffect(() => {
    if (!playing) return;
    if (timelineLoading) return;
    if (timelineEvents.length === 0) {
      setPlaying(false);
      return;
    }
    if (cursorIndex >= timelineEvents.length - 1) {
      if (windowOffset + timelineEvents.length < replay.totalEvents) {
        requestWindow(
          windowOffset + TIMELINE_WINDOW_LIMIT,
          { kind: "first" },
          { keepPlaying: true, appendHistory: true },
        );
      } else {
        setPlaying(false);
      }
      return;
    }
    const nextIdx = cursorIndex + 1;
    const prevMono = cursorIndex >= 0 ? timelineEvents[cursorIndex].monoNs : timelineEvents[0].monoNs;
    const nextMono = timelineEvents[nextIdx].monoNs;
    const delay = computePlaybackDelayMs(prevMono, nextMono, speed);
    const timer = window.setTimeout(() => {
      setCursorIndex(nextIdx);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playing, timelineLoading, cursorIndex, timelineEvents, windowOffset, speed, replay.totalEvents, requestWindow]);

  const handlePlayPause = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timelineEvents.length === 0 || timelineLoading) return;
    if (globalCursorIndex >= replay.totalEvents - 1) {
      if (windowOffset !== 0) {
        requestWindow(0, { kind: "start" }, { keepPlaying: true });
      } else {
        setCursorIndex(-1);
      }
    }
    setPlaying(true);
  }, [playing, timelineEvents.length, timelineLoading, globalCursorIndex, replay.totalEvents, windowOffset, requestWindow]);

  const handleStep = useCallback((delta: number) => {
    setPlaying(false);
    const target = globalCursorIndex < 0 ? (delta > 0 ? 0 : -1) : globalCursorIndex + delta;
    if (target < 0 || target >= replay.totalEvents) return;
    const targetWindow = Math.floor(target / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
    if (targetWindow !== windowOffset) {
      requestWindow(targetWindow, { kind: "index", index: target - targetWindow }, { keepPlaying: false });
    } else {
      setCursorIndex(target - windowOffset);
    }
  }, [globalCursorIndex, replay.totalEvents, requestWindow, windowOffset]);

  const toggleKindFilter = useCallback((kind: ReplayEventKind) => {
    setTableOffset(0);
    setSelectedKinds(prev => {
      const next = new Set(prev);
      if (next.has(kind)) {
        if (next.size === 1) return prev;
        next.delete(kind);
      } else {
        next.add(kind);
      }
      return next;
    });
  }, []);

  const handleInspectEvent = useCallback((event: ReplayEventItem) => {
    const payload = buildProtocolInspectPayload(event);
    if (!payload) return;
    const activeTab = sessionState.tabs.find(tab => tab.id === sessionState.activeTabId);
    const activePlugin = activeTab ? pluginRegistry.get(activeTab.pluginId) : undefined;
    const hasRightSidebar = Boolean(
      activeTab
      && (activePlugin?.rightSidebar?.available?.(activeTab.params ?? {})
        ?? (activePlugin?.manifest.content_type !== "custom")),
    );
    if (activeTab && hasRightSidebar) {
      window.dispatchEvent(new CustomEvent("tauterm:protocol-inspect", {
        detail: { sessionId: activeTab.id, input: payload },
      }));
      showToast("success", t("capture.sentToInspectorToast"));
      onClose();
    } else {
      void copyToClipboard(payload).then(() => {
        showToast("info", t("capture.copiedForInspectToast"));
      });
    }
  }, [sessionState.activeTabId, sessionState.tabs, showToast, t, onClose]);

  const handleJumpToSeq = useCallback((seq: number) => {
    const idx = timelineEvents.findIndex(item => item.seq === seq);
    setPlaying(false);
    if (idx >= 0) {
      setCursorIndex(idx);
      return;
    }
    const targetOffset = Math.floor(Math.max(0, seq - 1) / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
    if (targetOffset !== windowOffset) {
      requestWindow(targetOffset, { kind: "seq", seq }, { keepPlaying: false });
    }
  }, [timelineEvents, requestWindow, windowOffset]);

  const baseMonoNs = replay.firstMonoNs;
  const currentEvent = cursorIndex >= 0 && cursorIndex < timelineEvents.length
    ? timelineEvents[cursorIndex]
    : null;

  // Decode each page row once per page/preview mode. Playback cursor movement then only updates
  // the two rows whose `isCurrent` flag changes, and only a short Base64 prefix is decoded.
  const tableRows = useMemo(() => (tablePage?.events ?? []).map(event => {
    let detail = "";
    if ((event.kind === "rx" || event.kind === "tx") && event.payloadB64) {
      // Decode one byte beyond the preview limit so the preview helper can still report that the
      // payload was truncated (and text preview does not split at an invisible boundary).
      const bytes = decodeBase64Bytes(event.payloadB64, previewMode === "hex" ? 49 : 111);
      detail = previewMode === "hex"
        ? bytesToHexPreview(bytes, 48)
        : bytesToTextPreview(bytes, 110);
      if (event.channel) detail = `[${event.channel}] ${detail}`;
      else if (event.peer) detail = `[${event.peer}] ${detail}`;
    } else if (event.kind === "marker") {
      detail = `[${event.source ?? "user"}] ${event.label ?? ""}`;
    } else if (event.kind === "gap") {
      detail = t("capture.gapDetail", {
        events: event.droppedEvents ?? 0,
        bytes: event.droppedBytes ?? 0,
        reason: event.reason ?? "backpressure",
      });
    } else if (event.kind === "control") {
      detail = `${event.operation ?? "control"} ${summarizeControlPayload(event.payload)}`.trim();
    } else if (event.kind === "end") {
      detail = event.reason ?? "end";
    }
    return {
      event,
      detail,
      timeLabel: formatRelativeOffsetNs(event.monoNs - baseMonoNs),
    };
  }), [tablePage, previewMode, baseMonoNs, t]);

  const convertEol = pluginRegistry.get(replay.meta.pluginId)?.terminalBehavior?.convertEol !== false;
  const hasPrevWindow = windowOffset > 0;
  const hasNextWindow = windowOffset + TIMELINE_WINDOW_LIMIT < replay.totalEvents;
  const tableTotal = tablePage?.totalMatching ?? 0;
  const hasPrevTablePage = tableOffset > 0;
  const hasNextTablePage = tableOffset + TABLE_PAGE_LIMIT < tableTotal;

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      data-testid="capture-replay-overlay"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-label={t("capture.replayTitle", { name: replay.meta.sessionName })}
        tabIndex={-1}
        onClick={event => event.stopPropagation()}
      >
        {/* ── Header ── */}
        <header className={styles.header}>
          <div className={styles.headerInfo}>
            <div className={styles.titleLine}>
              <span className={styles.title}>{replay.meta.sessionName}</span>
              <span className={styles.badge}>{replay.meta.pluginId}</span>
              <span className={styles.endpoint}>{replay.meta.endpoint}</span>
              <span className={styles.readOnlyPill}>{t("capture.readOnlyBadge")}</span>
            </div>
            <div className={styles.metaLine}>
              <span>{t("capture.metaEvents", { count: replay.totalEvents })}</span>
              <span>·</span>
              <span>{t("capture.metaDuration", { seconds: (replay.durationMs / 1000).toFixed(2) })}</span>
              <span>·</span>
              <span>{t("capture.metaMarkers", { count: replay.markerCount })}</span>
              <span>·</span>
              <span className={replay.gapCount > 0 ? styles.warnText : undefined}>
                {t("capture.metaGaps", { count: replay.gapCount })}
              </span>
              {replay.endReason && (
                <>
                  <span>·</span>
                  <span>{t(`capture.endReason_${replay.endReason}`, { defaultValue: replay.endReason })}</span>
                </>
              )}
            </div>
          </div>

          <div className={styles.headerActions}>
            <GlassButton
              size="sm"
              variant="secondary"
              onClick={() => void exportCaptureCopy(replay.replayId)}
            >
              {t("capture.exportCopy")}
            </GlassButton>
            <button
              type="button"
              className={`${styles.closeBtn} liquid-glass-ghost-button`}
              data-modal-focus
              onClick={onClose}
              aria-label={t("common.close")}
              title={t("common.close")}
            >
              <Icon name="close" size="sm" />
            </button>
          </div>
        </header>

        {replay.skippedCorruptLines > 0 && (
          <div className={styles.warningBanner} role="status">
            <Icon name="warning" size="sm" />
            <span>{t("capture.corruptTailWarning", { count: replay.skippedCorruptLines })}</span>
          </div>
        )}

        {/* ── Timeline transport bar ── */}
        <section className={styles.timelineBar}>
          <div className={styles.transportGroup}>
            <GlassButton
              size="sm"
              variant="primary"
              data-testid="replay-play-toggle"
              disabled={timelineLoading || timelineEvents.length === 0}
              onClick={handlePlayPause}
              aria-pressed={playing}
            >
              <Icon name={playing ? "stop" : "play"} size="xs" />
              <span>{playing ? t("capture.pause") : t("capture.play")}</span>
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || globalCursorIndex <= 0}
              onClick={() => handleStep(-1)}
              aria-label={t("capture.stepBack")}
              title={t("capture.stepBack")}
            >
              <Icon name="arrow-left" size="xs" />
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || globalCursorIndex >= replay.totalEvents - 1}
              onClick={() => handleStep(1)}
              aria-label={t("capture.stepForward")}
              title={t("capture.stepForward")}
            >
              <Icon name="arrow-right" size="xs" />
            </GlassButton>

            <div className="liquid-selector-strip" role="group" aria-label={t("capture.speed")}>
              {REPLAY_SPEED_OPTIONS.map(option => (
                <button
                  key={String(option)}
                  type="button"
                  className={`liquid-glass-button liquid-selector-button ${speed === option ? "active" : ""}`}
                  onClick={() => setSpeed(option)}
                  aria-pressed={speed === option}
                >
                  {option === "instant" ? t("capture.speedInstant") : `${option}x`}
                </button>
              ))}
            </div>

            <label className={styles.txToggle}>
              <input
                type="checkbox"
                checked={includeTx}
                onChange={event => setIncludeTx(event.target.checked)}
              />
              <span>{t("capture.includeTx")}</span>
            </label>
          </div>

          <div className={styles.scrubRow}>
            <span className={styles.timeReadout}>
              {currentEvent
                ? formatRelativeOffsetNs(currentEvent.monoNs - baseMonoNs)
                : "+0.000s"}
            </span>
            <input
              type="range"
              className={styles.scrubSlider}
              min={-1}
              max={Math.max(-1, replay.totalEvents - 1)}
              value={globalCursorIndex}
              disabled={timelineLoading || timelineEvents.length === 0}
              aria-label={t("capture.timelineScrub")}
              onChange={event => {
                const target = Number(event.target.value);
                setPlaying(false);
                if (target < 0) {
                  if (windowOffset !== 0) requestWindow(0, { kind: "start" }, { keepPlaying: false });
                  else setCursorIndex(-1);
                  return;
                }
                const targetWindow = Math.floor(target / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
                if (targetWindow !== windowOffset) {
                  requestWindow(targetWindow, { kind: "index", index: target - targetWindow }, { keepPlaying: false });
                } else {
                  setCursorIndex(target - windowOffset);
                }
              }}
            />
            <span className={styles.seqReadout}>
              {currentEvent ? `#${currentEvent.seq}` : "#0"} / {replay.totalEvents}
            </span>
            {(hasPrevWindow || hasNextWindow) && (
              <div className={styles.windowNav}>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={!hasPrevWindow}
                  onClick={() => requestWindow(
                    Math.max(0, windowOffset - TIMELINE_WINDOW_LIMIT),
                    { kind: "end" },
                    { keepPlaying: false },
                  )}
                >
                  {t("capture.prevWindow")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={!hasNextWindow}
                  onClick={() => requestWindow(
                    windowOffset + TIMELINE_WINDOW_LIMIT,
                    { kind: "first" },
                    { keepPlaying: false, appendHistory: true },
                  )}
                >
                  {t("capture.nextWindow")}
                </GlassButton>
              </div>
            )}
          </div>

          {highlightEvents.length > 0 && (
            <div className={styles.jumpStrip}>
              {highlightEvents.map(event => (
                <button
                  key={event.seq}
                  type="button"
                  className={`${styles.jumpChip} ${event.kind === "gap" ? styles.jumpChipGap : styles.jumpChipMarker}`}
                  onClick={() => handleJumpToSeq(event.seq)}
                  title={event.kind === "gap"
                    ? t("capture.gapDetail", {
                      events: event.droppedEvents ?? 0,
                      bytes: event.droppedBytes ?? 0,
                      reason: event.reason ?? "backpressure",
                    })
                    : (event.label ?? t("capture.markerJumpChip", { seq: event.seq }))}
                >
                  {event.kind === "gap"
                    ? t("capture.gapJumpChip", { seq: event.seq, dropped: event.droppedEvents ?? 0 })
                    : (event.label || t("capture.markerJumpChip", { seq: event.seq }))}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* ── Main split: Read-Only Terminal + Filterable Event Stream ── */}
        <div className={styles.bodySplit}>
          <section className={`${styles.terminalPane} liquid-glass-content`}>
            <div className={styles.paneTitleBar}>
              <span>{t("capture.terminalView")}</span>
              <span className={styles.paneSubtext}>
                {convertEol ? "CRLF" : "PTY"} · {replay.meta.encoding}
              </span>
            </div>
            <div className={styles.terminalHost}>
              <TerminalSurface
                sessionId={`replay:${replay.replayId}`}
                source={terminalSource}
                enableHighlights={false}
                inputEnabled={false}
                isVisible
                isActive={false}
                convertEol={convertEol}
                allowProtocolInspect={false}
              />
            </div>
          </section>

          <section className={`${styles.eventsPane} liquid-glass-content`}>
            <div className={styles.paneTitleBar}>
              <div className="liquid-selector-strip">
                <button
                  type="button"
                  className={`liquid-glass-button liquid-selector-button ${rightTab === "events" ? "active" : ""}`}
                  onClick={() => setRightTab("events")}
                  aria-pressed={rightTab === "events"}
                >
                  {t("capture.eventsTab")}
                </button>
                <button
                  type="button"
                  className={`liquid-glass-button liquid-selector-button ${rightTab === "plot" ? "active" : ""}`}
                  onClick={() => setRightTab("plot")}
                  aria-pressed={rightTab === "plot"}
                >
                  {t("capture.signalPlotTab")}
                </button>
              </div>
              {rightTab === "plot" && (
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={plotBusy || !plotBatch || plotBatch.channels.length === 0}
                  onClick={() => void handleExportReplayCsv()}
                >
                  CSV
                </GlassButton>
              )}
            </div>

            {rightTab === "plot" ? (
              <div className={styles.offlinePlotWrap}>
                <div className={styles.offlinePlotToolbar}>
                  <select
                    className={`${styles.offlineProfileSelect} liquid-glass-input liquid-glass-select`}
                    value={activePlotProfile.id}
                    aria-label={t("plotter.profile")}
                    onChange={event => setPlotProfileId(event.target.value)}
                  >
                    {allProfiles.map(profile => (
                      <option key={profile.id} value={profile.id}>
                        {profile.name}
                      </option>
                    ))}
                  </select>
                </div>
                <SignalPlotterCanvas
                  batch={plotBatch}
                  height={280}
                  emptyMessage={plotBusy ? t("plotter.analyzingHint") : t("plotter.noOfflineSignals")}
                />
              </div>
            ) : (
            <>
            <div className={styles.eventsToolbar}>
              <div className={styles.kindChips}>
                {REPLAY_FILTER_KINDS.map(kind => {
                  const active = selectedKinds.has(kind);
                  return (
                    <button
                      key={kind}
                      type="button"
                      className={`${styles.kindChip} liquid-glass-button ${active ? "active" : ""}`}
                      onClick={() => toggleKindFilter(kind)}
                      aria-pressed={active}
                    >
                      {kind.toUpperCase()}
                    </button>
                  );
                })}
              </div>

              <div className={styles.searchRow}>
                <input
                  type="text"
                  className={`${styles.searchInput} liquid-glass-input`}
                  placeholder={t("capture.searchEventsPlaceholder")}
                  value={searchQuery}
                  onChange={event => {
                    setTableOffset(0);
                    setSearchQuery(event.target.value);
                  }}
                  aria-label={t("capture.searchEventsPlaceholder")}
                />
                <div className="liquid-selector-strip">
                  <button
                    type="button"
                    className={`liquid-glass-button liquid-selector-button ${previewMode === "text" ? "active" : ""}`}
                    onClick={() => setPreviewMode("text")}
                    aria-pressed={previewMode === "text"}
                  >
                    TEXT
                  </button>
                  <button
                    type="button"
                    className={`liquid-glass-button liquid-selector-button ${previewMode === "hex" ? "active" : ""}`}
                    onClick={() => setPreviewMode("hex")}
                    aria-pressed={previewMode === "hex"}
                  >
                    HEX
                  </button>
                </div>
              </div>
            </div>

            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th className={styles.colSeq}>#</th>
                    <th className={styles.colTime}>{t("capture.colTime")}</th>
                    <th className={styles.colKind}>{t("capture.colKind")}</th>
                    <th>{t("capture.colDetail")}</th>
                    <th className={styles.colAction} />
                  </tr>
                </thead>
                <tbody>
                  {tableRows.length === 0 ? (
                    <tr>
                      <td colSpan={5} className={styles.emptyCell}>
                        {t("capture.noMatchingEvents")}
                      </td>
                    </tr>
                  ) : (
                    tableRows.map(({ event, detail, timeLabel }) => (
                      <ReplayTableRow
                        key={event.seq}
                        event={event}
                        detail={detail}
                        timeLabel={timeLabel}
                        isCurrent={currentEvent?.seq === event.seq}
                        onJump={handleJumpToSeq}
                        onInspect={handleInspectEvent}
                        inspectLabel={t("capture.inspectFrame")}
                        inspectShort={t("capture.inspectShort")}
                      />
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <footer className={styles.tableFooter}>
              <span>
                {t("capture.pageSummary", {
                  start: tableTotal === 0 ? 0 : tableOffset + 1,
                  end: Math.min(tableTotal, tableOffset + TABLE_PAGE_LIMIT),
                  total: tableTotal,
                })}
              </span>
              <div className={styles.pageBtns}>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={!hasPrevTablePage}
                  onClick={() => setTableOffset(prev => Math.max(0, prev - TABLE_PAGE_LIMIT))}
                >
                  {t("capture.prevPage")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={!hasNextTablePage}
                  onClick={() => setTableOffset(prev => prev + TABLE_PAGE_LIMIT)}
                >
                  {t("capture.nextPage")}
                </GlassButton>
              </div>
            </footer>
            </>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}
