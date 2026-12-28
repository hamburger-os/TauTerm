import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IDecoration, IMarker, Terminal as XTerm } from "@xterm/xterm";
import { useToast } from "../../context/ToastContext";
import { ASSET_KEYS, loadAsset, replaceAsset, subscribeAsset } from "../SendBar/assetStore";
import {
  buildCellSpans,
  HIGHLIGHT_COLOR_TOKENS,
  MAX_TERMINAL_DECORATIONS,
  normalizeHighlightProfiles,
  normalizeSessionHighlightOverrides,
  resolveEffectiveHighlightRules,
  rollRowMatchKeys,
  scanLineMatches,
  textRangeToCellRange,
  type HighlightProfile,
  type SessionHighlightOverride,
} from "../../core/terminal-highlights";

interface ManagedDecoration {
  marker: IMarker;
  decoration: IDecoration | undefined;
}

const INHERIT_SESSION_OVERRIDE: SessionHighlightOverride = { mode: "inherit" };

function playTriggerBeep(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.value = 0.06;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.08);
    setTimeout(() => { void ctx.close().catch(() => {}); }, 150);
  } catch {
    // Ignore audio context autoplay/platform restrictions.
  }
}

export interface UseTerminalHighlightsResult {
  personalProfiles: HighlightProfile[];
  sessionOverride: SessionHighlightOverride;
  activeRuleCount: number;
  matchCounts: Record<string, number>;
  savePersonalProfiles: (next: HighlightProfile[]) => Promise<boolean>;
  setSessionOverride: (next: SessionHighlightOverride) => Promise<void>;
  resetCounts: () => void;
}

/**
 * Lossless xterm v6 decoration highlight and observation-only trigger hook.
 *
 * Scans parsed buffer lines without ever mutating incoming bytes or ANSI sequences.
 * Caps active decorations to `MAX_TERMINAL_DECORATIONS` (FIFO eviction) and applies
 * per-rule cooldowns to toast/sound/capture-marker triggers.
 */
