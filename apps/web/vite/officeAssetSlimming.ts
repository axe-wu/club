import type { Plugin } from "vite-plus";

const BETTEROFFICE_DOCX_MODULE = /[@\\/]betteroffice[/\\]docx[/\\]/;
const BETTEROFFICE_FONTS_CJK_MODULE = /[@\\/]betteroffice[/\\]fonts-cjk[/\\]/;

// Word preview runs solely on docx_edit_bg.wasm via createYrsSession; these three
// standalone WASM binaries are pulled in only by unused save/standalone-layout exports.
const UNUSED_DOCX_WASM_URL_PATTERN =
  /new URL\(\s*["']\.\/generated\/(?:parse\/docx_parse_bg|layout\/docx_layout_bg|opc\/ooxml_opc_bg)\.wasm["']\s*,\s*import\.meta\.url\s*\)/g;

const PRUNED_CJK_FONT_ENTRY_PATTERN =
  /^\s*["']NotoSans(?:TC|JP|KR)-Regular\.otf["']\s*:\s*\(\)\s*=>\s*new URL\([^)]+\),?\r?\n?/gm;

export function stripUnusedDocxWasmUrls(code: string): string {
  return code.replace(
    UNUSED_DOCX_WASM_URL_PATTERN,
    'new URL("data:application/octet-stream,", "https://unused.invalid/")',
  );
}

export function stripPrunedCjkFontEntries(code: string): string {
  return code.replace(PRUNED_CJK_FONT_ENTRY_PATTERN, "");
}

export function officeAssetSlimmingPlugin(): Plugin {
  return {
    name: "t3code:office-asset-slimming",
    apply: "build",
    transform(code, id) {
      if (BETTEROFFICE_DOCX_MODULE.test(id)) {
        const next = stripUnusedDocxWasmUrls(code);
        return next === code ? null : { code: next, map: null };
      }
      if (BETTEROFFICE_FONTS_CJK_MODULE.test(id)) {
        const next = stripPrunedCjkFontEntries(code);
        return next === code ? null : { code: next, map: null };
      }
      return null;
    },
  };
}
