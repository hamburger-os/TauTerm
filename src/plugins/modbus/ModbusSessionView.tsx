import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useSession } from "../../context/SessionContext";
import { frontendError } from "../../utils/localError";
import styles from "./Modbus.module.css";
import {
  normalizeModbusSessionParams,
  requestOperation,
  unitIdMax,
  type ModbusMode,
  type ModbusOperation,
  type ModbusRequest,
  type TransactionResult,
} from "./model";
import AdvancedPanel from "./components/AdvancedPanel";
import MonitorPanel from "./components/MonitorPanel";
import ReadWritePanel from "./components/ReadWritePanel";
import ServerPanel from "./components/ServerPanel";
import TransactionsPanel from "./components/TransactionsPanel";

type Page = "readwrite" | "monitor" | "transactions" | "advanced" | "server";
type ClientAction = ModbusRequest | Extract<ModbusOperation, { kind: "raw_adu" }>;

export default function ModbusSessionView({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const { state } = useSession();
  const tab = state.tabs.find(item => item.id === sessionId);
  const params = useMemo(() => normalizeModbusSessionParams(tab?.params ?? {}), [tab?.params]);
  // Display labels are derived by the shared Session presentation from the existing
  // tab/projection. This view never writes normalized params back to the saved asset:
  // that silent write-back would bypass Session Library revision CAS.
  const role = params.role;
  const mode = params.mode as ModbusMode;
  const connected = tab?.state === "connected";
  const [page, setPage] = useState<Page>(role === "server" ? "server" : "readwrite");
  const [targetUnit, setTargetUnit] = useState(params.unit_id);

  useEffect(() => {
    setPage(role === "server" ? "server" : "readwrite");
  }, [role, sessionId]);

  useEffect(() => {
    setTargetUnit(params.unit_id);
  }, [params.unit_id, sessionId]);

  const execute = async (action: ClientAction) => {
    if (!connected) throw frontendError("ui_modbus_not_connected");
    const operation: ModbusOperation = action.kind === "raw_adu"
      ? action
      : requestOperation(targetUnit, action);
    return invoke<TransactionResult>("modbus_execute", { sessionId, operation });
  };

  const pages = useMemo<[Page, string][]>(() => role === "server"
    ? [["server", t("modbus.tabServer")], ["transactions", t("modbus.tabTransactions")], ["advanced", t("modbus.tabAdvanced")]]
    : [["readwrite", t("modbus.tabReadWrite")], ["monitor", t("modbus.tabMonitor")], ["transactions", t("modbus.tabTransactions")], ["advanced", t("modbus.tabAdvanced")]], [role, t]);
  return <div className={styles.root} data-testid="tauterm-modbus-session-view">
    <nav className={styles.tabs} aria-label="Modbus workspace tabs">
      {pages.map(([id, label]) => <button key={id} type="button" className={`${styles.tabButton} liquid-glass-button ${page === id ? "liquid-theme-selected" : ""}`} aria-pressed={page === id} onClick={() => setPage(id)}>{label}</button>)}
    </nav>

    <div className={styles.body}>
      <main key={sessionId} className={styles.workspaceSurface}>
        {page === "readwrite" && <ReadWritePanel execute={execute} connected={connected} targetUnit={targetUnit} maxUnitId={unitIdMax(mode)} onTargetUnitChange={setTargetUnit} />}
        {page === "monitor" && <MonitorPanel sessionId={sessionId} connected={connected} mode={mode} defaultUnitId={params.unit_id} />}
        {page === "transactions" && <TransactionsPanel sessionId={sessionId} connected={connected} />}
        {page === "advanced" && <AdvancedPanel sessionId={sessionId} execute={execute} mode={mode} role={role} connected={connected} />}
        {page === "server" && <ServerPanel sessionId={sessionId} connected={connected} />}
      </main>
    </div>
  </div>;
}
