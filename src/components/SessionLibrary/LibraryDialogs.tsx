import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Folder, Tag } from "../../core/session-library";
import { normalizeLibraryName } from "../../core/session-library";
import { formatAppError } from "../../utils/appError";
import GlassButton from "../common/GlassButton";
import { useModalFocus } from "../common/useModalFocus";
import styles from "./SessionLibrary.module.css";

function useDialogFocus(open: boolean, busy: boolean, onDismiss: () => void, focusKey?: string) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, { open, busy, onDismiss, focusKey });
  return ref;
}

/* -------------------------------------------------------------------------- */
/* Text prompt: folder create/rename, asset rename, tag create/rename          */
/* -------------------------------------------------------------------------- */

interface LibraryNameDialogProps {
  open: boolean;
  title: string;
  label: string;
  confirmLabel: string;
  initialValue?: string;
  existingNames?: readonly string[];
  duplicateMessage?: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (value: string) => void;
}

export function LibraryNameDialog({
  open,
  title,
  label,
  confirmLabel,
  initialValue = "",
  existingNames,
  duplicateMessage,
  busy = false,
  onCancel,
  onConfirm,
}: LibraryNameDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const ref = useDialogFocus(open, busy, onCancel, title);

  useEffect(() => {
    if (!open) return;
    setValue(initialValue);
    setError(null);
  }, [open, initialValue, title]);

  const submit = useCallback(() => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError(t("sessionLibrary.nameRequired"));
      return;
    }
    if (existingNames && duplicateMessage) {
      const normalized = normalizeLibraryName(trimmed).toLowerCase();
      const duplicate = existingNames.some(name => normalizeLibraryName(name).toLowerCase() === normalized);
      if (duplicate) {
        setError(duplicateMessage);
        return;
      }
    }
    onConfirm(trimmed);
  }, [value, existingNames, duplicateMessage, onConfirm, t]);

  if (!open) return null;
  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={ref}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{title}</h3>
        <div className={styles.dialogField}>
          <label className={styles.dialogLabel} htmlFor={inputId}>{label}</label>
          <input
            id={inputId}
            data-testid="library-dialog-input"
            data-modal-focus
            className={`${styles.dialogInput} liquid-glass-input`}
            type="text"
            value={value}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={event => { setValue(event.target.value); setError(null); }}
            onKeyDown={event => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
        {error && <div className={styles.dialogError} role="alert">{error}</div>}
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onCancel} disabled={busy} data-modal-focus={undefined}>
            {t("common.cancel")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="primary"
            data-testid="library-dialog-confirm"
            onClick={submit}
            disabled={busy}
            loading={busy}
          >
            {confirmLabel}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Destination picker: move asset(s) or folder to a folder / root             */
/* -------------------------------------------------------------------------- */

export interface DestinationOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface LibraryDestinationDialogProps {
  open: boolean;
  title: string;
  label: string;
  options: DestinationOption[];
  initialValue: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (value: string) => void;
}

export function LibraryDestinationDialog({
  open,
  title,
  label,
  options,
  initialValue,
  busy = false,
  onCancel,
  onConfirm,
}: LibraryDestinationDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const selectId = useId();
  const [value, setValue] = useState(initialValue);
  const ref = useDialogFocus(open, busy, onCancel, title);

  useEffect(() => {
    if (open) setValue(initialValue);
  }, [open, initialValue, title]);

  if (!open) return null;
  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={ref}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{title}</h3>
        <div className={styles.dialogField}>
          <label className={styles.dialogLabel} htmlFor={selectId}>{label}</label>
          <select
            id={selectId}
            data-testid="library-destination-select"
            data-modal-focus
            className={`${styles.dialogInput} liquid-glass-input liquid-glass-select`}
            value={value}
            disabled={busy}
            onChange={event => setValue(event.target.value)}
          >
            {options.map(option => (
              <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
            ))}
          </select>
        </div>
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="primary"
            data-testid="library-dialog-confirm"
            onClick={() => onConfirm(value)}
            disabled={busy}
            loading={busy}
          >
            {t("sessionLibrary.moveAction")}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Tags editor: toggle/add tags for one or many assets                        */
/* -------------------------------------------------------------------------- */

interface LibraryTagsDialogProps {
  open: boolean;
  count: number;
  tags: Tag[];
  /** Selected asset ids → their current tag names. */
  initialTagNamesByAsset: Record<string, string[]>;
  busy?: boolean;
  onCancel: () => void;
  /** Final tag names for each selected asset (only assets whose set changed are included). */
  onConfirm: (tagNamesByAsset: Record<string, string[]>) => void;
  createTag: (name: string) => Promise<Tag>;
}

export function LibraryTagsDialog({
  open,
  count,
  tags,
  initialTagNamesByAsset,
  busy = false,
  onCancel,
  onConfirm,
  createTag,
}: LibraryTagsDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const inputId = useId();
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [newTagName, setNewTagName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const ref = useDialogFocus(open, busy || creating, onCancel, "tags");

  const assetIds = useMemo(() => Object.keys(initialTagNamesByAsset), [initialTagNamesByAsset]);
  const initialSignature = JSON.stringify(initialTagNamesByAsset);

  const computeCommon = useCallback((source: Record<string, string[]>): Set<string> => {
    const lists = Object.keys(source).map(id => source[id] ?? []);
    if (lists.length === 0) return new Set<string>();
    return new Set(lists[0].filter(name => lists.every(list => list.includes(name))));
  }, []);

  useEffect(() => {
    if (!open) return;
    setChecked(computeCommon(initialTagNamesByAsset));
    setNewTagName("");
    setError(null);
    setCreating(false);
    // Reset only when the dialog opens or the target asset set changes; parent
    // re-renders while typing must not clear the user's toggles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSignature, computeCommon]);

  const toggle = useCallback((name: string) => {
    setChecked(previous => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const handleAddTag = useCallback(async () => {
    const name = newTagName.trim();
    if (!name) return;
    setError(null);
    setCreating(true);
    try {
      let existing = tags.find(tag => normalizeLibraryName(tag.name).toLowerCase() === normalizeLibraryName(name).toLowerCase());
      if (!existing) existing = await createTag(name);
      setChecked(previous => new Set(previous).add(existing!.name));
      setNewTagName("");
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setCreating(false);
    }
  }, [newTagName, tags, createTag]);

  const submit = useCallback(() => {
    if (busy) return;
    const initialCommon = computeCommon(initialTagNamesByAsset);
    const added = [...checked].filter(name => !initialCommon.has(name));
    const removed = [...initialCommon].filter(name => !checked.has(name));
    const changes: Record<string, string[]> = {};
    for (const assetId of assetIds) {
      const current = initialTagNamesByAsset[assetId] ?? [];
      const next = current.filter(name => !removed.includes(name));
      for (const name of added) if (!next.includes(name)) next.push(name);
      const same = next.length === current.length && next.every(name => current.includes(name));
      if (!same) changes[assetId] = next;
    }
    onConfirm(changes);
  }, [busy, checked, computeCommon, initialTagNamesByAsset, assetIds, onConfirm]);

  if (!open) return null;
  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && !creating && event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={ref}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || creating || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("sessionLibrary.tagsTitle")}</h3>
        <p className={styles.dialogText}>{t("sessionLibrary.tagsDescription", { count })}</p>
        <div className={styles.tagList}>
          {tags.length === 0 && <div className={styles.dialogHint}>{t("sessionLibrary.noTags")}</div>}
          {tags.map(tag => (
            <label key={tag.id} className={styles.tagOption}>
              <input
                type="checkbox"
                checked={checked.has(tag.name)}
                onChange={() => toggle(tag.name)}
                disabled={busy}
              />
              <span>{tag.name}</span>
            </label>
          ))}
        </div>
        <div className={styles.dialogField}>
          <label className={styles.dialogLabel} htmlFor={inputId}>{t("sessionLibrary.addTag")}</label>
          <div className={styles.inlineRow}>
            <input
              id={inputId}
              data-testid="library-tag-input"
              className={`${styles.dialogInput} liquid-glass-input`}
              type="text"
              value={newTagName}
              placeholder={t("sessionLibrary.addTagPlaceholder")}
              disabled={busy || creating}
              onChange={event => { setNewTagName(event.target.value); setError(null); }}
              onKeyDown={event => {
                if (event.key === "Enter") { event.preventDefault(); void handleAddTag(); }
              }}
            />
            <GlassButton type="button" size="sm" onClick={() => void handleAddTag()} disabled={!newTagName.trim() || busy || creating}>
              {t("sessionLibrary.addTag")}
            </GlassButton>
          </div>
        </div>
        {error && <div className={styles.dialogError} role="alert">{error}</div>}
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="primary"
            data-testid="library-dialog-confirm"
            onClick={submit}
            disabled={busy}
            loading={busy}
          >
            {t("sessionLibrary.saveAction")}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Non-empty folder delete: move contents up (default) or recursive delete     */
/* -------------------------------------------------------------------------- */

interface LibraryDeleteFolderDialogProps {
  open: boolean;
  folder: Folder | null;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (recursive: boolean) => void;
}

export function LibraryDeleteFolderDialog({
  open,
  folder,
  busy = false,
  onCancel,
  onConfirm,
}: LibraryDeleteFolderDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const [mode, setMode] = useState<"move" | "recursive">("move");
  const ref = useDialogFocus(open, busy, onCancel, folder?.id ?? "folder-delete");

  useEffect(() => {
    if (open) setMode("move");
  }, [open, folder?.id]);

  if (!open || !folder) return null;
  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && event.target === event.currentTarget) onCancel(); }}
    >
      <div
        ref={ref}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("sessionLibrary.deleteFolderTitle")}</h3>
        <p className={styles.dialogText}>{t("sessionLibrary.deleteFolderMessage", { name: folder.name })}</p>
        <div className={styles.optionList} role="radiogroup" aria-labelledby={titleId}>
          <label className={styles.optionItem}>
            <input
              type="radio"
              name={`folder-delete-${folder.id}`}
              checked={mode === "move"}
              onChange={() => setMode("move")}
              data-modal-focus
              disabled={busy}
            />
            <span>
              <span className={styles.optionTitle}>{t("sessionLibrary.moveChildrenUp")}</span>
              <span className={styles.optionHint}>{t("sessionLibrary.moveChildrenUpHint")}</span>
            </span>
          </label>
          <label className={styles.optionItem}>
            <input
              type="radio"
              name={`folder-delete-${folder.id}`}
              checked={mode === "recursive"}
              onChange={() => setMode("recursive")}
              disabled={busy}
            />
            <span>
              <span className={styles.optionTitle}>{t("sessionLibrary.deleteRecursively")}</span>
              <span className={styles.optionHint}>{t("sessionLibrary.deleteRecursivelyHint")}</span>
            </span>
          </label>
        </div>
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="danger"
            data-testid="library-dialog-confirm"
            onClick={() => onConfirm(mode === "recursive")}
            disabled={busy}
            loading={busy}
          >
            {t("sessionLibrary.delete")}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
