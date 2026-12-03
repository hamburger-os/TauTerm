import { ButtonHTMLAttributes, ReactNode } from "react";
import styles from "./GlassButton.module.css";

const BUTTON_VARIANTS = {
  primary: "liquid-primary-button",
  secondary: "liquid-glass-button",
  ghost: "liquid-glass-ghost-button",
  danger: "liquid-glass-danger-button",
};

interface GlassButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  /** 按钮变体 */
  variant?: "primary" | "secondary" | "ghost" | "danger";
  /** 按钮大小 */
  size?: "sm" | "md" | "lg";
  /** 是否占满宽度 */
  fullWidth?: boolean;
  /** 加载状态 */
  loading?: boolean;
  /** 图标专用紧凑按钮，外部几何仍由公共尺寸 token 管理。 */
  iconOnly?: boolean;
}

/**
 * 玻璃拟态按钮组件
 * 支持强调渐变、悬停发光、按压激活状态
 */
export default function GlassButton({
  children,
  variant = "secondary",
  size = "md",
  fullWidth = false,
  loading = false,
  iconOnly = false,
  className = "",
  disabled,
  ...props
}: GlassButtonProps) {
  const classes = [
    styles.button,
    styles[size],
    BUTTON_VARIANTS[variant],
    fullWidth && styles.fullWidth,
    loading && styles.loading,
    iconOnly && styles.iconOnly,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      <span className={styles.content}>{children}</span>
    </button>
  );
}
