const PDF_PAGE_GAP = 16;
export const PDF_MIN_ZOOM = 0.25;
export const PDF_MAX_ZOOM = 3;
const PDF_ZOOM_STEP = 0.25;

export function pdfPageWidth(viewportWidth: number, pageWidth: number, zoom: number | null) {
  const fitWidth = Math.max(1, viewportWidth - 2 * PDF_PAGE_GAP);
  return {
    scale: zoom ?? fitWidth / pageWidth,
    width: zoom === null ? fitWidth : pageWidth * zoom,
  };
}

export function stepPdfZoom(scale: number, direction: 1 | -1) {
  return Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, scale + direction * PDF_ZOOM_STEP));
}

/** Top offset of each page plus the end of the last one; ratios are height / width. */
export function pdfPageOffsets(ratios: readonly number[], width: number) {
  const result = [PDF_PAGE_GAP];
  for (const ratio of ratios)
    result.push(result[result.length - 1]! + width * ratio + PDF_PAGE_GAP);
  return result;
}

// First page whose bottom reaches the requested vertical position.
function firstPageAt(offsets: readonly number[], y: number) {
  let start = 0;
  let end = offsets.length - 1;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (offsets[mid + 1]! < y) start = mid + 1;
    else end = mid;
  }
  return start;
}

export function currentPdfPage(offsets: readonly number[], pageCount: number, scrollTop: number) {
  const top = scrollTop + PDF_PAGE_GAP + 1;
  let index = firstPageAt(offsets, top);
  if (offsets[index + 1] === top) index++;
  return Math.max(0, Math.min(pageCount - 1, index));
}

/** Pages within one viewport above and two below the visible area stay mounted. */
export function visiblePdfPages(
  ratios: readonly number[],
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number,
) {
  const start = firstPageAt(offsets, scrollTop - viewportHeight);
  const pages: { index: number; ratio: number }[] = [];
  for (
    let index = start;
    index < ratios.length && offsets[index]! <= scrollTop + viewportHeight * 3;
    index++
  ) {
    pages.push({ index, ratio: ratios[index]! });
  }
  return pages;
}

export function pdfPageScrollTop(offsets: readonly number[], index: number) {
  return Math.max(0, (offsets[index] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP);
}

/** A saved offset was taken at `savedWidth`; a reloaded document can have fewer or shorter pages. */
export function pdfRestoredScrollTop(
  ratios: readonly number[],
  width: number,
  view: { page: number; offset: number },
  savedWidth = width,
) {
  const page = Math.min(view.page, ratios.length - 1);
  const offsets = pdfPageOffsets(ratios, width);
  return (
    offsets[page]! -
    PDF_PAGE_GAP +
    Math.min((view.offset * width) / savedWidth, Math.max(0, width * ratios[page]! - 1))
  );
}

export function pdfPageText(
  items: readonly ({ str: string; hasEOL: boolean } | { type: string })[],
) {
  return items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
}

// Match typeset quotes and hyphens with their keyboard equivalents.
function foldPdfFindCharacters(text: string) {
  return text
    .replace(/\u2010/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"');
}

// Chinese and Japanese text has no word spaces, so a line end between ideographs or kana joins
// them, as pdf.js's own find does. A space the document itself holds still counts. \p{Ideographic}
// leaves out the iteration marks 々 and 〻, small katakana and halfwidth katakana.
const CJK = /[\p{Ideographic}\u3005\u303b\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/u;
const CJK_WRAP = new RegExp(`(${CJK.source})\n(?=${CJK.source})`, "gu");

/**
 * Lowercased search text with each whitespace run, line ends included, read as one space, except a
 * line end between ideographs or kana, which is dropped, as is a hyphen that ends a line between
 * letters, as pdf.js's own find does. `owner` maps each UTF-16 code unit back to the run it came
 * from.
 */
function pdfFindText(runs: readonly string[]) {
  const chars = runs.flatMap((run, index) =>
    Array.from(foldPdfFindCharacters(run.toLowerCase()), (char) => ({ char, run: index })),
  );
  let text = "";
  let last = "";
  const owner: number[] = [];
  for (let index = 0; index < chars.length; index++) {
    const { char, run } = chars[index]!;
    if (char === "\n" && CJK.test(last) && CJK.test(chars[index + 1]?.char ?? "")) continue;
    // Any other line-end hyphen after a non-space keeps its hyphen and drops the line end.
    if (char === "\n" && chars[index - 1]?.char === "-" && /\S/.test(text.at(-2) ?? " ")) continue;
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " ";
        last = " ";
        owner.push(run);
      }
    } else if (
      char === "-" &&
      chars[index + 1]?.char === "\n" &&
      /\p{L}/u.test(last) &&
      /\p{L}/u.test(chars[index + 2]?.char ?? "")
    ) {
      index++;
    } else {
      text += char;
      last = char;
      for (let unit = 0; unit < char.length; unit++) owner.push(run);
    }
  }
  return { text, owner };
}

/** Whether a page's text holds the query, under the same rules as `pdfFindMatchRuns`, without
 * mapping characters back to runs: the page scan checks every page on each query. */
export function pdfFindIncludes(text: string, query: string) {
  const needle = foldPdfFindCharacters(query.toLowerCase()).replace(/\s+/g, " ");
  if (!needle.trim()) return false;
  if (!needle.includes(" ") && !/[^\x00-\x7f]/.test(text) && !text.includes("-\n")) {
    return text.toLowerCase().includes(needle);
  }
  return foldPdfFindCharacters(text.toLowerCase())
    .replace(/(\p{L})-\n(?=\p{L})/gu, "$1")
    .replace(CJK_WRAP, "$1")
    .replace(/(\S-)\n/gu, "$1")
    .replace(/\s+/g, " ")
    .includes(needle);
}

/** Which text runs hold part of a case-insensitive match, when pdf.js splits words across spans. */
export function pdfFindMatchRuns(runs: readonly string[], query: string) {
  const { text, owner } = pdfFindText(runs);
  const needle = foldPdfFindCharacters(query.toLowerCase()).replace(/\s+/g, " ");
  const hits = runs.map(() => false);
  if (!needle.trim()) return hits;
  for (
    let match = text.indexOf(needle);
    match !== -1;
    match = text.indexOf(needle, match + needle.length)
  )
    for (let index = match; index < match + needle.length; index++) hits[owner[index]!] = true;
  return hits;
}
