/**
 * Pure domain helpers for Evidence Session Capture & Read-Only Replay.
 *
 * Kept framework- and Tauri-free so both the React replay UI and Node contract
 * tests exercise the exact same formatting, decoding, timeline stepping and
 * protocol-inspector handoff rules.
 */

import type { ReplayIntegrity } from "./generated/ReplayIntegrity";

export type ReplayEventKind = "rx" | "tx" | "gap" | "marker" | "control" | "end";

export const REPLAY_FILTER_KINDS: readonly ReplayEventKind[] = [
  "rx",
  "tx",
  "gap",
  "marker",
  "control",
  "end",
];

/**
 * Translate the selected filter chips into the backend `kinds` argument.
 * `null` means "no kind restriction"; a subset must still carry `end` explicitly.
 */
export function resolveReplayKindFilter(
  selected: ReadonlySet<ReplayEventKind>,
): ReplayEventKind[] | null {
  const active = REPLAY_FILTER_KINDS.filter(kind => selected.has(kind));
  return active.length === REPLAY_FILTER_KINDS.length ? null : [...active];
}

/**
 * Explicit replay integrity helpers. An archive is only "complete" when the writer proved a clean,
 * explicit End; live snapshots, End-less archives and corrupt stops must stay visibly flagged.
 */
export function isReplayIntegrityComplete(integrity: ReplayIntegrity): boolean {
  return integrity === "clean_ended";
}

/** True whenever the replay UI must warn that the archive is not a lossless complete capture. */
export function replayIntegrityNeedsWarning(integrity: ReplayIntegrity): boolean {
  return !isReplayIntegrityComplete(integrity);
}

/**
 * Resolve which RX channel offline signal extraction should target.
 *
 * Multi-channel archives default to the first channel in archive order and always pass an explicit
 * name so the backend never silently merges logical streams. Single-channel archives pass their sole
 * channel name; channel-less archives return `null` (all RX data belongs to one unnamed stream).
 */
export function resolveReplayRxChannel(
  rxChannels: readonly string[],
  selected: string | null | undefined,
): string | null {
  if (rxChannels.length === 0) return null;
  if (selected && rxChannels.includes(selected)) return selected;
  return rxChannels[0] ?? null;
}

/** The channel selector is only rendered when more than one RX channel exists. */
export function needsReplayRxChannelSelector(rxChannels: readonly string[]): boolean {
  return rxChannels.length > 1;
}

export interface CaptureLifecycleStatus {
  captureId: string;
  sessionId: string;
  active: boolean;
}

/**
 * Apply a `started` event (or the start command response) to the active capture map.
 *
 * A capture that already stopped must never be resurrected: when `stopped` arrives before the
 * `start` invoke resolves, its id is in `finishedCaptureIds` and the stale "active" status is
 * ignored. `active === false` statuses are not active captures either.
 */
export function applyCaptureStarted<T extends CaptureLifecycleStatus>(
  active: Record<string, T>,
  finishedCaptureIds: ReadonlySet<string>,
  status: T,
): Record<string, T> {
  if (!status.active || finishedCaptureIds.has(status.captureId)) return active;
  return { ...active, [status.sessionId]: status };
}

/** Remove an active capture only when `stopped` is for the same capture generation. */
export function applyCaptureStopped<T extends CaptureLifecycleStatus>(
  active: Record<string, T>,
  status: T,
): Record<string, T> {
  const current = active[status.sessionId];
  if (!current || current.captureId !== status.captureId) return active;
  const next = { ...active };
  delete next[status.sessionId];
  return next;
}

/**
 * Merge a live-status poll into the active map without resurrecting stopped captures or dropping a
 * capture whose `started` event arrived after the poll snapshot was taken.
 */
export function applyCapturePoll<T extends CaptureLifecycleStatus>(
  active: Record<string, T>,
  finishedCaptureIds: ReadonlySet<string>,
  polled: readonly T[],
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const status of polled) {
    if (!status.active || finishedCaptureIds.has(status.captureId)) continue;
    next[status.sessionId] = status;
  }
  for (const status of Object.values(active)) {
    if (finishedCaptureIds.has(status.captureId)) continue;
    if (!next[status.sessionId]) next[status.sessionId] = status;
  }
  return next;
}

/**
 * Remember recently finished capture ids (bounded, insertion-ordered) so late `started` events and
 * stale status polls cannot bring a finished capture back as active.
 */
