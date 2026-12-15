/**
 * iperf 记录详情：实时日志 + 汇总表 + 带宽-时间图表
 */
import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import Icon from "../../components/common/Icon";
import IperfLogBox from "./IperfLogBox";
import IperfSummaryTable from "./IperfSummaryTable";
import IperfBandwidthChart from "./IperfBandwidthChart";
import IperfIntervalTable from "./IperfIntervalTable";
import { isChartInterval } from "./iperf-chart";
import type { IperfRecord } from "./iperf-events";
import { appErrorDetail, formatAppError } from "../../utils/appError";
import styles from "./IperfSessionView.module.css";

interface Props {
  record: IperfRecord | null;
}

export default function IperfRecordDetail({ record }: Props) {
  const { t } = useTranslation();
  const chartTitleId = useId();
  const sourceIntervals = record?.intervals;
  const intervals = useMemo(() => sourceIntervals?.filter(isChartInterval) ?? [], [sourceIntervals]);

  if (!record) {
    return (
      <div className={`${styles.panel} liquid-glass-card`}>
        <h3>{t("iperf.recordDetail")}</h3>
        <div className={styles.noData}>{t("iperf.noData")}</div>
      </div>
    );
  }

  return (
    <div className={`${styles.panel} liquid-glass-card`}>
      <div className={styles.panelHeader}>
        <h3>{t("iperf.recordDetail")}</h3>
        {record.status === "running" && (
          <span className={styles.statusRunning}>{t("iperf.testRunning")}</span>
        )}
        {record.status === "completed" && (
          <span className={styles.statusStopped}>{t("iperf.testComplete")}</span>
        )}
        {record.status === "completed" && record.warning && (
          <span className={styles.statusFailed}>{record.warning}</span>
        )}
        {record.status === "failed" && (
          <span
            className={styles.statusFailed}
            title={record.error ? appErrorDetail(record.error) : undefined}
          >
            {record.error ? formatAppError(record.error) : t("iperf.testFailed")}
          </span>
        )}
      </div>

      <IperfSummaryTable record={record} />
      <div className={styles.chartSection}>
        <h4 className={styles.chartHeading} id={chartTitleId}>
          <Icon name="chart" size="sm" /> {t("iperf.bandwidthChart")}
        </h4>
        {intervals.length > 0 ? (
          <>
            <IperfBandwidthChart intervals={intervals} labelId={chartTitleId} />
            <IperfIntervalTable key={record.id} intervals={intervals} />
          </>
        ) : (
          <div className={styles.noData}>{t("iperf.noData")}</div>
        )}
      </div>
      <IperfLogBox key={record.id} record={record} />
    </div>
  );
}
