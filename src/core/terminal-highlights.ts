/**
 * Terminal Regex search compilation and lossless Highlight & Observation Trigger rules.
 *
 * All functions here are pure and protocol-agnostic so they can be verified directly
 * by Node contract tests without a browser/WebView runtime.
 */

export const MAX_TERMINAL_DECORATIONS = 500;
export const MAX_HIGHLIGHT_PATTERN_LEN = 512;
export const MAX_MATCHES_PER_LINE = 16;
export const DEFAULT_TRIGGER_COOLDOWN_MS = 1000;

/** Live search result cap; the UI reports `N+` once more matches exist. */
export const MAX_SEARCH_MATCHES = 5000;
/** Buffers above this row count debounce query scans and defer automatic full rescans. */
export const SEARCH_LARGE_BUFFER_ROWS = 20_000;
/** Minimum trailing throttle for live search refreshes while output streams. */
export const SEARCH_REFRESH_MIN_INTERVAL_MS = 120;
export const SEARCH_REFRESH_MAX_INTERVAL_MS = 1000;
/** Query-change debounce applied to large buffers so keystrokes stay responsive. */
export const SEARCH_QUERY_DEBOUNCE_MS = 150;
/** Trailing settle time before rescanning a buffer reflowed by a resize. */
export const SEARCH_RESIZE_SETTLE_MS = 150;
export const SEARCH_RESIZE_MAX_SETTLE_MS = 500;

/** Rebase row-index-keyed match state after xterm recycles scrollback rows upward. */
export function rollRowMatchKeys<T>(
  rows: ReadonlyMap<number, T>,
  roll: number,
): Map<number, T> {
  if (roll <= 0) return new Map(rows);
  const shifted = new Map<number, T>();
  for (const [row, value] of rows) {
    if (row >= roll) shifted.set(row - roll, value);
  }
  return shifted;
}

export type HighlightScope = "match" | "line";

export type HighlightColorPreset = "red" | "yellow" | "green" | "blue" | "purple";

export interface HighlightRuleActions {
  count: boolean;
  toast: boolean;
  sound: boolean;
  captureMarker: boolean;
}

export interface HighlightRule {
  id: string;
  name: string;
  enabled: boolean;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  scope: HighlightScope;
  color: HighlightColorPreset;
  actions: HighlightRuleActions;
  cooldownMs: number;
}

export interface HighlightProfile {
  id: string;
  name: string;
  builtin?: boolean;
  enabledByDefault: boolean;
  rules: HighlightRule[];
  updatedAt: number;
}

export type SessionHighlightMode = "inherit" | "custom" | "disabled";

export interface SessionHighlightOverride {
  mode: SessionHighlightMode;
  profileIds?: string[];
}

export type SearchPatternError = "pattern_too_long" | "invalid_regex";

export interface SearchCompileResult {
  regex: RegExp | null;
  error: SearchPatternError | null;
}

export interface CompiledHighlightRule {
  profileId: string;
  rule: HighlightRule;
  regex: RegExp;
}

export interface HighlightLineMatch {
  rule: HighlightRule;
  /** Match start as a UTF-16 offset in the line's translated text (not a terminal column). */
  textStart: number;
  /** Match length in UTF-16 code units of the translated text (not terminal cells). */
  textLength: number;
  matchedText: string;
}

/** Palette mapping onto high-contrast RGBA tints paired with TauTerm spectrum anchors. */
export const HIGHLIGHT_COLOR_TOKENS: Record<
  HighlightColorPreset,
  { background: string; overviewRuler: string; swatch: string }
> = {
  red: {
    background: "rgba(254, 55, 52, 0.28)",
    overviewRuler: "#FE3734",
    swatch: "#FE3734",
  },
  yellow: {
    background: "rgba(244, 186, 0, 0.26)",
    overviewRuler: "#F4BA00",
    swatch: "#F4BA00",
  },
  green: {
    background: "rgba(2, 190, 102, 0.24)",
    overviewRuler: "#02BE66",
    swatch: "#02BE66",
  },
  blue: {
    background: "rgba(11, 138, 255, 0.26)",
    overviewRuler: "#0B8AFF",
    swatch: "#0B8AFF",
  },
  purple: {
    background: "rgba(168, 85, 247, 0.26)",
    overviewRuler: "#A855F7",
    swatch: "#A855F7",
  },
};

