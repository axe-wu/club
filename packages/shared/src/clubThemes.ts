import { CLUB_NAMED_SKINS } from "./clubSkins.ts";
import {
  LEGACY_THEME_ID_ALIASES,
  MOBILE_DEFAULT_THEME_ID,
  type ThemeAppearance,
  type ThemeColors,
} from "./themePalettes.ts";

export const CLUB_DEFAULT_THEME_LABEL = "Club";
/** The retired ChatGPT built-in; its generator still backs custom accent editing on desktop. */
export const CLUB_CODEX_THEME_ID = "club-codex";
export const CLUB_CODEX_THEME_LABEL = "ChatGPT";

/** The standard theme as web index.css paints it; the shared T3 Code palette is one step off. */
export const STANDARD_PAINTED_THEME_OVERRIDES: Readonly<
  Record<ThemeAppearance, Partial<ThemeColors>>
> = {
  light: {
    canvas: "#ffffff",
    surfaceRaised: "#ffffff",
    chrome: "#f9f9f9",
    text: "#1a1c1f",
    secondary: "#f9f9f9",
    muted: "#f9f9f9",
    sidebar: "rgb(255 255 255 / 65%)",
    sidebarRowHover: "rgb(26 28 31 / 5%)",
    sidebarRowSelected: "rgb(26 28 31 / 5%)",
    messageSurface: "#ebebed",
  },
  dark: {
    canvas: "#181818",
    chrome: "#000000",
    text: "#dfdfdf",
    secondary: "#000000",
    muted: "#000000",
    sidebar: "rgb(24 24 24 / 65%)",
    sidebarRowHover: "rgb(255 255 255 / 8%)",
    sidebarRowSelected: "rgb(255 255 255 / 8%)",
    messageSurface: "#1e1e1e",
  },
};

export const CODEX_THEME_DEFAULTS = {
  light: { surface: "#ffffff", ink: "#1a1c1f", accent: "#339cff" },
  dark: { surface: "#181818", ink: "#ffffff", accent: "#339cff" },
} as const;

export type CodexThemeAnchors = { surface: string; ink: string; accent: string };

type CodexThemeColorDeps = {
  /** Converts any theme color to `#rrggbb[aa]`, or null when it cannot. */
  readonly toHex: (value: string) => string | null;
  /** The standard painted palette the generated roles are layered on. */
  readonly base: ThemeColors;
};

