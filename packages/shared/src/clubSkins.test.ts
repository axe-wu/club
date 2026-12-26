import { describe, expect, it } from "vite-plus/test";

import {
  CLUB_DEFAULT_SKIN_TOKENS,
  CLUB_NAMED_SKINS,
  clubSkinContrast,
  clubSkinCssVariables,
  clubSkinThemeColors,
  type ClubSkinToken,
  type ClubSkinTokens,
} from "./clubSkins.ts";

const SKINS = [
  { id: "club", tokens: CLUB_DEFAULT_SKIN_TOKENS },
  ...CLUB_NAMED_SKINS.map(({ id, tokens }) => ({ id, tokens })),
].flatMap(({ id, tokens }) =>
  (["light", "dark"] as const).map((appearance) => ({
    name: `${id} ${appearance}`,
    appearance,
    tokens: tokens[appearance],
  })),
);

// [foreground, backgrounds, minimum] — the rules documented on ClubSkinTokens.
const CONTRAST_RULES: ReadonlyArray<
  readonly [ClubSkinToken, ReadonlyArray<ClubSkinToken>, number]
> = [
  [
    "ink",
    ["canvas", "list", "surface", "raised", "sunken", "bubbleMine", "bubbleOther", "accentSoft"],
    7,
  ],
  [
    "inkSecondary",
    ["list", "surface", "raised", "sunken", "bubbleMine", "bubbleOther", "accentSoft"],
    4.5,
  ],
  ["inkMuted", ["list", "surface", "raised"], 3],
  ["accent", ["list", "surface", "raised"], 3],
  ["onAccent", ["accent"], 4.5],
  ["accentText", ["list", "surface", "raised", "accentSoft", "bubbleMine"], 4.5],
  ["running", ["list", "surface", "raised"], 4.5],
  ["waiting", ["list", "surface", "raised"], 4.5],
  ["done", ["list", "surface", "raised"], 4.5],
  ["failed", ["list", "surface", "raised"], 4.5],
  ["hairline", ["list", "surface", "raised"], 1.15],
];

describe("Club skins", () => {
  it.each(SKINS)("$name meets the token contrast rules", ({ tokens }) => {
    for (const value of Object.values(tokens)) expect(value).toMatch(/^#[\da-f]{6}$/);
    for (const [foreground, backgrounds, minimum] of CONTRAST_RULES) {
      for (const background of backgrounds) {
        expect(
          clubSkinContrast(tokens[foreground], tokens[background]),
          `${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(minimum);
      }
    }
  });

  it.each(SKINS)("$name keeps adjacent planes and bubbles apart", ({ tokens }) => {
    const distinct = (...roles: ReadonlyArray<keyof ClubSkinTokens>) =>
      expect(new Set(roles.map((role) => tokens[role])).size, roles.join("/")).toBe(roles.length);
    distinct("list", "surface");
    distinct("canvas", "surface");
    distinct("bubbleMine", "bubbleOther", "surface");
    distinct("accentSoft", "list");
    // The accent never doubles as a surface.
    for (const plane of ["canvas", "list", "surface", "raised"] as const) {
      expect(tokens.accent).not.toBe(tokens[plane]);
    }
  });

  it("differ from the default in structure, not only accent", () => {
    for (const { id, tokens } of CLUB_NAMED_SKINS) {
      for (const appearance of ["light", "dark"] as const) {
        const changed = (["canvas", "list", "surface", "ink", "hairline"] as const).filter(
          (role) => tokens[appearance][role] !== CLUB_DEFAULT_SKIN_TOKENS[appearance][role],
        );
        expect(changed.length, `${id} ${appearance}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("expands tokens into app colour roles by role", () => {
    const tokens = CLUB_NAMED_SKINS[1]!.tokens.dark;
    const colors = clubSkinThemeColors(tokens, "dark");
    expect(colors.chrome).toBe(tokens.canvas);
    expect(colors.sidebar).toBe(tokens.list);
    expect(colors.canvas).toBe(tokens.surface);
    expect(colors.surfaceOverlay).toBe(tokens.raised);
    expect(colors.sidebarRowSelected).toBe(tokens.accentSoft);
    expect(colors.messageSurface).toBe(tokens.bubbleMine);
    expect(colors.error).toBe(tokens.failed);
    for (const value of Object.values(colors)) expect(value).toMatch(/^#[\da-f]{6}$/);
    expect(clubSkinCssVariables(tokens)["--club-skin-accent-soft"]).toBe(tokens.accentSoft);
  });
});
