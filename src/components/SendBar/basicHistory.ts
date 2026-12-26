import type { BasicSendHistoryEntry, CommandItem, NewlineMode, SendMode } from "./types.ts";

export const MAX_BASIC_HISTORY = 50;

const VALID_SEND_MODES: ReadonlySet<string> = new Set(["text", "hex"]);
const VALID_NEWLINE_MODES: ReadonlySet<string> = new Set(["crlf", "lf", "cr", "none"]);

export function normalizeBasicHistory(raw: unknown): BasicSendHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: BasicSendHistoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.text !== "string" || record.text.length === 0) continue;
    const sendMode: SendMode = VALID_SEND_MODES.has(String(record.sendMode))
      ? (record.sendMode as SendMode)
      : "text";
    const newlineMode: NewlineMode = VALID_NEWLINE_MODES.has(String(record.newlineMode))
      ? (record.newlineMode as NewlineMode)
      : "crlf";
    const key = `${sendMode}\0${newlineMode}\0${record.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      text: record.text,
      sendMode,
      newlineMode,
      updatedAt: typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : 0,
    });
    if (result.length >= MAX_BASIC_HISTORY) break;
  }
  return result;
}

export function pushBasicHistory(
  current: readonly BasicSendHistoryEntry[],
  entry: Omit<BasicSendHistoryEntry, "updatedAt"> & { updatedAt?: number },
): BasicSendHistoryEntry[] {
  if (!entry.text) return [...current];
  const nextEntry: BasicSendHistoryEntry = {
    text: entry.text,
    sendMode: entry.sendMode,
    newlineMode: entry.newlineMode,
    updatedAt: entry.updatedAt ?? Date.now(),
  };
  const filtered = current.filter(
    item =>
      !(item.text === nextEntry.text
        && item.sendMode === nextEntry.sendMode
        && item.newlineMode === nextEntry.newlineMode),
  );
  return [nextEntry, ...filtered].slice(0, MAX_BASIC_HISTORY);
}

export function createCommandItemFromHistory(
  entry: BasicSendHistoryEntry,
  id: string,
): CommandItem {
  return {
    id,
    command: entry.text,
    format: entry.sendMode,
    newline: entry.newlineMode,
    note: "",
    delay: 0,
  };
}
