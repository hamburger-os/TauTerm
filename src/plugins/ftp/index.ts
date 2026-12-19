import { createElement } from "react";
import { invoke } from "@tauri-apps/api/core";
import { definePlugin, type PluginManifest } from "../../core/plugin-registry";
import { directorySessionName } from "../../core/plugin-contracts";
import manifest from "../../plugin-manifests/ftp.json";
import FtpSessionView, { FtpStatusBar } from "./FtpSessionView";
import { ftpClientProfile, ftpServerConfigValid, ftpServerProfile, FtpServerConnectForm, normalizeServerParams, prepareServerParams } from "./FtpProfileForm";
import { ftpProfileEndpoint, ftpRolePending, ftpRuntimeStore, setFtpRoleRunning, type FtpProfiles, type FtpStatus } from "./runtime";

export const ftpPlugin = definePlugin({
  manifest: manifest as PluginManifest,
  connectForm: FtpServerConnectForm,
  defaultConnectionParams: () => normalizeServerParams({}),
  prepareConnectionParams: prepareServerParams,
  isConnectionConfigValid: ftpServerConfigValid,
  // A workspace-owned plugin has no separate endpoint field. Derive the canonical target from the
  // saved server/client profiles so the Session Library row, target digest and edit revision carry
  // the real address (instead of registering an empty-endpoint asset).
  resolveEndpoint: params => {
    const profiles = params as FtpProfiles;
    return ftpProfileEndpoint("server", profiles?.server ?? null)
      ?? ftpProfileEndpoint("client", profiles?.client ?? null)
      ?? "";
  },
  persistedConnectionParams: params => ({ server: ftpServerProfile(params), client: ftpClientProfile(params) }),
  defaultSessionOptions: () => ({ transferEnabled: false, sendBarEnabled: false }),
  // Temporary FTP sessions keep their one-time password only in the live backend runtime.
  // Reconnect would create a fresh runtime with no secret, so require Quick Connect again or
  // save the workspace as an asset first.
  reconnectTemporaryRequiresCredentials: true,
  workspace: {
    availability: "always",
    connectionControls: "workspace",
    menuConnection: {
      enabled: (sessionId, params) => Boolean(ftpServerProfile(params)) && !ftpRolePending(sessionId, "server"),
      setConnected: (context, connected) => setFtpRoleRunning(context, "server", connected),
    },
    saveConfiguration: async request => {
      const { server } = await invoke<FtpProfiles>("ftp_save_server_config", request);
      return { server };
    },
  },
  runtimeStore: ftpRuntimeStore,
  sessionPresentation: {
    defaultName: params => directorySessionName("FTP", String(ftpServerProfile(params)?.root ?? ""), "Workspace"),
    subtitle: (params, _endpoint, name) => {
      const address = String(ftpServerProfile(params)?.bind ?? "");
      return address && !name.includes(address) ? address : "";
    },
    state: runtime => (runtime as FtpStatus | undefined)?.server?.listening ? "connected" : "disconnected",
  },
  statusBarItems: [{
    id: "ftp-roles",
    priority: 1000,
    overflow: "preserve",
    render: ({ sessionId }) => createElement(FtpStatusBar, { sessionId }),
  }],
  customView: FtpSessionView,
});
