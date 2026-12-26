import { describe, expect, it, vi } from "vite-plus/test";

vi.mock(import("./state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { themeServerEnvironmentThemesAtom: Atom.make([]) } as never;
});

import {
  applyThemePalette,
  CUSTOM_THEMES_STORAGE_KEY,
  getCustomThemes,
  getThemeDefinition,
  invalidateCustomThemes,
  isKnownThemePreference,
  parseThemeHalves,
} from "./themePalette";

function stubBrowser(storage: Record<string, string> = {}) {
  const properties = new Map<string, string>();
  const dataset: Record<string, string> = {};
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: { getItem: (key: string) => storage[key] ?? null },
    }),
  );
  vi.stubGlobal("document", {
    documentElement: {
      dataset,
      style: {
        setProperty: (name: string, value: string) => properties.set(name, value),
        removeProperty: (name: string) => properties.delete(name),
      },
    },
  });
  invalidateCustomThemes();
  return { properties, dataset };
}

describe("desktop Club skins", () => {
  it("resolves retired built-in ids to their nearest skin and drops the retired ChatGPT copy", () => {
    stubBrowser({
      [CUSTOM_THEMES_STORAGE_KEY]: JSON.stringify([
        { id: "club-codex", label: "ChatGPT", appearance: "light", colors: {} },
        { id: "mine", label: "Mine", appearance: "light", colors: {} },
      ]),
    });
    expect(getThemeDefinition("grove")?.id).toBe("paper");
    expect(getThemeDefinition("t3-chat-dark")?.id).toBe("paper");
    expect(getThemeDefinition("ocean")?.id).toBe("deepsea");
    expect(getThemeDefinition("club-codex")).toBeNull();
    expect(isKnownThemePreference("club-codex")).toBe(false);
    expect(getCustomThemes().map(({ id }) => id)).toEqual(["mine"]);
    expect(parseThemeHalves(JSON.stringify({ light: "iris", dark: "club-codex" }))).toEqual({
      light: "deepsea",
    });
  });

  it("sets Club skin hooks for a named skin and clears them for the default", () => {
    const { properties, dataset } = stubBrowser();
    applyThemePalette("graphite", "dark");
    expect(dataset.themeId).toBe("graphite");
    expect(dataset.clubSkin).toBe("graphite");
    expect(properties.get("--club-skin-list")).toBe("#0c0c0c");
    expect(properties.get("--app-theme-sidebar")).toBe("#0c0c0c");
    applyThemePalette("system", "dark");
    expect(dataset.themeId).toBeUndefined();
    expect(dataset.clubSkin).toBeUndefined();
    expect([...properties.keys()].filter((name) => name.startsWith("--club-skin-"))).toEqual([]);
  });
});
