import type { HubMessage } from "@t3tools/contracts";

/** Adds a transcript page, keeping one entry per seq in seq order. */
export function mergeClubOutreachTranscript(
  current: ReadonlyArray<HubMessage>,
  page: ReadonlyArray<HubMessage>,
): ReadonlyArray<HubMessage> {
  if (page.length === 0) return current;
  const bySeq = new Map(current.map((message) => [message.seq, message]));
  for (const message of page) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

export function lastClubOutreachSeq(messages: ReadonlyArray<HubMessage>): number | undefined {
  return messages.at(-1)?.seq;
}

/**
 * Reads every page after `afterSeq`. The Hub pages from the opening line onward; the loop stops
 * when a page reports no more or brings nothing new.
 */
export async function loadClubOutreachTranscript(
  read: (afterSeq: number | undefined) => Promise<{
    readonly messages: ReadonlyArray<HubMessage>;
    readonly hasMore: boolean;
  }>,
  current: ReadonlyArray<HubMessage>,
): Promise<ReadonlyArray<HubMessage>> {
  let merged = current;
  for (let page = 0; page < 20; page += 1) {
    const afterSeq = lastClubOutreachSeq(merged);
    const result = await read(afterSeq);
    const next = mergeClubOutreachTranscript(merged, result.messages);
    const advanced = lastClubOutreachSeq(next) !== afterSeq;
    merged = next;
    if (!result.hasMore || !advanced) break;
  }
  return merged;
}
