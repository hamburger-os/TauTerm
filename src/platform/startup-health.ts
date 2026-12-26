import { invoke } from "@tauri-apps/api/core";
import type { HealthItem } from "../core/generated/HealthItem.ts";
import type { HealthLevel } from "../core/generated/HealthLevel.ts";
import type { StartupHealth } from "../core/generated/StartupHealth.ts";

export type { HealthLevel, StartupHealth };
export type StartupHealthItem = HealthItem;

export async function loadStartupHealth(): Promise<StartupHealth> {
  return invoke<StartupHealth>("get_startup_health");
}
