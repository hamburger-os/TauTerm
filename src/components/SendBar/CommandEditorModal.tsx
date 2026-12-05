import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { CommandItem, NewlineMode, SendMode } from "./types";
import { buildSendPayload } from "./sendPayload";
import GlassButton from "../common/GlassButton";
import ToolDialog from "../common/ToolDialog";
import styles from "../common/ToolDialog.module.css";

interface CommandEditorModalProps {
  isOpen: boolean;
  editItem: CommandItem | null; // null = 新增, non-null = 编辑
  defaultDelay: number;
  onSave: (item: CommandItem) => Promise<boolean>;
  onClose: () => void;
}

/**
 * 命令编辑弹窗
 *
 * 用于新增或编辑单条命令，包含命令文本、备注、延时候选字段。
 */
export default function CommandEditorModal({
  isOpen,
  editItem,
  defaultDelay,
  onSave,
  onClose,
}: CommandEditorModalProps) {
  const { t } = useTranslation();

  const [command, setCommand] = useState("");
  const [format, setFormat] = useState<SendMode>("text");
  const [newline, setNewline] = useState<NewlineMode>("crlf");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [delay, setDelay] = useState(defaultDelay);

  // 重置表单
  useEffect(() => {
    if (!isOpen) return;
    setFormat(editItem?.format ?? "text");
    setNewline(editItem?.newline ?? "crlf");
    if (editItem) {
      setCommand(editItem.command);
      setNote(editItem.note);
      setDelay(editItem.delay);
    } else {
      setCommand("");
      setNote("");
      setDelay(defaultDelay);
    }
  }, [isOpen, editItem, defaultDelay]);

  const valid = buildSendPayload(command, format, newline) !== null;

  const handleSave = useCallback(async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      const saved = await onSave({
        id: editItem?.id ?? crypto.randomUUID(),
        command,
        format,
        newline: format === "hex" ? "none" : newline,
        note: note.trim(),
        delay: Math.min(60000, Math.max(0, Math.floor(delay))),
      });
      if (saved) onClose();
    } finally {
      setSaving(false);
    }
  }, [valid, saving, command, format, newline, note, delay, editItem, onSave, onClose]);

  const handleEnter = (event: React.KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSave();
    }
  };

  if (!isOpen) return null;

  return (
    <ToolDialog title={t(editItem ? "commandPanel.editCommandTitle" : "commandPanel.addCommandTitle")}
      busy={saving} onClose={onClose} actions={
        <>
          <GlassButton size="md" onClick={onClose} disabled={saving}>{t("common.cancel")}</GlassButton>
          <GlassButton size="md" variant="primary" onClick={() => void handleSave()} disabled={!valid || saving}>
            {t("common.save")}
          </GlassButton>
        </>
      }>
      <label className={styles.field}>
        <span>{t("commandPanel.commandText")}</span>
        <textarea className="liquid-glass-input" data-modal-focus value={command}
          onChange={event => setCommand(event.target.value)} onKeyDown={handleEnter}
          placeholder={t("commandPanel.commandPlaceholder")} rows={3} disabled={saving} />
      </label>
      <label className={styles.field}>
        <span>{t("sendBar.sendMode")}</span>
        <select className="liquid-glass-input liquid-glass-select" value={format}
          onChange={event => setFormat(event.target.value as SendMode)} disabled={saving}>
          <option value="text">{t("sendBar.sendModeText")}</option>
          <option value="hex">{t("sendBar.sendModeHex")}</option>
        </select>
      </label>
      {format === "text" && (
        <label className={styles.field}>
          <span>{t("sendBar.appendNewline")}</span>
          <select className="liquid-glass-input liquid-glass-select" value={newline}
            onChange={event => setNewline(event.target.value as NewlineMode)} disabled={saving}>
            <option value="crlf">{t("sendBar.newline_crlf")}</option>
            <option value="lf">{t("sendBar.newline_lf")}</option>
            <option value="cr">{t("sendBar.newline_cr")}</option>
            <option value="none">{t("sendBar.newline_none")}</option>
          </select>
        </label>
      )}
      <label className={styles.field}>
        <span>{t("commandPanel.note")}</span>
        <input className="liquid-glass-input" type="text" value={note}
          onChange={event => setNote(event.target.value)} onKeyDown={handleEnter}
          placeholder={t("commandPanel.notePlaceholder")} disabled={saving} />
      </label>
      <label className={styles.field}>
        <span>{t("commandPanel.delay")}</span>
        <input className="liquid-glass-input" type="number" value={delay}
          onChange={event => setDelay(Math.max(0, Number(event.target.value)))} onKeyDown={handleEnter}
          min={0} max={60000} step={100} disabled={saving} />
      </label>
    </ToolDialog>
  );
}
