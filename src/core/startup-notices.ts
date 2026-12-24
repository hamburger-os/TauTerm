import type { StartupHealth, StartupHealthItem } from "../platform/startup-health";

/**
 * Startup-health facts shared by the notification stack and the Session Library.
 *
 * Rust owns the ids and levels (`runtime_health::HealthLevel`). This module maps every
 * recorded id to its localized message and keeps the notification policy in one place:
 * Info items are never global alerts — only Degraded items enter the notification stack,
 * while the legacy-library notice is rendered inline by the Session Library.
 */
export const STARTUP_HEALTH_MESSAGE_KEYS: Record<string, string> = {
  identity: "startupHealth.identity",
  library_storage: "startupHealth.library_storage",
  legacy_library_preserved: "startupHealth.legacy_library_preserved",
  config: "startupHealth.config",
  config_persistence: "startupHealth.config_persistence",
  plugin_persistence: "startupHealth.plugin_persistence",
  logging: "startupHealth.logging",
  platform: "startupHealth.platform",
  virtual_port_resources: "startupHealth.virtual_port_resources",
  virtual_port_privilege: "startupHealth.virtual_port_privilege",
  virtual_port_orphans: "startupHealth.virtual_port_orphans",
  virtual_port_driver: "startupHealth.virtual_port_driver",
  virtual_port_driver_files: "startupHealth.virtual_port_driver_files",
  virtual_port_driver_unverified: "startupHealth.virtual_port_driver_unverified",
  virtual_port_privilege_unavailable: "startupHealth.virtual_port_privilege_unavailable",
  virtual_serial: "startupHealth.virtual_serial",
  fault_injection: "startupHealth.fault_injection",
  startup_health: "startupHealth.startup_health",
};

export const STARTUP_HEALTH_UNKNOWN_MESSAGE_KEY = "startupHealth.unknown";

export function startupHealthMessageKey(id: string): string {
  return STARTUP_HEALTH_MESSAGE_KEYS[id] ?? STARTUP_HEALTH_UNKNOWN_MESSAGE_KEY;
}

export const LEGACY_LIBRARY_NOTICE_ID = "legacy_library_preserved";
/** Current ConfigStore key for the user's persistent "got it" on the legacy notice. */
export const LEGACY_LIBRARY_NOTICE_ACK_KEY = "ui.legacySessionLibraryNoticeAcknowledged";

/** Only real Degraded items are global startup alerts; Info/Fatal/Ok are not. */
export function degradedStartupHealthItems(health: StartupHealth | null): StartupHealthItem[] {
  return health?.items.filter(item => item.level === "degraded") ?? [];
}

/** The inline legacy notice is an Info item that stays hidden once acknowledged. */
export function shouldShowLegacyLibraryNotice(
  health: StartupHealth | null,
  acknowledged: boolean,
): boolean {
  if (acknowledged) return false;
  return health?.items.some(
    item => item.id === LEGACY_LIBRARY_NOTICE_ID && item.level === "info",
  ) ?? false;
}
