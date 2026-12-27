import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { directorySessionName, resolveSessionSubtitle } from "../src/core/plugin-contracts.ts";

const ROOT = process.cwd();
const splitView = await readFile(
  path.join(ROOT, "src", "components", "Layout", "SplitView.tsx"),
  "utf8",
);
const sidebar = await readFile(
  path.join(ROOT, "src", "components", "Layout", "SessionSidebar.tsx"),
  "utf8",
);
const sessionActivityPanel = await readFile(
  path.join(ROOT, "src", "components", "SessionLibrary", "SessionActivityPanel.tsx"),
  "utf8",
);
const sessionLibraryPanel = await readFile(
  path.join(ROOT, "src", "components", "SessionLibrary", "SessionLibraryPanel.tsx"),
  "utf8",
);
const libraryVirtualList = await readFile(
  path.join(ROOT, "src", "components", "SessionLibrary", "LibraryVirtualList.tsx"),
  "utf8",
);
const app = await readFile(
  path.join(ROOT, "src", "App.tsx"),
  "utf8",
);
const sidebarRow = await readFile(
  path.join(ROOT, "src", "components", "Layout", "SessionSidebarRow.tsx"),
  "utf8",
);
const customRenderer = await readFile(
  path.join(ROOT, "src", "renderers", "CustomRenderer.tsx"),
  "utf8",
);
const presentationHelper = await readFile(
  path.join(ROOT, "src", "components", "Layout", "sessionPresentation.ts"),
  "utf8",
);
const connectDialog = await readFile(
  path.join(ROOT, "src", "components", "Layout", "ConnectDialog.tsx"),
  "utf8",
);
const sessionContext = await readFile(
  path.join(ROOT, "src", "context", "SessionContext.tsx"),
  "utf8",
);
const modbusSessionView = await readFile(
  path.join(ROOT, "src", "plugins", "modbus", "ModbusSessionView.tsx"),
  "utf8",
);
const disconnectedSessionMenu = await readFile(
  path.join(ROOT, "src", "components", "Layout", "DisconnectedSessionContextMenu.tsx"),
  "utf8",
);
const tftpRegistration = await readFile(
  path.join(ROOT, "src", "plugins", "tftp", "index.ts"),
  "utf8",
);
const tftpConnectForm = await readFile(
  path.join(ROOT, "src", "plugins", "tftp", "TftpConnectForm.tsx"),
  "utf8",
);
const iperfRegistration = await readFile(
  path.join(ROOT, "src", "plugins", "iperf", "index.ts"),
  "utf8",
);
const networkRegistration = await readFile(
  path.join(ROOT, "src", "plugins", "network", "index.tsx"),
  "utf8",
);
const tftpCommands = await readFile(
  path.join(ROOT, "src-tauri", "src", "plugins", "tftp", "commands.rs"),
  "utf8",
);
const iperfCommands = await readFile(
  path.join(ROOT, "src-tauri", "src", "plugins", "iperf", "commands.rs"),
  "utf8",
);
const trdpManifest = JSON.parse(await readFile(
  path.join(ROOT, "src", "plugin-manifests", "trdp.json"),
  "utf8",
));
const pluginCatalog = await readFile(
  path.join(ROOT, "src", "plugins", "catalog.ts"),
  "utf8",
);

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `Missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

assert.doesNotMatch(
  splitView,
  /onMouseDown=\{closeDisconnectedSessionMenu\}/,
  "Workspace root must not close a Portal context menu during mousedown before its menu-item click can run",
);
assert.match(
  splitView,
  /getPaneDisplayLabel/,
  "Pane headers must use the shared Session presentation contract",
);
assert.match(
  splitView,
  /plugin\?\.workspace\?\.availability/,
  "SplitView must delegate disconnected workspace visibility to the plugin contribution",
);
assert.match(
  splitView,
  /workspaceAvailability\s*!==\s*["']always["']/,
  "Offline-capable workspaces must remain renderable without a connected runtime",
);
assert.match(
  splitView,
  /retainedNonTerminalSessionIds/,
  "Non-terminal workspace views must be retained by Session identity while switching Pane assignments",
);
assert.match(
  splitView,
  /nonTerminalSessionPoolIds\.map\(sessionId\s*=>/,
  "Retained non-terminal Sessions must render from a stable Session-owned instance pool",
);
assert.match(
  splitView,
  /plugin\?\.workspace\?\.availability\s*===\s*["']always["']\s*\|\|\s*tab\.state\s*!==\s*["']disconnected["']/,
  "Connected-only workspace views must release on disconnect while offline-capable workspaces remain alive",
);
assert.match(
  splitView,
  /placement[\s\S]*?\{\s*display:\s*["']none["']\s*\}/,
  "Background Session views must be hidden instead of unmounted when they are not assigned to a Pane",
);
assert.match(
  splitView,
  /recoveryBanner[^\n]*liquid-glass-float/,
  "Workspace recovery banner must use a float overlay surface inside the Content shell",
);
assert.doesNotMatch(
  splitView,
  /recoveryBanner[^\n]*liquid-glass-panel/,
  "Workspace recovery banner must not nest a Structural Panel inside the Content shell",
);
assert.match(
  libraryVirtualList,
  /visibleRows\.map\(\(row, offset\)[\s\S]*?key=\{row\.key\}[\s\S]*?position:\s*"absolute"/,
  "Virtualized library rows must share one parent container keyed by row identity",
);
assert.doesNotMatch(
  libraryVirtualList,
  /<div style=\{\{\s*position:\s*"absolute",\s*top:\s*start \* LIBRARY_ROW_HEIGHT/,
  "Focused row must not be moved to a separate sibling parent that remounts its DOM node",
);
assert.doesNotMatch(
  splitView,
  /tab\s*&&\s*!isTerminal\s*&&\s*!showDisconnectedPlaceholder\s*&&\s*renderNonTerminalContent\(tab\)/,
  "Pane surfaces must not directly own non-terminal Session component lifetime",
);
assert.match(
  sessionActivityPanel,
  /getSessionSubtitle/,
  "Activity instance rows must use the shared Session presentation contract",
);
assert.match(sidebar, /<SessionActivityPanel/, "Sidebar shell must render the activity zone through the shared activity panel");
assert.match(sidebar, /<SessionLibraryPanel/, "Sidebar shell must render the saved-session library zone");
assert.doesNotMatch(
  sidebar,
  /\b(?:switchTab|setActiveTab)\b/,
  "The sidebar shell must not change the active view or send target directly",
);
assert.match(sessionActivityPanel, /disclosure=\{[^}]*onToggle:/s, "Activity expand toggles must be explicit disclosure controls");
assert.doesNotMatch(
  sessionLibraryPanel,
  /\b(?:switchTab|setActiveTab|focusInstance|reconnectInstance)\b/,
  "Library selection, multi-select and right-click must never change the active view, Pane focus, workspace directory or send target",
);
assert.doesNotMatch(
  sessionLibraryPanel,
  /\b(?:isSerial|isSsh|isTftp|isTelnet|isIperf|isNetwork|isTrdp|isLocalShell)\b/,
  "The Session Library directory must stay protocol-neutral",
);
assert.match(
  splitView,
  /if \(tab\.restored\) return true;/,
  "Restored workspace placeholders must render as disconnected surfaces until explicitly opened",
);
const openDisconnectedMenuSource = sliceBetween(splitView, "const openDisconnectedMenu = useCallback", "const canOfferSplit");
assert.doesNotMatch(
  openDisconnectedMenuSource,
  /onSelectPane\(/,
  "Right-clicking a disconnected Pane must not steal the active Session or send target",
);
assert.match(app, /<DeleteAssetsDialog/, "Asset deletion must use the business-choice dialog");
assert.match(app, /disconnect-and-delete/, "Deleting a saved asset with live instances must support disconnect-and-delete");
assert.match(app, /detachSavedAssets\(assetIds, \{ removeInstances: mode === "disconnect-and-delete" \}\)/, "Keep-config deletion must detach live instances while disconnect-and-delete removes them");
assert.doesNotMatch(
  sidebar,
  /id:\s*["']connect["'][^}\n]*icon:\s*["']connection["']/,
  "Every connect action must use the play icon regardless of Session state",
);
assert.match(
  customRenderer,
  /key=\{`\$\{tab\.pluginId\}:\$\{tab\.id\}`\}/,
  "Custom renderer views must be keyed by plugin and Session identity so Pane reuse cannot leak component-local state across Sessions",
);
assert.match(
  presentationHelper,
  /const plugin = pluginRegistry\.get\(tab\.pluginId\);\s*return resolveSessionSubtitle\(\s*plugin\?\.sessionPresentation/,
  "Common Session presentation must resolve descriptors from the single PluginRegistry",
);
assert.match(
  presentationHelper,
  /resolveSessionSubtitle/,
  "Common Session presentation must use the dependency-free resolver contract",
);
assert.doesNotMatch(
  presentationHelper,
  /pluginId\s*===\s*["'](?:ssh|iperf|trdp|network|serial|modbus)["']/,
  "Common Session presentation must not contain built-in protocol branches",
);

for (const [label, source] of [
  ["SessionSidebar", sidebar],
  ["SessionSidebarRow", sidebarRow],
  ["SplitView", splitView],
  ["SessionContext", sessionContext],
  ["DisconnectedSessionContextMenu", disconnectedSessionMenu],
  ["sessionPresentation", presentationHelper],
]) {
  assert.doesNotMatch(source, /\bshell_kind\b/, `${label} must not interpret Local Shell private configuration fields`);
}
assert.doesNotMatch(
  connectDialog,
  /\b(?:isSerial|isSsh|isTftp|isTelnet|isIperf|isNetwork|isTrdp|isLocalShell)\b|["'](?:serial|ssh|tftp|telnet|iperf|network|trdp|modbus|local-shell)["']/,
  "ConnectDialog must not contain built-in plugin branches or IDs",
);
for (const contribution of ["defaultConnectionParams", "prepareConnectionParams", "resolveEndpoint"]) {
  assert.ok(connectDialog.includes(contribution), `ConnectDialog must delegate ${contribution} to PluginRegistration`);
}
assert.match(
  connectDialog,
  /getConnectionTypeLabel\(manifest\.id, t\)/,
  "New Session entries and configuration headers must resolve the same localized type name by plugin ID",
);
assert.match(
  connectDialog,
  /getConnectionTypeLabel\(selectedPlugin\.manifest\.id, t\)/,
  "New Session entries and configuration headers must resolve the same localized type name by plugin ID",
);
assert.match(
  sidebarRow,
  /getConnectionTypeLabel\(rootPluginId, t\)/,
  "Session Sidebar tooltips must reuse the localized connection type name",
);
assert.match(
  connectDialog,
  /pluginRegistry\.getSessionDefaultName/,
  "The empty New Session name field must preview the generated Session name through PluginRegistry",
);
assert.match(
  connectDialog,
  /pluginRegistry\.resolveSessionDefaultName/,
  "Async generated Session names must reuse the canonical PluginRegistry resolver",
);
assert.doesNotMatch(
  connectDialog,
  /sessionPresentation\?*\.defaultName/,
  "ConnectDialog must not duplicate plugin default-name precedence outside PluginRegistry",
);
assert.match(
  connectDialog,
  /placeholder=\{sessionNamePlaceholder\}/,
  "The New Session name field must render the generated-name preview instead of the plugin type label",
);
assert.doesNotMatch(
  connectDialog,
  /placeholder=\{selectedPlugin\?\.manifest\.name/,
  "PluginManifest.name is the Session type label, not the generated Session-name preview",
);
assert.match(
  connectDialog,
  /pluginRegistry\.resolveSessionDefaultName/,
  "Saved Session creation and the New Session preview must share one generated-name resolver",
);
assert.match(connectDialog, /expectedRevision/, "Saved-session edits must be pinned to the loaded asset revision");
assert.match(connectDialog, /service\.updateConfig\(/, "Saved-session edits must use the library updateConfig command");
assert.match(connectDialog, /openTemporarySession\(/, "Quick Connect must create a temporary in-memory instance");
assert.match(connectDialog, /await bindInstanceToAsset\([\s\S]*?sourceSessionId,[\s\S]*?created\.id,[\s\S]*?created\.revision/, "Save-as from a temporary instance must bind that instance to the new saved asset (backend-bound before closing)");
assert.doesNotMatch(
  connectDialog,
  /\b(?:reconfigureSession|createOfflineSession|deleteSession)\b/,
  "ConnectDialog must not keep the old saved-session mutation APIs",
);
assert.match(
  sessionContext,
  /connectInstance: \(request: ConnectInstanceRequest\) => Promise<string \| null>/,
  "SessionContext must expose the explicit instance connection primitive",
);
assert.match(
  sessionContext,
  /preserveCaptured: request\.preserveCaptured === true/,
  "Original reconnect must pass the explicit preserveCaptured semantic to backend connect_session",
);
assert.match(sessionContext, /savedSessionId,\n\s*preserveCaptured/, "connect_session must carry the saved-session link and preserveCaptured flag");
assert.doesNotMatch(
  sessionContext,
  /["'](?:load_sessions|save_session_config|delete_session_config|rename_session_config|switch_session)["']/,
  "SessionContext must not restore the legacy saved-session migration commands",
);
assert.doesNotMatch(
  sessionContext,
  /\breconfigureSession\b/,
  "SessionContext must not expose the removed best-effort reconfigure helper that bypassed revision CAS",
);
assert.doesNotMatch(
  modbusSessionView,
  /\b(?:reconfigureSession|updateConfig|set_config)\b/,
  "ModbusSessionView must derive display labels from the existing tab/projection only and never auto-write saved config",
);
assert.match(
  modbusSessionView,
  /normalizeModbusSessionParams\(tab\?\.params \?\? \{\}\)/,
  "ModbusSessionView reads the existing tab projection as its single params source",
);
assert.ok(
  !/modbusSessionTitle|modbusEndpointLabel/.test(modbusSessionView),
  "ModbusSessionView must not synthesize identity labels for a write-back",
);
assert.doesNotMatch(
  connectDialog,
  /description:\s*plugin\.manifest\.description/,
  "Plugin description must not be used as the Session type identity",
);
assert.match(
  await readFile(path.join(ROOT, "src", "core", "plugin-registry.ts"), "utf8"),
  /sessionPresentation\?\.defaultName/,
  "Connection plugins must register a creation-time default Session name before installation",
);
assert.equal(
  trdpManifest.name,
  "TRDP 调试助手",
  "TRDP diagnostic manifest name must remain stable",
);
assert.match(sessionActivityPanel, /canCreateElevatedSession/, "Activity instance menus must delegate elevated-session policy to the plugin contribution");
assert.match(sidebar, /onQuickConnect/, "Sidebar shell must offer the Quick Connect entry point");
assert.match(disconnectedSessionMenu, /canCreateElevatedSession/, "Disconnected Pane menu must delegate elevated-session policy to the plugin contribution");
assert.doesNotMatch(
  sessionContext,
  /exposure_confirmed|write_enabled|overwrite|listen_ip/,
  "SessionContext must not interpret TFTP reconnect-safety fields",
);
assert.match(
  tftpRegistration,
  /reconnectGuard\s*:/,
  "TFTP must own its reconnect safety policy through PluginRegistration",
);
assert.match(
  tftpRegistration,
  /workspace:\s*\{\s*availability:\s*["']always["']\s*\}/,
  "TFTP client workspace must remain available while its server runtime is disconnected",
);
assert.match(
  iperfRegistration,
  /workspace:\s*\{\s*availability:\s*["']always["']\s*\}/,
  "iperf client workspace must remain available while its server runtime is disconnected",
);
assert.match(
  tftpConnectForm,
  /exposure_confirmed/,
  "TFTP exposure guard must have an explicit configuration-form acknowledgement path",
);
assert.match(
  tftpConnectForm,
  /hasTftpExposureRisk/,
  "TFTP form and reconnect guard must share one exposure-risk predicate",
);
assert.match(
  networkRegistration,
  /prepareConnectionParams\s*:/,
  "Network must own its connection-parameter projection through PluginRegistration",
);
assert.match(
  networkRegistration,
  /local_port:\s*0/,
  "Network client sessions must keep ephemeral local-port binding semantics in the plugin contribution",
);

const tftpGet = sliceBetween(tftpCommands, "pub async fn tftp_client_get", "pub async fn tftp_client_put");
const tftpPut = sliceBetween(tftpCommands, "pub async fn tftp_client_put", "fn sync_tftp_server_params");
for (const [label, source] of [["GET", tftpGet], ["PUT", tftpPut]]) {
  assert.match(source, /Uuid::new_v4\(\)/, `TFTP ${label} must create a transient client transfer identity`);
  assert.doesNotMatch(
    source,
    /runtime\(&session_id\)[\s\S]*?ok_or_else/,
    `TFTP ${label} must not require a connected server runtime`,
  );
}
assert.match(
  tftpCommands,
  /pub async fn tftp_get_status[\s\S]*?server_running:\s*false[\s\S]*?listen_addr:\s*None/,
  "TFTP disconnected workbench status must degrade to a valid stopped/default state",
);

const iperfClientRun = sliceBetween(iperfCommands, "pub async fn iperf_client_run", "fn sanitize_iperf_params");
assert.match(
  iperfClientRun,
  /None\s*=>[\s\S]*?IPERF_CLIENT_REGISTRY/,
  "iperf client runs must provide transient state when no connected runtime exists",
);
assert.doesNotMatch(
  iperfClientRun,
  /runtime\(&session_id\)[\s\S]*?ok_or_else/,
  "iperf client runs must not require a connected server runtime",
);

const baseSession = {
  name: "Serial",
  endpoint: "COM1",
  params: {},
  parentId: null,
};
assert.equal(directorySessionName("TFTP", "D:\\firmware\\", "fallback"), "TFTP @ firmware");
assert.equal(directorySessionName("FTP", "/srv/firmware/", "fallback"), "FTP @ firmware");
assert.equal(resolveSessionSubtitle(undefined, baseSession), "COM1");

const descriptor = {
  subtitle: params => String(params.target ?? ""),
};
assert.equal(
  resolveSessionSubtitle(descriptor, {
    ...baseSession,
    endpoint: "internal-endpoint",
    params: { target: "192.0.2.10:1234" },
    parentId: null,
  }),
  "192.0.2.10:1234",
  "Plugin-owned dynamic subtitle must override the internal endpoint",
);
assert.equal(
  resolveSessionSubtitle(descriptor, {
    ...baseSession,
    endpoint: "Windows PowerShell",
    params: { target: "must-not-override-child" },
    parentId: "shell-root",
  }),
  "Windows PowerShell",
  "Child terminal identity must continue to use its runtime endpoint",
);

const builtinPluginIds = [...pluginCatalog.matchAll(/from\s+["']\.\/([^"']+)["']/g)]
  .map(match => match[1]);
assert.ok(builtinPluginIds.length > 0, "Frontend built-in plugin catalog must not be empty");
assert.equal(
  new Set(builtinPluginIds).size,
  builtinPluginIds.length,
  "Frontend built-in plugin catalog imports must be unique",
);

for (const plugin of builtinPluginIds) {
  const manifest = JSON.parse(await readFile(
    path.join(ROOT, "src", "plugin-manifests", `${plugin}.json`),
    "utf8",
  ));
  if (!manifest.capabilities?.includes("connection")) continue;

  let source;
  try {
    source = await readFile(path.join(ROOT, "src", "plugins", plugin, "index.tsx"), "utf8");
  } catch {
    source = await readFile(path.join(ROOT, "src", "plugins", plugin, "index.ts"), "utf8");
  }
  assert.match(
    source,
    /sessionPresentation\s*:/,
    `${plugin} must own its Session presentation contribution`,
  );
  assert.match(
    source,
    /defaultName\s*:/,
    `${plugin} must own a creation-time default Session name`,
  );
  assert.match(
    source,
    /connectForm\s*:|connectionControls\s*:\s*["']workspace["']/,
    `${plugin} must own its connection form or workspace controls`,
  );
}

console.log("workspace-ui: plugin-owned Session identity, retained Session workspaces, offline workbenches, context menus, runtime independence and reconnect safety contracts preserved");
