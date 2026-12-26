import {
  CLUB_CODEX_THEME_ID,
  CLUB_CODEX_THEME_LABEL,
  CODEX_THEME_DEFAULTS,
  createCodexThemeColors as createSharedCodexThemeColors,
  type CodexThemeAnchors,
} from "@t3tools/shared/clubThemes";
import {
  getStandardPaintedThemeColors,
  themeColorToHex,
  type ThemeAppearance,
  type ThemeColors,
  type ThemeDefinition,
} from "./themePalette";

export function createCodexThemeColors(
  appearance: ThemeAppearance,
  anchors: CodexThemeAnchors,
): ThemeColors {
  return createSharedCodexThemeColors(appearance, anchors, {
    toHex: themeColorToHex,
    base: getStandardPaintedThemeColors(appearance),
  });
}

const CODEX_THEME: ThemeDefinition = {
  id: CLUB_CODEX_THEME_ID,
  label: CLUB_CODEX_THEME_LABEL,
  appearance: "light",
  colors: createCodexThemeColors("light", CODEX_THEME_DEFAULTS.light),
  variants: { dark: createCodexThemeColors("dark", CODEX_THEME_DEFAULTS.dark) },
};

/** 仅 stock 深色将白色基础前景显示为 #dfdfdf；自定义色板按其真实文字色编辑。 */
export function codexThemeInk(appearance: ThemeAppearance, colors: ThemeColors): string {
  const stock = appearance === "dark" ? CODEX_THEME.variants!.dark! : CODEX_THEME.colors;
  return appearance === "dark" &&
    Object.entries(stock).every(
      ([role, value]) =>
        themeColorToHex(colors[role as keyof ThemeColors]) === themeColorToHex(value),
    )
    ? CODEX_THEME_DEFAULTS.dark.ink
    : colors.text;
}
