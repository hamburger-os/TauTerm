import { useState, type FormEvent } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import type { ConnectFormProps } from "../../core/plugin-registry";
import GlassButton from "../../components/common/GlassButton";
import Icon from "../../components/common/Icon";
import fields from "../../components/common/ConnectionForm.module.css";
import styles from "./FtpSessionView.module.css";
import { formatFtpEndpoint, type FtpProfile, type FtpRole } from "./runtime";

const shared = { security: "explicit_tls", username: "" };
const clientDefaults = { ...shared, host: "", port: 21, anonymous: false };
const serverDefaults = {
  ...shared, bind: formatFtpEndpoint("127.0.0.1", 21), root: "", write_enabled: false,
  passive_start: 50000, passive_end: 50031, identity: { source: "generated", host: "" },
};

export function ftpServerProfile(params?: Record<string, unknown>): FtpProfile | null {
  const server = params?.server;
  return server && typeof server === "object" ? server as FtpProfile : null;
}

export function ftpClientProfile(params?: Record<string, unknown>): FtpProfile | null {
  const client = params?.client;
  return client && typeof client === "object" ? client as FtpProfile : null;
}

function splitBind(bind: unknown) {
  const value = String(bind);
  const separator = value.lastIndexOf(":");
  const ip = value.slice(0, separator).replace(/^\[|\]$/g, "");
  return { ip, port: Number(value.slice(separator + 1)) };
}

export function normalizeServerParams(params: Record<string, unknown>) {
  const server = { ...serverDefaults, ...ftpServerProfile(params) };
  return { ...params, server };
}

export function prepareServerParams(params: Record<string, unknown>) {
  const normalized = normalizeServerParams(params);
  const { server } = normalized;
  const { ip } = splitBind(server.bind);
  const identity = server.identity;
  if (identity?.source === "generated") {
    server.identity = {
      ...identity,
      host: identity.host.trim() || (ip === "0.0.0.0" || ip === "::" ? "localhost" : ip.trim()),
    };
  }
  // The shared editor submits the whole saved draft. Keep peer profiles and other top-level
  // fields (for example the client profile or a future credential reference) while preparing the
  // server form; a server-only save must not erase the asset's client configuration.
  return { ...normalized, server, password: params.password };
}

export function ftpServerConfigValid(params: Record<string, unknown>, _endpoint?: string, savedParams?: Record<string, unknown>) {
  const { server } = normalizeServerParams(params);
  const { ip, port } = splitBind(server.bind);
  const saved = ftpServerProfile(savedParams);
  const validPort = (value: number) => Number.isInteger(value) && value > 0 && value < 65536;
  const validIdentity = server.security === "plain" || server.identity?.source !== "files"
    || Boolean((server.identity as FtpProfile).certificate && (server.identity as FtpProfile).key);
  return Boolean(ip.trim() && String(server.root).trim() && String(server.username).trim() && validPort(port)
    && (params.password || saved?.username === server.username)
    && validPort(server.passive_start) && validPort(server.passive_end)
    && server.passive_start >= 1024 && server.passive_start <= server.passive_end && validIdentity);
}

interface FieldProps {
  role: FtpRole;
  config: FtpProfile;
  password: string;
  savedUsername?: unknown;
  disabled?: boolean;
  onChange: (config: FtpProfile, password: string) => void;
}

