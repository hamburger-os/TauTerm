import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useSession } from "../../context/SessionContext";
import { pluginRegistry } from "../../core/plugin-registry";
import type { ToolbarItem } from "../../core/plugin-registry";
import { shortcutTitle, useShortcuts } from "../../shortcuts/useShortcuts";
import { ACTION_IDS, type ShortcutActionId } from "../../shortcuts/actionIds";
import Icon from "../common/Icon";
import TitleBar from "./TitleBar";
import BroadcastControl from "./BroadcastControl";
import CaptureControl from "./CaptureControl";
import { usePlatform } from "../../context/platform-context";
import { needsCustomWindowControls } from "../../platform/platform-profile";
import styles from "./Toolbar.module.css";

interface ToolbarProps {
  onAction: (actionId: ShortcutActionId) => void;
  isMaximized: boolean;
}

/**
 * 功能工具栏
 *
 * 工具栏整体可拖动窗口，交互子元素（按钮、输入框）自动排除：
 *   左侧 — Logo + 全局按钮（新建会话、侧栏切换）
 *   中央 — VSCode 风格搜索/命令触发器 + 插件工具栏项
 *   右侧 — 窗口控制按钮
 */
export default function Toolbar({ onAction, isMaximized }: ToolbarProps) {
  const { t } = useTranslation();
  const { state } = useSession();
  const platform = usePlatform();
  const activeTab = state.tabs.find(t => t.id === state.activeTabId);

  // 获取活跃插件的工具栏项
  const pluginToolbarItems: ToolbarItem[] = activeTab
    ? pluginRegistry.get(activeTab.pluginId)?.toolbarItems ?? []
    : [];

  const leftItems = pluginToolbarItems.filter(i => i.position === "left");
  const centerItems = pluginToolbarItems.filter(i => i.position === "center");
  const rightItems = pluginToolbarItems.filter(i => i.position === "right");

  /** 手动双击检测 ref：记录上次 mousedown 的时间与坐标 */
  const lastMouseDownRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const handleClick = useCallback(
    (id: ShortcutActionId) => onAction(id),
    [onAction]
  );

  const shortcuts = useShortcuts();

  /** 工具栏非交互区域按下鼠标 → 触发窗口拖动 / 双击最大化 */
  const handleToolbarMouseDown = useCallback((e: React.MouseEvent) => {
    // 仅当点击目标是工具栏容器自身或 spacer（非交互元素）时触发
    const target = e.target as HTMLElement;
    if (target.closest("button, input, a, [role='button']")) return;

    // 手动检测双击：在两次 mousedown 间距 < 300ms 且坐标变化 < 5px 时触发最大化/还原。
    // 必须在 startDragging() 之前检测：startDragging() 会启动系统级窗口拖拽，
    // 吞掉后续 mousedown 事件，导致 DOM dblclick 事件无法可靠触发。
    const now = Date.now();
    const last = lastMouseDownRef.current;
    if (
      needsCustomWindowControls(platform) &&
      last &&
      now - last.time < 300 &&
      Math.abs(e.clientX - last.x) < 5 &&
      Math.abs(e.clientY - last.y) < 5
    ) {
      lastMouseDownRef.current = null;
      getCurrentWindow().toggleMaximize();
      return;
    }

    lastMouseDownRef.current = { time: now, x: e.clientX, y: e.clientY };
    getCurrentWindow().startDragging();
  }, [platform]);

  return (
    <div data-testid="toolbar" className={`${styles.toolbar} liquid-glass liquid-glass-sampling`} onMouseDown={handleToolbarMouseDown}>
      {/* 左侧：Logo（可拖动）+ 侧栏图标按钮 + 插件左区 */}
      <div className={styles.leftZone}>
        <span className={styles.logo}><Icon name="logo" size="lg" /> TauTerm</span>

        <button
          className={`${styles.toolbarButton} liquid-glass-ghost-button`}
          onClick={() => handleClick(ACTION_IDS.SIDEBAR_TOGGLE)}
          title={shortcutTitle(t("toolbar.sidebar"), shortcuts, ACTION_IDS.SIDEBAR_TOGGLE)}
        >
          <Icon name="sidebar-left" size="sm" className={styles.icon} />
        </button>

        {/* 插件左区按钮 */}
        {leftItems.map(item => (
          <button
            key={item.id}
            className={`${styles.toolbarButton} liquid-glass-ghost-button`}
            onClick={item.onClick}
            title={item.label}
          >
            <Icon name={item.icon} size="sm" className={styles.icon} />
            <span className={styles.label}>{item.label}</span>
          </button>
        ))}
      </div>

      {/* 弹性占位 — 左侧区域与中央区域之间的空白 */}
      <div className={styles.dragSpacer} />

      {/* 中央：VSCode 风格搜索/命令触发器 + 插件中区 */}
      <div className={styles.centerZone}>
        {/* VSCode 风格命令搜索栏 — 点击打开命令面板 */}
        <button
          type="button"
          className={`${styles.searchTrigger} liquid-glass-button`}
          onClick={() => handleClick(ACTION_IDS.PALETTE_OPEN)}
          data-testid="command-palette-trigger"
          aria-label={t("toolbar.commands")}
          title={shortcutTitle(t("toolbar.commands"), shortcuts, ACTION_IDS.PALETTE_OPEN)}
        >
          <Icon name="search" size="sm" className={styles.searchIcon} />
          <span className={styles.searchPlaceholder}>
            {t("toolbar.searchPlaceholder") || "Search files or run commands..."}
          </span>
        </button>

        <button
          className={`${styles.toolbarButton} liquid-glass-ghost-button`}
          onClick={() => handleClick(ACTION_IDS.RIGHT_SIDEBAR_TOGGLE)}
          title={shortcutTitle(t("toolbar.rightSidebar"), shortcuts, ACTION_IDS.RIGHT_SIDEBAR_TOGGLE)}
        >
          <Icon name="sidebar-right" size="sm" className={styles.icon} />
        </button>

        <BroadcastControl />
        <CaptureControl />

        {centerItems.map(item => (
          <button
            key={item.id}
            className={`${styles.toolbarButton} liquid-glass-ghost-button`}
            onClick={item.onClick}
            title={item.label}
          >
            <Icon name={item.icon} size="sm" className={styles.icon} />
            <span className={styles.label}>{item.label}</span>
          </button>
        ))}
      </div>

      {/* 弹性占位 — 中央区域与右侧区域之间的空白 */}
      <div className={styles.dragSpacer} />

      {/* 右侧：插件右区 + 右侧栏切换按钮 + 命令面板图标按钮 + 窗口控制 — 无拖动区域，确保按钮点击生效 */}
      <div className={styles.rightZone}>
        {rightItems.map(item => (
          <button
            key={item.id}
            className={`${styles.toolbarButton} liquid-glass-ghost-button`}
            onClick={item.onClick}
            title={item.label}
          >
            <Icon name={item.icon} size="sm" className={styles.icon} />
            <span className={styles.label}>{item.label}</span>
          </button>
        ))}

        <TitleBar isMaximized={isMaximized} />
      </div>
    </div>
  );
}
