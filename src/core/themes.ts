import type english from "../i18n/locales/en-US.json";
import type chinese from "../i18n/locales/zh-CN.json";

type ThemeLabelKey = `theme.${keyof typeof english.theme & keyof typeof chinese.theme}`;

export const THEMES = [
  { id: "spectrum-flow", labelKey: "theme.spectrumFlow" },
  { id: "obsidian", labelKey: "theme.obsidian" },
  { id: "frosted", labelKey: "theme.frosted" },
] as const satisfies readonly { id: string; labelKey: ThemeLabelKey }[];

export type ThemeId = (typeof THEMES)[number]["id"];
export const DEFAULT_THEME: ThemeId = "spectrum-flow";

export function isThemeId(value: string | null): value is ThemeId {
  return THEMES.some(theme => theme.id === value);
}
