import { definePlugin, type PluginManifest } from "../../core/plugin-registry";
import manifestJson from "../../plugin-manifests/modbus.json";
import ModbusConnectForm from "./ModbusConnectForm";
import ModbusSessionView from "./ModbusSessionView";
import ModbusStatusBarItem from "./ModbusStatusBarItem";
import { modbusLocales } from "./locales";
import { defaultModbusSessionParams, normalizeModbusSessionParams } from "./model";
import { modbusEndpointLabel, modbusSessionTitle } from "./presentation";

export const modbusPlugin = definePlugin({
  manifest: manifestJson as PluginManifest,
  connectForm: ModbusConnectForm,
  defaultConnectionParams: () => defaultModbusSessionParams(),
  normalizeConnectionParams: params => normalizeModbusSessionParams(params),
  defaultSessionOptions: () => ({ transferEnabled: false, sendBarEnabled: false }),
  isConnectionConfigValid: params => {
    const config = normalizeModbusSessionParams(params);
    if (config.mode === "tcp") {
      return config.host.trim().length > 0
        && Number.isInteger(config.port)
        && config.port >= 1
        && config.port <= 65535;
    }
    return config.serial_port.trim().length > 0;
  },
  resolveEndpoint: params => modbusEndpointLabel(params),
  sessionPresentation: {
    defaultName: params => modbusSessionTitle(params),
    subtitle: params => modbusEndpointLabel(params),
  },
  customView: ModbusSessionView,
  rightSidebar: {
    available: () => true,
  },
  locales: modbusLocales,
  statusBarItems: [
    {
      id: "modbus-runtime",
      priority: 850,
      when: ({ activeTab }) => activeTab?.pluginId === "modbus"
        && (activeTab.state === "connected"),
      render: context => <ModbusStatusBarItem context={context} />,
    },
  ],
});
