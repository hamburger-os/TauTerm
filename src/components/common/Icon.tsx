import { type CSSProperties, type HTMLAttributes } from "react";
import styles from "./Icon.module.css";

import type assetContract from "../../assets/icons/style-contract.json";

const pngAssets = import.meta.glob<string>("../../assets/icons/*.png", { eager: true, import: "default" });

// Warm the shared images before the first render of on-demand dialogs and menus.
for (const url of Object.values(pngAssets)) new Image().src = url;

export type PngIconName = keyof typeof assetContract.icons;
type StatusIconName = "status-connected" | "status-disconnected" | "status-connecting" | "status-transferring" | "status-idle";

/** All registered PNG assets plus the five CSS-only state dots. */
export type IconName = PngIconName | StatusIconName;

const SIZE_MAP: Record<string, number> = { xs: 12, sm: 14, md: 18, lg: 24, xl: 36, "2xl": 48 };

export interface IconProps extends Omit<HTMLAttributes<HTMLElement>, "color"> {
  name: IconName;
  size?: "xs" | "sm" | "md" | "lg" | "xl" | "2xl" | number;
  label?: string;
}

const STATUS_CLASS_MAP: Record<StatusIconName, string> = {
  "status-connected": styles.statusConnected,
  "status-disconnected": styles.statusDisconnected,
  "status-connecting": styles.statusConnecting,
  "status-transferring": styles.statusTransferring,
  "status-idle": styles.statusIdle,
};

function isStatusIconName(name: IconName): name is StatusIconName {
  return Object.prototype.hasOwnProperty.call(STATUS_CLASS_MAP, name);
}

/** Functional and window-control icons are always PNG; only state dots use CSS. */
export default function Icon({
  name, size = "md", className = "", label, style: externalStyle, ...spanProps
}: IconProps) {
  const sizePx = typeof size === "number" ? size : SIZE_MAP[size] || SIZE_MAP.md;
  const inlineStyle: CSSProperties = { width: sizePx, height: sizePx, ...externalStyle };

  if (isStatusIconName(name)) {
    return <span className={`${styles.statusDot} ${STATUS_CLASS_MAP[name]} ${className}`.trim()} style={inlineStyle} role={label ? "img" : "presentation"} aria-label={label} {...spanProps} />;
  }

  return <img src={pngAssets["../../assets/icons/" + name + ".png"]} alt={label || ""} className={`${styles.imgIcon} ${className}`.trim()} style={inlineStyle} role={label ? "img" : "presentation"} {...spanProps} />;
}
