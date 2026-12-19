import type { SessionDefinitionState } from "../../core/session-library";
import type { ServerFaultConfig, ServerSnapshot, WatchRow } from "./model";

/**
 * Modbus engineering-definition helpers shared by the workbench panels.
 *
 * The Session Library definition row (`{ watchRows, serverModel, serverFault }`) is the single
 * editing authority for a saved asset. Writes carry the `expectedRevision` the draft was loaded
 * from and the backend rejects a stale baseline with `session_library_conflict`; the panels then
 * stop writing, keep the local draft visible and offer an explicit reload from the library.
 */
export type ModbusDefinition = {
  watchRows?: WatchRow[];
  serverModel?: ServerSnapshot | null;
  serverFault?: ServerFaultConfig | null;
};

export function parseModbusDefinition(definition: unknown): ModbusDefinition {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return {};
  const source = definition as Record<string, unknown>;
  const parsed: ModbusDefinition = {};
  if (Array.isArray(source.watchRows)) {
    parsed.watchRows = source.watchRows.filter(
      (row): row is WatchRow => Boolean(
        row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string",
      ),
    );
  }
  if (source.serverModel && typeof source.serverModel === "object") {
    parsed.serverModel = source.serverModel as ServerSnapshot;
  }
  if (source.serverFault && typeof source.serverFault === "object") {
    parsed.serverFault = source.serverFault as ServerFaultConfig;
  }
  return parsed;
}

/** Watch rows from a definition, or `null` when the definition carries none we can trust. */
export function parseWatchRows(definition: ModbusDefinition): WatchRow[] | null {
  const rows = definition.watchRows;
  if (!Array.isArray(rows)) return null;
  return rows.every(row => row && typeof row.id === "string") ? rows : null;
}

/** Server fault draft from a definition, normalized exactly like the backend accepts it. */
export function parseServerFault(definition: ModbusDefinition): ServerFaultConfig | null {
  const raw: unknown = definition.serverFault;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const delay = record.delay_ms;
  const exception = record.exception_code;
  if (
    typeof record.no_response !== "boolean"
    || typeof delay !== "number"
    || !Number.isFinite(delay)
    || !(exception === null
      || (typeof exception === "number" && Number.isInteger(exception)))
  ) {
    return null;
  }
  return {
    no_response: record.no_response,
    delay_ms: Math.min(60000, Math.max(0, Math.trunc(delay))),
    exception_code: exception as number | null,
  };
}

/** Server initial model from a definition, or `null` when absent/malformed. */
export function parseServerModel(definition: ModbusDefinition): ServerSnapshot | null {
  const raw: unknown = definition.serverModel;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = ["coils", "discrete_inputs", "holding_registers", "input_registers"] as const;
  return keys.every(key => Array.isArray(record[key])) ? (raw as ServerSnapshot) : null;
}

/** Wire shape returned by `modbus_watch_set` / `modbus_server_set_value`. */
export type ModbusDefinitionState = SessionDefinitionState;
