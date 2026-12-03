import styles from "./ProgressBar.module.css";

interface ProgressBarProps {
  percent?: number;
  height?: number;
  indeterminate?: boolean;
  className?: string;
  label?: string;
  muted?: boolean;
}

export default function ProgressBar({
  percent = 0,
  height = 4,
  indeterminate = false,
  className,
  label,
  muted = false,
}: ProgressBarProps) {
  const value = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  return (
    <div
      className={[styles.track, muted && styles.muted, className].filter(Boolean).join(" ")}
      style={{ blockSize: height }}
      role={label ? "progressbar" : undefined}
      aria-label={label}
      aria-valuenow={label && !indeterminate ? value : undefined}
      aria-hidden={label ? undefined : true}
    >
      <div
        className={indeterminate ? styles.indeterminate : styles.fill}
        style={indeterminate ? undefined : { inlineSize: `${value}%` }}
      />
    </div>
  );
}
