import { invoke } from "@tauri-apps/api/core";
import { toAppError } from "../../../utils/appError";
import type {
  JournaldErrorPayload,
  JournaldFilter,
  JournaldQueryResponse,
} from "../types";

function escapePcreLiteral(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function keywordForBackend(filter: JournaldFilter): string | null {
  const keyword = filter.keyword?.trim();
  if (!keyword) return null;
  return (filter.searchMode ?? "literal") === "regex"
    ? keyword
    : escapePcreLiteral(keyword);
}

/**
 * Normalize a journald failure into the shared AppError envelope.
 *
 * Classification is owned by the backend: commands and the `journald:error` /
 * `journald:export-error` event `error` fields carry `{ code, params?, detail }`. Unknown shapes
 * fall back to `unknown` (the generic localized sentence) instead of matching message text.
 */
export function normalizeJournaldError(error: unknown): JournaldErrorPayload {
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as unknown;
      if (typeof parsed === "object" && parsed !== null && "code" in parsed) {
        return toAppError(parsed);
      }
    } catch {
      // Not a serialized envelope: fall through to the generic unknown sentence.
    }
  }
  return toAppError(error);
}

export async function startJournalStream(
  sessionId: string,
  runtimeId: string,
  filter: JournaldFilter,
): Promise<void> {
  await invoke<void>("start_journald_stream", {
    request: {
      sessionId,
      runtimeId,
      level: filter.level ?? null,
      keyword: keywordForBackend(filter),
      unit: filter.unit?.trim() || null,
      kernelOnly: filter.kernelOnly ?? false,
    },
  });
}

export async function stopJournalStream(sessionId: string, runtimeId: string): Promise<void> {
  await invoke<void>("stop_journald_stream", { sessionId, runtimeId });
}

export async function queryJournalHistory(
  sessionId: string,
  runtimeId: string,
  filter: JournaldFilter,
  cursor: string | null,
  limit = 100,
): Promise<JournaldQueryResponse> {
  const response = await invoke<JournaldQueryResponse>("journald_query_cmd", {
    request: {
      sessionId,
      runtimeId,
      level: filter.level ?? null,
      keyword: keywordForBackend(filter),
      unit: filter.unit?.trim() || null,
      kernelOnly: filter.kernelOnly ?? false,
      since: filter.since ?? null,
      until: filter.until ?? null,
      cursor,
      limit,
    },
  });
  // The data source emits next_cursor only when a look-ahead record proves
  // another page exists. This is stricter than a len>=limit heuristic.
  return { ...response, has_more: response.next_cursor !== null };
}

export async function startJournalExport(
  sessionId: string,
  runtimeId: string,
  filePath: string,
  filter: JournaldFilter,
): Promise<void> {
  await invoke<void>("start_journald_export", {
    request: {
      sessionId,
      runtimeId,
      filePath,
      level: filter.level ?? null,
      keyword: keywordForBackend(filter),
      unit: filter.unit?.trim() || null,
      kernelOnly: filter.kernelOnly ?? false,
      since: filter.since ?? null,
      until: filter.until ?? null,
    },
  });
}

export async function cancelJournalExport(sessionId: string, runtimeId: string): Promise<void> {
  await invoke<void>("stop_journald_export", { sessionId, runtimeId });
}