export function rememberFinishedCapture(
  finishedCaptureIds: ReadonlySet<string>,
  captureId: string,
  limit = 32,
): Set<string> {
  const next = new Set(finishedCaptureIds);
  next.delete(captureId);
  next.add(captureId);
  const maxEntries = Math.max(1, Math.floor(limit));
  while (next.size > maxEntries) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

export type ReplaySpeed = 0.5 | 1 | 2 | 5 | "instant";

export const REPLAY_SPEED_OPTIONS: readonly ReplaySpeed[] = [0.5, 1, 2, 5, "instant"];

/** Maximum wall-clock delay between two consecutive replayed events during playback. */
export const MAX_REPLAY_STEP_DELAY_MS = 1500;

export interface ReplayEventLike {
  seq: number;
  kind: string;
  wallNs: number;
  monoNs: number;
  payloadB64?: string | null;
  channel?: string | null;
  peer?: string | null;
  droppedEvents?: number | null;
  droppedBytes?: number | null;
  reason?: string | null;
  source?: string | null;
  label?: string | null;
  ruleId?: string | null;
  operation?: string | null;
  payload?: unknown;
}

/** Format a nanosecond offset relative to capture start as a readable `+...` timestamp. */
export function formatRelativeOffsetNs(deltaNs: number): string {
  if (!Number.isFinite(deltaNs) || deltaNs <= 0) return "+0.000s";
  const totalMs = deltaNs / 1_000_000;
  if (totalMs < 60_000) {
    return `+${(totalMs / 1000).toFixed(3)}s`;
  }
  const minutes = Math.floor(totalMs / 60_000);
  const seconds = (totalMs % 60_000) / 1000;
  return `+${minutes}m ${seconds.toFixed(1).padStart(4, "0")}s`;
}

/** Format a byte count with compact engineering units. */
export function formatCaptureBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Decode standard Base64 into bytes without throwing on malformed input. When `maxBytes` is
 * supplied only the required Base64 prefix is decoded, so large replay rows never materialize a
 * full payload just to show a short preview.
 */
export function decodeBase64Bytes(b64: string, maxBytes?: number): Uint8Array {
  if (!b64) return new Uint8Array(0);
  try {
    const limit = maxBytes !== undefined && Number.isFinite(maxBytes)
      ? Math.max(0, Math.floor(maxBytes))
      : null;
    const input = limit === null || limit === 0
      ? b64
      : b64.slice(0, Math.ceil(limit / 3) * 4);
    const binary = atob(input);
    const length = limit === null ? binary.length : Math.min(binary.length, limit);
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** Format bytes as uppercase space-separated hexadecimal pairs. */
export function bytesToHexPreview(bytes: Uint8Array, maxBytes = 64): string {
  if (bytes.length === 0) return "";
  const limit = Math.min(bytes.length, Math.max(1, maxBytes));
  const parts: string[] = [];
  for (let i = 0; i < limit; i += 1) {
    parts.push(bytes[i].toString(16).toUpperCase().padStart(2, "0"));
  }
  return bytes.length > limit ? `${parts.join(" ")} …` : parts.join(" ");
}

/**
 * Render a compact single-line printable preview of raw frame bytes.
 *
 * `sourceTruncated` tells the preview that the caller decoded only a prefix of the payload, so
 * it can add the ellipsis even when the decoded multi-byte prefix contains fewer characters than
 * `maxChars`. A partial trailing UTF-8 sequence at that prefix boundary is dropped instead of
 * being rendered as a replacement character; invalid bytes elsewhere keep the lossy fallback.
 */
export function bytesToTextPreview(bytes: Uint8Array, maxChars = 120, sourceTruncated = false): string {
  if (bytes.length === 0) return "";
  let text = "";
  let decoded = false;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    if (!sourceTruncated) {
      text = decoder.decode(bytes);
      decoded = true;
    } else {
      for (let trim = 0; trim <= Math.min(3, bytes.length); trim += 1) {
        try {
          text = decoder.decode(bytes.subarray(0, bytes.length - trim));
          decoded = true;
          break;
        } catch {
          // The prefix may end inside a multi-byte UTF-8 sequence; retry without those bytes.
        }
      }
    }
  } catch {
    // Invalid UTF-8 falls back to the lossy decoder below.
  }
  if (!decoded) text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  let out = "";
  for (let i = 0; i < text.length && out.length < maxChars; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13) out += "\\r";
    else if (code === 10) out += "\\n";
    else if (code === 9) out += "\\t";
    else if (code < 32 || code === 127) out += "·";
    else out += text[i];
  }
  if (sourceTruncated || text.length > maxChars) out += "…";
  return out;
}

/** Compute bounded timer delay in milliseconds between two monotonic timestamps. */
export function computePlaybackDelayMs(
  prevMonoNs: number,
  nextMonoNs: number,
  speed: ReplaySpeed,
): number {
  if (speed === "instant") return 0;
  if (!Number.isFinite(prevMonoNs) || !Number.isFinite(nextMonoNs) || nextMonoNs <= prevMonoNs) {
    return 0;
  }
  const scaledMs = (nextMonoNs - prevMonoNs) / 1_000_000 / speed;
  if (!Number.isFinite(scaledMs) || scaledMs <= 0) return 0;
  return Math.min(MAX_REPLAY_STEP_DELAY_MS, Math.round(scaledMs));
}

/** Clamp a 0-based cursor index into `[-1, total - 1]`. `-1` means before the first event. */
export function clampReplayCursor(index: number, total: number): number {
  if (total <= 0) return -1;
  if (!Number.isFinite(index)) return -1;
  return Math.max(-1, Math.min(total - 1, Math.floor(index)));
}

export type ReplayCursorPlacement =
  | { kind: "start" }
  | { kind: "end" }
  | { kind: "first" }
  | { kind: "index"; index: number }
  | { kind: "seq"; seq: number };

/** Resolve a pending cursor placement against the events of the window that just loaded. */
export function resolveReplayCursorPlacement(
  placement: ReplayCursorPlacement,
  events: readonly ReplayEventLike[],
): number {
  if (placement.kind === "start") return -1;
  if (events.length === 0) return -1;
  if (placement.kind === "end") return events.length - 1;
  if (placement.kind === "first") return 0;
  if (placement.kind === "index") {
    return Math.min(Math.max(placement.index, 0), events.length - 1);
  }
  return events.findIndex(item => item.seq === placement.seq);
}

/** Offset of the next unloaded window, derived from the currently loaded window. */
export function nextReplayWindowOffset(
  loadedOffset: number,
  loadedCount: number,
  totalEvents: number,
): number | null {
  if (!Number.isFinite(loadedOffset) || !Number.isFinite(loadedCount)) return null;
  if (loadedOffset < 0 || loadedCount <= 0) return null;
  const next = loadedOffset + loadedCount;
  return next < totalEvents ? next : null;
}

/** Offset of the previous paged window when stepping backwards through an archive. */
export function previousReplayWindowOffset(loadedOffset: number, windowSize: number): number {
  if (!Number.isFinite(loadedOffset) || !Number.isFinite(windowSize)) return 0;
  return Math.max(0, loadedOffset - Math.max(1, windowSize));
}

/**
 * Initial paged-window offset to load for a seq jump, clamped to the archive's last window.
 * Skipped corrupt lines and size-limit truncation leave gaps in seq numbering, so a 1-based
 * estimate can overshoot `totalEvents` (for example an END record with seq = totalEvents + 1).
 * The clamped offset is always a loadable page; the loader still resolves the exact index with
 * `locateReplayEventIndex` once the page arrives.
 */
export function replayWindowOffsetForSeq(
  seq: number,
  windowSize: number,
  totalEvents: number,
): number {
  if (!Number.isFinite(totalEvents) || totalEvents <= 0) return 0;
  if (!Number.isFinite(windowSize) || windowSize <= 0) return 0;
  const size = Math.max(1, Math.floor(windowSize));
  const lastOffset = Math.floor((Math.ceil(totalEvents) - 1) / size) * size;
  if (!Number.isFinite(seq) || seq <= 1) return 0;
  const estimate = Math.floor((seq - 1) / size) * size;
  return Math.min(Math.max(0, estimate), lastOffset);
}

/**
 * Find the exact zero-based index of `targetSeq` using ordered sequence reads.
 * Sequence numbers strictly increase in archive order, so a binary search resolves
 * jumps precisely even when skipped corrupt lines left gaps in the numbering.
 */
export async function locateReplayEventIndex(
  totalEvents: number,
  targetSeq: number,
  readSeqAt: (index: number) => Promise<number | null>,
): Promise<number> {
  let low = 0;
  let high = Math.max(-1, Math.floor(totalEvents) - 1);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const seq = await readSeqAt(mid);
    if (seq === null) return -1;
    if (seq === targetSeq) return mid;
    if (seq < targetSeq) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
}

/**
 * Collect ordered byte payloads for events in `(fromExclusive, toInclusive]`.
 * Pass `fromExclusive = -1` to rebuild from the start of the loaded window.
 */
export function collectReplayChunksRange(
  events: readonly ReplayEventLike[],
  fromExclusive: number,
  toInclusive: number,
  includeTx: boolean,
): Uint8Array[] {
  const start = Math.max(0, fromExclusive + 1);
  const end = Math.min(events.length - 1, toInclusive);
  if (start > end) return [];
  const chunks: Uint8Array[] = [];
  for (let i = start; i <= end; i += 1) {
    const event = events[i];
    if (event.kind !== "rx" && !(includeTx && event.kind === "tx")) continue;
    if (!event.payloadB64) continue;
    const bytes = decodeBase64Bytes(event.payloadB64);
    if (bytes.length > 0) chunks.push(bytes);
  }
  return chunks;
}

export interface ReplayTerminalPage {
  /** Global event index of the first event in this page. */
  offset: number;
  events: readonly ReplayEventLike[];
}

/**
 * Collect ordered byte payloads for a global range `(fromExclusive, toInclusive]` across the
 * loaded terminal history pages. Passing `-1` for `fromExclusive` rebuilds the history up to
 * `toInclusive`; an incremental append only decodes the newly reached tail.
 */
export function collectReplayChunksFromPages(
  pages: readonly ReplayTerminalPage[],
  fromExclusive: number,
  toInclusive: number,
  includeTx: boolean,
): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (const page of pages) {
    if (page.events.length === 0) continue;
    const pageEnd = page.offset + page.events.length - 1;
    if (pageEnd <= fromExclusive || page.offset > toInclusive) continue;
    const localFrom = Math.max(-1, fromExclusive - page.offset);
    const localTo = Math.min(page.events.length - 1, toInclusive - page.offset);
    if (localTo < 0) continue;
    chunks.push(...collectReplayChunksRange(page.events, localFrom, localTo, includeTx));
  }
  return chunks;
}

