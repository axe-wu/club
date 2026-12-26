import { describe, expect, it } from "vite-plus/test";

import {
  lastClubOutreachSeq,
  loadClubOutreachTranscript,
  mergeClubOutreachTranscript,
} from "./clubOutreachTranscript";
import { makeHubMessage } from "./clubTestFixtures";

const message = (seq: number, text = `m${seq}`) =>
  makeHubMessage({
    id: `id-${seq}`,
    roomId: "r-1",
    seq,
    senderKind: seq % 2 === 1 ? "agent" : "user",
    senderId: seq % 2 === 1 ? "a-1" : "u-1",
    body: { text },
    createdAt: "2026-12-04T10:00:00.000Z",
  });

describe("clubOutreachTranscript", () => {
  it("merges deduplicated pages, paginates after last seen seq, and stops on stalled hasMore", async () => {
    const merged = mergeClubOutreachTranscript(
      [message(1), message(2)],
      [message(2, "edited"), message(4), message(3)],
    );
    expect(merged.map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    expect(lastClubOutreachSeq(merged)).toBe(4);
    expect(lastClubOutreachSeq([])).toBeUndefined();

    const calls: Array<number | undefined> = [];
    const pages = [
      { messages: [message(1), message(2)], hasMore: true },
      { messages: [message(3)], hasMore: false },
    ];
    const paginated = await loadClubOutreachTranscript(async (afterSeq) => {
      calls.push(afterSeq);
      return pages.shift() ?? { messages: [], hasMore: false };
    }, []);
    expect(calls).toEqual([undefined, 2]);
    expect(paginated.map((item) => item.seq)).toEqual([1, 2, 3]);

    let stallCalls = 0;
    const stalled = await loadClubOutreachTranscript(async () => {
      stallCalls += 1;
      return { messages: [message(1)], hasMore: true };
    }, [message(1)]);
    expect(stallCalls).toBe(1);
    expect(stalled).toHaveLength(1);
  });
});
