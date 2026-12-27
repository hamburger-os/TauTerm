import { invoke } from "@tauri-apps/api/core";
import { formatAppError } from "../../utils/appError";
import { frontendError } from "../../utils/localError";

export const ASSET_KEYS = {
  commandSets: "assets.v2.command_sets",
  autoReplyConfigs: "assets.v2.auto_reply_configs",
  scripts: "assets.v2.scripts",
  basicHistory: "assets.v2.basic_send_history",
  highlightProfiles: "assets.v2.highlight_profiles",
  highlightSessionOverrides: "assets.v2.highlight_session_overrides",
  extractorProfiles: "assets.v2.extractor_profiles",
} as const;

export const ASSET_PERSISTENCE_ERROR_EVENT = "tauterm-asset-persistence-error";

export interface AssetPersistenceErrorDetail {
  key: string;
  operation: "load" | "save";
  error: string;
}

type AssetListener = (value: unknown | null) => void;

const cache = new Map<string, unknown | null>();
const loadPromises = new Map<string, Promise<unknown | null>>();
const writeQueues = new Map<string, Promise<void>>();
const listeners = new Map<string, Set<AssetListener>>();

let lastErrorNoticeAt = 0;

function notify(key: string, value: unknown | null) {
  listeners.get(key)?.forEach(listener => listener(value));
}

function reportPersistenceError(
  key: string,
  operation: AssetPersistenceErrorDetail["operation"],
  error: unknown,
) {
  const detail: AssetPersistenceErrorDetail = {
    key,
    operation,
    error: formatAppError(error),
  };
  console.error(`Engineering asset storage failed (${operation} · ${key}):`, error);

  // One disk/backend failure can affect several asset keys at once. Keep it visible without
  // multiplying identical toasts from every write in the same failure burst.
  const now = Date.now();
  if (now - lastErrorNoticeAt >= 2000) {
    lastErrorNoticeAt = now;
    window.dispatchEvent(
      new CustomEvent<AssetPersistenceErrorDetail>(ASSET_PERSISTENCE_ERROR_EVENT, { detail }),
    );
  }
}

function enqueueWrite(key: string, operation: () => Promise<boolean>): Promise<boolean> {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const result = previous
    .catch(() => {
      // A prior write already reported its own failure; later user edits must still be retriable.
    })
    .then(operation)
    .catch(error => {
      console.error(`Unexpected engineering asset write failure for ${key}:`, error);
      return false;
    });
  const tail = result.then(() => undefined);

  writeQueues.set(key, tail);
  void tail.finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  return result;
}

export function loadAsset<T>(key: string): Promise<T | null> {
  if (cache.has(key)) {
    return Promise.resolve(cache.get(key) as T | null);
  }

  const pending = loadPromises.get(key);
  if (pending) {
    return pending as Promise<T | null>;
  }

  const load = invoke<T | null>("get_config", { key })
    .then(value => {
      cache.set(key, value);
      return value;
    })
    .catch(error => {
      reportPersistenceError(key, "load", error);
      throw error;
    })
    .finally(() => {
      loadPromises.delete(key);
    });

  loadPromises.set(key, load as Promise<unknown | null>);
  return load;
}

function writeAsset(key: string, change: (previous: unknown | null) => unknown): Promise<boolean> {
  return enqueueWrite(key, async () => {
    try {
      const value = change(await loadAsset(key));
      await invoke("set_config", { key, value });
      cache.set(key, value);
      notify(key, value);
      return true;
    } catch (error) {
      reportPersistenceError(key, "save", error);
      return false;
    }
  });
}

/** Rebase edits to separate IDs and reject a concurrent edit to the same snapshot. */
export function saveAssetChanges<T extends { id: string }>(
  key: string, base: readonly T[], updated: readonly T[],
): Promise<boolean> {
  const changes = new Map<string, { before?: T; after?: T }>();
  const replacements = new Map(updated.map(item => [item.id, item]));
  for (const before of base) {
    const after = replacements.get(before.id);
    if (before !== after) changes.set(before.id, { before, after });
    replacements.delete(before.id);
  }
  for (const after of replacements.values()) changes.set(after.id, { after });
  if (!changes.size) return Promise.resolve(true);

  return writeAsset(key, value => {
    const latest = new Map(((value ?? []) as T[]).map(item => [item.id, item]));
    for (const [id, { before, after }] of changes) {
      if (latest.get(id) !== before) throw frontendError("ui_asset_conflict");
      if (after) latest.set(id, after);
      else latest.delete(id);
    }
    return Array.from(latest.values());
  });
}

export function replaceAsset<T>(key: string, nextValue: T): Promise<boolean> {
  return writeAsset(key, () => nextValue);
}

/**
 * Atomically read-modify-write a global engineering asset inside its serialized
 * write queue so concurrent or pre-hydration updates never clobber prior disk state.
 */
export function updateAsset<T>(
  key: string,
  change: (previous: T | null) => T,
): Promise<boolean> {
  return writeAsset(key, previous => change(previous as T | null));
}

export function subscribeAsset<T>(
  key: string,
  listener: (value: T | null) => void,
): () => void {
  let bucket = listeners.get(key);
  if (!bucket) {
    bucket = new Set();
    listeners.set(key, bucket);
  }
  const wrapped: AssetListener = value => listener(value as T | null);
  bucket.add(wrapped);

  return () => {
    const current = listeners.get(key);
    current?.delete(wrapped);
    if (current?.size === 0) {
      listeners.delete(key);
    }
  };
}
