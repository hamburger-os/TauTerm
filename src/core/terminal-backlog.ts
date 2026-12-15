/**
 * Pure helpers for the terminal output backlog and the write-pipeline health budget.
 *
 * The renderer flushes received bytes with `requestAnimationFrame`. While the window is hidden
 * (minimised, occluded, sleeping) rAF does not run but `session-data` events keep arriving, so
 * the backlog has to be bounded and the flush has to survive a large catch-up without the stall
 * watchdog mistaking "still parsing" for "dead".
 */

/** Upper bound for received-but-unpresented terminal output per session. */
export const MAX_PENDING_TEXT_BYTES = 8 * 1024 * 1024;

/** Largest piece handed to `terminal.write` in one go. */
export const MAX_FLUSH_SLICE_BYTES = 256 * 1024;

/** Base grace period for a pipeline that has made no progress. */
export const PIPELINE_STALL_BASE_MS = 5_000;

/**
 * Conservative lower bound for xterm parsing throughput (UTF-16 code units / byte length per ms).
 * Used only to lengthen the allowance for a large backlog.
 */
export const PIPELINE_MIN_PARSE_BYTES_PER_MS = 256;

/** Margin on top of the throughput-derived allowance for slow machines. */
export const PIPELINE_STALL_SAFETY = 3;

/** UTF-8 byte length of decoded terminal text (lone surrogates count as U+FFFD, like TextEncoder). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Visible marker inserted into the stream when backlog had to be dropped. */
export function backlogMarker(dropped: number): string {
  return `\r\n[TauTerm] output backlog exceeded; dropped ${dropped} bytes\r\n`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Split a decoded text payload into bounded slices without breaking a UTF-16 surrogate pair.
 * Concatenating the result reproduces the input exactly.
 */
export function chunkTextForFlush(text: string, sliceChars = MAX_FLUSH_SLICE_BYTES): string[] {
  if (!Number.isInteger(sliceChars) || sliceChars < 2) {
    throw new RangeError("sliceChars must be an integer >= 2");
  }
  const slices: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + sliceChars, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
      end += 1;
    }
    slices.push(text.slice(offset, end));
    offset = end;
  }
  return slices;
}

/** Split a byte payload into bounded views over the same buffer (no copies). */
export function chunkBytesForFlush(bytes: Uint8Array, sliceBytes = MAX_FLUSH_SLICE_BYTES): Uint8Array[] {
  if (!Number.isInteger(sliceBytes) || sliceBytes <= 0) {
    throw new RangeError("sliceBytes must be a positive integer");
  }
  const slices: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += sliceBytes) {
    slices.push(bytes.subarray(offset, offset + sliceBytes));
  }
  return slices;
}

/** How long the pipeline may go without progress given the bytes still queued in xterm. */
export function pipelineStallBudgetMs(queuedBytes: number, baseMs = PIPELINE_STALL_BASE_MS): number {
  const queued = Number.isFinite(queuedBytes) && queuedBytes > 0 ? queuedBytes : 0;
  return Math.max(baseMs, (queued / PIPELINE_MIN_PARSE_BYTES_PER_MS) * PIPELINE_STALL_SAFETY);
}

/**
 * Frozen no-progress allowance for one stall episode.
 *
 * The allowance is fixed when the episode starts or when progress is observed, from the backlog
 * still queued at that instant. Recomputing it from the *current* queue on every check lets new
 * arrivals extend the deadline for a parser that has already died — at sustained input above the
 * conservative parse rate the watchdog would never fire. New bytes arriving after a progress
 * event are counted at the next progress event, not before.
 */
export interface PipelineStallWatch {
  readonly lastProgressAt: number;
  readonly budgetMs: number;
}

/** Start a no-progress episode (queue was empty, or the surface was rebuilt). */
export function beginStallWatch(now: number): PipelineStallWatch {
  return { lastProgressAt: now, budgetMs: PIPELINE_STALL_BASE_MS };
}

/** xterm reported parsing progress; the remaining queued bytes set the next allowance. */
export function noteStallProgress(now: number, queuedBytes: number): PipelineStallWatch {
  return { lastProgressAt: now, budgetMs: pipelineStallBudgetMs(queuedBytes) };
}

export function stallExpired(watch: PipelineStallWatch, now: number): boolean {
  return now - watch.lastProgressAt >= watch.budgetMs;
}
