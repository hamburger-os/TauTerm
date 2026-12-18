import { useTranslation } from "react-i18next";
import type { DragEvent as ReactDragEvent } from "react";
import type { ConnectionStatus } from "../../core/session-lifecycle";
import type { LayoutNode, PaneId } from "../../core/split-layout";
import type { ContextMenuPosition } from "../../hooks/useContextMenu";
import Icon, { type IconName } from "../common/Icon";
import PaneMiniMap from "./PaneMiniMap";
import { getConnectionTypeLabel } from "./sessionPresentation";
import styles from "./SessionSidebar.module.css";

const STATUS_ICON: Record<ConnectionStatus, IconName> = {
  connected: "status-connected",
  connecting: "status-connecting",
  disconnecting: "status-connecting",
  disconnected: "status-idle",
};

export interface SessionPaneLocation {
  layout: LayoutNode;
  paneId: PaneId;
  selected: boolean;
}

interface SessionSidebarRowProps {
  name: string;
  subtitle: string;
  state: ConnectionStatus;
  active?: boolean;
  rootPluginId?: string;
  isPeer?: boolean;
  elevated?: boolean;
  location?: SessionPaneLocation;
  disclosure?: { expanded: boolean; onToggle: () => void };
  /** Stable test id for the row button. Activity rows use `instance-entry`; library rows live in SessionLibrary. */
  entryTestId?: string;
  entryData?: Record<string, string>;
  /** Optional short badge shown next to the name (e.g. pending configuration update). */
  badge?: string;
  draggable?: boolean;
  onDragStart?: (event: ReactDragEvent<HTMLButtonElement>) => void;
  onDragEnd?: () => void;
  onSelect: () => void;
  onDoubleClick?: () => void;
  onOpenMenu?: (position: ContextMenuPosition) => void;
}

export default function SessionSidebarRow({
  name, subtitle, state, active, rootPluginId, isPeer, elevated, location, disclosure, entryTestId, entryData, badge, draggable, onDragStart, onDragEnd, onSelect, onDoubleClick, onOpenMenu,
}: SessionSidebarRowProps) {
  const { t } = useTranslation();
  const typeLabel = rootPluginId && getConnectionTypeLabel(rootPluginId, t);
  const locationLabel = location && t("split.sessionLocation");
  const details = [subtitle, typeLabel, t(`session.${state}`), elevated && t("localShell.administrator"), locationLabel]
    .filter(Boolean);
  const statusIcon = isPeer && state === "disconnected" ? "status-disconnected" : STATUS_ICON[state];

  return (
    <div
      className={styles.row}
      onContextMenu={onOpenMenu && ((event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenMenu({ x: event.clientX, y: event.clientY });
      })}
    >
      {disclosure && (
        <button
          type="button"
          className={styles.expandArrow}
          aria-expanded={disclosure.expanded}
          aria-label={t(disclosure.expanded ? "sidebar.collapseSession" : "sidebar.expandSession", { name })}
          onClick={disclosure.onToggle}
        >
          <Icon name={disclosure.expanded ? "chevron-down" : "chevron-right"} size="xs" />
        </button>
      )}
      <button
        type="button"
        className={`${styles.item} liquid-interactive-row`}
        data-testid={entryTestId ?? (rootPluginId ? "session-entry" : undefined)}
        data-session-name={entryData?.["data-session-name"] ?? (rootPluginId ? name : undefined)}
        {...entryData}
        aria-label={name}
        aria-description={details.join(" · ")}
        aria-current={active ? "true" : undefined}
        aria-haspopup={onOpenMenu ? "menu" : undefined}
        aria-keyshortcuts={onOpenMenu ? "Shift+F10" : undefined}
        title={[name, ...details].join("\n")}
        draggable={draggable}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onClick={onSelect}
        onDoubleClick={onDoubleClick}
        onKeyDown={onOpenMenu && ((event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          event.stopPropagation();
          const { left, bottom } = event.currentTarget.getBoundingClientRect();
          onOpenMenu({ x: left, y: bottom });
        })}
      >
        <Icon name={statusIcon} size={10} />
        <span className={styles.itemText}>
          <span className={styles.itemNameRow}>
            <span className={styles.itemName}>{name}</span>
            {badge && <span className={styles.itemBadge}>{badge}</span>}
            {elevated && <Icon name="shield" size="xs" />}
          </span>
          <span className={styles.itemEndpoint}>{subtitle}</span>
        </span>
        {location && <PaneMiniMap {...location} title={locationLabel} />}
      </button>
    </div>
  );
}
