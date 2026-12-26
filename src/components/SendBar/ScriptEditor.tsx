import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useScriptRun } from "./useScriptRun";
import { useSession } from "../../context/SessionContext";
import { useUnsavedDraft } from "../../context/UnsavedDraftContext";
import { useToast } from "../../context/ToastContext";
import { appErrorDetail, formatAppError, toAppError } from "../../utils/appError";
import ConfirmDialog from "../common/ConfirmDialog";
import SendBarModal from "./SendBarModal";
import Icon from "../common/Icon";
import LuaHelpModal from "./LuaHelpModal";
import { useSendBar } from "./SendBarContext";
import type { ScriptRecord } from "./types";
import { AssetOptions, SCRIPT_EXAMPLES, useBuiltinExample } from "./examples";
import { ASSET_KEYS, saveAssetChanges } from "./assetStore";
import { parseImportedJson, parseScriptImport, uniqueAssetName, type ScriptImport } from "./assetValidation";
import styles from "./ScriptEditor.module.css";

interface ScriptEditorProps {
  sessionId: string;
  isActive: boolean;
  onRunningChange?: (running: boolean) => void;
}

function makeId(): string {
  return crypto.randomUUID();
}

function defaultScript(name: string): ScriptRecord {
  const now = Date.now();
  return {
    id: makeId(),
    name,
    code: `-- ${name}\n-- Write your Lua script here\n\non_data("ping", function(data)\n    log("Received: " .. data)\n    sleep(10)\n    send("pong\\r\\n")\nend)\n`,
    createdAt: now,
    updatedAt: now,
  };
}

