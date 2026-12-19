import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSession } from "../context/SessionContext";

/**
 * Keep a live Session root for a non-terminal usage holder while this view is the active view.
 *
 * The right sidebar keeps every Session's panels mounted (hidden with CSS) so the holder is
 * acquired only for the active tab/runtime and released on tab switch, disconnect or unmount.
 * A stale lease after reconnect is harmless: replacing or closing the root generation drops its
 * holders, so the late release is a no-op. Holder acquire/release is not part of the guard summary
 * and does not bump the guard revision, so opening/closing a view cannot stale an unrelated work
 * confirmation.
 */
export function useUsageHolder(sessionId: string, enabled: boolean, kind: string): void {
  const { state } = useSession();
  const active = state.activeTabId === sessionId;
  const runtimeId = state.tabs.find(tab => tab.id === sessionId)?.runtimeId ?? null;

  useEffect(() => {
    if (!enabled || !active || !runtimeId) return;
    let cancelled = false;
    let holderId: number | null = null;
    void invoke<number>("acquire_usage_holder", {
      sessionId,
      runtimeId,
      kind,
      label: null,
    })
      .then(id => {
        if (cancelled) {
          void invoke("release_usage_holder", { holderId: id }).catch(() => {});
        } else {
          holderId = id;
        }
      })
      .catch(error => {
        console.warn("Session runtime holder could not be acquired:", error);
      });
    return () => {
      cancelled = true;
      if (holderId !== null) {
        void invoke("release_usage_holder", { holderId }).catch(() => {});
      }
    };
  }, [sessionId, runtimeId, kind, enabled, active]);
}
