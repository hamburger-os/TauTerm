import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IDecoration, IMarker, Terminal as XTerm } from "@xterm/xterm";
import { useToast } from "../../context/ToastContext";
import { ASSET_KEYS, loadAsset, replaceAsset, subscribeAsset } from "../SendBar/assetStore";
import {
  HIGHLIGHT_COLOR_TOKENS,
  MAX_TERMINAL_DECORATIONS,
  normalizeHighlightProfiles,
  normalizeSessionHighlightOverrides,
  resolveEffectiveHighlightRules,
  scanLineMatches,
  type HighlightProfile,
  type SessionHighlightOverride,
} from "../../core/terminal-highlights";

interface ManagedDecoration {
  marker: IMarker;
  decoration: IDecoration | undefined;
}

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
  const lastScannedRowRef = useRef<number>(-1);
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
    ? (persistedOverrides[savedSessionId] ?? { mode: "inherit" })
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
  }, []);

  const applyRowMatches = useCallback((
    term: XTerm,
    rowIndex: number,
    emitTriggers: boolean,
  ) => {
    const buffer = term.buffer.active;
    const line = buffer.getLine(rowIndex);
    if (!line) return;
    const text = line.translateToString(true);
    const matches = scanLineMatches(text, compiledRules);
    if (matches.length === 0) return;

    const cursorAbsRow = buffer.baseY + buffer.cursorY;
    const offset = rowIndex - cursorAbsRow;
    const now = Date.now();
    const countDeltas: Record<string, number> = {};

    for (const match of matches) {
      const palette = HIGHLIGHT_COLOR_TOKENS[match.rule.color];
      try {
        const marker = term.registerMarker(offset);
        if (marker) {
          const decoration = term.registerDecoration({
            marker,
            x: match.col,
            width: Math.max(1, match.length),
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

      if (match.rule.actions.count) {
        countDeltas[match.rule.id] = (countDeltas[match.rule.id] ?? 0) + 1;
      }

      if (emitTriggers) {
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
  }, [compiledRules, showToast]);

  // Attach incremental write-parsed scanner and rescan recent lines on rule changes.
  useEffect(() => {
    clearDecorations();
    lastScannedRowRef.current = -1;
    if (!terminal || compiledRules.length === 0) return;

    const buffer = terminal.buffer.active;
    const totalRows = buffer.length;
    const scanStart = Math.max(0, totalRows - Math.min(terminal.rows * 4, 240));
    for (let row = scanStart; row < totalRows; row += 1) {
      applyRowMatches(terminal, row, false);
    }
    lastScannedRowRef.current = totalRows - 1;

    const disposable = terminal.onWriteParsed(() => {
      const activeBuffer = terminal.buffer.active;
      const endRow = activeBuffer.length - 1;
      const startRow = lastScannedRowRef.current < 0
        ? Math.max(0, endRow - terminal.rows)
        : Math.max(0, Math.min(lastScannedRowRef.current, endRow));
      for (let row = startRow; row <= endRow; row += 1) {
        if (row === lastScannedRowRef.current && row < endRow) continue;
        applyRowMatches(terminal, row, true);
      }
      lastScannedRowRef.current = endRow;
    });

    return () => {
      disposable.dispose();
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
