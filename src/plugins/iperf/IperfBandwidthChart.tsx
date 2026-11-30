import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { bandwidthPath, bandwidthPlotExtents, chartAxis } from "./iperf-chart";
import type { IperfInterval } from "./iperf-events";
import { throughputUnit } from "./iperf-utils";
import styles from "./IperfSessionView.module.css";

interface Props {
  intervals: readonly IperfInterval[];
  labelId: string;
}

export default function IperfBandwidthChart({ intervals, labelId }: Props) {
  const { t, i18n } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const { duration, peak } = useMemo(() => bandwidthPlotExtents(intervals), [intervals]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const unit = throughputUnit(peak);
  const compact = width < 360;
  const height = compact ? 132 : 160;
  const left = compact ? 44 : 54;
  const right = Math.max(left + 1, width - 22);
  const top = 22;
  const bottom = height - 24;
  const timeAxis = chartAxis(duration, compact ? 3 : 5);
  const rateAxis = chartAxis(peak / unit.scale || 1, compact ? 3 : 4);
  const x = (value: number) => left + value / timeAxis.max * (right - left);
  const y = (value: number) => bottom - value / rateAxis.max * (bottom - top);
  const language = i18n.resolvedLanguage;
  const timeLabel = new Intl.NumberFormat(language, { maximumFractionDigits: timeAxis.precision });
  const rateLabel = new Intl.NumberFormat(language, { maximumFractionDigits: rateAxis.precision });

  return (
    <div ref={containerRef} className={styles.chartContainer}>
      {width > left + 24 && (
        <svg className={styles.chart} width={width} height={height} role="img" aria-labelledby={labelId}>
          <text x={left - 6} y={12} textAnchor="end">{t(unit.label)}</text>
          {rateAxis.ticks.map(rate => (
            <g key={rate}>
              <line x1={left} x2={right} y1={y(rate)} y2={y(rate)} className={styles.chartGrid} />
              <text x={left - 6} y={y(rate) + 4} textAnchor="end">{rateLabel.format(rate)}</text>
            </g>
          ))}
          {timeAxis.ticks.map(time => (
            <text key={time} x={x(time)} y={height - 6} textAnchor="middle">
              {timeLabel.format(time)}
            </text>
          ))}
          <text x={right} y={12} textAnchor="end">{t("iperf.seconds")}</text>
          <path className={styles.chartAxis} d={`M${left},${top}V${bottom}H${right}`} />
          <path className={styles.chartLine} d={bandwidthPath(intervals, x, value => y(value / unit.scale))} />
        </svg>
      )}
    </div>
  );
}
