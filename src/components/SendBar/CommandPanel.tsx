import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useSession } from "../../context/SessionContext";
import { useToast } from "../../context/ToastContext";
import { usePointerDragReorder } from "../../hooks/usePointerDragReorder";
import ConfirmDialog from "../common/ConfirmDialog";
import Icon from "../common/Icon";
import { useSendBar } from "./SendBarContext";
import CommandEditorModal from "./CommandEditorModal";
import useCommandRunner from "./useCommandRunner";
import { buildSendPayload } from "./sendPayload";
import { AssetOptions, COMMAND_EXAMPLES, hasBuiltinExample, useBuiltinExample } from "./examples";
import {
  ASSET_KEYS,
  clearAsset,
  loadAsset,
  persistAsset,
  saveAssetChanges,
  subscribeAsset,
} from "./assetStore";
import { parseCommandConfig, uniqueAssetName } from "./assetValidation";
import type { CommandItem, CommandConfig } from "./types";
import ProgressBar from "../common/ProgressBar";
import styles from "./CommandPanel.module.css";

interface CommandPanelProps {
  sessionId: string;
  isActive: boolean;
  onRunningChange?: (running: boolean) => void;
}

const CONFIG_STORE_KEY = ASSET_KEYS.commandSets;
const ACTIVE_CONFIG_STORE_KEY = ASSET_KEYS.activeCommandSet;

function saveActiveConfig(name: string) {
  return name
    ? persistAsset(ACTIVE_CONFIG_STORE_KEY, name)
    : clearAsset(ACTIVE_CONFIG_STORE_KEY);
}

