import type { BatchUpdatePatch } from "./session-library.ts";
import { libraryNameKey, normalizeTagName } from "./session-library.ts";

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
    const name = normalizeTagName(raw);
    if (!name) continue;
    const key = libraryNameKey(name);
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
    const removeKeys = new Set(remove.map(name => libraryNameKey(name)));
    const effectiveAdd = add.filter(name => !removeKeys.has(libraryNameKey(name)));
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

/* -------------------------------------------------------------------------- */
/* Batch tag editing: tri-state membership + one patch for one transaction     */
/* -------------------------------------------------------------------------- */

/** Membership of one tag across the selected assets. */
export type LibraryTagTriState = "all" | "some" | "none";

export interface LibraryTagEditResult {
  /** Name-based tag patch for `service.batchUpdate(ids, patch)`. */
  readonly patch: BatchUpdatePatch;
  /** Final tag names for assets whose set changed (used by the single-asset editor). */
  readonly tagNamesByAsset: Record<string, string[]>;
}

function normalizeTagDisplayName(raw: string): string {
  return normalizeTagName(raw);
}

function tagNameKey(raw: string): string {
  return libraryNameKey(raw);
}

function tagKeySet(tagNames: readonly string[] | undefined): Set<string> {
  const keys = new Set<string>();
  for (const raw of tagNames ?? []) {
    const name = normalizeTagDisplayName(raw);
    if (name) keys.add(tagNameKey(name));
  }
  return keys;
}

/**
 * Compute the tri-state of every tag that appears on at least one selected
 * asset: "all" when every selected asset has it, "some" when only a subset has
 * it, "none" for tags not present on any selected asset (absent from the map).
 */
export function computeLibraryTagStates(
  assetIds: readonly string[],
  tagNamesByAsset: Readonly<Record<string, readonly string[]>>,
): Record<string, LibraryTagTriState> {
  const totals = new Map<string, { name: string; count: number }>();
  for (const assetId of assetIds) {
    const seen = new Set<string>();
    for (const raw of tagNamesByAsset[assetId] ?? []) {
      const name = normalizeTagDisplayName(raw);
      if (!name) continue;
      const key = tagNameKey(name);
      if (seen.has(key)) continue;
      seen.add(key);
      const existing = totals.get(key);
      if (existing) existing.count += 1;
      else totals.set(key, { name, count: 1 });
    }
  }
  const states: Record<string, LibraryTagTriState> = {};
  for (const { name, count } of totals.values()) {
    states[name] = count === assetIds.length ? "all" : "some";
  }
  return states;
}

/**
 * Turn per-tag desired states into additive/removal tag names. "all" adds a tag
 * to every selected asset missing it; "none" removes it from every selected
 * asset having it; "some" leaves a mixed tag untouched. Adds and removes are
 * disjoint and normalized/deduped by tag-name key.
 */
export function computeLibraryTagPatch(
  assetIds: readonly string[],
  tagNamesByAsset: Readonly<Record<string, readonly string[]>>,
  desiredStates: Readonly<Record<string, LibraryTagTriState>>,
): BatchUpdatePatch {
  if (assetIds.length === 0) return {};
  const membership = assetIds.map(assetId => tagKeySet(tagNamesByAsset[assetId]));
  const additions = new Map<string, string>();
  const removals = new Map<string, string>();
  for (const [rawName, state] of Object.entries(desiredStates)) {
    const name = normalizeTagDisplayName(rawName);
    if (!name) continue;
    const key = tagNameKey(name);
    if (state === "all") {
      if (membership.some(keys => !keys.has(key))) additions.set(key, name);
    } else if (state === "none") {
      if (membership.some(keys => keys.has(key))) removals.set(key, name);
    }
  }
  const addTags: string[] = [];
  for (const [key, name] of additions) {
    if (!removals.has(key)) addTags.push(name);
  }
  const removeTags = [...removals.values()];
  const patch: BatchUpdatePatch = {};
  if (addTags.length > 0) patch.addTags = addTags;
  if (removeTags.length > 0) patch.removeTags = removeTags;
  return patch;
}

/**
 * Build both the batch patch and the final per-asset tag names from one set of
 * desired states. The UI uses the patch for multi-asset edits (one library
 * transaction) and the name lists for the single-asset `setTags` command.
 */
export function buildLibraryTagEditResult(
  assetIds: readonly string[],
  tagNamesByAsset: Readonly<Record<string, readonly string[]>>,
  desiredStates: Readonly<Record<string, LibraryTagTriState>>,
): LibraryTagEditResult {
  const patch = computeLibraryTagPatch(assetIds, tagNamesByAsset, desiredStates);
  const addKeys = new Map((patch.addTags ?? []).map(name => [tagNameKey(name), name]));
  const removeKeys = new Set((patch.removeTags ?? []).map(tagNameKey));
  const tagNamesByAssetResult: Record<string, string[]> = {};
  for (const assetId of assetIds) {
    const current = tagNamesByAsset[assetId] ?? [];
    const next: string[] = [];
    const nextKeys = new Set<string>();
    for (const rawName of current) {
      const name = normalizeTagDisplayName(rawName);
      if (!name) continue;
      const key = tagNameKey(name);
      if (removeKeys.has(key) || nextKeys.has(key)) continue;
      nextKeys.add(key);
      next.push(name);
    }
    for (const [key, name] of addKeys) {
      if (nextKeys.has(key)) continue;
      nextKeys.add(key);
      next.push(name);
    }
    const currentKeys = tagKeySet(current);
    const changed = currentKeys.size !== nextKeys.size
      || [...nextKeys].some(key => !currentKeys.has(key));
    if (changed) tagNamesByAssetResult[assetId] = next;
  }
  return { patch, tagNamesByAsset: tagNamesByAssetResult };
}
