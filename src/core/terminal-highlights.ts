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
  col: number;
  length: number;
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
        col: entry.rule.scope === "line" ? 0 : match.index,
        length: entry.rule.scope === "line" ? lineText.length : matchedText.length,
        matchedText,
      });
      if (entry.rule.scope === "line" || matches.length >= maxMatches) break;
    }
  }
  return matches;
}
