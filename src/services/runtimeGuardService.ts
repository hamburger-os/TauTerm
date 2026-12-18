import { invoke } from "@tauri-apps/api/core";
import {
  RUNTIME_GUARD_COMMANDS,
  sanitizeRuntimeGuardSummary,
  sanitizeShutdownResult,
  type RuntimeGuardSummary,
  type ShutdownAllResult,
} from "../core/runtime-guard";

export type {
  RuntimeGuardActivity,
  RuntimeGuardActivityKind,
  RuntimeGuardRoot,
  RuntimeGuardRootState,
  RuntimeGuardSummary,
  ShutdownAllResult,
  ShutdownFailure,
} from "../core/runtime-guard";

/** Read-only in-memory snapshot; never writes the library or emits events. */
export async function getRuntimeGuardSummary(): Promise<RuntimeGuardSummary> {
  const raw = await invoke<unknown>(RUNTIME_GUARD_COMMANDS.summary);
  return sanitizeRuntimeGuardSummary(raw);
}

/** Ordered shutdown of all live roots and children; idempotent on the backend. */
export async function shutdownAllSessionsForExit(stopActiveWork = false): Promise<ShutdownAllResult> {
  const raw = await invoke<unknown>(RUNTIME_GUARD_COMMANDS.shutdown, { stopActiveWork });
  return sanitizeShutdownResult(raw);
}
