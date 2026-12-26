import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { UnsavedEditorInfo } from "../core/runtime-guard";

interface UnsavedDraftRegistryValue {
  setDraft: (info: UnsavedEditorInfo) => void;
  clearDraft: (id: string) => void;
  collectDrafts: () => UnsavedEditorInfo[];
}

const UnsavedDraftContext = createContext<UnsavedDraftRegistryValue | null>(null);

/**
 * Ref-backed registry of open editors with unsaved changes (remote SFTP documents,
 * SendBar Lua drafts, conflicted plugin definitions). Updating an entry never
 * re-renders the app shell; the exit guard reads it on demand when closing.
 */
export function UnsavedDraftProvider({ children }: { children: ReactNode }) {
  const draftsRef = useRef(new Map<string, UnsavedEditorInfo>());

  const setDraft = useCallback((info: UnsavedEditorInfo) => {
    draftsRef.current.set(info.id, info);
  }, []);

  const clearDraft = useCallback((id: string) => {
    draftsRef.current.delete(id);
  }, []);

  const collectDrafts = useCallback((): UnsavedEditorInfo[] => {
    return Array.from(draftsRef.current.values());
  }, []);

  const value = useMemo<UnsavedDraftRegistryValue>(
    () => ({ setDraft, clearDraft, collectDrafts }),
    [setDraft, clearDraft, collectDrafts],
  );

  return (
    <UnsavedDraftContext.Provider value={value}>
      {children}
    </UnsavedDraftContext.Provider>
  );
}

export function useUnsavedDraftRegistry(): UnsavedDraftRegistryValue {
  const ctx = useContext(UnsavedDraftContext);
  if (!ctx) throw new Error("useUnsavedDraftRegistry must be used within UnsavedDraftProvider");
  return ctx;
}

/**
 * Register a dirty editor with the app exit guard for as long as `dirty` is true
 * and the component remains mounted.
 */
export function useUnsavedDraft(
  id: string,
  dirty: boolean,
  title: string,
  detail?: string,
): void {
  const ctx = useContext(UnsavedDraftContext);
  useEffect(() => {
    if (!ctx) return;
    if (dirty) {
      ctx.setDraft({ id, title, detail });
    } else {
      ctx.clearDraft(id);
    }
    return () => {
      ctx.clearDraft(id);
    };
  }, [ctx, id, dirty, title, detail]);
}
