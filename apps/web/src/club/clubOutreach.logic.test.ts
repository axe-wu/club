import { clubOutreachDraftFromForm } from "@t3tools/client-runtime/club-outreach-form";
import type { HubMessage, OrchestrationV2ClubOutreachForm } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { clubOutreachDraftProblem, mergeOutreachTranscript } from "./clubOutreach.logic";

const form: OrchestrationV2ClubOutreachForm = {
  targetUserId: "u-wu",
  targetName: "吴桐",
  targetAccount: "wutong",
  targetCandidates: [{ userId: "u-wu2", name: "吴桐", account: "wutong2" }],
  goal: "约周五评审",
  openingText: "你好，我是杜小宇的代理。",
  maxTurns: 15,
  maxTurnsOptions: [8, 15, 30],
  ttlHours: 24,
  ttlHoursOptions: [2, 24, 72],
  model: "gpt-5.4",
  models: [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      efforts: [
        { id: "low", label: "低" },
        { id: "high", label: "高" },
      ],
    },
    { id: "gpt-5.4-mini", label: "GPT-5.4 mini", efforts: [{ id: "medium", label: "中" }] },
    { id: "plain", label: "Plain" },
  ],
  effort: "low",
};

const message = (seq: number): HubMessage => ({
  id: `m-${seq}`,
  roomId: "r-1",
  seq,
  clientMsgId: null,
  senderKind: seq % 2 ? "agent" : "user",
  senderId: seq % 2 ? "a-1" : "u-wu",
  msgType: "text",
  body: { text: `#${seq}` },
  replyToSeq: null,
  mentions: [],
  createdAt: "2026-12-04T10:00:00.000Z",
});

describe("clubOutreach.logic", () => {
  it("blocks sending without a goal or opening line", () => {
    const draft = clubOutreachDraftFromForm(form);
    expect(clubOutreachDraftProblem(draft)).toBeNull();
    expect(clubOutreachDraftProblem({ ...draft, goal: "  " })).toBe("goal");
    expect(clubOutreachDraftProblem({ ...draft, openingText: "" })).toBe("opening");
  });

  it("merges transcript pages in order without duplicates", () => {
    const first = mergeOutreachTranscript([], [message(1), message(2)]);
    expect(mergeOutreachTranscript(first, [])).toBe(first);
    expect(mergeOutreachTranscript(first, [message(2)])).toBe(first);
    expect(
      mergeOutreachTranscript(first, [message(4), message(3)]).map((item) => item.seq),
    ).toEqual([1, 2, 3, 4]);
  });
});
