import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import type { ExtractorConfig } from "../../core/generated/ExtractorConfig";
import type { FramingMode } from "../../core/generated/FramingMode";
import type { SignalBatchPayload } from "../../core/generated/SignalBatchPayload";
import {
  BUILTIN_EXTRACTOR_PROFILES,
  mergeExtractorProfiles,
  sanitizeStoredProfiles,
  type ExtractorProfile,
} from "../../core/signal-plotter";
import { ASSET_KEYS, loadAsset, subscribeAsset, updateAsset } from "../SendBar/assetStore";
import { useSession } from "../../context/SessionContext";
import { useToast } from "../../context/ToastContext";
import { formatAppError } from "../../utils/appError";
import RightSidebarPanel from "../RightSidebar/RightSidebarPanel";
import GlassButton from "../common/GlassButton";
import SignalPlotterCanvas from "./SignalPlotterCanvas";
import styles from "./SignalPlotterPanel.module.css";

interface SignalPlotterPanelProps {
  sessionId: string;
  isConnected: boolean;
  visible?: boolean;
}

/**
 * Right-Sidebar Live Signal Quick Plotter.
 *
 * Defaults to collapsed (`defaultExpanded={false}`) and never subscribes to the
 * Rust signal pipeline until explicitly started, guaranteeing zero idle overhead.
 */
