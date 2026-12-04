import type { TFunction } from "i18next";
import type { TabInfo } from "../../context/SessionContext";
import { resolveSessionSubtitle } from "../../core/plugin-contracts";
import { pluginRegistry } from "../../core/plugin-registry";

export function getSessionTypeIcon(tab: TabInfo) {
  return pluginRegistry.get(tab.pluginId)?.manifest.icon;
}

export function getConnectionTypeLabel(pluginId: string, t: TFunction): string {
  return t(`connectionType.names.${pluginId}`, {
    defaultValue: pluginRegistry.get(pluginId)?.manifest.name ?? pluginId,
  });
}

/** Canonical second-line identity used by Session cards and Pane headers. */
export function getSessionSubtitle(tab: TabInfo): string {
  const plugin = pluginRegistry.get(tab.pluginId);
  return resolveSessionSubtitle(
    plugin?.sessionPresentation,
    {
      name: tab.name,
      endpoint: tab.endpoint,
      params: tab.params,
      parentId: tab.parentId,
      runtime: tab.state === "connected" ? plugin?.runtimeStore?.getSnapshot(tab.id) : undefined,
    },
  );
}

export function getSessionDisplayState(tab: TabInfo): TabInfo["state"] {
  if (tab.state !== "connected" || tab.parentId) return tab.state;
  const plugin = pluginRegistry.get(tab.pluginId);
  return plugin?.sessionPresentation?.state?.(plugin.runtimeStore?.getSnapshot(tab.id)) ?? tab.state;
}

export function getSessionDisplayName(tab: TabInfo): string {
  if (tab.parentId) return tab.name;
  return pluginRegistry.get(tab.pluginId)?.sessionPresentation?.displayName?.(tab.params ?? {}, tab.name) ?? tab.name;
}

export function getPaneDisplayTitle(tab: TabInfo, tabsById: Map<string, TabInfo>): string {
  if (!tab.parentId) return getSessionDisplayName(tab);
  const parent = tabsById.get(tab.parentId);
  if (!parent?.name) return tab.name;
  return `${getSessionDisplayName(parent)} › ${tab.name}`;
}

export function getPaneDisplayLabel(tab: TabInfo, tabsById: Map<string, TabInfo>): string {
  const title = getPaneDisplayTitle(tab, tabsById);
  const subtitle = getSessionSubtitle(tab).trim();
  return subtitle ? `${title} · ${subtitle}` : title;
}
