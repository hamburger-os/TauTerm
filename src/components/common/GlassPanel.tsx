import { CSSProperties, ReactNode } from "react";
import styles from "./GlassPanel.module.css";

type GlassSurface = "shell" | "content" | "control" | "accent";

interface GlassPanelProps {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** 共享材质层：外壳、内容、控件区或强调区域 */
  surface?: GlassSurface;
  /** 面板变体：默认 / 高亮 */
  variant?: "default" | "elevated";
  /** 内边距大小 */
  padding?: "none" | "sm" | "md" | "lg";
}

const SURFACE_CLASS: Record<GlassSurface, string> = {
  shell: "liquid-glass",
  content: "liquid-glass-content",
  control: "liquid-control-surface",
  accent: "liquid-glass-accent",
};

/**
 * TauTerm Liquid Glass 面板。
 *
 * Shell 用于外壳；终端和文件/数据内容使用 content，高密度表单使用 control。
 * 大小和采样资格独立于材质类型。
 */
export default function GlassPanel({
  children,
  className = "",
  style,
  surface = "shell",
  variant = "default",
  padding = "md",
}: GlassPanelProps) {
  const classes = [
    SURFACE_CLASS[surface],
    styles.panel,
    styles[variant],
    styles[`padding-${padding}`],
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes} style={style}>
      {children}
    </div>
  );
}
