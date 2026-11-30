import type { IperfInterval } from "./iperf-events";

export function isChartInterval({ startSecs, endSecs, bandwidthBps }: IperfInterval): boolean {
  return Number.isFinite(startSecs) && startSecs >= 0
    && Number.isFinite(endSecs) && endSecs > startSecs
    && Number.isFinite(bandwidthBps) && bandwidthBps >= 0;
}

export function bandwidthPlotExtents(intervals: readonly IperfInterval[]) {
  let duration = 0;
  let peak = 0;
  for (const interval of intervals) {
    duration = Math.max(duration, interval.endSecs);
    peak = Math.max(peak, interval.bandwidthBps);
  }
  return { duration, peak };
}

export function chartAxis(extent: number, targetTicks: number) {
  const roughStep = extent / targetTicks;
  const base = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const step = ([1, 2, 2.5, 5, 10].find(value => value * base >= roughStep) ?? 10) * base;
  const steps = Math.max(1, Math.ceil(extent / step - 1e-9));
  const precision = Math.min(12, Math.max(0, -Math.floor(Math.log10(step))) + 1);
  return {
    max: steps * step,
    ticks: Array.from({ length: steps + 1 }, (_, i) => i * step),
    precision,
  };
}

export function bandwidthPath(
  intervals: readonly IperfInterval[],
  x: (value: number) => number,
  y: (value: number) => number,
) {
  // Separate moves preserve sample gaps and draw a full span even with a single interval.
  return intervals.map(({ startSecs, endSecs, bandwidthBps }) =>
    `M${x(startSecs).toFixed(2)},${y(bandwidthBps).toFixed(2)}H${x(endSecs).toFixed(2)}`,
  ).join(" ");
}