function ProfileFields({ role, config, password, savedUsername, disabled, onChange }: FieldProps) {
  const { t } = useTranslation();
  const server = role === "server";
  const anonymous = !server && config.anonymous === true;
  const identity = (config.identity ?? serverDefaults.identity) as FtpProfile;
  const control = `${fields.control} liquid-glass-input`;
  const fieldPair = `${fields.grid2} ${styles.fieldPair}`;
  const bind = splitBind(config.bind);
  const update = (patch: FtpProfile) => onChange({ ...config, ...patch }, password);
  const field = (name: string, label: string, value: unknown, apply: (value: string) => void, type = "text", min = 1) => (
    <label className={fields.field}>
      <span className={fields.label}>{label}</span>
      <input className={control} name={name} type={type} value={String(value ?? "")}
        disabled={disabled} required min={type === "number" ? min : undefined} max={type === "number" ? 65535 : undefined}
        onChange={event => apply(event.target.value)} />
    </label>
  );
  const configField = (key: string, label: string, type = "text", min = 1) => field(key, label, config[key],
    value => update({ [key]: type === "number" ? Number(value) : value }), type, min);
  const select = (name: string, label: string, value: unknown, choices: [string, string][], change: (value: string) => void) => (
    <label className={fields.field}>
      <span className={fields.label}>{label}</span>
      <select className={`${control} liquid-glass-select`} name={name} value={String(value)}
        disabled={disabled} onChange={event => change(event.target.value)}>
        {choices.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </label>
  );
  const pick = (label: string, value: unknown, apply: (path: string) => void, directory = false) => (
    <div className={fields.field}>
      <span className={fields.label}>{label}</span>
      <div className={fields.row}>
        <input aria-label={label} className={control} name={directory ? "root" : undefined}
          disabled={disabled} readOnly={!directory} required={directory} value={String(value ?? "")}
          onChange={directory ? event => apply(event.target.value) : undefined} />
        <GlassButton type="button" iconOnly={directory} className={directory ? fields.iconButton : undefined}
          aria-label={directory ? t("ftp.chooseDirectory") : undefined} disabled={disabled} onClick={async () => {
            const selected = await open({ directory, multiple: false, title: label });
            if (typeof selected === "string") apply(selected);
          }}>{directory ? <Icon name="folder" size="sm" /> : t("ftp.choose")}</GlassButton>
        {!directory && value ? <GlassButton type="button" disabled={disabled} onClick={() => apply("")}>{t("ftp.clear")}</GlassButton> : null}
      </div>
    </div>
  );
  const toggle = (key: string, label: string) => (
    <label className={`liquid-glass-toggle ${fields.toggle}`}>
      <input name={key} type="checkbox" checked={config[key] === true} disabled={disabled}
        onChange={event => update({ [key]: event.target.checked })} />
      <div />
      <span>{label}</span>
    </label>
  );
  const security = select("security", t("ftp.security"), config.security, [
    ["explicit_tls", t("ftp.explicit")], ["plain", t("ftp.plain")],
  ], value => update({ security: value }));
  const plainWarning = config.security === "plain" && <p className={fields.warning}>{t("ftp.plainHint")}</p>;
  const passwordRequired = !savedUsername || config.username !== savedUsername;

  return (
    <>
      {server ? <>
        <div className={fieldPair}>
          {field("listen_ip", t("ftp.listenIp"), bind.ip, value => update({ bind: formatFtpEndpoint(value, bind.port) }))}
          {field("listen_port", t("ftp.listenPort"), bind.port, value => update({ bind: formatFtpEndpoint(bind.ip, Number(value)) }), "number")}
        </div>
        {pick(t("ftp.root"), config.root, root => update({ root }), true)}
      </> : <>
        {security}
        {plainWarning}
        <div className={fieldPair}>
          {configField("host", t("ssh.host"))}
          {configField("port", t("ssh.port"), "number")}
        </div>
        {toggle("anonymous", t("ftp.anonymous"))}
      </>}
      {!anonymous && <div className={fieldPair}>
        {configField("username", t("ssh.username"))}
        <label className={fields.field}>
          <span className={fields.label}>{t("ssh.password")}</span>
          <input className={control} name="password" type="password" autoComplete="new-password" value={password}
            disabled={disabled} required={passwordRequired} maxLength={256}
            placeholder={passwordRequired ? undefined : t("ftp.passwordPlaceholder")}
            onChange={event => onChange(config, event.target.value)} />
        </label>
      </div>}
      {server ? <>
        {security}
        {plainWarning}
        <details className={styles.advanced}>
          <summary>{t("ftp.advanced")}</summary>
          <div className={fields.stack}>
            <div className={fieldPair}>
              {configField("passive_start", t("ftp.passiveStart"), "number", 1024)}
              {configField("passive_end", t("ftp.passiveEnd"), "number", 1024)}
            </div>
            {toggle("write_enabled", t("ftp.allowUploads"))}
            {config.security === "explicit_tls" && <>
              {select("identity", t("ftp.certificate"), identity.source, [["generated", t("ftp.generate")], ["files", t("ftp.import")]],
                source => update({ identity: source === "files" ? { source } : serverDefaults.identity }))}
              {identity.source === "files" ? <>
                {pick(t("ftp.certificate"), identity.certificate, certificate => update({ identity: { ...identity, certificate } }))}
                {pick(t("ftp.privateKey"), identity.key, key => update({ identity: { ...identity, key } }))}
              </> : <label className={fields.field}>
                <span className={fields.label}>{t("ftp.certificateHost")}</span>
                <input className={control} value={String(identity.host ?? "")} disabled={disabled}
                  onChange={event => update({ identity: { ...identity, host: event.target.value } })} />
              </label>}
            </>}
          </div>
        </details>
      </> : config.security === "explicit_tls" && pick(t("ftp.trust"), config.trust_certificate, value => update({ trust_certificate: value || null }))}
    </>
  );
}

export function FtpServerConnectForm({ params, savedParams, disabled, onChange }: ConnectFormProps) {
  const { server } = normalizeServerParams(params);
  return <div className={fields.stack} data-testid="ftp-server-profile">
    <ProfileFields role="server" config={server} password={String(params.password ?? "")}
      savedUsername={ftpServerProfile(savedParams)?.username} disabled={disabled}
      onChange={(config, password) => onChange({ ...params, server: config, password })} />
  </div>;
}

interface ClientProps {
  profile: FtpProfile | null;
  busy: boolean;
  onSave: (config: FtpProfile, password: string) => Promise<void>;
  onCancel: () => void;
}

export default function FtpClientForm({ profile, busy, onSave, onCancel }: ClientProps) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<FtpProfile>(() => ({ ...clientDefaults, ...profile }));
  const [password, setPassword] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    await onSave(config, config.anonymous === true ? "" : password);
  };

  return (
    <form className={`${styles.profileForm} ${fields.stack}`} data-testid="ftp-client-profile" onSubmit={event => void submit(event)}>
      <ProfileFields role="client" config={config} password={password} savedUsername={profile?.username} disabled={busy}
        onChange={(next, secret) => { setConfig(next); setPassword(secret); }} />
      <div className={styles.actions}>
        {profile && <GlassButton type="button" variant="ghost" disabled={busy} onClick={onCancel}>{t("common.cancel")}</GlassButton>}
        <GlassButton type="submit" variant="primary" loading={busy} data-testid="ftp-save-client">{t("ftp.saveProfile")}</GlassButton>
      </div>
    </form>
  );
}
