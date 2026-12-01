import { useSyncExternalStore } from "react";
import type { ShortcutActionId } from "./actionIds";
import { shortcutRegistry, type ShortcutAction } from "./registry";

export function useShortcuts() {
  return useSyncExternalStore(shortcutRegistry.subscribe, shortcutRegistry.getSnapshot);
}

export function shortcutTitle(label: string, shortcuts: readonly ShortcutAction[], id: ShortcutActionId) {
  const keys = shortcuts.find(action => action.id === id)?.keys;
  return keys ? `${label} (${keys})` : label;
}
