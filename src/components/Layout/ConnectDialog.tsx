import { useState, useCallback, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { useSession } from "../../context/SessionContext";
import {
  pluginRegistry,
  sessionTypeGroups,
  type SessionConnectOptions,
} from "../../core/plugin-registry";
import Icon from "../common/Icon";
import GlassButton from "../common/GlassButton";
import { useModalFocus } from "../common/useModalFocus";
import { getConnectionTypeLabel } from "./sessionPresentation";
import { formatAppError } from "../../utils/appError";
import { frontendError } from "../../utils/localError";
import styles from "./ConnectDialog.module.css";

interface ConnectDialogProps {
  isOpen: boolean;
  onClose: () => void;
  editSessionId?: string | null;
}

const EMPTY_SESSION_OPTIONS: SessionConnectOptions = {
  transferEnabled: false,
  sendBarEnabled: false,
};

/**
 * 通用 Session 配置宿主。
 *
 * ConnectDialog 只负责选择插件、承载插件表单和提交通用 Session 草稿；协议字段、默认值、
 * 校验、endpoint 解析和提交前准备全部属于 PluginRegistration contribution。
 */
export default function ConnectDialog({ isOpen, onClose, editSessionId }: ConnectDialogProps) {
  const { t } = useTranslation();
  const { state, refreshEndpoints, switchTab, createOfflineSession, reconfigureSession, renameTab } = useSession();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const nameId = useId();
  const reducedMotion = useReducedMotion();
  const [step, setStep] = useState<"mode" | "config">("mode");
  const [selectedMode, setSelectedMode] = useState("");
  const [pluginParams, setPluginParams] = useState<Record<string, unknown>>({});
  const [endpoint, setEndpoint] = useState("");
  const [sessionOptions, setSessionOptions] = useState<SessionConnectOptions>(EMPTY_SESSION_OPTIONS);
  const [sessionName, setSessionName] = useState("");
  const [resolvedDefaultSessionName, setResolvedDefaultSessionName] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [refreshingEndpoints, setRefreshingEndpoints] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedPlugin = pluginRegistry.get(selectedMode);
  const PluginConnectForm = selectedPlugin?.connectForm;
  const savedParams = state.tabs.find(tab => tab.id === editSessionId)?.params;
  const workspaceControlsConnection = selectedPlugin?.workspace?.connectionControls === "workspace";
  const sessionNamePlaceholder = resolvedDefaultSessionName
    || (selectedMode ? pluginRegistry.getSessionDefaultName(selectedMode, pluginParams, endpoint) : "Session");
  const modeEndpoints = state.endpoints.filter(item => item.connection_type === selectedMode);
  const pluginConnectionConfigValid = selectedPlugin?.isConnectionConfigValid?.(pluginParams, endpoint, savedParams) !== false;
  const canResolveEndpoint = Boolean(selectedPlugin?.resolveEndpoint || endpoint.trim());
  const canSubmit = !connecting && (PluginConnectForm
    ? pluginConnectionConfigValid && (workspaceControlsConnection || canResolveEndpoint)
    : workspaceControlsConnection && (!editSessionId || Boolean(sessionName.trim())));

  const tabsRef = useRef(state.tabs);
  tabsRef.current = state.tabs;
  const endpointRefreshRequestRef = useRef(0);
  const defaultNameRequestRef = useRef(0);

  const availableModes = pluginRegistry.getByCapability("connection");
  const modeGroups = sessionTypeGroups.map(group => ({
    group,
    modes: availableModes.filter(({ manifest }) => manifest.session_group === group),
  })).filter(({ modes }) => modes.length > 0);
  const focusedMode = selectedMode || modeGroups[0]?.modes[0].manifest.id;
  useModalFocus(dialogRef, { open: isOpen, busy: connecting, onDismiss: onClose, focusKey: step });

  const refreshModeEndpoints = useCallback(async (modeId: string, force = false) => {
    const requestId = ++endpointRefreshRequestRef.current;
    setRefreshingEndpoints(true);
    try {
      await refreshEndpoints(modeId, force);
    } finally {
      if (endpointRefreshRequestRef.current === requestId) setRefreshingEndpoints(false);
    }
  }, [refreshEndpoints]);

  useEffect(() => {
    if (!isOpen) {
      ++endpointRefreshRequestRef.current;
      setRefreshingEndpoints(false);
      setPluginParams({});
      setEndpoint("");
      ++defaultNameRequestRef.current;
      setSessionName("");
      setResolvedDefaultSessionName("");
      setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
      setStep("mode");
      return;
    }

    setError(null);
    setConnecting(false);
    if (editSessionId) {
      const tab = tabsRef.current.find(item => item.id === editSessionId);
      if (tab) {
        const plugin = pluginRegistry.get(tab.pluginId);
        const params = tab.params ?? {};
        setSelectedMode(tab.pluginId);
        setPluginParams(plugin?.normalizeConnectionParams?.(params) ?? params);
        setEndpoint(tab.endpoint);
        setSessionOptions(pluginRegistry.resolveSessionOptions(tab.pluginId, {
          transferEnabled: tab.transferEnabled,
          transferProtocol: tab.transferProtocol,
          sendBarEnabled: tab.sendBarEnabled,
        }));
        setSessionName(tab.name);
        setStep("config");
        return;
      }
    }

    setSelectedMode("");
    setPluginParams({});
    setEndpoint("");
    setSessionOptions({ ...EMPTY_SESSION_OPTIONS });
    setSessionName("");
    setResolvedDefaultSessionName("");
    setStep("mode");
  }, [isOpen, editSessionId]);

  useEffect(() => {
    if (!isOpen || step !== "config" || editSessionId || sessionName.trim() || !selectedPlugin?.resolveDefaultSessionName) {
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
  }, [isOpen, step, editSessionId, selectedMode, selectedPlugin, pluginParams, endpoint, sessionName]);

  useEffect(() => {
    if (!isOpen || step !== "config") return;
    if (editSessionId) {
      const tab = tabsRef.current.find(item => item.id === editSessionId);
      if (!tab || tab.pluginId !== selectedMode) return;
    }
    if (!selectedPlugin?.manifest.capabilities.includes("endpoint_discovery")) return;
    void refreshModeEndpoints(selectedMode);
  }, [isOpen, step, selectedMode, editSessionId, selectedPlugin, refreshModeEndpoints]);

  useEffect(() => {
    if (!isOpen || step !== "config" || editSessionId) return;
    if (selectedPlugin?.resolveEndpoint || endpoint || modeEndpoints.length === 0) return;
    setEndpoint(modeEndpoints[0].name);
  }, [isOpen, step, editSessionId, selectedPlugin, endpoint, modeEndpoints]);

  const handleModeSelect = useCallback((modeId: string) => {
    const plugin = pluginRegistry.get(modeId);
    setSelectedMode(modeId);
    setPluginParams(plugin?.defaultConnectionParams?.() ?? {});
    setEndpoint("");
    setSessionOptions(pluginRegistry.getDefaultSessionOptions(modeId));
    setSessionName("");
    setResolvedDefaultSessionName("");
    setStep("config");
    setError(null);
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
  }, []);

  const handleCreate = useCallback(async () => {
    const plugin = pluginRegistry.get(selectedMode);
    if (!plugin) return;
    const workspaceOwned = plugin.workspace?.connectionControls === "workspace";
    const nameOnly = workspaceOwned && !plugin.connectForm;
    if (!nameOnly && (!plugin.connectForm || plugin.isConnectionConfigValid?.(pluginParams, endpoint, savedParams) === false)) return;

    setError(null);
    setConnecting(true);
    try {
      if (nameOnly && editSessionId) {
        const name = sessionName.trim();
        if (!name) return;
        await renameTab(editSessionId, name);
        onClose();
        return;
      }
      const prepared = await plugin.prepareConnectionParams?.(pluginParams) ?? pluginParams;
      const params = plugin.normalizeConnectionParams?.(prepared) ?? prepared;
      if (plugin.isConnectionConfigValid?.(params, endpoint, savedParams) === false) {
        throw frontendError("ui_session_invalid_configuration");
      }

      const resolvedEndpoint = String(
        await plugin.resolveEndpoint?.(params, endpoint) ?? endpoint,
      ).trim();
      if (!workspaceOwned && !resolvedEndpoint) {
        throw frontendError("ui_session_endpoint_required");
      }

      const resolvedOptions = pluginRegistry.resolveSessionOptions(selectedMode, sessionOptions);
      const transferEnabled = resolvedOptions.transferEnabled;
      const transferProtocol = transferEnabled ? resolvedOptions.transferProtocol : undefined;
      const sendBarEnabled = resolvedOptions.sendBarEnabled;
      const requestedName = sessionName.trim() || undefined;

      if (editSessionId) {
        await reconfigureSession(
          editSessionId,
          resolvedEndpoint,
          params,
          requestedName,
          transferEnabled,
          transferProtocol,
          sendBarEnabled,
          selectedMode,
        );
        onClose();
        return;
      }

      const sessionId = await createOfflineSession(
        resolvedEndpoint,
        params,
        requestedName,
        selectedMode,
        transferEnabled,
        transferProtocol,
        sendBarEnabled,
      );
      if (sessionId) {
        await switchTab(sessionId);
        onClose();
      }
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setConnecting(false);
    }
  }, [
    selectedMode,
    pluginParams,
    savedParams,
    endpoint,
    sessionOptions,
    sessionName,
    editSessionId,
    reconfigureSession,
    renameTab,
    createOfflineSession,
    switchTab,
    onClose,
    t,
  ]);

  return (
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
            if (!connecting && event.target === event.currentTarget) onClose();
          }}
        >
          <motion.div
            ref={dialogRef}
            className={`${styles.dialog} liquid-glass`}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-busy={connecting || undefined}
            tabIndex={-1}
            initial={reducedMotion ? false : { y: 8, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
          >
            {step === "mode" ? (
              <>
                <h2 id={titleId} className={styles.title}>{t("session.newSession")}</h2>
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
                  <GlassButton type="button" variant="ghost" onClick={onClose}>
                    {t("common.cancel")}
                  </GlassButton>
                </div>
              </>
            ) : (
              <>
                <div className={styles.configHeader}>
                  {!editSessionId && (
                    <GlassButton type="button" onClick={handleBack} disabled={connecting}>
                      <Icon name="arrow-left" size="sm" /> {t("common.back")}
                    </GlassButton>
                  )}
                  <h2 id={titleId} className={styles.title}>
                    {selectedPlugin && <><Icon name={selectedPlugin.manifest.icon} size="md" />{getConnectionTypeLabel(selectedPlugin.manifest.id, t)}</>}
                  </h2>
                </div>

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

                {error && <div className={styles.error} role="alert">{error}</div>}

                <div className={styles.actions}>
                  <GlassButton type="button" variant="ghost" onClick={onClose} disabled={connecting}>
                    {t("common.cancel")}
                  </GlassButton>
                  <GlassButton
                    type="button"
                    variant="primary"
                    data-testid="save-session"
                    onClick={() => void handleCreate()}
                    disabled={!canSubmit}
                  >
                    {connecting
                      ? t("common.confirming", { defaultValue: "Saving..." })
                      : t("common.confirm")}
                  </GlassButton>
                </div>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