export default function CommandPanel({ sessionId, isActive, onRunningChange }: CommandPanelProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { sendToTarget, isSessionConnected } = useSession();
  const isConnected = isSessionConnected(sessionId);
  const { state: sendBarState, dispatch } = useSendBar();
  const { activeConfigId, selectedIds, loopCount } = sendBarState.command;
  const commandExecutionLocked = sendBarState.executionMode === "command";

  const [configs, setConfigs] = useState<CommandConfig[]>([]);
  const [assetsReady, setAssetsReady] = useState(false);
  const activeConfigIdRef = useRef(activeConfigId);
  activeConfigIdRef.current = activeConfigId;
  const executionLockedRef = useRef(commandExecutionLocked);
  executionLockedRef.current = commandExecutionLocked;
  const pendingConfigsRef = useRef<CommandConfig[] | null>(null);

  const setActiveConfigId = useCallback((name: string) => {
    activeConfigIdRef.current = name;
    dispatch({ type: "SET_ACTIVE_COMMAND_CONFIG", id: name });
  }, [dispatch]);

  const [editor, setEditor] = useState<{ base: CommandConfig; item: CommandItem | null } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [configDeleteConfirm, setConfigDeleteConfirm] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const runner = useCommandRunner({
    onSend: useCallback(async (command: CommandItem) => {
      if (!isConnected) throw new Error(t("sendBar.disconnected"));
      try {
        const data = buildSendPayload(command.command, command.format, command.newline);
        if (data === null) throw new Error(t("sendBar.invalidPayload"));
        await sendToTarget(sessionId, data);
      } catch (error) {
        showToast("error", String(error));
        throw error;
      }
    }, [sessionId, sendToTarget, isConnected, showToast, t]),
  });

  const applySharedConfigs = useCallback((next: CommandConfig[]) => {
    setConfigs(next);
    const current = activeConfigIdRef.current;
    if (!hasBuiltinExample(COMMAND_EXAMPLES, current) && !next.some(config => config.id === current)) {
      setActiveConfigId(next[0]?.id ?? "");
      dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    }
  }, [dispatch, setActiveConfigId]);

  // Command Set 是全局工程资产；当前命令集选择由 SendBarContext 按会话保留。
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadAsset<CommandConfig[]>(CONFIG_STORE_KEY).catch(() => null),
      loadAsset<string>(ACTIVE_CONFIG_STORE_KEY).catch(() => null),
    ]).then(([storedConfigs, storedActive]) => {
      if (cancelled) return;
      const nextConfigs = storedConfigs ?? [];
      const sessionActive = activeConfigIdRef.current;
      const nextActive = sessionActive && (hasBuiltinExample(COMMAND_EXAMPLES, sessionActive) || nextConfigs.some(config => config.id === sessionActive))
        ? sessionActive
        : storedActive && (hasBuiltinExample(COMMAND_EXAMPLES, storedActive) || nextConfigs.some(config => config.id === storedActive))
          ? storedActive
          : nextConfigs[0]?.id ?? "";

      setConfigs(nextConfigs);
      setActiveConfigId(nextActive);
      setAssetsReady(true);
    });
    return () => { cancelled = true; };
  }, [setActiveConfigId]);

  // 执行中的命令队列是启动时快照。其他 Session 可以继续保存全局 Command Set，
  // 但当前面板延迟应用这些广播，直到命令执行结束，避免 UI 高亮/内容与实际发送快照不一致。
  useEffect(() => {
    return subscribeAsset<CommandConfig[]>(CONFIG_STORE_KEY, value => {
      const next = Array.isArray(value) ? value : [];
      if (executionLockedRef.current) {
        pendingConfigsRef.current = next;
        return;
      }
      applySharedConfigs(next);
    });
  }, [applySharedConfigs]);

  useEffect(() => {
    if (commandExecutionLocked) return;
    const pending = pendingConfigsRef.current;
    if (!pending) return;
    pendingConfigsRef.current = null;
    applySharedConfigs(pending);
  }, [commandExecutionLocked, applySharedConfigs]);

  const builtin = useBuiltinExample(COMMAND_EXAMPLES, activeConfigId, configs.length > 0);
  const personalConfig = configs.find(config => config.id === activeConfigId) ?? configs[0];
  const activeConfig = builtin ?? personalConfig;
  const canEdit = !runner.isRunning && Boolean(!builtin && personalConfig);
  const commands = activeConfig?.commands ?? [];
  const allSelected = commands.length > 0 && commands.every(command => selectedIds.has(command.id));
  const hasSelection = commands.some(command => selectedIds.has(command.id));
  const deletingCommand = useMemo(
    () => commands.find(command => command.id === deleteConfirmId) ?? null,
    [commands, deleteConfirmId],
  );

  const onRunningChangeRef = useRef(onRunningChange);
  onRunningChangeRef.current = onRunningChange;
  useEffect(() => {
    if (runner.isRunning && isActive) {
      onRunningChangeRef.current?.(true);
      return () => onRunningChangeRef.current?.(false);
    }
  }, [runner.isRunning, isActive]);

  const persistConfig = useCallback((nextCommands: CommandItem[]) => {
    if (!canEdit || !personalConfig) return Promise.resolve(false);
    return saveAssetChanges(CONFIG_STORE_KEY, configs, configs.map(config =>
      config.id === personalConfig.id ? { ...config, commands: nextCommands } : config,
    ));
  }, [canEdit, configs, personalConfig]);

  const handleReorder = useCallback((next: CommandItem[]) => {
    persistConfig(next);
  }, [persistConfig]);

  const {
    isDragging,
    dropIndex,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = usePointerDragReorder(commands, handleReorder, {
    itemSelector: `.${styles.commandRow}`,
    draggingClass: styles.rowDragging,
    disabled: !canEdit,
    listRef,
  });

  const handleConfigChange = useCallback((name: string) => {
    if (runner.isRunning) return;
    setActiveConfigId(name);
    void saveActiveConfig(name);
    dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    setDeleteConfirmId(null);
    setConfigDeleteConfirm(false);
  }, [runner.isRunning, dispatch, setActiveConfigId]);

  const handleRenameStart = useCallback(() => {
    if (!canEdit || !activeConfig) return;
    setRenameValue(activeConfig.name);
    setRenameOpen(true);
  }, [canEdit, activeConfig]);

  const handleRenameConfirm = useCallback(() => {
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

    void saveAssetChanges(CONFIG_STORE_KEY, configs, configs.map(config =>
      config.id === personalConfig.id ? { ...config, name: newName } : config,
    )).then(saved => { if (saved) setRenameOpen(false); });
  }, [canEdit, renameValue, personalConfig, activeConfig, configs, showToast, t]);

  const handleRenameCancel = useCallback(() => setRenameOpen(false), []);

  const handleDeleteConfig = useCallback(async () => {
    if (!canEdit || !personalConfig) return;
    const remaining = configs.filter(config => config.id !== personalConfig.id);
    if (!await saveAssetChanges(CONFIG_STORE_KEY, configs, remaining)) return;

    const nextActive = remaining[0]?.id ?? "";
    setActiveConfigId(nextActive);
    void saveActiveConfig(nextActive);
    dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    setDeleteConfirmId(null);
    setConfigDeleteConfirm(false);
  }, [canEdit, personalConfig, configs, dispatch, setActiveConfigId]);

  const handleAddConfig = useCallback(async () => {
    if (runner.isRunning) return;
    const existing = new Set(configs.map(config => config.name));
    let counter = 1;
    let newName = t("commandPanel.newConfigName", { n: counter });
    while (existing.has(newName)) {
      counter += 1;
      newName = t("commandPanel.newConfigName", { n: counter });
    }
    const newConfig: CommandConfig = {
      id: crypto.randomUUID(),
      version: 2,
      name: newName,
      defaultDelay: 500,
      commands: [],
    };
    const updated = [...configs, newConfig];
    if (!await saveAssetChanges(CONFIG_STORE_KEY, configs, updated)) return;
    setActiveConfigId(newConfig.id);
    void saveActiveConfig(newConfig.id);
    dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    setConfigDeleteConfirm(false);
  }, [runner.isRunning, configs, dispatch, t, setActiveConfigId]);

  const handleAdd = useCallback(() => {
    if (canEdit && personalConfig) setEditor({ base: personalConfig, item: null });
  }, [canEdit, personalConfig]);

  const handleEdit = useCallback((item: CommandItem) => {
    if (canEdit && personalConfig) setEditor({ base: personalConfig, item });
  }, [canEdit, personalConfig]);

  const handleDeleteConfirmed = useCallback(() => {
    if (runner.isRunning || !deleteConfirmId) return;
    persistConfig(commands.filter(command => command.id !== deleteConfirmId));
    if (selectedIds.has(deleteConfirmId)) {
      dispatch({ type: "TOGGLE_COMMAND_SELECT", id: deleteConfirmId });
    }
    setDeleteConfirmId(null);
  }, [runner.isRunning, deleteConfirmId, commands, persistConfig, selectedIds, dispatch]);

  const handleSaveCommand = useCallback((item: CommandItem) => {
    if (runner.isRunning || !editor) return Promise.resolve(false);
    const { base } = editor;
    const commands = editor.item
      ? base.commands.map(command => command.id === item.id ? item : command)
      : [...base.commands, item];
    return saveAssetChanges(CONFIG_STORE_KEY, [base], [{ ...base, commands }]);
  }, [runner.isRunning, editor]);

  const toggleSelect = useCallback((id: string) => {
    if (!runner.isRunning) dispatch({ type: "TOGGLE_COMMAND_SELECT", id });
  }, [runner.isRunning, dispatch]);

  const handleLoopCountChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    if (runner.isRunning) return;
    const value = Number(event.target.value);
    if (!Number.isFinite(value)) return;
    dispatch({ type: "SET_LOOP_COUNT", count: Math.min(1000, Math.max(1, Math.floor(value))) });
  }, [runner.isRunning, dispatch]);

  const handleStart = useCallback(() => {
    if (runner.isRunning) {
      runner.stop();
      return;
    }
    const selected = commands.filter(command => selectedIds.has(command.id));
    if (!isConnected || selected.length === 0) return;
    runner.start(selected, loopCount);
    setEditor(null);
    setRenameOpen(false);
    setDeleteConfirmId(null);
    setConfigDeleteConfirm(false);
  }, [runner, commands, selectedIds, isConnected, loopCount]);

  useEffect(() => {
    if ((!isConnected || !isActive) && runner.isRunning) runner.stop();
  }, [isConnected, isActive, runner]);

  const handleSelectAll = useCallback(() => {
    if (runner.isRunning) return;
    if (allSelected) {
      dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    } else {
      dispatch({ type: "SELECT_ALL_COMMANDS", ids: commands.map(command => command.id) });
    }
  }, [runner.isRunning, commands, allSelected, dispatch]);

  const handleImport = useCallback(async () => {
    if (runner.isRunning) return;
    try {
      const content = await invoke<string | null>("import_command_set_file");
      if (!content) return;
      const imported = parseCommandConfig(JSON.parse(content));
      const importName = uniqueAssetName(
        imported.name,
        configs.map(config => config.name),
        t("sendBar.imported"),
      );
      const newConfig = { ...imported, id: crypto.randomUUID(), name: importName };
      const updated = [...configs, newConfig];
      if (!await saveAssetChanges(CONFIG_STORE_KEY, configs, updated)) return;
      setActiveConfigId(newConfig.id);
      void saveActiveConfig(newConfig.id);
      dispatch({ type: "CLEAR_COMMAND_SELECTION" });
    } catch (error) {
      console.error("Import command set failed:", error);
      showToast("error", t("commandPanel.importFailed"));
    }
  }, [runner.isRunning, configs, showToast, t, dispatch, setActiveConfigId]);

  async function copyExample(template: CommandConfig) {
    if (runner.isRunning) return;
    const name = uniqueAssetName(template.name, configs.map(config => config.name), t("sendBar.imported"));
    const config = { ...template, name, id: crypto.randomUUID() };
    if (!await saveAssetChanges(CONFIG_STORE_KEY, configs, [...configs, config])) return;
    setActiveConfigId(config.id);
    void saveActiveConfig(config.id);
    dispatch({ type: "CLEAR_COMMAND_SELECTION" });
  }

  const handleExport = useCallback(async () => {
    if (runner.isRunning || !activeConfig) return;
    try {
      await invoke<boolean>("export_command_set_file", {
        suggestedName: `${activeConfig.name}.json`,
        content: JSON.stringify(activeConfig, null, 2),
      });
    } catch (error) {
      console.error("Export command set failed:", error);
      showToast("error", t("commandPanel.exportFailed"));
    }
  }, [runner.isRunning, activeConfig, showToast, t]);

  return (
    <div className={styles.panel}>
      <div className={styles.toolbar}>
        <div className={styles.configActions}>
          <select
            className={`${styles.configSelect} liquid-glass-input liquid-glass-select`}
            value={activeConfig?.id ?? ""}
            data-testid="automation-command-selection"
            onChange={event => handleConfigChange(event.target.value)}
            title={t("commandPanel.switchConfig")}
            disabled={!assetsReady || runner.isRunning}
          >
            <AssetOptions examples={COMMAND_EXAMPLES}>
              {configs.length > 0 && configs.map(config => (
                <option key={config.id} value={config.id}>{config.name}</option>
              ))}
            </AssetOptions>
          </select>
          <button className={`${styles.configBtn} liquid-glass-button`} onClick={handleAddConfig} title={t("sendBar.new")} disabled={runner.isRunning}>
            <Icon name="plus" size="sm" />
          </button>
          <button className={`${styles.configBtn} liquid-glass-button`} onClick={handleRenameStart} title={t("sendBar.rename")} disabled={!canEdit}>
            <Icon name="edit" size="sm" />
          </button>
          <button
            className={`${styles.configBtn} liquid-glass-button ${styles.configBtnDanger}`}
            onClick={() => setConfigDeleteConfirm(true)}
            title={t("sendBar.delete")}
            disabled={!canEdit}
          >
            <Icon name="trash" size="sm" />
          </button>
        </div>

        <div className={styles.toolbarActions}>
          {builtin && <button data-testid="automation-command-copy-example" className={styles.toolBtn + " liquid-glass-button"}
            onClick={() => void copyExample(builtin)} disabled={runner.isRunning}>{t("sendBar.copyExample")}</button>}
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={() => { void handleImport(); }} title={t("commandPanel.import")} disabled={runner.isRunning}>
            {t("commandPanel.import")}
          </button>
          <button className={`${styles.toolBtn} liquid-glass-button`} onClick={() => { void handleExport(); }} title={t("commandPanel.export")} disabled={runner.isRunning || !activeConfig}>
            {t("commandPanel.export")}
          </button>
          <button data-testid="automation-command-add" className={`${styles.toolBtn} liquid-glass-button`} onClick={handleAdd} title={t("commandPanel.addCommand")} disabled={!canEdit}>
            + {t("commandPanel.addCommand")}
          </button>
        </div>
      </div>

      <div ref={listRef} data-testid="automation-command-list" className={`${styles.commandList} ${isDragging ? styles.listDragging : ""}`}>
        {commands.length === 0 && (
          <div className={styles.empty}>{t("commandPanel.empty")}</div>
        )}
        {commands.map((command, index) => {
          const isSelected = selectedIds.has(command.id);
          const isCurrent = runner.isRunning && runner.currentId === command.id;
          return (
            <Fragment key={command.id}>
              {isDragging && dropIndex === index && <div className={styles.dropIndicator} />}
              <div className={`${styles.commandRow} ${isSelected ? styles.rowSelected : ""} ${isCurrent ? styles.rowRunning : ""}`}>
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

                    checked={isSelected}
                    onChange={() => toggleSelect(command.id)}
                    disabled={runner.isRunning}
                  />

                </label>
                <code className={styles.commandText} title={command.command}>{command.command}</code>
                <span className={styles.commandNote}>{command.note}</span>
                <span className={styles.delayUnit}>{command.delay} ms</span>
                <button className={styles.editBtn + " liquid-glass-button"}
                  onClick={() => runner.start([command], 1)}
                  title={t("sendBar.send")} disabled={runner.isRunning || !isConnected}>
                  <Icon name="send" size="sm" />
                </button>

                <button className={`${styles.editBtn} liquid-glass-button`} onClick={() => handleEdit(command)} title={t("sendBar.edit")} disabled={!canEdit}>
                  <Icon name="edit" size="sm" />
                </button>
                <button className={`${styles.deleteBtn} liquid-glass-button`} onClick={() => setDeleteConfirmId(command.id)} title={t("common.delete")} disabled={!canEdit}>
                  <Icon name="trash" size="sm" />
                </button>
              </div>
            </Fragment>
          );
        })}
        {isDragging && dropIndex === commands.length && commands.length > 0 && <div className={styles.dropIndicator} />}
      </div>

      <div className={styles.controlBar}>
        <span className={styles.status}>
          <Icon name={runner.isRunning ? "status-connected" : "status-idle"} size={10} />
          {runner.isRunning ? t("sendBar.running") : t("sendBar.idle")}
        </span>
        <div className={styles.controlSep} />

        <label className={styles.controlLabel}>
          <input
            type="checkbox"

            checked={allSelected}
            onChange={handleSelectAll}
            disabled={runner.isRunning}
          />

          <span>{t("commandPanel.selectAll")}</span>
        </label>
        <div className={styles.controlSep} />

        <label className={styles.controlLabel}>
          <Icon name="loop" size="xs" />
          <input
            type="number"
            className={`${styles.loopCountInput} liquid-glass-input`}
            value={loopCount}
            onChange={handleLoopCountChange}
            min={1}
            max={1000}
            step={1}
            disabled={runner.isRunning}
            title={t("commandPanel.loopCount")}
          />
          <span>{t("commandPanel.times")}</span>
        </label>
        <div className={styles.controlSep} />

        {runner.isRunning && runner.loopProgress && (
          <ProgressBar
            className={styles.progressBar}
            percent={runner.loopProgress.current / runner.loopProgress.total * 100}
            label={t("commandPanel.loopCount")}
          />
        )}

        <button
          className={`${styles.runBtn} ${runner.isRunning ? "liquid-glass-danger-button" : "liquid-primary-button"}`}
          onClick={handleStart}
          disabled={!runner.isRunning && (!isConnected || !hasSelection)}
          title={runner.isRunning ? t("commandPanel.stopExecution") : t("commandPanel.start")}
        >
          {runner.isRunning
            ? <><Icon name="stop" size="xs" /> {t("commandPanel.stopExecution")}</>
            : <><Icon name="play" size="xs" /> {t("commandPanel.start")}</>}
        </button>
      </div>


      <CommandEditorModal
        isOpen={editor !== null && !runner.isRunning}
        editItem={editor?.item ?? null}
        defaultDelay={editor?.base.defaultDelay ?? 500}
        onSave={handleSaveCommand}
        onClose={() => setEditor(null)}
      />

      {renameOpen && !runner.isRunning && createPortal(
        <div className={`${styles.modalOverlay} glass-overlay`} onClick={handleRenameCancel}>
          <div className={`${styles.renameModal} liquid-glass`} onClick={event => event.stopPropagation()}>
            <h3 className={styles.renameModalTitle}>{t("sendBar.renameTitle")}</h3>
            <input
              className={`${styles.renameModalInput} liquid-glass-input`}
              type="text"
              value={renameValue}
              onChange={event => setRenameValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter") handleRenameConfirm();
                else if (event.key === "Escape") handleRenameCancel();
              }}
              placeholder={t("sendBar.renamePlaceholder")}
              autoFocus
            />
            <div className={styles.renameModalBtns}>
              <button className={`${styles.renameModalCancelBtn} liquid-glass-button`} onClick={handleRenameCancel}>
                {t("sendBar.cancel")}
              </button>
              <button className={`${styles.renameModalSaveBtn} liquid-primary-button`} onClick={handleRenameConfirm} disabled={!renameValue.trim()}>
                {t("sendBar.save")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      <ConfirmDialog
        open={configDeleteConfirm && !runner.isRunning}
        title={t("commandPanel.deleteConfigConfirm")}
        message={activeConfig?.name}
        intent="danger"
        size="compact"
        onConfirm={handleDeleteConfig}
        onCancel={() => setConfigDeleteConfirm(false)}
      />
      <ConfirmDialog
        open={deleteConfirmId !== null && !runner.isRunning}
        title={t("commandPanel.confirmDelete")}
        message={deletingCommand?.command}
        intent="danger"
        size="compact"
        onConfirm={handleDeleteConfirmed}
        onCancel={() => setDeleteConfirmId(null)}
      />
    </div>
  );
}
