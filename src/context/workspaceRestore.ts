/**
 * Frontend helpers that translate pure Workspace v2 restore plans into runtime
 * `TabInfo` placeholders and derive persisted refs from live runtime views.
 *
 * This module owns no state: SplitLayoutContext applies the returned values.
 */
import type { TabInfo } from "../core/session-state";
import type { LibrarySnapshot } from "../core/session-library";
import {
  collectInstanceChannelIndexes,
  planChannelMaterialization,
  type ChannelMaterializationPlan,
} from "../core/session-views";
import type {
  ConnectionRef,
  RestoredViewPlaceholder,
  WorkspaceRestorePlan,
} from "../core/session-views";
import type { SplitLayoutState } from "../core/split-layout";
import i18n from "../i18n";

export interface AssetSummaryPatch {
  id: string;
  name: string;
  endpoint: string;
}

/** Convert restore plan placeholders into restored, never-connected TabInfo rows. */
export function buildPlaceholderTabs(
  plan: WorkspaceRestorePlan,
  snapshot: Pick<LibrarySnapshot, "sessions">,
): TabInfo[] {
  const summaryById = new Map(snapshot.sessions.map(summary => [summary.id, summary]));
  const channelCountByGroup = new Map<string, number>();
  for (const placeholder of plan.tabs) {
    if (placeholder.kind !== "channel") continue;
    channelCountByGroup.set(placeholder.groupId, (channelCountByGroup.get(placeholder.groupId) ?? 0) + 1);
  }

  return plan.tabs.map((placeholder: RestoredViewPlaceholder): TabInfo => {
    const summary = summaryById.get(placeholder.savedSessionId);
    const isRoot = placeholder.kind === "root";
    const channelIndex = isRoot ? undefined : (placeholder.placeholderChannelIndex ?? placeholder.channelIndex ?? 0);
    return {
      id: placeholder.viewId,
      runtimeId: null,
      name: isRoot
        ? (summary?.name ?? placeholder.savedSessionId)
        : i18n.t("sessionLibrary.channelName", {
            index: (channelIndex ?? 0) + 1,
            defaultValue: `Channel ${(channelIndex ?? 0) + 1}`,
          }),
      connection_type: summary?.pluginId ?? "",
      endpoint: summary?.endpoint ?? "",
      state: "disconnected",
      pluginId: summary?.pluginId ?? "",
      params: undefined,
      stats: { txBytes: 0, rxBytes: 0 },
      connectedAt: null,
      transferEnabled: summary?.transferEnabled,
      transferProtocol: summary?.transferProtocol ?? undefined,
      sendBarEnabled: summary?.sendBarEnabled,
      parentId: isRoot ? null : placeholder.placeholderParentId,
      channelIndex,
      isContainer: isRoot ? (channelCountByGroup.get(placeholder.groupId) ?? 0) > 0 : undefined,
      savedSessionId: placeholder.savedSessionId,
      instanceGroupId: placeholder.groupId,
      restored: true,
      offlineOpened: false,
      configRevision: undefined,
      definitionRevision: undefined,
    };
  });
}

/**
 * Workspace-owned channel materialization plan for one restored/processed connection
 * instance. The lowest channel view slot is the connector's first terminal channel; the
 * remaining saved slots are opened explicitly afterwards, so gaps stay gaps and an
 * auto-created channel 0 never takes a Pane owned by a higher saved slot.
 */
export function planGroupChannelMaterialization(
  tabs: readonly TabInfo[],
  rootId: string,
): ChannelMaterializationPlan {
  return planChannelMaterialization(collectInstanceChannelIndexes(tabs, rootId));
}

/** Persisted connection reference for a runtime/restored view, or null when not persistable. */
export function resolveTabConnectionRef(tab: TabInfo | undefined): ConnectionRef | null {
  if (!tab) return null;
  const savedSessionId = tab.savedSessionId;
  const groupId = tab.instanceGroupId;
  if (!savedSessionId || !groupId) return null;
  if (tab.parentId) {
    if (typeof tab.channelIndex !== "number" || !Number.isSafeInteger(tab.channelIndex) || tab.channelIndex < 0) {
      return null;
    }
    return { savedSessionId, groupId, channelIndex: tab.channelIndex };
  }
  return { savedSessionId, groupId, channelIndex: null };
}

/** Build a `ViewRefResolver` for serializeWorkspaceLayout from current tabs. */
export function buildViewRefResolver(tabs: readonly TabInfo[]): (viewId: string) => ConnectionRef | null {
  const byId = new Map(tabs.map(tab => [tab.id, tab]));
  return (viewId: string): ConnectionRef | null => resolveTabConnectionRef(byId.get(viewId));
}