export default function ScriptEditor({ sessionId, isActive, onRunningChange }: ScriptEditorProps) {
  const { t } = useTranslation();
  const { state: sessions, isSessionConnected } = useSession();
  const { showToast } = useToast();
  const isConnected = isSessionConnected(sessionId);

  const { state: sendBarState, dispatch, assetsReady } = useSendBar();
  const { scripts, activeScriptId: selectedScriptId, drafts, isRunning } = sendBarState.script;
  const scriptLogs = sendBarState.scriptLogs;

  const [syntax, setSyntax] = useState<{ code: string; issue: string | null; line: number } | null>(null);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const [scriptDeleteConfirm, setScriptDeleteConfirm] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importData, setImportData] = useState<ScriptImport | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const run = useScriptRun(sessionId, phase => {
    dispatch({ type: "SET_SCRIPT_RUNNING", running: phase === "running" || phase === "stopping" });
    onRunningChange?.(phase !== "idle");
  }, error => {
    const localized = formatAppError(error);
    const detail = appErrorDetail(error);
    // The output panel is a diagnostic log: keep the localized sentence and append the technical
    // Lua detail (for example the syntax-error location) rather than dropping it from the log.
    dispatch({
      type: "APPEND_SCRIPT_LOG",
      message: detail && detail !== localized ? `${localized}: ${detail}` : localized,
    });
    setOutputExpanded(true);
  });
  const isTransitioning = run.phase === "starting" || run.phase === "stopping";
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  const runtimeLocked = isRunning || isTransitioning || !assetsReady;

  const storedDraft = selectedScriptId ? drafts[selectedScriptId] : undefined;
  const builtin = useBuiltinExample(SCRIPT_EXAMPLES, selectedScriptId, scripts.length > 0 || Boolean(storedDraft));
  const activeScript = builtin || (storedDraft && !scripts.some(script => script.id === selectedScriptId))
    ? undefined
    : scripts.find(script => script.id === selectedScriptId) ?? scripts[0];
  const activeScriptId = activeScript?.id ?? (storedDraft ? selectedScriptId : null);
  const draft = activeScriptId ? drafts[activeScriptId] : undefined;
  const displayedScript = builtin ?? activeScript ?? draft?.base;
  const code = draft?.code ?? displayedScript?.code ?? "";
  const readOnly = runtimeLocked || Boolean(builtin);
  const isDirty = Boolean(draft);
  const hasConflict = Boolean(draft && draft.base !== activeScript);
  const errorLine = syntax?.code === code ? syntax.line : 0;

  useEffect(() => {
    if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
  }, [scriptLogs]);

  const persistScripts = useCallback((updated: ScriptRecord[]) => {
    return saveAssetChanges(ASSET_KEYS.scripts, scripts, updated);
  }, [scripts]);

  // Active selection is session-local.
  const selectScript = useCallback((id: string | null) => {
    dispatch({ type: "SET_ACTIVE_SCRIPT", id });
  }, [dispatch]);

  // ── 脚本管理 ──
  const handleSelectScript = useCallback((id: string) => {
    if (runtimeLocked) return;
    selectScript(id);
  }, [runtimeLocked, selectScript]);

  const handleNewScript = useCallback(async () => {
    if (runtimeLocked) return;
    const names = new Set(scripts.map(script => script.name));
    let index = scripts.length + 1;
    let name = t("sendBar.newScriptName", { n: index });
    while (names.has(name)) {
      index += 1;
      name = t("sendBar.newScriptName", { n: index });
    }

    const script = defaultScript(name);
    if (await persistScripts([...scripts, script])) selectScript(script.id);
  }, [runtimeLocked, scripts, persistScripts, selectScript, dispatch, t]);

  const handleRenameScript = useCallback(() => {
    if (runtimeLocked || !activeScript) return;
    setRenameValue(activeScript?.name || "");
    setRenameOpen(true);
  }, [runtimeLocked, activeScriptId, activeScript]);

  const handleConfirmRename = useCallback(async () => {
    if (runtimeLocked || !activeScript) return;
    const newName = renameValue.trim();
    if (!newName || newName === activeScript.name) {
      setRenameOpen(false);
      return;
    }
    if (scripts.some(script => script.id !== activeScriptId && script.name === newName)) {
      showToast("error", t("sendBar.nameExists", { defaultValue: "Name already exists" }));
      return;
    }

    const base = { ...activeScript, name: newName, updatedAt: Date.now() };
    const updated = scripts.map(script => script.id === base.id ? base : script);
    if (!await persistScripts(updated)) return;
    dispatch({ type: "SCRIPT_DRAFT_SAVED", previous: activeScript, base });
    setRenameOpen(false);
  }, [runtimeLocked, renameValue, activeScript, activeScriptId, scripts, persistScripts, dispatch, showToast, t]);

  const handleCancelRename = useCallback(() => setRenameOpen(false), []);

  const handleDeleteScript = useCallback(async () => {
    if (runtimeLocked || !activeScriptId) return;
    const updated = scripts.filter(script => script.id !== activeScriptId);
    if (!await persistScripts(updated)) return;
    dispatch({ type: "CLEAR_SCRIPT_DRAFT", id: activeScriptId });
    selectScript(updated[0]?.id ?? null);
    setScriptDeleteConfirm(false);
  }, [runtimeLocked, activeScriptId, scripts, persistScripts, selectScript, dispatch]);

  useUnsavedDraft(
    `script-draft:${sessionId}:${activeScriptId ?? "none"}`,
    Boolean(draft),
    draft?.base.name ?? activeScript?.name ?? t("sendBar.scriptMode"),
  );

  useEffect(() => {
    setScriptDeleteConfirm(false);
  }, [activeScriptId]);

  // ── 代码编辑 ──
  const handleCodeChange = useCallback((newCode: string) => {
    const base = draft?.base ?? activeScript;
    if (runtimeLocked || !activeScriptId || !base) return;
    if (newCode === activeScript?.code) {
      dispatch({ type: "CLEAR_SCRIPT_DRAFT", id: activeScriptId });
    } else {
      dispatch({ type: "SET_SCRIPT_DRAFT", id: activeScriptId, code: newCode, base });
    }
  }, [runtimeLocked, activeScriptId, activeScript, draft, dispatch]);

  const handleSave = useCallback(async () => {
    if (runtimeLocked || !activeScriptId || !draft || hasConflict) return;
    const base = { ...draft.base, code, updatedAt: Date.now() };
    const updated = scripts.map(script => script.id === activeScriptId ? base : script);
    if (await persistScripts(updated)) dispatch({ type: "SCRIPT_DRAFT_SAVED", previous: draft.base, base });
  }, [runtimeLocked, activeScriptId, code, scripts, persistScripts, draft, hasConflict, dispatch]);

  async function saveCopy() {
    if (!draft || !activeScriptId || runtimeLocked) return;
    const name = uniqueAssetName(draft.base.name, scripts.map(script => script.name), t("sendBar.imported"));
    const script = { ...defaultScript(name), code };
    if (!await persistScripts([...scripts, script])) return;
    dispatch({ type: "SCRIPT_DRAFT_COPIED", previous: draft.base, copy: script });
    selectScript(script.id);
  }

  async function checkSyntax() {
    try {
      await invoke("check_lua_syntax", { code });
      setSyntax({ code, issue: null, line: 0 });
    } catch (error) {
      // The user-visible issue is the localized AppError sentence. The failing line is a technical
      // hint for the gutter only: prefer the structured `line` param, fall back to `detail`.
      const envelope = toAppError(error);
      const lineParam = Number(envelope.params?.line ?? 0);
      const detailLine = Number(appErrorDetail(error)?.match(/:(\d+):/)?.[1] ?? 0);
      setSyntax({
        code,
        issue: formatAppError(error),
        line: Number.isFinite(lineParam) && lineParam > 0 ? lineParam : detailLine,
      });
    }
  }

  useEffect(() => {
    if (!isActive || runtimeLocked || sessions.activeTabId !== sessionId) return;
    const handler = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [handleSave, isActive, runtimeLocked, sessions.activeTabId, sessionId]);

  // ── 执行控制 ──
  function handleStart() {
    if (runtimeLocked || !isConnected || !code.trim()) return;
    setRenameOpen(false);
    setImportOpen(false);
    setImportData(null);
    setScriptDeleteConfirm(false);
    setOutputExpanded(true);
    void run.start(() => code);
  }

  const handleStop = run.stop;
  const runLabel = run.phase === "idle" && run.result ? {
    completed: "sendBar.runCompleted",
    failed: "sendBar.runFailed",
    cancelled: "sendBar.runCancelled",
    disconnected: "sendBar.disconnected",
  }[run.result] : undefined;

  // ── 导入/导出 ──
  const handleExportJSON = useCallback(() => {
    if (runtimeLocked) return;
    const script = displayedScript;
    if (!script) return;
    const json = JSON.stringify({ ...script, code }, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${(script.name || "script").replace(/\s+/g, "_")}.tauterm-script.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [runtimeLocked, displayedScript, code]);

  const handleExportLua = useCallback(() => {
    if (runtimeLocked) return;
    const script = displayedScript;
    if (!script) return;
    const blob = new Blob([code], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${(script.name || "script").replace(/\s+/g, "_")}.lua`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [runtimeLocked, displayedScript, code]);

  async function copyExample(template: ScriptRecord) {
    if (runtimeLocked) return;
    const name = uniqueAssetName(template.name, scripts.map(script => script.name), t("sendBar.imported"));
    const script = { ...template, id: makeId(), name };
    if (!await persistScripts([...scripts, script])) return;
    selectScript(script.id);
  }

  const handleImport = useCallback(() => {
    if (runtimeLocked) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,.lua,.txt";
    input.onchange = async event => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const isJSON = file.name.toLowerCase().endsWith(".json") || text.trim().startsWith("{");
        if (isJSON) {
          setImportData(parseScriptImport(parseImportedJson(text)));
        } else {
          const name = file.name.replace(/\.(lua|txt)$/i, "").trim() || "Imported Script";
          setImportData({ name, code: text });
        }
        setImportOpen(true);
      } catch (error) {
        showToast("error", `${t("sendBar.importScriptFailed")}: ${formatAppError(error)}`);
      }
    };
    input.click();
  }, [runtimeLocked, showToast, t]);

  const handleImportOverwrite = useCallback(async () => {
    if (runtimeLocked || !importData || !activeScript || hasConflict || draft) return;
    const name = uniqueAssetName(
      importData.name,
      scripts.filter(script => script.id !== activeScriptId).map(script => script.name),
      t("sendBar.imported"),
    );
    const updated = scripts.map(script =>
      script.id === activeScriptId
        ? { ...script, name, code: importData.code, updatedAt: Date.now() }
        : script,
    );
    const saved = await persistScripts(updated);
    if (!saved) return;
    setImportOpen(false);
    setImportData(null);
    if (saved) showToast("success", t("sendBar.importScriptSuccess"));
  }, [runtimeLocked, importData, activeScript, activeScriptId, hasConflict, draft, scripts, persistScripts, showToast, t]);

  const handleImportAppend = useCallback(async () => {
    if (runtimeLocked || !importData) return;
    const now = Date.now();
    const newScript: ScriptRecord = {
      id: makeId(),
      name: uniqueAssetName(importData.name, scripts.map(script => script.name), t("sendBar.imported")),
      code: importData.code,
      createdAt: now,
      updatedAt: now,
    };
    const savedScripts = await persistScripts([...scripts, newScript]);
    if (!savedScripts) return;
    selectScript(newScript.id);
    setImportOpen(false);
    setImportData(null);
    showToast("success", t("sendBar.importScriptSuccess"));
  }, [runtimeLocked, importData, scripts, persistScripts, selectScript, dispatch, showToast, t]);

  const lineCount = code.split("\n").length;

  return (
    <div className={styles.panel} aria-busy={isTransitioning || undefined}>
      <div className={styles.toolbar}>
        <div className={styles.configActions}>
          <select
            className={`${styles.scriptSelect} liquid-glass-input liquid-glass-select`}
            value={displayedScript?.id ?? ""}
            data-testid="automation-script-selection"
            onChange={event => handleSelectScript(event.target.value)}
            disabled={runtimeLocked}
          >
            <AssetOptions examples={SCRIPT_EXAMPLES}>
              {Object.values(drafts).filter(item => !scripts.some(script => script.id === item.base.id)).map(item => (
                <option key={item.base.id} value={item.base.id}>{item.base.name} *</option>
              ))}
              {scripts.map(script => (
                <option key={script.id} value={script.id}>{script.name}</option>
              ))}
            </AssetOptions>
          </select>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleNewScript} title={t("sendBar.new")} disabled={runtimeLocked}>
            <Icon name="plus" size="sm" />
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleRenameScript} title={t("sendBar.rename")} disabled={runtimeLocked || !activeScript}>
            <Icon name="edit" size="sm" />
          </button>
          <button
            className={`${styles.toolBtn} liquid-glass-button`}
            onClick={() => setScriptDeleteConfirm(true)}
            disabled={runtimeLocked || !activeScriptId}
            title={t("sendBar.delete")}
          >
            <Icon name="trash" size="sm" />
          </button>
        </div>
        <div className={styles.toolbarActions}>
          {builtin && <button data-testid="automation-script-copy-example" className={styles.toolBtn + " liquid-glass-button"}
            onClick={() => void copyExample(builtin)} disabled={runtimeLocked}>{t("sendBar.copyExample")}</button>}
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={() => setHelpOpen(true)} title={t("sendBar.helpTitle")}>
            {t("sendBar.help")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleExportJSON} disabled={runtimeLocked || !displayedScript} title={t("sendBar.exportScriptJSON")}>
            {t("sendBar.exportScriptJSON")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleExportLua} disabled={runtimeLocked || !displayedScript} title={t("sendBar.exportScriptLua")}>
            {t("sendBar.exportScriptLua")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={handleImport} title={t("sendBar.importScript")} disabled={runtimeLocked}>
            {t("sendBar.importScript")}
          </button>
          <button className={styles.toolBtn + " liquid-glass-button"} onClick={() => void checkSyntax()}
            disabled={runtimeLocked || !code.trim()}>{t("sendBar.checkSyntax")}</button>
          {hasConflict && <button className={styles.toolBtn + " liquid-glass-button"} onClick={() => void saveCopy()}
            disabled={runtimeLocked}>{t("sendBar.saveDraftCopy")}</button>}
          <button className={`${styles.saveBtn} liquid-glass-button`} onClick={() => { void handleSave(); }} disabled={runtimeLocked || !isDirty || hasConflict} title={t("sendBar.save")}>
            {t("sendBar.save")}
          </button>
        </div>
      </div>

      {!displayedScript ? (
        <div className={styles.empty}>{t("sendBar.noScripts")}</div>
      ) : (
        <>
          <div className={styles.editorContainer}>
            <div className={styles.lineNumbers} ref={gutterRef} aria-hidden="true">
              {Array.from({ length: Math.max(lineCount, 1) }, (_, index) => (
                <span key={index} className={errorLine === index + 1 ? styles.errorLine : undefined}>{index + 1}</span>
              ))}
            </div>
            <textarea
              data-testid="automation-script-editor"
              ref={textareaRef}
              wrap="off"
              onScroll={event => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop; }}
              className={styles.editor}
              value={code}
              onChange={event => handleCodeChange(event.target.value)}
              placeholder={t("sendBar.scriptPlaceholder")}
              spellCheck={false}
              readOnly={readOnly}
              aria-readonly={readOnly}
            />
          </div>

          <div className={`${styles.output} ${outputExpanded ? "" : styles.outputCollapsed}`}>
            <div className={styles.outputHeader} onClick={() => setOutputExpanded(!outputExpanded)}>
              <span className={styles.outputTitle}>
                {t("sendBar.scriptOutput")}
                {scriptLogs.length > 0 && ` (${scriptLogs.length})`}
              </span>
              <div className={styles.outputActions}>
                {scriptLogs.length > 0 && (
                  <button
                    className={`${styles.outputClearBtn} liquid-glass-button`}
                    onClick={event => { event.stopPropagation(); dispatch({ type: "CLEAR_SCRIPT_LOGS" }); }}
                    title={t("sendBar.clearOutput")}
                  >
                    <Icon name="trash" size="xs" />
                  </button>
                )}
                <Icon name={outputExpanded ? "chevron-down" : "chevron-right"} size="sm" />
              </div>
            </div>
            {outputExpanded && (
              <div ref={outputRef} className={styles.outputContent} data-testid="automation-script-output">
                {scriptLogs.length === 0 && <div className={styles.outputEmpty}>{t("sendBar.noOutput")}</div>}
                {scriptLogs.map((message, index) => (
                  <div key={index} className={styles.outputLine}>{message}</div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      <div className={styles.controls}>
        <span className={styles.status} role="status">
          <Icon name={isRunning ? "status-connected" : "status-idle"} size={10} />
          {t(runLabel ?? (isRunning ? "sendBar.running" : "sendBar.stopped"))}
        </span>
        <div className={styles.controlBtns}>
          {run.phase === "idle" ? (
            <button className={`${styles.startBtn} liquid-primary-button`} data-testid="automation-script-start" onClick={handleStart} disabled={runtimeLocked || !isConnected || !code.trim()}>
              <Icon name="play" size="xs" /> {t("commandPanel.start")}
            </button>
          ) : (
            <button className={`${styles.startBtn} liquid-glass-danger-button`} data-testid="automation-script-stop" onClick={() => { void handleStop(); }} disabled={run.phase === "stopping"}>
              <Icon name="stop" size="xs" /> {t("commandPanel.stopExecution")}
            </button>
          )}
        </div>
      </div>

      <SendBarModal
        open={renameOpen && !runtimeLocked}
        title={t("sendBar.renameTitle")}
        overlayClassName={styles.modalOverlay}
        modalClassName={styles.renameModal}
        titleClassName={styles.renameTitle}
        onClose={handleCancelRename}
      >
        <input
          className={`${styles.renameInput} liquid-glass-input`}
          type="text"
          value={renameValue}
          onChange={event => setRenameValue(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter") handleConfirmRename();
          }}
          placeholder={t("sendBar.renamePlaceholder")}
          data-modal-focus
        />
        <div className={styles.renameBtns}>
          <button type="button" className={`${styles.renameCancelBtn} liquid-glass-ghost-button`} onClick={handleCancelRename}>
            {t("sendBar.cancel")}
          </button>
          <button type="button" className={`${styles.renameSaveBtn} liquid-primary-button`} onClick={handleConfirmRename} disabled={!renameValue.trim()}>
            {t("sendBar.save")}
          </button>
        </div>
      </SendBarModal>

      {syntax?.code === code && <div className={styles.syntaxStatus} role="status">
        {syntax.issue ?? t("sendBar.syntaxValid")}
      </div>}

      <LuaHelpModal isOpen={helpOpen} onClose={() => setHelpOpen(false)} />

      <SendBarModal
        open={importOpen && Boolean(importData) && !runtimeLocked}
        title={t("sendBar.importScriptConfirmTitle")}
        overlayClassName={styles.modalOverlay}
        modalClassName={styles.renameModal}
        titleClassName={styles.renameTitle}
        onClose={() => { setImportOpen(false); setImportData(null); }}
      >
        {importData && (
          <>
            <p className={styles.importInfo}>
              {t("sendBar.importScriptName")}: {importData.name}<br />
              {t("sendBar.importScriptLines")}: {importData.code ? importData.code.split("\n").length : 0}
            </p>
            <div className={styles.renameBtns} role="group" aria-label={t("sendBar.importScriptConfirmTitle")}>
              <button type="button" className={`${styles.renameSaveBtn} liquid-glass-button`} onClick={() => { void handleImportAppend(); }} data-modal-focus>
                {t("sendBar.importScriptAppend")}
              </button>
              <button type="button" className={`${styles.renameSaveBtn} liquid-glass-danger-button`} onClick={() => { void handleImportOverwrite(); }} disabled={!activeScript || Boolean(draft)}>
                {t("sendBar.importScriptOverwrite")}
              </button>
            </div>
            <div className={styles.renameBtns}>
              <button type="button" className={`${styles.renameCancelBtn} liquid-glass-ghost-button`} onClick={() => { setImportOpen(false); setImportData(null); }}>
                {t("sendBar.cancel")}
              </button>
            </div>
          </>
        )}
      </SendBarModal>

      <ConfirmDialog
        open={scriptDeleteConfirm && !runtimeLocked}
        title={t("sendBar.confirmDeleteScript")}
        message={activeScript?.name}
        intent="danger"
        size="compact"
        onConfirm={handleDeleteScript}
        onCancel={() => setScriptDeleteConfirm(false)}
      />
    </div>
  );
}
