import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useSplitLayout } from "../../context/SplitLayoutContext";
import { pluginRegistry } from "../../core/plugin-registry";
import type { ContextMenuState } from "../../hooks/useContextMenu";
import ContextMenu, { type ContextMenuItem } from "../common/ContextMenu";

interface DisconnectedSessionContextMenuProps {
  state: ContextMenuState;
  onClose: () => void;
  onEditAsset?: (assetId: string) => void;
  onSaveInstanceAs?: (sessionId: string) => void;
  onRequestDeleteAssets?: (assetIds: string[]) => void;
}

/**
 * Session-level menu for a disconnected / restored Session shown inside a Pane.
 *
 * It is deliberately separate from the Pane Header menu (Close Pane). Actions
 * address the menu's explicit Session: the restored placeholder connects its
 * saved group without substituting a different target; live instances keep
 * their captured target for "connect", while "apply latest" is an explicit
 * saved-config action. Editing and asset deletion open the shared editor /
 * business delete dialog instead of maintaining a second implementation here.
 */
export default function DisconnectedSessionContextMenu({
  state,
  onClose,
  onEditAsset,
  onSaveInstanceAs,
  onRequestDeleteAssets,
}: DisconnectedSessionContextMenuProps) {
  const { t } = useTranslation();
  const { reconnectSession } = useSession();
  const { reconnectInstance, connectRestoredView, hasPendingUpdate } = useSplitLayout();

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    const tab = state.session;
    if (!tab) return [];

    const registration = pluginRegistry.get(tab.pluginId);
    const capabilities = registration?.manifest.capabilities ?? [];
    // Ephemeral credentials are intentionally dropped after a temporary SSH
    // connection; do not offer a Connect action that can only fail. Save As is
    // still offered below so the user can re-enter credentials and persist it.
    const requiresCredentialReentry = !tab.savedSessionId && !tab.restored
      && registration?.reconnectTemporaryRequiresCredentials === true;

    if (tab.restored) {
      const items: ContextMenuItem[] = [
        { id: "connect", label: t("sessionLibrary.connectRestored"), icon: "play" },
      ];
      if (tab.savedSessionId) {
        items.push({ id: "configure", label: t("contextMenu.configure"), icon: "settings" });
        items.push({ id: "delete", label: t("contextMenu.delete"), icon: "trash", danger: true });
      }
      return items;
    }

    const supportsElevation = capabilities.includes("elevated_session")
      && (registration?.canCreateElevatedSession?.(tab.params ?? {}) ?? true);
    const items: ContextMenuItem[] = requiresCredentialReentry
      ? []
      : [{ id: "connect", label: t("contextMenu.connect"), icon: "play" }];
    if (!requiresCredentialReentry && supportsElevation && tab.params) {
      items.push({ id: "connect_elevated", label: t("contextMenu.connectAsAdministrator"), icon: "shield" });
    }
    if (tab.savedSessionId && hasPendingUpdate(tab.id)) {
      items.push({ id: "connect_latest", label: t("sessionLibrary.applyLatest"), icon: "refresh" });
    }
    if (tab.savedSessionId) {
      items.push({ id: "configure", label: t("contextMenu.configure"), icon: "settings" });
    } else if (tab.params) {
      items.push({ id: "save_as", label: t("sessionLibrary.saveInstanceAs"), icon: "download" });
    }
    if (tab.savedSessionId) {
      items.push({ id: "delete", label: t("contextMenu.delete"), icon: "trash", danger: true });
    }
    return items;
  }, [state.session, t, hasPendingUpdate]);

  const handleSelect = useCallback(async (itemId: string) => {
    const tab = state.session;
    if (!tab) return;

    switch (itemId) {
      case "connect":
        if (tab.restored) {
          await connectRestoredView(tab.id);
        } else {
          await reconnectInstance(tab.id, "original");
        }
        break;
      case "connect_latest":
        await reconnectInstance(tab.id, "latest");
        break;
      case "connect_elevated":
        await reconnectSession(tab.id, true);
        break;
      case "configure":
        if (tab.savedSessionId) onEditAsset?.(tab.savedSessionId);
        else onSaveInstanceAs?.(tab.id);
        break;
      case "save_as":
        onSaveInstanceAs?.(tab.id);
        break;
      case "delete":
        if (tab.savedSessionId) onRequestDeleteAssets?.([tab.savedSessionId]);
        break;
      default:
        break;
    }
  }, [state.session, connectRestoredView, reconnectInstance, reconnectSession, onEditAsset, onSaveInstanceAs, onRequestDeleteAssets]);

  return (
    <ContextMenu
      state={state}
      items={menuItems}
      onSelect={(itemId) => { void handleSelect(itemId); }}
      onClose={onClose}
    />
  );
}
