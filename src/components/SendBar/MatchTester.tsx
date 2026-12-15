import { useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import ToolDialog from "../common/ToolDialog";
import GlassButton from "../common/GlassButton";
import styles from "../common/ToolDialog.module.css";
import { formatAppError } from "../../utils/appError";
import type { AutoReplyConfig } from "./types";

interface Result {
  hits: { rule_id: string; captures: Record<string, string> }[];
  sends: { format: "text" | "hex"; bytes: number[] }[];
  diagnostics: string[];
}

export default function MatchTester({ config, onClose }: { config: AutoReplyConfig; onClose: () => void }) {
  const { t } = useTranslation();
  const hintId = useId();
  const [input, setInput] = useState("");
  const [hex, setHex] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState("");

  async function preview() {
    setBusy(true);
    setError("");
    setResult(null);
    try {
      setResult(await invoke<Result>("preview_auto_reply", {
        rules: config.rules, matchStrategy: config.matchStrategy, framing: config.framing, input, hex,
      }));
    } catch (problem) {
      setError(formatAppError(problem));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ToolDialog title={t("sendBar.previewRules")} busy={busy} onClose={onClose} actions={
      <>
        <GlassButton size="md" onClick={onClose} disabled={busy}>{t("common.close")}</GlassButton>
        <GlassButton size="md" variant="primary" onClick={() => void preview()} disabled={busy}>
          {t("sendBar.previewRules")}
        </GlassButton>
      </>
    }>
      <label className={styles.checkbox}>
        <input type="checkbox" checked={hex} disabled={busy}
          onChange={event => { setHex(event.target.checked); setResult(null); setError(""); }} />
        <span>{t("sendBar.matchFormatHex")}</span>
      </label>
      <label className={styles.field}>
        <span>{t("sendBar.previewInput")}</span>
        <textarea data-modal-focus className="liquid-glass-input" rows={4}
          aria-describedby={config.framing === "line" && !hex ? hintId : undefined}
          value={input} disabled={busy} onChange={event => { setInput(event.target.value); setResult(null); setError(""); }} />
      </label>
      {config.framing === "line" && !hex && <p id={hintId} className={styles.hint}>{t("sendBar.previewLineHint")}</p>}
      {error && <p role="alert">{error}</p>}
      {result && <>
        <strong>{t("sendBar.previewHits", { count: result.hits.length })}</strong>
        {result.hits.map((hit, index) => (
          <div key={index}>
            {config.rules.find(rule => rule.id === hit.rule_id)?.label ?? hit.rule_id}
            {Object.entries(hit.captures).map(([group, value]) => <code key={group}> [{group}] {value}</code>)}
          </div>
        ))}
        {result.sends.length > 0 && <strong>{t("sendBar.previewBytes")}</strong>}
        {result.sends.map((item, index) => (
          <code key={index}>{item.format === "hex" ? "HEX" : "UTF-8"} {item.bytes.map(byte => byte.toString(16).padStart(2, "0").toUpperCase()).join(" ")}</code>
        ))}
        {result.diagnostics.map((message, index) => <p key={index}>{message}</p>)}
      </>}
    </ToolDialog>
  );
}
