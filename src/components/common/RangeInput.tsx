import type { CSSProperties, InputHTMLAttributes } from "react";

interface RangeInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "min" | "max" | "value"> {
  min: number;
  max: number;
  value: number;
}

export default function RangeInput({ min, max, value, style, ...props }: RangeInputProps) {
  const progress = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  return (
    <input
      {...props}
      type="range"
      min={min}
      max={max}
      value={value}
      style={{ ...style, "--range-position": `${progress * 100}%` } as CSSProperties}
    />
  );
}
