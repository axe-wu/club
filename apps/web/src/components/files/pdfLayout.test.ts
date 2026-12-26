import { expect, it } from "vite-plus/test";
import {
  currentPdfPage,
  pdfFindIncludes,
  pdfFindMatchRuns,
  pdfPageOffsets,
  pdfPageScrollTop,
  stepPdfZoom,
  visiblePdfPages,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
} from "./pdfLayout";

it("keeps the active page and the visible range consistent at page boundaries", () => {
  const ratios = [1, 2, 1];
  const offsets = pdfPageOffsets(ratios, 100);
  const current = (top: number) => currentPdfPage(offsets, ratios.length, top);
  const second = pdfPageScrollTop(offsets, 1);
  expect(current(second - 2)).toBe(0);
  expect(current(second - 1)).toBe(1);
  expect(current(offsets.at(-1)! + 1)).toBe(2);
  expect(currentPdfPage([0], 0, 0)).toBe(0);
  const pages = (top: number) =>
    visiblePdfPages(ratios, offsets, top, 20).map((page) => page.index);
  expect(pages(offsets[1]! + 20)).toEqual([0, 1]);
  expect(pages(offsets[1]! + 21)).toEqual([1]);
  expect(pages(offsets[2]! - 60)).toEqual([1, 2]);
});

it.each([
  ["物业\n管理", "物业管理", true],
  ["物业 管理", "物业管理", false],
  ["人\n々", "人々", true],
  ["ｶ\nﾅ", "ｶﾅ", true],
  ["AB‐\n123", "AB-123", true],
  ["inter-\nnational", "international", true],
  ["Manual", "manual", true],
] as const)("agrees on page search and highlighted runs for %s", (text, query, expected) => {
  expect(pdfFindIncludes(text, query)).toBe(expected);
  const runs = text.split(/(\n)/);
  expect(pdfFindMatchRuns(runs, query)).toEqual(runs.map((run) => expected && run !== "\n"));
});

it("bounds zoom steps even when fit width starts outside the zoom range", () => {
  expect(stepPdfZoom(4, -1)).toBe(PDF_MAX_ZOOM);
  expect(stepPdfZoom(0.1, -1)).toBe(PDF_MIN_ZOOM);
});
