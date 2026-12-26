import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveUiLocale } from "./locales";

describe("resolveUiLocale", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("prefers desktopBridge.getPreferredSystemLanguages over pinned navigator.languages", () => {
    vi.stubGlobal("navigator", { languages: ["en-US"] });
    vi.stubGlobal("window", {
      desktopBridge: {
        getPreferredSystemLanguages: () => ["zh-Hans-CN", "en-US"],
      },
    });

    expect(resolveUiLocale("system")).toBe("zh");
  });

  it("resolves English when OS preferred language is en-US ahead of zh-Hans-CN", () => {
    vi.stubGlobal("navigator", { languages: ["zh-CN"] });
    vi.stubGlobal("window", {
      desktopBridge: {
        getPreferredSystemLanguages: () => ["en-US", "zh-Hans-CN"],
      },
    });

    expect(resolveUiLocale("system")).toBe("en");
  });

  it("falls back to navigator.languages on web when desktopBridge is absent", () => {
    vi.stubGlobal("navigator", { languages: ["zh-CN", "en-US"] });
    vi.stubGlobal("window", {});

    expect(resolveUiLocale("system")).toBe("zh");
  });

  it("honors explicit zh and en user selections regardless of system language", () => {
    vi.stubGlobal("navigator", { languages: ["en-US"] });
    vi.stubGlobal("window", {
      desktopBridge: {
        getPreferredSystemLanguages: () => ["en-US", "zh-Hans-CN"],
      },
    });

    expect(resolveUiLocale("zh")).toBe("zh");
    expect(resolveUiLocale("en")).toBe("en");
  });
});
