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
  appendReplayPage,
  buildProtocolInspectPayload,
  bytesToHexPreview,
  bytesToTextPreview,
  collectReplayChunksFromPages,
  computePlaybackDelayMs,
  decodeBase64Bytes,
  formatRelativeOffsetNs,
  isReplayIntegrityComplete,
  locateReplayEventIndex,
  needsReplayRxChannelSelector,
  nextReplayPlaybackAction,
  nextReplayWindowOffset,
  planReplayTerminalSync,
  previousReplayWindowOffset,
  REPLAY_FILTER_KINDS,
  REPLAY_SPEED_OPTIONS,
  replayWindowOffsetForSeq,
  resolveReplayRxChannel,
  resolveReplayCursorPlacement,
  resolveReplayKindFilter,
  type ReplayCursorPlacement,
  type ReplayEventKind,
  type ReplaySpeed,
  type ReplayTerminalPage,
  type ReplayTerminalSyncState,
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
const SEARCH_DEBOUNCE_MS = 250;

interface ReplayTerminalHistory {
  pages: ReplayTerminalPage[];
  /** Previous page count for a contiguous append; `null` marks a fresh history. */
  appendedFromPages: number | null;
}

interface LoadWindowRequest {
  replayId: string;
  offset: number;
  id: number;
}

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
  navigationDisabled: boolean;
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
  navigationDisabled,
  onJump,
  onInspect,
  inspectLabel,
  inspectShort,
}: ReplayTableRowProps) {
  const isByteEvent = event.kind === "rx" || event.kind === "tx";
  const activate = () => {
    if (!navigationDisabled) onJump(event.seq);
  };
  return (
    <tr
      className={`${styles.eventRow} liquid-interactive-row`}
      data-current={isCurrent}
      tabIndex={navigationDisabled ? -1 : 0}
      aria-current={isCurrent ? "true" : undefined}
      aria-disabled={navigationDisabled || undefined}
      onClick={activate}
      onKeyDown={keyboardEvent => {
        if (navigationDisabled) return;
        if ((keyboardEvent.target as HTMLElement).closest("button")) return;
        if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") {
          keyboardEvent.preventDefault();
          activate();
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
  // `windowOffset` is the offset of the window currently loaded in state. It only advances
  // after a page load succeeds, so every navigation handler and render works against the
  // same loaded window instead of an optimistic, not-yet-fetched target.
  const [windowOffset, setWindowOffset] = useState(0);
  const [loadRequest, setLoadRequest] = useState<LoadWindowRequest | null>(null);
  const [timelineEvents, setTimelineEvents] = useState<ReplayEventItem[]>([]);
  const [terminalHistory, setTerminalHistory] = useState<ReplayTerminalHistory>({
    pages: [],
    appendedFromPages: null,
  });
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
  const [appliedSearchQuery, setAppliedSearchQuery] = useState("");
  const [tableOffset, setTableOffset] = useState(0);
  const [tablePage, setTablePage] = useState<ReplayEventsPage | null>(null);
  const [tableLoading, setTableLoading] = useState(true);
  const [previewMode, setPreviewMode] = useState<"text" | "hex">("text");

  // ── Offline Signal Plotter state ─────────────────────────────────
  const [rightTab, setRightTab] = useState<"events" | "plot">("events");
  const [personalProfiles, setPersonalProfiles] = useState<ExtractorProfile[]>([]);
  const [plotProfileId, setPlotProfileId] = useState<string>(BUILTIN_EXTRACTOR_PROFILES[0].id);
  // Multi-channel RTT archives must extract one logical RX stream at a time; never merge channels.
  const [selectedRxChannel, setSelectedRxChannel] = useState<string | null>(
    () => replay.rxChannels[0] ?? null,
  );
  const [plotResult, setPlotResult] = useState<{
    signature: string;
    batch: SignalBatchPayload;
  } | null>(null);
  const [plotFailure, setPlotFailure] = useState<{
    signature: string;
    message: string;
  } | null>(null);
  const [plotBusy, setPlotBusy] = useState(false);
  const [plotExportBusy, setPlotExportBusy] = useState(false);
  const pendingCursorRef = useRef<ReplayCursorPlacement | null>(null);
  const appendHistoryRef = useRef(false);
  const loadingRef = useRef(true);
  const loadedWindowRef = useRef<{ offset: number; events: ReplayEventItem[] } | null>(null);

  const allProfiles = useMemo(
    () => mergeExtractorProfiles(personalProfiles),
    [personalProfiles],
  );
  const activePlotProfile = useMemo(
    () => allProfiles.find(p => p.id === plotProfileId) ?? allProfiles[0],
    [allProfiles, plotProfileId],
  );
  const rxChannels = replay.rxChannels;
  const showRxChannelSelector = needsReplayRxChannelSelector(rxChannels);
  const activeRxChannel = resolveReplayRxChannel(rxChannels, selectedRxChannel);
  const integrityComplete = isReplayIntegrityComplete(replay.integrity);
  const activePlotSignature = useMemo(
    () => JSON.stringify({
      id: activePlotProfile.id,
      framing: activePlotProfile.framing,
      extractor: activePlotProfile.extractor,
      channel: activeRxChannel,
    }),
    [activePlotProfile, activeRxChannel],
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
    setPlotFailure(null);
    void invoke<SignalBatchPayload>("signal_pipeline_analyze_replay", {
      replayId: replay.replayId,
      framing: activePlotProfile.framing,
      extractor: activePlotProfile.extractor,
      channel: activeRxChannel,
      maxPoints: 1000,
    })
      .then(result => {
        if (cancelled) return;
        setPlotResult({ signature: activePlotSignature, batch: result });
        setPlotFailure(null);
      })
      .catch(error => {
        if (cancelled) return;
        const message = formatAppError(error);
        setPlotFailure({ signature: activePlotSignature, message });
        showToast("error", message);
      })
      .finally(() => {
        if (!cancelled) setPlotBusy(false);
      });
    return () => { cancelled = true; };
  }, [rightTab, replay.replayId, activePlotProfile, activePlotSignature, activeRxChannel, showToast]);

  const handleExportReplayCsv = useCallback(async () => {
    setPlotExportBusy(true);
    try {
      const rows = await invoke<number | null>("signal_pipeline_export_csv", {
        sessionId: null,
        replayId: replay.replayId,
        framing: activePlotProfile.framing,
        extractor: activePlotProfile.extractor,
        channel: activeRxChannel,
      });
      if (rows !== null) {
        showToast("success", t("plotter.csvExportedToast", { count: rows }));
      }
    } catch (error) {
      showToast("error", formatAppError(error));
    } finally {
      setPlotExportBusy(false);
    }
  }, [replay.replayId, activePlotProfile, activeRxChannel, showToast, t]);

  const requestWindow = useCallback((
    targetOffset: number,
    placement: ReplayCursorPlacement,
    options?: { keepPlaying?: boolean; appendHistory?: boolean; reloadSameOffset?: boolean },
  ) => {
    if (loadingRef.current || timelineLoading) return;
    if (!Number.isFinite(targetOffset)) return;
    if (replay.totalEvents === 0 || targetOffset < 0 || targetOffset >= replay.totalEvents) return;
    if (!options?.keepPlaying) setPlaying(false);
    if (targetOffset === windowOffset && !options?.reloadSameOffset) {
      setCursorIndex(resolveReplayCursorPlacement(placement, timelineEvents));
      return;
    }
    pendingCursorRef.current = placement;
    appendHistoryRef.current = options?.appendHistory ?? false;
    loadingRef.current = true;
    setTimelineLoading(true);
    setLoadRequest(previous => ({
      replayId: replay.replayId,
      offset: targetOffset,
      id: (previous?.id ?? 0) + 1,
    }));
  }, [replay.replayId, replay.totalEvents, timelineEvents, timelineLoading, windowOffset]);

  // Reset pagination and terminal reconstruction when the archive changes.
  useEffect(() => {
    pendingCursorRef.current = null;
    appendHistoryRef.current = false;
    loadedWindowRef.current = null;
    loadingRef.current = true;
    setWindowOffset(0);
    setTimelineEvents([]);
    setTerminalHistory({ pages: [], appendedFromPages: null });
    setHighlightEvents([]);
    setLoadRequest(previous => ({
      replayId: replay.replayId,
      offset: 0,
      id: (previous?.id ?? 0) + 1,
    }));
    setTableOffset(0);
    setTablePage(null);
    setTableLoading(true);
    setSearchQuery("");
    setAppliedSearchQuery("");
    setPlotResult(null);
    setPlotFailure(null);
    setPlotBusy(false);
    setPlotExportBusy(false);
    setSelectedRxChannel(replay.rxChannels[0] ?? null);
    setPlaying(false);
    setCursorIndex(-1);
    setTimelineLoading(true);
  }, [replay.replayId, replay.rxChannels]);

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

  // Load the requested window and apply its pending cursor placement only after it arrives.
  // `windowOffset` advances here, so navigation always reads a loaded window. Playback state is
  // preserved across automatic window advances.
  useEffect(() => {
    if (!loadRequest || loadRequest.replayId !== replay.replayId) return;
    let cancelled = false;
    loadingRef.current = true;
    setTimelineLoading(true);

    const fetchPage = (offset: number) =>
      invoke<ReplayEventsPage>("evidence_capture_read_events", {
        replayId: replay.replayId,
        kinds: null,
        query: null,
        offset,
        limit: TIMELINE_WINDOW_LIMIT,
      });

    const loadWindow = async () => {
      try {
        let targetOffset = loadRequest.offset;
        let page = await fetchPage(targetOffset);
        if (cancelled) return;
        const requested = pendingCursorRef.current;
        let placement: ReplayCursorPlacement = requested ?? { kind: "end" };
        if (requested?.kind === "seq" && !page.events.some(item => item.seq === requested.seq)) {
          // Sequence numbers normally mirror the 1-based event index, but skipped corrupt lines
          // can shift the real index below the estimated window. Resolve the target exactly.
          const index = await locateReplayEventIndex(
            replay.totalEvents,
            requested.seq,
            async probeIndex => {
              if (cancelled) return null;
              const probe = await invoke<ReplayEventsPage>("evidence_capture_read_events", {
                replayId: replay.replayId,
                kinds: null,
                query: null,
                offset: probeIndex,
                limit: 1,
              });
              return probe.events[0]?.seq ?? null;
            },
          );
          if (cancelled) return;
          if (index >= 0) {
            const locatedOffset = Math.floor(index / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
            if (locatedOffset !== targetOffset) {
              targetOffset = locatedOffset;
              page = await fetchPage(targetOffset);
              if (cancelled) return;
            }
            placement = { kind: "index", index: index - targetOffset };
          }
        }
        const previous = loadedWindowRef.current;
        const append = appendHistoryRef.current
          && previous !== null
          && previous.offset + previous.events.length === targetOffset;
        if (append) {
          setTerminalHistory(current => ({
            pages: appendReplayPage(current.pages, { offset: targetOffset, events: page.events }),
            appendedFromPages: current.pages.length,
          }));
        } else {
          setTerminalHistory({
            pages: [{ offset: targetOffset, events: page.events }],
            appendedFromPages: null,
          });
        }
        loadedWindowRef.current = { offset: targetOffset, events: page.events };
        setTimelineEvents(page.events);
        setWindowOffset(targetOffset);
        setCursorIndex(resolveReplayCursorPlacement(placement, page.events));
        appendHistoryRef.current = false;
        pendingCursorRef.current = null;
      } catch (error) {
        if (cancelled) return;
        appendHistoryRef.current = false;
        pendingCursorRef.current = null;
        setPlaying(false);
        showToast("error", formatAppError(error));
      } finally {
        if (!cancelled) {
          loadingRef.current = false;
          setTimelineLoading(false);
        }
      }
    };

    void loadWindow();
    return () => {
      cancelled = true;
      loadingRef.current = false;
    };
  }, [loadRequest, replay.replayId, replay.totalEvents, showToast]);

  // Debounce archive-wide search so every keystroke does not trigger a full backend scan.
  const activeKindFilter = useMemo(
    () => resolveReplayKindFilter(selectedKinds),
    [selectedKinds],
  );
  const searchPending = searchQuery.trim() !== appliedSearchQuery;
  const tableBusy = tableLoading || searchPending;

  useEffect(() => {
    const nextQuery = searchQuery.trim();
    if (nextQuery === appliedSearchQuery) return;
    const timer = window.setTimeout(() => {
      setTableOffset(0);
      setAppliedSearchQuery(nextQuery);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery, appliedSearchQuery]);

  // Load the filtered table page; stale responses are ignored via the cancellation flag.
  useEffect(() => {
    let cancelled = false;
    setTableLoading(true);
    void invoke<ReplayEventsPage>("evidence_capture_read_events", {
      replayId: replay.replayId,
      kinds: activeKindFilter,
      query: appliedSearchQuery.length > 0 ? appliedSearchQuery : null,
      offset: tableOffset,
      limit: TABLE_PAGE_LIMIT,
    })
      .then(page => {
        if (!cancelled) setTablePage(page);
      })
      .catch(error => {
        if (!cancelled) showToast("error", formatAppError(error));
      })
      .finally(() => {
        if (!cancelled) setTableLoading(false);
      });
    return () => { cancelled = true; };
  }, [replay.replayId, activeKindFilter, appliedSearchQuery, tableOffset, showToast]);

  // ── Read-only TerminalSurface data adapter ───────────────────────
  const termWriterRef = useRef<((data: Uint8Array | string) => void) | null>(null);
  const renderedStateRef = useRef<ReplayTerminalSyncState>({
    pages: [],
    cursor: -1,
    includeTx: false,
  });

  const globalCursorIndex = windowOffset + cursorIndex;

  const latestSyncRef = useRef({
    pages: terminalHistory.pages,
    cursor: globalCursorIndex,
    includeTx,
    appendedFromPages: terminalHistory.appendedFromPages,
  });
  latestSyncRef.current = {
    pages: terminalHistory.pages,
    cursor: globalCursorIndex,
    includeTx,
    appendedFromPages: terminalHistory.appendedFromPages,
  };

  const syncTerminal = useCallback((forceReset: boolean) => {
    const write = termWriterRef.current;
    if (!write) return;
    const { pages, cursor, includeTx: withTx, appendedFromPages } = latestSyncRef.current;
    const plan = planReplayTerminalSync({
      previous: renderedStateRef.current,
      next: { pages, cursor, includeTx: withTx },
      appendedFromPages,
      forceReset,
    });
    if (plan.mode === "rebuild") write("\x1bc");
    const chunks = collectReplayChunksFromPages(
      pages,
      plan.fromExclusive,
      plan.toInclusive,
      withTx,
    );
    for (const chunk of chunks) {
      write(chunk);
    }
    renderedStateRef.current = { pages, cursor, includeTx: withTx };
  }, []);

  useEffect(() => {
    syncTerminal(false);
  }, [terminalHistory, globalCursorIndex, includeTx, syncTerminal]);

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
  const nextWindowOffset = nextReplayWindowOffset(
    windowOffset,
    timelineEvents.length,
    replay.totalEvents,
  );

  useEffect(() => {
    if (!playing) return;
    if (timelineLoading) return;
    const action = nextReplayPlaybackAction({
      speed,
      cursorIndex,
      windowLength: timelineEvents.length,
      hasNextWindow: nextWindowOffset !== null,
    });
    if (action === "done") {
      setPlaying(false);
      return;
    }
    if (action === "advance-window") {
      if (nextWindowOffset !== null) {
        requestWindow(
          nextWindowOffset,
          speed === "instant" ? { kind: "end" } : { kind: "start" },
          { keepPlaying: true, appendHistory: true },
        );
      }
      return;
    }
    if (action === "batch-end") {
      // Instant playback consumes the whole loaded window in one cursor update; the terminal
      // then renders the newly reached range in archive order in a single sync pass.
      setCursorIndex(timelineEvents.length - 1);
      return;
    }
    const nextIdx = cursorIndex + 1;
    const previousPage = terminalHistory.pages[terminalHistory.pages.length - 2];
    const prevMono = timelineEvents[cursorIndex]?.monoNs
      ?? previousPage?.events[previousPage.events.length - 1]?.monoNs
      ?? timelineEvents[0].monoNs;
    const nextMono = timelineEvents[nextIdx].monoNs;
    const delay = computePlaybackDelayMs(prevMono, nextMono, speed);
    const timer = window.setTimeout(() => {
      setCursorIndex(nextIdx);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playing, timelineLoading, cursorIndex, timelineEvents, terminalHistory, speed, nextWindowOffset, requestWindow]);

  const handlePlayPause = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timelineEvents.length === 0 || timelineLoading || loadingRef.current) return;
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
    if (loadingRef.current || timelineLoading || timelineEvents.length === 0) return;
    setPlaying(false);
    const target = globalCursorIndex < 0 ? (delta > 0 ? 0 : -1) : globalCursorIndex + delta;
    if (target < 0 || target >= replay.totalEvents) return;
    const targetWindow = Math.floor(target / TIMELINE_WINDOW_LIMIT) * TIMELINE_WINDOW_LIMIT;
    if (targetWindow !== windowOffset) {
      requestWindow(targetWindow, { kind: "index", index: target - targetWindow }, { keepPlaying: false });
    } else {
      setCursorIndex(target - windowOffset);
    }
  }, [globalCursorIndex, replay.totalEvents, requestWindow, timelineEvents.length, timelineLoading, windowOffset]);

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
    if (loadingRef.current || timelineLoading) return;
    setPlaying(false);
    const localIndex = timelineEvents.findIndex(item => item.seq === seq);
    if (localIndex >= 0) {
      setCursorIndex(localIndex);
      return;
    }
    // The estimate normally hits the exact window. Skipped corrupt lines and truncated
    // captures can leave seq gaps that overshoot the archive, so the estimate is clamped
    // to the final loadable window; the loader then resolves the exact position with a
    // binary search when the target is not in that page.
    const targetOffset = replayWindowOffsetForSeq(
      seq,
      TIMELINE_WINDOW_LIMIT,
      replay.totalEvents,
    );
    requestWindow(
      targetOffset,
      { kind: "seq", seq },
      { keepPlaying: false, reloadSameOffset: true },
    );
  }, [timelineEvents, requestWindow, timelineLoading]);

  const baseMonoNs = replay.firstMonoNs;
  const currentEvent = cursorIndex >= 0 && cursorIndex < timelineEvents.length
    ? timelineEvents[cursorIndex]
    : null;

  // Decode each page row once per page/preview mode. Playback cursor movement then only updates
  // the two rows whose `isCurrent` flag changes, and only a short Base64 prefix is decoded.
  const tableRows = useMemo(() => (tablePage?.events ?? []).map(event => {
    let detail = "";
    if ((event.kind === "rx" || event.kind === "tx") && event.payloadB64) {
      // Decode one byte beyond the hex preview limit (49 -> 48) and one beyond the 111-byte text
      // prefix. The extra byte proves a multi-byte payload continues; bytesToTextPreview trims an
      // incomplete boundary sequence and appends the ellipsis for a truncated source.
      const textPreviewLimit = 111;
      const bytes = decodeBase64Bytes(event.payloadB64, previewMode === "hex" ? 49 : textPreviewLimit + 1);
      detail = previewMode === "hex"
        ? bytesToHexPreview(bytes, 48)
        : bytesToTextPreview(bytes, 110, bytes.length > textPreviewLimit);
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
  const hasNextWindow = nextWindowOffset !== null;
  const tableTotal = tablePage?.totalMatching ?? 0;
  const hasPrevTablePage = tableOffset > 0;
  const hasNextTablePage = tableOffset + TABLE_PAGE_LIMIT < tableTotal;

  // Offline plot results/errors are keyed to the active profile signature so a previous
  // profile's curves can never masquerade as the current analysis.
  const currentPlotBatch =
    plotResult?.signature === activePlotSignature ? plotResult.batch : null;
  const currentPlotFailure =
    plotFailure?.signature === activePlotSignature ? plotFailure.message : null;
  const plotAnalyzing =
    rightTab === "plot"
    && currentPlotFailure === null
    && (plotBusy || currentPlotBatch === null);
  const displayedPlotBatch = currentPlotFailure === null ? currentPlotBatch : null;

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
              <span>·</span>
              <span
                className={`${styles.integrityBadge} ${integrityComplete ? styles.integrityClean : styles.integrityWarn}`}
                data-testid="replay-integrity"
                data-integrity={replay.integrity}
              >
                {t(`capture.integrityBadge_${replay.integrity}`)}
              </span>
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

        {(!integrityComplete || replay.skippedCorruptLines > 0) && (
          <div
            className={styles.warningBanner}
            role="status"
            data-testid="replay-integrity-warning"
            data-integrity={replay.integrity}
          >
            <Icon name="warning" size="sm" />
            <span>
              {!integrityComplete && t(`capture.integrityWarning_${replay.integrity}`)}
              {!integrityComplete && replay.skippedCorruptLines > 0 && " "}
              {replay.skippedCorruptLines > 0
                && t("capture.corruptTailWarning", { count: replay.skippedCorruptLines })}
            </span>
          </div>
        )}

        {/* ── Timeline transport bar ── */}
        <section className={styles.timelineBar}>
          <div className={styles.transportGroup}>
            <GlassButton
              size="sm"
              variant="primary"
              data-testid="replay-play-toggle"
              disabled={timelineEvents.length === 0 || (!playing && timelineLoading)}
              onClick={handlePlayPause}
              aria-pressed={playing}
            >
              <Icon name={playing ? "stop" : "play"} size="xs" />
              <span>{playing ? t("capture.pause") : t("capture.play")}</span>
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || timelineEvents.length === 0 || globalCursorIndex <= 0}
              onClick={() => handleStep(-1)}
              aria-label={t("capture.stepBack")}
              title={t("capture.stepBack")}
            >
              <Icon name="arrow-left" size="xs" />
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              disabled={timelineLoading || timelineEvents.length === 0 || globalCursorIndex >= replay.totalEvents - 1}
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
                if (loadingRef.current || timelineLoading) return;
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
                  disabled={timelineLoading || !hasPrevWindow}
                  onClick={() => requestWindow(
                    previousReplayWindowOffset(windowOffset, TIMELINE_WINDOW_LIMIT),
                    { kind: "end" },
                    { keepPlaying: false },
                  )}
                >
                  {t("capture.prevWindow")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={timelineLoading || !hasNextWindow}
                  onClick={() => {
                    if (nextWindowOffset === null) return;
                    requestWindow(
                      nextWindowOffset,
                      { kind: "first" },
                      { keepPlaying: false, appendHistory: true },
                    );
                  }}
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
                  disabled={timelineLoading}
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
                  disabled={
                    plotExportBusy
                    || plotAnalyzing
                    || !displayedPlotBatch
                    || displayedPlotBatch.channels.length === 0
                  }
                  onClick={() => void handleExportReplayCsv()}
                >
                  CSV
                </GlassButton>
              )}
            </div>

            {rightTab === "plot" ? (
              <div className={styles.offlinePlotWrap} aria-busy={plotAnalyzing}>
                <div className={styles.offlinePlotToolbar}>
                  <select
                    className={`${styles.offlineProfileSelect} liquid-glass-input liquid-glass-select`}
                    value={activePlotProfile.id}
                    aria-label={t("plotter.profile")}
                    onChange={event => setPlotProfileId(event.target.value)}
                  >
                    {allProfiles.map(profile => (
                      <option key={profile.id} value={profile.id}>
                        {profile.builtin ? t(profile.name) : profile.name}
                      </option>
                    ))}
                  </select>
                  {showRxChannelSelector && (
                    <select
                      className={`${styles.offlineChannelSelect} liquid-glass-input liquid-glass-select`}
                      value={activeRxChannel ?? ""}
                      data-testid="replay-rx-channel"
                      aria-label={t("capture.rxChannelLabel")}
                      title={t("capture.rxChannelLabel")}
                      onChange={event => setSelectedRxChannel(event.target.value)}
                    >
                      {rxChannels.map(channel => (
                        <option key={channel} value={channel}>{channel}</option>
                      ))}
                    </select>
                  )}
                </div>
                {currentPlotFailure ? (
                  <div className={styles.offlinePlotError} role="alert">
                    {currentPlotFailure}
                  </div>
                ) : (
                  <SignalPlotterCanvas
                    batch={displayedPlotBatch}
                    height={280}
                    emptyMessage={plotAnalyzing
                      ? t("plotter.analyzingHint")
                      : t("plotter.noOfflineSignals")}
                  />
                )}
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
                  onChange={event => setSearchQuery(event.target.value)}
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

            <div className={styles.tableWrap} aria-busy={tableBusy}>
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
                      <td
                        colSpan={5}
                        className={styles.emptyCell}
                        role={tableBusy ? "status" : undefined}
                      >
                        {tableBusy ? t("common.loading") : t("capture.noMatchingEvents")}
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
                        navigationDisabled={timelineLoading}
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
              <span className={styles.footerInfo}>
                <span>
                  {t("capture.pageSummary", {
                    start: tableTotal === 0 ? 0 : tableOffset + 1,
                    end: Math.min(tableTotal, tableOffset + TABLE_PAGE_LIMIT),
                    total: tableTotal,
                  })}
                </span>
                {tableBusy && tableRows.length > 0 && (
                  <span className={styles.loadingHint} role="status">
                    {t("common.loading")}
                  </span>
                )}
              </span>
              <div className={styles.pageBtns}>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={tableBusy || !hasPrevTablePage}
                  onClick={() => setTableOffset(prev => Math.max(0, prev - TABLE_PAGE_LIMIT))}
                >
                  {t("capture.prevPage")}
                </GlassButton>
                <GlassButton
                  size="sm"
                  variant="ghost"
                  disabled={tableBusy || !hasNextTablePage}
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
