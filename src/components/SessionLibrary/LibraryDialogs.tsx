import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { Folder, Tag } from "../../core/session-library";
import { normalizeLibraryName } from "../../core/session-library";
import {
  buildLibraryTagEditResult,
  computeLibraryTagStates,
  type LibraryTagEditResult,
  type LibraryTagTriState,
} from "../../core/session-library-batch";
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
  /** Batch patch for one transaction plus final names for the single-asset editor. */
  onConfirm: (result: LibraryTagEditResult) => void;
  createTag: (name: string) => Promise<Tag>;
}

function TriStateTagCheckbox({
  state,
  disabled,
  onChange,
}: {
  state: LibraryTagTriState;
  disabled: boolean;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={state === "all"}
      aria-checked={state === "some" ? "mixed" : state === "all"}
      disabled={disabled}
      onChange={onChange}
    />
  );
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
  const [desiredByTag, setDesiredByTag] = useState<Record<string, LibraryTagTriState>>({});
  const [createdTagNames, setCreatedTagNames] = useState<string[]>([]);
  const [newTagName, setNewTagName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const ref = useDialogFocus(open, busy || creating, onCancel, "tags");

  const assetIds = useMemo(() => Object.keys(initialTagNamesByAsset), [initialTagNamesByAsset]);
  const initialSignature = JSON.stringify(initialTagNamesByAsset);
  const initialStates = useMemo(
    () => computeLibraryTagStates(assetIds, initialTagNamesByAsset),
    [assetIds, initialTagNamesByAsset],
  );

  useEffect(() => {
    if (!open) return;
    const states = computeLibraryTagStates(assetIds, initialTagNamesByAsset);
    const next: Record<string, LibraryTagTriState> = {};
    for (const tag of tags) next[tag.name] = states[tag.name] ?? "none";
    for (const [name, state] of Object.entries(states)) {
      if (next[name] === undefined) next[name] = state;
    }
    setDesiredByTag(next);
    setCreatedTagNames([]);
    setNewTagName("");
    setError(null);
    setCreating(false);
    // Reset only when the dialog opens or the target asset set changes; parent
    // re-renders while typing must not clear the user's toggles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialSignature]);

  const tagNames = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string) => {
      const name = raw.trim().replace(/\s+/g, " ");
      if (!name) return;
      const key = name.toLocaleLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      names.push(name);
    };
    for (const tag of tags) add(tag.name);
    for (const name of Object.keys(initialStates)) add(name);
    for (const name of createdTagNames) add(name);
    return names;
  }, [tags, initialStates, createdTagNames]);

  const toggleTag = useCallback((name: string) => {
    setDesiredByTag(previous => {
      const current = previous[name] ?? initialStates[name] ?? "none";
      return { ...previous, [name]: current === "all" ? "none" : "all" };
    });
  }, [initialStates]);

  const handleAddTag = useCallback(async () => {
    const name = newTagName.trim();
    if (!name) return;
    setError(null);
    setCreating(true);
    try {
      let existing = tags.find(tag => normalizeLibraryName(tag.name).toLowerCase() === normalizeLibraryName(name).toLowerCase());
      if (!existing) existing = await createTag(name);
      const displayName = existing.name;
      setCreatedTagNames(previous => previous.some(
        item => item.toLocaleLowerCase() === displayName.toLocaleLowerCase(),
      ) ? previous : [...previous, displayName]);
      setDesiredByTag(previous => ({ ...previous, [displayName]: "all" }));
      setNewTagName("");
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setCreating(false);
    }
  }, [newTagName, tags, createTag]);

  const submit = useCallback(() => {
    if (busy) return;
    onConfirm(buildLibraryTagEditResult(assetIds, initialTagNamesByAsset, desiredByTag));
  }, [busy, initialTagNamesByAsset, desiredByTag, assetIds, onConfirm]);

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
        <p className={styles.dialogHint}>{t("sessionLibrary.tagsMixedHint")}</p>
        <div className={styles.tagList}>
          {tagNames.length === 0 && <div className={styles.dialogHint}>{t("sessionLibrary.noTags")}</div>}
          {tagNames.map(name => {
            const state = desiredByTag[name] ?? initialStates[name] ?? "none";
            return (
            <label
              key={name}
              className={`${styles.tagOption} ${state === "some" ? styles.tagOptionMixed : ""}`}
              data-tag-state={state}
            >
              <TriStateTagCheckbox state={state} disabled={busy} onChange={() => toggleTag(name)} />
              <span>{name}</span>
              {state === "some" && <span className={styles.tagMixedBadge}>{t("sessionLibrary.tagsMixed")}</span>}
            </label>
            );
          })}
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
