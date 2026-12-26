import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import GlassButton from "../../components/common/GlassButton";
import Icon from "../../components/common/Icon";
import SegmentedControl from "../../components/common/SegmentedControl";
import { useSession } from "../../context/SessionContext";
import { formatAppError } from "../../utils/appError";
import { usePluginRuntime } from "../../core/usePluginRuntime";
import FtpClientForm from "./FtpProfileForm";
import {
  FTP_IDLE, FTP_ROLES, ftpProfileEndpoint, ftpRoleStatus, ftpRuntimeStore, ftpStatusSummary,
  isFtpRoleActive, refreshFtpStatus, setFtpRoleRunning, type FtpProfile, type FtpProfiles, type FtpRole,
  type FtpServerStatus, type FtpStatus,
} from "./runtime";
import styles from "./FtpSessionView.module.css";

const FileManagerPanel = lazy(() => import("../../components/FileManager/FileManagerPanel"));

export function FtpStatusBar({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const status = usePluginRuntime<FtpStatus>("ftp", sessionId);
  return <span>{ftpStatusSummary(t, status)}</span>;
}

function ServerActivity({ status }: { status: FtpServerStatus | null }) {
  const { t } = useTranslation();
  return (
    <div className={`${styles.activity} liquid-glass-card`}>
      <div>
        <h2>{t("ftp.clients", { count: status?.clients.length ?? 0 })}</h2>
        {status?.clients.length ? <ul>{status.clients.map((client, index) => <li key={`${client}-${index}`}>{client}</li>)}</ul> : null}
      </div>
      <div>
        <h2>{t("ftp.activity")}</h2>
        {status?.activities.length ? <table className={styles.table}>
          <thead><tr><th>{t("ftp.file")}</th><th>{t("ftp.direction")}</th><th>{t("ftp.bytes")}</th><th>{t("ftp.status")}</th></tr></thead>
          <tbody>{status.activities.map(activity => <tr key={activity.id}>
            <td>{activity.path}</td><td>{t(`ftp.${activity.direction}`)}</td>
            <td>{activity.bytes.toLocaleString()}</td><td>{t(`ftp.${activity.state}`)}</td>
          </tr>)}</tbody>
        </table> : <p>{t("ftp.noActivity")}</p>}
      </div>
    </div>
  );
}

export default function FtpSessionView({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const { state, reconnectSession, getSessionRuntimeId, patchSessionParams, patchTabMeta } = useSession();
  const tab = state.tabs.find(tab => tab.id === sessionId);
  const runtimeId = tab?.state === "connected" ? tab.runtimeId : null;
  const snapshot = usePluginRuntime<FtpStatus>("ftp", sessionId);
  const status = runtimeId ? snapshot : FTP_IDLE;
  const [role, setRole] = useState<FtpRole>("client");
  const profiles = tab?.params as FtpProfiles | undefined;
  const [editingClient, setEditingClient] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<FtpRole, string>>>({});
  const [busy, setBusy] = useState<Partial<Record<FtpRole, boolean>>>({});
  const operations = useRef(new Set<FtpRole>());

  const serverListening = status.server?.listening === true;
  useEffect(() => {
    if (!runtimeId) {
      ftpRuntimeStore.release(sessionId);
      return;
    }
    let current = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        await refreshFtpStatus(sessionId, runtimeId, getSessionRuntimeId);
      } catch (failure) {
        if (current && getSessionRuntimeId(sessionId) === runtimeId) {
          setErrors(currentErrors => ({ ...currentErrors, server: formatAppError(failure) }));
        }
      } finally {
        if (current && serverListening) timer = window.setTimeout(refresh, 750);
      }
    };
    void refresh();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [getSessionRuntimeId, runtimeId, serverListening, sessionId]);

  const run = async (side: FtpRole, action: () => Promise<void>) => {
    if (operations.current.has(side)) return;
    operations.current.add(side);
    setBusy(current => ({ ...current, [side]: true }));
    setErrors(current => ({ ...current, [side]: undefined }));
    try {
      await action();
    } catch (failure) {
      setErrors(current => ({ ...current, [side]: formatAppError(failure) }));
    } finally {
      operations.current.delete(side);
      setBusy(current => ({ ...current, [side]: false }));
    }
  };

  const changeRunning = (side: FtpRole, running: boolean) => run(side, () =>
    setFtpRoleRunning({ sessionId, reconnectSession, getSessionRuntimeId }, side, running));

  const saveClient = (config: FtpProfile, password: string) => run("client", async () => {
    const { client, revision } = await invoke<FtpProfiles & { revision: number }>("ftp_save_client", {
      sessionId, savedSessionId: tab?.savedSessionId ?? null, config, password: password || null,
    });
    patchSessionParams(sessionId, { client });
    // The workspace save was adopted by this instance in place: it is no longer a "pending saved
    // update" relative to the asset revision.
    patchTabMeta(sessionId, { configRevision: revision });
    setEditingClient(false);
  });

  const exportCertificate = () => run("server", async () => {
    const id = getSessionRuntimeId(sessionId);
    if (!id) return;
    const path = await save({ defaultPath: "tauterm-ftps.pem", filters: [{ name: "PEM", extensions: ["pem"] }] });
    if (path) await invoke("ftp_export_certificate", { sessionId, runtimeId: id, path });
  });

  return (
    <section className={styles.workspace} data-testid="ftp-workspace">
      <header className={styles.header}>
        <div className={styles.states}>
          {FTP_ROLES.map(side => {
            const active = isFtpRoleActive(status, side);
            const endpoint = side === "server" && active ? status.server?.address : ftpProfileEndpoint(side, profiles?.[side] ?? null);
            return (
              <div className={styles.roleState} key={side} data-testid={`ftp-${side}-status`} data-active={active}>
                <Icon name={active ? "status-connected" : "status-disconnected"} size={10} />
                <div className={styles.stateText}>
                  <strong>{ftpRoleStatus(t, side, active)}</strong>
                  {endpoint && <span title={endpoint}>{endpoint}</span>}
                </div>
              </div>
            );
          })}
        </div>
        <SegmentedControl label={t("ftp.workspaceMode")} value={role} onChange={setRole} options={[
          { value: "client", label: t("ftp.client") },
          { value: "server", label: t("ftp.server") },
        ]} />
      </header>

      {FTP_ROLES.map(side => {
        const profile = profiles?.[side] ?? null;
        const active = isFtpRoleActive(status, side);
        const showClientForm = side === "client" && (!profile || editingClient);
        const action = side === "client" ? (active ? "ftp.disconnectRemote" : "ftp.connectRemote") : (active ? "ftp.stop" : "ftp.startServer");
        return (
          <section className={styles.rolePane} key={side} hidden={role !== side} aria-label={t(side === "client" ? "ftp.client" : "ftp.server")}>
            {errors[side] && <p className={styles.error} role="alert">{errors[side]}</p>}
            {showClientForm && <FtpClientForm profile={profile} busy={busy.client === true}
              onSave={saveClient} onCancel={() => setEditingClient(false)} />}
            {side === "server" && !profile && <p className={styles.message}>{t("ftp.configureServerHint")}</p>}
            {!showClientForm && profile && (
              <>
                <div className={styles.toolbar}>
                  <div className={styles.profileSummary}>
                    <span>{t(profile.security === "plain" ? "ftp.plain" : "ftp.explicit")}</span>
                    {side === "server" && typeof profile.root === "string" && <span title={profile.root}>{profile.root}</span>}
                    {side === "client" && <span>{profile.anonymous === true ? t("ftp.anonymous") : String(profile.username)}</span>}
                  </div>
                  <div className={styles.actions}>
                    {side === "server" && status.server?.has_certificate && <GlassButton type="button" size="sm" disabled={busy[side]} onClick={() => void exportCertificate()}>{t("ftp.export")}</GlassButton>}
                    {side === "client" && !active && <GlassButton type="button" size="sm" disabled={busy.client} onClick={() => setEditingClient(true)}
                      data-testid="ftp-edit-client">{t("contextMenu.configure")}</GlassButton>}
                    <GlassButton type="button" size="sm" variant={active ? "secondary" : "primary"} loading={busy[side]}
                      onClick={() => void changeRunning(side, !active)} data-testid={`ftp-toggle-${side}`}>{t(action)}</GlassButton>
                  </div>
                </div>
                {side === "client" && status.client_id && (
                  <div className={styles.fileManager}>
                    <Suspense fallback={<div className={styles.message}>{t("common.loading")}</div>}>
                      <FileManagerPanel key={status.client_id} sessionId={sessionId} isConnected protocol="ftp" ftpClientId={status.client_id} />
                    </Suspense>
                  </div>
                )}
                {side === "server" && <ServerActivity status={status.server} />}
              </>
            )}
          </section>
        );
      })}
    </section>
  );
}
