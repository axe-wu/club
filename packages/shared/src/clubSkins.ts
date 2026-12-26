import { msg } from "gt-i18n";

import type { ThemeAppearance, ThemeColors, ThemeDefinition } from "./themePalettes.ts";

/**
 * One colour per UI role, shared by desktop and mobile; tokens name roles, not components.
 * Values are opaque `#rrggbb` so clubSkins.test.ts can check every contrast rule below. Avatar
 * fallbacks and provider identity colours are deliberately not skinned.
 */
export type ClubSkinTokens = Readonly<{
  /** Window chrome and the desktop rail; mobile sheets. Differs from `surface`. */
  canvas: string;
  /** Inbox, task and contact columns; mobile list screens. Differs from `canvas` and `surface`. */
  list: string;
  /** Conversation pane and the right task panel; mobile chat and settings pages. */
  surface: string;
  /** Cards, popovers, menus, the composer, task cards, grouped settings rows. */
  raised: string;
  /** Inset controls: search fields, segmented tracks, code blocks. */
  sunken: string;
  /** Dividers and card/input borders; at least 1.15:1 on list, surface and raised. */
  hairline: string;
  /** Primary text; at least 7:1 on every plane, both bubbles and `accentSoft`. */
  ink: string;
  /** Secondary text, labels, placeholders; at least 4.5:1 (AA body) wherever `ink` sits. */
  inkSecondary: string;
  /** Timestamps, disabled text, muted icons; at least 3:1 on list, surface and raised. */
  inkMuted: string;
  /** Filled buttons, focus ring, unread badge (never `failed`); at least 3:1 on the planes. */
  accent: string;
  /** Text and icons on `accent`; at least 4.5:1. */
  onAccent: string;
  /** Links, selected tabs, task badge labels; 4.5:1 on planes, `accentSoft` and `bubbleMine`. */
  accentText: string;
  /** Selected rows and task badge backgrounds: an accent tint of `list`. */
  accentSoft: string;
  /** My messages: an accent tint of `surface`. */
  bubbleMine: string;
  /** Everyone else's messages: a neutral tint, distinct from `bubbleMine` and `surface`. */
  bubbleOther: string;
  /**
   * Status colours, readable as text (4.5:1) on list, surface and raised. Hues stay
   * recognisable across skins; a skin may shift one that would read as its accent.
   */
  running: string;
  waiting: string;
  done: string;
  failed: string;
}>;

export type ClubSkinToken = keyof ClubSkinTokens;

export type ClubSkin = Readonly<{
  id: string;
  label: string;
  tokens: Readonly<Record<ThemeAppearance, ClubSkinTokens>>;
}>;

/** The Club default as desktop paints it today; it is the reference for every other skin. */
export const CLUB_DEFAULT_SKIN_TOKENS: Readonly<Record<ThemeAppearance, ClubSkinTokens>> = {
  light: {
    canvas: "#f9f9f9",
    list: "#fbfaf7",
    surface: "#ffffff",
    raised: "#fffefc",
    sunken: "#efede7",
    hairline: "#e5e2db",
    ink: "#181818",
    inkSecondary: "#6a6a6a",
    inkMuted: "#8c8c8c",
    accent: "#1b4ed8",
    onAccent: "#ffffff",
    accentText: "#1b4ed8",
    accentSoft: "#eef0f5",
    bubbleMine: "#e6ecfb",
    bubbleOther: "#f8f8f8",
    running: "#236b86",
    waiting: "#965e1c",
    done: "#35684d",
    failed: "#b73a34",
  },
  dark: {
    canvas: "#000000",
    list: "#101010",
    surface: "#181818",
    raised: "#1e1e1e",
    sunken: "#0a0a0a",
    hairline: "#2a2a2a",
    ink: "#dfdfdf",
    inkSecondary: "#a1a1a1",
    inkMuted: "#7a7a7a",
    accent: "#346bf1",
    onAccent: "#ffffff",
    accentText: "#7b9ef6",
    accentSoft: "#141a29",
    bubbleMine: "#172139",
    bubbleOther: "#1b1b1b",
    running: "#74a9c2",
    waiting: "#c89d66",
    done: "#6fa688",
    failed: "#cf7d77",
  },
};

