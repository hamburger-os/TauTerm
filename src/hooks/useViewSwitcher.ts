import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSession } from "../context/SessionContext";
import { useSplitLayout } from "../context/SplitLayoutContext";
import { collectPaneIds, type PaneId } from "../core/split-layout";
import {
  buildViewSwitcherOrder,
  collectOpenViewIds,
  firstCycleIndex,
  nextCycleIndex,
  recordViewActivation,
  stepViewOrder,
} from "../core/view-switcher";
import {
  getPaneDisplayTitle,
  getSessionDisplayState,
  getSessionSubtitle,
} from "../components/Layout/sessionPresentation";
import type { TabInfo } from "../core/session-state";
import { shortcutRegistry } from "../shortcuts/registry";
import { ACTION_IDS } from "../shortcuts/actionIds";
import { isInputFocused, modalDialogSelector } from "../utils/dom";

export interface ViewSwitcherCandidate {
  viewId: string;
  title: string;
  subtitle: string;
  paneLabel: string;
  stateLabel: string;
  current: boolean;
}

export interface ViewSwitcherOverlayState {
  open: boolean;
  candidates: ViewSwitcherCandidate[];
  selectedIndex: number;
}

interface SwitcherActions {
  begin: (direction: 1 | -1) => void;
  move: (direction: 1 | -1) => void;
  confirm: () => void;
  cancel: () => void;
}

/**
 * D36 Ctrl+Tab switcher. Candidate order is derived from Pane-placed views in
 * MRU order, frozen at the first Tab of a held cycle; releasing Tab/Ctrl
 * commits, Escape/blur cancels. `switchRelative` exposes the same MRU logic to
 * command-palette SESSION_NEXT/PREV actions.
 */
