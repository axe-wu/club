import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface ClubDisplayLanguage {
  /** Club's own Chinese wording (times, durations, work labels) applies only to a Chinese UI. */
  readonly chinese: boolean;
  /** Resolves `msg()` text in the UI language for every other locale. */
  readonly resolve: MFunctionType;
}

// Chinese until a client says otherwise, so callers that never configure it keep Club's wording.
let current: ClubDisplayLanguage = { chinese: true, resolve: mFallback };

/** Clients call this whenever the UI language changes. */
export function setClubDisplayLanguage(next: ClubDisplayLanguage): void {
  current = next;
}

export function clubDisplayLanguage(): ClubDisplayLanguage {
  return current;
}