/** Codex 的三个基础色直接生成原生色板；存储、模式和应用仍使用 T3。 */
export function createCodexThemeColors(
  appearance: ThemeAppearance,
  anchors: CodexThemeAnchors,
  deps: CodexThemeColorDeps,
): ThemeColors {
  const defaults = CODEX_THEME_DEFAULTS[appearance];
  const channels = (value: string) => {
    const hex = deps.toHex(value) ?? defaults.surface;
    return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  };
  const mix = (left: string, right: string, ratio: number) => {
    const a = channels(left);
    const b = channels(right);
    const amount = Math.max(0, Math.min(1, ratio));
    return `#${a
      .map((channel, index) =>
        Math.round(channel + (b[index]! - channel) * amount)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;
  };
  const alpha = (color: string, opacity: number) =>
    `rgb(${channels(color).join(" ")} / ${opacity.toFixed(3)})`;
  const { surface, ink, accent } = anchors;
  const dark = appearance === "dark";
  // 高级对比度继续由原生 appearanceContrast 应用，这里仅生成 Codex 默认层次。
  const contrast = dark ? 0.6 : 0.45;
  const stock = Object.entries(defaults).every(
    ([key, value]) => deps.toHex(anchors[key as keyof CodexThemeAnchors]) === value,
  );
  const text = dark && stock ? "#dfdfdf" : ink;
  const secondaryText = alpha(ink, 0.65 + 0.1 * contrast);
  const tertiaryText = alpha(ink, dark ? 0.42 + 0.13 * contrast : 0.45 + 0.1 * contrast);
  const under = mix(surface, dark ? "#000000" : ink, dark ? 0.16 : 0.04);
  const editor = mix(surface, dark ? ink : "#ffffff", dark ? 0.07 : 0.12);
  const control = mix(
    surface,
    dark ? ink : "#ffffff",
    dark ? 0.06 + 0.05 * contrast : 0.09 + 0.04 * contrast,
  );
  const panel = mix(
    surface,
    dark ? ink : "#ffffff",
    dark ? 0.03 + 0.03 * contrast : 0.18 + 0.008 * contrast,
  );
  const hover = alpha(ink, dark ? 0.08 : 0.05);
  const border = alpha(ink, 0.06 + 0.04 * contrast);
  const strongBorder = alpha(ink, dark ? 0.12 + 0.06 * contrast : 0.09 + 0.06 * contrast);
  const accentChannels = channels(accent).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const accentLuminance =
    accentChannels[0]! * 0.2126 + accentChannels[1]! * 0.7152 + accentChannels[2]! * 0.0722;
  const [red, green, blue] = channels(accent) as [number, number, number];
  const chroma = blue - Math.min(red, green);
  const hue = ((red - green) / chroma + 4) * 60;
  const blueUsesWhite =
    blue > red &&
    blue > green &&
    ((chroma / blue >= 0.8 && hue >= 205 && hue <= 212) ||
      (chroma / blue >= 0.6 && hue >= 218 && hue <= 233 && accentLuminance <= 0.21));
  const onAccent = blueUsesWhite || accentLuminance <= 0.179 ? "#ffffff" : "#000000";
  const accentText = dark ? mix(accent, "#ffffff", 0.3 + 0.15 * contrast) : accent;
  return {
    ...deps.base,
    canvas: surface,
    chrome: dark ? "#000000" : "#f9f9f9",
    toolbar: surface,
    toolbarForeground: text,
    toolbarBorder: border,
    toolbarControl: "transparent",
    toolbarControlForeground: text,
    toolbarControlHover: hover,
    surface: panel,
    surfaceRaised: control,
    surfaceOverlay: control,
    text,
    textMuted: secondaryText,
    border,
    input: strongBorder,
    focus: accent,
    accent,
    accentForeground: onAccent,
    secondary: under,
    secondaryForeground: text,
    muted: under,
    mutedForeground: secondaryText,
    placeholder: tertiaryText,
    secondaryLabel: secondaryText,
    iconMuted: alpha(ink, 0.45 + 0.1 * contrast),
    update: accent,
    updateForeground: accentText,
    updateSurface: alpha(accent, 0.1),
    accentSurface: under,
    accentSurfaceForeground: text,
    messageSurface: alpha(text, 0.05),
    messageForeground: text,
    messageAction: accent,
    messageActionForeground: onAccent,
    messageActionHover: accentText,
    codeBackground: editor,
    codeForeground: text,
    sidebar: alpha(surface, 0.65),
    sidebarForeground: text,
    sidebarMutedForeground: secondaryText,
    sidebarControlSurface: alpha(control, 0.96),
    sidebarRowHover: hover,
    sidebarRowActive: control,
    sidebarRowSelected: hover,
    sidebarBorder: border,
    terminalBackground: editor,
    terminalForeground: text,
    terminalCursor: accent,
    terminalSelection: alpha(accent, 0.2),
    terminalScrollbar: border,
    terminalScrollbarHover: strongBorder,
  };
}

type ClubThemeChoice = Readonly<{ id: string; label: string }>;

/**
 * Built-in skin picker order shared by desktop/web and mobile. The first entry is the Club default
 * (desktop stores no theme id for it; mobile stores `MOBILE_DEFAULT_THEME_ID`).
 */
export const CLUB_THEME_CHOICES: ReadonlyArray<ClubThemeChoice> = [
  { id: MOBILE_DEFAULT_THEME_ID, label: CLUB_DEFAULT_THEME_LABEL },
  ...CLUB_NAMED_SKINS.map(({ id, label }) => ({ id, label })),
];

const CLUB_THEME_CHOICE_IDS: ReadonlySet<string> = new Set(
  CLUB_THEME_CHOICES.map((choice) => choice.id),
);

/** Maps a stored theme id to a current choice id: retired ids go to their nearest skin or the default. */
export function migrateClubThemeChoiceId(value: unknown): string {
  if (typeof value !== "string") return MOBILE_DEFAULT_THEME_ID;
  const id = LEGACY_THEME_ID_ALIASES[value] ?? value;
  return CLUB_THEME_CHOICE_IDS.has(id) ? id : MOBILE_DEFAULT_THEME_ID;
}
