import { useState } from "react";
import { useTranslation } from "react-i18next";
import GlassButton from "../../components/common/GlassButton";
import Icon from "../../components/common/Icon";
import type { IperfInterval } from "./iperf-events";
import { formatMbps } from "./iperf-utils";
import styles from "./IperfSessionView.module.css";

const PAGE_SIZE = 20;

export default function IperfIntervalTable({ intervals }: { intervals: readonly IperfInterval[] }) {
  const { t, i18n } = useTranslation();
  const [requestedPage, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(intervals.length / PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount);
  const offset = (page - 1) * PAGE_SIZE;
  const visible = intervals.slice(offset, offset + PAGE_SIZE);
  const time = new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 6 });
  const seconds = t("iperf.seconds");
  const units = {
    gbps: t("iperf.unitGbps"),
    mbps: t("iperf.unitMbps"),
    kbps: t("iperf.unitKbps"),
    bps: t("iperf.unitBps"),
  };

  return (
    <details className={styles.chartDetails}>
      <summary>{t("iperf.intervalData")}</summary>
      <table className={styles.summaryTable} aria-label={t("iperf.intervalData")}>
        <thead>
          <tr>
            <th scope="col">{t("iperf.intervalTime")}</th>
            <th scope="col" className={styles.intervalRate}>{t("iperf.intervalThroughput")}</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((interval, index) => (
            <tr key={offset + index}>
              <td>{time.format(interval.startSecs)}–{time.format(interval.endSecs)} {seconds}</td>
              <td className={styles.intervalRate}>{formatMbps(interval.bandwidthBps, units)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {pageCount > 1 && (
        <div className={styles.intervalPager}>
          <GlassButton type="button" size="sm" iconOnly disabled={page === 1}
            aria-label={t("iperf.previousIntervals")} onClick={() => setPage(page - 1)}>
            <Icon name="arrow-left" size="xs" />
          </GlassButton>
          <output>{t("iperf.intervalPage", { page, total: pageCount })}</output>
          <GlassButton type="button" size="sm" iconOnly disabled={page === pageCount}
            aria-label={t("iperf.nextIntervals")} onClick={() => setPage(page + 1)}>
            <Icon name="arrow-right" size="xs" />
          </GlassButton>
        </div>
      )}
    </details>
  );
}