export function useViewSwitcher(): {
  state: ViewSwitcherOverlayState;
  switchRelative: (direction: 1 | -1) => void;
} {
  const { t } = useTranslation();
  const { state: sessionState } = useSession();
  const { state: layout, sessionToPane, focusInstance } = useSplitLayout();
  const [state, setState] = useState<ViewSwitcherOverlayState>({ open: false, candidates: [], selectedIndex: 0 });
  const tabsRef = useRef(sessionState.tabs);
  const activeRef = useRef(sessionState.activeTabId);
  const layoutRef = useRef(layout);
  const sessionToPaneRef = useRef(sessionToPane);
  const focusRef = useRef(focusInstance);
  const tRef = useRef(t);
  tabsRef.current = sessionState.tabs;
  activeRef.current = sessionState.activeTabId;
  layoutRef.current = layout;
  sessionToPaneRef.current = sessionToPane;
  focusRef.current = focusInstance;
  tRef.current = t;

  const mruRef = useRef<string[] | null>(null);
  const lastFocusRef = useRef<{ active: string | null; pane: PaneId } | null>(null);
  const cyclingRef = useRef(false);
  const candidatesRef = useRef<ViewSwitcherCandidate[]>([]);
  const indexRef = useRef(0);

  const buildCandidates = useCallback((): ViewSwitcherCandidate[] => {
    const tabs = tabsRef.current;
    const tabsById = new Map(tabs.map(tab => [tab.id, tab]));
    const paneMap = sessionToPaneRef.current;
    const placed = Object.values(paneMap);
    const active = activeRef.current;
    const openIds = collectOpenViewIds(tabs.map(tab => tab.id), placed, active);
    const order = buildViewSwitcherOrder(openIds, mruRef.current ?? [], 24);
    const paneOrder = collectPaneIds(layoutRef.current.root);
    const zh = tRef.current;
    const result: ViewSwitcherCandidate[] = [];
    for (const viewId of order) {
      const tab: TabInfo | undefined = tabsById.get(viewId);
      if (!tab) continue;
      const paneId = paneMap[viewId];
      const paneIndex = paneId ? paneOrder.indexOf(paneId) : -1;
      const stateKey = getSessionDisplayState(tab);
      result.push({
        viewId,
        title: getPaneDisplayTitle(tab, tabsById),
        subtitle: getSessionSubtitle(tab),
        paneLabel: paneIndex >= 0 ? zh("viewSwitcher.pane", { index: paneIndex + 1 }) : "",
        stateLabel: zh(`session.${stateKey}`),
        current: viewId === active,
      });
    }
    return result;
  }, []);

  const begin = useCallback((direction: 1 | -1) => {
    const candidates = buildCandidates();
    if (candidates.length === 0) return;
    const order = candidates.map(candidate => candidate.viewId);
    const index = firstCycleIndex(order, activeRef.current, direction);
    if (index < 0) return;
    candidatesRef.current = candidates;
    indexRef.current = index;
    cyclingRef.current = true;
    setState({ open: true, candidates, selectedIndex: index });
  }, [buildCandidates]);

  const move = useCallback((direction: 1 | -1) => {
    if (!cyclingRef.current) return;
    const length = candidatesRef.current.length;
    indexRef.current = nextCycleIndex(indexRef.current, direction, length);
    setState(previous => previous.open ? { ...previous, selectedIndex: indexRef.current } : previous);
  }, []);

  const confirm = useCallback(() => {
    if (!cyclingRef.current) return;
    const target = candidatesRef.current[indexRef.current];
    cyclingRef.current = false;
    setState(previous => ({ ...previous, open: false }));
    if (target) focusRef.current(target.viewId);
  }, []);

  const cancel = useCallback(() => {
    if (!cyclingRef.current) return;
    cyclingRef.current = false;
    setState(previous => ({ ...previous, open: false }));
  }, []);

  const actionsRef = useRef<SwitcherActions>({ begin, move, confirm, cancel });
  actionsRef.current = { begin, move, confirm, cancel };
  const cycleKeyRef = useRef<string | null>(null);

  // MRU tracking: the very first snapshot follows tabs order; afterwards only a
  // real focus change (active view or selected Pane) moves the view to front.
  useEffect(() => {
    const tabs = sessionState.tabs;
    const active = sessionState.activeTabId;
    const pane = layout.selectedPaneId;
    const placed = Object.values(sessionToPane);
    const openIds = collectOpenViewIds(tabs.map(tab => tab.id), placed, active);
    if (mruRef.current === null) {
      mruRef.current = openIds;
      lastFocusRef.current = { active, pane };
      return;
    }
    const previous = lastFocusRef.current;
    lastFocusRef.current = { active, pane };
    if (cyclingRef.current) return;
    // Startup/restore: the first non-empty candidate set uses tabs order, not an
    // active-first MRU order, so the first Ctrl+Tab follows the initial tabs order.
    if (mruRef.current.length === 0 && openIds.length > 0
      && (!previous || previous.active === null || !openIds.includes(previous.active))) {
      mruRef.current = openIds;
      return;
    }
    const focusChanged = !previous || previous.active !== active || previous.pane !== pane;
    if (focusChanged && active) {
      mruRef.current = recordViewActivation(mruRef.current, active);
    }
  }, [sessionState.activeTabId, sessionState.tabs, layout.selectedPaneId, sessionToPane]);

  useEffect(() => {
    const switchAction = (event: KeyboardEvent): "next" | "prev" | null => {
      const matched = shortcutRegistry.match(event);
      if (matched?.id === ACTION_IDS.SESSION_NEXT) return "next";
      if (matched?.id === ACTION_IDS.SESSION_PREV) return "prev";
      return null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && cyclingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cycleKeyRef.current = null;
        actionsRef.current.cancel();
        return;
      }
      if (!cyclingRef.current) {
        // Bindings are owned by the shared shortcut registry (including user
        // rebinding/unbinding). The held MRU cycle respects the same modal and
        // text-editing guards as the shared keyboard dispatcher.
        if (document.querySelector(modalDialogSelector)) return;
        const editing = isInputFocused() && !document.activeElement?.matches('input[type="radio"]');
        if (editing) return;
        const action = switchAction(event);
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        cycleKeyRef.current = event.key;
        actionsRef.current.begin(action === "prev" ? -1 : 1);
        return;
      }
      if (event.key !== "Tab" && event.key !== cycleKeyRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      const action = switchAction(event);
      const direction: 1 | -1 = action === "prev" ? -1 : action === "next" ? 1 : event.shiftKey ? -1 : 1;
      actionsRef.current.move(direction);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!cyclingRef.current) return;
      if (event.key !== "Tab" && event.key !== "Control" && event.key !== cycleKeyRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      cycleKeyRef.current = null;
      actionsRef.current.confirm();
    };
    const onBlur = () => {
      cycleKeyRef.current = null;
      actionsRef.current.cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
      actionsRef.current.cancel();
    };
  }, []);

  const switchRelative = useCallback((direction: 1 | -1) => {
    const candidates = buildCandidates();
    const target = stepViewOrder(candidates.map(candidate => candidate.viewId), activeRef.current, direction);
    if (target) focusRef.current(target);
  }, [buildCandidates]);

  return { state, switchRelative };
}
