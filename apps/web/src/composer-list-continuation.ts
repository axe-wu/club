import {
  listContinuationForEnter as continueList,
  listIndentForTab as indentList,
  listOutdentForTab as outdentList,
} from "@t3tools/client-runtime/composer-list-continuation";
import { splitPromptIntoComposerSegments } from "./composer-editor-mentions";

export {
  nextOrderedMarkerText,
  type ComposerListEdit,
} from "@t3tools/client-runtime/composer-list-continuation";

function inlineTokenRanges(value: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const segment of splitPromptIntoComposerSegments(value)) {
    const end = offset + (segment.type === "text" ? segment.text : segment.source).length;
    if (segment.type !== "text") ranges.push({ start: offset, end });
    offset = end;
  }
  return ranges;
}

export const listContinuationForEnter = (value: string, cursor: number) =>
  continueList(value, cursor, inlineTokenRanges(value));
export const listIndentForTab = (value: string, start: number, end: number) =>
  indentList(value, start, end, inlineTokenRanges(value));
export const listOutdentForTab = (value: string, start: number, end: number) =>
  outdentList(value, start, end, inlineTokenRanges(value));
