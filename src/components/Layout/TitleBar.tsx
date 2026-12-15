import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Icon from "../common/Icon";
import { usePlatform } from "../../context/platform-context";
import { needsCustomWindowControls } from "../../platform/platform-profile";
import styles from "./TitleBar.module.css";

interface TitleBarProps {
  isMaximized: boolean;
}

/**
 * 自定义窗口控制按钮（最小化 / 最大化 / 关闭）
 *
 * 仅在需要自绘窗口按钮的平台上渲染；系统已提供原生窗口控件时直接返回 null。
 */
export default function TitleBar({ isMaximized }: TitleBarProps) {
  const { t } = useTranslation();
  const platform = usePlatform();
  const needsControls = useMemo(() => needsCustomWindowControls(platform), [platform]);

  const handleMinimize = useCallback(() => {
    getCurrentWindow().minimize();
  }, []);

  const handleToggleMaximize = useCallback(() => {
    getCurrentWindow().toggleMaximize();
  }, []);

  const handleClose = useCallback(() => {
    getCurrentWindow().close();
  }, []);

  if (!needsControls) return null;

  return (
    <div className={styles.controls}>
      <button
        className={`${styles.controlButton} liquid-glass-ghost-button`}
        onClick={handleMinimize}
        aria-label={t("titleBar.minimize")}
        title={t("titleBar.minimize")}
      >
        <Icon name="window-minimize" size="sm" />
      </button>
      <button
        className={`${styles.controlButton} liquid-glass-ghost-button`}
        onClick={handleToggleMaximize}
        aria-label={isMaximized ? t("titleBar.restore") : t("titleBar.maximize")}
        title={isMaximized ? t("titleBar.restore") : t("titleBar.maximize")}
      >
        <Icon name={isMaximized ? "window-restore" : "window-maximize"} size="sm" />
      </button>
      <button
        className={`${styles.controlButton} ${styles.closeButton} liquid-glass-ghost-button`}
        data-testid="window-close"
        onClick={handleClose}
        aria-label={t("titleBar.close")}
        title={t("titleBar.close")}
      >
        <Icon name="window-close" size="sm" />
      </button>
    </div>
  );
}