/** Limit the reconstruction cache; older events stay accessible by archive offset. */
export function appendReplayPage(pages: readonly ReplayTerminalPage[], page: ReplayTerminalPage): ReplayTerminalPage[] {
  // Four windows keep a bounded amount of context for backward steps and TX toggles.
  return [...pages.slice(-3), page];
}

export interface ReplayTerminalSyncState {
  pages: readonly ReplayTerminalPage[];
  /** Global index of the last event that belongs in the terminal; `-1` is before the first event. */
  cursor: number;
  includeTx: boolean;
}

export interface ReplayTerminalSyncPlan {
  mode: "incremental" | "rebuild";
  fromExclusive: number;
  toInclusive: number;
}

/**
 * Decide whether terminal history can continue from the last rendered cursor or needs an
 * explicit clear + rebuild. A rolling cache may drop old pages. The shared tail must still
 * cover the previous cursor and be adjacent to the new page.
 */
export function planReplayTerminalSync(input: {
  previous: ReplayTerminalSyncState | null;
  next: ReplayTerminalSyncState;
  appendedFromPages?: number | null;
  forceReset?: boolean;
}): ReplayTerminalSyncPlan {
  const { previous, next, appendedFromPages = null, forceReset = false } = input;
  if (
    !forceReset
    && previous
    && previous.includeTx === next.includeTx
    && next.cursor >= previous.cursor
  ) {
    const sameHistory = previous.pages === next.pages;
    const appendedToPrevious =
      appendedFromPages !== null
      && appendedFromPages > 0
      && appendedFromPages === previous.pages.length
      && next.pages.length >= 2
      && previous.cursor >= next.pages[0].offset - 1
      && next.pages[next.pages.length - 2] === previous.pages[appendedFromPages - 1]
      && next.pages[next.pages.length - 1].offset
        === previous.pages[appendedFromPages - 1].offset
          + previous.pages[appendedFromPages - 1].events.length;
    if (sameHistory || appendedToPrevious) {
      return { mode: "incremental", fromExclusive: previous.cursor, toInclusive: next.cursor };
    }
  }
  return { mode: "rebuild", fromExclusive: -1, toInclusive: next.cursor };
}

