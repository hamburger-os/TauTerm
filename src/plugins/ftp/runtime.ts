import type { TFunction } from "i18next";
import { invoke } from "@tauri-apps/api/core";
import type { PluginRuntimeStore, WorkspaceConnectionContext } from "../../core/plugin-registry";
import { frontendError } from "../../utils/localError";

export const FTP_ROLES = ["client", "server"] as const;
export type FtpRole = typeof FTP_ROLES[number];
export type FtpProfile = Record<string, unknown>;
export type FtpProfiles = Record<FtpRole, FtpProfile | null>;

export interface FtpServerStatus {
  address: string;
  listening: boolean;
  clients: string[];
  activities: { id: string; path: string; direction: string; bytes: number; state: string }[];
  has_certificate: boolean;
}

export interface FtpStatus {
  client_id: string | null;
  server: FtpServerStatus | null;
}

export const FTP_IDLE: FtpStatus = Object.freeze({ client_id: null, server: null });
const snapshots = new Map<string, { status: FtpStatus; content: string }>();
const queries = new Map<string, object>();
const opening = new Map<string, Promise<string>>();
const running = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let revision = 0;

function notify() {
  revision += 1;
  for (const listener of listeners) listener();
}

export const ftpRuntimeStore = {
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(sessionId): FtpStatus {
    return snapshots.get(sessionId)?.status ?? FTP_IDLE;
  },
  revision: () => revision,
  release(sessionId) {
    queries.delete(sessionId);
    if (snapshots.delete(sessionId)) notify();
  },
} satisfies PluginRuntimeStore;

function publishFtpStatus(sessionId: string, status: FtpStatus) {
  const content = JSON.stringify(status);
  if (snapshots.get(sessionId)?.content === content) return;
  snapshots.set(sessionId, { status, content });
  notify();
}

export async function refreshFtpStatus(sessionId: string, runtimeId: string, getRuntimeId: WorkspaceConnectionContext["getSessionRuntimeId"]) {
  const query = {};
  queries.set(sessionId, query);
  try {
    const status = await invoke<FtpStatus>("ftp_status", { sessionId, runtimeId });
    if (queries.get(sessionId) === query && getRuntimeId(sessionId) === runtimeId) publishFtpStatus(sessionId, status);
  } finally {
    if (queries.get(sessionId) === query) queries.delete(sessionId);
  }
}

function ensureRuntime({ sessionId, reconnectSession, getSessionRuntimeId }: WorkspaceConnectionContext): Promise<string> {
  const current = getSessionRuntimeId(sessionId);
  if (current) return Promise.resolve(current);
  const pending = opening.get(sessionId);
  if (pending) return pending;
  const request = (async () => {
    if (!(await reconnectSession(sessionId))) throw frontendError("ui_ftp_workspace_open_failed");
    const known = getSessionRuntimeId(sessionId);
    if (known) return known;
    const tabs = await invoke<{ id: string; runtimeId: string; state: string }[]>("get_tabs");
    const connected = tabs.find(tab => tab.id === sessionId && tab.state === "connected");
    if (!connected) throw frontendError("ui_ftp_workspace_open_failed");
    return connected.runtimeId;
  })().finally(() => opening.delete(sessionId));
  opening.set(sessionId, request);
  return request;
}

export function ftpRolePending(sessionId: string, role: FtpRole): boolean {
  return running.has(`${sessionId}:${role}`);
}

export function setFtpRoleRunning(context: WorkspaceConnectionContext, role: FtpRole, next: boolean): Promise<void> {
  const { sessionId, getSessionRuntimeId } = context;
  const key = `${sessionId}:${role}`;
  const pending = running.get(key);
  if (pending) return pending;
  const request = (async () => {
    const runtimeId = next ? await ensureRuntime(context) : getSessionRuntimeId(sessionId);
    if (!runtimeId) return;
    await invoke("ftp_set_running", { sessionId, runtimeId, role, running: next });
    await refreshFtpStatus(sessionId, runtimeId, getSessionRuntimeId);
  })().finally(() => { running.delete(key); notify(); });
  running.set(key, request);
  notify();
  return request;
}

export function isFtpRoleActive(status: FtpStatus, role: FtpRole): boolean {
  return role === "client" ? Boolean(status.client_id) : status.server?.listening === true;
}

export function ftpRoleStatus(t: TFunction, role: FtpRole, active: boolean): string {
  if (role === "client") return t(active ? "ftp.clientConnected" : "ftp.clientDisconnected");
  return t(active ? "ftp.serverListening" : "ftp.serverStopped");
}

export function ftpStatusSummary(t: TFunction, status = FTP_IDLE): string {
  return FTP_ROLES.map(role => ftpRoleStatus(t, role, isFtpRoleActive(status, role))).join(" · ");
}

export function ftpProfileEndpoint(role: FtpRole, profile: FtpProfile | null): string | undefined {
  if (!profile) return undefined;
  if (role === "server") return String(profile.bind);
  return formatFtpEndpoint(String(profile.host), Number(profile.port));
}

export function formatFtpEndpoint(host: string, port: number): string {
  const address = host.trim().replace(/^\[|\]$/g, "");
  return `${address.includes(":") ? `[${address}]` : address}:${port}`;
}
