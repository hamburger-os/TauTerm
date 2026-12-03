import { useId, useState, type CSSProperties } from "react";
import { useTheme } from "../../context/ThemeContext";
import styles from "./SegmentedControl.module.css";

const SEGMENT_WIDTH = 144;
const HEIGHT = 46;
const INSET = 3;
const RADIUS = HEIGHT / 2 - INSET;
const EDGE_WIDTH = 12;
const FILTER_SCALE = 29;
const FILTER_PADDING = Math.ceil(FILTER_SCALE / 2);

let displacementMap: string | undefined;

function getDisplacementMap() {
  if (displacementMap) return displacementMap;
  const canvas = document.createElement("canvas");
  canvas.width = SEGMENT_WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) return undefined;

  const map = context.createImageData(SEGMENT_WIDTH, HEIGHT);
  const left = INSET + RADIUS;
  const right = SEGMENT_WIDTH - left;

  // Sample along the inward normal so the lens pulls nearby track pixels toward its rim.
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < SEGMENT_WIDTH; x++) {
      const px = x + 0.5;
      const dx = px - Math.max(left, Math.min(px, right));
      const dy = y + 0.5 - HEIGHT / 2;
      const distance = Math.hypot(dx, dy);
      const depth = RADIUS - distance;
      const edge = Math.max(0, 1 - Math.abs(depth) / EDGE_WIDTH);
      const strength = 116 * edge ** 2 / (distance || 1);
      const index = 4 * (y * SEGMENT_WIDTH + x);
      map.data[index] = 128 - strength * dx;
      map.data[index + 1] = 128 - strength * dy;
      map.data[index + 3] = 255;
    }
  }

  context.putImageData(map, 0, 0);
  displacementMap = canvas.toDataURL("image/png");
  return displacementMap;
}

function SelectionLens({ selectedIndex, optionCount }: { selectedIndex: number; optionCount: number }) {
  const id = useId();
  const [map] = useState(getDisplacementMap);
  const trackWidth = SEGMENT_WIDTH * optionCount;
  const trackSample = `${id}-track-sample`;
  const lensBounds = { x: INSET, y: INSET, width: SEGMENT_WIDTH - 2 * INSET, height: 2 * RADIUS, rx: RADIUS };
  const sampleBounds = {
    x: -FILTER_PADDING,
    y: -FILTER_PADDING,
    width: SEGMENT_WIDTH + 2 * FILTER_PADDING,
    height: HEIGHT + 2 * FILTER_PADDING,
  };

  return (
    <svg
      aria-hidden="true"
      className={styles.optics}
      preserveAspectRatio="none"
      viewBox={`0 0 ${trackWidth} ${HEIGHT}`}
      style={{ "--lens-offset": `${selectedIndex * SEGMENT_WIDTH}px` } as CSSProperties}
    >
      <defs>
        <linearGradient id={`${id}-track-light`} x2="0" y2="1">
          <stop className={styles.trackHighlight} />
          <stop offset="0.14" className={styles.trackShoulder} />
          <stop offset="0.39" className={styles.trackClear} />
          <stop offset="0.71" className={styles.trackClear} />
          <stop offset="1" className={styles.trackShade} />
        </linearGradient>
        <radialGradient id={`${id}-track-tint`} cx="0.23" cy="0" r="0.76">
          <stop className={styles.trackTint} />
          <stop offset="1" className={styles.trackClear} />
        </radialGradient>
        <linearGradient id={`${id}-rim`} x2="0" y2="1">
          <stop className={styles.rimHighlight} />
          <stop offset="0.55" className={styles.rimShade} />
          <stop offset="1" className={styles.rimLowerEdge} />
        </linearGradient>
        <g id={trackSample}>
          <rect width={trackWidth} height={HEIGHT} fill={`url(#${id}-track-light)`} />
          <rect width={trackWidth} height={HEIGHT} fill={`url(#${id}-track-tint)`} />
        </g>
        <clipPath id={`${id}-clip`}>
          <rect {...lensBounds} />
        </clipPath>
        {map && (
          <filter id={`${id}-refraction`} {...sampleBounds} filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feImage href={map} x={0} y={0} width={SEGMENT_WIDTH} height={HEIGHT} result="displacement" />
            <feDisplacementMap in="SourceGraphic" in2="displacement" scale={FILTER_SCALE} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        )}
      </defs>
      <g className={styles.lens} data-testid="selection-lens">
        <rect {...lensBounds} className={styles.lensFill} />
        <g clipPath={`url(#${id}-clip)`}>
          <g className={styles.refraction} style={{ "--lens-filter": map ? `url("#${id}-refraction")` : "none" } as CSSProperties}>
            <use className={styles.sample} href={`#${trackSample}`} />
          </g>
        </g>
        <rect {...lensBounds} fill="none" stroke={`url(#${id}-rim)`} vectorEffect="non-scaling-stroke" />
      </g>
    </svg>
  );
}

interface Segment<Value extends string> {
  value: Value;
  label: string;
  disabled?: boolean;
}

interface SegmentedControlProps<Value extends string> {
  label: string;
  options: readonly Segment<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  size?: "compact" | "comfortable";
  visible?: boolean;
  className?: string;
}

export default function SegmentedControl<Value extends string>({
  label,
  options,
  value,
  onChange,
  size = "compact",
  visible = true,
  className,
}: SegmentedControlProps<Value>) {
  const { performanceMode } = useTheme();
  const name = useId();
  const selectedIndex = options.findIndex(option => option.value === value);

  return (
    <div
      className={[styles.track, styles[size], className].filter(Boolean).join(" ")}
      role="radiogroup"
      aria-label={label}
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {visible && performanceMode === "quality" && selectedIndex >= 0 && (
        <SelectionLens optionCount={options.length} selectedIndex={selectedIndex} />
      )}
      {options.map(option => (
        <label key={option.value} className={styles.option} title={option.label}>
          <input
            className={styles.radio}
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            disabled={option.disabled}
            data-segment-value={option.value}
            onChange={() => onChange(option.value)}
          />
          <span className={styles.optionText}>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
