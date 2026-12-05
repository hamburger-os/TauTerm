import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useScriptRun } from "./useScriptRun";
import { useSession } from "../../context/SessionContext";
import { useToast } from "../../context/ToastContext";
import { usePointerDragReorder } from "../../hooks/usePointerDragReorder";
import ConfirmDialog from "../common/ConfirmDialog";
import Icon from "../common/Icon";
import AutoReplyRuleEditor from "./AutoReplyRuleEditor";
import { useSendBar } from "./SendBarContext";
import type { AutoReplyRule, AutoReplyConfig, MatchStrategy, ReplyFraming, ScriptRecord } from "./types";
import { AssetOptions, REPLY_EXAMPLES, useBuiltinExample } from "./examples";
import MatchTester from "./MatchTester";
import { ASSET_KEYS, clearAsset, persistAsset, saveAssetChanges } from "./assetStore";
import { parseAutoReplyConfig, uniqueAssetName } from "./assetValidation";
import styles from "./AutoReplyPanel.module.css";

interface AutoReplyPanelProps {
  sessionId: string;
  isActive: boolean;
  onRunningChange?: (running: boolean) => void;
}

const MATCH_MODE_KEY: Record<string, string> = {
  contains: "matchContains",
  equals: "matchEquals",
  starts_with: "matchStartsWith",
  regex: "matchRegex",
  lua_pattern: "matchLuaPattern",
};

function makeId(): string {
  return crypto.randomUUID();
}

function defaultConfig(name: string): AutoReplyConfig {
  return { id: makeId(), name, framing: "line", matchStrategy: "all", rules: [] };
}