export const BUILTIN_HIGHLIGHT_PROFILES: readonly HighlightProfile[] = [
  {
    id: "builtin-log-levels",
    name: "Log Levels (ERROR / WARN / OK)",
    builtin: true,
    enabledByDefault: false,
    updatedAt: 0,
    rules: [
      {
        id: "builtin-log-error",
        name: "ERROR / FATAL / FAIL",
        enabled: true,
        pattern: "\\b(ERROR|FATAL|CRITICAL|FAILED|PANIC)\\b",
        isRegex: true,
        caseSensitive: false,
        scope: "match",
        color: "red",
        actions: { count: true, toast: false, sound: false, captureMarker: false },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
      {
        id: "builtin-log-warn",
        name: "WARN / TIMEOUT",
        enabled: true,
        pattern: "\\b(WARN|WARNING|TIMEOUT)\\b",
        isRegex: true,
        caseSensitive: false,
        scope: "match",
        color: "yellow",
        actions: { count: true, toast: false, sound: false, captureMarker: false },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
      {
        id: "builtin-log-ok",
        name: "OK / PASS / READY",
        enabled: true,
        pattern: "\\b(PASSED|SUCCESS|READY)\\b",
        isRegex: true,
        caseSensitive: false,
        scope: "match",
        color: "green",
        actions: { count: true, toast: false, sound: false, captureMarker: false },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
    ],
  },
  {
    id: "builtin-linux-kernel",
    name: "Linux Kernel & Boot",
    builtin: true,
    enabledByDefault: false,
    updatedAt: 0,
    rules: [
      {
        id: "builtin-kernel-panic",
        name: "Kernel Panic / Oops / Segfault",
        enabled: true,
        pattern: "(Kernel panic|Unable to handle kernel|segfault at|Out of memory|Call Trace:)",
        isRegex: true,
        caseSensitive: false,
        scope: "line",
        color: "red",
        actions: { count: true, toast: true, sound: false, captureMarker: true },
        cooldownMs: 2000,
      },
      {
        id: "builtin-kernel-uboot",
        name: "U-Boot / Booting Linux",
        enabled: true,
        pattern: "(U-Boot|Starting kernel|Booting Linux)",
        isRegex: true,
        caseSensitive: false,
        scope: "match",
        color: "blue",
        actions: { count: true, toast: false, sound: false, captureMarker: true },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
    ],
  },
  {
    id: "builtin-at-modem",
    name: "AT / Modem Responses",
    builtin: true,
    enabledByDefault: false,
    updatedAt: 0,
    rules: [
      {
        id: "builtin-at-error",
        name: "ERROR / +CME ERROR / +CMS ERROR",
        enabled: true,
        pattern: "^(\\+CM[ES] ERROR:|ERROR\\b)",
        isRegex: true,
        caseSensitive: true,
        scope: "line",
        color: "red",
        actions: { count: true, toast: false, sound: false, captureMarker: false },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
      {
        id: "builtin-at-ok",
        name: "OK",
        enabled: true,
        pattern: "^OK\\s*$",
        isRegex: true,
        caseSensitive: true,
        scope: "match",
        color: "green",
        actions: { count: true, toast: false, sound: false, captureMarker: false },
        cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
      },
    ],
  },
];

export function escapeRegexLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a search or highlight pattern into a global RegExp with length guard.
 */
export function buildSearchRegex(
  pattern: string,
  options: { caseSensitive: boolean; isRegex: boolean },
): SearchCompileResult {
  if (!pattern) return { regex: null, error: null };
  if (pattern.length > MAX_HIGHLIGHT_PATTERN_LEN) {
    return {
      regex: null,
      error: "pattern_too_long",
    };
  }
  const source = options.isRegex ? pattern : escapeRegexLiteral(pattern);
  const flags = options.caseSensitive ? "g" : "gi";
  try {
    return { regex: new RegExp(source, flags), error: null };
  } catch {
    return {
      regex: null,
      error: "invalid_regex",
    };
  }
}

const VALID_COLORS: ReadonlySet<string> = new Set(["red", "yellow", "green", "blue", "purple"]);

export function normalizeHighlightRule(raw: unknown): HighlightRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id.trim()) return null;
  if (typeof r.pattern !== "string") return null;
  const actionsRaw = (r.actions && typeof r.actions === "object")
    ? (r.actions as Record<string, unknown>)
    : {};
  const cooldown = typeof r.cooldownMs === "number" && Number.isFinite(r.cooldownMs)
    ? Math.max(0, Math.min(60_000, Math.round(r.cooldownMs)))
    : DEFAULT_TRIGGER_COOLDOWN_MS;
  return {
    id: r.id,
    name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : r.pattern.slice(0, 32),
    enabled: r.enabled !== false,
    pattern: r.pattern.slice(0, MAX_HIGHLIGHT_PATTERN_LEN),
    isRegex: Boolean(r.isRegex),
    caseSensitive: Boolean(r.caseSensitive),
    scope: r.scope === "line" ? "line" : "match",
    color: VALID_COLORS.has(String(r.color)) ? (r.color as HighlightColorPreset) : "yellow",
    actions: {
      count: actionsRaw.count !== false,
      toast: Boolean(actionsRaw.toast),
      sound: Boolean(actionsRaw.sound),
      captureMarker: Boolean(actionsRaw.captureMarker),
    },
    cooldownMs: cooldown,
  };
}

export function normalizeHighlightProfiles(raw: unknown): HighlightProfile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const profiles: HighlightProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== "string" || !p.id.trim() || seen.has(p.id)) continue;
    if (typeof p.name !== "string" || !p.name.trim()) continue;
    seen.add(p.id);
    const rules = Array.isArray(p.rules)
      ? p.rules.map(normalizeHighlightRule).filter((x): x is HighlightRule => x !== null)
      : [];
    profiles.push({
      id: p.id,
      name: p.name.trim(),
      builtin: false,
      enabledByDefault: Boolean(p.enabledByDefault),
      rules,
      updatedAt: typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) ? p.updatedAt : 0,
    });
  }
  return profiles;
}

