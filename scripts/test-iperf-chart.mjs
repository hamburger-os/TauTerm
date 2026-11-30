import assert from "node:assert/strict";
import { bandwidthPath, bandwidthPlotExtents, chartAxis, isChartInterval } from "../src/plugins/iperf/iperf-chart.ts";
import { throughputUnit } from "../src/plugins/iperf/iperf-utils.ts";

for (const extent of [0.001, 0.38, 1, 1.52, 60, 86_400]) {
  for (const density of [3, 4, 5]) {
    const axis = chartAxis(extent, density);
    const displayedTicks = axis.ticks.map(value => value.toFixed(axis.precision));
    assert.equal(new Set(displayedTicks).size, displayedTicks.length, "ticks must remain distinct after display rounding");
    assert.ok(axis.max >= extent - 1e-9, "axis must contain all samples");
  }
}

const sample = (startSecs, endSecs, bandwidthBps) => ({ startSecs, endSecs, bandwidthBps });
const first = sample(0, 0.25, 420);
const second = sample(1, 1.52, 900);
const intervals = [first, second, sample(1, 1, 1), sample(2, 3, NaN)].filter(isChartInterval);
assert.deepEqual(intervals, [first, second]);
assert.deepEqual(bandwidthPlotExtents(intervals), { duration: 1.52, peak: 900 });
const direct = value => value;
assert.equal(bandwidthPath([first], direct, direct), "M0.00,420.00H0.25", "a single interval must draw a full span");
assert.equal(bandwidthPath(intervals, direct, direct), "M0.00,420.00H0.25 M1.00,900.00H1.52", "missing time must leave a gap");
assert.equal(throughputUnit(0).key, "bps");
assert.equal(throughputUnit(999_999).key, "kbps");
assert.equal(throughputUnit(1e6).key, "mbps");
assert.equal(throughputUnit(1e9).key, "gbps");
console.log("iperf chart: unique ticks, units, interval extent, single sample and missing samples");
