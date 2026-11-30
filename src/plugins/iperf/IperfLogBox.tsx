import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Icon from "../../components/common/Icon";
import type { IperfRecord } from "./iperf-events";
import { formatIntervalLine, IPERF_HEADER_TCP, IPERF_HEADER_UDP } from "./iperf-utils";
import styles from "./IperfSessionView.module.css";

export default function IperfLogBox({ record }: { record: IperfRecord }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLPreElement>(null);
  const { intervals, protocol, parallelStreams, summary } = record;

  useEffect(() => {
    const box = boxRef.current;
    if (open && box) box.scrollTop = box.scrollHeight;
  }, [intervals, open, summary]);

  let log = "";
  if (open) {
    const streamLabel = parallelStreams > 1 ? "SUM" : "1";
    const lines = [protocol === "udp" ? IPERF_HEADER_UDP : IPERF_HEADER_TCP];
    for (const interval of intervals) lines.push(formatIntervalLine(interval, streamLabel));
    if (summary) {
      lines.push(formatIntervalLine({
        ...summary,
        startSecs: 0,
        endSecs: summary.durationSecs,
        transferredBytes: summary.totalBytes,
        bandwidthBps: summary.avgBandwidthBps,
      }, streamLabel));
    }
    log = lines.join("\n");
  }

  return (
    <details className={styles.chartDetails} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><Icon name="log" size="xs" /> {t("iperf.resultLog")}</summary>
      {open && <pre ref={boxRef} className={styles.logBox}>{log}</pre>}
    </details>
  );
}
