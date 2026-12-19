import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useSession } from "../../../context/SessionContext";
import { formatAppError } from "../../../utils/appError";
import { isSessionLibraryConflict, sessionLibraryService } from "../../../services/sessionLibraryService";
import styles from "../Modbus.module.css";
import {
  parseModbusDefinition,
  parseServerModel,
  type ModbusDefinitionState,
} from "../definition";
import { useBoundDefinitionRevision } from "../useBoundDefinitionRevision";
import type { ModbusStatus, ServerSnapshot } from "../model";
import { MODBUS_WORKBENCH_DEFAULTS, type ModbusServerArea } from "../workbenchDefaults";
import DefinitionConflictNotice from "./DefinitionConflictNotice";

export default function ServerPanel({ sessionId, connected }: { sessionId: string; connected: boolean }) {
  const { t } = useTranslation();
  const { state: sessionState } = useSession();
  const runtimeId = sessionState.tabs.find(tab => tab.id === sessionId)?.runtimeId ?? null;
  const tabDefinitionRevision = sessionState.tabs.find(tab => tab.id === sessionId)?.definitionRevision ?? null;
  const [snapshot, setSnapshot] = useState<ServerSnapshot | null>(null);
  const [area, setArea] = useState<ModbusServerArea>(MODBUS_WORKBENCH_DEFAULTS.serverArea);
  const [address, setAddress] = useState(0);
  const [value, setValue] = useState(0);
  const [error, setError] = useState("");
  const [expectedRevision, setExpectedRevision] = useState(0);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const cursorRef = useRef(0);
  useBoundDefinitionRevision(runtimeId, tabDefinitionRevision, revision => {
    setExpectedRevision(revision);
    setConflict(false);
  });

  useEffect(() => {
    let cancelled = false;
    setConflict(false);
    setExpectedRevision(0);
    setError("");
    // Editing reads take the Session Library definition as the authority; the backend aligns
    // the instance snapshot/revision to it, so the returned revision is the write baseline.
    void sessionLibraryService.getDefinition(sessionId)
      .then(state => {
        if (cancelled) return;
        setExpectedRevision(state.revision);
      })
      .catch(() => { /* Offline/temporary sessions without a definition write from revision 0. */ });
    return () => { cancelled = true; };
  }, [sessionId]);

  const refreshSnapshot = useCallback(() => {
    if (!connected) return;
    void invoke<ServerSnapshot>("modbus_server_snapshot", { sessionId })
      .then(setSnapshot)
      .catch(cause => setError(formatAppError(cause)));
  }, [connected, sessionId]);

  useEffect(() => {
    setError("");
    cursorRef.current = 0;
    if (!connected) {
      setSnapshot(null);
      return;
    }
    refreshSnapshot();
    let mounted = true;
    const refreshIfChanged = async () => {
      try {
        const status = await invoke<ModbusStatus>("modbus_status", {
          sessionId,
          afterSequence: cursorRef.current,
          transactionLimit: 100,
          includeWatchRows: false,
        });
        if (!mounted) return;
        const records = status.transactions.records;
        if (records.length > 0) {
          cursorRef.current = records[records.length - 1].sequence;
          refreshSnapshot();
        }
      } catch {
        // Runtime/session state presents connection failures; retry the lightweight cursor poll.
      }
    };
    const timer = window.setInterval(() => { void refreshIfChanged(); }, 750);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [connected, refreshSnapshot, sessionId]);

  const entries = useMemo(() => {
    if (!snapshot) return [] as [number, boolean | number][];
    if (area === "coil") return snapshot.coils;
    if (area === "discrete_input") return snapshot.discrete_inputs;
    if (area === "input_register") return snapshot.input_registers;
    return snapshot.holding_registers;
  }, [area, snapshot]);

  const definePoint = async () => {
    if (!connected || conflict || saving) return;
    setError("");
    setSaving(true);
    try {
      const state = await invoke<ModbusDefinitionState>("modbus_server_set_value", {
        request: { sessionId, runtimeId, expectedRevision, area, address, value, fault: null },
      });
      setExpectedRevision(state.revision);
      refreshSnapshot();
    } catch (cause) {
      if (isSessionLibraryConflict(cause)) {
        // The local inputs stay visible; defining more points is blocked until a library reload.
        setConflict(true);
      } else {
        setError(formatAppError(cause));
      }
    } finally {
      setSaving(false);
    }
  };

  const reloadFromLibrary = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      const state = await sessionLibraryService.getDefinition(sessionId);
      const definition = parseModbusDefinition(state.definition);
      setExpectedRevision(state.revision);
      // Reset the displayed baseline to the library's initial model when it carries one; the
      // live runtime model keeps its own protocol writes until the user refreshes/reconnects.
      const libraryModel = parseServerModel(definition);
      if (libraryModel) setSnapshot(libraryModel);
      setError("");
      setConflict(false);
    } catch (cause) {
      setError(formatAppError(cause));
    } finally {
      setReloading(false);
    }
  };

  return <div className={styles.panelPage}>
    <section className={styles.workbenchSection}>
      <div className={styles.panelHeading}>
        <div><strong>{t("modbus.serverAddressSpace")}</strong><span className={styles.hint}>{t("modbus.serverAddressSpaceHint")}</span></div>
      </div>

      <div className={styles.subHeading}><strong>{t("modbus.serverDefinePoint")}</strong><span className={styles.hint}>{t("modbus.serverDefineHint")}</span></div>
      <div className={styles.grid}>
        <label className={styles.field}><span className={styles.label}>{t("modbus.columnArea")}</span><select className="liquid-glass-input liquid-glass-select" value={area} onChange={event => setArea(event.target.value as ModbusServerArea)}><option value="coil">Coils</option><option value="discrete_input">Discrete Inputs</option><option value="holding_register">Holding Registers</option><option value="input_register">Input Registers</option></select></label>
        <label className={styles.field}><span className={styles.label}>{t("modbus.columnProtocolAddress")}</span><input className="liquid-glass-input" type="number" min={0} max={65535} value={address} onChange={event => setAddress(Number(event.target.value))} /></label>
        <label className={styles.field}><span className={styles.label}>{t("modbus.serverInitialCurrentValue")}</span><input className="liquid-glass-input" type="number" min={0} max={area === "coil" || area === "discrete_input" ? 1 : 65535} value={value} onChange={event => setValue(Number(event.target.value))} /></label>
      </div>
      <div className={styles.actions}>
        <button className="liquid-glass-button" disabled={!connected || conflict || saving} onClick={() => void definePoint()}>{t("modbus.serverApplyPoint")}</button>
        <button className="liquid-glass-button" disabled={!connected} onClick={refreshSnapshot}>{t("modbus.refresh")}</button>
      </div>
      {conflict && <DefinitionConflictNotice busy={reloading} onReload={() => void reloadFromLibrary()} testId="modbus-server-conflict" />}
      {!connected && <span className={styles.hint}>{t("modbus.serverConnectHint")}</span>}
      {error && <span className={styles.error}>{error}</span>}
    </section>

    <section className={styles.workbenchSection}>
      <div className={styles.subHeading}><strong>{t("modbus.serverCurrentArea")}</strong><span className={styles.hint}>{t("modbus.serverRefreshHint")}</span></div>
      {!connected ? <div className={styles.emptyState}>{t("modbus.serverDisconnected")}</div> : <div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>{t("modbus.columnProtocolAddress")}</th><th>{t("modbus.columnTraditionalReference")}</th><th>{t("modbus.columnValue")}</th></tr></thead><tbody>{entries.length === 0 ? <tr><td colSpan={3} className={styles.empty}>{t("modbus.serverNoPoints")}</td></tr> : entries.map(([entryAddress, entryValue]) => <tr key={entryAddress}><td>{entryAddress}</td><td>{reference(area, entryAddress)}</td><td className={styles.mono}>{String(entryValue)}</td></tr>)}</tbody></table></div>}
    </section>
  </div>;
}

function reference(area: ModbusServerArea, address: number): string {
  const base = area === "coil" ? 1 : area === "discrete_input" ? 10001 : area === "input_register" ? 30001 : 40001;
  return String(base + address).padStart(5, "0");
}
