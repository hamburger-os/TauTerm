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

/**
 * Ordered shutdown of all live roots and children.
 *
 * `guardRevision` binds the call to the guard snapshot the user saw. A stale snapshot is rejected
 * with `session_guard_stale`; `stopActiveWork` without a revision is never accepted by the backend.
 * Unfinished cleanups remain pending for the next call, so retry with a freshly read revision.
 */
export async function shutdownAllSessionsForExit(
  stopActiveWork = false,
  guardRevision: number | null = null,
): Promise<ShutdownAllResult> {
  const raw = await invoke<unknown>(RUNTIME_GUARD_COMMANDS.shutdown, { stopActiveWork, guardRevision });
  return sanitizeShutdownResult(raw);
}
