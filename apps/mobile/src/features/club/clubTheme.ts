import type { ClubSkinTokens } from "@t3tools/shared/clubSkins";

import { SHEET_CORNER_RADIUS } from "../../components/ui/Sheet.types";
import {
  getMobileClubSkinTokens,
  type MobileThemeAppearance,
  type MobileThemeId,
} from "../../lib/mobileTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

function rgba(hex: string, alpha: number): string {
  const [red, green, blue] = [1, 3, 5].map((offset) =>
    Number.parseInt(hex.slice(offset, offset + 2), 16),
  );
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function mix(top: string, bottom: string, amount: number): string {
  const channel = (hex: string, offset: number) =>
    Number.parseInt(hex.slice(offset, offset + 2), 16);
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(channel(top, offset) * amount + channel(bottom, offset) * (1 - amount))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Club screen roles, all from the shared skin tokens (packages/shared/src/clubSkins.ts). */
function clubMobilePalette(t: ClubSkinTokens, appearance: MobileThemeAppearance) {
  const dark = appearance === "dark";
  return {
    canvas: t.list,
    surface: t.raised,
    surfaceSoft: mix(t.sunken, t.list, 0.5),
    surfaceRaised: t.sunken,
    surfaceOverlay: rgba(t.ink, dark ? 0.08 : 0.06),
    ink: t.ink,
    body: t.ink,
    muted: t.inkSecondary,
    hair: t.hairline,
    statusDone: t.done,
    statusRunning: t.running,
    statusRunningBg: rgba(t.running, dark ? 0.12 : 0.1),
    statusRunningBorder: rgba(t.running, dark ? 0.26 : 0.24),
    statusWaiting: t.waiting,
    statusWaitingBg: mix(t.waiting, t.raised, dark ? 0.14 : 0.12),
    statusFailed: t.failed,
    taskBadgeBg: t.accentSoft,
    taskBadgeInk: t.accentText,
    hubTaskBadgeBg: mix(t.sunken, t.list, 0.5),
    hubTaskBadgeBorder: t.hairline,
    hubTaskBadgeInk: t.ink,
    pinnedRow: mix(t.sunken, t.list, 0.4),
    // Text on a filled status colour: status colours are dark in light skins and pale in dark ones.
    onStatus: dark ? t.list : "#ffffff",
    // The unread badge is the accent, never the failed red.
    unread: t.accent,
    shadow: dark ? "#000000" : "#1c1917",
    // My messages carry an accent tint; everyone else's is neutral with a hairline.
    humanBubble: t.bubbleMine,
    humanBubbleBorder: rgba(t.accent, dark ? 0.3 : 0.2),
    agentBubble: t.bubbleOther,
    agentBubbleBorder: t.hairline,
  };
}

export type ClubMobilePalette = ReturnType<typeof clubMobilePalette>;

const palettes = new Map<string, ClubMobilePalette>();

export function getClubMobilePalette(
  themeId: MobileThemeId,
  appearance: MobileThemeAppearance,
): ClubMobilePalette {
  const key = `${themeId}:${appearance}`;
  let palette = palettes.get(key);
  if (!palette) {
    palette = clubMobilePalette(getMobileClubSkinTokens(themeId, appearance), appearance);
    palettes.set(key, palette);
  }
  return palette;
}

export function useClubMobileIsDark(): boolean {
  return useAppearancePreferences().themeAppearance === "dark";
}

export function useClubMobilePalette(): ClubMobilePalette {
  const { themeAppearance, themeIds } = useAppearancePreferences();
  return getClubMobilePalette(themeIds[themeAppearance], themeAppearance);
}

export const clubMobileSpacing = { page: 16, bubbleWidthRatio: 0.78 } as const;

/**
 * Concentric radius tokens on a 4pt grid (inner = outer - padding, min 4pt).
 * Non-pill rounded containers pair these with `borderCurve: "continuous"` on iOS.
 */
export const clubMobileRadius = {
  sheet: SHEET_CORNER_RADIUS,
  card: 16,
  control: 12,
  compact: 8,
  chip: 4,
  pill: 9999,
} as const;
