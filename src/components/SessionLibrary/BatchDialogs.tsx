import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import { useToast } from "../../context/ToastContext";
import GlassButton from "../common/GlassButton";
import { useModalFocus } from "../common/useModalFocus";
import {
  EMPTY_BATCH_EDIT_DRAFT,
  batchPatchChangesConfig,
  buildBatchExpectedRevisions,
  buildBatchUpdatePatch,
  hasBatchPatch,
  normalizeTagInput,
  type BatchEditDraft,
} from "../../core/session-library-batch";
import type { BatchConnectPlan, BatchConnectPlanItem, BatchUpdatePatch } from "../../core/session-library";
import { formatAppError } from "../../utils/appError";
import styles from "./SessionLibrary.module.css";

/* -------------------------------------------------------------------------- */
/* Batch edit (D40): checked fields only, preview, optional revision guard     */
/* -------------------------------------------------------------------------- */

interface BatchEditDialogProps {
  open: boolean;
  assetIds: string[];
  onClose: () => void;
  onDone?: () => void;
}

export function BatchEditDialog({ open, assetIds, onClose, onDone }: BatchEditDialogProps) {
  const { t } = useTranslation();
  const { snapshot, service } = useSessionLibrary();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [draft, setDraft] = useState<BatchEditDraft>(EMPTY_BATCH_EDIT_DRAFT);
  const [addTagsText, setAddTagsText] = useState("");
  const [removeTagsText, setRemoveTagsText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const idsSignature = assetIds.join("\u0000");
  useModalFocus(dialogRef, { open, busy, onDismiss: onClose, focusKey: "batch-edit" });

  useEffect(() => {
    if (!open) return;
    setDraft(EMPTY_BATCH_EDIT_DRAFT);
    setAddTagsText("");
    setRemoveTagsText("");
    setError(null);
    setBusy(false);
  }, [open, idsSignature]);

  const summaries = useMemo(() => new Map((snapshot?.sessions ?? []).map(session => [session.id, session])), [snapshot]);
  const missingIds = useMemo(() => assetIds.filter(id => !summaries.has(id)), [assetIds, summaries]);
  const missingFolders = useMemo(
    () => Boolean(draft.folderEnabled && draft.folderId && !(snapshot?.folders ?? []).some(folder => folder.id === draft.folderId)),
    [draft.folderEnabled, draft.folderId, snapshot],
  );
  const folderName = useMemo(
    () => (draft.folderId ? (snapshot?.folders ?? []).find(folder => folder.id === draft.folderId)?.name ?? "" : ""),
    [draft.folderId, snapshot],
  );
  const patch = useMemo<BatchUpdatePatch>(() => buildBatchUpdatePatch({
    ...draft,
    addTags: addTagsText.split(","),
    removeTags: removeTagsText.split(","),
  }), [draft, addTagsText, removeTagsText]);

  const update = useCallback(<K extends keyof BatchEditDraft>(key: K, value: BatchEditDraft[K]) => {
    setDraft(previous => ({ ...previous, [key]: value }));
    setError(null);
  }, []);

  const previewLines = useMemo(() => {
    const lines: string[] = [];
    if (patch.folderId !== undefined) lines.push(t("batch.preview.folder", { name: folderName || t("sessionLibrary.moveToRoot") }));
    if (patch.favorite !== undefined) lines.push(patch.favorite ? t("batch.preview.favoriteOn") : t("batch.preview.favoriteOff"));
    if (patch.addTags?.length) lines.push(t("batch.preview.addTags", { tags: patch.addTags.join(", ") }));
    if (patch.removeTags?.length) lines.push(t("batch.preview.removeTags", { tags: patch.removeTags.join(", ") }));
    if (patch.transferEnabled !== undefined) lines.push(patch.transferEnabled ? t("batch.preview.transferOn") : t("batch.preview.transferOff"));
    if (patch.sendBarEnabled !== undefined) lines.push(patch.sendBarEnabled ? t("batch.preview.sendBarOn") : t("batch.preview.sendBarOff"));
    return lines;
  }, [patch, folderName, t]);

  const submit = useCallback(async () => {
    if (busy) return;
    setError(null);
    if (missingIds.length > 0) { setError(t("batch.missingAssets", { count: missingIds.length })); return; }
    if (missingFolders) { setError(t("batch.invalidFolder")); return; }
    if (draft.addTagsEnabled && normalizeTagInput(addTagsText.split(",")).length === 0) { setError(t("batch.addTagsRequired")); return; }
    if (draft.removeTagsEnabled && normalizeTagInput(removeTagsText.split(",")).length === 0) { setError(t("batch.removeTagsRequired")); return; }
    if (!hasBatchPatch(patch)) { setError(t("batch.nothingSelected")); return; }
    let expectedRevisions: Record<string, number> | undefined;
    if (batchPatchChangesConfig(patch)) {
      expectedRevisions = buildBatchExpectedRevisions(assetIds, summaries);
      if (!expectedRevisions) { setError(t("batch.revisionMissing")); return; }
    }
    setBusy(true);
    try {
      await service.batchUpdate(assetIds, patch, expectedRevisions);
      showToast("success", t("batch.updated", { count: assetIds.length }));
      onDone?.();
      onClose();
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setBusy(false);
    }
  }, [busy, missingIds.length, missingFolders, draft.addTagsEnabled, draft.removeTagsEnabled, addTagsText, removeTagsText, patch, assetIds, summaries, service, showToast, onDone, onClose, t]);

  if (!open) return null;
  const targetNames = assetIds.map(id => summaries.get(id)?.name).filter((name): name is string => Boolean(name));
  const shownNames = targetNames.slice(0, 6);
  const extraNames = targetNames.length - shownNames.length;

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.batchDialog} liquid-glass`}
        data-testid="batch-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("batch.editTitle", { count: assetIds.length })}</h3>
        <p className={styles.dialogText}>{t("batch.editDescription")}</p>
        <div className={styles.batchTargets}>
          <span className={styles.dialogSectionTitle}>{t("batch.affectedAssets", { count: assetIds.length })}</span>
          <span className={styles.batchTargetNames}>
            {shownNames.join(" · ")}{extraNames > 0 ? ` · +${extraNames}` : ""}
          </span>
        </div>

        <div className={styles.batchFields}>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-folder" checked={draft.folderEnabled} onChange={event => update("folderEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.folder")}</span>
            </label>
            <select
              data-testid="batch-edit-folder"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input liquid-glass-select`}
              value={draft.folderId ?? ""}
              disabled={!draft.folderEnabled || busy}
              onChange={event => update("folderId", event.target.value || null)}
            >
              <option value="">{t("sessionLibrary.moveToRoot")}</option>
              {(snapshot?.folders ?? []).map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
            </select>
          </div>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-add-tags" checked={draft.addTagsEnabled} onChange={event => update("addTagsEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.addTags")}</span>
            </label>
            <input
              data-testid="batch-edit-add-tags"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input`}
              type="text"
              placeholder={t("batch.addTagsPlaceholder")}
              value={addTagsText}
              disabled={!draft.addTagsEnabled || busy}
              onChange={event => { setAddTagsText(event.target.value); setError(null); }}
            />
          </div>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-remove-tags" checked={draft.removeTagsEnabled} onChange={event => update("removeTagsEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.removeTags")}</span>
            </label>
            <input
              data-testid="batch-edit-remove-tags"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input`}
              type="text"
              placeholder={t("batch.removeTagsPlaceholder")}
              value={removeTagsText}
              disabled={!draft.removeTagsEnabled || busy}
              onChange={event => { setRemoveTagsText(event.target.value); setError(null); }}
            />
          </div>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-favorite" checked={draft.favoriteEnabled} onChange={event => update("favoriteEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.favorite")}</span>
            </label>
            <select
              data-testid="batch-edit-favorite"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input liquid-glass-select`}
              value={draft.favoriteValue ? "on" : "off"}
              disabled={!draft.favoriteEnabled || busy}
              onChange={event => update("favoriteValue", event.target.value === "on")}
            >
              <option value="on">{t("batch.value.favoriteOn")}</option>
              <option value="off">{t("batch.value.favoriteOff")}</option>
            </select>
          </div>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-transfer" checked={draft.transferEnabledEnabled} onChange={event => update("transferEnabledEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.transferEnabled")}</span>
            </label>
            <select
              data-testid="batch-edit-transfer"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input liquid-glass-select`}
              value={draft.transferEnabled ? "on" : "off"}
              disabled={!draft.transferEnabledEnabled || busy}
              onChange={event => update("transferEnabled", event.target.value === "on")}
            >
              <option value="on">{t("batch.value.on")}</option>
              <option value="off">{t("batch.value.off")}</option>
            </select>
          </div>
          <div className={styles.batchFieldBlock}>
            <label className={styles.batchCheck}>
              <input type="checkbox" data-testid="batch-field-sendbar" checked={draft.sendBarEnabledEnabled} onChange={event => update("sendBarEnabledEnabled", event.target.checked)} disabled={busy} />
              <span>{t("batch.field.sendBarEnabled")}</span>
            </label>
            <select
              data-testid="batch-edit-sendbar"
              className={`${styles.dialogInput} ${styles.batchControl} liquid-glass-input liquid-glass-select`}
              value={draft.sendBarEnabled ? "on" : "off"}
              disabled={!draft.sendBarEnabledEnabled || busy}
              onChange={event => update("sendBarEnabled", event.target.value === "on")}
            >
              <option value="on">{t("batch.value.on")}</option>
              <option value="off">{t("batch.value.off")}</option>
            </select>
          </div>
        </div>

        <div className={styles.batchPreview}>
          <div className={styles.dialogSectionTitle}>{t("batch.previewTitle")}</div>
          {previewLines.length === 0 ? (
            <div className={styles.dialogHint}>{t("batch.previewEmpty")}</div>
          ) : (
            <ul className={styles.batchPreviewList}>
              {previewLines.map(line => <li key={line}>{line}</li>)}
            </ul>
          )}
          {batchPatchChangesConfig(patch) && (
            <div className={styles.dialogHint}>{t("batch.revisionGuardHint")}</div>
          )}
          {missingIds.length > 0 && (
            <div className={styles.dialogError} role="alert">{t("batch.missingAssets", { count: missingIds.length })}</div>
          )}
          {missingFolders && (
            <div className={styles.dialogError} role="alert">{t("batch.invalidFolder")}</div>
          )}
        </div>

        {error && <div className={styles.dialogError} role="alert">{error}</div>}

        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onClose} disabled={busy} data-modal-focus>
            {t("common.cancel")}
          </GlassButton>
          <GlassButton
            type="button"
            variant="primary"
            data-testid="batch-edit-submit"
            onClick={() => void submit()}
            disabled={busy || missingIds.length > 0 || missingFolders}
            loading={busy}
          >
            {busy ? t("batch.applying") : t("batch.apply")}
          </GlassButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Batch connect (D17): server plan preview, capacity recheck, bounded pool    */
