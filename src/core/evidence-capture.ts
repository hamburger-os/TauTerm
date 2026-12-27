/**
 * Pure domain helpers for Evidence Session Capture & Read-Only Replay.
 *
 * Kept framework- and Tauri-free so both the React replay UI and Node contract
 * tests exercise the exact same formatting, decoding, timeline stepping and
 * protocol-inspector handoff rules.
 */

export type ReplayEventKind = "rx" | "tx" | "gap" | "marker" | "control" | "end";

export const REPLAY_FILTER_KINDS: readonly ReplayEventKind[] = [
  "rx",
  "tx",
  "gap",
  "marker",
  "control",
];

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

/** Render a compact single-line printable preview of raw frame bytes. */
export function bytesToTextPreview(bytes: Uint8Array, maxChars = 120): string {
  if (bytes.length === 0) return "";
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    text = Array.from(bytes, b => String.fromCharCode(b)).join("");
  }
  let out = "";
  for (let i = 0; i < text.length && out.length < maxChars; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13) out += "\\r";
    else if (code === 10) out += "\\n";
    else if (code === 9) out += "\\t";
    else if (code < 32 || code === 127) out += "·";
    else out += text[i];
  }
  if (text.length > maxChars) out += "…";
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