/**
 * Named skins differ in structure, not just hue: surface temperature, how far apart the planes
 * sit, and what the accent is made of.
 */
export const CLUB_NAMED_SKINS: ReadonlyArray<ClubSkin> = [
  {
    // Neutral, high contrast, monochrome accent: hue is left to status colours only.
    id: "graphite",
    label: msg("Graphite"),
    tokens: {
      light: {
        canvas: "#e8e8e8",
        list: "#f3f3f3",
        surface: "#ffffff",
        raised: "#ffffff",
        sunken: "#e9e9e9",
        hairline: "#d2d2d2",
        ink: "#0f0f0f",
        inkSecondary: "#4a4a4a",
        inkMuted: "#737373",
        accent: "#1a1a1a",
        onAccent: "#ffffff",
        accentText: "#1a1a1a",
        accentSoft: "#e2e2e2",
        bubbleMine: "#ebebeb",
        bubbleOther: "#f7f7f7",
        running: "#1d5f78",
        waiting: "#85500f",
        done: "#2b5b42",
        failed: "#a3302a",
      },
      dark: {
        canvas: "#000000",
        list: "#0c0c0c",
        surface: "#151515",
        raised: "#1f1f1f",
        sunken: "#060606",
        hairline: "#343434",
        ink: "#f4f4f4",
        inkSecondary: "#b6b6b6",
        inkMuted: "#868686",
        accent: "#f0f0f0",
        onAccent: "#121212",
        accentText: "#f0f0f0",
        accentSoft: "#2a2a2a",
        bubbleMine: "#2c2c2c",
        bubbleOther: "#1c1c1c",
        running: "#82b8d0",
        waiting: "#d6aa74",
        done: "#7fb596",
        failed: "#e48d87",
      },
    },
  },
  {
    // Warm paper planes with brown-black ink and a plum ink accent; dark is lamp-lit, not grey.
    id: "paper",
    label: msg("Warm Paper"),
    tokens: {
      light: {
        canvas: "#e7e0d1",
        list: "#f2ede2",
        surface: "#faf7f0",
        raised: "#fffdf8",
        sunken: "#e9e2d4",
        hairline: "#d9cfbc",
        ink: "#2a241c",
        inkSecondary: "#695d4c",
        inkMuted: "#8d806d",
        accent: "#7a3b6b",
        onAccent: "#fffdf8",
        accentText: "#7a3b6b",
        accentSoft: "#e7ddd7",
        bubbleMine: "#eee6e4",
        bubbleOther: "#f1ebdf",
        running: "#2a667c",
        waiting: "#8a5615",
        done: "#3d673d",
        failed: "#a5392b",
      },
      dark: {
        canvas: "#110f0b",
        list: "#191612",
        surface: "#201c17",
        raised: "#29241e",
        sunken: "#14110e",
        hairline: "#3a3329",
        ink: "#ece3d3",
        inkSecondary: "#b4a892",
        inkMuted: "#8b806d",
        accent: "#d49bc5",
        onAccent: "#2a1724",
        accentText: "#d49bc5",
        accentSoft: "#312729",
        bubbleMine: "#3b2f31",
        bubbleOther: "#28231d",
        running: "#82b5c8",
        waiting: "#d4a96a",
        done: "#96bb8d",
        failed: "#e19283",
      },
    },
  },
  {
    // Cool blue-grey planes stepping into depth, navy ink, deep cyan accent (luminous in dark).
    // Running shifts to blue so it does not read as the cyan accent.
    id: "deepsea",
    label: msg("Deep Sea"),
    tokens: {
      light: {
        canvas: "#dce5ed",
        list: "#eaf0f5",
        surface: "#f7fafc",
        raised: "#ffffff",
        sunken: "#e0e8ef",
        hairline: "#cdd8e2",
        ink: "#0d1b2a",
        inkSecondary: "#45576a",
        inkMuted: "#718498",
        accent: "#0b6e82",
        onAccent: "#ffffff",
        accentText: "#0b6476",
        accentSoft: "#d6e4eb",
        bubbleMine: "#dfecf0",
        bubbleOther: "#ecf1f5",
        running: "#2f5ea6",
        waiting: "#8c5a16",
        done: "#2f6a4c",
        failed: "#ad3a35",
      },
      dark: {
        canvas: "#040a10",
        list: "#09131d",
        surface: "#0e1a26",
        raised: "#152332",
        sunken: "#060e17",
        hairline: "#223347",
        ink: "#e1ebf4",
        inkSecondary: "#97aabe",
        inkMuted: "#6b8095",
        accent: "#4cc8df",
        onAccent: "#03232b",
        accentText: "#4cc8df",
        accentSoft: "#122b36",
        bubbleMine: "#173442",
        bubbleOther: "#142130",
        running: "#91b4ef",
        waiting: "#d8af6b",
        done: "#70c29b",
        failed: "#f09090",
      },
    },
  },
  {
    // Lifted Soft Dark palette for long CJK reading (avoids thin-stroke halo on pure black),
    // paired with a quiet graphite-on-white light look.
    id: "soft-slate",
    label: msg("Soft Slate"),
    tokens: {
      light: {
        canvas: "#ececef",
        list: "#f4f4f6",
        surface: "#ffffff",
        raised: "#ffffff",
        sunken: "#f1f1f4",
        hairline: "#dadadf",
        ink: "#1c1c21",
        inkSecondary: "#4b4b53",
        inkMuted: "#71717a",
        accent: "#45474e",
        onAccent: "#ffffff",
        accentText: "#3a3c42",
        accentSoft: "#e6e6eb",
        bubbleMine: "#f1f1f4",
        bubbleOther: "#f8f8fa",
        running: "#24637d",
        waiting: "#8a5a2b",
        done: "#2f6b4f",
        failed: "#a63c37",
      },
      dark: {
        canvas: "#1b1b1f",
        list: "#1f1f24",
        surface: "#222226",
        raised: "#2a2a2f",
        sunken: "#19191d",
        hairline: "#3e3e46",
        ink: "#e2e2e7",
        inkSecondary: "#a8a8b2",
        inkMuted: "#8b8b96",
        accent: "#c6c8ce",
        onAccent: "#17181b",
        accentText: "#cfd1d7",
        accentSoft: "#313138",
        bubbleMine: "#2f2f36",
        bubbleOther: "#29292f",
        running: "#84b5cc",
        waiting: "#d4ab78",
        done: "#82b499",
        failed: "#e0928b",
      },
    },
  },
];