export type ReplayPlaybackAction = "advance-window" | "batch-end" | "wait" | "done";

/**
 * Decide how the playback loop should advance. Instant playback batches the rest of the
 * loaded window into one cursor update and jumps straight to the end of the next window.
 */
export function nextReplayPlaybackAction(input: {
  speed: ReplaySpeed;
  cursorIndex: number;
  windowLength: number;
  hasNextWindow: boolean;
}): ReplayPlaybackAction {
  const { speed, cursorIndex, windowLength, hasNextWindow } = input;
  if (windowLength <= 0) return "done";
  if (cursorIndex >= windowLength - 1) return hasNextWindow ? "advance-window" : "done";
  if (speed === "instant") return "batch-end";
  return "wait";
}

/**
 * Build an input string for Protocol Inspector (`auto` mode) from a captured frame.
 * Clean ASCII text protocols (AT / NMEA) are passed as UTF-8 text; binary frames
 * are passed as full uppercase spaced HEX.
 */
export function buildProtocolInspectPayload(event: ReplayEventLike): string | null {
  if ((event.kind !== "rx" && event.kind !== "tx") || !event.payloadB64) return null;
  const bytes = decodeBase64Bytes(event.payloadB64);
  if (bytes.length === 0) return null;

  let printableAscii = true;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    const ok = (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
    if (!ok) {
      printableAscii = false;
      break;
    }
  }
  if (printableAscii) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
    if (text.startsWith("$") || text.startsWith("AT") || text.startsWith("+") || text === "OK" || text === "ERROR") {
      return text;
    }
  }
  return bytesToHexPreview(bytes, bytes.length);
}
