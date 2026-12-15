import { invoke } from "@tauri-apps/api/core";

export type HealthLevel = "ok" | "degraded" | "fatal";

export interface StartupHealthItem {
  id: string;
  level: HealthLevel;
  detail: string;
}

/** Startup three-state report produced by `src-tauri/src/runtime_health.rs`. */
export interface StartupHealth {
  items: StartupHealthItem[];
}

export async function loadStartupHealth(): Promise<StartupHealth> {
  return invoke<StartupHealth>("get_startup_health");
}