export function getClubNamedSkin(id: string): ClubSkin | undefined {
  return CLUB_NAMED_SKINS.find((skin) => skin.id === id);
}

function channels(hex: string): readonly [number, number, number] {
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)) as never;
}

/** `amount` of `top` over `bottom`, both opaque hex. */
function mixClubSkinColor(top: string, bottom: string, amount: number): string {
  const a = channels(top);
  const b = channels(bottom);
  return `#${a
    .map((channel, index) =>
      Math.round(channel * amount + b[index]! * (1 - amount))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function srgbToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2 contrast ratio of two opaque hex colours. */
export function clubSkinContrast(first: string, second: string): number {
  const luminance = (hex: string) => {
    const [red, green, blue] = channels(hex).map(srgbToLinear) as [number, number, number];
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const SEARCH_MATCH_COLORS: Readonly<
  Record<
    ThemeAppearance,
    Pick<
      ThemeColors,
      | "searchMatchBackground"
      | "searchMatchForeground"
      | "searchMatchActiveBackground"
      | "searchMatchActiveForeground"
    >
  >
> = {
  light: {
    searchMatchBackground: "#ffde8b",
    searchMatchForeground: "#21180a",
    searchMatchActiveBackground: "#eea52b",
    searchMatchActiveForeground: "#21180a",
  },
  dark: {
    searchMatchBackground: "#8c6c1f",
    searchMatchForeground: "#f5f5f5",
    searchMatchActiveBackground: "#eea52b",
    searchMatchActiveForeground: "#21180a",
  },
};

/** Expands skin tokens into the full app colour roles both clients already paint from. */
export function clubSkinThemeColors(t: ClubSkinTokens, appearance: ThemeAppearance): ThemeColors {
  const dark = appearance === "dark";
  const hover = mixClubSkinColor(t.ink, t.list, dark ? 0.08 : 0.05);
  const strongHairline = mixClubSkinColor(t.ink, t.hairline, 0.18);
  const tint = (color: string) => mixClubSkinColor(color, t.surface, dark ? 0.16 : 0.08);
  return {
    ...SEARCH_MATCH_COLORS[appearance],
    canvas: t.surface,
    chrome: t.canvas,
    toolbar: t.surface,
    toolbarForeground: t.ink,
    toolbarBorder: t.hairline,
    toolbarControl: t.raised,
    toolbarControlForeground: t.ink,
    toolbarControlHover: t.sunken,
    surface: t.raised,
    surfaceRaised: t.raised,
    surfaceOverlay: t.raised,
    text: t.ink,
    textMuted: t.inkSecondary,
    border: t.hairline,
    input: strongHairline,
    focus: t.accent,
    accent: t.accent,
    accentForeground: t.onAccent,
    secondary: t.sunken,
    secondaryForeground: t.ink,
    muted: t.sunken,
    mutedForeground: t.inkSecondary,
    placeholder: t.inkSecondary,
    secondaryLabel: t.inkSecondary,
    iconMuted: t.inkMuted,
    error: t.failed,
    errorForeground: t.failed,
    errorSurface: tint(t.failed),
    warning: t.waiting,
    warningForeground: t.waiting,
    warningSurface: tint(t.waiting),
    update: t.accent,
    updateForeground: t.accentText,
    updateSurface: t.accentSoft,
    accentSurface: t.sunken,
    accentSurfaceForeground: t.ink,
    messageSurface: t.bubbleMine,
    messageForeground: t.ink,
    messageAction: t.accent,
    messageActionForeground: t.onAccent,
    messageActionHover: mixClubSkinColor(t.accent, t.surface, 0.9),
    codeBackground: t.sunken,
    codeForeground: t.ink,
    sidebar: t.list,
    sidebarForeground: t.ink,
    sidebarMutedForeground: t.inkSecondary,
    sidebarControlSurface: t.sunken,
    sidebarRowHover: hover,
    sidebarRowActive: t.accentSoft,
    sidebarRowSelected: t.accentSoft,
    sidebarBorder: t.hairline,
    terminalBackground: t.surface,
    terminalForeground: t.ink,
    terminalCursor: t.accent,
    terminalSelection: mixClubSkinColor(t.accent, t.surface, 0.25),
    terminalScrollbar: t.hairline,
    terminalScrollbarHover: strongHairline,
  };
}

/** A named skin as a regular theme, so every theme path (apply, export, MCP) handles it. */
export function clubSkinThemeDefinition(skin: ClubSkin): ThemeDefinition {
  return {
    id: skin.id,
    label: skin.label,
    appearance: "light",
    colors: clubSkinThemeColors(skin.tokens.light, "light"),
    variants: { dark: clubSkinThemeColors(skin.tokens.dark, "dark") },
  };
}

const kebab = (token: string) => token.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** Desktop Club CSS hooks (`--club-skin-*`) for a named skin; the default skin sets none. */
export function clubSkinCssVariables(tokens: ClubSkinTokens): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(tokens).map(([token, value]) => [`--club-skin-${kebab(token)}`, value]),
  );
}

export const CLUB_SKIN_CSS_VARIABLES: ReadonlyArray<string> = Object.keys(
  clubSkinCssVariables(CLUB_DEFAULT_SKIN_TOKENS.light),
);