/* -------------------------------------------------------------------------- */

interface BatchConnectDialogProps {
  open: boolean;
  assetIds: string[];
  onClose: () => void;
}

interface BatchConnectResultRow {
  savedSessionId: string;
  name: string;
  outcome: "success" | "failed" | "skipped";
  reason: string;
}

const CONNECT_CONCURRENCY = 3;

function planStatusLabel(t: TFunction, item: BatchConnectPlanItem): string {
  switch (item.status) {
    case "already_open": return t("batch.status.alreadyOpen");
    case "over_capacity": return t("batch.status.overCapacity");
    case "not_found": return t("batch.status.notFound");
    case "invalid": return t("batch.status.invalid", { reason: item.reason ?? "" });
    default: return t("batch.status.executable");
  }
}

export function BatchConnectDialog({ open, assetIds, onClose }: BatchConnectDialogProps) {
  const { t } = useTranslation();
  const { snapshot, service } = useSessionLibrary();
  const { openAsset } = useSplitLayout();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [phase, setPhase] = useState<"loading" | "ready" | "error" | "running" | "done">("loading");
  const [plan, setPlan] = useState<BatchConnectPlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [results, setResults] = useState<BatchConnectResultRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const requestRef = useRef(0);
  const cancelRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRequestedRef.current = true;
    };
  }, []);
  const idsSignature = assetIds.join("\u0000");
  useModalFocus(dialogRef, { open, busy, onDismiss: onClose, focusKey: `batch-connect:${phase}` });

  const nameById = useMemo(() => new Map((snapshot?.sessions ?? []).map(session => [session.id, session.name])), [snapshot]);
  const displayName = useCallback((id: string, fallback?: string) => nameById.get(id) ?? fallback ?? id, [nameById]);

  const loadPlan = useCallback(async () => {
    const requestId = ++requestRef.current;
    setPhase("loading");
    setError(null);
    setResults([]);
    try {
      const nextPlan = await service.batchConnectPlan(assetIds);
      if (requestId !== requestRef.current) return;
      setPlan(nextPlan);
      setSelected(new Set(nextPlan.items.filter(item => item.status === "executable").map(item => item.savedSessionId)));
      setPhase("ready");
    } catch (cause) {
      if (requestId !== requestRef.current) return;
      setError(formatAppError(cause));
      setPhase("error");
    }
  }, [assetIds, service]);

  useEffect(() => {
    if (!open) return;
    setPlan(null);
    setSelected(new Set());
    setBusy(false);
    setResults([]);
    void loadPlan();
    return () => { requestRef.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, idsSignature]);

  const toggle = (id: string) => {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const execute = useCallback(async () => {
    if (busy) return;
    const chosenIds = assetIds.filter(id => selected.has(id));
    if (chosenIds.length === 0) return;
    setBusy(true);
    setCancelling(false);
    cancelRequestedRef.current = false;
    setError(null);
    setResults([]);
    setPhase("running");
    // Capacity/duplicate state can change between preview and confirm: re-plan
    // against the server before any connection starts.
    let latestPlan: BatchConnectPlan;
    try {
      latestPlan = await service.batchConnectPlan(chosenIds);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(formatAppError(cause));
      setPhase("ready");
      setBusy(false);
      return;
    }
    if (!mountedRef.current) return;
    setPlan(latestPlan);
    const latestById = new Map(latestPlan.items.map(item => [item.savedSessionId, item]));
    const initialResults: BatchConnectResultRow[] = [];
    const executable: BatchConnectPlanItem[] = [];
    let remainingSlots = Math.max(0, latestPlan.slots);
    for (const id of chosenIds) {
      const item = latestById.get(id);
      if (!item) {
        initialResults.push({ savedSessionId: id, name: displayName(id), outcome: "skipped", reason: t("batch.status.notFound") });
        continue;
      }
      if (item.status === "executable" && remainingSlots > 0) {
        remainingSlots -= 1;
        executable.push(item);
      } else {
        const reason = item.status === "executable" ? t("batch.status.overCapacity") : planStatusLabel(t, item);
        initialResults.push({ savedSessionId: id, name: displayName(id, item.name), outcome: "skipped", reason });
      }
    }
    const queue = [...executable];
    const runResults: BatchConnectResultRow[] = [];
    const publishProgress = () => {
      if (!mountedRef.current) return;
      const byId = new Map<string, BatchConnectResultRow>();
      for (const row of [...initialResults, ...runResults]) byId.set(row.savedSessionId, row);
      setResults(chosenIds.map(id => byId.get(id)).filter((row): row is BatchConnectResultRow => Boolean(row)));
    };
    publishProgress();
    const worker = async () => {
      while (queue.length > 0) {
        if (cancelRequestedRef.current) {
          const item = queue.shift();
          if (!item) break;
          runResults.push({
            savedSessionId: item.savedSessionId,
            name: displayName(item.savedSessionId, item.name),
            outcome: "skipped",
            reason: t("common.cancel"),
          });
          publishProgress();
          continue;
        }
        const item = queue.shift();
        if (!item) break;
        try {
          const ok = await openAsset(item.savedSessionId, { newInstance: true });
          runResults.push({
            savedSessionId: item.savedSessionId,
            name: displayName(item.savedSessionId, item.name),
            outcome: ok ? "success" : "failed",
            reason: ok ? "" : t("batch.connectFailed"),
          });
        } catch (cause) {
          runResults.push({
            savedSessionId: item.savedSessionId,
            name: displayName(item.savedSessionId, item.name),
            outcome: "failed",
            reason: formatAppError(cause),
          });
        }
        publishProgress();
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONNECT_CONCURRENCY, Math.max(1, executable.length)) }, () => worker()));
    if (!mountedRef.current) return;
    const allById = new Map<string, BatchConnectResultRow>();
    for (const row of [...initialResults, ...runResults]) allById.set(row.savedSessionId, row);
    const ordered = chosenIds.map(id => allById.get(id)).filter((row): row is BatchConnectResultRow => Boolean(row));
    setResults(ordered);
    setPhase("done");
    setBusy(false);
    setCancelling(false);
    const okCount = ordered.filter(row => row.outcome === "success").length;
    const failCount = ordered.filter(row => row.outcome === "failed").length;
    showToast(failCount > 0 || okCount === 0 ? "warning" : "success", t("batch.connectFinished", { succeeded: okCount, failed: failCount, skipped: ordered.length - okCount - failCount }));
  }, [assetIds, selected, busy, service, displayName, t, openAsset, showToast]);

  // Every hook above must run on every render: returning before `execute` made
  // opening this dialog add one useCallback to the hook list and crashed the
  // whole app with React #310 on the first selection-bar "connect" action.
  if (!open) return null;

  const executableIds = plan?.items.filter(item => item.status === "executable").map(item => item.savedSessionId) ?? [];
  const skippedItems = plan?.items.filter(item => item.status !== "executable") ?? [];
  const selectedCount = executableIds.filter(id => selected.has(id)).length;

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => { if (!busy && phase !== "running" && event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.batchDialog} liquid-glass`}
        data-testid="batch-connect-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={phase === "loading" || busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("batch.connectTitle", { count: assetIds.length })}</h3>

        {phase === "loading" && <div className={styles.dialogHint}>{t("batch.planLoading")}</div>}

        {phase === "error" && (
          <>
            <div className={styles.dialogError} role="alert">{error ?? t("batch.planFailed")}</div>
            <div className={styles.dialogActions}>
              <GlassButton type="button" variant="ghost" onClick={onClose}>{t("common.close")}</GlassButton>
              <GlassButton type="button" variant="primary" data-testid="batch-connect-retry" onClick={() => void loadPlan()}>{t("sessionLibrary.retry")}</GlassButton>
            </div>
          </>
        )}

        {(phase === "ready" || phase === "running" || phase === "done") && plan && (
          <>
            <p className={styles.dialogText}>
              {t("batch.capacitySummary", { active: plan.activeRoots, capacity: plan.capacity, slots: plan.slots })}
            </p>
            {plan.duplicateTargetIds.length > 0 && (
              <div className={styles.dialogWarning} role="status">
                {t("batch.duplicateTargets", { names: plan.duplicateTargetIds.map(id => displayName(id)).join("、") })}
              </div>
            )}
            {error && <div className={styles.dialogError} role="alert">{error}</div>}

            {phase !== "done" && (
              <>
                <div className={styles.dialogSection}>
                  <div className={styles.dialogSectionTitle}>{t("batch.executableHeading", { count: executableIds.length })}</div>
                  {executableIds.length === 0 ? (
                    <div className={styles.dialogHint}>{t("batch.noExecutable")}</div>
                  ) : (
                    <ul className={styles.batchItemList}>
                      {plan.items.filter(item => item.status === "executable").map(item => (
                        <li key={item.savedSessionId} className={styles.batchItemRow} data-testid={`batch-connect-item-${item.savedSessionId}`}>
                          <label className={styles.batchCheck}>
                            <input
                              type="checkbox"
                              checked={selected.has(item.savedSessionId)}
                              onChange={() => toggle(item.savedSessionId)}
                              disabled={busy}
                            />
                            <span>{displayName(item.savedSessionId, item.name)}</span>
                          </label>
                          <span className={styles.batchItemMeta}>{t("batch.status.executable")}{item.reason === "duplicate_target" ? ` · ${t("batch.reason.duplicateTarget")}` : ""}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {skippedItems.length > 0 && (
                  <div className={styles.dialogSection}>
                    <div className={styles.dialogSectionTitle}>{t("batch.skippedHeading", { count: skippedItems.length })}</div>
                    <ul className={styles.batchItemList}>
                      {skippedItems.map(item => (
                        <li key={item.savedSessionId} className={styles.batchItemRow} data-testid={`batch-connect-skipped-${item.savedSessionId}`}>
                          <span className={styles.batchItemName}>{displayName(item.savedSessionId, item.name)}</span>
                          <span className={styles.batchItemMeta}>
                            {planStatusLabel(t, item)}
                            {item.status === "already_open" && item.existingSessionIds.length > 0
                              ? ` · ${t("batch.existingInstances", { ids: item.existingSessionIds.join(", ") })}`
                              : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

            {phase === "running" && (
              <>
                <div className={styles.dialogHint} role="status">
                  {t("batch.connectingProgress")} ({results.length}/{selectedCount})
                </div>
                {results.length > 0 && (
                  <ul className={styles.batchItemList}>
                    {results.map(row => (
                      <li key={row.savedSessionId} className={styles.batchItemRow} data-outcome={row.outcome}>
                        <span className={styles.batchItemName}>{row.name}</span>
                        <span className={styles.batchItemMeta}>
                          {t(`batch.outcome.${row.outcome}`)}{row.reason ? ` · ${row.reason}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className={styles.dialogActions}>
                  <GlassButton
                    type="button"
                    variant="ghost"
                    data-testid="batch-connect-cancel"
                    disabled={cancelling}
                    onClick={() => {
                      cancelRequestedRef.current = true;
                      setCancelling(true);
                    }}
                  >
                    {t("common.cancel")}
                  </GlassButton>
                </div>
              </>
            )}

            {phase === "done" && (
              <>
                <div className={styles.dialogSection}>
                  <div className={styles.dialogSectionTitle}>{t("batch.resultsHeading")}</div>
                  <ul className={styles.batchItemList}>
                    {results.map(row => (
                      <li key={row.savedSessionId} className={styles.batchItemRow} data-testid={`batch-connect-result-${row.savedSessionId}`} data-outcome={row.outcome}>
                        <span className={styles.batchItemName}>{row.name}</span>
                        <span className={styles.batchItemMeta}>
                          {t(`batch.outcome.${row.outcome}`)}{row.reason ? ` · ${row.reason}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className={styles.dialogActions}>
                  <GlassButton type="button" variant="primary" data-testid="batch-connect-close" onClick={onClose} data-modal-focus>
                    {t("common.close")}
                  </GlassButton>
                </div>
              </>
            )}

            {phase === "ready" && (
              <div className={styles.dialogActions}>
                <GlassButton type="button" variant="ghost" onClick={onClose} data-modal-focus>
                  {t("common.cancel")}
                </GlassButton>
                <GlassButton
                  type="button"
                  variant="primary"
                  data-testid="batch-connect-confirm"
                  onClick={() => void execute()}
                  disabled={selectedCount === 0 || busy}
                  loading={busy}
                >
                  {t("batch.connectConfirm", { count: selectedCount })}
                </GlassButton>
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
