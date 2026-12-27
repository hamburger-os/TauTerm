import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  clampReplayCursor,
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

  const pendingJumpSeqRef = useRef<number | null>(null);

  // Reset pagination when archive changes.
  useEffect(() => {
    pendingJumpSeqRef.current = null;
    setWindowOffset(0);
    setTableOffset(0);
    setPlaying(false);
    setCursorIndex(-1);
  }, [replay.replayId]);

  // Load current timeline window.
  useEffect(() => {
    let cancelled = false;
    setTimelineLoading(true);
    setPlaying(false);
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
        const pendingSeq = pendingJumpSeqRef.current;
        if (pendingSeq !== null) {
          pendingJumpSeqRef.current = null;
          const matchedIndex = page.events.findIndex(item => item.seq === pendingSeq);
          if (matchedIndex >= 0) {
            setCursorIndex(matchedIndex);
            return;
          }
        }
        setCursorIndex(page.events.length > 0 ? page.events.length - 1 : -1);
      })
      .catch(error => {
        if (!cancelled) showToast("error", formatAppError(error));
      })
      .finally(() => {
        if (!cancelled) setTimelineLoading(false);
      });
    return () => { cancelled = true; };
  }, [replay.replayId, windowOffset, showToast]);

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

  const latestSyncRef = useRef({ timelineEvents, cursorIndex, includeTx });
  latestSyncRef.current = { timelineEvents, cursorIndex, includeTx };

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
  }, [timelineEvents, cursorIndex, includeTx, syncTerminal]);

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
    if (timelineEvents.length === 0) {
      setPlaying(false);
      return;
    }
    if (cursorIndex >= timelineEvents.length - 1) {
      setPlaying(false);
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
  }, [playing, cursorIndex, timelineEvents, speed]);

  const handlePlayPause = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timelineEvents.length === 0) return;
    if (cursorIndex >= timelineEvents.length - 1) {
      setCursorIndex(-1);
    }
    setPlaying(true);
  }, [playing, cursorIndex, timelineEvents.length]);

  const handleStep = useCallback((delta: number) => {
    setPlaying(false);
    setCursorIndex(prev => clampReplayCursor(prev + delta, timelineEvents.length));
  }, [timelineEvents.length]);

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
    if (idx >= 0) {
      setPlaying(false);
      setCursorIndex(idx);
      return;
    }
    const targetOffset = Math.floor(Math.max(0, seq - 1) / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
    if (targetOffset !== windowOffset) {
      pendingJumpSeqRef.current = seq;
      setPlaying(false);
      setWindowOffset(targetOffset);
    }
  }, [timelineEvents, windowOffset]);

  const baseMonoNs = replay.firstMonoNs;
  const currentEvent = cursorIndex >= 0 && cursorIndex < timelineEvents.length
    ? timelineEvents[cursorIndex]
    : null;

  const notableMarkersAndGaps = useMemo(() => {
    const list: Array<{ index: number; event: ReplayEventItem }> = [];
    for (let i = 0; i < timelineEvents.length; i += 1) {
      const ev = timelineEvents[i];
      if (ev.kind === "marker" || ev.kind === "gap") {
        list.push({ index: i, event: ev });
        if (list.length >= 24) break;
      }
    }
    return list;
  }, [timelineEvents]);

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
            >
              <Icon name={playing ? "stop" : "play"} size="xs" />
              <span>{playing ? t("capture.pause") : t("capture.play")}</span>
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || cursorIndex <= -1}
              onClick={() => handleStep(-1)}
              aria-label={t("capture.stepBack")}
              title={t("capture.stepBack")}
            >
              <Icon name="arrow-left" size="xs" />
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || cursorIndex >= timelineEvents.length - 1}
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
              max={Math.max(-1, timelineEvents.length - 1)}
              value={cursorIndex}
              disabled={timelineLoading || timelineEvents.length === 0}
              aria-label={t("capture.timelineScrub")}
              onChange={event => {
                setPlaying(false);
                setCursorIndex(Number(event.target.value));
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
                  onClick={() => setWindowOffset(prev => Math.max(0, prev - TIMELINE_WINDOW_LIMIT))}
                >
                  {t("capture.prevWindow")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={!hasNextWindow}
                  onClick={() => setWindowOffset(prev => prev + TIMELINE_WINDOW_LIMIT)}
                >
                  {t("capture.nextWindow")}
                </GlassButton>
              </div>
            )}
          </div>

          {notableMarkersAndGaps.length > 0 && (
            <div className={styles.jumpStrip}>
              {notableMarkersAndGaps.map(({ index, event }) => (
                <button
                  key={event.seq}
                  type="button"
                  className={`${styles.jumpChip} ${event.kind === "gap" ? styles.jumpChipGap : styles.jumpChipMarker}`}
                  onClick={() => {
                    setPlaying(false);
                    setCursorIndex(index);
                  }}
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
                >
                  {t("capture.eventsTab")}
                </button>
                <button
                  type="button"
                  className={`liquid-glass-button liquid-selector-button ${rightTab === "plot" ? "active" : ""}`}
                  onClick={() => setRightTab("plot")}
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
                  >
                    TEXT
                  </button>
                  <button
                    type="button"
                    className={`liquid-glass-button liquid-selector-button ${previewMode === "hex" ? "active" : ""}`}
                    onClick={() => setPreviewMode("hex")}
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
                  {(tablePage?.events ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className={styles.emptyCell}>
                        {t("capture.noMatchingEvents")}
                      </td>
                    </tr>
                  ) : (
                    (tablePage?.events ?? []).map(event => {
                      const isCurrent = currentEvent?.seq === event.seq;
                      const isByteEvent = event.kind === "rx" || event.kind === "tx";
                      let detail = "";
                      if (isByteEvent && event.payloadB64) {
                        const bytes = decodeBase64Bytes(event.payloadB64);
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

                      return (
                        <tr
                          key={event.seq}
                          className={`${styles.eventRow} liquid-interactive-row`}
                          data-current={isCurrent}
                          onClick={() => handleJumpToSeq(event.seq)}
                        >
                          <td className={styles.colSeq}>{event.seq}</td>
                          <td className={styles.colTime}>
                            {formatRelativeOffsetNs(event.monoNs - baseMonoNs)}
                          </td>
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
                                  handleInspectEvent(event);
                                }}
                                title={t("capture.inspectFrame")}
                              >
                                {t("capture.inspectShort")}
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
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
