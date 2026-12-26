import { describe, expect, it } from "vite-plus/test";

import { presentationFace, scriptFallbackFace, sheetFace, wordFonts } from "./fonts";

describe("office fonts slimming", () => {
  it("retains both Simplified Chinese faces (NotoSansSC and NotoSerifSC)", () => {
    expect(presentationFace("Microsoft YaHei", false, false).file).toBe("NotoSansSC-Regular.otf");
    expect(presentationFace("SimSun", false, false).file).toBe("NotoSerifSC-Regular.otf");
    expect(presentationFace("宋体", false, false).file).toBe("NotoSerifSC-Regular.otf");
    expect(scriptFallbackFace("cjk-sc", false, false)?.file).toBe("NotoSansSC-Regular.otf");
  });

  it("maps Traditional Chinese to NotoSansSC and omits pruned JP/KR bundled faces", () => {
    expect(presentationFace("Microsoft JhengHei", false, false).file).toBe(
      "NotoSansSC-Regular.otf",
    );
    expect(scriptFallbackFace("cjk-tc", false, false)?.file).toBe("NotoSansSC-Regular.otf");
    expect(scriptFallbackFace("cjk-jp", false, false)).toBeUndefined();
    expect(scriptFallbackFace("cjk-kr", false, false)).toBeUndefined();
    expect(sheetFace("MS Gothic", false, false)).toBeUndefined();
    expect(sheetFace("Malgun Gothic", false, false)).toBeUndefined();

    const provider = wordFonts();
    expect(provider.resolve("Microsoft JhengHei", false, false)).toBeDefined();
    expect(provider.resolve("MS Gothic", false, false)).toBeUndefined();
    expect(provider.resolve("Malgun Gothic", false, false)).toBeUndefined();
    expect(provider.resolveScriptFallback?.("cjk-tc", false, false)).toBeDefined();
    expect(provider.resolveScriptFallback?.("cjk-jp", false, false)).toBeUndefined();
    expect(provider.resolveScriptFallback?.("cjk-kr", false, false)).toBeUndefined();
  });
});
