/**
 * Pending handoff buffer for `tauterm:protocol-inspect`.
 *
 * When the Right Sidebar is collapsed, lazy-loaded `ProtocolTool` is not yet mounted
 * when `tauterm:protocol-inspect` fires. `App.tsx` stashes the payload here before
 * opening the sidebar, and `ProtocolTool` drains it immediately on mount.
 */

const pendingInspectBySession = new Map<string, string>();

export function stashProtocolInspect(sessionId: string, input: string): void {
  pendingInspectBySession.set(sessionId, input);
}

export function consumePendingProtocolInspect(sessionId: string): string | null {
  const value = pendingInspectBySession.get(sessionId);
  if (value === undefined) return null;
  pendingInspectBySession.delete(sessionId);
  return value;
}
