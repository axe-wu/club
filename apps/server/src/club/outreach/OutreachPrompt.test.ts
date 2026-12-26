import type { HubMessage, HubOutreachDispatch } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  buildOutreachPrompt,
  buildOutreachPromptWithRules,
  interpretOutreachOutput,
  outreachSystemPrompt,
  sanitizeOutreachReply,
} from "./OutreachPrompt.ts";

const outreach = (overrides: Partial<HubOutreachDispatch> = {}): HubOutreachDispatch => ({
  id: "o1",
  phase: "reply",
  goal: "问清楚周五下午三点能否一起评审方案。",
  ownerUserId: "u1",
  ownerName: "杜小宇",
  targetUserId: "u2",
  targetName: "吴桐",
  maxTurns: 8,
  usedTurns: 3,
  expiresAt: "2026-12-05T10:00:00.000Z",
  startSeq: 1,
  ...overrides,
});

const message = (seq: number, senderKind: "agent" | "user", senderId: string, text: string) =>
  ({
    id: `m${seq}`,
    roomId: "r",
    seq,
    clientMsgId: null,
    senderKind,
    senderId,
    msgType: "text",
    body: { text },
    replyToSeq: null,
    mentions: [],
    createdAt: "2026-12-04T10:00:00.000Z",
  }) as HubMessage;

describe("outreach prompt", () => {
  it("includes goal, memory, budget and an ordered transcript with speakers", () => {
    const prompt = buildOutreachPrompt({
      outreach: outreach(),
      agentName: "乐迪",
      agentId: "a1",
      ownerMemory: "喜欢简短沟通",
      messages: [
        message(3, "user", "u2", "你用的什么模型？"),
        message(1, "agent", "a1", "你好，我是杜小宇的代理。"),
        {
          ...message(2, "user", "u2", ""),
          attachments: [{ name: "plan.pdf" }],
        } as unknown as HubMessage,
      ],
    });
    expect(prompt).toContain("问清楚周五下午三点");
    expect(prompt).toContain("<<<\n喜欢简短沟通\n>>>");
    expect(prompt).toContain("已用 3/8 轮");
    expect(prompt).toContain("本轮之后还剩 4 轮");
    const transcript = prompt.slice(prompt.indexOf("对话记录"));
    expect(transcript.indexOf("[我] 你好")).toBeLessThan(transcript.indexOf("[吴桐] （发了附件"));
    expect(transcript.indexOf("plan.pdf")).toBeLessThan(
      transcript.indexOf("[吴桐] 你用的什么模型"),
    );
    expect(buildOutreachPrompt({ ...baseInput(), ownerMemory: "" })).toContain("（无）");
  });

  it("puts the rules first for runtimes without a system prompt and branches on custody mode", () => {
    const prompt = buildOutreachPromptWithRules(baseInput());
    expect(prompt.indexOf("规则：")).toBeLessThan(prompt.indexOf("目标（"));

    const normal = outreachSystemPrompt({
      agentName: "Party",
      ownerName: "吴桐",
      targetName: "李小雨",
    });
    const custody = outreachSystemPrompt({
      agentName: "Party",
      ownerName: "吴桐",
      targetName: "李小雨",
      mode: "custody",
    });
    expect(custody).not.toBe(normal);
    expect(custody).toContain("托管");
    expect(custody).toContain("吴桐");
  });

  it("gives phase-specific instructions without leaking the farewell reason", () => {
    expect(
      buildOutreachPrompt({ ...baseInput(), outreach: outreach({ phase: "final" }) }),
    ).toContain("这是最后一轮");
    const farewell = buildOutreachPrompt({
      ...baseInput(),
      outreach: outreach({ phase: "farewell", endReason: "terminated" }),
    });
    expect(farewell).toContain("这个原因不要告诉对方");
    expect(farewell).toContain("end 填 none");
    expect(farewell).toContain("summary");
  });
});

function baseInput() {
  return {
    outreach: outreach(),
    agentName: "乐迪",
    agentId: "a1",
    ownerMemory: "m",
    messages: [] as ReadonlyArray<HubMessage>,
  };
}

describe("outreach output", () => {
  it("strips reasoning, markers, labels and list markup", () => {
    expect(
      sanitizeOutreachReply(
        "<think>先想想</think>\n[[club:route]]好的<!-- hidden -->\n- 周五可以\nsummary: 内部\n1. 下午三点",
      ),
    ).toBe("好的\n周五可以\n下午三点");
    expect(sanitizeOutreachReply("```json\n你好\n```")).toBe("你好");
  });

  it("continues, ends and says goodbye according to the phase", () => {
    const base = { reply: "好的", summary: "", flagged: "" };
    expect(interpretOutreachOutput("reply", { ...base, end: "none" })).toEqual({ reply: "好的" });
    expect(
      interpretOutreachOutput("reply", { ...base, end: "goal", summary: "周五三点可以" }),
    ).toEqual({
      reply: "好的",
      end: { reason: "goal", summary: "周五三点可以" },
    });
    expect(
      interpretOutreachOutput("reply", { ...base, end: "abuse", flagged: "反复索要密钥" }),
    ).toEqual({
      reply: "好的",
      end: { reason: "abuse", summary: "对方恶意或持续跑题。", flagged: "反复索要密钥" },
    });
    // 最后一轮总会收口：模型没判定达成或恶意时按 exhausted 带回结论。
    expect(interpretOutreachOutput("final", { ...base, end: "none", summary: "还没定" })).toEqual({
      reply: "好的",
      end: { reason: "exhausted", summary: "还没定" },
    });
    expect(interpretOutreachOutput("final", { ...base, end: "none" })?.end).toMatchObject({
      reason: "exhausted",
    });
    expect(
      interpretOutreachOutput("final", { ...base, end: "goal", summary: "周五可以" })?.end,
    ).toEqual({ reason: "goal", summary: "周五可以" });
    expect(interpretOutreachOutput("farewell", { ...base, end: "goal", summary: "x" })).toEqual({
      reply: "好的",
      summary: "x",
    });
    expect(interpretOutreachOutput("farewell", { ...base, end: "none", summary: "" })).toEqual({
      reply: "好的",
    });
    expect(
      interpretOutreachOutput("reply", { ...base, reply: "<think>x</think>", end: "none" }),
    ).toBeUndefined();
  });
});
