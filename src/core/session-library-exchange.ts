import type {
  ExportScope,
  ImportApplyDecision,
  ImportConflictDecision,
  ImportPreview,
} from "./session-library.ts";

export function defaultImportActions(preview: ImportPreview): ImportConflictDecision[] {
  return preview.sessions.map(session => (session.valid ? "create" : "skip"));
}

export function buildImportDecisions(
  preview: ImportPreview,
  actions: readonly ImportConflictDecision[],
): ImportApplyDecision[] {
  return preview.sessions.map((session, index) => {
    let action: ImportConflictDecision = actions[index] ?? (session.valid ? "create" : "skip");
    if (!session.valid) action = "skip";
    if (action === "replace" && (!session.valid || !session.existingId)) action = "skip";
    const decision: ImportApplyDecision = { index, action };
    if (action === "replace") {
      decision.expectedRevision = session.existingRevision ?? null;
    }
    return decision;
  });
}

export function setAllConflictActions(
  preview: ImportPreview,
  actions: readonly ImportConflictDecision[],
  action: ImportConflictDecision,
): ImportConflictDecision[] {
  return preview.sessions.map((session, index) => {
    if (!session.conflicts || !session.valid) return actions[index] ?? (session.valid ? "create" : "skip");
    if (action === "replace" && !session.existingId) return "skip";
    return action;
  });
}

export function summarizeImportPreview(preview: ImportPreview): {
  total: number;
  conflicts: number;
  invalid: number;
  creatable: number;
} {
  return {
    total: preview.sessions.length,
    conflicts: preview.sessions.filter(session => session.conflicts).length,
    invalid: preview.sessions.filter(session => !session.valid).length,
    creatable: preview.sessions.filter(session => session.valid).length,
  };
}

export function selectedFolderExportScope(folderId: string | null): ExportScope | null {
  return folderId ? { kind: "folder", folderId } : null;
}
