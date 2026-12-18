import type { BatchUpdatePatch } from "./session-library.ts";

/** Draft for the Batch Edit dialog; every field is explicitly enabled/disabled. */
export interface BatchEditDraft {
  folderEnabled: boolean;
  folderId: string | null;
  addTagsEnabled: boolean;
  addTags: string[];
  removeTagsEnabled: boolean;
  removeTags: string[];
  favoriteEnabled: boolean;
  favoriteValue: boolean;
  transferEnabledEnabled: boolean;
  transferEnabled: boolean;
  sendBarEnabledEnabled: boolean;
  sendBarEnabled: boolean;
}

export const EMPTY_BATCH_EDIT_DRAFT: BatchEditDraft = {
  folderEnabled: false,
  folderId: null,
  addTagsEnabled: false,
  addTags: [],
  removeTagsEnabled: false,
  removeTags: [],
  favoriteEnabled: false,
  favoriteValue: true,
  transferEnabledEnabled: false,
  transferEnabled: true,
  sendBarEnabledEnabled: false,
  sendBarEnabled: true,
};

export function normalizeTagInput(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const name = raw.trim().replace(/\s+/g, " ");
    if (!name) continue;
    const key = name.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

/** Build the wire patch from checked fields only (D40: absent fields are never written). */
export function buildBatchUpdatePatch(draft: BatchEditDraft): BatchUpdatePatch {
  const patch: BatchUpdatePatch = {};
  if (draft.folderEnabled) patch.folderId = draft.folderId;
  if (draft.favoriteEnabled) patch.favorite = draft.favoriteValue;
  if (draft.addTagsEnabled || draft.removeTagsEnabled) {
    const add = draft.addTagsEnabled ? normalizeTagInput(draft.addTags) : [];
    const remove = draft.removeTagsEnabled ? normalizeTagInput(draft.removeTags) : [];
    const removeKeys = new Set(remove.map(name => name.toLocaleLowerCase()));
    const effectiveAdd = add.filter(name => !removeKeys.has(name.toLocaleLowerCase()));
    if (effectiveAdd.length > 0) patch.addTags = effectiveAdd;
    if (remove.length > 0) patch.removeTags = remove;
  }
  if (draft.transferEnabledEnabled) patch.transferEnabled = draft.transferEnabled;
  if (draft.sendBarEnabledEnabled) patch.sendBarEnabled = draft.sendBarEnabled;
  return patch;
}

export function hasBatchPatch(patch: BatchUpdatePatch): boolean {
  return Object.keys(patch).length > 0;
}

/** Configuration options participate in asset revision optimistic checks. */
export function batchPatchChangesConfig(patch: BatchUpdatePatch): boolean {
  return patch.transferEnabled !== undefined || patch.sendBarEnabled !== undefined;
}

export function buildBatchExpectedRevisions(
  ids: readonly string[],
  summaries: ReadonlyMap<string, { revision: number }> | readonly { id: string; revision: number }[],
): Record<string, number> | undefined {
  const list: { id: string; revision: number }[] = Array.isArray(summaries)
    ? summaries.map(item => ({ id: item.id, revision: item.revision }))
    : Array.from((summaries as ReadonlyMap<string, { revision: number }>).entries())
      .map(([id, item]) => ({ id, revision: item.revision }));
  const byId = new Map(list.map(item => [item.id, item.revision]));
  const result: Record<string, number> = {};
  for (const id of ids) {
    const revision = byId.get(id);
    if (typeof revision !== "number") return undefined;
    result[id] = revision;
  }
  return result;
}