/**
 * Match child views that were replaced by real runtime child rows for the same saved slot.
 * Root placeholders keep their id as the runtime SessionId and need no mapping; child
 * channels are allocated fresh backend ids and must update their Pane refs. Restored
 * placeholders and processed/retained child views both rebind by parent + saved slot +
 * group, so a runtime channel at another slot never takes over a Pane.
 */
export function computeRestoredChannelRebind(
  previousTabs: readonly TabInfo[],
  currentTabs: readonly TabInfo[],
): Map<string, string> {
  const result = new Map<string, string>();
  const currentById = new Map(currentTabs.map(tab => [tab.id, tab]));
  for (const previous of previousTabs) {
    if (!previous.parentId || typeof previous.channelIndex !== "number") continue;
    if (currentById.has(previous.id)) continue;
    const runtimeChild = currentTabs.find(tab => !tab.restored
      && tab.parentId === previous.parentId
      && tab.channelIndex === previous.channelIndex
      && tab.instanceGroupId === previous.instanceGroupId);
    if (runtimeChild && runtimeChild.id !== previous.id) {
      result.set(previous.id, runtimeChild.id);
    }
  }
  return result;
}

/** Replace view ids in Pane assignments using a rebind map; geometry and selection stay intact. */
export function applyViewRebind(
  state: SplitLayoutState,
  rebind: ReadonlyMap<string, string>,
): SplitLayoutState {
  if (rebind.size === 0) return state;
  let changed = false;
  const assignments: Record<string, string | null> = {};
  for (const [paneId, viewId] of Object.entries(state.assignments)) {
    if (viewId && rebind.has(viewId)) {
      assignments[paneId] = rebind.get(viewId) ?? null;
      changed = true;
    } else {
      assignments[paneId] = viewId;
    }
  }
  return changed ? { ...state, assignments } : state;
}

/** Drop assignments that no longer map to any runtime/opened/placeholder tab. Pane tree is kept. */
export function pruneUnknownViews(
  state: SplitLayoutState,
  tabs: readonly TabInfo[],
): SplitLayoutState {
  const valid = new Set(tabs.map(tab => tab.id));
  let changed = false;
  const assignments: Record<string, string | null> = {};
  for (const [paneId, viewId] of Object.entries(state.assignments)) {
    if (viewId && !valid.has(viewId)) {
      assignments[paneId] = null;
      changed = true;
    } else {
      assignments[paneId] = viewId;
    }
  }
  return changed ? { ...state, assignments } : state;
}

export interface AssetSyncPlan {
  summaries: AssetSummaryPatch[];
  missingSavedSessionIds: string[];
}

/**
 * Compare runtime views against a ready library snapshot:
 * - linked live instances mirror asset display names (D07 display-only update);
 * - restored placeholders mirror saved name/endpoint;
 * - a saved asset missing from a *successful* snapshot triggers D29 handling
 *   (restored placeholder removed, live instance detached as temporary).
 */
export function planAssetSync(
  tabs: readonly TabInfo[],
  snapshot: Pick<LibrarySnapshot, "sessions">,
): AssetSyncPlan {
  const summaryById = new Map(snapshot.sessions.map(summary => [summary.id, summary]));
  const patches = new Map<string, AssetSummaryPatch>();
  const missing = new Set<string>();

  for (const tab of tabs) {
    const savedSessionId = tab.savedSessionId;
    if (!savedSessionId) continue;
    const summary = summaryById.get(savedSessionId);
    if (!summary) {
      missing.add(savedSessionId);
      continue;
    }
    if (tab.restored) {
      // Root placeholders mirror the asset display name; channel placeholders keep
      // their channel label (the Pane title/activity row already prefixes the parent
      // asset name) but still mirror endpoint changes.
      const nameDiffers = !tab.parentId && tab.name !== summary.name;
      if (nameDiffers || tab.endpoint !== summary.endpoint) {
        patches.set(summary.id, { id: summary.id, name: summary.name, endpoint: summary.endpoint });
      }
    } else if (!tab.parentId && tab.name !== summary.name) {
      patches.set(summary.id, { id: summary.id, name: summary.name, endpoint: summary.endpoint });
    }
  }

  return {
    summaries: [...patches.values()],
    missingSavedSessionIds: [...missing],
  };
}

// Re-export the one shared lifecycle definition (kept here for existing imports).
export { isLiveOrOpenedInstance } from "../core/session-lifecycle";

/** True when a restored placeholder lives in the same logical connection group. */
export function isInConnectionGroup(tab: TabInfo, groupId: string | null | undefined): boolean {
  return Boolean(groupId && tab.instanceGroupId === groupId && tab.restored === true);
}
