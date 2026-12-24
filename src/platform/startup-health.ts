import { invoke } from "@tauri-apps/api/core";

export type HealthLevel = "ok" | "info" | "degraded" | "fatal";

export interface StartupHealthItem {
  id: string;
  level: HealthLevel;
  detail: string;
}

/** Startup four-state report (ok / info / degraded / fatal) produced by `src-tauri/src/runtime_health.rs`. */
export interface StartupHealth {
  items: StartupHealthItem[];
}

export async function loadStartupHealth(): Promise<StartupHealth> {
  return invoke<StartupHealth>("get_startup_health");
}
