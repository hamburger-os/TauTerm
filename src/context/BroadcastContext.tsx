import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useSession, type TabInfo } from "./SessionContext";
import { useSplitLayout } from "./SplitLayoutContext";
import { useTransfer } from "./TransferContext";
import { useToast } from "./ToastContext";
import { pluginRegistry } from "../core/plugin-registry";
import {
  isManifestBroadcastEligible,
  planBroadcastDispatch,
  reconcileBroadcastTargets,
  type BroadcastSkippedTarget,
  type BroadcastTargetCandidate,
} from "../core/broadcast-input";

export interface BroadcastDispatchResult {
  sentCount: number;
  skipped: BroadcastSkippedTarget[];
  failedCount: number;
}

export interface BroadcastContextValue {
  active: boolean;
  targetIds: ReadonlySet<string>;
  eligibleTabs: readonly TabInfo[];
  activeTargetTabs: readonly TabInfo[];
  visiblePaneSessionIds: ReadonlySet<string>;
  /** Explicit SendBar opt-in for the current broadcast group; resets whenever the group changes. */
  sendBarBroadcastEnabled: boolean;
  setSendBarBroadcastEnabled: (enabled: boolean) => void;
  isTarget: (sessionId: string) => boolean;
  isBroadcastingFor: (sessionId: string) => boolean;
  setActive: (active: boolean) => void;
  toggleTarget: (sessionId: string) => void;
  selectVisibleSplitTerminals: () => void;
  stopBroadcast: () => void;
  setSessionScriptLock: (sessionId: string, locked: boolean) => void;
  dispatchBroadcast: (
    payload: string | Uint8Array,
    sourceSessionId?: string,
  ) => Promise<BroadcastDispatchResult>;
}

const BroadcastContext = createContext<BroadcastContextValue | null>(null);

/**
 * Purely in-memory Broadcast Input state. Never persisted across app restarts.
 *
 * Automatically drops disconnected/closed sessions from the broadcast group and
 * turns broadcast off once no eligible targets remain.
 */