export default function SignalPlotterPanel({
  sessionId,
  isConnected,
  visible = true,
}: SignalPlotterPanelProps) {
  const { t } = useTranslation();
  const { getSessionRuntimeId } = useSession();
  const { showToast } = useToast();

  const [expanded, setExpanded] = useState(false);
  const [personalProfiles, setPersonalProfiles] = useState<ExtractorProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string>(BUILTIN_EXTRACTOR_PROFILES[0].id);
  const [framing, setFraming] = useState<FramingMode>(BUILTIN_EXTRACTOR_PROFILES[0].framing);
  const [extractor, setExtractor] = useState<ExtractorConfig>(BUILTIN_EXTRACTOR_PROFILES[0].extractor);
  const [customName, setCustomName] = useState("");
  const [keysText, setKeysText] = useState("");
  const [regexPattern, setRegexPattern] = useState("temp=([+-]?\\d+(?:\\.\\d+)?)");

  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [batch, setBatch] = useState<SignalBatchPayload | null>(null);
  const [busy, setBusy] = useState(false);

  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const runningRef = useRef(running);
  runningRef.current = running;
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;
  const mountedRef = useRef(true);
  const activeRuntimeIdRef = useRef<string | null>(null);
  const startSeqRef = useRef(0);

  const allProfiles = useMemo(
    () => mergeExtractorProfiles(personalProfiles),
    [personalProfiles],
  );
  const selectedProfile = useMemo(
    () => allProfiles.find(p => p.id === selectedProfileId) ?? allProfiles[0],
    [allProfiles, selectedProfileId],
  );

  // Load and subscribe to personal ExtractorProfiles once panel is expanded.
  useEffect(() => {
    if (!expanded) return;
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
  }, [expanded]);

  // Listen to 20 Hz Rust batch stream only while running, fenced by sessionId + runtimeId.
  useEffect(() => {
    if (!running) return;
    let disposed = false;
    let unlistenFn: (() => void) | null = null;
    void listen<SignalBatchPayload>("signal-plotter:batch", event => {
      if (disposed) return;
      if (event.payload.sessionId !== sessionId) return;
      if (activeRuntimeIdRef.current && event.payload.runtimeId !== activeRuntimeIdRef.current) {
        return;
      }
      if (!pausedRef.current) {
        setBatch(event.payload);
      }
      if (!event.payload.active) {
        activeRuntimeIdRef.current = null;
        setRunning(false);
      }
    }).then(fn => {
      if (disposed) fn();
      else unlistenFn = fn;
    });
    return () => {
      disposed = true;
      unlistenFn?.();
    };
  }, [running, sessionId]);

  // Stop pipeline cleanly on disconnect or unmount (also invalidating in-flight starts).
  useEffect(() => {
    if (!isConnected) {
      startSeqRef.current += 1;
      if (runningRef.current) {
        const runtimeId = activeRuntimeIdRef.current;
        activeRuntimeIdRef.current = null;
        setRunning(false);
        void invoke("signal_pipeline_stop", { sessionId, runtimeId }).catch(() => {});
      }
    }
  }, [isConnected, sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startSeqRef.current += 1;
      if (runningRef.current) {
        const runtimeId = activeRuntimeIdRef.current;
        activeRuntimeIdRef.current = null;
        void invoke("signal_pipeline_stop", { sessionId, runtimeId }).catch(() => {});
      }
    };
  }, [sessionId]);

  const applyProfile = useCallback((profile: ExtractorProfile) => {
    setSelectedProfileId(profile.id);
    setFraming(profile.framing);
    setExtractor(profile.extractor);
    if (profile.extractor.kind === "key_value") {
      setKeysText(profile.extractor.keys.join(", "));
    } else if (profile.extractor.kind === "regex") {
      setRegexPattern(profile.extractor.pattern);
    }
  }, []);

  const handleStart = useCallback(async () => {
    const runtimeId = getSessionRuntimeId(sessionId);
    if (!runtimeId) {
      showToast("error", t("appErrors.session_not_connected"));
      return;
    }
    const seq = ++startSeqRef.current;
    setBusy(true);
    try {
      const initial = await invoke<SignalBatchPayload>("signal_pipeline_start", {
        sessionId,
        runtimeId,
        framing,
        extractor,
      });
      if (!mountedRef.current || !isConnectedRef.current || startSeqRef.current !== seq) {
        // Component unmounted, disconnected, or superseded while start was in flight:
        // stop the newly spawned backend pipeline immediately so it cannot leak.
        void invoke("signal_pipeline_stop", { sessionId, runtimeId }).catch(() => {});
        return;
      }
      activeRuntimeIdRef.current = initial.runtimeId;
      setPaused(false);
      setBatch(initial);
      setRunning(true);
    } catch (error) {
      if (mountedRef.current) {
        showToast("error", formatAppError(error));
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [sessionId, getSessionRuntimeId, framing, extractor, showToast, t]);

  const handleStop = useCallback(async () => {
    startSeqRef.current += 1;
    const runtimeId = activeRuntimeIdRef.current ?? getSessionRuntimeId(sessionId) ?? null;
    setBusy(true);
    try {
      await invoke("signal_pipeline_stop", { sessionId, runtimeId });
      activeRuntimeIdRef.current = null;
      setRunning(false);
    } catch (error) {
      showToast("error", formatAppError(error));
    } finally {
      setBusy(false);
    }
  }, [getSessionRuntimeId, sessionId, showToast]);

  const handleClear = useCallback(async () => {
    setBatch(prev => (prev ? { ...prev, channels: [], totalFrames: 0, parseErrors: 0, droppedFrames: 0 } : null));
    const runtimeId = activeRuntimeIdRef.current ?? getSessionRuntimeId(sessionId) ?? null;
    await invoke("signal_pipeline_clear", { sessionId, runtimeId }).catch(() => {});
  }, [getSessionRuntimeId, sessionId]);

  const handleExportCsv = useCallback(async () => {
    setBusy(true);
    try {
      const rows = await invoke<number | null>("signal_pipeline_export_csv", {
        sessionId,
        replayId: null,
        framing: null,
        extractor: null,
      });
      if (rows !== null) {
        showToast("success", t("plotter.csvExportedToast", { count: rows }));
      }
    } catch (error) {
      showToast("error", formatAppError(error));
    } finally {
      setBusy(false);
    }
  }, [sessionId, showToast, t]);

  const handleSaveProfile = useCallback(async () => {
    const name = customName.trim();
    if (!name) return;
    const nextProfile: ExtractorProfile = {
      id: `profile-${crypto.randomUUID()}`,
      name,
      builtin: false,
      framing,
      extractor,
      updatedAt: Date.now(),
    };
    const saved = await updateAsset<ExtractorProfile[]>(ASSET_KEYS.extractorProfiles, prev => [
      ...sanitizeStoredProfiles(prev),
      nextProfile,
    ]);
    if (saved) {
      setSelectedProfileId(nextProfile.id);
      setCustomName("");
      showToast("success", t("plotter.profileSavedToast"));
    }
  }, [customName, framing, extractor, showToast, t]);

  const handleDeletePersonalProfile = useCallback(async () => {
    if (!selectedProfile || selectedProfile.builtin) return;
    const targetId = selectedProfile.id;
    const saved = await updateAsset<ExtractorProfile[]>(ASSET_KEYS.extractorProfiles, prev =>
      sanitizeStoredProfiles(prev).filter(p => p.id !== targetId),
    );
    if (saved) {
      applyProfile(BUILTIN_EXTRACTOR_PROFILES[0]);
    }
  }, [selectedProfile, applyProfile]);

  const handleExtractorKindChange = useCallback((kind: ExtractorConfig["kind"]) => {
    switch (kind) {
      case "key_value":
        setExtractor({ kind: "key_value", autoDiscover: true, keys: [] });
        setKeysText("");
        break;
      case "csv":
        setExtractor({
          kind: "csv",
          delimiter: ",",
          columns: [
            { index: 0, name: "ch1", scale: 1, offset: 0 },
            { index: 1, name: "ch2", scale: 1, offset: 0 },
          ],
        });
        break;
      case "json":
        setExtractor({
          kind: "json",
          fields: [
            { path: "temp", name: "temp", scale: 1, offset: 0 },
            { path: "volt", name: "volt", scale: 1, offset: 0 },
          ],
        });
        break;
      case "regex":
        setExtractor({
          kind: "regex",
          pattern: regexPattern,
          channels: [{ group: 1, name: "val", scale: 1, offset: 0 }],
        });
        break;
      case "binary_offset":
        setExtractor({
          kind: "binary_offset",
          fields: [
            { offset: 0, dataType: "u16", endian: "little", name: "ch1", scale: 1, offsetValue: 0 },
          ],
        });
        break;
    }
  }, [regexPattern]);

  const handleFramingKindChange = useCallback((kind: FramingMode["kind"]) => {
    switch (kind) {
      case "line":
        setFraming({ kind: "line", delimiter: "\n", maxBytes: 16384 });
        break;
      case "delimiter":
        setFraming({ kind: "delimiter", startHex: "AA 55", endHex: "0D 0A", maxBytes: 16384 });
        break;
      case "fixed_length":
        setFraming({ kind: "fixed_length", length: 4 });
        break;
      case "pass_through":
        setFraming({ kind: "pass_through" });
        break;
    }
  }, []);

  return (
    <RightSidebarPanel
      title={t("plotter.title")}
      defaultExpanded={false}
      onExpandedChange={setExpanded}
    >
      <div className={styles.container} data-testid="signal-plotter-panel">
        <div className={styles.profileRow}>
          <select
            className={`${styles.profileSelect} liquid-glass-input liquid-glass-select`}
            value={selectedProfile.id}
            disabled={running}
            aria-label={t("plotter.profile")}
            onChange={event => {
              const found = allProfiles.find(p => p.id === event.target.value);
              if (found) applyProfile(found);
            }}
          >
            {allProfiles.map(profile => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.controlsRow}>
          {running ? (
            <GlassButton size="sm" variant="danger" disabled={busy} onClick={() => void handleStop()}>
              {t("plotter.stop")}
            </GlassButton>
          ) : (
            <GlassButton
              size="sm"
              variant="primary"
              disabled={!isConnected || busy}
              onClick={() => void handleStart()}
            >
              {t("plotter.start")}
            </GlassButton>
          )}
          <GlassButton
            size="sm"
            variant="secondary"
            disabled={!running}
            onClick={() => setPaused(prev => !prev)}
          >
            {paused ? t("plotter.resume") : t("plotter.pause")}
          </GlassButton>
          <GlassButton
            size="sm"
            variant="ghost"
            disabled={!batch || batch.channels.length === 0}
            onClick={() => void handleClear()}
          >
            {t("plotter.clear")}
          </GlassButton>
          <GlassButton
            size="sm"
            variant="ghost"
            disabled={!batch || batch.channels.length === 0 || busy}
            onClick={() => void handleExportCsv()}
          >
            CSV
          </GlassButton>
        </div>

        {expanded && visible && (
          <SignalPlotterCanvas
            batch={batch}
            height={180}
            emptyMessage={isConnected ? t("plotter.emptyHint") : t("plotter.disconnectedHint")}
          />
        )}

        <details className={styles.configDetails}>
          <summary>{t("plotter.configureExtractor")}</summary>
          <div className={styles.configBody}>
            <div className={styles.fieldRow}>
              <span>{t("plotter.framing")}</span>
              <select
                className="liquid-glass-input liquid-glass-select"
                value={framing.kind}
                disabled={running}
                onChange={event => handleFramingKindChange(event.target.value as FramingMode["kind"])}
              >
                <option value="line">{t("plotter.framingLine")}</option>
                <option value="delimiter">{t("plotter.framingDelimiter")}</option>
                <option value="fixed_length">{t("plotter.framingFixed")}</option>
                <option value="pass_through">{t("plotter.framingPassThrough")}</option>
              </select>
            </div>

            {framing.kind === "fixed_length" && (
              <div className={styles.fieldRow}>
                <span>{t("plotter.frameBytes")}</span>
                <input
                  type="number"
                  min={1}
                  max={4096}
                  className="liquid-glass-input"
                  value={framing.length}
                  disabled={running}
                  onChange={event => setFraming({ ...framing, length: Math.max(1, Number(event.target.value) || 4) })}
                />
              </div>
            )}

            <div className={styles.fieldRow}>
              <span>{t("plotter.extractor")}</span>
              <select
                className="liquid-glass-input liquid-glass-select"
                value={extractor.kind}
                disabled={running}
                onChange={event => handleExtractorKindChange(event.target.value as ExtractorConfig["kind"])}
              >
                <option value="key_value">{t("plotter.extractorKeyValue")}</option>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                <option value="regex">{t("plotter.extractorRegex")}</option>
                <option value="binary_offset">{t("plotter.extractorBinaryOffset")}</option>
              </select>
            </div>

            {extractor.kind === "key_value" && (
              <div className={styles.fieldRow}>
                <span>{t("plotter.kvKeys")}</span>
                <input
                  type="text"
                  className="liquid-glass-input"
                  placeholder={t("plotter.kvKeysPlaceholder")}
                  value={keysText}
                  disabled={running}
                  onChange={event => {
                    const val = event.target.value;
                    setKeysText(val);
                    const parsed = val.split(",").map(s => s.trim()).filter(Boolean);
                    setExtractor({
                      kind: "key_value",
                      autoDiscover: parsed.length === 0,
                      keys: parsed,
                    });
                  }}
                />
              </div>
            )}

            {extractor.kind === "regex" && (
              <div className={styles.fieldRow}>
                <span>{t("plotter.regexPattern")}</span>
                <input
                  type="text"
                  className="liquid-glass-input"
                  value={regexPattern}
                  disabled={running}
                  onChange={event => {
                    const pat = event.target.value;
                    setRegexPattern(pat);
                    setExtractor({ ...extractor, pattern: pat });
                  }}
                />
              </div>
            )}

            <div className={styles.saveRow}>
              <input
                type="text"
                className={`${styles.saveInput} liquid-glass-input`}
                placeholder={t("plotter.saveProfilePlaceholder")}
                value={customName}
                onChange={event => setCustomName(event.target.value)}
              />
              <GlassButton
                size="sm"
                variant="secondary"
                disabled={!customName.trim()}
                onClick={() => void handleSaveProfile()}
              >
                {t("plotter.saveProfile")}
              </GlassButton>
              {!selectedProfile.builtin && (
                <GlassButton
                  size="sm"
                  variant="danger"
                  disabled={running}
                  onClick={() => void handleDeletePersonalProfile()}
                >
                  {t("common.delete")}
                </GlassButton>
              )}
            </div>
          </div>
        </details>
      </div>
    </RightSidebarPanel>
  );
}
