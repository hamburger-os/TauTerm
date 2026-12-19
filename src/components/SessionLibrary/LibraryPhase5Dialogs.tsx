import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { save } from "@tauri-apps/plugin-dialog";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useToast } from "../../context/ToastContext";
import GlassButton from "../common/GlassButton";
import ConfirmDialog from "../common/ConfirmDialog";
import { useModalFocus } from "../common/useModalFocus";
import { getConnectionTypeLabel } from "../Layout/sessionPresentation";
import {
  buildImportDecisions,
  defaultImportActions,
  setAllConflictActions,
  summarizeImportPreview,
} from "../../core/session-library-exchange";
import type {
  ExportResult,
  ExportScope,
  ImportApplyResult,
  ImportConflictDecision,
  ImportPreview,
  TemplateRecord,
} from "../../core/session-library";
import { formatAppError, toAppError } from "../../utils/appError";
import styles from "./SessionLibrary.module.css";

/* -------------------------------------------------------------------------- */
/* Export dialog (D19): selected assets / folder / whole library               */
/* -------------------------------------------------------------------------- */

interface ExportDialogProps {
  open: boolean;
  selectedIds: string[];
  selectedFolderId: string | null;
  onClose: () => void;
}

export function ExportDialog({ open, selectedIds, selectedFolderId, onClose }: ExportDialogProps) {
  const { t } = useTranslation();
  const { snapshot, service } = useSessionLibrary();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [scopeKind, setScopeKind] = useState<"selected" | "folder" | "all">("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  useModalFocus(dialogRef, { open, busy, onDismiss: onClose, focusKey: `export:${result ? "result" : "form"}` });

  const selectedFolder = selectedFolderId ? (snapshot?.folders ?? []).find(folder => folder.id === selectedFolderId) : undefined;
  const selectedExists = selectedIds.length > 0;

  useEffect(() => {
    if (!open) return;
    setScopeKind(selectedExists ? "selected" : selectedFolderId ? "folder" : "all");
    setBusy(false);
    setError(null);
    setResult(null);
  }, [open, selectedExists, selectedFolderId]);

  const submit = useCallback(async () => {
    if (busy) return;
    setError(null);
    let scope: ExportScope;
    if (scopeKind === "selected") {
      if (!selectedExists) { setError(t("exchange.exportNoSelection")); return; }
      scope = { kind: "sessions", ids: [...selectedIds] };
    } else if (scopeKind === "folder") {
      if (!selectedFolderId) { setError(t("exchange.exportNoFolder")); return; }
      scope = { kind: "folder", folderId: selectedFolderId };
    } else {
      scope = { kind: "all" };
    }
    let path: string | null = null;
    try {
      path = await save({
        title: t("exchange.exportChoosePath"),
        defaultPath: "tauterm-sessions.json",
        filters: [{ name: "TauTerm Session Library", extensions: ["json"] }],
      });
    } catch (cause) {
      setError(formatAppError(cause));
      return;
    }
    if (!path) return;
    setBusy(true);
    try {
      const exported = await service.exportLibrary(path, scope);
      setResult(exported);
      showToast("success", t("exchange.exportDone", { sessions: exported.sessionCount, folders: exported.folderCount, tags: exported.tagCount }));
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setBusy(false);
    }
  }, [busy, scopeKind, selectedExists, selectedIds, selectedFolderId, service, showToast, t]);

  if (!open) return null;
  return createPortal(
    <div className={`${styles.overlay} glass-overlay`} onMouseDown={event => { if (!busy && event.target === event.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.batchDialog} liquid-glass`}
        data-testid="export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("exchange.exportTitle")}</h3>
        {result ? (
          <>
            <p className={styles.dialogText}>{t("exchange.exportResultSummary", { sessions: result.sessionCount, folders: result.folderCount, tags: result.tagCount })}</p>
            <div className={styles.dialogHint}>{result.path}</div>
            {result.warnings.length > 0 && (
              <div className={styles.dialogWarning}>
                <div className={styles.dialogSectionTitle}>{t("exchange.warnings")}</div>
                <ul className={styles.batchPreviewList}>{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
              </div>
            )}
            <div className={styles.dialogActions}>
              <GlassButton type="button" variant="primary" data-testid="export-close" onClick={onClose} data-modal-focus>{t("common.close")}</GlassButton>
            </div>
          </>
        ) : (
          <>
            <p className={styles.dialogText}>{t("exchange.exportDescription")}</p>
            <div className={styles.optionList} role="radiogroup" aria-labelledby={titleId}>
              <label className={styles.optionItem}>
                <input type="radio" name="export-scope" data-testid="export-scope-selected" checked={scopeKind === "selected"} disabled={!selectedExists || busy} onChange={() => setScopeKind("selected")} />
                <span>
                  <span className={styles.optionTitle}>{t("exchange.exportSelected", { count: selectedIds.length })}</span>
                  <span className={styles.optionHint}>{t("exchange.exportSelectedHint")}</span>
                </span>
              </label>
              <label className={styles.optionItem}>
                <input type="radio" name="export-scope" data-testid="export-scope-folder" checked={scopeKind === "folder"} disabled={!selectedFolderId || busy} onChange={() => setScopeKind("folder")} />
                <span>
                  <span className={styles.optionTitle}>{t("exchange.exportFolder")}</span>
                  <span className={styles.optionHint}>{selectedFolder ? t("exchange.exportFolderHint", { name: selectedFolder.name }) : t("exchange.exportNoFolderHint")}</span>
                </span>
              </label>
              <label className={styles.optionItem}>
                <input type="radio" name="export-scope" data-testid="export-scope-all" checked={scopeKind === "all"} disabled={busy} onChange={() => setScopeKind("all")} />
                <span>
                  <span className={styles.optionTitle}>{t("exchange.exportAll")}</span>
                  <span className={styles.optionHint}>{t("exchange.exportAllHint", { count: snapshot?.sessions.length ?? 0 })}</span>
                </span>
              </label>
            </div>
            <div className={styles.dialogHint}>{t("exchange.noSecretsNote")}</div>
            {error && <div className={styles.dialogError} role="alert">{error}</div>}
            <div className={styles.dialogActions}>
              <GlassButton type="button" variant="ghost" onClick={onClose} disabled={busy} data-modal-focus>{t("common.cancel")}</GlassButton>
              <GlassButton type="button" variant="primary" data-testid="export-confirm" onClick={() => void submit()} disabled={busy} loading={busy}>
                {busy ? t("exchange.exporting") : t("exchange.exportAction")}
              </GlassButton>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Template manager (D11/D50)                                                  */
/* -------------------------------------------------------------------------- */

interface TemplateManagerDialogProps {
  open: boolean;
  onClose: () => void;
  onUseTemplate: (template: TemplateRecord) => void;
}

export function TemplateManagerDialog({ open, onClose, onUseTemplate }: TemplateManagerDialogProps) {
  const { t } = useTranslation();
  const { service } = useSessionLibrary();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [templates, setTemplates] = useState<TemplateRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TemplateRecord | null>(null);
  const requestRef = useRef(0);
  useModalFocus(dialogRef, { open, busy: busyId !== null, onDismiss: onClose, focusKey: `templates:${pendingDelete ? "confirm" : "list"}` });

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await service.listTemplates();
      if (requestId === requestRef.current) setTemplates(list);
    } catch (cause) {
      if (requestId === requestRef.current) setError(formatAppError(cause));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    if (!open) return;
    setTemplates([]);
    setPendingDelete(null);
    setBusyId(null);
    void load();
    return () => { requestRef.current += 1; };
  }, [open, load]);

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    setBusyId(target.id);
    try {
      await service.deleteTemplate(target.id);
      showToast("success", t("templates.deleted", { name: target.name }));
      await load();
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setBusyId(null);
    }
  }, [pendingDelete, service, showToast, load, t]);

  if (!open) return null;
  return createPortal(
    <div className={`${styles.overlay} glass-overlay`} onMouseDown={event => { if (!busyId && event.target === event.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.batchDialog} liquid-glass`}
        data-testid="template-manager"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={loading || busyId !== null || undefined}
        tabIndex={-1}
      >
        <div className={styles.dialogHeaderRow}>
          <h3 id={titleId} className={styles.dialogTitle}>{t("templates.title")}</h3>
          <GlassButton type="button" size="sm" onClick={() => void load()} disabled={loading || busyId !== null}>
            {t("templates.refresh")}
          </GlassButton>
        </div>
        <p className={styles.dialogText}>{t("templates.description")}</p>
        {loading && templates.length === 0 && <div className={styles.dialogHint}>{t("templates.loading")}</div>}
        {error && <div className={styles.dialogError} role="alert">{error}</div>}
        {!loading && templates.length === 0 && !error && <div className={styles.dialogHint}>{t("templates.empty")}</div>}
        {templates.length > 0 && (
          <ul className={styles.templateList}>
            {templates.map(template => (
              <li key={template.id} className={styles.templateItem} data-testid={`template-item-${template.id}`}>
                <div className={styles.templateText}>
                  <div className={styles.templateNameLine}>
                    <span className={styles.batchItemName}>{template.name}</span>
                    <span className={styles.batchItemMeta}>{getConnectionTypeLabel(template.pluginId, t)}</span>
                  </div>
                  <div className={styles.templateMeta}>
                    {template.endpoint || t("templates.noEndpoint")}
                    {template.definition !== null && template.definition !== undefined ? ` · ${t("templates.hasDefinition")}` : ""}
                  </div>
                </div>
                <div className={styles.templateActions}>
                  <GlassButton type="button" size="sm" variant="primary" data-testid={`template-use-${template.id}`} onClick={() => { onUseTemplate(template); onClose(); }} disabled={busyId !== null}>
                    {t("templates.use")}
                  </GlassButton>
                  <GlassButton type="button" size="sm" variant="ghost" data-testid={`template-delete-${template.id}`} onClick={() => setPendingDelete(template)} disabled={busyId !== null}>
                    {t("sessionLibrary.delete")}
                  </GlassButton>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className={styles.dialogActions}>
          <GlassButton type="button" variant="ghost" onClick={onClose} disabled={busyId !== null} data-modal-focus>{t("common.close")}</GlassButton>
        </div>
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("templates.deleteTitle")}
        message={pendingDelete ? t("templates.deleteMessage", { name: pendingDelete.name }) : ""}
        intent="danger"
        size="compact"
        onConfirm={() => { void confirmDelete(); }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>,
    document.body,
  );
}

/* -------------------------------------------------------------------------- */
/* Import preview/conflict decisions/apply (D48)                              */
/* -------------------------------------------------------------------------- */

interface ImportPreviewDialogProps {
  open: boolean;
  path: string;
  preview: ImportPreview;
  onClose: () => void;
  onApplied: (result: ImportApplyResult) => void;
  onRepreview: () => void;
  reviewing?: boolean;
}

export function ImportPreviewDialog({
  open,
  path,
  preview,
  onClose,
  onApplied,
  onRepreview,
  reviewing = false,
}: ImportPreviewDialogProps) {
  const { t } = useTranslation();
  const { service } = useSessionLibrary();
  const { showToast } = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [actions, setActions] = useState<ImportConflictDecision[]>(() => defaultImportActions(preview));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [result, setResult] = useState<ImportApplyResult | null>(null);
  const busyCombined = busy || reviewing;
  useModalFocus(dialogRef, { open, busy: busyCombined, onDismiss: onClose, focusKey: `import:${preview.digest}:${result ? "result" : "form"}` });

  useEffect(() => {
    if (!open) return;
    setActions(defaultImportActions(preview));
    setBusy(false);
    setError(null);
    setChanged(false);
    setResult(null);
    // Reset only when a distinct preview arrives; parent re-renders must not wipe decisions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, preview.digest]);

  const summary = useMemo(() => summarizeImportPreview(preview), [preview]);
  const decisions = useMemo(() => buildImportDecisions(preview, actions), [preview, actions]);
  const counts = useMemo(() => ({
    create: decisions.filter(decision => decision.action === "create").length,
    replace: decisions.filter(decision => decision.action === "replace").length,
    skip: decisions.filter(decision => decision.action === "skip").length,
  }), [decisions]);

  const apply = useCallback(async () => {
    if (busy || reviewing) return;
    setError(null);
    setChanged(false);
    setBusy(true);
    try {
      const applied = await service.importApply(path, preview.digest, decisions);
      setResult(applied);
      showToast("success", t("exchange.importApplied", { created: applied.created.length, replaced: applied.replaced.length, skipped: applied.skipped.length }));
      onApplied(applied);
    } catch (cause) {
      const code = toAppError(cause).code;
      if (code === "session_library_import_changed") {
        setChanged(true);
        setError(t("exchange.importChanged"));
      } else {
        setError(formatAppError(cause));
      }
    } finally {
      setBusy(false);
    }
  }, [busy, reviewing, service, path, preview.digest, decisions, showToast, t, onApplied]);

  if (!open) return null;
  return createPortal(
    <div className={`${styles.overlay} glass-overlay`} onMouseDown={event => { if (!busyCombined && event.target === event.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className={`${styles.dialog} ${styles.batchDialog} ${styles.importDialog} liquid-glass`}
        data-testid="import-preview"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busyCombined || undefined}
        tabIndex={-1}
      >
        <h3 id={titleId} className={styles.dialogTitle}>{t("exchange.importTitle")}</h3>
        {result ? (
          <>
            <p className={styles.dialogText}>
              {t("exchange.importApplied", { created: result.created.length, replaced: result.replaced.length, skipped: result.skipped.length })}
            </p>
            <div className={styles.importResultGrid}>
              <span>{t("exchange.resultCreated", { count: result.created.length })}</span>
              <span>{t("exchange.resultReplaced", { count: result.replaced.length })}</span>
              <span>{t("exchange.resultSkipped", { count: result.skipped.length })}</span>
              <span>{t("exchange.resultChanged", { count: result.changedSessionIds.length })}</span>
            </div>
            {result.changedSessionIds.length > 0 && (
              <div className={styles.dialogHint}>{t("exchange.resultChangedIds", { ids: result.changedSessionIds.join(", ") })}</div>
            )}
            {result.warnings.length > 0 && (
              <div className={styles.dialogWarning}>
                <div className={styles.dialogSectionTitle}>{t("exchange.warnings")}</div>
                <ul className={styles.batchPreviewList}>{result.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
              </div>
            )}
            <div className={styles.dialogHint}>{t("exchange.importNoAutoConnect")}</div>
            <div className={styles.dialogActions}>
              <GlassButton type="button" variant="primary" data-testid="import-result-close" onClick={onClose} data-modal-focus>{t("common.close")}</GlassButton>
            </div>
          </>
        ) : (
          <>
            <p className={styles.dialogText}>
              {t("exchange.importSummary", { version: preview.formatVersion, sessions: preview.sessions.length, folders: preview.folderCount, tags: preview.tagCount })}
            </p>
            <div className={styles.dialogHint} title={path}>{path}</div>
            {summary.conflicts > 0 && <div className={styles.dialogHint}>{t("exchange.importConflictSummary", { count: summary.conflicts })}</div>}
            {preview.missingPlugins.length > 0 && (
              <div className={styles.dialogWarning}>{t("exchange.importMissingPlugins", { plugins: preview.missingPlugins.join(", ") })}</div>
            )}
            {preview.warnings.length > 0 && (
              <div className={styles.dialogWarning}>
                <ul className={styles.batchPreviewList}>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
              </div>
            )}
            {summary.conflicts > 0 && (
              <div className={styles.importBulkRow}>
                <span className={styles.dialogSectionTitle}>{t("exchange.importBulkConflicts")}</span>
                <GlassButton type="button" size="sm" data-testid="import-bulk-create" onClick={() => setActions(previous => setAllConflictActions(preview, previous, "create"))} disabled={busy}>
                  {t("exchange.action.create")}
                </GlassButton>
                <GlassButton type="button" size="sm" data-testid="import-bulk-replace" onClick={() => setActions(previous => setAllConflictActions(preview, previous, "replace"))} disabled={busy}>
                  {t("exchange.action.replace")}
                </GlassButton>
                <GlassButton type="button" size="sm" data-testid="import-bulk-skip" onClick={() => setActions(previous => setAllConflictActions(preview, previous, "skip"))} disabled={busy}>
                  {t("exchange.action.skip")}
                </GlassButton>
              </div>
            )}
            <ul className={styles.importSessionList} data-testid="import-preview-list">
              {preview.sessions.map(session => {
                const decision = actions[session.index] ?? (session.valid ? "create" : "skip");
                return (
                  <li key={session.index} className={styles.importSessionItem} data-testid={`import-session-${session.index}`}>
                    <div className={styles.importSessionMain}>
                      <div className={styles.importSessionNameLine}>
                        <span className={styles.batchItemName}>{session.name}</span>
                        <span className={styles.batchItemMeta}>{getConnectionTypeLabel(session.pluginId, t)}</span>
                        {session.conflicts && <span className={styles.importConflictBadge}>{t("exchange.conflictBadge")}</span>}
                        {!session.valid && <span className={styles.importInvalidBadge}>{t("exchange.invalidBadge")}</span>}
                      </div>
                      <div className={styles.templateMeta}>{session.endpoint}</div>
                      {session.existingId && <div className={styles.dialogHint}>{t("exchange.existingAsset", { id: session.existingId })}</div>}
                      {session.differences.length > 0 && (
                        <div className={styles.dialogHint}>{t("exchange.differences", { fields: session.differences.join(", ") })}</div>
                      )}
                      {!session.valid && (
                        <div className={styles.dialogError}>{t("exchange.invalidReason", { reason: session.reason ?? "" })}</div>
                      )}
                    </div>
                    {session.valid ? (
                      <select
                        className={`${styles.batchControl} liquid-glass-input liquid-glass-select`}
                        data-testid={`import-decision-${session.index}`}
                        aria-label={t("exchange.decisionLabel", { name: session.name })}
                        value={decision}
                        disabled={busy}
                        onChange={event => setActions(previous => {
                          const next = [...previous];
                          next[session.index] = event.target.value as ImportConflictDecision;
                          return next;
                        })}
                      >
                        <option value="create">{t("exchange.action.create")}</option>
                    {session.conflicts
                      && session.existingId
                      && session.existingPluginId === session.pluginId
                      && <option value="replace">{t("exchange.action.replace")}</option>}
                        <option value="skip">{t("exchange.action.skip")}</option>
                      </select>
                    ) : (
                      <span className={styles.batchItemMeta}>{t("exchange.action.skip")}</span>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className={styles.importDecisionSummary}>
              {t("exchange.decisionSummary", { create: counts.create, replace: counts.replace, skip: counts.skip })}
            </div>
            {error && (
              <div className={styles.dialogError} role="alert">
                {error}
                {changed && (
                  <div className={styles.dialogActionsInline}>
                    <GlassButton type="button" size="sm" data-testid="import-repreview" onClick={onRepreview} disabled={busyCombined} loading={reviewing}>
                      {t("exchange.repreview")}
                    </GlassButton>
                  </div>
                )}
              </div>
            )}
            <div className={styles.dialogActions}>
              <GlassButton type="button" variant="ghost" onClick={onClose} disabled={busyCombined} data-modal-focus>{t("common.cancel")}</GlassButton>
              <GlassButton type="button" variant="primary" data-testid="import-apply-confirm" onClick={() => void apply()} disabled={busyCombined} loading={busy}>
                {busy ? t("exchange.importApplying") : t("exchange.importApply")}
              </GlassButton>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
