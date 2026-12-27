import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SignalBatchPayload } from "../../core/generated/SignalBatchPayload";
import {
  computeAutoViewport,
  findNearestSample,
  formatSignalValue,
  formatTimeTickMs,
  panTimeRange,
  PLOT_CHANNEL_COLORS,
  zoomTimeRange,
} from "../../core/signal-plotter";
import { useTheme } from "../../context/ThemeContext";
import GlassButton from "../common/GlassButton";
import styles from "./SignalPlotterCanvas.module.css";

interface SignalPlotterCanvasProps {
  batch: SignalBatchPayload | null;
  height?: number;
  emptyMessage?: string;
}

const PAD_LEFT = 46;
const PAD_RIGHT = 10;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;

/**
 * Zero-dependency high-DPI HTML5 Canvas 2D waveform plotter (1–8 curves).
 *
 * Shared by Right-Sidebar `SignalPlotterPanel` (live 20 Hz) and
 * `CaptureReplayOverlay` (offline capture analysis).
 */
export default function SignalPlotterCanvas({
  batch,
  height = 200,
  emptyMessage,
}: SignalPlotterCanvasProps) {
  const { t } = useTranslation();
  const { theme } = useTheme();

  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasWidth, setCanvasWidth] = useState(320);
  const [hiddenChannels, setHiddenChannels] = useState<Set<string>>(() => new Set());
  const [xOverride, setXOverride] = useState<{ xMin: number; xMax: number } | null>(null);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const dragRef = useRef<{ startX: number; origMin: number; origMax: number } | null>(null);

  const channels = batch?.channels ?? [];

  const fullExtent = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;
    for (const ch of channels) {
      if (hiddenChannels.has(ch.name)) continue;
      for (const pt of ch.points) {
        if (pt.tMs < min) min = pt.tMs;
        if (pt.tMs > max) max = pt.tMs;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max) ? { xMin: min, xMax: max } : null;
  }, [channels, hiddenChannels]);

  const viewport = useMemo(
    () => computeAutoViewport(channels, hiddenChannels, xOverride),
    [channels, hiddenChannels, xOverride],
  );

  // Auto-reset zoom override when cleared or switched to a disjoint time range.
  useEffect(() => {
    if (!xOverride) return;
    if (!fullExtent || fullExtent.xMax < xOverride.xMin || fullExtent.xMin > xOverride.xMax) {
      setXOverride(null);
    }
  }, [fullExtent, xOverride]);

  // Measure container width once and on resize.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const next = Math.max(80, Math.floor(el.clientWidth));
      setCanvasWidth(prev => (prev === next ? prev : next));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Attach non-passive wheel listener so zooming never scrolls the sidebar underneath.
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const fullExtentRef = useRef(fullExtent);
  fullExtentRef.current = fullExtent;
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      const vp = viewportRef.current;
      const extent = fullExtentRef.current;
      if (!vp || !extent) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(10, rect.width - PAD_LEFT - PAD_RIGHT);
      const ratio = (event.clientX - rect.left - PAD_LEFT) / plotW;
      const factor = event.deltaY < 0 ? 0.78 : 1.28;
      setXOverride(zoomTimeRange(vp.xMin, vp.xMax, extent.xMin, extent.xMax, ratio, factor));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  // Draw Canvas 2D frame whenever data, viewport, theme, hover cursor, or size changes.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvasWidth;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const computed = getComputedStyle(canvas);
    const monoFont = computed.getPropertyValue("--font-mono").trim() || "monospace";
    const isLight = theme === "frosted";
    const gridColor =
      computed.getPropertyValue("--content-divider").trim()
      || (isLight ? "rgba(15, 23, 42, 0.10)" : "rgba(255, 255, 255, 0.09)");
    const axisTextColor =
      computed.getPropertyValue("--text-secondary").trim()
      || (isLight ? "rgba(15, 23, 42, 0.65)" : "rgba(226, 232, 240, 0.65)");
    const cursorColor =
      computed.getPropertyValue("--text-primary").trim()
      || (isLight ? "rgba(15, 23, 42, 0.35)" : "rgba(255, 255, 255, 0.35)");

    const plotW = Math.max(10, width - PAD_LEFT - PAD_RIGHT);
    const plotH = Math.max(10, height - PAD_TOP - PAD_BOTTOM);

    if (!viewport) {
      ctx.restore();
      return;
    }

    const xSpan = Math.max(1e-6, viewport.xMax - viewport.xMin);
    const ySpan = Math.max(1e-9, viewport.yMax - viewport.yMin);
    const toX = (tMs: number) => PAD_LEFT + ((tMs - viewport.xMin) / xSpan) * plotW;
    const toY = (val: number) => PAD_TOP + (1 - (val - viewport.yMin) / ySpan) * plotH;

    // Horizontal grid & Y ticks (4 intervals)
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.fillStyle = axisTextColor;
    ctx.font = `10px ${monoFont}`;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    for (let i = 0; i <= 4; i += 1) {
      const ratio = i / 4;
      const y = Math.round(PAD_TOP + ratio * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(PAD_LEFT, y);
      ctx.lineTo(PAD_LEFT + plotW, y);
      ctx.stroke();

      const val = viewport.yMax - ratio * ySpan;
      ctx.fillText(formatSignalValue(val), PAD_LEFT - 5, y);
    }

    // Vertical grid & X ticks (4 intervals)
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let i = 0; i <= 4; i += 1) {
      const ratio = i / 4;
      const x = Math.round(PAD_LEFT + ratio * plotW) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, PAD_TOP);
      ctx.lineTo(x, PAD_TOP + plotH);
      ctx.stroke();

      const tMs = viewport.xMin + ratio * xSpan;
      ctx.fillText(formatTimeTickMs(tMs, xSpan), x, PAD_TOP + plotH + 5);
    }

    // Clip to plot area for curves
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD_LEFT, PAD_TOP, plotW, plotH);
    ctx.clip();

    channels.forEach((ch, idx) => {
      if (hiddenChannels.has(ch.name) || ch.points.length === 0) return;
      const color = PLOT_CHANNEL_COLORS[idx % PLOT_CHANNEL_COLORS.length];
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = "round";
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < ch.points.length; i += 1) {
        const pt = ch.points[i];
        const x = toX(pt.tMs);
        const y = toY(pt.value);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    });

    // Hover crosshair + sample dots
    if (hoverX !== null && hoverX >= PAD_LEFT && hoverX <= PAD_LEFT + plotW) {
      const cx = Math.round(hoverX) + 0.5;
      ctx.strokeStyle = cursorColor;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, PAD_TOP);
      ctx.lineTo(cx, PAD_TOP + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      const targetMs = viewport.xMin + ((hoverX - PAD_LEFT) / plotW) * xSpan;
      channels.forEach((ch, idx) => {
        if (hiddenChannels.has(ch.name)) return;
        const nearest = findNearestSample(ch.points, targetMs);
        if (!nearest) return;
        const px = toX(nearest.tMs);
        const py = toY(nearest.value);
        ctx.fillStyle = PLOT_CHANNEL_COLORS[idx % PLOT_CHANNEL_COLORS.length];
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    ctx.restore();
    ctx.restore();
  }, [canvasWidth, height, channels, hiddenChannels, viewport, theme, hoverX]);

  const handleMouseDown = useCallback((event: React.MouseEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || !viewport || !xOverride) return;
    dragRef.current = {
      startX: event.clientX,
      origMin: viewport.xMin,
      origMax: viewport.xMax,
    };
  }, [viewport, xOverride]);

  const handleMouseMove = useCallback((event: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setHoverX(event.clientX - rect.left);
    const drag = dragRef.current;
    if (drag && fullExtent) {
      const plotW = Math.max(10, rect.width - PAD_LEFT - PAD_RIGHT);
      const deltaRatio = -(event.clientX - drag.startX) / plotW;
      setXOverride(panTimeRange(drag.origMin, drag.origMax, fullExtent.xMin, fullExtent.xMax, deltaRatio));
    }
  }, [fullExtent]);

  const handleMouseUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  const handleMouseLeave = useCallback(() => {
    dragRef.current = null;
    setHoverX(null);
  }, []);

  const toggleChannel = useCallback((name: string) => {
    setHiddenChannels(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const hoverReadout = useMemo(() => {
    if (hoverX === null || !viewport) return null;
    const plotW = Math.max(10, canvasWidth - PAD_LEFT - PAD_RIGHT);
    if (hoverX < PAD_LEFT || hoverX > PAD_LEFT + plotW) return null;
    const targetMs = viewport.xMin + ((hoverX - PAD_LEFT) / plotW) * (viewport.xMax - viewport.xMin);
    const items = channels
      .map((ch, idx) => ({
        name: ch.name,
        color: PLOT_CHANNEL_COLORS[idx % PLOT_CHANNEL_COLORS.length],
        hidden: hiddenChannels.has(ch.name),
        sample: findNearestSample(ch.points, targetMs),
      }))
      .filter(item => !item.hidden && item.sample !== null);
    if (items.length === 0) return null;
    return { targetMs, items };
  }, [hoverX, viewport, canvasWidth, channels, hiddenChannels]);

  return (
    <div className={styles.root}>
      <div ref={wrapRef} className={styles.canvasWrap} style={{ height }}>
        <canvas
          ref={canvasRef}
          className={styles.canvas}
          style={{ width: canvasWidth, height }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          onDoubleClick={() => setXOverride(null)}
        />

        {!viewport && (
          <div className={styles.emptyOverlay}>
            {emptyMessage ?? t("plotter.emptyHint")}
          </div>
        )}

        {xOverride && (
          <div className={styles.zoomOverlay}>
            <GlassButton size="sm" variant="secondary" onClick={() => setXOverride(null)}>
              {t("plotter.resetZoom")}
            </GlassButton>
          </div>
        )}

        {hoverReadout && (
          <div className={styles.cursorBar}>
            <span className={styles.cursorTime}>
              {formatTimeTickMs(
                hoverReadout.targetMs,
                viewport ? viewport.xMax - viewport.xMin : 1000,
              )}
            </span>
            {hoverReadout.items.map(item => (
              <span key={item.name} className={styles.cursorItem}>
                <span className={styles.dot} style={{ background: item.color }} />
                <span>{item.name}:</span>
                <strong>{formatSignalValue(item.sample!.value)}</strong>
              </span>
            ))}
          </div>
        )}
      </div>

      {channels.length > 0 && (
        <div className={styles.statsList}>
          {channels.map((ch, idx) => {
            const color = PLOT_CHANNEL_COLORS[idx % PLOT_CHANNEL_COLORS.length];
            const hidden = hiddenChannels.has(ch.name);
            return (
              <button
                key={ch.name}
                type="button"
                className={`${styles.statRow} liquid-interactive-row ${hidden ? styles.statHidden : ""}`}
                onClick={() => toggleChannel(ch.name)}
                title={t("plotter.toggleChannelHint")}
              >
                <span className={styles.statName}>
                  <span className={styles.dot} style={{ background: color }} />
                  <span className={styles.nameText}>{ch.name}</span>
                </span>
                <span className={styles.statLatest}>{formatSignalValue(ch.latest)}</span>
                <span className={styles.statRange}>
                  {formatSignalValue(ch.min)} / {formatSignalValue(ch.avg)} / {formatSignalValue(ch.max)}
                </span>
                <span className={styles.statHz}>
                  {ch.hz >= 0.1 ? `${ch.hz.toFixed(1)}Hz` : `${ch.sampleCount}pt`}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {batch && (
        <div className={styles.metaStrip}>
          <span>{t("plotter.framesCount", { count: batch.totalFrames })}</span>
          {batch.parseErrors > 0 && (
            <span className={styles.metaWarn}>
              {t("plotter.parseErrors", { count: batch.parseErrors })}
            </span>
          )}
          {batch.droppedFrames > 0 && (
            <span className={styles.metaWarn}>
              {t("plotter.droppedFrames", { count: batch.droppedFrames })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
