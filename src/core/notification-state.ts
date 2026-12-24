/**
 * Pure state transitions for the bottom-right notification stack.
 *
 * Timed notifications carry an absolute `expiresAt` deadline, not a relative timer:
 * adding/removing a sibling, re-rendering or pausing/resuming must never silently
 * extend another notification's countdown. The provider owns the actual timeouts.
 */
export type ToastType = "success" | "error" | "warning" | "info";

export const MAX_TRANSIENT_TOASTS = 4;

export interface TimedNotification {
  id: number;
  key: string;
  type: ToastType;
  message: string;
  persistent: boolean;
  createdAt: number;
  /** Absolute deadline; `null` for persistent or paused notifications. */
  expiresAt: number | null;
  /** Time left while paused; `null` unless the countdown is paused. */
  remainingMs: number | null;
}

export interface AddNotificationInput {
  id: number;
  type: ToastType;
  message: string;
  key: string;
  /** `null` creates a persistent notification that only the user can close. */
  durationMs: number | null;
  now: number;
}

/** Add or refresh (same key) one toast; only transient toasts are capped. */
export function addNotification(
  previous: TimedNotification[],
  input: AddNotificationInput,
): TimedNotification[] {
  const existing = previous.find(item => item.key === input.key);
  const durationMs = input.durationMs;
  const persistent = durationMs === null;
  // A duplicate arriving while the card is hovered/focused must stay paused.
  const wasPaused = existing !== undefined
    && existing.expiresAt === null
    && existing.remainingMs !== null;
  let expiresAt: number | null = null;
  let remainingMs: number | null = null;
  if (durationMs !== null) {
    if (wasPaused) {
      remainingMs = Math.max(0, durationMs);
    } else {
      expiresAt = input.now + Math.max(0, durationMs);
    }
  }
  const next: TimedNotification = {
    id: existing?.id ?? input.id,
    key: input.key,
    type: input.type,
    message: input.message,
    persistent,
    createdAt: existing?.createdAt ?? input.now,
    expiresAt,
    remainingMs,
  };
  if (existing) {
    return previous.map(item => item.id === existing.id ? next : item);
  }
  const appended = [...previous, next];
  const transient = appended.filter(item => !item.persistent);
  const excess = transient.length - MAX_TRANSIENT_TOASTS;
  if (excess <= 0) return appended;
  // Evict unpaused cards first so a card the user is hovering/focusing to read does not
  // disappear under them. Paused cards are only overflow candidates when every transient
  // card is paused (or too many are paused to fit the cap).
  const unpaused = transient.filter(item => item.remainingMs === null);
  const paused = transient.filter(item => item.remainingMs !== null);
  const dropped = new Set(
    [...unpaused, ...paused].slice(0, excess).map(item => item.id),
  );
  return appended.filter(item => !dropped.has(item.id));
}

export function removeNotification(
  previous: TimedNotification[],
  id: number,
): TimedNotification[] {
  return previous.filter(item => item.id !== id);
}

/**
 * Expire a timed notification only when the timer's deadline is still current.
 *
 * A same-key refresh keeps the card id but assigns a new deadline, and a pause clears the
 * deadline. An already-queued timer from the previous deadline must not remove that refreshed or
 * paused card.
 */
export function expireNotification(
  previous: TimedNotification[],
  id: number,
  expectedExpiresAt: number,
): TimedNotification[] {
  const target = previous.find(item => item.id === id);
  if (!target || target.expiresAt !== expectedExpiresAt) return previous;
  return removeNotification(previous, id);
}

/** Freeze a timed notification's remaining time. Returns the same array when nothing changed. */
export function pauseNotification(
  previous: TimedNotification[],
  id: number,
  now: number,
): TimedNotification[] {
  let changed = false;
  const next = previous.map(item => {
    if (item.id !== id || item.expiresAt === null) return item;
    changed = true;
    return {
      ...item,
      remainingMs: Math.max(0, item.expiresAt - now),
      expiresAt: null,
    };
  });
  return changed ? next : previous;
}

/** Resume a paused notification from its frozen remaining time. */
export function resumeNotification(
  previous: TimedNotification[],
  id: number,
  now: number,
): TimedNotification[] {
  let changed = false;
  const next = previous.map(item => {
    if (item.id !== id || item.expiresAt !== null || item.remainingMs === null) return item;
    changed = true;
    return {
      ...item,
      expiresAt: now + item.remainingMs,
      remainingMs: null,
    };
  });
  return changed ? next : previous;
}