export default function AutoReplyPanel({ sessionId, isActive, onRunningChange }: AutoReplyPanelProps) {
  const { t } = useTranslation();
  const { isSessionConnected } = useSession();
  const { showToast } = useToast();
  const isConnected = isSessionConnected(sessionId);

  const { state: sendBarState, dispatch, assetsReady } = useSendBar();
  const { configs, activeConfigId, isRunning } = sendBarState.autoReply;
  const { scripts } = sendBarState.script;
  const scriptLogs = sendBarState.scriptLogs;

  const [editor, setEditor] = useState<{ base: AutoReplyConfig; rule: AutoReplyRule } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [configDeleteConfirm, setConfigDeleteConfirm] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [runningConfig, setRunningConfig] = useState<AutoReplyConfig | null>(null);
  const run = useScriptRun(sessionId, phase => {
    dispatch({ type: "SET_AUTO_REPLY_RUNNING", running: phase === "running" || phase === "stopping" });
    if (phase === "idle") setRunningConfig(null);
    onRunningChange?.(phase !== "idle");
  }, error => showToast("error", error));
  const isLoading = run.phase === "starting" || run.phase === "stopping";
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [importData, setImportData] = useState<AutoReplyConfig | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [logExpanded, setLogExpanded] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const runtimeLocked = isRunning || isLoading || !assetsReady;

  const builtin = useBuiltinExample(REPLY_EXAMPLES, activeConfigId, configs.length > 0);
  const personalConfig = configs.find(config => config.id === activeConfigId) ?? configs[0];
  const activeConfig = runningConfig ?? builtin ?? personalConfig;
  const canEdit = !runtimeLocked && Boolean(!builtin && personalConfig);
  const rules = activeConfig?.rules ?? [];
  const matchStrategy = activeConfig?.matchStrategy ?? "all";
  const deletingRule = useMemo(
    () => rules.find(rule => rule.id === deleteConfirmId) ?? null,
    [rules, deleteConfirmId],
  );

  useEffect(() => {
    if (runtimeLocked) return;
    const id = activeConfig?.id ?? "";
    if (id !== activeConfigId) {
      dispatch({ type: "SET_ACTIVE_AUTO_REPLY_CONFIG", id });
    }
  }, [activeConfigId, activeConfig, runtimeLocked, dispatch]);

  useEffect(() => {
    setConfigDeleteConfirm(false);
    setDeleteConfirmId(null);
  }, [activeConfigId]);

  useEffect(() => {
    const lastMsg = scriptLogs[scriptLogs.length - 1];
    if (lastMsg && (lastMsg.includes("失败") || lastMsg.includes("错误") || lastMsg.includes("Error"))) {
      if (isActive && isRunning) showToast("error", lastMsg);
    }
  }, [scriptLogs, isActive, isRunning, showToast]);

  const persist = useCallback((updated: AutoReplyConfig[]) => {
    return saveAssetChanges(ASSET_KEYS.autoReplyConfigs, configs, updated);
  }, [configs]);

  const persistActive = useCallback((name: string) => {
    dispatch({ type: "SET_ACTIVE_AUTO_REPLY_CONFIG", id: name });
    return name
      ? persistAsset(ASSET_KEYS.activeAutoReplyConfig, name)
      : clearAsset(ASSET_KEYS.activeAutoReplyConfig);
  }, [dispatch]);

  const persistRules = useCallback((updated: AutoReplyRule[]) => {
    if (!canEdit || !personalConfig) return Promise.resolve(false);
    const updatedConfigs = configs.map(config =>
      config.id === personalConfig.id ? { ...config, rules: updated } : config,
    );
    return persist(updatedConfigs);
  }, [canEdit, configs, personalConfig, persist]);

  const {
    isDragging,
    dropIndex,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = usePointerDragReorder(rules, persistRules, {
    itemSelector: `.${styles.ruleRow}`,
    draggingClass: styles.rowDragging,
    disabled: !canEdit,
    listRef,
  });

  // ── 配置管理 ──
  const handleSelectConfig = useCallback((name: string) => {
    if (!runtimeLocked) void persistActive(name);
  }, [runtimeLocked, persistActive]);

  const handleNewConfig = useCallback(() => {
    if (runtimeLocked) return;
    const existing = new Set(configs.map(config => config.name));
    let index = configs.length + 1;
    let name = t("sendBar.newConfigName", { n: index });
    while (existing.has(name)) {
      index += 1;
      name = t("sendBar.newConfigName", { n: index });
    }
    const config = defaultConfig(name);
    void persist([...configs, config]).then(saved => { if (saved) void persistActive(config.id); });
  }, [runtimeLocked, configs, persist, persistActive, t]);

  const handleRenameConfig = useCallback(() => {
    if (!canEdit || !activeConfig) return;
    setRenameValue(activeConfig.name);
    setRenameOpen(true);
  }, [canEdit, activeConfig]);

  const handleConfirmRename = useCallback(() => {
    if (!canEdit || !personalConfig) return;
    const newName = renameValue.trim();
    if (!newName || newName === activeConfig?.name) {
      setRenameOpen(false);
      return;
    }
    if (configs.some(config => config.name === newName)) {
      showToast("error", t("sendBar.nameExists", { defaultValue: "Name already exists" }));
      return;
    }
    const updated = configs.map(config =>
      config.id === personalConfig.id ? { ...config, name: newName } : config,
    );
    void persist(updated);
    setRenameOpen(false);
  }, [canEdit, renameValue, personalConfig, activeConfig, configs, persist, persistActive, showToast, t]);

  const handleCancelRename = useCallback(() => setRenameOpen(false), []);

  const handleDeleteConfig = useCallback(async () => {
    if (!canEdit || !personalConfig) return;
    const updated = configs.filter(config => config.id !== personalConfig.id);
    if (!await persist(updated)) return;
    void persistActive(updated[0]?.id || "");
    setConfigDeleteConfirm(false);
  }, [canEdit, personalConfig, configs, persist, persistActive]);

  // ── 规则管理 ──
  const handleAddRule = useCallback(() => {
    if (!canEdit || !personalConfig) return;
    const newRule: AutoReplyRule = {
      id: makeId(),
      label: undefined,
      triggerType: "data",
      timerIntervalMs: 1000,
      conditions: [{ pattern: "", mode: "contains", caseSensitive: false, negate: false }],
      conditionLogic: "and",
      actions: [],
      enabled: true,
      cooldownMs: 0,
    };
    setEditor({ base: personalConfig, rule: newRule });
  }, [canEdit, personalConfig]);

  const handleEditRule = useCallback((rule: AutoReplyRule) => {
    if (!canEdit || !personalConfig) return;
    setDeleteConfirmId(null);
    setEditor({ base: personalConfig, rule });
  }, [canEdit, personalConfig]);

  const handleSaveRule = useCallback(async (rule: AutoReplyRule) => {
    if (runtimeLocked || !editor) return;
    const { base } = editor;
    const exists = base.rules.some(existing => existing.id === rule.id);
    const rules = exists ? base.rules.map(existing => existing.id === rule.id ? rule : existing) : [...base.rules, rule];
    if (await saveAssetChanges(ASSET_KEYS.autoReplyConfigs, [base], [{ ...base, rules }])) setEditor(null);
  }, [runtimeLocked, editor]);

  const handleToggleRule = useCallback((ruleId: string) => {
    if (!canEdit) return;
    setDeleteConfirmId(null);
    persistRules(rules.map(rule =>
      rule.id === ruleId ? { ...rule, enabled: !rule.enabled } : rule,
    ));
  }, [canEdit, rules, persistRules]);

  const handleSelectAllRules = useCallback(() => {
    if (!canEdit) return;
    const allEnabled = rules.length > 0 && rules.every(rule => rule.enabled);
    persistRules(rules.map(rule => ({ ...rule, enabled: !allEnabled })));
  }, [canEdit, rules, persistRules]);

  const confirmDeleteRule = useCallback(() => {
    if (!canEdit || !deleteConfirmId) return;
    persistRules(rules.filter(rule => rule.id !== deleteConfirmId));
    setDeleteConfirmId(null);
  }, [canEdit, deleteConfirmId, rules, persistRules]);

  // ── 执行控制 ──
  function handleStart() {
    if (runtimeLocked || !isConnected || !activeConfig) return;
    setEditor(null);
    setRenameOpen(false);
    setImportOpen(false);
    setImportData(null);
    setDeleteConfirmId(null);
    setConfigDeleteConfirm(false);
    void run.start(() => {
      setRunningConfig(activeConfig);
      return invoke<string>("rules_to_script", {
        rules, name: activeConfig.name, matchStrategy, framing: activeConfig.framing,
      });
    });
  }

  const handleStop = run.stop;
  const runLabel = run.phase === "idle" && run.result ? {
    completed: "sendBar.runCompleted",
    failed: "sendBar.runFailed",
    cancelled: "sendBar.runCancelled",
    disconnected: "sendBar.disconnected",
  }[run.result] : undefined;

  // ── 转换为脚本 ──
  const handleConvertToScript = useCallback(async () => {
    if (runtimeLocked || !activeConfig) return;
    try {
      const code: string = await invoke("rules_to_script", {
        rules: rules.filter(rule => rule.enabled),
        name: activeConfig.name,
        matchStrategy,
        framing: activeConfig.framing,
      });
      const newScript: ScriptRecord = {
        id: crypto.randomUUID(),
        name: uniqueAssetName(activeConfig.name, scripts.map(script => script.name), t("sendBar.imported")),
        code,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const updatedScripts = [...scripts, newScript];
      if (!await saveAssetChanges(ASSET_KEYS.scripts, scripts, updatedScripts)) return;
      if (!await persistAsset(ASSET_KEYS.activeScriptId, newScript.id)) return;
      dispatch({ type: "OPEN_CONVERTED_SCRIPT", id: newScript.id });
    } catch (error) {
      console.error("Failed to convert to script:", error);
      showToast("error", `${t("sendBar.convertFailed")}: ${String(error)}`);
    }
  }, [runtimeLocked, rules, scripts, activeConfig, matchStrategy, dispatch, showToast, t]);

  // ── 导入/导出 ──
  const handleExport = useCallback(() => {
    if (runtimeLocked) return;
    const config = activeConfig;
    if (!config) return;
    const json = JSON.stringify(config, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${(config.name || "config").replace(/\s+/g, "_")}.tauterm-reply.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [runtimeLocked, activeConfig]);

  const handleImport = useCallback(() => {
    if (runtimeLocked) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    input.onchange = async event => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        setImportData(parseAutoReplyConfig(JSON.parse(await file.text())));
        setImportOpen(true);
      } catch (error) {
        showToast("error", `${t("sendBar.importFailed")}: ${String(error)}`);
      }
    };
    input.click();
  }, [runtimeLocked, showToast, t]);

  const handleImportOverwrite = useCallback(async () => {
    if (!canEdit || !importData || !personalConfig) return;
    const updated = configs.map(config =>
      config.id === personalConfig.id ? { ...importData, id: config.id, name: config.name } : config,
    );
    const saved = await persist(updated);
    if (!saved) return;
    setImportOpen(false);
    setImportData(null);
    if (saved) showToast("success", t("sendBar.importSuccess"));
  }, [canEdit, importData, personalConfig, configs, persist, dispatch, showToast, t]);

  const handleImportAppend = useCallback(async () => {
    if (runtimeLocked || !importData) return;
    const newName = uniqueAssetName(importData.name, configs.map(config => config.name), t("sendBar.imported"));
    const config = { ...importData, name: newName, id: makeId() };
    const updated = [...configs, config];
    const savedConfigs = await persist(updated);
    if (!savedConfigs) return;
    const savedActive = await persistActive(config.id);
    setImportOpen(false);
    setImportData(null);
    if (savedActive) showToast("success", t("sendBar.importSuccess"));
  }, [runtimeLocked, importData, configs, persist, persistActive, showToast, t]);

  async function copyExample(template: AutoReplyConfig) {
    if (runtimeLocked) return;
    const name = uniqueAssetName(template.name, configs.map(config => config.name), t("sendBar.imported"));
    const config = { ...template, name, id: makeId() };
    if (!await persist([...configs, config])) return;
    void persistActive(config.id);
  }

  const enabledCount = rules.filter(rule => rule.enabled).length;

  return (
    <div className={styles.panel} aria-busy={isLoading || undefined}>
      <div className={styles.toolbar}>
        <div className={styles.configActions}>
          <select
            className={`${styles.configSelect} liquid-glass-input liquid-glass-select`}
            value={activeConfig?.id ?? ""}
            data-testid="automation-reply-selection"
            onChange={event => handleSelectConfig(event.target.value)}
            disabled={runtimeLocked}
          >
            <AssetOptions examples={REPLY_EXAMPLES}>
              {configs.length > 0 && configs.map(config => (
                <option key={config.id} value={config.id}>{config.name}</option>
              ))}
            </AssetOptions>
          </select>
          <span className={styles.toolbarDivider} />
          <select
            className={`${styles.strategyDropdown} liquid-glass-input liquid-glass-select`}
            value={matchStrategy}
            onChange={event => {
              if (!canEdit || !personalConfig) return;
              const strategy = event.target.value as MatchStrategy;
              void persist(configs.map(config =>
                config.id === personalConfig.id ? { ...config, matchStrategy: strategy } : config,
              ));
            }}
            title={t("sendBar.matchStrategy")}
            disabled={!canEdit}
          >
            <option value="all">{t("sendBar.matchStrategyAll")}</option>
            <option value="first">{t("sendBar.matchStrategyFirst")}</option>
          </select>
          <span className={styles.toolbarDivider} />
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleNewConfig} title={t("sendBar.new")} disabled={runtimeLocked}>
            <Icon name="plus" size="sm" />
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleRenameConfig} title={t("sendBar.rename")} disabled={!canEdit}>
            <Icon name="edit" size="sm" />
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={() => setConfigDeleteConfirm(true)} disabled={!canEdit} title={t("sendBar.delete")}>
            <Icon name="trash" size="sm" />
          </button>
        </div>
        <div className={styles.toolbarActions}>
          {builtin && <button data-testid="automation-reply-copy-example" className={styles.toolBtn + " liquid-glass-button"}
            onClick={() => void copyExample(builtin)} disabled={runtimeLocked}>{t("sendBar.copyExample")}</button>}
          <select className={styles.strategyDropdown + " liquid-glass-input liquid-glass-select"}
            aria-label={t("sendBar.replyFraming")} value={activeConfig?.framing ?? "line"}
            disabled={!canEdit}
            onChange={event => {
              if (!canEdit || !personalConfig) return;
              const framing = event.target.value as ReplyFraming;
              void persist(configs.map(config => config.id === personalConfig.id ? { ...config, framing } : config));
            }}>
            <option value="line">{t("sendBar.replyFramingLine")}</option>
            <option value="chunk">{t("sendBar.replyFramingChunk")}</option>
          </select>
          <button data-testid="automation-reply-preview" className={styles.toolBtn + " liquid-glass-button"} onClick={() => setPreviewOpen(true)}
            disabled={runtimeLocked || enabledCount === 0}>{t("sendBar.previewRules")}</button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleExport} disabled={runtimeLocked || !activeConfig} title={t("sendBar.exportConfig")}>
            {t("sendBar.exportConfig")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleImport} title={t("sendBar.importConfig")} disabled={runtimeLocked}>
            {t("sendBar.importConfig")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleAddRule} disabled={!canEdit}>
            + {t("sendBar.addRule")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={() => { void handleConvertToScript(); }} disabled={runtimeLocked || enabledCount === 0}>
            {t("sendBar.convertToScript")}
          </button>
        </div>
      </div>

      {!activeConfig ? (
        <div className={styles.ruleList}>
          <div className={styles.empty}>{t("sendBar.noConfigs")}</div>
        </div>
      ) : (
        <div ref={listRef} data-testid="automation-auto-reply-list" className={`${styles.ruleList} ${isDragging ? styles.listDragging : ""}`}>
          {rules.length === 0 && <div className={styles.empty}>{t("sendBar.noRules")}</div>}
          {rules.map((rule, index) => {
            const seqSummary = rule.actions.map(action => action.data).filter(Boolean).join(" › ");
            const conditionSummary = rule.conditions.length > 0
              ? rule.conditions.map(condition => condition.pattern).join(rule.conditionLogic === "or" ? " | " : " & ")
              : "(empty)";
            return (
              <Fragment key={rule.id}>
                {isDragging && dropIndex === index && <div className={styles.dropIndicator} />}
                <div className={`${styles.ruleRow} ${rule.enabled ? styles.rowEnabled : ""}`}>
                  <span
                    className={styles.dragHandle}
                    title={t("commandPanel.dragToReorder")}
                    onPointerDown={event => handlePointerDown(event, index)}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerCancel}
                    style={{ touchAction: "none" }}
                  >
                    <Icon name="drag-handle" size={16} />
                  </span>
                  <label className={styles.checkLabel}>
                    <input
                      type="checkbox"

                      checked={rule.enabled}
                      onChange={() => handleToggleRule(rule.id)}
                      disabled={!canEdit}
                    />

                  </label>
                  <code className={styles.rulePatternText} title={rule.triggerType === "timer" ? `Timer ${rule.timerIntervalMs}ms` : conditionSummary}>
                    {rule.triggerType === "timer"
                      ? <><Icon name="stopwatch" size="xs" /> {rule.timerIntervalMs}ms</>
                      : rule.conditions.length > 0
                        ? rule.conditions.map(condition => (condition.negate ? "!" : "") + (condition.pattern || "(empty)")).join(rule.conditionLogic === "or" ? " | " : " & ")
                        : "(empty)"}
                  </code>
                  {rule.triggerType !== "timer" && rule.conditions.length > 0 && (
                    <span className={styles.matchModeBadge}>
                      {rule.conditions.length > 1
                        ? (rule.conditionLogic === "or" ? "OR" : "AND")
                        : t("sendBar." + (MATCH_MODE_KEY[rule.conditions[0].mode] || "matchContains"))}
                      {rule.conditions.length === 1 && rule.conditions[0].caseSensitive && <span className={styles.caseSensitiveMark}>Aa</span>}
                    </span>
                  )}
                  {rule.conditions.some(condition => condition.matchFormat === "hex") && (
                    <span className={styles.ruleBadge} title={t("sendBar.matchFormatHex")}>HEX</span>
                  )}
                  {rule.triggerType === "timer" && (
                    <span className={`${styles.ruleBadge} ${styles.ruleBadgeIcon}`} title={t("sendBar.triggerTypeTimer")}>
                      <Icon name="stopwatch" size="xs" />
                    </span>
                  )}
                  {rule.triggerType !== "timer" && rule.conditions.length === 1 && rule.conditions[0].mode === "regex" && (
                    <span className={styles.ruleBadge} title={t("sendBar.matchRegex")}>.*</span>
                  )}
                  {rule.actions.some(action => action.data.includes("{{")) && (
                    <span className={`${styles.ruleBadge} ${styles.ruleBadgeIcon}`} title="Macros">
                      <Icon name="code" size="xs" />
                    </span>
                  )}
                  {rule.actions.length > 0 && (
                    <span className={`${styles.ruleBadge} ${styles.ruleBadgeIcon}`} title={t("sendBar.sequenceSummary", { count: rule.actions.length })}>
                      <Icon name="steps" size="xs" />
                      {rule.actions.length}
                    </span>
                  )}
                  {rule.cooldownMs > 0 && (
                    <span className={`${styles.ruleBadge} ${styles.ruleBadgeIcon}`} title={`${t("sendBar.cooldownMs")}: ${rule.cooldownMs}ms`}>
                      <Icon name="stopwatch" size="xs" />
                    </span>
                  )}
                  <code className={styles.ruleReplyText} title={seqSummary || t("sendBar.sequenceSummary", { count: rule.actions.length })}>
                    {seqSummary || t("sendBar.sequenceSummary", { count: rule.actions.length })}
                  </code>
                  <div className={styles.ruleSpacer} />
                  <span className={styles.ruleLabelText}>{rule.label?.trim() || ""}</span>
                  <button className={`${styles.editBtn} liquid-glass-button`} onClick={() => handleEditRule(rule)} title={t("sendBar.edit")} disabled={!canEdit}>
                    <Icon name="edit" size="sm" />
                  </button>
                  <button className={`${styles.deleteBtn} liquid-glass-button`} onClick={() => setDeleteConfirmId(rule.id)} title={t("sendBar.delete")} disabled={!canEdit}>
                    <Icon name="trash" size="sm" />
                  </button>
                </div>
              </Fragment>
            );
          })}
          {isDragging && dropIndex === rules.length && rules.length > 0 && <div className={styles.dropIndicator} />}
        </div>
      )}

      <div className={`${styles.logPanel} ${logExpanded ? "" : styles.logPanelCollapsed}`}>
        <div className={styles.logPanelHeader} onClick={() => setLogExpanded(!logExpanded)}>
          <span className={styles.logPanelTitle}>
            {t("sendBar.scriptOutput")}
            {scriptLogs.length > 0 && ` (${scriptLogs.length})`}
          </span>
          <div className={styles.logPanelActions}>
            {scriptLogs.length > 0 && (
              <button
                className={`${styles.logClearBtn} liquid-glass-button`}
                onClick={event => { event.stopPropagation(); dispatch({ type: "CLEAR_SCRIPT_LOGS" }); }}
                title={t("sendBar.clearOutput")}
              >
                <Icon name="trash" size="xs" />
              </button>
            )}
            <Icon name={logExpanded ? "chevron-down" : "chevron-right"} size="sm" />
          </div>
        </div>
        {logExpanded && (
          <div className={styles.logPanelContent}>
            {scriptLogs.length === 0 && <div className={styles.logPanelEmpty}>{t("sendBar.noOutput")}</div>}
            {scriptLogs.map((message, index) => (
              <div key={index} className={styles.logPanelLine}>{message}</div>
            ))}
          </div>
        )}
      </div>

      <div className={styles.controls}>
        <span className={styles.status} role="status">
          <Icon name={isRunning ? "status-connected" : "status-idle"} size={10} />
          {runLabel ? t(runLabel) : isRunning
            ? `${t("sendBar.running")} · ${enabledCount} ${t("sendBar.rulesActive")}`
            : enabledCount > 0
              ? `${enabledCount} ${t("sendBar.rulesEnabled")}`
              : t("sendBar.idle")}
        </span>
        <label className={styles.controlLabel}>
          <input
            type="checkbox"

            checked={rules.length > 0 && rules.every(rule => rule.enabled)}
            onChange={handleSelectAllRules}
            disabled={!canEdit || rules.length === 0}
          />

          <span>{t("commandPanel.selectAll")}</span>
        </label>
        <div className={styles.controlBtns}>
          {run.phase === "idle" ? (
            <button data-testid="automation-reply-start" className={`${styles.startBtn} liquid-primary-button`} onClick={handleStart} disabled={runtimeLocked || !isConnected || enabledCount === 0}>
              <Icon name="play" size="xs" /> {t("commandPanel.start")}
            </button>
          ) : (
            <button data-testid="automation-reply-stop" data-phase={run.phase} className={`${styles.startBtn} liquid-glass-danger-button`} onClick={() => { void handleStop(); }} disabled={run.phase === "stopping"}>
              <Icon name="stop" size="xs" /> {t("commandPanel.stopExecution")}
            </button>
          )}
        </div>
      </div>

      {previewOpen && activeConfig && <MatchTester config={activeConfig} onClose={() => setPreviewOpen(false)} />}

      {editor && !runtimeLocked && (
        <AutoReplyRuleEditor
          rule={editor.rule}
          onSave={handleSaveRule}
          onCancel={() => setEditor(null)}
        />
      )}

      {renameOpen && !runtimeLocked && createPortal(
        <div className={`${styles.modalOverlay} glass-overlay`} onClick={handleCancelRename}>
          <div className={`${styles.renameModal} liquid-glass`} onClick={event => event.stopPropagation()}>
            <h3 className={styles.renameTitle}>{t("sendBar.renameTitle")}</h3>
            <input
              className={`${styles.renameInput} liquid-glass-input`}
              type="text"
              value={renameValue}
              onChange={event => setRenameValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter") handleConfirmRename();
                else if (event.key === "Escape") handleCancelRename();
              }}
              placeholder={t("sendBar.renamePlaceholder")}
              autoFocus
            />
            <div className={styles.renameBtns}>
              <button className={`${styles.renameCancelBtn} liquid-glass-button`} onClick={handleCancelRename}>
                {t("sendBar.cancel")}
              </button>
              <button className={`${styles.renameSaveBtn} liquid-primary-button`} onClick={handleConfirmRename} disabled={!renameValue.trim()}>
                {t("sendBar.save")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {importOpen && importData && !runtimeLocked && createPortal(
        <div className={`${styles.modalOverlay} glass-overlay`} onClick={() => { setImportOpen(false); setImportData(null); }}>
          <div className={`${styles.renameModal} liquid-glass`} onClick={event => event.stopPropagation()}>
            <h3 className={styles.renameTitle}>{t("sendBar.importConfirmTitle")}</h3>
            <p className={styles.importInfo}>
              {t("sendBar.importName")}: {importData.name}<br />
              {t("sendBar.importRules")}: {importData.rules.length}
            </p>
            <div className={styles.renameBtns}>
              <button className={`${styles.renameCancelBtn} liquid-glass-button`} onClick={() => { setImportOpen(false); setImportData(null); }}>
                {t("sendBar.cancel")}
              </button>
              <button className={`${styles.renameSaveBtn} liquid-glass-button`} onClick={() => { void handleImportAppend(); }}>
                {t("sendBar.importAppend")}
              </button>
              <button className={`${styles.renameSaveBtn} liquid-primary-button`} onClick={() => { void handleImportOverwrite(); }} disabled={!canEdit}>
                {t("sendBar.importOverwrite")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      <ConfirmDialog
        open={configDeleteConfirm && !runtimeLocked}
        title={t("sendBar.confirmDeleteHint")}
        message={activeConfig?.name}
        intent="danger"
        size="compact"
        onConfirm={handleDeleteConfig}
        onCancel={() => setConfigDeleteConfirm(false)}
      />
      <ConfirmDialog
        open={deleteConfirmId !== null && !runtimeLocked}
        title={t("commandPanel.confirmDelete")}
        message={deletingRule?.label?.trim() || (deletingRule?.triggerType === "timer" ? `${deletingRule.timerIntervalMs}ms` : deletingRule?.conditions[0]?.pattern)}
        intent="danger"
        size="compact"
        onConfirm={confirmDeleteRule}
        onCancel={() => setDeleteConfirmId(null)}
      />
    </div>
  );
}