export function BroadcastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { state: sessionState, sendToTarget } = useSession();
  const { state: layout } = useSplitLayout();
  const { getActiveTaskForSession } = useTransfer();
  const { showToast } = useToast();

  const [active, setActiveState] = useState(false);
  const [targetIds, setTargetIds] = useState<Set<string>>(() => new Set());
  const [sendBarBroadcastEnabled, setSendBarBroadcastEnabled] = useState(false);
  const scriptLockedRef = useRef<Set<string>>(new Set());
  const lastSkipNoticeAtRef = useRef(0);

  const visiblePaneSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const viewId of Object.values(layout.assignments)) {
      if (viewId) ids.add(viewId);
    }
    return ids;
  }, [layout.assignments]);

  const eligibleTabs = useMemo(() => {
    return sessionState.tabs.filter(tab => {
      if (tab.state !== "connected" || tab.isContainer) return false;
      const manifest = pluginRegistry.get(tab.pluginId)?.manifest;
      return isManifestBroadcastEligible(manifest);
    });
  }, [sessionState.tabs]);

  const eligibleIdSet = useMemo(
    () => new Set(eligibleTabs.map(tab => tab.id)),
    [eligibleTabs],
  );

  const broadcastGroupKey = useMemo(
    () => `${active ? "on" : "off"}:${Array.from(targetIds).sort().join("\u0000")}`,
    [active, targetIds],
  );

  // Synchronizing SendBar input to the whole broadcast group is always an explicit opt-in for the
  // current group. Stopping broadcast or toggling targets must never silently carry an old opt-in
  // into a new target set; purely visual split-layout changes keep the same target group.
  useEffect(() => {
    setSendBarBroadcastEnabled(false);
  }, [broadcastGroupKey]);

  // Reconcile targets whenever connected sessions change; disconnect auto-removes targets.
  useEffect(() => {
    const next = reconcileBroadcastTargets(active, targetIds, eligibleIdSet);
    if (next.changed) {
      setTargetIds(next.targetIds);
      setActiveState(next.active);
    }
  }, [active, targetIds, eligibleIdSet]);

  const activeTargetTabs = useMemo(
    () => eligibleTabs.filter(tab => targetIds.has(tab.id)),
    [eligibleTabs, targetIds],
  );

  const tabsRef = useRef(sessionState.tabs);
  tabsRef.current = sessionState.tabs;
  const targetIdsRef = useRef(targetIds);
  targetIdsRef.current = targetIds;
  const activeRef = useRef(active);
  activeRef.current = active;

  const isTarget = useCallback((sessionId: string) => targetIds.has(sessionId), [targetIds]);

  const isBroadcastingFor = useCallback(
    (sessionId: string) => active && targetIds.has(sessionId),
    [active, targetIds],
  );

  const setActive = useCallback((nextActive: boolean) => {
    if (!nextActive) {
      setActiveState(false);
      return;
    }
    if (targetIdsRef.current.size > 0) {
      setActiveState(true);
      return;
    }
    // Convenience: turning on broadcast with no targets pre-selects visible split eligible tabs.
    const visibleEligible = eligibleTabs
      .filter(tab => visiblePaneSessionIds.has(tab.id))
      .map(tab => tab.id);
    if (visibleEligible.length > 0) {
      setTargetIds(new Set(visibleEligible));
      setActiveState(true);
    }
  }, [eligibleTabs, visiblePaneSessionIds]);

  const toggleTarget = useCallback((sessionId: string) => {
    if (!eligibleIdSet.has(sessionId)) return;
    setTargetIds(prev => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      if (next.size === 0) setActiveState(false);
      return next;
    });
  }, [eligibleIdSet]);

  const selectVisibleSplitTerminals = useCallback(() => {
    const visibleEligible = eligibleTabs
      .filter(tab => visiblePaneSessionIds.has(tab.id))
      .map(tab => tab.id);
    setTargetIds(new Set(visibleEligible));
    setActiveState(visibleEligible.length > 0);
  }, [eligibleTabs, visiblePaneSessionIds]);

  const stopBroadcast = useCallback(() => {
    setActiveState(false);
    setTargetIds(new Set());
  }, []);

  const setSessionScriptLock = useCallback((sessionId: string, locked: boolean) => {
    if (locked) scriptLockedRef.current.add(sessionId);
    else scriptLockedRef.current.delete(sessionId);
  }, []);

  const dispatchBroadcast = useCallback(async (
    payload: string | Uint8Array,
    _sourceSessionId?: string,
  ): Promise<BroadcastDispatchResult> => {
    const targets = Array.from(targetIdsRef.current);
    if (!activeRef.current || targets.length === 0) {
      return { sentCount: 0, skipped: [], failedCount: 0 };
    }

    const candidates = new Map<string, BroadcastTargetCandidate>();
    for (const tab of tabsRef.current) {
      const manifest = pluginRegistry.get(tab.pluginId)?.manifest;
      const activeTransfer = getActiveTaskForSession(tab.id);
      const transferExclusive = Boolean(
        activeTransfer
        && (activeTransfer.protocol === "xmodem"
          || activeTransfer.protocol === "ymodem"
          || activeTransfer.protocol === "zmodem"),
      );
      candidates.set(tab.id, {
        id: tab.id,
        name: tab.name,
        connected: tab.state === "connected",
        supportsInteractiveInput: isManifestBroadcastEligible(manifest),
        transferExclusive,
        scriptLocked: scriptLockedRef.current.has(tab.id),
      });
    }

    const plan = planBroadcastDispatch(targets, candidates);
    let sentCount = 0;
    let failedCount = 0;

    await Promise.all(
      plan.sendIds.map(async id => {
        try {
          await sendToTarget(id, payload);
          sentCount += 1;
        } catch {
          failedCount += 1;
        }
      }),
    );

    if (plan.skipped.length > 0 || failedCount > 0) {
      const now = Date.now();
      // Throttle repeated skip/error notices during rapid typing to avoid toast storms.
      if (now - lastSkipNoticeAtRef.current >= 1500) {
        lastSkipNoticeAtRef.current = now;
        showToast(
          "warning",
          t("broadcast.partialResult", {
            sent: sentCount,
            skipped: plan.skipped.length + failedCount,
          }),
        );
      }
    }

    return { sentCount, skipped: plan.skipped, failedCount };
  }, [getActiveTaskForSession, sendToTarget, showToast, t]);

  const value = useMemo<BroadcastContextValue>(() => ({
    active,
    targetIds,
    eligibleTabs,
    activeTargetTabs,
    visiblePaneSessionIds,
    sendBarBroadcastEnabled,
    setSendBarBroadcastEnabled,
    isTarget,
    isBroadcastingFor,
    setActive,
    toggleTarget,
    selectVisibleSplitTerminals,
    stopBroadcast,
    setSessionScriptLock,
    dispatchBroadcast,
  }), [
    active,
    targetIds,
    eligibleTabs,
    activeTargetTabs,
    visiblePaneSessionIds,
    sendBarBroadcastEnabled,
    setSendBarBroadcastEnabled,
    isTarget,
    isBroadcastingFor,
    setActive,
    toggleTarget,
    selectVisibleSplitTerminals,
    stopBroadcast,
    setSessionScriptLock,
    dispatchBroadcast,
  ]);

  return (
    <BroadcastContext.Provider value={value}>
      {children}
    </BroadcastContext.Provider>
  );
}

export function useBroadcast(): BroadcastContextValue {
  const ctx = useContext(BroadcastContext);
  if (!ctx) throw new Error("useBroadcast must be used within BroadcastProvider");
  return ctx;
}

/** Optional variant for components rendered outside BroadcastProvider in isolated tests. */
export function useOptionalBroadcast(): BroadcastContextValue | null {
  return useContext(BroadcastContext);
}
