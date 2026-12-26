/**
 * Pure Broadcast Input eligibility, target reconciliation, and dispatch planning.
 *
 * Kept framework-free so contract tests can assert safety invariants directly:
 * - Only explicitly opted-in, connected interactive sessions receive broadcasts.
 * - Disconnected, transfer-exclusive, script-locked, or non-interactive sessions
 *   are explicitly skipped with structured reasons rather than silently dropped.
 */

export type BroadcastSkipReason =
  | "disconnected"
  | "transfer_exclusive"
  | "script_locked"
  | "unsupported";

export interface BroadcastTargetCandidate {
  id: string;
  name: string;
  connected: boolean;
  supportsInteractiveInput: boolean;
  transferExclusive: boolean;
  scriptLocked: boolean;
}

export interface BroadcastSkippedTarget {
  id: string;
  name: string;
  reason: BroadcastSkipReason;
}

export interface BroadcastDispatchPlan {
  sendIds: string[];
  skipped: BroadcastSkippedTarget[];
}

export interface BroadcastManifestShape {
  content_type?: string;
  send_bar?: boolean;
}

/**
 * Manifest-driven interactive-input check (zero hardcoded plugin IDs).
 * Terminal sessions and plugins declaring SendBar support can receive broadcast input.
 */
export function isManifestBroadcastEligible(
  manifest: BroadcastManifestShape | null | undefined,
): boolean {
  if (!manifest) return false;
  return manifest.content_type === "terminal" || manifest.send_bar === true;
}

/**
 * Remove targets that no longer exist or are no longer connected/eligible,
 * and automatically deactivate broadcast when no valid targets remain.
 */
export function reconcileBroadcastTargets(
  active: boolean,
  currentTargetIds: ReadonlySet<string>,
  eligibleIds: ReadonlySet<string>,
): { active: boolean; targetIds: Set<string>; changed: boolean } {
  const nextIds = new Set<string>();
  let changed = false;
  for (const id of currentTargetIds) {
    if (eligibleIds.has(id)) {
      nextIds.add(id);
    } else {
      changed = true;
    }
  }
  const nextActive = active && nextIds.size > 0;
  if (nextActive !== active) changed = true;
  return { active: nextActive, targetIds: nextIds, changed };
}

/**
 * Build a deterministic broadcast dispatch plan for an explicit target set.
 */
export function planBroadcastDispatch(
  targetIds: readonly string[],
  candidatesById: ReadonlyMap<string, BroadcastTargetCandidate>,
): BroadcastDispatchPlan {
  const sendIds: string[] = [];
  const skipped: BroadcastSkippedTarget[] = [];
  const seen = new Set<string>();

  for (const id of targetIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const candidate = candidatesById.get(id);
    if (!candidate) {
      skipped.push({ id, name: id, reason: "disconnected" });
      continue;
    }
    if (!candidate.connected) {
      skipped.push({ id, name: candidate.name, reason: "disconnected" });
      continue;
    }
    if (!candidate.supportsInteractiveInput) {
      skipped.push({ id, name: candidate.name, reason: "unsupported" });
      continue;
    }
    if (candidate.transferExclusive) {
      skipped.push({ id, name: candidate.name, reason: "transfer_exclusive" });
      continue;
    }
    if (candidate.scriptLocked) {
      skipped.push({ id, name: candidate.name, reason: "script_locked" });
      continue;
    }
    sendIds.push(id);
  }

  return { sendIds, skipped };
}
