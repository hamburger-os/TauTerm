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
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  SESSION_LIBRARY_CHANGED_EVENT,
  type LibraryChange,
  type LibrarySnapshot,
} from "../core/session-library";
import {
  initialSessionLibraryState,
  loadFailed,
  snapshotLoaded,
  type SessionLibraryState,
} from "../core/session-library-state";
import { applySessionLibraryEvent } from "./sessionLibraryEvent";
import { pruneLibrarySelection } from "../core/session-library-selection";
import {
  sessionLibraryService,
  type SessionLibraryService,
} from "../services/sessionLibraryService";
import { formatAppError } from "../utils/appError";

export interface SessionLibraryContextValue {
  status: SessionLibraryState["status"];
  snapshot: LibrarySnapshot | null;
  error: string | null;
  appliedSequence: number;
  /** Monotonic high-water mark of observed committed sequences (events and snapshots). */
  highestObservedSequence: number;
  needsResync: boolean;
  /** Fetch the authoritative snapshot; used on startup, retry and sequence gaps. */
  refresh: () => Promise<void>;
  /** Stateless IPC surface for Session Library commands (create/update/folders/tags/...). */
  service: SessionLibraryService;
  /** Multi-selection of library assets. Directory selection never changes workspace/send target. */
  selectedAssetIds: ReadonlySet<string>;
  selectAsset: (assetId: string | null) => void;
  setSelectedAssets: (assetIds: Iterable<string>) => void;
  /** Intersect the selection with the active query/filter result ids. */
  pruneSelectionToScope: (scopeAssetIds: Iterable<string>) => void;
  clearSelection: () => void;
}

const SessionLibraryContext = createContext<SessionLibraryContextValue | null>(null);

export function SessionLibraryProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionLibraryState>(initialSessionLibraryState);
  const stateRef = useRef(state);
  const applyState = useCallback((next: SessionLibraryState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(() => new Set());
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const requestIdRef = useRef(0);
  const inFlightRef = useRef(false);
  const pendingResyncRef = useRef(false);

  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++requestIdRef.current;
    inFlightRef.current = true;
    try {
      const snapshot = await sessionLibraryService.snapshot();
      if (requestId !== requestIdRef.current) return;
      applyState(snapshotLoaded(stateRef.current, snapshot));
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      applyState(loadFailed(stateRef.current, formatAppError(error)));
    } finally {
      if (requestId === requestIdRef.current) {
        inFlightRef.current = false;
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false;
          // A newer event was observed while this refresh was in flight. Only
          // follow up when the completed snapshot did not bring the catalog up to
          // the observation watermark (it was read before that commit, so the
          // reducer rejected it and kept needsResync set). A snapshot that
          // already covered every observed sequence cleared the flag.
          if (stateRef.current.needsResync) void refreshRef.current();
        }
      }
    }
  }, [applyState]);
  refreshRef.current = refresh;

  const handleChange = useCallback((change: LibraryChange) => {
    if (!change || typeof change !== "object") return;
    const current = stateRef.current;
    const next = applySessionLibraryEvent(current, change);
    if (next === current) return;
    applyState(next);
    // Every structurally valid newer event advances the observation watermark.
    // If a refresh is in flight it may have read its snapshot before this commit,
    // so remember the newer observation and let the refresh completion decide
    // whether a follow-up fetch is still required (even when needsResync was
    // already true before this event arrived).
    const observedNewerSequence = next.highestObservedSequence > current.highestObservedSequence;
    if (!observedNewerSequence && !next.needsResync) return;
    if (inFlightRef.current) pendingResyncRef.current = true;
    else if (next.needsResync) void refreshRef.current();
  }, [applyState]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    // Subscribe BEFORE the first snapshot fetch so no committed change can fall
    // between the read and listener registration. Events that beat the snapshot
    // are folded via sequence rules or trigger the pending resync refresh.
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 500;
    const subscribe = async () => {
      try {
        const fn = await listen<LibraryChange>(SESSION_LIBRARY_CHANGED_EVENT, event => {
          if (!cancelled) handleChange(event.payload);
        });
        if (cancelled) { fn(); return; }
        unlisten = fn;
      } catch (error) {
        if (cancelled) return;
        retry = setTimeout(() => void subscribe(), delay);
        delay = Math.min(delay * 2, 15000);
        console.warn("SessionLibraryContext: failed to subscribe to session-library-changed:", error);
      }
      if (!cancelled) await refreshRef.current();
    };
    void subscribe();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      unlisten?.();
    };
  }, [handleChange]);

  // Selection is keyed by SavedSessionId; prune ids that left the catalog. Never
  // infer deletion from a failed load (the previous snapshot is retained).
  useEffect(() => {
    if (state.status !== "ready" || !state.snapshot) return;
    const existing = new Set(state.snapshot.sessions.map(session => session.id));
    setSelectedAssetIds(previous => {
      const next = pruneLibrarySelection(previous, existing);
      return next === previous ? previous : new Set(next);
    });
  }, [state.status, state.snapshot]);

  const selectAsset = useCallback((assetId: string | null) => {
    setSelectedAssetIds(previous => {
      if (assetId === null) return previous.size === 0 ? previous : new Set();
      if (previous.size === 1 && previous.has(assetId)) return previous;
      return new Set([assetId]);
    });
  }, []);

  const setSelectedAssets = useCallback((assetIds: Iterable<string>) => {
    const next = new Set(assetIds);
    setSelectedAssetIds(previous => {
      if (previous.size === next.size && [...next].every(id => previous.has(id))) return previous;
      return next;
    });
  }, []);

  const pruneSelectionToScope = useCallback((scopeAssetIds: Iterable<string>) => {
    const scope = new Set(scopeAssetIds);
    setSelectedAssetIds(previous => {
      const next = pruneLibrarySelection(previous, scope);
      return next === previous ? previous : new Set(next);
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedAssetIds(previous => (previous.size === 0 ? previous : new Set()));
  }, []);

  const value = useMemo<SessionLibraryContextValue>(() => ({
    status: state.status,
    snapshot: state.snapshot,
    error: state.error,
    appliedSequence: state.appliedSequence,
    highestObservedSequence: state.highestObservedSequence,
    needsResync: state.needsResync,
    refresh,
    service: sessionLibraryService,
    selectedAssetIds,
    selectAsset,
    setSelectedAssets,
    pruneSelectionToScope,
    clearSelection,
  }), [
    state.status,
    state.snapshot,
    state.error,
    state.appliedSequence,
    state.highestObservedSequence,
    state.needsResync,
    refresh,
    selectedAssetIds,
    selectAsset,
    setSelectedAssets,
    pruneSelectionToScope,
    clearSelection,
  ]);

  return (
    <SessionLibraryContext.Provider value={value}>
      {children}
    </SessionLibraryContext.Provider>
  );
}

export function useSessionLibrary(): SessionLibraryContextValue {
  const context = useContext(SessionLibraryContext);
  if (!context) throw new Error("useSessionLibrary must be used within SessionLibraryProvider");
  return context;
}