export function useTerminalHighlights(
  terminal: XTerm | null,
  sessionId: string,
  savedSessionId: string | null,
): UseTerminalHighlightsResult {
  const { showToast } = useToast();
  const [personalProfiles, setPersonalProfiles] = useState<HighlightProfile[]>([]);
  const [persistedOverrides, setPersistedOverrides] = useState<Record<string, SessionHighlightOverride>>({});
  const [localOverride, setLocalOverride] = useState<SessionHighlightOverride>({ mode: "inherit" });
  const [matchCounts, setMatchCounts] = useState<Record<string, number>>({});

  const decorationsRef = useRef<ManagedDecoration[]>([]);
  const watermarkMarkerRef = useRef<IMarker | null>(null);
  const rowMatchKeysRef = useRef<Map<number, Set<string>>>(new Map());
  const lastTriggerAtRef = useRef<Map<string, number>>(new Map());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadAsset<HighlightProfile[]>(ASSET_KEYS.highlightProfiles).catch(() => null),
      loadAsset<Record<string, SessionHighlightOverride>>(ASSET_KEYS.highlightSessionOverrides).catch(() => null),
    ]).then(([storedProfiles, storedOverrides]) => {
      if (cancelled) return;
      setPersonalProfiles(normalizeHighlightProfiles(storedProfiles));
      setPersistedOverrides(normalizeSessionHighlightOverrides(storedOverrides));
    });

    const unsubProfiles = subscribeAsset<HighlightProfile[]>(
      ASSET_KEYS.highlightProfiles,
      value => setPersonalProfiles(normalizeHighlightProfiles(value)),
    );
    const unsubOverrides = subscribeAsset<Record<string, SessionHighlightOverride>>(
      ASSET_KEYS.highlightSessionOverrides,
      value => setPersistedOverrides(normalizeSessionHighlightOverrides(value)),
    );
    return () => {
      cancelled = true;
      unsubProfiles();
      unsubOverrides();
    };
  }, []);

  const sessionOverride: SessionHighlightOverride = savedSessionId
    ? (persistedOverrides[savedSessionId] ?? INHERIT_SESSION_OVERRIDE)
    : localOverride;

  const compiledRules = useMemo(
    () => resolveEffectiveHighlightRules(personalProfiles, sessionOverride),
    [personalProfiles, sessionOverride],
  );

  const clearDecorations = useCallback(() => {
    for (const item of decorationsRef.current) {
      try { item.decoration?.dispose(); } catch { /* ignore */ }
      try { item.marker.dispose(); } catch { /* ignore */ }
    }
    decorationsRef.current = [];
    if (watermarkMarkerRef.current) {
      try { watermarkMarkerRef.current.dispose(); } catch { /* ignore */ }
      watermarkMarkerRef.current = null;
    }
    rowMatchKeysRef.current.clear();
  }, []);

  const disposeRowDecorations = useCallback((rowIndex: number) => {
    const remaining: ManagedDecoration[] = [];
    for (const item of decorationsRef.current) {
      if (item.marker.isDisposed || item.marker.line < 0 || item.marker.line === rowIndex) {
        try { item.decoration?.dispose(); } catch { /* ignore */ }
        try { item.marker.dispose(); } catch { /* ignore */ }
      } else {
        remaining.push(item);
      }
    }
    decorationsRef.current = remaining;
  }, []);

  const applyRowMatches = useCallback((
    term: XTerm,
    rowIndex: number,
    emitTriggers: boolean,
    seenKeysForRow: Set<string> | null,
  ): Set<string> => {
    const currentKeys = new Set<string>();
    const buffer = term.buffer.active;
    const line = buffer.getLine(rowIndex);
    if (!line) return currentKeys;

    disposeRowDecorations(rowIndex);

    const text = line.translateToString(true);
    const matches = scanLineMatches(text, compiledRules);
    if (matches.length === 0) return currentKeys;
    // Decorations are positioned in terminal cell columns; translated-text offsets drift
    // as soon as wide CJK/emoji cells or multi-code-unit cells are present.
    const cellSpans = buildCellSpans(line, text.length);

    const cursorAbsRow = buffer.baseY + buffer.cursorY;
    const offset = rowIndex - cursorAbsRow;
    const now = Date.now();
    const countDeltas: Record<string, number> = {};

    for (const match of matches) {
      const range = textRangeToCellRange(cellSpans, match.textStart, match.textStart + match.textLength);
      if (!range) continue;
      const matchKey = `${match.rule.id}:${range.col}:${range.width}:${match.matchedText}`;
      currentKeys.add(matchKey);
      const alreadyCounted = Boolean(seenKeysForRow?.has(matchKey));

      const palette = HIGHLIGHT_COLOR_TOKENS[match.rule.color];
      try {
        const marker = term.registerMarker(offset);
        if (marker) {
          const decoration = term.registerDecoration({
            marker,
            x: range.col,
            width: range.width,
            backgroundColor: palette.background,
            overviewRulerOptions: {
              color: palette.overviewRuler,
              position: "right",
            },
          });
          decorationsRef.current.push({ marker, decoration });
          while (decorationsRef.current.length > MAX_TERMINAL_DECORATIONS) {
            const oldest = decorationsRef.current.shift();
            if (oldest) {
              try { oldest.decoration?.dispose(); } catch { /* ignore */ }
              try { oldest.marker.dispose(); } catch { /* ignore */ }
            }
          }
        }
      } catch {
        // Marker outside valid scrollback range; skip cleanly.
      }

      if (!alreadyCounted && match.rule.actions.count) {
        countDeltas[match.rule.id] = (countDeltas[match.rule.id] ?? 0) + 1;
      }

      if (emitTriggers && !alreadyCounted) {
        const lastAt = lastTriggerAtRef.current.get(match.rule.id) ?? 0;
        if (now - lastAt >= match.rule.cooldownMs) {
          if (match.rule.actions.toast || match.rule.actions.sound || match.rule.actions.captureMarker) {
            lastTriggerAtRef.current.set(match.rule.id, now);
          }
          if (match.rule.actions.toast) {
            showToast("warning", `${match.rule.name}: ${match.matchedText.slice(0, 80)}`);
          }
          if (match.rule.actions.sound) {
            playTriggerBeep();
          }
          if (match.rule.actions.captureMarker) {
            window.dispatchEvent(
              new CustomEvent("tauterm:capture-marker", {
                detail: {
                  sessionId: sessionIdRef.current,
                  source: "trigger",
                  ruleId: match.rule.id,
                  label: match.rule.name,
                  matchedText: match.matchedText.slice(0, 120),
                },
              }),
            );
          }
        }
      }
    }

    if (Object.keys(countDeltas).length > 0) {
      setMatchCounts(prev => {
        const next = { ...prev };
        for (const [id, delta] of Object.entries(countDeltas)) {
          next[id] = (next[id] ?? 0) + delta;
        }
        return next;
      });
    }
    return currentKeys;
  }, [compiledRules, disposeRowDecorations, showToast]);

  // Attach incremental write-parsed scanner and rescan recent lines on rule changes.
  useEffect(() => {
    clearDecorations();
    setMatchCounts(prev => (Object.keys(prev).length === 0 ? prev : {}));
    if (!terminal || compiledRules.length === 0) return;

    const placeWatermark = (rowIndex: number) => {
      if (watermarkMarkerRef.current) {
        try { watermarkMarkerRef.current.dispose(); } catch { /* ignore */ }
        watermarkMarkerRef.current = null;
      }
      const activeBuf = terminal.buffer.active;
      const cursorAbsRow = activeBuf.baseY + activeBuf.cursorY;
      try {
        watermarkMarkerRef.current = terminal.registerMarker(rowIndex - cursorAbsRow) ?? null;
      } catch {
        watermarkMarkerRef.current = null;
      }
    };

    const scanRow = (rowIndex: number, emitTriggers: boolean): Set<string> => {
      const keys = applyRowMatches(
        terminal,
        rowIndex,
        emitTriggers,
        rowMatchKeysRef.current.get(rowIndex) ?? null,
      );
      if (keys.size > 0) rowMatchKeysRef.current.set(rowIndex, keys);
      else rowMatchKeysRef.current.delete(rowIndex);
      return keys;
    };

    const scanVisibleRows = (emitTriggers: boolean) => {
      const activeBuffer = terminal.buffer.active;
      const endRow = activeBuffer.length - 1;
      if (endRow < 0) return;
      const rows = Math.max(1, terminal.rows);
      const startRow = Math.max(0, Math.min(activeBuffer.viewportY, endRow));
      const lastRow = Math.min(endRow, startRow + rows - 1);
      for (let row = startRow; row <= lastRow; row += 1) {
        scanRow(row, emitTriggers);
      }
    };

    const buffer = terminal.buffer.active;
    const totalRows = buffer.length;
    const scanStart = Math.max(0, totalRows - Math.min(terminal.rows * 4, 240));
    for (let row = scanStart; row < totalRows; row += 1) {
      const keys = applyRowMatches(terminal, row, false, null);
      if (keys.size > 0) rowMatchKeysRef.current.set(row, keys);
    }
    if (totalRows > 0) {
      placeWatermark(totalRows - 1);
    }

    let lastEndRow = totalRows - 1;
    const disposable = terminal.onWriteParsed(() => {
      const activeBuffer = terminal.buffer.active;
      const endRow = activeBuffer.length - 1;
      if (endRow < 0) return;
      if (endRow < lastEndRow) {
        // The buffer was reset/trimmed; old row-indexed de-duplication keys are no longer valid.
        rowMatchKeysRef.current.clear();
      }

      // xterm automatically shifts IMarker.line when scrollback rolls, so
      // full-scrollback streaming never stalls even while buffer.length stays constant.
      const wm = watermarkMarkerRef.current;
      const watermarkRow = wm && !wm.isDisposed && wm.line >= 0 ? wm.line : -1;
      if (watermarkRow < 0) {
        rowMatchKeysRef.current.clear();
      } else {
        // When scrollback is full, buffer.length stays constant while the watermark marker and
        // every row shift upward. Rebase the row-indexed dedup keys by the same roll amount so
        // the watermark row is compared against the keys belonging to its actual content.
        const roll = lastEndRow - watermarkRow;
        if (roll > 0 && endRow >= lastEndRow) {
          rowMatchKeysRef.current = rollRowMatchKeys(rowMatchKeysRef.current, roll);
        }
      }
      lastEndRow = endRow;

      const cursorAbsRow = activeBuffer.baseY + activeBuffer.cursorY;
      const isAlternateBuffer = activeBuffer.type !== "normal";
      const cursorMovedAboveWatermark = watermarkRow >= 0 && cursorAbsRow < watermarkRow;
      if (isAlternateBuffer || cursorMovedAboveWatermark || watermarkRow < 0) {
        // TUI apps redraw the alternate buffer/lines above the watermark via cursor addressing;
        // a tail-only watermark would miss them. Re-scan the visible viewport and rely on the
        // per-row key map so unchanged matches are neither re-counted nor re-triggered.
        scanVisibleRows(true);
      } else {
        const startRow = Math.max(0, Math.min(watermarkRow, endRow));
        for (let row = startRow; row <= endRow; row += 1) {
          scanRow(row, true);
        }
      }
      placeWatermark(endRow);
    });

    const bufferDisposable = terminal.buffer.onBufferChange(() => {
      // Normal/alternate buffers use different row identities; drop stale decorations and keys.
      clearDecorations();
      lastEndRow = -1;
      const endRow = terminal.buffer.active.length - 1;
      if (endRow >= 0) {
        scanVisibleRows(true);
        placeWatermark(endRow);
        lastEndRow = endRow;
      }
    });

    return () => {
      disposable.dispose();
      bufferDisposable.dispose();
      clearDecorations();
    };
  }, [terminal, compiledRules, applyRowMatches, clearDecorations]);

  const savePersonalProfiles = useCallback(async (next: HighlightProfile[]): Promise<boolean> => {
    return replaceAsset(ASSET_KEYS.highlightProfiles, next);
  }, []);

  const setSessionOverride = useCallback(async (next: SessionHighlightOverride): Promise<void> => {
    if (!savedSessionId) {
      setLocalOverride(next);
      return;
    }
    const updated = { ...persistedOverrides };
    if (next.mode === "inherit") {
      delete updated[savedSessionId];
    } else {
      updated[savedSessionId] = next;
    }
    setPersistedOverrides(updated);
    await replaceAsset(ASSET_KEYS.highlightSessionOverrides, updated);
  }, [persistedOverrides, savedSessionId]);

  const resetCounts = useCallback(() => {
    setMatchCounts({});
  }, []);

  return {
    personalProfiles,
    sessionOverride,
    activeRuleCount: compiledRules.length,
    matchCounts,
    savePersonalProfiles,
    setSessionOverride,
    resetCounts,
  };
}
