import { describe, expect, it } from "vite-plus/test";

import {
  resolveAppearancePreferences,
  resolveComposerTextRole,
  scaleTextMetrics,
} from "./appearancePreferences";

describe("appearancePreferences", () => {
  it("migrates the legacy markdownFontSize key to baseFontSize", () => {
    expect(resolveAppearancePreferences({ markdownFontSize: 18 }).baseFontSize).toBe(18);
    expect(
      resolveAppearancePreferences({ baseFontSize: 16, markdownFontSize: 18 }).baseFontSize,
    ).toBe(16);
  });

  it("scales the iOS composer text with the system text size", () => {
    const body = { fontSize: 16, lineHeight: 23 };
    expect(resolveComposerTextRole(body, 1, "ios")).toEqual(body);
    expect(resolveComposerTextRole(body, 2.643, "ios")).toEqual({
      fontSize: 16 * 2.643,
      lineHeight: 23 * 2.643,
    });
    expect(resolveComposerTextRole(body, 2.643, "android")).toEqual(body);
  });

  it("scales absolute Club text metrics by the chosen text size", () => {
    const title = { fontSize: 17, lineHeight: 22, fontWeight: "600" as const };
    expect(scaleTextMetrics(title, 16)).toBe(title);
    expect(scaleTextMetrics(title, 20)).toEqual({
      fontSize: 21,
      lineHeight: 28,
      fontWeight: "600",
    });
    expect(scaleTextMetrics(title, 14)).toEqual({
      fontSize: 15,
      lineHeight: 19,
      fontWeight: "600",
    });
    expect(scaleTextMetrics({ lineHeight: 20 }, 18)).toEqual({ lineHeight: 23 });
    const colorOnly: { color: string; fontSize?: number } = { color: "red" };
    expect(scaleTextMetrics(colorOnly, 20)).toBe(colorOnly);
    // Out-of-range stored sizes clamp like every other text role.
    expect(scaleTextMetrics({ fontSize: 16 }, 40)).toEqual({ fontSize: 22 });
  });
});
