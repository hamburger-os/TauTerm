import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import type { ExtractorConfig } from "../../core/generated/ExtractorConfig";
import type { FramingMode } from "../../core/generated/FramingMode";
import type { SignalBatchPayload } from "../../core/generated/SignalBatchPayload";
import type { BinaryDataType } from "../../core/generated/BinaryDataType";
import type { BinaryEndian } from "../../core/generated/BinaryEndian";
import {
  BINARY_DATA_TYPES,
  BINARY_ENDIANS,
  BUILTIN_EXTRACTOR_PROFILES,
  MAX_SIGNAL_CHANNELS,
  addExtractorMapping,
  defaultExtractorForKind,
  defaultFramingForKind,
  formatNumericDraft,
  mergeExtractorProfiles,
  parseNumericDraft,
  removeExtractorMapping,
  sanitizeStoredProfiles,
  validateExtractorConfig,
  validateFramingConfig,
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

interface NumericFieldProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> {
  value: number;
  onValueChange: (value: number) => void;
  integer?: boolean;
}

/**
 * Editable numeric field that keeps a raw text draft while focused so partial
 * input such as "-", "0." or "1e-" never snaps back to 0. A finite number is
 * committed as soon as the draft parses; invalid drafts revert on blur and leave
 * the last valid value for backend validation.
 */
function NumericField({ value, onValueChange, integer = false, ...inputProps }: NumericFieldProps) {
  const [draft, setDraft] = useState(() => formatNumericDraft(value));
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) setDraft(formatNumericDraft(value));
  }, [value]);

  const invalidDraft = draft.trim() !== "" && parseNumericDraft(draft, integer) === null;

  return (
    <input
      {...inputProps}
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      autoComplete="off"
      spellCheck={false}
      aria-invalid={invalidDraft || undefined}
      value={draft}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={event => {
        const raw = event.target.value;
        setDraft(raw);
        const parsed = parseNumericDraft(raw, integer);
        if (parsed !== null) onValueChange(parsed);
      }}
      onBlur={() => {
        focusedRef.current = false;
        const parsed = parseNumericDraft(draft, integer);
        if (parsed === null) {
          setDraft(formatNumericDraft(value));
          return;
        }
        setDraft(formatNumericDraft(parsed));
        if (parsed !== value) onValueChange(parsed);
      }}
    />
  );
}

function MappingField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className={styles.mappingField}>
      <span>{label}</span>
      {children}
    </label>
  );
}

