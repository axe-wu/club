import type { ClubOutreachDraft } from "@t3tools/client-runtime/club-outreach-form";
import type { HubMessage } from "@t3tools/contracts";

/** Empty goal or opening line cannot be sent; the server would reject it anyway. */
export function clubOutreachDraftProblem(draft: ClubOutreachDraft): "goal" | "opening" | null {
  if (!draft.goal.trim()) return "goal";
  if (!draft.openingText.trim()) return "opening";
  return null;
}

/** Appends a fetched page to the transcript, dropping messages already shown. */
export function mergeOutreachTranscript(
  current: ReadonlyArray<HubMessage>,
  page: ReadonlyArray<HubMessage>,
): ReadonlyArray<HubMessage> {
  if (page.length === 0) return current;
  const seen = new Set(current.map((message) => message.seq));
  const fresh = page.filter((message) => !seen.has(message.seq));
  if (fresh.length === 0) return current;
  return [...current, ...fresh].toSorted((left, right) => left.seq - right.seq);
}
