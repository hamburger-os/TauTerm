import { useEffect, useRef } from "react";

/**
 * Adopt a definition revision that SessionContext recorded when a temporary instance was bound
 * to a newly created asset (Save As without reconnect).
 *
 * A reconnect deliberately keeps the draft's previous baseline: if the library moved ahead in
 * the meantime, the next write conflicts and the user reloads from the library instead of
 * silently overwriting the newer commit with the old draft.
 */
export function useBoundDefinitionRevision(
  runtimeId: string | null,
  definitionRevision: number | null,
  adopt: (revision: number) => void,
) {
  const previousRef = useRef<{
    runtimeId: string | null;
    definitionRevision: number | null;
  } | null>(null);
  const adoptRef = useRef(adopt);
  adoptRef.current = adopt;
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { runtimeId, definitionRevision };
    if (!previous) return;
    if (previous.runtimeId !== runtimeId) return;
    if (definitionRevision === null || previous.definitionRevision === definitionRevision) return;
    adoptRef.current(definitionRevision);
  }, [runtimeId, definitionRevision]);
}
