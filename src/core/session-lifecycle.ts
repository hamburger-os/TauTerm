/** Connection health is independent of task activity. */
export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "disconnecting";

/** Structural subset of a view tab needed by the shared lifecycle definition. */
export interface SessionLifecycleView {
  restored?: boolean;
  state?: string;
  offlineOpened?: boolean;
}

/**
 * Single lifecycle definition shared by Workspace restore/focus and Session
 * Library runtime projection: a view represents a live/opened instance when it
 * is not a restored placeholder and is connected, connecting, disconnecting or
 * an explicitly offline-opened workbench. Disconnected/zombie tabs do not count.
 */
export function isLiveOrOpenedInstance(tab: SessionLifecycleView): boolean {
  if (tab.restored === true) return false;
  return tab.state === "connected"
    || tab.state === "connecting"
    || tab.state === "disconnecting"
    || tab.offlineOpened === true;
}

/** Rust serializes its monotonic u64 runtime identity as a decimal string. */
export function compareRuntimeIds(first: string, second: string): number {
  const left = BigInt(first);
  const right = BigInt(second);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Invalidating a scope also invalidates every outstanding request; tokens never repeat. */
export class AsyncRequestScope {
  private scope: object = {};
  private request: object | null = null;

  invalidate(): void {
    this.scope = {};
    this.request = null;
  }

  begin(): () => boolean {
    const scope = this.scope;
    const request = {};
    this.request = request;
    return () => this.scope === scope && this.request === request;
  }
}

/** An observer cursor rejects delayed/duplicate lifecycle events before invalidating its work. */
export class RuntimeEventCursor {
  private runtimeId: string | null = null;
  private connected = false;

  matches(runtimeId: string): boolean { return this.connected && this.runtimeId === runtimeId; }

  accept(runtimeId: string, connected: boolean): boolean {
    if (this.runtimeId) {
      const order = compareRuntimeIds(runtimeId, this.runtimeId);
      if (order < 0 || (order === 0 && (this.connected === connected || connected))) return false;
    }
    this.runtimeId = runtimeId;
    this.connected = connected;
    return true;
  }
}