export function normalizeSessionHighlightOverrides(
  raw: unknown,
): Record<string, SessionHighlightOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, SessionHighlightOverride> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const mode: SessionHighlightMode =
      v.mode === "custom" || v.mode === "disabled" ? v.mode : "inherit";
    const profileIds = Array.isArray(v.profileIds)
      ? v.profileIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    result[key] = mode === "custom" ? { mode, profileIds: profileIds ?? [] } : { mode };
  }
  return result;
}

export function resolveEffectiveHighlightRules(
  personalProfiles: readonly HighlightProfile[],
  override?: SessionHighlightOverride | null,
): CompiledHighlightRule[] {
  const mode = override?.mode ?? "inherit";
  if (mode === "disabled") return [];

  const allProfiles: readonly HighlightProfile[] = [
    ...BUILTIN_HIGHLIGHT_PROFILES,
    ...personalProfiles,
  ];
  const activeProfiles = mode === "custom"
    ? (() => {
        const selected = new Set(override?.profileIds ?? []);
        return allProfiles.filter(profile => selected.has(profile.id));
      })()
    : allProfiles.filter(profile => profile.enabledByDefault);

  const compiled: CompiledHighlightRule[] = [];
  for (const profile of activeProfiles) {
    for (const rule of profile.rules) {
      if (!rule.enabled || !rule.pattern) continue;
      const { regex } = buildSearchRegex(rule.pattern, {
        caseSensitive: rule.caseSensitive,
        isRegex: rule.isRegex,
      });
      if (regex) {
        compiled.push({ profileId: profile.id, rule, regex });
      }
    }
  }
  return compiled;
}

export function scanLineMatches(
  lineText: string,
  compiledRules: readonly CompiledHighlightRule[],
  maxMatches: number = MAX_MATCHES_PER_LINE,
): HighlightLineMatch[] {
  if (!lineText || compiledRules.length === 0) return [];
  const matches: HighlightLineMatch[] = [];
  for (const entry of compiledRules) {
    if (matches.length >= maxMatches) break;
    entry.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = entry.regex.exec(lineText)) !== null) {
      const matchedText = match[0];
      if (matchedText.length === 0) {
        entry.regex.lastIndex += 1;
        if (entry.regex.lastIndex > lineText.length) break;
        continue;
      }
      matches.push({
        rule: entry.rule,
        textStart: entry.rule.scope === "line" ? 0 : match.index,
        textLength: entry.rule.scope === "line" ? lineText.length : matchedText.length,
        matchedText,
      });
      if (entry.rule.scope === "line" || matches.length >= maxMatches) break;
    }
  }
  return matches;
}

