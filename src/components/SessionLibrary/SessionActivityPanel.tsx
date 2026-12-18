import { useCallback, useMemo, useState, type DragEvent as ReactDragEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import { useContextMenu } from "../../hooks/useContextMenu";
import ContextMenu, { type ContextMenuItem } from "../common/ContextMenu";
import SessionSidebarRow, { type SessionPaneLocation } from "../Layout/SessionSidebarRow";
import {
  getSessionDisplayName,
  getSessionDisplayState,
  getSessionSubtitle,
} from "../Layout/sessionPresentation";
import { pluginRegistry } from "../../core/plugin-registry";
import type { PluginSessionTreeChild } from "../../core/plugin-registry";
import { usePluginRuntimeRevision } from "../../core/usePluginRuntime";
import { collectPaneIds, type PaneId } from "../../core/split-layout";
import { writeDragPayload } from "../../core/session-dnd";
import type { TabInfo } from "../../core/session-state";
import styles from "../Layout/SessionSidebar.module.css";

interface SessionActivityPanelProps {
  onEditAsset?: (assetId: string) => void;
  onSaveInstanceAs?: (sessionId: string) => void;
  onRequestDeleteAssets?: (assetIds: string[]) => void;
}

interface ActivityNode {
  tab: TabInfo;
  children: TabInfo[];
  extensionChildren: PluginSessionTreeChild[];
}

export default function SessionActivityPanel({
  onEditAsset,
  onSaveInstanceAs,
  onRequestDeleteAssets,
}: SessionActivityPanelProps) {
  const { t } = useTranslation();
  const {
    state,
  switchTab,
  disconnect,
  confirmDisconnectGuard,
  reconnectSession,
    getSessionRuntimeId,
    startSessionLog,
    stopSessionLog,
    loggingSessions,
    openChannel,
    closeChannel,
  } = useSession();
  const {
    state: splitLayout,
    sessionToPane,
    paneCount,
    focusInstance,
    connectRestoredView,
    reconnectInstance,
    moveViewToPane,
    hasPendingUpdate,
  } = useSplitLayout();
  const { menu, openMenu, closeMenu } = useContextMenu();
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const runtimeRevision = usePluginRuntimeRevision();

  const nodes = useMemo<ActivityNode[]>(() => {
    const roots = state.tabs.filter(tab => !tab.parentId);
    return roots.map(root => {
      const plugin = pluginRegistry.get(root.pluginId);
      const runtime = plugin?.runtimeStore?.getSnapshot(root.id);
      const children = state.tabs.filter(tab => tab.parentId === root.id);
      const extensionChildren = plugin?.sessionTree?.children(root.id, root.params ?? {}, runtime) ?? [];
      return { tab: root, children, extensionChildren };
    });
    // runtimeRevision intentionally participates: plugin-owned peer trees refresh with runtime.
  }, [state.tabs, runtimeRevision]);

  const getPaneLocation = useCallback((paneId: PaneId | undefined): SessionPaneLocation | undefined => {
    if (paneCount <= 1 || !paneId) return undefined;
    return { layout: splitLayout.root, paneId, selected: paneId === splitLayout.selectedPaneId };
  }, [paneCount, splitLayout.root, splitLayout.selectedPaneId]);

  const paneMoveTargets = useMemo(() => {
    if (paneCount <= 1) return [] as { paneId: PaneId; index: number }[];
    return collectPaneIds(splitLayout.root).map((paneId, index) => ({ paneId, index }));
  }, [paneCount, splitLayout.root]);

  const handleRowDragStart = useCallback((event: ReactDragEvent<HTMLButtonElement>, viewId: string) => {
    if (!sessionToPane[viewId]) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    writeDragPayload(event.dataTransfer, { kind: "view", viewId });
  }, [sessionToPane]);

  const moveToPaneMenuItems = useCallback((viewId: string): ContextMenuItem[] => {
    const currentPane = sessionToPane[viewId];
    if (!currentPane) return [];
    return paneMoveTargets
      .filter(target => target.paneId !== currentPane)
      .map(target => ({
        id: `move_to_pane:${target.paneId}`,
        label: t("dnd.moveToPane", { index: target.index + 1 }),
        icon: "arrow-right" as const,
      }));
  }, [paneMoveTargets, sessionToPane, t]);

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsedIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleSelectRoot = useCallback((node: ActivityNode) => {
    focusInstance(node.tab.id);
    const plugin = pluginRegistry.get(node.tab.pluginId);
    plugin?.sessionTree?.onParentSelect?.(node.tab.id, node.tab.params ?? {}, plugin.runtimeStore?.getSnapshot(node.tab.id));
    if (node.tab.restored && node.tab.savedSessionId) {
      // Restored placeholders focus only; explicit connect comes from double click /
      // menu / the library "open" action. Single click never opens an external connection.
    }
  }, [focusInstance]);

  const handleSelectExtensionChild = useCallback(async (container: TabInfo, child: ActivityNode["extensionChildren"][number]) => {
    await switchTab(container.id);
    child.onSelect?.();
  }, [switchTab]);

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    const tab = menu.session;
    if (!tab) return [];
    const liveTab = state.tabs.find(item => item.id === tab.id) ?? tab;
    const registration = pluginRegistry.get(liveTab.pluginId);
    const capabilities = registration?.manifest.capabilities ?? [];

    if (menu.extension) {
      const node = nodes.find(item => item.tab.id === menu.extension!.parentSessionId);
      const child = node?.extensionChildren.find(item => item.id === menu.extension!.childId);
      return (child?.menuItems ?? []).map(item => ({
        id: item.id,
        label: item.label,
        icon: item.icon,
        danger: item.danger,
      }));
    }

    const supportsMultiple = capabilities.includes("multi_session");
    const supportsElevation = capabilities.includes("elevated_session")
      && (registration?.canCreateElevatedSession?.(liveTab.params ?? {}) ?? true);
    const displayState = getSessionDisplayState(liveTab);
    const connected = displayState === "connected" || liveTab.state === "connecting";

    if (liveTab.restored) {
      const items: ContextMenuItem[] = [
        { id: "connect_restored", label: t("sessionLibrary.connectRestored"), icon: "play" },
      ];
      if (liveTab.savedSessionId) {
        items.push({ id: "edit_asset", label: t("sessionLibrary.edit"), icon: "edit" });
        items.push({ id: "delete_asset", label: t("sessionLibrary.delete"), icon: "trash", danger: true });
      }
      items.push(...moveToPaneMenuItems(liveTab.id));
      return items;
    }

    if (liveTab.parentId) {
      const items: ContextMenuItem[] = [];
      if (liveTab.state === "connected" || liveTab.state === "connecting") {
        items.push({ id: "close_channel", label: t("sessionLibrary.closeChannel"), icon: "stop" });
      } else if (liveTab.params && !(registration?.reconnectTemporaryRequiresCredentials && !liveTab.savedSessionId)) {
        items.push({ id: "reconnect_original", label: t("sessionLibrary.reconnectOriginal"), icon: "play" });
      }
      if (liveTab.savedSessionId) {
        items.push({ id: "edit_asset", label: t("sessionLibrary.edit"), icon: "edit" });
        items.push({ id: "delete_asset", label: t("sessionLibrary.delete"), icon: "trash", danger: true });
      }
      items.push(...moveToPaneMenuItems(liveTab.id));
      return items;
    }

    const menuConnection = registration?.workspace?.menuConnection;
    if (menuConnection) {
      const items: ContextMenuItem[] = [
        {
          id: connected ? "menu_disconnect" : "menu_connect",
          label: t(connected ? "contextMenu.disconnect" : "contextMenu.connect"),
          icon: connected ? "stop" : "play",
          disabled: !menuConnection.enabled(liveTab.id, liveTab.params ?? {}),
        },
      ];
      if (liveTab.savedSessionId && hasPendingUpdate(liveTab.id)) {
        items.push({ id: "apply_latest", label: t("sessionLibrary.applyLatest"), icon: "refresh" });
      }
      if (liveTab.savedSessionId) {
        items.push({ id: "edit_asset", label: t("contextMenu.configure"), icon: "settings" });
        items.push({ id: "delete_asset", label: t("contextMenu.delete"), icon: "trash", danger: true });
      } else {
        items.push({ id: "save_instance_as", label: t("sessionLibrary.saveInstanceAs"), icon: "download" });
      }
      items.push(...moveToPaneMenuItems(liveTab.id));
      return items;
    }

    const items: ContextMenuItem[] = [];
    if (connected) {
      if (supportsMultiple) items.push({ id: "open_channel", label: t("contextMenu.openChannel"), icon: "plus" });
      if (supportsElevation) items.push({ id: "open_channel_elevated", label: t("contextMenu.connectAsAdministrator"), icon: "shield" });
      items.push({
        id: "disconnect",
        label: t(registration?.workspace?.connectionControls === "workspace" ? "contextMenu.closeAll" : "contextMenu.disconnect"),
        icon: "stop",
      });
      if (capabilities.includes("session_logging")) {
        items.push({
          id: "toggle_log",
          label: loggingSessions.has(liveTab.id) ? t("contextMenu.stopLogging") : t("contextMenu.startLogging"),
          icon: "log",
        });
      }
      if (liveTab.savedSessionId && hasPendingUpdate(liveTab.id)) {
        items.push({ id: "apply_latest", label: t("sessionLibrary.applyLatest"), icon: "refresh" });
      }
      if (liveTab.savedSessionId) items.push({ id: "edit_asset", label: t("contextMenu.configure"), icon: "settings" });
    } else {
      if (liveTab.params && !(registration?.reconnectTemporaryRequiresCredentials && !liveTab.savedSessionId)) {
        items.push({ id: "reconnect_original", label: t("contextMenu.connect"), icon: "play" });
      }
      if (liveTab.savedSessionId) {
        items.push({ id: "reconnect_latest", label: t("sessionLibrary.applyLatest"), icon: "refresh" });
        items.push({ id: "edit_asset", label: t("contextMenu.configure"), icon: "settings" });
      } else if (liveTab.params) {
        items.push({ id: "save_instance_as", label: t("sessionLibrary.saveInstanceAs"), icon: "download" });
      }
    }
    items.push(...moveToPaneMenuItems(liveTab.id));
    if (liveTab.savedSessionId) items.push({ id: "delete_asset", label: t("contextMenu.delete"), icon: "trash", danger: true });
    return items;
  }, [menu.session, menu.extension, state.tabs, nodes, t, loggingSessions, hasPendingUpdate, moveToPaneMenuItems]);

  const handleMenuSelect = useCallback(async (itemId: string) => {
    if (menu.extension) {
      const node = nodes.find(item => item.tab.id === menu.extension!.parentSessionId);
      const child = node?.extensionChildren.find(item => item.id === menu.extension!.childId);
      await child?.menuItems?.find(item => item.id === itemId)?.run();
      return;
    }
    const baseTab = menu.session;
    if (!baseTab) return;
    const tab = state.tabs.find(item => item.id === baseTab.id) ?? baseTab;
    if (itemId.startsWith("move_to_pane:")) {
      moveViewToPane(tab.id, itemId.slice("move_to_pane:".length) as PaneId);
      return;
    }
    switch (itemId) {
      case "connect_restored":
        await connectRestoredView(tab.id);
        break;
      case "open_channel":
        await openChannel(tab.id);
        break;
      case "open_channel_elevated":
        await openChannel(tab.id, true);
        break;
      case "disconnect":
        await disconnect(tab.id);
        break;
      case "close_channel":
        if (tab.parentId) await closeChannel(tab.id, tab.parentId);
        break;
      case "reconnect_original":
        await reconnectInstance(tab.id, "original");
        break;
      case "reconnect_latest":
        await reconnectInstance(tab.id, "latest");
        break;
      case "apply_latest": {
        const applyRegistration = pluginRegistry.get(tab.pluginId);
        const applyMenuConnection = applyRegistration?.workspace?.menuConnection;
        let guardConfirmed = false;
        if (applyMenuConnection) {
          const allowed = await confirmDisconnectGuard(tab.id);
          if (!allowed) break;
          guardConfirmed = true;
          try {
            await applyMenuConnection.setConnected(
              { sessionId: tab.id, reconnectSession, getSessionRuntimeId },
              false,
            );
          } catch (error) {
            console.warn("Activity menu apply-latest stop failed:", error);
            break;
          }
        }
        if (tab.state === "connected" || tab.state === "connecting") {
          const ok = await disconnect(tab.id, guardConfirmed ? { skipTaskGuard: true } : undefined);
          if (!ok) break;
        }
        await reconnectInstance(tab.id, "latest");
        break;
      }
      case "toggle_log":
        if (loggingSessions.has(tab.id)) await stopSessionLog(tab.id);
        else await startSessionLog(tab.id);
        break;
      case "edit_asset":
        if (tab.savedSessionId) onEditAsset?.(tab.savedSessionId);
        break;
      case "save_instance_as":
        onSaveInstanceAs?.(tab.id);
        break;
      case "delete_asset":
        if (tab.savedSessionId) onRequestDeleteAssets?.([tab.savedSessionId]);
        break;
      case "menu_connect": {
        const plugin = pluginRegistry.get(tab.pluginId);
        const menuConnection = plugin?.workspace?.menuConnection;
        if (!menuConnection) break;
        try {
          await menuConnection.setConnected(
            { sessionId: tab.id, reconnectSession, getSessionRuntimeId },
            true,
          );
        } catch (error) {
          console.warn("Activity menu connection action failed:", error);
        }
        break;
      }
      case "menu_disconnect": {
        const plugin = pluginRegistry.get(tab.pluginId);
        const menuConnection = plugin?.workspace?.menuConnection;
        if (!menuConnection) break;
        const allowed = await confirmDisconnectGuard(tab.id);
        if (!allowed) break;
        try {
          await menuConnection.setConnected(
            { sessionId: tab.id, reconnectSession, getSessionRuntimeId },
            false,
          );
        } catch (error) {
          console.warn("Activity menu connection action failed:", error);
        }
        break;
      }
      default:
        break;
    }
  }, [
    menu.extension,
    menu.session,
    nodes,
    state.tabs,
    connectRestoredView,
    openChannel,
    disconnect,
    closeChannel,
    reconnectInstance,
    confirmDisconnectGuard,
    loggingSessions,
    stopSessionLog,
    startSessionLog,
    onEditAsset,
    onSaveInstanceAs,
    onRequestDeleteAssets,
    reconnectSession,
    getSessionRuntimeId,
    moveViewToPane,
  ]);

  if (nodes.length === 0) {
    return <div className={styles.empty}>{t("sessionLibrary.emptyActivity")}</div>;
  }

  return (
    <>
      <ul className={`${styles.sessionList} ${styles.activityList}`} aria-label={t("sessionLibrary.activityTitle")}>
        {nodes.map(node => {
          const { tab, children, extensionChildren } = node;
          const hasChildren = children.length > 0 || extensionChildren.length > 0;
          const expanded = !collapsedIds.has(tab.id);
          return (
            <li key={tab.id}>
              <SessionSidebarRow
                name={getSessionDisplayName(tab)}
                subtitle={getSessionSubtitle(tab)}
                state={getSessionDisplayState(tab)}
                active={state.activeTabId === tab.id}
                rootPluginId={tab.pluginId}
                entryTestId="instance-entry"
                entryData={{ "data-session-name": getSessionDisplayName(tab), "data-instance-id": tab.id, "data-saved-session-id": tab.savedSessionId ?? "" }}
                badge={tab.restored ? t("sessionLibrary.restoredShort") : hasPendingUpdate(tab.id) ? t("sessionLibrary.updateAvailable") : tab.offlineOpened ? t("sessionLibrary.offlineShort") : undefined}
                location={getPaneLocation(sessionToPane[tab.id])}
                disclosure={hasChildren ? { expanded, onToggle: () => toggleCollapsed(tab.id) } : undefined}
                draggable={Boolean(sessionToPane[tab.id])}
                onDragStart={(event) => handleRowDragStart(event, tab.id)}
                onSelect={() => handleSelectRoot(node)}
                onOpenMenu={position => openMenu(position, tab)}
              />
              {expanded && hasChildren && (
                <ul className={styles.children}>
                  {children.map(child => (
                    <li key={child.id}>
                      <SessionSidebarRow
                        name={child.restored ? `${getSessionDisplayName(tab)} · ${child.name}` : child.name}
                        subtitle={getSessionSubtitle(child)}
                        state={child.state}
                        active={state.activeTabId === child.id}
                        elevated={child.elevated}
                        entryTestId="instance-entry"
                        entryData={{ "data-session-name": child.name, "data-instance-id": child.id, "data-saved-session-id": child.savedSessionId ?? "" }}
                        badge={child.restored ? t("sessionLibrary.restoredShort") : undefined}
                        location={getPaneLocation(sessionToPane[child.id])}
                        draggable={Boolean(sessionToPane[child.id])}
                        onDragStart={(event) => handleRowDragStart(event, child.id)}
                        onSelect={() => focusInstance(child.id)}
                        onOpenMenu={position => openMenu(position, child)}
                      />
                    </li>
                  ))}
                  {extensionChildren.map(child => (
                    <li key={child.id}>
                      <SessionSidebarRow
                        name={child.name}
                        subtitle={child.subtitle}
                        state={child.state}
                        active={child.selected}
                        isPeer
                        onSelect={() => void handleSelectExtensionChild(tab, child)}
                        onOpenMenu={child.menuItems?.length ? position => openMenu(position, tab, child.id) : undefined}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      <ContextMenu
        state={menu}
        items={menuItems}
        onSelect={(itemId) => { void handleMenuSelect(itemId); }}
        onClose={closeMenu}
      />
    </>
  );
}
