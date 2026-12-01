import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShortcuts } from "../../../shortcuts/useShortcuts";
import { shortcutRegistry } from "../../../shortcuts/registry";
import { buildKeyString } from "../../../shortcuts/shortcut-keys";
import type { ShortcutActionId } from "../../../shortcuts/actionIds";
import styles from "./ShortcutSettings.module.css";
import settingsStyles from "../SettingsPage.module.css";
import Icon from "../../common/Icon";
import GlassButton from "../../common/GlassButton";

/** 用 "+" 分隔的按键串渲染为视觉标签，如 "Ctrl + Shift + N" */
function formatKeys(keys: string): string {
  return keys.split("+").join(" + ");
}

export default function ShortcutSettings() {
  const { t } = useTranslation();
  const shortcuts = useShortcuts();
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [rejectedId, setRejectedId] = useState<ShortcutActionId | null>(null);
  const [rejectedMsg, setRejectedMsg] = useState("");
  const rejectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 拒绝提示定时器清理
  useEffect(() => {
    return () => {
      if (rejectionTimerRef.current) clearTimeout(rejectionTimerRef.current);
    };
  }, []);

  /** 一次拒绝只属于一个动作：显示原因、结束录制，并让它自动消失。 */
  const rejectBinding = useCallback((id: ShortcutActionId, message: string) => {
    if (rejectionTimerRef.current) clearTimeout(rejectionTimerRef.current);
    setRejectedId(id);
    setRejectedMsg(message);
    setRecordingId(null);
    rejectionTimerRef.current = setTimeout(() => {
      setRejectedId(null);
      setRejectedMsg("");
    }, 1800);
  }, []);

  const handleRowClick = useCallback((id: ShortcutActionId) => {
    if (recordingId !== null || rejectedId !== null) return;
    // 清除残留的拒绝定时器，防止旧 timer 在新的录制中触发导致状态异常
    if (rejectionTimerRef.current) {
      clearTimeout(rejectionTimerRef.current);
      rejectionTimerRef.current = null;
    }
    setRecordingId(id);
  }, [recordingId, rejectedId]);

  // 录制：监听 keydown
  useEffect(() => {
    if (recordingId === null) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Capture only the focused recording control, before the modal's Escape/Tab handler.
      if (!(e.target instanceof HTMLElement) || e.target.dataset.shortcutId !== recordingId) return;
      // Esc 取消录制（不关闭设置页面）
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRecordingId(null);
        return;
      }

      // 构建按键字符串
      const newKeys = buildKeyString(e);
      if (!newKeys) return; // 仅修饰键，忽略

      e.preventDefault();
      e.stopPropagation();

      // 绑定规则（保留键、必须含 Ctrl/Alt、冲突）只在 registry 判定一次。
      const failure = shortcutRegistry.update(recordingId, newKeys);
      if (failure) {
        if (failure.reason === "no-modifier") {
          rejectBinding(recordingId, t("settings.shortcutsRequireModifier"));
        } else if (failure.reason === "reserved") {
          rejectBinding(recordingId, t("settings.shortcutsReservedTerminal"));
        } else {
          const occupiedBy = failure.action.descriptionKey
            ? t(failure.action.descriptionKey)
            : failure.action.description;
          rejectBinding(recordingId, t("settings.shortcutsConflict", { name: occupiedBy }));
        }
        return;
      }

      setRecordingId(null);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [recordingId, rejectBinding, t]);

  const grouped = useMemo(() => shortcutRegistry.getByCategory(shortcuts), [shortcuts]);

  const categoryOrder = ["Session", "Terminal", "Workspace", "Application"];
  const categoryLabelMap: Record<string, string> = {
    Session: t("settings.shortcutsCategory_session"),
    Terminal: t("settings.shortcutsCategory_terminal"),
    Workspace: t("settings.shortcutsCategory_workspace"),
    Application: t("settings.shortcutsCategory_application"),
  };

  return (
    <div className={recordingId !== null ? styles.recordingMode : undefined}>
      <h3 className={settingsStyles.panelTitle}>{t("settings.shortcuts")}</h3>
      <p className={styles.panelDesc}>{t("settings.shortcutsDesc")}</p>

      {categoryOrder.map(cat => {
        const items = grouped.get(cat);
        if (!items || items.length === 0) return null;
        return (
          <div key={cat}>
            <h4 className={settingsStyles.categoryTitle}>{categoryLabelMap[cat] || cat}</h4>
            {items.map(s => {
              const isRecording = recordingId === s.id;
              const isRejected = rejectedId === s.id;
              return (
                <button
                  type="button"
                  data-shortcut-id={s.id}
                  aria-pressed={isRecording}
                  onBlur={() => { if (isRecording) setRecordingId(null); }}
                  key={s.id}
                  className={`${styles.shortcutRow} ${
                    isRecording ? styles.shortcutRowRecording : ""
                  } ${isRejected ? styles.shortcutRowConflict : ""}`}
                  onClick={event => {
                    event.currentTarget.focus();
                    handleRowClick(s.id as ShortcutActionId);
                  }}
                >
                  <span className={styles.shortcutLabel}>{s.descriptionKey ? t(s.descriptionKey) : s.description}</span>
                  <span
                    className={`${styles.shortcutKeys} ${
                      isRecording ? styles.shortcutKeysRecording : ""
                    } ${isRejected ? styles.shortcutKeysConflict : ""}`}
                  >
                    {isRecording
                      ? t("settings.shortcutsRecording")
                      : isRejected
                        ? rejectedMsg
                        : s.keys
                          ? formatKeys(s.keys)
                          : t("settings.shortcutsUnbound")}
                  </span>
                </button>
              );
            })}
          </div>
        );
      })}

      {/* 重置按钮 */}
      <div className={styles.resetArea}>
        <GlassButton variant="secondary" size="sm" onClick={() => shortcutRegistry.resetAll()}>
          <Icon name="refresh" size="sm" />
          {t("settings.shortcutsReset")}
        </GlassButton>
      </div>
    </div>
  );
}
