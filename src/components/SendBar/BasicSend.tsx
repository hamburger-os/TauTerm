import { useId, useState, useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useOptionalBroadcast } from "../../context/BroadcastContext";
import { useToast } from "../../context/ToastContext";
import { formatAppError } from "../../utils/appError";
import Icon from "../common/Icon";
import type { BasicSendHistoryEntry, CommandConfig, NewlineMode, SendMode } from "./types";
import { useSendBar } from "./SendBarContext";
import { ASSET_KEYS, updateAsset } from "./assetStore";
import { createCommandItemFromHistory, normalizeBasicHistory, pushBasicHistory } from "./basicHistory";
import { buildSendPayload, isHexInputValid } from "./sendPayload";
import styles from "./BasicSend.module.css";

interface BasicSendProps {
  sessionId: string;
  isActive: boolean;
  onSendingChange?: (sending: boolean) => void;
}

/**
 * 基础发送面板
 *
 * 支持文本/HEX 输入、换行符追加、重复发送、发送历史。
 * 手动发送与重复发送共用同一 payload 编码入口；重复发送严格串行，
 * 下一次发送仅在上一次 sendToTarget 完成后才开始计时。
 */
export default function BasicSend({ sessionId, isActive, onSendingChange }: BasicSendProps) {
  const { t } = useTranslation();
  const { sendToTarget, isSessionConnected } = useSession();
  const broadcast = useOptionalBroadcast();
  const { showToast } = useToast();

  const { state: sendBarState, dispatch } = useSendBar();
  const {
    inputText,
    newlineMode,
    sendMode,
    repeatEnabled,
    repeatInterval,
    sendHistory,
  } = sendBarState.basic;

  const [showOptions, setShowOptions] = useState(false);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties>({});

  const broadcastAvailable = Boolean(broadcast?.isBroadcastingFor(sessionId));
  const sendBarBroadcastEnabled = broadcast?.sendBarBroadcastEnabled ?? false;
  const effectiveBroadcast = broadcastAvailable && sendBarBroadcastEnabled;
  const effectiveBroadcastRef = useRef(effectiveBroadcast);
  effectiveBroadcastRef.current = effectiveBroadcast;
  const broadcastRef = useRef(broadcast);
  broadcastRef.current = broadcast;

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const repeatTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatRunIdRef = useRef(0);
  const historyId = useId();
  const historyRef = useRef<HTMLDivElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const historyIndexRef = useRef<number>(-1);
  const historyDraftRef = useRef<{ text: string; sendMode: SendMode; newlineMode: NewlineMode }>({
    text: "",
    sendMode: "text",
    newlineMode: "crlf",
  });
  const promotingRef = useRef(false);
  const sendHistoryRef = useRef(sendHistory);
  sendHistoryRef.current = sendHistory;
  const inputRefForRepeat = useRef(inputText);
  inputRefForRepeat.current = inputText;
  const sendModeRef = useRef(sendMode);
  sendModeRef.current = sendMode;
  const newlineModeRef = useRef(newlineMode);
  newlineModeRef.current = newlineMode;

  // 网络调试对端经 peerSessions 注册表判定；普通会话走 tabs
  const isConnected = isSessionConnected(sessionId);

  const recordHistory = useCallback((text: string) => {
    const entry = { text, sendMode, newlineMode, updatedAt: Date.now() };
    dispatch({ type: "ADD_SEND_HISTORY", entry });
    historyIndexRef.current = -1;
    void updateAsset<BasicSendHistoryEntry[]>(
      ASSET_KEYS.basicHistory,
      prev => pushBasicHistory(normalizeBasicHistory(prev), entry),
    );
  }, [dispatch, newlineMode, sendMode]);

  const doSend = useCallback(async () => {
    if (!isConnected && !effectiveBroadcastRef.current) return;
    const currentInput = inputRefForRepeat.current;
    const data = buildSendPayload(currentInput, sendMode, newlineMode);
    if (data === null) return;

    try {
      if (effectiveBroadcastRef.current && broadcastRef.current) {
        const result = await broadcastRef.current.dispatchBroadcast(data, sessionId);
        if (!result.sentCount) return;
      } else {
        await sendToTarget(sessionId, data);
      }
      recordHistory(currentInput);
    } catch (e) {
      showToast("error", formatAppError(e));
    } finally {
      inputRef.current?.focus();
    }
  }, [isConnected, newlineMode, sendMode, sessionId, sendToTarget, showToast, recordHistory]);

  // 重复发送：使用 self-scheduling timeout 保证背压。底层写入未完成时绝不重叠发送。
  useEffect(() => {
    repeatRunIdRef.current += 1;
    const runId = repeatRunIdRef.current;

    if (repeatTimerRef.current) {
      clearTimeout(repeatTimerRef.current);
      repeatTimerRef.current = null;
    }

    if (!isActive || !isConnected || !repeatEnabled || repeatInterval < 50) return;

    let lastRecorded: string | undefined;
    const scheduleNext = () => {
      if (repeatRunIdRef.current !== runId) return;
      repeatTimerRef.current = setTimeout(() => { void sendOnce(); }, repeatInterval);
    };

    const sendOnce = async () => {
      if (repeatRunIdRef.current !== runId) return;
      const currentInput = inputRefForRepeat.current;
      const data = buildSendPayload(currentInput, sendMode, newlineMode);

      if (data !== null) {
        try {
          let sent = true;
          if (effectiveBroadcastRef.current && broadcastRef.current) {
            sent = (await broadcastRef.current.dispatchBroadcast(data, sessionId)).sentCount > 0;
          } else {
            await sendToTarget(sessionId, data);
          }
          if (sent && currentInput !== lastRecorded) {
            recordHistory(currentInput);
            lastRecorded = currentInput;
          }
        } catch (e) {
          if (repeatRunIdRef.current === runId) {
            repeatRunIdRef.current += 1;
            dispatch({ type: "SET_REPEAT_ENABLED", enabled: false });
            showToast("error", formatAppError(e));
          }
          return;
        }
      }

      scheduleNext();
    };

    scheduleNext();

    return () => {
      if (repeatRunIdRef.current === runId) repeatRunIdRef.current += 1;
      if (repeatTimerRef.current) {
        clearTimeout(repeatTimerRef.current);
        repeatTimerRef.current = null;
      }
    };
  }, [
    isActive,
    isConnected,
    repeatEnabled,
    repeatInterval,
    sendMode,
    newlineMode,
    sessionId,
    sendToTarget,
    showToast,
    dispatch,
    recordHistory,
  ]);

  // 断开会话时重置
  const prevConnectedRef = useRef(isConnected);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = isConnected;
    if (wasConnected && !isConnected) {
      dispatch({ type: "RESET_BASIC" });
      setShowOptions(false);
    }
  }, [isConnected, dispatch]);

  // 通知父组件重复发送状态（用于锁定模式切换）
  const onSendingChangeRef = useRef(onSendingChange);
  onSendingChangeRef.current = onSendingChange;
  useEffect(() => {
    if (repeatEnabled && isConnected && isActive) {
      onSendingChangeRef.current?.(true);
      return () => onSendingChangeRef.current?.(false);
    }
  }, [repeatEnabled, isConnected, isActive]);

  // 键盘 — Shift+Enter 发送，Alt+↑/↓（单行或处于历史浏览首尾边界时 ↑/↓）翻阅发送历史，Enter 换行
  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      void doSend();
      return;
    }
    if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || sendHistoryRef.current.length === 0) {
      return;
    }
    const el = e.currentTarget;
    const currentText = inputRefForRepeat.current;
    const isSingleLine = !currentText.includes("\n");
    const inHistory = historyIndexRef.current >= 0;
    const canStepUp =
      e.key === "ArrowUp"
      && (e.altKey || isSingleLine || (inHistory && el.selectionStart === 0 && el.selectionEnd === 0));
    const canStepDown =
      e.key === "ArrowDown"
      && inHistory
      && (e.altKey
        || isSingleLine
        || (el.selectionStart === currentText.length && el.selectionEnd === currentText.length));
    if (!canStepUp && !canStepDown) return;

    e.preventDefault();
    const list = sendHistoryRef.current;
    if (canStepUp) {
      if (historyIndexRef.current === -1) {
        historyDraftRef.current = {
          text: currentText,
          sendMode: sendModeRef.current,
          newlineMode: newlineModeRef.current,
        };
      }
      const nextIdx = Math.min(list.length - 1, historyIndexRef.current + 1);
      historyIndexRef.current = nextIdx;
      const entry = list[nextIdx];
      if (entry) {
        dispatch({ type: "SET_SEND_MODE", mode: entry.sendMode });
        dispatch({ type: "SET_NEWLINE_MODE", mode: entry.newlineMode });
        dispatch({ type: "SET_INPUT_TEXT", text: entry.text });
      }
    } else if (canStepDown) {
      const nextIdx = historyIndexRef.current - 1;
      historyIndexRef.current = nextIdx;
      if (nextIdx < 0) {
        const draft = historyDraftRef.current;
        dispatch({ type: "SET_SEND_MODE", mode: draft.sendMode });
        dispatch({ type: "SET_NEWLINE_MODE", mode: draft.newlineMode });
        dispatch({ type: "SET_INPUT_TEXT", text: draft.text });
      } else {
        const entry = list[nextIdx];
        if (entry) {
          dispatch({ type: "SET_SEND_MODE", mode: entry.sendMode });
          dispatch({ type: "SET_NEWLINE_MODE", mode: entry.newlineMode });
          dispatch({ type: "SET_INPUT_TEXT", text: entry.text });
        }
      }
    }
  }, [doSend, dispatch]);

  // HEX 过滤
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    historyIndexRef.current = -1;
    if (sendMode === "hex") {
      dispatch({ type: "SET_INPUT_TEXT", text: val.replace(/[^0-9a-fA-F\s]/g, "") });
    } else {
      dispatch({ type: "SET_INPUT_TEXT", text: val });
    }
  }, [sendMode, dispatch]);

  const handleHistoryClick = useCallback((entry: BasicSendHistoryEntry) => {
    historyIndexRef.current = -1;
    dispatch({ type: "SET_SEND_MODE", mode: entry.sendMode });
    dispatch({ type: "SET_NEWLINE_MODE", mode: entry.newlineMode });
    dispatch({ type: "SET_INPUT_TEXT", text: entry.text });
    setShowOptions(false);
    inputRef.current?.focus();
  }, [dispatch]);

  const handlePromoteHistoryToCommand = useCallback(async (entry: BasicSendHistoryEntry) => {
    if (promotingRef.current) return;
    promotingRef.current = true;
    try {
      const newItem = createCommandItemFromHistory(entry, crypto.randomUUID());
      const targetId = sendBarState.command.activeConfigId;
      let targetName = t("commandPanel.defaultConfigName");
      const saved = await updateAsset<CommandConfig[]>(ASSET_KEYS.commandSets, previous => {
        const stored = previous ?? [];
        const existing = stored.find(cfg => cfg.id === targetId) ?? stored[0];
        if (existing) {
          targetName = existing.name;
          return stored.map(cfg =>
            cfg.id === existing.id
              ? { ...cfg, commands: [...cfg.commands, newItem] }
              : cfg,
          );
        }
        const created: CommandConfig = {
          id: crypto.randomUUID(),
          version: 2,
          name: targetName,
          defaultDelay: 100,
          commands: [newItem],
        };
        return [created];
      });
      if (saved) {
        showToast("success", t("sendBar.savedToCommandSet", { name: targetName }));
      }
    } catch (error) {
      showToast("error", formatAppError(error));
    } finally {
      promotingRef.current = false;
    }
  }, [sendBarState.command.activeConfigId, showToast, t]);

  // 历史下拉框 — 计算 viewport 固定定位坐标，含边界检测
  const handleToggleHistory = useCallback(() => {
    setShowOptions(prev => {
      if (!prev && historyBtnRef.current) {
        const rect = historyBtnRef.current.getBoundingClientRect();
        const dropdownWidth = 264;
        const maxDropdownH = 220;
        const gap = 4;
        const spaceAbove = rect.top - gap;
        const spaceBelow = window.innerHeight - rect.bottom - gap;
        const openAbove = spaceAbove >= maxDropdownH || spaceAbove >= spaceBelow;
        const availableH = openAbove ? spaceAbove : spaceBelow;
        const maxH = Math.max(0, Math.min(maxDropdownH, availableH));
        const left = Math.max(8, Math.min(rect.right - dropdownWidth, window.innerWidth - dropdownWidth - 8));

        setDropdownStyle({
          position: "fixed",
          left,
          maxHeight: maxH,
          ...(openAbove
            ? { bottom: window.innerHeight - rect.top + gap }
            : { top: rect.bottom + gap }),
        });
      }
      return !prev;
    });
  }, []);

  // 点击下拉框外部时关闭
  useEffect(() => {
    if (!showOptions) return;
    historyRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const dismissOutside = (event: Event) => {
      const target = event.target as Node;
      if (!historyBtnRef.current?.contains(target) && !historyRef.current?.contains(target)) {
        setShowOptions(false);
      }
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setShowOptions(false);
      historyBtnRef.current?.focus();
    };
    document.addEventListener("mousedown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissEscape, true);
    return () => {
      document.removeEventListener("mousedown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissEscape, true);
    };
  }, [showOptions]);

  return (
    <div className={styles.basicSend}>
      <div className={styles.inputArea}>
        <textarea
          data-testid="send-input"
          ref={inputRef}
          className={`${styles.inputField} liquid-glass-input ${sendMode === "hex" ? styles.hexInput : ""}`}
          value={inputText}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          placeholder={
            isConnected
              ? sendMode === "hex" ? "FF 01 02..." : t("sendBar.placeholder")
              : t("sendBar.disconnected")
          }
          disabled={!isConnected}
          rows={3}
          wrap="off"
        />
      </div>

      <div className={styles.controls}>
        <div className={styles.dropdown}>
          <select
            className={`${styles.select} liquid-glass-input liquid-glass-select`}
            value={newlineMode}
            onChange={(e) => dispatch({ type: "SET_NEWLINE_MODE", mode: e.target.value as NewlineMode })}
            title={t("sendBar.appendNewline")}
            disabled={!isConnected || sendMode === "hex"}
          >
            <option value="crlf">{t("sendBar.newline_crlf")}</option>
            <option value="lf">{t("sendBar.newline_lf")}</option>
            <option value="cr">{t("sendBar.newline_cr")}</option>
            <option value="none">{t("sendBar.newline_none")}</option>
          </select>
        </div>

        <button
          className={`${styles.modeBtn} liquid-glass-button liquid-selector-button ${sendMode === "hex" ? "liquid-theme-selected" : ""}`}
          onClick={() => dispatch({ type: "SET_SEND_MODE", mode: sendMode === "text" ? "hex" : "text" })}
          title={t("sendBar.sendMode")}
          type="button"
          aria-pressed={sendMode === "hex"}
          disabled={!isConnected}
        >
          {sendMode === "text" ? t("sendBar.sendModeText") : t("sendBar.sendModeHex")}
        </button>

        <div className={styles.groupSep} />

        <label className="liquid-glass-toggle" title={t("sendBar.repeatSend")}>
          <input
            type="checkbox"
            checked={repeatEnabled}
            onChange={(e) => dispatch({ type: "SET_REPEAT_ENABLED", enabled: e.target.checked })}
            disabled={!isConnected}
          />
          <div />
        </label>

        <div className={styles.intervalWrap}>
          <input
            type="number"
            className={`${styles.intervalInput} liquid-glass-input`}
            value={repeatInterval}
            onChange={(e) => dispatch({ type: "SET_REPEAT_INTERVAL", ms: Math.max(50, Number(e.target.value) || 50) })}
            min={50}
            step={100}
            title={t("sendBar.interval")}
            disabled={!isConnected || !repeatEnabled}
          />
        </div>

        <span className={styles.intervalUnit}>ms</span>

        <div className={styles.groupSep} />

        <div className={styles.historyWrap}>
          <button
            ref={historyBtnRef}
            data-testid="send-history"
            type="button"
            aria-label={t("sendBar.sendHistory")}
            aria-haspopup="dialog"
            aria-controls={showOptions ? historyId : undefined}
            aria-expanded={showOptions}
            className={`${styles.historyBtn} liquid-glass-button`}
            onClick={handleToggleHistory}
            title={t("sendBar.sendHistory")}
            disabled={sendHistory.length === 0}
          >
            <Icon name="caret-down" size="xs" />
          </button>
        </div>
        {showOptions && sendHistory.length > 0 && createPortal(
          <div id={historyId} ref={historyRef} role="dialog" aria-label={t("sendBar.sendHistory")} className={`${styles.historyDropdown} liquid-glass-float`} style={dropdownStyle}>
            <div className={styles.historyTitle}>{t("sendBar.sendHistory")}</div>
            <div className={styles.historyList}>
              {sendHistory.map((entry, i) => (
                <div key={`${entry.sendMode}-${entry.newlineMode}-${entry.text}-${i}`} className={styles.historyRow}>
                  <button
                    type="button"
                    className={styles.historyItem}
                    onClick={() => handleHistoryClick(entry)}
                    title={entry.text}
                  >
                    <span className={styles.historyModeBadge}>
                      {entry.sendMode === "hex" ? "HEX" : "TXT"}
                    </span>
                    <span className={styles.historyText}>
                      {entry.text.length > 40 ? `${entry.text.slice(0, 40)}...` : entry.text}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`${styles.historySaveBtn} liquid-glass-ghost-button`}
                    onClick={() => { void handlePromoteHistoryToCommand(entry); }}
                    title={t("sendBar.saveToCommandSet")}
                    aria-label={t("sendBar.saveToCommandSet") + " · " + entry.text.slice(0, 80)}
                  >
                    <Icon name="plus" size="xs" />
                  </button>
                </div>
              ))}
            </div>
          </div>,
          document.body
        )}

        {broadcastAvailable && broadcast && (
          <label
            className={styles.broadcastCheck}
            data-testid="basic-send-broadcast-toggle"
            title={t("broadcast.sendBarToggleHint", { count: broadcast.activeTargetTabs.length })}
          >
            <input
              type="checkbox"
              data-testid="sendbar-broadcast-toggle"
              checked={sendBarBroadcastEnabled}
              onChange={event => broadcast.setSendBarBroadcastEnabled(event.target.checked)}
            />
            <span>{t("broadcast.sendBarToggle", { count: broadcast.activeTargetTabs.length })}</span>
          </label>
        )}

        <button
          className={`${styles.sendBtn} liquid-primary-button`}
          data-testid="send-button"
          onClick={() => { void doSend(); }}
          disabled={(!isConnected && !effectiveBroadcast) || (sendMode === "text" && !inputText.trim()) || (sendMode === "hex" && !isHexInputValid(inputText))}
        >
          {t("sendBar.send")}
        </button>
      </div>
    </div>
  );
}