/**
 * Minimal structural view of an xterm cell/line needed to map translated text offsets
 * back to terminal cell columns. `@xterm/xterm`'s IBufferLine/IBufferCell satisfy it.
 */
export interface TerminalBufferLineCell {
  getChars(): string;
  getWidth(): number;
}

export interface TerminalBufferLine {
  readonly length: number;
  getCell(x: number): TerminalBufferLineCell | undefined;
}

/** One cell's span in the `translateToString()` text and in terminal cell columns. */
export interface TerminalCellSpan {
  /** First UTF-16 offset in the translated line text contributed by this cell. */
  textStart: number;
  /** One past the last UTF-16 offset contributed by this cell. */
  textEnd: number;
  /** First terminal cell column occupied by this cell. */
  col: number;
  /** Display width of the cell in terminal columns (wide CJK glyphs occupy two). */
  width: number;
}

export interface TerminalCellRange {
  /** First terminal cell column covered by the range. */
  col: number;
  /** Number of terminal cells covered by the range. */
  width: number;
}

/**
 * Build the text-offset → cell-column map for `line.translateToString()` output.
 *
 * xterm emits one cell's characters at a time and advances the column by the cell's display
 * width: wide CJK/emoji cells advance two columns, combining sequences stay in one cell, and
 * surrogate pairs contribute two UTF-16 code units inside a single cell. JavaScript string
 * indices therefore cannot be used as terminal columns. Empty cells translate to one space,
 * matching `translateToString`. Pass `maxTextLength` to stop at a trimmed text length instead
 * of walking the rest of the padded row.
 */
export function buildCellSpans(
  line: TerminalBufferLine,
  maxTextLength: number = Number.POSITIVE_INFINITY,
): TerminalCellSpan[] {
  const spans: TerminalCellSpan[] = [];
  let col = 0;
  let textOffset = 0;
  while (col < line.length && textOffset < maxTextLength) {
    const cell = line.getCell(col);
    if (!cell) break;
    const chars = cell.getChars() || " ";
    const width = cell.getWidth() || 1;
    spans.push({ textStart: textOffset, textEnd: textOffset + chars.length, col, width });
    textOffset += chars.length;
    col += width;
  }
  return spans;
}

/**
 * Convert a UTF-16 `[start, end)` range in the translated line text into the terminal cell
 * column/width range that xterm selections and decorations consume. A range that only covers
 * part of a cell (for example the low surrogate of an emoji or a lone combining mark) widens to
 * the whole cell so the highlight still covers the rendered glyph.
 */
