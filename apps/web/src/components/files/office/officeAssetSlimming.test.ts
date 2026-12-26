import { describe, expect, it } from "vite-plus/test";

import {
  stripPrunedCjkFontEntries,
  stripUnusedDocxWasmUrls,
} from "../../../../vite/officeAssetSlimming";

describe("officeAssetSlimming", () => {
  it("strips unused docx parse/layout/opc WASM URLs while keeping docx_edit_bg.wasm", () => {
    const input = [
      'const parse = () => new URL("./generated/parse/docx_parse_bg.wasm", import.meta.url);',
      'const layout = () => new URL("./generated/layout/docx_layout_bg.wasm", import.meta.url);',
      'const opc = () => new URL("./generated/opc/ooxml_opc_bg.wasm", import.meta.url);',
      'const edit = () => new URL("./generated/edit/docx_edit_bg.wasm", import.meta.url);',
    ].join("\n");

    const output = stripUnusedDocxWasmUrls(input);

    expect(output).not.toContain("docx_parse_bg.wasm");
    expect(output).not.toContain("docx_layout_bg.wasm");
    expect(output).not.toContain("ooxml_opc_bg.wasm");
    expect(output).toContain('new URL("./generated/edit/docx_edit_bg.wasm", import.meta.url)');
  });

  it("keeps Simplified Chinese NotoSansSC and NotoSerifSC while pruning TC/JP/KR entries", () => {
    const input = `var CJK_FONT_ASSET_URLS = {
  "NotoSansJP-Regular.otf": () => new URL("../assets/NotoSansJP-Regular.otf", import.meta.url),
  "NotoSansKR-Regular.otf": () => new URL("../assets/NotoSansKR-Regular.otf", import.meta.url),
  "NotoSansSC-Regular.otf": () => new URL("../assets/NotoSansSC-Regular.otf", import.meta.url),
  "NotoSansTC-Regular.otf": () => new URL("../assets/NotoSansTC-Regular.otf", import.meta.url),
  "NotoSerifSC-Regular.otf": () => new URL("../assets/NotoSerifSC-Regular.otf", import.meta.url)
};`;

    const output = stripPrunedCjkFontEntries(input);

    expect(output).toContain("NotoSansSC-Regular.otf");
    expect(output).toContain("NotoSerifSC-Regular.otf");
    expect(output).not.toContain("NotoSansTC-Regular.otf");
    expect(output).not.toContain("NotoSansJP-Regular.otf");
    expect(output).not.toContain("NotoSansKR-Regular.otf");
  });
});