function MappingCard({
  title,
  removeLabel,
  canRemove,
  onRemove,
  children,
}: {
  title: string;
  removeLabel: string;
  canRemove: boolean;
  onRemove: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.mappingCard} role="group" aria-label={title} data-testid="plotter-mapping-card">
      <div className={styles.mappingCardHeader}>
        <span>{title}</span>
        <button
          type="button"
          className={`${styles.removeButton} liquid-glass-button`}
          disabled={!canRemove}
          onClick={onRemove}
          aria-label={removeLabel}
          title={removeLabel}
        >
          ×
        </button>
      </div>
      {children}
    </div>
  );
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
  const validationErrors = useMemo(
    () => [...new Set([...validateFramingConfig(framing), ...validateExtractorConfig(extractor)])],
    [framing, extractor],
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
  }, []);

  const handleStart = useCallback(async () => {
    if (validationErrors.length > 0) return;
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
  }, [sessionId, getSessionRuntimeId, framing, extractor, showToast, t, validationErrors.length]);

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
    setBatch(prev => (prev
      ? { ...prev, channels: [], totalFrames: 0, parseErrors: 0, droppedFrames: 0, droppedChannelSamples: 0 }
      : null));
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
    if (!name || validationErrors.length > 0) return;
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
  }, [customName, framing, extractor, showToast, t, validationErrors.length]);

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
    setExtractor(defaultExtractorForKind(kind));
  }, []);

  const handleFramingKindChange = useCallback((kind: FramingMode["kind"]) => {
    setFraming(defaultFramingForKind(kind));
  }, []);

  const updateCsvColumn = useCallback((index: number, patch: Partial<Extract<ExtractorConfig, { kind: "csv" }>["columns"][number]>) => {
    setExtractor(prev => prev.kind === "csv"
      ? { ...prev, columns: prev.columns.map((column, row) => (row === index ? { ...column, ...patch } : column)) }
      : prev);
  }, []);

  const updateJsonField = useCallback((index: number, patch: Partial<Extract<ExtractorConfig, { kind: "json" }>["fields"][number]>) => {
    setExtractor(prev => prev.kind === "json"
      ? { ...prev, fields: prev.fields.map((field, row) => (row === index ? { ...field, ...patch } : field)) }
      : prev);
  }, []);

  const updateRegexChannel = useCallback((index: number, patch: Partial<Extract<ExtractorConfig, { kind: "regex" }>["channels"][number]>) => {
    setExtractor(prev => prev.kind === "regex"
      ? { ...prev, channels: prev.channels.map((channel, row) => (row === index ? { ...channel, ...patch } : channel)) }
      : prev);
  }, []);

  const updateBinaryField = useCallback((index: number, patch: Partial<Extract<ExtractorConfig, { kind: "binary_offset" }>["fields"][number]>) => {
    setExtractor(prev => prev.kind === "binary_offset"
      ? { ...prev, fields: prev.fields.map((field, row) => (row === index ? { ...field, ...patch } : field)) }
      : prev);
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
                {profile.builtin ? t(profile.name) : profile.name}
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
              data-testid="plotter-start"
              disabled={!isConnected || busy || validationErrors.length > 0}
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
            <label className={styles.fieldRow}>
              <span>{t("plotter.framing")}</span>
              <select
                className="liquid-glass-input liquid-glass-select"
                data-testid="plotter-framing-kind"
                value={framing.kind}
                disabled={running}
                aria-label={t("plotter.framing")}
                onChange={event => handleFramingKindChange(event.target.value as FramingMode["kind"])}
              >
                <option value="line">{t("plotter.framingLine")}</option>
                <option value="delimiter">{t("plotter.framingDelimiter")}</option>
                <option value="fixed_length">{t("plotter.framingFixed")}</option>
                <option value="pass_through">{t("plotter.framingPassThrough")}</option>
              </select>
            </label>

            {framing.kind === "line" && (
              <>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.lineDelimiter")}</span>
                  <input
                    type="text"
                    data-testid="plotter-line-delimiter"
                    className="liquid-glass-input"
                    value={framing.delimiter}
                    disabled={running}
                    onChange={event => setFraming({ ...framing, delimiter: event.target.value })}
                  />
                </label>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.maxFrameBytes")}</span>
                  <NumericField
                    integer
                    data-testid="plotter-max-frame-bytes"
                    className="liquid-glass-input"
                    value={framing.maxBytes}
                    disabled={running}
                    onValueChange={value => setFraming({ ...framing, maxBytes: value })}
                  />
                </label>
              </>
            )}

            {framing.kind === "delimiter" && (
              <>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.startHex")}</span>
                  <input
                    type="text"
                    data-testid="plotter-start-hex"
                    className="liquid-glass-input"
                    placeholder={t("plotter.hexOptional")}
                    value={framing.startHex ?? ""}
                    disabled={running}
                    onChange={event => setFraming({ ...framing, startHex: event.target.value })}
                  />
                </label>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.endHex")}</span>
                  <input
                    type="text"
                    data-testid="plotter-end-hex"
                    className="liquid-glass-input"
                    value={framing.endHex}
                    disabled={running}
                    onChange={event => setFraming({ ...framing, endHex: event.target.value })}
                  />
                </label>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.maxFrameBytes")}</span>
                  <NumericField
                    integer
                    data-testid="plotter-max-frame-bytes"
                    className="liquid-glass-input"
                    value={framing.maxBytes}
                    disabled={running}
                    onValueChange={value => setFraming({ ...framing, maxBytes: value })}
                  />
                </label>
              </>
            )}

            {framing.kind === "fixed_length" && (
              <>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.frameBytes")}</span>
                  <NumericField
                    integer
                    data-testid="plotter-frame-bytes"
                    className="liquid-glass-input"
                    value={framing.length}
                    disabled={running}
                    onValueChange={value => setFraming({ ...framing, length: value })}
                  />
                </label>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.syncHeader")}</span>
                  <input
                    type="text"
                    data-testid="plotter-sync-header"
                    className="liquid-glass-input"
                    placeholder={t("plotter.hexOptional")}
                    value={framing.syncHeaderHex ?? ""}
                    disabled={running}
                    onChange={event => setFraming({ ...framing, syncHeaderHex: event.target.value })}
                  />
                </label>
              </>
            )}

            <label className={styles.fieldRow}>
              <span>{t("plotter.extractor")}</span>
              <select
                className="liquid-glass-input liquid-glass-select"
                data-testid="plotter-extractor-kind"
                value={extractor.kind}
                disabled={running}
                aria-label={t("plotter.extractor")}
                onChange={event => handleExtractorKindChange(event.target.value as ExtractorConfig["kind"])}
              >
                <option value="key_value">{t("plotter.extractorKeyValue")}</option>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                <option value="regex">{t("plotter.extractorRegex")}</option>
                <option value="binary_offset">{t("plotter.extractorBinaryOffset")}</option>
              </select>
            </label>

            {extractor.kind === "key_value" && (
              <>
                <label className={styles.checkRow}>
                  <input
                    type="checkbox"
                    checked={extractor.autoDiscover}
                    disabled={running}
                    onChange={event => {
                      const autoDiscover = event.target.checked;
                      setExtractor(prev => (prev.kind === "key_value"
                        ? {
                          kind: "key_value",
                          autoDiscover,
                          keys: autoDiscover ? [] : (prev.keys.length > 0 ? prev.keys : ["ch1"]),
                        }
                        : prev));
                    }}
                  />
                  <span>{t("plotter.autoDiscover")}</span>
                </label>
                {!extractor.autoDiscover && (
                  <fieldset className={styles.mappingList} disabled={running}>
                    {extractor.keys.map((key, index) => (
                      <MappingCard
                        key={index}
                        title={t("plotter.mappingN", { count: index + 1 })}
                        removeLabel={t("plotter.removeMapping", { count: index + 1 })}
                        canRemove={extractor.keys.length > 1}
                        onRemove={() => setExtractor(prev => (prev.kind === "key_value" ? removeExtractorMapping(prev, index) : prev))}
                      >
                        <MappingField label={t("plotter.keyName")}>
                          <input
                            type="text"
                            className="liquid-glass-input"
                            placeholder={t("plotter.kvKeysPlaceholder")}
                            value={key}
                            onChange={event => setExtractor(prev => (prev.kind === "key_value"
                              ? { ...prev, keys: prev.keys.map((item, row) => (row === index ? event.target.value : item)) }
                              : prev))}
                          />
                        </MappingField>
                      </MappingCard>
                    ))}
                    <GlassButton
                      size="sm"
                      variant="ghost"
                      data-testid="plotter-add-mapping"
                      disabled={running || extractor.keys.length >= MAX_SIGNAL_CHANNELS}
                      onClick={() => setExtractor(prev => (prev.kind === "key_value" ? addExtractorMapping(prev) : prev))}
                    >
                      {t("plotter.addMapping")}
                    </GlassButton>
                  </fieldset>
                )}
              </>
            )}

            {extractor.kind === "csv" && (
              <>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.csvDelimiter")}</span>
                  <input
                    type="text"
                    className="liquid-glass-input"
                    value={extractor.delimiter}
                    disabled={running}
                    onChange={event => setExtractor({ ...extractor, delimiter: event.target.value })}
                  />
                </label>
                <fieldset className={styles.mappingList} disabled={running}>
                  {extractor.columns.map((column, index) => (
                    <MappingCard
                      key={index}
                      title={t("plotter.mappingN", { count: index + 1 })}
                      removeLabel={t("plotter.removeMapping", { count: index + 1 })}
                      canRemove={extractor.columns.length > 1}
                      onRemove={() => setExtractor(prev => (prev.kind === "csv" ? removeExtractorMapping(prev, index) : prev))}
                    >
                      <MappingField label={t("plotter.columnIndex")}>
                        <NumericField
                          integer
                          className="liquid-glass-input"
                          value={column.index}
                          onValueChange={value => updateCsvColumn(index, { index: value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.channelName")}>
                        <input
                          type="text"
                          className="liquid-glass-input"
                          value={column.name}
                          onChange={event => updateCsvColumn(index, { name: event.target.value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.scale")}>
                        <NumericField
                          className="liquid-glass-input"
                          value={column.scale}
                          onValueChange={value => updateCsvColumn(index, { scale: value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.offset")}>
                        <NumericField
                          className="liquid-glass-input"
                          value={column.offset}
                          onValueChange={value => updateCsvColumn(index, { offset: value })}
                        />
                      </MappingField>
                    </MappingCard>
                  ))}
                  <GlassButton
                    size="sm"
                    variant="ghost"
                    data-testid="plotter-add-mapping"
                    disabled={running || extractor.columns.length >= MAX_SIGNAL_CHANNELS}
                    onClick={() => setExtractor(prev => (prev.kind === "csv" ? addExtractorMapping(prev) : prev))}
                  >
                    {t("plotter.addMapping")}
                  </GlassButton>
                </fieldset>
              </>
            )}

            {extractor.kind === "json" && (
              <fieldset className={styles.mappingList} disabled={running}>
                {extractor.fields.map((field, index) => (
                  <MappingCard
                    key={index}
                    title={t("plotter.mappingN", { count: index + 1 })}
                    removeLabel={t("plotter.removeMapping", { count: index + 1 })}
                    canRemove={extractor.fields.length > 1}
                    onRemove={() => setExtractor(prev => (prev.kind === "json" ? removeExtractorMapping(prev, index) : prev))}
                  >
                    <MappingField label={t("plotter.jsonPath")}>
                      <input
                        type="text"
                        className="liquid-glass-input"
                        value={field.path}
                        onChange={event => updateJsonField(index, { path: event.target.value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.channelName")}>
                      <input
                        type="text"
                        className="liquid-glass-input"
                        value={field.name}
                        onChange={event => updateJsonField(index, { name: event.target.value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.scale")}>
                      <NumericField
                        className="liquid-glass-input"
                        value={field.scale}
                        onValueChange={value => updateJsonField(index, { scale: value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.offset")}>
                      <NumericField
                        className="liquid-glass-input"
                        value={field.offset}
                        onValueChange={value => updateJsonField(index, { offset: value })}
                      />
                    </MappingField>
                  </MappingCard>
                ))}
                <GlassButton
                  size="sm"
                  variant="ghost"
                  data-testid="plotter-add-mapping"
                  disabled={running || extractor.fields.length >= MAX_SIGNAL_CHANNELS}
                  onClick={() => setExtractor(prev => (prev.kind === "json" ? addExtractorMapping(prev) : prev))}
                >
                  {t("plotter.addMapping")}
                </GlassButton>
              </fieldset>
            )}

            {extractor.kind === "regex" && (
              <>
                <label className={styles.fieldRow}>
                  <span>{t("plotter.regexPattern")}</span>
                  <input
                    type="text"
                    className="liquid-glass-input"
                    value={extractor.pattern}
                    disabled={running}
                    onChange={event => setExtractor({ ...extractor, pattern: event.target.value })}
                  />
                </label>
                <fieldset className={styles.mappingList} disabled={running}>
                  {extractor.channels.map((channel, index) => (
                    <MappingCard
                      key={index}
                      title={t("plotter.mappingN", { count: index + 1 })}
                      removeLabel={t("plotter.removeMapping", { count: index + 1 })}
                      canRemove={extractor.channels.length > 1}
                      onRemove={() => setExtractor(prev => (prev.kind === "regex" ? removeExtractorMapping(prev, index) : prev))}
                    >
                      <MappingField label={t("plotter.captureGroup")}>
                        <NumericField
                          integer
                          className="liquid-glass-input"
                          value={channel.group}
                          onValueChange={value => updateRegexChannel(index, { group: value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.channelName")}>
                        <input
                          type="text"
                          className="liquid-glass-input"
                          value={channel.name}
                          onChange={event => updateRegexChannel(index, { name: event.target.value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.scale")}>
                        <NumericField
                          className="liquid-glass-input"
                          value={channel.scale}
                          onValueChange={value => updateRegexChannel(index, { scale: value })}
                        />
                      </MappingField>
                      <MappingField label={t("plotter.offset")}>
                        <NumericField
                          className="liquid-glass-input"
                          value={channel.offset}
                          onValueChange={value => updateRegexChannel(index, { offset: value })}
                        />
                      </MappingField>
                    </MappingCard>
                  ))}
                  <GlassButton
                    size="sm"
                    variant="ghost"
                    data-testid="plotter-add-mapping"
                    disabled={running || extractor.channels.length >= MAX_SIGNAL_CHANNELS}
                    onClick={() => setExtractor(prev => (prev.kind === "regex" ? addExtractorMapping(prev) : prev))}
                  >
                    {t("plotter.addMapping")}
                  </GlassButton>
                </fieldset>
              </>
            )}

            {extractor.kind === "binary_offset" && (
              <fieldset className={styles.mappingList} disabled={running}>
                {extractor.fields.map((field, index) => (
                  <MappingCard
                    key={index}
                    title={t("plotter.mappingN", { count: index + 1 })}
                    removeLabel={t("plotter.removeMapping", { count: index + 1 })}
                    canRemove={extractor.fields.length > 1}
                    onRemove={() => setExtractor(prev => (prev.kind === "binary_offset" ? removeExtractorMapping(prev, index) : prev))}
                  >
                    <MappingField label={t("plotter.byteOffset")}>
                      <NumericField
                        integer
                        className="liquid-glass-input"
                        value={field.offset}
                        onValueChange={value => updateBinaryField(index, { offset: value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.dataType")}>
                      <select
                        className="liquid-glass-input liquid-glass-select"
                        value={field.dataType}
                        onChange={event => updateBinaryField(index, { dataType: event.target.value as BinaryDataType })}
                      >
                        {BINARY_DATA_TYPES.map(dataType => (
                          <option key={dataType} value={dataType}>{dataType.toUpperCase()}</option>
                        ))}
                      </select>
                    </MappingField>
                    <MappingField label={t("plotter.byteOrder")}>
                      <select
                        className="liquid-glass-input liquid-glass-select"
                        value={field.endian}
                        onChange={event => updateBinaryField(index, { endian: event.target.value as BinaryEndian })}
                      >
                        {BINARY_ENDIANS.map(endian => (
                          <option key={endian} value={endian}>
                            {endian === "little" ? t("plotter.littleEndian") : t("plotter.bigEndian")}
                          </option>
                        ))}
                      </select>
                    </MappingField>
                    <MappingField label={t("plotter.channelName")}>
                      <input
                        type="text"
                        className="liquid-glass-input"
                        value={field.name}
                        onChange={event => updateBinaryField(index, { name: event.target.value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.scale")}>
                      <NumericField
                        className="liquid-glass-input"
                        value={field.scale}
                        onValueChange={value => updateBinaryField(index, { scale: value })}
                      />
                    </MappingField>
                    <MappingField label={t("plotter.offset")}>
                      <NumericField
                        className="liquid-glass-input"
                        value={field.offsetValue}
                        onValueChange={value => updateBinaryField(index, { offsetValue: value })}
                      />
                    </MappingField>
                  </MappingCard>
                ))}
                <GlassButton
                  size="sm"
                  variant="ghost"
                  data-testid="plotter-add-mapping"
                  disabled={running || extractor.fields.length >= MAX_SIGNAL_CHANNELS}
                  onClick={() => setExtractor(prev => (prev.kind === "binary_offset" ? addExtractorMapping(prev) : prev))}
                >
                  {t("plotter.addMapping")}
                </GlassButton>
              </fieldset>
            )}

            {validationErrors.length > 0 && (
              <div className={styles.validationBox} role="alert" data-testid="plotter-validation-errors">
                <strong>{t("plotter.validationTitle")}</strong>
                <ul>
                  {validationErrors.map(code => (
                    <li key={code}>{t(`plotter.validation.${code}`, { defaultValue: code })}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className={styles.saveRow}>
              <input
                type="text"
                data-testid="plotter-save-name"
                className={`${styles.saveInput} liquid-glass-input`}
                placeholder={t("plotter.saveProfilePlaceholder")}
                aria-label={t("plotter.saveProfilePlaceholder")}
                value={customName}
                onChange={event => setCustomName(event.target.value)}
              />
              <GlassButton
                size="sm"
                variant="secondary"
                disabled={!customName.trim() || validationErrors.length > 0}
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