export function textRangeToCellRange(
  spans: readonly TerminalCellSpan[],
  start: number,
  end: number,
): TerminalCellRange | null {
  if (spans.length === 0) return null;
  const textLength = spans[spans.length - 1].textEnd;
  const from = Math.max(0, Math.min(start, textLength));
  const to = Math.max(0, Math.min(end, textLength));
  if (to <= from) return null;

  // First span that still has text at or after `from`.
  let low = 0;
  let high = spans.length - 1;
  let first = spans.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (spans[mid].textEnd > from) {
      first = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  // Last span that starts before `to`.
  low = 0;
  high = spans.length - 1;
  let last = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (spans[mid].textStart < to) {
      last = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (first > last || first >= spans.length || last < 0) return null;
  const firstSpan = spans[first];
  const lastSpan = spans[last];
  return {
    col: firstSpan.col,
    width: Math.max(1, lastSpan.col + lastSpan.width - firstSpan.col),
  };
}

/** A search hit in terminal cell coordinates, ready for xterm selection and decorations. */
export interface SearchMatch {
  /** Absolute buffer row index. */
  line: number;
  /** First terminal cell column of the match. */
  col: number;
  /** Match width in terminal cells. */
  length: number;
}

export interface SearchBufferLine extends TerminalBufferLine {
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

/** Structural subset of xterm's IBuffer used by the incremental search scanner. */
export interface SearchBuffer {
  readonly type: "normal" | "alternate";
  readonly length: number;
  readonly baseY: number;
  readonly cursorY: number;
  getLine(row: number): SearchBufferLine | undefined;
}

export interface SearchScanState {
  /** Matches in buffer order, capped at `maxMatches`. */
  matches: SearchMatch[];
  /**
   * Absolute row of the cursor when the scan finished. Rows above it are expected to stay
   * stable; the guard fingerprints below verify that before the tail is rescanned.
   */
  anchorRow: number;
  /** Last buffer row fully covered by the match scan (buffer end unless the cap was hit). */
  scannedThroughRow: number;
  /** True when at least one more match exists beyond the capped result list. */
  truncated: boolean;
  /** First row covered by `guardText`; the guard spans rows `[guardStartRow, anchorRow)`. */
  guardStartRow: number;
  /**
   * `translateToString()` of the rows immediately above the anchor when the scan finished.
   * The hot path checks this bounded window (at most one viewport above
   * the anchor), so comparing the guard on refresh catches intra-chunk and cursor-restored
   * rewrites that xterm's `onCursorMove` never reports (it only fires when the end-of-parse
   * cursor differs from the start).
   */
  guardText: string[];
  /**
   * Row of the scrollback-shift marker at scan time (`baseY - 1`), or -1 when the buffer had no
   * scrollback. Comparing this marker with the anchor marker separates whole-scrollback trims
   * from viewport-local scroll/insert/delete operations that shift only the anchor row.
   */
  scrollAnchorRow: number;
}

export interface SearchScanOptions {
  maxMatches?: number;
}

export interface SearchRefreshOptions extends SearchScanOptions {
  /** Force a full rescan (query/options change, resize, explicit refresh). */
  fullScan?: boolean;
  /** Current line of the marker anchored at the previous `anchorRow`; -1 when unavailable. */
  watermarkRow?: number;
  /** Current line of the marker anchored at the previous `scrollAnchorRow`; -1 when unavailable. */
  scrollMarkerRow?: number;
  /** Automatic full rescans are deferred above this buffer row count. */
  autoFullScanMaxRows?: number;
}

export type SearchRefreshOutcome =
  | {
      kind: "updated";
      state: SearchScanState;
      /** Leading matches dropped because their rows scrolled off the top of the buffer. */
      droppedLeadingMatches: number;
      /** True when the whole buffer was rescanned instead of only the rewritten tail. */
      fullRescan: boolean;
    }
  | { kind: "deferred" };

function scanSearchRows(
  matches: SearchMatch[],
  buffer: SearchBuffer,
  regex: RegExp,
  startRow: number,
  maxMatches: number,
  endRow = buffer.length - 1,
): { scannedThroughRow: number; truncated: boolean } {
  for (let row = Math.max(0, startRow); row <= endRow; row += 1) {
    const line = buffer.getLine(row);
    if (!line) continue;
    // Search matches the full row text (trailing cells included), matching previous behavior.
    const text = line.translateToString();
    regex.lastIndex = 0;
    let spans: TerminalCellSpan[] | null = null;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        if (regex.lastIndex > text.length) break;
        continue;
      }
      if (matches.length >= maxMatches) {
        return { scannedThroughRow: row - 1, truncated: true };
      }
      spans ??= buildCellSpans(line);
      const range = textRangeToCellRange(spans, match.index, match.index + match[0].length);
      if (!range) continue;
      matches.push({ line: row, col: range.col, length: range.width });
    }
  }
  return { scannedThroughRow: endRow, truncated: false };
}

function clampBufferRow(row: number, endRow: number): number {
  if (endRow < 0) return 0;
  return Math.max(0, Math.min(row, endRow));
}

function readBufferRowText(buffer: SearchBuffer, row: number): string {
  return buffer.getLine(row)?.translateToString() ?? "";
}

/**
 * How far above the anchor to check during streaming: one
 * viewport. `IBuffer.length - IBuffer.baseY` is the viewport height for normal buffers (scrollback
 * plus viewport minus scrollback) and for the alternate buffer (no scrollback).
 */
function anchorGuardRows(buffer: SearchBuffer): number {
  return Math.max(1, buffer.length - buffer.baseY);
}

function scrollAnchorRowFor(buffer: SearchBuffer): number {
  return buffer.baseY > 0 ? buffer.baseY - 1 : -1;
}

function captureAnchorGuard(
  buffer: SearchBuffer,
  anchorRow: number,
  guardRows: number,
): { guardStartRow: number; guardText: string[] } {
  const guardStartRow = Math.max(0, anchorRow - guardRows);
  const guardText: string[] = [];
  for (let row = guardStartRow; row < anchorRow; row += 1) {
    guardText.push(readBufferRowText(buffer, row));
  }
  return { guardStartRow, guardText };
}

/**
 * Compare the rows immediately above the anchor with the fingerprints captured at the previous
 * scan. `roll` maps current rows back to the previous coordinate space after scrollback trims.
 * Any row that cannot be matched to a previous fingerprint is treated as changed.
 */
function anchorGuardChanged(
  previous: SearchScanState,
  buffer: SearchBuffer,
  anchorRow: number,
  roll: number,
  guardRows: number,
): boolean {
  const guardStartRow = Math.max(0, anchorRow - guardRows);
  for (let row = guardStartRow; row < anchorRow; row += 1) {
    const previousRow = row + roll;
    const expected = previousRow >= previous.guardStartRow && previousRow < previous.anchorRow
      ? previous.guardText[previousRow - previous.guardStartRow]
      : undefined;
    if (expected === undefined || expected !== readBufferRowText(buffer, row)) return true;
  }
  return false;
}

/**
 * Full buffer scan producing cell-accurate matches and the anchor needed for later
 * incremental refreshes.
 */
export function scanSearchBuffer(
  buffer: SearchBuffer,
  regex: RegExp,
  options: SearchScanOptions = {},
): SearchScanState {
  const maxMatches = Math.max(0, options.maxMatches ?? MAX_SEARCH_MATCHES);
  const matches: SearchMatch[] = [];
  const result = scanSearchRows(matches, buffer, regex, 0, maxMatches);
  return completedSearch(buffer, matches, result);
}

/** Reconcile old rows after output settles, yielding between bounded chunks.
 * The caller cancels on every write, resize and buffer switch. */
export function* scanSettledHistory(buffer: SearchBuffer, regex: RegExp): Generator<void, SearchScanState> {
  const matches: SearchMatch[] = [];
  let result = { scannedThroughRow: -1, truncated: false };
  for (let row = 0; row < buffer.length; row += 256) {
    result = scanSearchRows(matches, buffer, regex, row, MAX_SEARCH_MATCHES, Math.min(row + 255, buffer.length - 1));
    if (result.truncated) break;
    yield;
  }
  return completedSearch(buffer, matches, result);
}

function completedSearch(buffer: SearchBuffer, matches: SearchMatch[],
  { scannedThroughRow, truncated }: { scannedThroughRow: number; truncated: boolean }): SearchScanState {
  const endRow = buffer.length - 1;
  const anchorRow = clampBufferRow(buffer.baseY + buffer.cursorY, endRow);
  return {
    matches,
    anchorRow,
    scannedThroughRow,
    truncated,
    scrollAnchorRow: scrollAnchorRowFor(buffer),
    ...captureAnchorGuard(buffer, anchorRow, anchorGuardRows(buffer)),
  };
}

/**
 * Refresh search results for streamed output without rescanning stable scrollback.
 *
 * The previous scan stores the cursor row as its anchor and the caller keeps an xterm marker
 * there. xterm shifts the marker on scrollback trims, so the roll amount rebases row-indexed
 * matches; then only rows at/after the anchor (the tail the cursor could have rewritten) and
 * any rows beyond a truncated scan frontier are rescanned. Rows above the anchor are guarded
 * by a bounded text fingerprint covering common cursor rewrites within one viewport
 * above it, and xterm's `onCursorMove` is not reliable for intra-chunk rewrites (save/restore,
 * move-up-then-down). A changed guard, a disposed marker, the alternate buffer, or a buffer
 * that shrank need a full rescan. The caller also keeps a marker in scrollback
 * (`scrollAnchorRow`); viewport-local scrolls (CSI S/T, insert/delete lines) move the anchor
 * marker without shifting scrollback, so a mismatch between the two markers forces a full
 * rescan instead of rebasing scrollback matches onto the wrong rows. On very large buffers
 * automatic full rescans are deferred (the caller exposes an explicit refresh) so TUI output
 * that rewrites earlier rows cannot force a whole-scrollback scan every throttle tick.
 */
export function refreshSearchScan(
  previous: SearchScanState | null,
  buffer: SearchBuffer,
  regex: RegExp,
  options: SearchRefreshOptions = {},
): SearchRefreshOutcome {
  const maxMatches = Math.max(0, options.maxMatches ?? MAX_SEARCH_MATCHES);
  const autoFullScanMaxRows = options.autoFullScanMaxRows ?? SEARCH_LARGE_BUFFER_ROWS;
  const endRow = buffer.length - 1;
  const cursorRow = clampBufferRow(buffer.baseY + buffer.cursorY, endRow);
  const watermarkRow = options.watermarkRow ?? -1;
  const scrollMarkerRow = options.scrollMarkerRow ?? -1;

  const fullScan = (): SearchRefreshOutcome => ({
    kind: "updated",
    state: scanSearchBuffer(buffer, regex, { maxMatches }),
    droppedLeadingMatches: 0,
    fullRescan: true,
  });

  if (options.fullScan || !previous) return fullScan();

  const roll = previous.anchorRow - watermarkRow;
  // Without any scrollback there are no scrollback matches to protect, so a viewport-only
  // buffer treats the scrollback shift as zero. Otherwise the scrollback marker must shift by
  // the same amount as the anchor marker; a local viewport scroll/insert/delete only moves the
  // anchor marker and must not rebase stable scrollback rows.
  const scrollbackRoll = previous.scrollAnchorRow >= 0
    ? (scrollMarkerRow >= 0 ? previous.scrollAnchorRow - scrollMarkerRow : null)
    : 0;
  const guardRows = anchorGuardRows(buffer);
  const canIncrement = buffer.type === "normal"
    && watermarkRow >= 0
    && watermarkRow <= endRow
    && roll >= 0
    && scrollbackRoll === roll
    && !anchorGuardChanged(previous, buffer, watermarkRow, roll, guardRows);
  if (!canIncrement) {
    if (buffer.length > autoFullScanMaxRows) return { kind: "deferred" };
    return fullScan();
  }

  let droppedLeadingMatches = 0;
  const rebased: SearchMatch[] = [];
  for (const match of previous.matches) {
    if (match.line < roll) {
      droppedLeadingMatches += 1;
      continue;
    }
    rebased.push({ ...match, line: match.line - roll });
  }
  const anchorRow = watermarkRow;
  const scannedThroughRow = Math.max(-1, previous.scannedThroughRow - roll);
  // Rows from the anchor onward may have been rewritten; rows after a truncated frontier were
  // never inspected. Everything from the earlier of the two positions is rebuilt in order.
  const rescanStartRow = Math.min(anchorRow, scannedThroughRow + 1);
  const nextMatches = rebased.filter(match => match.line < rescanStartRow);
  const scan = scanSearchRows(nextMatches, buffer, regex, rescanStartRow, maxMatches);
  return {
    kind: "updated",
    state: {
      matches: nextMatches,
      anchorRow: cursorRow,
      scannedThroughRow: scan.scannedThroughRow,
      truncated: scan.truncated,
      scrollAnchorRow: scrollAnchorRowFor(buffer),
      ...captureAnchorGuard(buffer, cursorRow, guardRows),
    },
    droppedLeadingMatches,
    fullRescan: false,
  };
}

/**
 * Trailing refresh interval for live search updates. Expensive scans back off so a heavy
 * refresh cannot run on every throttle tick while output keeps streaming.
 */
export function searchRefreshDelayMs(lastScanDurationMs: number): number {
  const adaptive = Math.ceil(Math.max(0, lastScanDurationMs) * 8);
  return Math.min(SEARCH_REFRESH_MAX_INTERVAL_MS, Math.max(SEARCH_REFRESH_MIN_INTERVAL_MS, adaptive));
}

/**
 * Delay before scanning a changed query. Small buffers scan immediately; large buffers wait
 * briefly so typing does not trigger a full-scrollback scan per keystroke.
 */
export function searchQueryScanDelayMs(bufferRows: number): number {
  return bufferRows > SEARCH_LARGE_BUFFER_ROWS ? SEARCH_QUERY_DEBOUNCE_MS : 0;
}

/**
 * Trailing settle delay for resize rescans. Resize events arrive once per animation frame and
 * reflow the whole buffer, so they are always debounced (never scanned synchronously in the
 * event handler); large scrollbacks wait longer so a slow drag cannot trigger a full scan
 * between frames.
 */
export function searchResizeScanDelayMs(bufferRows: number): number {
  const extra = Math.max(0, bufferRows - SEARCH_LARGE_BUFFER_ROWS) / 200;
  return Math.min(SEARCH_RESIZE_MAX_SETTLE_MS, Math.round(SEARCH_RESIZE_SETTLE_MS + extra));
}

/**
 * Reconcile the 1-based selected match ordinal with the current result count. `null` means
 * results are transiently unavailable (reflow/buffer switch/rescan pending); the previous
 * ordinal is then kept so a resize does not silently jump the selection to match 1. Callers
 * still clamp to the new total once results arrive.
 */
export function reconcileSearchMatchIndex(current: number, totalMatches: number | null): number {
  if (totalMatches === null) return current;
  if (totalMatches <= 0) return 1;
  return Math.min(Math.max(current, 1), totalMatches);
}

export interface SearchScanSchedulerOptions {
  /** Active buffer row count; drives debounce/settle durations. */
  getBufferRows: () => number;
  /** Run a scan now. `forceFull` requests a whole-buffer rescan. */
  scan: (forceFull: boolean) => void;
  /** Delay for write-triggered incremental refreshes (already adaptive). */
  getRefreshDelayMs: () => number;
  /** Injectable timer primitives for deterministic contract tests. */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface SearchScanScheduler {
  /** First scan for a new query/terminal: small buffers scan now, large ones after a debounce. */
  noteInitial(): void;
  /** Output was parsed: trailing-throttled incremental refresh. */
  noteWrite(): void;
  /** Buffer identity changed (switch/clear/reset): drop row identity and full-rescan. */
  noteReset(): void;
  /** Terminal resized: coalesce reflow events and full-rescan only after the drag settles. */
  noteResize(): void;
  /** Explicit refresh: cancel scheduled work and full-rescan immediately. */
  refreshNow(): void;
  /** Cancel timers; later callbacks are ignored. */
  dispose(): void;
}

/**
 * Timer owner for live search scans. Keeping the scheduling rules here (instead of inside the
 * SearchBar effect) lets contract tests pin the important invariants:
 * - writes are trailing-throttled incremental refreshes;
 * - query changes and buffer resets scan small buffers immediately and debounce large ones;
 * - resizes are *always* debounced and coalesced, so a drag never full-scans per frame;
 * - writes arriving while a reset/resize rescan is pending are ignored (the pending full scan
 *   will include them);
 * - an explicit refresh cancels pending work and runs immediately.
 */
export function createSearchScanScheduler(options: SearchScanSchedulerOptions): SearchScanScheduler {
  const setTimer = options.setTimer ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let refreshTimer: unknown = null;
  let resetTimer: unknown = null;
  let disposed = false;

  const cancelRefresh = () => {
    if (refreshTimer !== null) {
      clearTimer(refreshTimer);
      refreshTimer = null;
    }
  };
  const cancelReset = () => {
    if (resetTimer !== null) {
      clearTimer(resetTimer);
      resetTimer = null;
    }
  };
  const run = (forceFull: boolean) => {
    if (!disposed) options.scan(forceFull);
  };
  const scheduleReset = (delayMs: number) => {
    cancelRefresh();
    cancelReset();
    if (delayMs <= 0) {
      run(true);
      return;
    }
    resetTimer = setTimer(() => {
      resetTimer = null;
      run(true);
    }, delayMs);
  };

  return {
    noteInitial() {
      if (disposed) return;
      scheduleReset(searchQueryScanDelayMs(options.getBufferRows()));
    },
    noteWrite() {
      if (disposed || refreshTimer !== null || resetTimer !== null) return;
      refreshTimer = setTimer(() => {
        refreshTimer = null;
        run(false);
      }, Math.max(0, options.getRefreshDelayMs()));
    },
    noteReset() {
      if (disposed) return;
      scheduleReset(searchQueryScanDelayMs(options.getBufferRows()));
    },
    noteResize() {
      if (disposed) return;
      scheduleReset(searchResizeScanDelayMs(options.getBufferRows()));
    },
    refreshNow() {
      if (disposed) return;
      cancelRefresh();
      cancelReset();
      run(true);
    },
    dispose() {
      disposed = true;
      cancelRefresh();
      cancelReset();
    },
  };
}
