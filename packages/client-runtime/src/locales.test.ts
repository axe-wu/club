import { describe, expect, it } from "vite-plus/test";

import { effectiveLanguageSetting, resolveLocale, resolveLocaleSelection } from "./locales.ts";

describe("effectiveLanguageSetting", () => {
  it("follows the system when an old build saved its default language", () => {
    expect(effectiveLanguageSetting({ language: "en" })).toBe("system");
    expect(effectiveLanguageSetting({ language: "zh", languageChosen: false })).toBe("system");
  });

  it("keeps a language the user picked", () => {
    expect(effectiveLanguageSetting({ language: "en", languageChosen: true })).toBe("en");
    expect(effectiveLanguageSetting({ language: "zh", languageChosen: true })).toBe("zh");
    expect(effectiveLanguageSetting({ language: "ja" })).toBe("ja");
  });

  it("resolves system to the machine language across zh and en variants", () => {
    const supported = ["en", "zh", "ja"];
    expect(resolveLocale("system", ["zh-Hans-CN", "en-US"], supported, "en")).toBe("zh");
    expect(resolveLocale("system", ["zh-Hans"], supported, "en")).toBe("zh");
    expect(resolveLocale("system", ["zh-CN", "en-US"], supported, "en")).toBe("zh");
    expect(resolveLocale("system", ["zh_CN"], supported, "en")).toBe("zh");
    expect(resolveLocale("system", ["zh-SG"], supported, "en")).toBe("zh");
    expect(resolveLocale("system", ["en-US", "zh-Hans-CN"], supported, "en")).toBe("en");
    expect(resolveLocale("system", ["fr-FR"], supported, "en")).toBe("en");
  });

  it("does not map Traditional Chinese tags to Simplified zh unless explicitly supported", () => {
    const supported = ["en", "zh", "ja"];
    expect(resolveLocale("system", ["zh-Hant-TW", "en-US"], supported, "en")).toBe("en");
    expect(resolveLocale("system", ["zh-TW"], supported, "en")).toBe("en");
    expect(resolveLocale("system", ["zh-HK", "zh-Hans-CN"], supported, "en")).toBe("zh");
  });

  it("preserves regional formatting tag while matching catalog locale", () => {
    const supported = ["en", "zh", "ja"];
    expect(resolveLocaleSelection("system", ["zh_Hans_CN"], supported, "en")).toEqual({
      catalogLocale: "zh",
      formattingLocale: "zh-Hans-CN",
    });
    expect(resolveLocaleSelection("zh", ["en-US"], supported, "en")).toEqual({
      catalogLocale: "zh",
      formattingLocale: "zh",
    });
  });
});
