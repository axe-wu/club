// Adapted from opencode (MIT). Copyright (c) 2025 opencode. See LICENSE.opencode.
import type { BundledFontProvider } from "@betteroffice/docx/layout";
import {
  loadBundledFontBytes,
  resolveBundledFamilyFace,
  resolveLastResortFace,
  resolveMetricCompatFace,
  resolveScriptFallbackFace,
  type BundledFontFace,
} from "@betteroffice/fonts";

// Every face loads from the app's own files, so no font request leaves the machine. Only the
// Simplified Chinese CJK faces (NotoSansSC / NotoSerifSC) are bundled; Traditional Chinese falls
// back to NotoSansSC, while Japanese and Korean fall through to the canvas system-font fallback.

const PRUNED_CJK_FONT_FILES = new Set(["NotoSansJP-Regular.otf", "NotoSansKR-Regular.otf"]);

function normalizeBundledFace(face: BundledFontFace | undefined): BundledFontFace | undefined {
  if (!face) return undefined;
  if (face.file === "NotoSansTC-Regular.otf") {
    return resolveScriptFallbackFace("cjk-sc", false, false);
  }
  if (PRUNED_CJK_FONT_FILES.has(face.file)) {
    return undefined;
  }
  return face;
}

export function scriptFallbackFace(
  script: Parameters<typeof resolveScriptFallbackFace>[0],
  bold: boolean,
  italic: boolean,
): BundledFontFace | undefined {
  return normalizeBundledFace(resolveScriptFallbackFace(script, bold, italic));
}

/** The faces Word substitutes for a document's fonts: metric-compatible ones first, then Word's own fallbacks. */
export function wordFonts(): BundledFontProvider {
  const loader = (face: BundledFontFace | undefined) => (face ? () => loadFace(face) : undefined);

  return {
    resolve: (family, bold, italic) =>
      loader(normalizeBundledFace(resolveMetricCompatFace(family, bold, italic))),
    resolveFamily: (family, bold, italic) =>
      loader(normalizeBundledFace(resolveBundledFamilyFace(family, bold, italic))),
    resolveScriptFallback: (script, bold, italic) =>
      loader(scriptFallbackFace(script, bold, italic)),
    resolveLastResort: (family, bold, italic) => () =>
      loadFace(resolveLastResortFace(family, bold, italic, "word")),
  };
}

/** The face PowerPoint draws a family with: its metric-compatible or bundled face, else PowerPoint's substitute. */
export function presentationFace(family: string, bold: boolean, italic: boolean): BundledFontFace {
  return (
    normalizeBundledFace(resolveMetricCompatFace(family, bold, italic)) ??
    normalizeBundledFace(resolveBundledFamilyFace(family, bold, italic)) ??
    resolveLastResortFace(family, bold, italic, "powerpoint")
  );
}

/** The face Excel's cells draw a family with when it is missing: its metric-compatible or bundled face, if any. */
export function sheetFace(family: string, bold: boolean, italic: boolean) {
  return (
    normalizeBundledFace(resolveMetricCompatFace(family, bold, italic)) ??
    normalizeBundledFace(resolveBundledFamilyFace(family, bold, italic)) ??
    normalizeBundledFace(resolveBundledFamilyFace(family, bold, false)) ??
    normalizeBundledFace(resolveBundledFamilyFace(family, false, false))
  );
}

/**
 * A bundled face's bytes. The font package caches them per worker, so a face loads once per open file; the browser's
 * caches, which every worker shares, serve the files to the next.
 */
export function loadFace(face: BundledFontFace) {
  return loadBundledFontBytes(face);
}
