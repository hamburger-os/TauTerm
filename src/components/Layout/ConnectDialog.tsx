import { useState, useCallback, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { useSession } from "../../context/SessionContext";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import {
  pluginRegistry,
  sessionTypeGroups,
  type SessionConnectOptions,
} from "../../core/plugin-registry";
import type { TabInfo } from "../../core/session-state";
import type { TemplateRecord } from "../../core/session-library";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import ConfirmDialog from "../common/ConfirmDialog";
import { useModalFocus } from "../common/useModalFocus";
import { getConnectionTypeLabel } from "./sessionPresentation";
import { formatAppError } from "../../utils/appError";
import { frontendError } from "../../utils/localError";
import { isSessionLibraryConflict } from "../../services/sessionLibraryService";
import i18n from "../../i18n";
import styles from "./ConnectDialog.module.css";

export type ConnectDialogMode = "quick" | "create" | "edit" | "saveAs" | "template";

interface ConnectDialogProps {
  isOpen: boolean;
  onClose: () => void;
  mode?: ConnectDialogMode;
  /** Saved asset being edited (`mode === "edit"`). */
  editAssetId?: string | null;
  /** Running/temporary instance being saved as a new asset (`mode === "saveAs"`). */
  sourceSessionId?: string | null;
  /** Template snapshot for `mode === "template"` (from TemplateManagerDialog). */
  template?: TemplateRecord | null;
  /** D51 exit guard: shared editor dirty state (unsaved draft). */
  onDirtyChange?: (dirty: boolean) => void;
}

type SubmitIntent = "primary" | "connect" | "saveAs";

const EMPTY_SESSION_OPTIONS: SessionConnectOptions = {
  transferEnabled: false,
  sendBarEnabled: false,
};

function connectionDraftSignature(
  mode: string,
  params: Record<string, unknown>,
  endpoint: string,
  name: string,
  options: SessionConnectOptions,
): string {
  try {
    return JSON.stringify([mode, params, endpoint, name, options]);
  } catch {
    return `${mode}\u0000${endpoint}\u0000${name}`;
  }
}

const EMPTY_DRAFT_SIGNATURE = connectionDraftSignature("", {}, "", "", EMPTY_SESSION_OPTIONS);

/**
 * Shared Session editor (D41).
 *
 * One surface serves quick connect, create (save / save and connect), edit with
 * optimistic revision checks, and save-as. Protocol fields, validation,
 * normalization, endpoint resolution and default names stay plugin-owned.
 */
export default function ConnectDialog({
  isOpen,
  onClose,
  mode = "create",
  editAssetId = null,
  sourceSessionId = null,
  template = null,
  onDirtyChange,
}: ConnectDialogProps) {
  const { t } = useTranslation();
  const {
    state,
    refreshEndpoints,
    bindInstanceToAsset,
    reportError,
  } = useSession();
  const { service, selectAsset } = useSessionLibrary();
  const { openAsset, openTemporarySession } = useSplitLayout();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const nameId = useId();
  const reducedMotion = useReducedMotion();
  const tabsRef = useRef(state.tabs);
  tabsRef.current = state.tabs;

  const isEdit = mode === "edit" && Boolean(editAssetId);
  const isSaveAs = mode === "saveAs";
  const isQuick = mode === "quick";
  const isTemplate = mode === "template" && Boolean(template);
  const linkedInstances = editAssetId
    ? state.tabs.filter(tab => !tab.restored && tab.savedSessionId === editAssetId)
    : [];

  const [step, setStep] = useState<"mode" | "config">("mode");
  const [selectedMode, setSelectedMode] = useState("");
  const [pluginParams, setPluginParams] = useState<Record<string, unknown>>({});
  const [endpoint, setEndpoint] = useState("");
  const [sessionOptions, setSessionOptions] = useState<SessionConnectOptions>(EMPTY_SESSION_OPTIONS);
  const [sessionName, setSessionName] = useState("");
  const [resolvedDefaultSessionName, setResolvedDefaultSessionName] = useState("");
  const [savedParams, setSavedParams] = useState<Record<string, unknown> | undefined>(undefined);
  const [loadedRevision, setLoadedRevision] = useState<number | null>(null);
  const [loadedDetailAssetId, setLoadedDetailAssetId] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [refreshingEndpoints, setRefreshingEndpoints] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [templateDefinition, setTemplateDefinition] = useState<unknown>(undefined);
  const [dirtyBaseline, setDirtyBaseline] = useState<string | null>(null);
  const [discardIntent, setDiscardIntent] = useState<"close" | "back" | null>(null);

  const draftSignature = connectionDraftSignature(selectedMode, pluginParams, endpoint, sessionName, sessionOptions);
  const draftDirty = isOpen && dirtyBaseline !== null && !loadingDetail && draftSignature !== dirtyBaseline;
  const showDiscardConfirm = discardIntent !== null && draftDirty;

  const requestDismiss = useCallback(() => {
    if (connecting) return;
    if (draftDirty) {
      setDiscardIntent("close");
      return;
    }
    onClose();
  }, [connecting, draftDirty, onClose]);

  // If the draft stops being dirty (or the dialog closes) while the prompt is
  // visible, drop the pending prompt so a later edit cannot resurrect it.
  useEffect(() => {
    if (!showDiscardConfirm) setDiscardIntent(null);
  }, [showDiscardConfirm]);

  const selectedPlugin = pluginRegistry.get(selectedMode);
  const PluginConnectForm = selectedPlugin?.connectForm;
  const workspaceControlsConnection = selectedPlugin?.workspace?.connectionControls === "workspace";
  const sessionNamePlaceholder = resolvedDefaultSessionName
    || (selectedMode ? pluginRegistry.getSessionDefaultName(selectedMode, pluginParams, endpoint) : t("sessionLibrary.saveAction"));
  const modeEndpoints = state.endpoints.filter(item => item.connection_type === selectedMode);
  const pluginConnectionConfigValid = selectedPlugin?.isConnectionConfigValid?.(pluginParams, endpoint, savedParams) !== false;
  const canResolveEndpoint = Boolean(selectedPlugin?.resolveEndpoint || endpoint.trim());
  const hasFixedSource = isSaveAs && Boolean(sourceSessionId);
  const detailReadyForEdit = !isEdit
    || (!loadingDetail && loadedDetailAssetId === editAssetId && loadedRevision !== null);
  const canSubmit = !connecting && !loadingDetail && detailReadyForEdit && (PluginConnectForm
    ? pluginConnectionConfigValid && (workspaceControlsConnection || canResolveEndpoint)
    : workspaceControlsConnection);

  const endpointRefreshRequestRef = useRef(0);
  const defaultNameRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const editAssetIdRef = useRef(editAssetId);
  editAssetIdRef.current = editAssetId;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const availableModes = pluginRegistry.getByCapability("connection");
  const modeGroups = sessionTypeGroups.map(group => ({
    group,
    modes: availableModes.filter(({ manifest }) => manifest.session_group === group),
  })).filter(({ modes }) => modes.length > 0);
  const focusedMode = selectedMode || modeGroups[0]?.modes[0].manifest.id;
  useModalFocus(dialogRef, { open: isOpen, busy: connecting, onDismiss: requestDismiss, focusKey: `${step}:${mode}:${loadingDetail}` });

  const refreshModeEndpoints = useCallback(async (modeId: string, force = false) => {
    const requestId = ++endpointRefreshRequestRef.current;
    setRefreshingEndpoints(true);
    try {
      await refreshEndpoints(modeId, force);
    } finally {
      if (endpointRefreshRequestRef.current === requestId) setRefreshingEndpoints(false);
    }
  }, [refreshEndpoints]);

  const fillFromTab = useCallback((tab: TabInfo) => {
    const plugin = pluginRegistry.get(tab.pluginId);
    const params = tab.params ?? {};
    const normalizedParams = plugin?.normalizeConnectionParams?.(params) ?? params;
    const options = pluginRegistry.resolveSessionOptions(tab.pluginId, {
      transferEnabled: tab.transferEnabled,
      transferProtocol: tab.transferProtocol,
      sendBarEnabled: tab.sendBarEnabled,
    });
    setSelectedMode(tab.pluginId);
    setSavedParams(params);
    setPluginParams(normalizedParams);
    setEndpoint(tab.endpoint);
    setSessionOptions(options);
    setSessionName(tab.name);
    setLoadedRevision(tab.configRevision ?? null);
    setDirtyBaseline(connectionDraftSignature(tab.pluginId, normalizedParams, tab.endpoint, tab.name, options));
    setStep("config");
  }, []);

  const loadDetail = useCallback(async () => {
    if (!editAssetId) return;
    const targetAssetId = editAssetId;
    const requestId = ++detailRequestRef.current;
    setLoadingDetail(true);
    setError(null);
    setSaveFailed(false);
    setLoadedDetailAssetId(null);
    try {
      const detail = await service.get(targetAssetId);
      // Ignore responses invalidated by close/reopen/mode/edit-target changes.
      if (!isOpenRef.current || requestId !== detailRequestRef.current || editAssetIdRef.current !== targetAssetId) return;
      if (detail.id !== targetAssetId) {
        setError(i18n.t("sessionLibrary.loadDetailFailed", {
          error: "Loaded session detail does not match the requested asset",
        }));
        setLoadedRevision(null);
        setDirtyBaseline(EMPTY_DRAFT_SIGNATURE);
        setStep("config");
        return;
      }
      const plugin = pluginRegistry.get(detail.pluginId);
      const normalizedParams = plugin?.normalizeConnectionParams?.(detail.params) ?? detail.params;
      const options = pluginRegistry.resolveSessionOptions(detail.pluginId, {
        transferEnabled: detail.transferEnabled,
        transferProtocol: detail.transferProtocol ?? undefined,
        sendBarEnabled: detail.sendBarEnabled,
      });
      setSelectedMode(detail.pluginId);
      setSavedParams(detail.params);
      setPluginParams(normalizedParams);
      setEndpoint(detail.endpoint);
      setSessionOptions(options);
      setSessionName(detail.name);
      setLoadedRevision(detail.revision);
      setLoadedDetailAssetId(detail.id);
      setDirtyBaseline(connectionDraftSignature(detail.pluginId, normalizedParams, detail.endpoint, detail.name, options));
      setStep("config");
    } catch (cause) {
      if (!isOpenRef.current || requestId !== detailRequestRef.current || editAssetIdRef.current !== targetAssetId) return;
      setError(i18n.t("sessionLibrary.loadDetailFailed", { error: formatAppError(cause) }));
      setLoadedRevision(null);
      setLoadedDetailAssetId(null);
      setDirtyBaseline(EMPTY_DRAFT_SIGNATURE);
      setStep("config");
    } finally {
      if (requestId === detailRequestRef.current) setLoadingDetail(false);
    }
  }, [editAssetId, service]);

  // Reset on open / mode change; edit and save-as open directly on the form.
  useEffect(() => {
    ++endpointRefreshRequestRef.current;
    ++defaultNameRequestRef.current;
    ++detailRequestRef.current;
    setDiscardIntent(null);
    setRefreshingEndpoints(false);
    setError(null);
    setSaveFailed(false);
    setConnecting(false);
    setResolvedDefaultSessionName("");
    setSavedParams(undefined);
    setLoadedDetailAssetId(null);
    setLoadedRevision(null);
    setTemplateDefinition(undefined);
    if (!isOpen) {
      setDirtyBaseline(null);
      setPluginParams({});
      setEndpoint("");
      setSessionName("");
      setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
      setStep("mode");
      setLoadingDetail(false);
      return;
    }
    if (isEdit) {
      setDirtyBaseline(null);
      setSelectedMode("");
      setPluginParams({});
      setEndpoint("");
      setSessionName("");
      setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
      setStep("config");
      void loadDetail();
      return;
    }
    if (isTemplate && template) {
      const templatePlugin = pluginRegistry.get(template.pluginId);
      const normalizedParams = templatePlugin?.normalizeConnectionParams?.(template.params) ?? template.params;
      const options = pluginRegistry.resolveSessionOptions(template.pluginId, {
        transferEnabled: template.transferEnabled,
        transferProtocol: template.transferProtocol ?? undefined,
        sendBarEnabled: template.sendBarEnabled,
      });
      setSelectedMode(template.pluginId);
      setSavedParams(template.params);
      setPluginParams(normalizedParams);
      setEndpoint(template.endpoint);
      setSessionOptions(options);
      setSessionName(template.name);
      setTemplateDefinition(template.definition);
      setDirtyBaseline(connectionDraftSignature(template.pluginId, normalizedParams, template.endpoint, template.name, options));
      setStep("config");
      setLoadingDetail(false);
      return;
    }
    if (isSaveAs && sourceSessionId) {
      const sourceTab = tabsRef.current.find(tab => tab.id === sourceSessionId);
      if (sourceTab) {
        fillFromTab(sourceTab);
        return;
      }
    }
    setSelectedMode("");
    setPluginParams({});
    setEndpoint("");
    setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
    setSessionName("");
    setStep("mode");
    setLoadingDetail(false);
    setDirtyBaseline(EMPTY_DRAFT_SIGNATURE);
  }, [isOpen, mode, editAssetId, sourceSessionId, isEdit, isSaveAs, isTemplate, template, fillFromTab, loadDetail]);

  // A dirty open shared editor counts as unsaved content for the exit guard.
  useEffect(() => {
    onDirtyChange?.(draftDirty);
  }, [draftDirty, onDirtyChange]);

  // Async default-name preview: only on a blank name in create/quick mode.
  useEffect(() => {
    if (!isOpen || step !== "config" || isEdit || hasFixedSource || sessionName.trim() || !selectedPlugin?.resolveDefaultSessionName) {
      ++defaultNameRequestRef.current;
      setResolvedDefaultSessionName("");
      return;
    }
    const requestId = ++defaultNameRequestRef.current;
    setResolvedDefaultSessionName("");
    void pluginRegistry.resolveSessionDefaultName(selectedMode, pluginParams, endpoint)
      .then(name => {
        if (defaultNameRequestRef.current === requestId) setResolvedDefaultSessionName(name);
      })
      .catch(() => {
        if (defaultNameRequestRef.current === requestId) setResolvedDefaultSessionName("");
      });
  }, [isOpen, step, isEdit, hasFixedSource, selectedMode, selectedPlugin, pluginParams, endpoint, sessionName]);

  useEffect(() => {
    if (!isOpen || step !== "config" || isEdit) return;
    if (!selectedPlugin?.manifest.capabilities.includes("endpoint_discovery")) return;
    void refreshModeEndpoints(selectedMode);
  }, [isOpen, step, isEdit, selectedMode, selectedPlugin, refreshModeEndpoints]);

  useEffect(() => {
    if (!isOpen || step !== "config" || isEdit || hasFixedSource) return;
    if (selectedPlugin?.resolveEndpoint || endpoint || modeEndpoints.length === 0) return;
    const autoEndpoint = modeEndpoints[0].name;
    setEndpoint(autoEndpoint);
    // Baseline update for a prefilled template whose endpoint was auto-picked:
    // auto-filling a default is not a user edit.
    setDirtyBaseline(previous => {
      if (!previous) return previous;
      try {
        const parts = JSON.parse(previous) as unknown[];
        if (parts[0] === selectedMode && parts[2] === "" && parts[3] === sessionName) {
          parts[2] = autoEndpoint;
          return JSON.stringify(parts);
        }
      } catch { /* keep the existing baseline */ }
      return previous;
    });
  }, [isOpen, step, isEdit, hasFixedSource, selectedPlugin, endpoint, modeEndpoints]);

  const handleModeSelect = useCallback((modeId: string) => {
    const plugin = pluginRegistry.get(modeId);
    const defaultParams = plugin?.defaultConnectionParams?.() ?? {};
    const defaultOptions = pluginRegistry.getDefaultSessionOptions(modeId);
    setSelectedMode(modeId);
    setSavedParams(undefined);
    setPluginParams(defaultParams);
    setEndpoint("");
    setSessionOptions(defaultOptions);
    setSessionName("");
    setResolvedDefaultSessionName("");
    setStep("config");
    setError(null);
    setSaveFailed(false);
    // Choosing a type is navigation, not an unsaved edit. Start the dirty baseline at
    // the type's default form state; only fields the user changes after this point (or the
    // async auto-pick of a blank endpoint, handled below) make closing ask for confirmation.
    setDirtyBaseline(connectionDraftSignature(modeId, defaultParams, "", "", defaultOptions));
  }, []);

  const handleBack = useCallback(() => {
    setStep("mode");
    setPluginParams({});
    setEndpoint("");
    ++defaultNameRequestRef.current;
    setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
    setSessionName("");
    setResolvedDefaultSessionName("");
    setError(null);
    setSaveFailed(false);
    setDirtyBaseline(connectionDraftSignature(selectedMode, {}, "", "", { ...EMPTY_SESSION_OPTIONS }));
  }, [selectedMode]);

  const confirmDiscard = useCallback(() => {
    const intent = discardIntent;
    setDiscardIntent(null);
    if (intent === "back") handleBack();
    else onClose();
  }, [discardIntent, handleBack, onClose]);

  const requestBack = useCallback(() => {
    if (connecting) return;
    if (draftDirty) {
      setDiscardIntent("back");
      return;
    }
    handleBack();
  }, [connecting, draftDirty, handleBack]);

  const resolveDraft = useCallback(async () => {
    const plugin = pluginRegistry.get(selectedMode);
    if (!plugin) return null;
    const workspaceOwned = plugin.workspace?.connectionControls === "workspace";
    if (plugin.connectForm && plugin.isConnectionConfigValid?.(pluginParams, endpoint, savedParams) === false) return null;
    if (!plugin.connectForm && !workspaceOwned) return null;
    const prepared = await plugin.prepareConnectionParams?.(pluginParams) ?? pluginParams;
    const params = plugin.normalizeConnectionParams?.(prepared) ?? prepared;
    if (plugin.isConnectionConfigValid?.(params, endpoint, savedParams) === false) {
      throw frontendError("ui_session_invalid_configuration");
    }
    const resolvedEndpoint = String(await plugin.resolveEndpoint?.(params, endpoint) ?? endpoint).trim();
    if (!workspaceOwned && !resolvedEndpoint) throw frontendError("ui_session_endpoint_required");
    let name = sessionName.trim();
    if (!name) {
      if (isEdit) name = sessionName.trim();
      else {
        try {
          name = (await pluginRegistry.resolveSessionDefaultName(selectedMode, params, resolvedEndpoint)).trim();
        } catch {
          name = pluginRegistry.getSessionDefaultName(selectedMode, params, resolvedEndpoint).trim();
        }
      }
      if (!name && isEdit) {
        setError(i18n.t("session.nameRequired"));
        return null;
      }
    }
    const options = pluginRegistry.resolveSessionOptions(selectedMode, sessionOptions);
    return {
      pluginId: selectedMode,
      endpoint: resolvedEndpoint,
      params,
      name,
      transferEnabled: options.transferEnabled,
      transferProtocol: options.transferEnabled ? options.transferProtocol : undefined,
      sendBarEnabled: options.sendBarEnabled,
    };
  }, [selectedMode, pluginParams, endpoint, savedParams, sessionName, sessionOptions, isEdit]);

  const handleSubmit = useCallback(async (intent: SubmitIntent) => {
    if (connecting || loadingDetail) return;
    if (isEdit && (!detailReadyForEdit || loadedDetailAssetId !== editAssetId || loadedRevision === null)) return;
    const submitToken = detailRequestRef.current;
    const submitEditAssetId = editAssetId;
    setError(null);
    setSaveFailed(false);
    setConnecting(true);
    try {
      const draft = await resolveDraft();
      if (!draft) return;
      // Close/reopen/mode/edit-target changes after an async draft lookup must
      // never commit a stale form to a different asset.
      if (!isOpenRef.current || submitToken !== detailRequestRef.current || submitEditAssetId !== editAssetIdRef.current) return;

      if (isQuick) {
        const connectedId = await openTemporarySession({
          endpoint: draft.endpoint,
          params: draft.params,
          name: draft.name,
          pluginId: draft.pluginId,
          transferEnabled: draft.transferEnabled,
          transferProtocol: draft.transferProtocol,
          sendBarEnabled: draft.sendBarEnabled,
        });
        if (!connectedId) {
          setError(t("sessionLibrary.quickFailed"));
          return;
        }
        onClose();
        return;
      }

      if (isEdit && editAssetId && intent !== "saveAs") {
        if (loadedRevision === null || loadedDetailAssetId !== editAssetIdRef.current) return;
        const updated = await service.updateConfig({
          savedSessionId: editAssetId,
          expectedRevision: loadedRevision,
          name: draft.name,
          pluginId: draft.pluginId,
          endpoint: draft.endpoint,
          params: draft.params,
          transferEnabled: draft.transferEnabled,
          transferProtocol: draft.transferProtocol ?? null,
          sendBarEnabled: draft.sendBarEnabled,
        });
        selectAsset(updated.id);
        onClose();
        return;
      }

      if (isSaveAs && sourceSessionId) {
        // Temporary instances may hold a definition that only exists in memory.
        // Capture it before create so TRDP/Modbus save-as does not lose it.
        let definition: unknown;
        try {
          const captured = await service.getDefinition(sourceSessionId);
          if (submitToken !== detailRequestRef.current) return;
          if (captured.definition !== null && captured.definition !== undefined) definition = captured.definition;
        } catch {
          // Offline-opened workspaces may have no runtime handle/definition yet.
          if (submitToken !== detailRequestRef.current) return;
        }
        const created = await service.create({
          name: draft.name,
          pluginId: draft.pluginId,
          endpoint: draft.endpoint,
          params: draft.params,
          transferEnabled: draft.transferEnabled,
          transferProtocol: draft.transferProtocol ?? null,
          sendBarEnabled: draft.sendBarEnabled,
          ...(definition !== undefined ? { definition } : {}),
        });
        selectAsset(created.id);
        const bound = await bindInstanceToAsset(
          sourceSessionId,
          created.id,
          created.revision,
          created.definitionRevision,
        );
        if (!bound) {
          setError(i18n.t("sessionLibrary.saveAsLinkFailed", {
            defaultValue: "The session was saved, but the running instance could not be linked to it. Close this dialog and reconnect the saved session.",
          }));
          return;
        }
        onClose();
        return;
      }

      // create, or "save as new" from the edit form.
      let draftDefinition: unknown = isTemplate ? templateDefinition : undefined;
      if (isEdit && editAssetId) {
        // The edit form's Save As creates an independent asset. TRDP/Modbus
        // engineering definitions live outside connection params, so carry the
        // source asset's current definition explicitly.
        try {
          const captured = await service.getDefinition(editAssetId);
          if (submitToken !== detailRequestRef.current || submitEditAssetId !== editAssetIdRef.current) return;
          if (captured.definition !== null && captured.definition !== undefined) {
            draftDefinition = captured.definition;
          }
        } catch {
          // A missing definition is valid for protocols without engineering definitions.
          if (submitToken !== detailRequestRef.current || submitEditAssetId !== editAssetIdRef.current) return;
        }
      }
      const created = await service.create({
        name: draft.name,
        pluginId: draft.pluginId,
        endpoint: draft.endpoint,
        params: draft.params,
        transferEnabled: draft.transferEnabled,
        transferProtocol: draft.transferProtocol ?? null,
        sendBarEnabled: draft.sendBarEnabled,
        ...(draftDefinition !== undefined && draftDefinition !== null ? { definition: draftDefinition } : {}),
      });
      selectAsset(created.id);
      if (intent === "connect" && !isEdit) {
        onClose();
        const opened = await openAsset(created.id);
        if (!opened) {
          // The saved asset still exists (D06); the connection error is reported
          // by openAsset and the asset stays selected in the library.
          reportError(i18n.t("sessionLibrary.connectFailed"));
        }
        return;
      }
      onClose();
    } catch (cause) {
      setSaveFailed(isSessionLibraryConflict(cause));
      setError(formatAppError(cause));
    } finally {
      setConnecting(false);
    }
  }, [
    connecting,
    loadingDetail,
    detailReadyForEdit,
    loadedDetailAssetId,
    isQuick,
    isEdit,
    isSaveAs,
    isTemplate,
    templateDefinition,
    editAssetId,
    loadedRevision,
    sourceSessionId,
    resolveDraft,
    openTemporarySession,
    openAsset,
    service,
    selectAsset,
    bindInstanceToAsset,
    reportError,
    onClose,
    t,
  ]);

  const dialogTitle = isQuick
    ? t("sessionLibrary.quickTitle")
    : isTemplate
      ? t("templates.useTitle")
    : isEdit
      ? t("sessionLibrary.editTitle")
      : isSaveAs
        ? t("sessionLibrary.saveAsTitle")
        : t("sessionLibrary.createTitle");

  return (
    <>
      <AnimatePresence>
      {isOpen && (
        <motion.div
          data-testid="connect-dialog-overlay"
          className={`${styles.overlay} glass-overlay`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.18 }}
          onClick={(event) => {
            if (event.target === event.currentTarget) requestDismiss();
          }}
        >
          <motion.div
            ref={dialogRef}
            className={`${styles.dialog} liquid-glass`}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-busy={connecting || loadingDetail || undefined}
            tabIndex={-1}
            initial={reducedMotion ? false : { y: 8, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
          >
            {step === "mode" ? (
              <>
                <h2 id={titleId} className={styles.title}>{dialogTitle}</h2>
                {isQuick && <div className={styles.hint}>{t("sessionLibrary.quickConnectHint")}</div>}
                <div className={styles.typeGroups}>
                  {modeGroups.map(({ group, modes }) => (
                    <section key={group} aria-labelledby={`${titleId}-${group}`}>
                      <h3 id={`${titleId}-${group}`} className={styles.groupTitle}>{t("connectionType.groups." + group)}</h3>
                      <div className={styles.typeGrid}>
                        {modes.map(({ manifest }) => (
                          <GlassButton
                            key={manifest.id}
                            type="button"
                            data-testid={`connection-type-${manifest.id}`}
                            data-modal-focus={manifest.id === focusedMode ? "" : undefined}
                            className={styles.typeButton}
                            fullWidth
                            onClick={() => handleModeSelect(manifest.id)}
                          >
                            <span className={styles.typeContent}>
                              <Icon name={manifest.icon} size="lg" />
                              <span>{getConnectionTypeLabel(manifest.id, t)}</span>
                            </span>
                          </GlassButton>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
                <div className={styles.actions}>
                  <GlassButton type="button" variant="ghost" onClick={requestDismiss}>
                    {t("common.cancel")}
                  </GlassButton>
                </div>
              </>
            ) : (
              <>
                <div className={styles.configHeader}>
                  {!isEdit && !isSaveAs && (
                    <GlassButton type="button" onClick={requestBack} disabled={connecting || loadingDetail}>
                      <Icon name="arrow-left" size="sm" /> {t("common.back")}
                    </GlassButton>
                  )}
                  <h2 id={titleId} className={styles.title}>
                    {selectedPlugin && <><Icon name={selectedPlugin.manifest.icon} size="md" />{getConnectionTypeLabel(selectedPlugin.manifest.id, t)}</>}
                    {!selectedPlugin && dialogTitle}
                  </h2>
                </div>

                {loadingDetail ? (
                  <div className={styles.hint}>{t("sessionLibrary.loading")}</div>
                ) : (
                  <>
                    {isEdit && (
                      <div className={styles.hint}>
                        {t("sessionLibrary.editHint")}
                        {linkedInstances.length > 0 && (
                          <span> {t("sessionLibrary.existingInstancesCount", { count: linkedInstances.length })}. {t("sessionLibrary.applyLatestHint")}</span>
                        )}
                      </div>
                    )}
                    {isTemplate && template && (
                      <div className={styles.hint} data-testid="template-use-hint">
                        {t("templates.useHint", { name: template.name })}
                      </div>
                    )}
                    <div className={styles.field}>
                      <label className={styles.label} htmlFor={nameId}>{t("session.name")}</label>
                      <input
                        id={nameId}
                        data-testid="session-name"
                        data-modal-focus
                        className={`${styles.input} liquid-glass-input`}
                        type="text"
                        placeholder={sessionNamePlaceholder}
                        value={sessionName}
                        onChange={event => setSessionName(event.target.value)}
                        disabled={connecting}
                      />
                    </div>

                    {PluginConnectForm && (
                      <PluginConnectForm
                        params={pluginParams}
                        savedParams={savedParams}
                        onChange={setPluginParams}
                        endpoints={modeEndpoints}
                        endpoint={endpoint}
                        onEndpointChange={setEndpoint}
                        onRefreshEndpoints={selectedPlugin?.manifest.capabilities.includes("endpoint_discovery")
                          ? () => void refreshModeEndpoints(selectedMode, true)
                          : undefined}
                        refreshingEndpoints={refreshingEndpoints}
                        disabled={connecting}
                        sessionOptions={sessionOptions}
                        onSessionOptionsChange={setSessionOptions}
                      />
                    )}
                  </>
                )}

                {error && (
                  <div className={styles.error} role="alert">
                    {error}
                    {saveFailed && isEdit && <div>{t("sessionLibrary.conflictSaveFailed")}</div>}
                  </div>
                )}

                <div className={styles.actions}>
                  <GlassButton type="button" variant="ghost" onClick={requestDismiss} disabled={connecting}>
                    {t("common.cancel")}
                  </GlassButton>
                  {saveFailed && isEdit && (
                    <GlassButton
                      type="button"
                      data-testid="reload-asset"
                      onClick={() => void loadDetail()}
                      disabled={connecting || loadingDetail}
                    >
                      {t("sessionLibrary.reloadFromServer")}
                    </GlassButton>
                  )}
                  {isEdit && (
                    <GlassButton
                      type="button"
                      data-testid="save-as"
                      onClick={() => void handleSubmit("saveAs")}
                      disabled={!canSubmit}
                    >
                      {t("sessionLibrary.saveAsNew")}
                    </GlassButton>
                  )}
                  {isEdit ? (
                    <GlassButton
                      type="button"
                      variant="primary"
                      data-testid="save-session"
                      onClick={() => void handleSubmit("primary")}
                      disabled={!canSubmit}
                      loading={connecting}
                    >
                      {connecting ? t("sessionLibrary.saving") : t("sessionLibrary.save")}
                    </GlassButton>
                  ) : isQuick ? (
                    <GlassButton
                      type="button"
                      variant="primary"
                      data-testid="quick-connect"
                      onClick={() => void handleSubmit("primary")}
                      disabled={!canSubmit}
                      loading={connecting}
                    >
                      {connecting ? t("sessionLibrary.connecting") : t("sessionLibrary.connectNow")}
                    </GlassButton>
                  ) : isSaveAs ? (
                    <GlassButton
                      type="button"
                      variant="primary"
                      data-testid="save-session"
                      onClick={() => void handleSubmit("primary")}
                      disabled={!canSubmit}
                      loading={connecting}
                    >
                      {connecting ? t("sessionLibrary.saving") : t("sessionLibrary.save")}
                    </GlassButton>
                  ) : (
                    <>
                      <GlassButton
                        type="button"
                        variant="secondary"
                        data-testid="save-and-connect"
                        onClick={() => void handleSubmit("connect")}
                        disabled={!canSubmit}
                      >
                        {connecting ? t("sessionLibrary.saveAndConnectBusy") : t("sessionLibrary.saveAndConnect")}
                      </GlassButton>
                      <GlassButton
                        type="button"
                        variant="primary"
                        data-testid="save-session"
                        onClick={() => void handleSubmit("primary")}
                        disabled={!canSubmit}
                        loading={connecting}
                      >
                        {connecting ? t("sessionLibrary.saving") : t("sessionLibrary.save")}
                      </GlassButton>
                    </>
                  )}
                </div>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
      </AnimatePresence>
      <ConfirmDialog
        open={showDiscardConfirm}
        title={t("sessionLibrary.discardDraftTitle")}
        message={t("sessionLibrary.discardDraftMessage")}
        intent="danger"
        onCancel={() => setDiscardIntent(null)}
        onConfirm={confirmDiscard}
        testId="connect-discard-dialog"
        cancelTestId="connect-discard-cancel"
        confirmTestId="connect-discard-confirm"
      />
    </>
  );
}
