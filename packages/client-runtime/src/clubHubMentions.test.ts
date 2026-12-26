import { describe, expect, it } from "vite-plus/test";

import {
  clubNameMatcher,
  hasUnreadClubMention,
  rebaseHubDraftMentions,
  resolveComposerMentions,
  splitClubHubMentions,
} from "./clubHubMentions.ts";

describe("resolveComposerMentions", () => {
  it("resolveComposerMentions 只认带边界的 @名称，草稿恢复后仍带上提及", () => {
    const candidates = [
      { actorKind: "agent" as const, actorId: "a1", name: "Ann" },
      { actorKind: "agent" as const, actorId: "a2", name: "Anna" },
      { actorKind: "user" as const, actorId: "u1", name: "小王" },
    ];
    expect(resolveComposerMentions("请 @Anna 和 ＠小王，看下", candidates)).toEqual([
      { actorKind: "agent", actorId: "a2" },
      { actorKind: "user", actorId: "u1" },
    ]);
    expect(resolveComposerMentions("@Annabel 不算", candidates)).toEqual([]);
    expect(
      resolveComposerMentions("邮件 ops@Ann.com 和 https://example.com/@Ann", candidates),
    ).toEqual([]);
    const namesakes = [...candidates, { actorKind: "agent" as const, actorId: "a3", name: "Ann" }];
    expect(resolveComposerMentions("@Ann 处理一下", namesakes)).toEqual([]);
    expect(
      resolveComposerMentions("@Ann 处理一下", namesakes, [{ ...namesakes[3]!, start: 0 }]),
    ).toEqual([{ actorKind: "agent", actorId: "a3" }]);
    const picked = [{ ...namesakes[3]!, start: 0 }];
    const shifted = rebaseHubDraftMentions("@Ann 处理一下", "请 @Ann 处理一下", picked);
    expect(resolveComposerMentions("请 @Ann 处理一下", namesakes, shifted)).toEqual([
      { actorKind: "agent", actorId: "a3" },
    ]);
    const deleted = rebaseHubDraftMentions("@Ann 处理一下", "处理一下", picked);
    expect(resolveComposerMentions("@Ann 处理一下", namesakes, deleted)).toEqual([]);
    expect(
      resolveComposerMentions("@Ann @Ann", namesakes, [
        { ...namesakes[3]!, start: 0 },
        { ...namesakes[0]!, start: 5 },
      ]),
    ).toEqual([
      { actorKind: "agent", actorId: "a3" },
      { actorKind: "agent", actorId: "a1" },
    ]);
    const longerNames = [
      ...candidates,
      { actorKind: "agent" as const, actorId: "a4", name: "Ann Lee" },
    ];
    expect(resolveComposerMentions("@Ann Lee 处理一下", longerNames)).toEqual([
      { actorKind: "agent", actorId: "a4" },
    ]);
  });
});

describe("hasUnreadClubMention", () => {
  const me = "u1";
  const message = (
    seq: number | null,
    senderId: string,
    mentionId: string,
    senderKind = "user",
  ) => ({
    seq,
    senderKind,
    senderId,
    mentions: [{ actorKind: "user" as const, actorId: mentionId }],
  });

  it("只认未读、已提交、他人发出且 @ 本人的消息", () => {
    expect(hasUnreadClubMention(me, 1, [message(2, "u2", me)])).toBe(true);
    expect(hasUnreadClubMention(me, 2, [message(2, "u2", me)])).toBe(false);
    expect(hasUnreadClubMention(me, 0, [message(null, "u2", me)])).toBe(false);
    expect(hasUnreadClubMention(me, 0, [message(3, me, me)])).toBe(false);
    expect(hasUnreadClubMention(me, 0, [message(3, me, me, "agent")])).toBe(true);
    expect(hasUnreadClubMention(me, 0, [message(3, "u2", "u3")])).toBe(false);
    expect(
      hasUnreadClubMention(me, 0, [
        {
          seq: 4,
          senderKind: "user",
          senderId: "u2",
          mentions: [{ actorKind: "agent", actorId: me }],
        },
      ]),
    ).toBe(false);
  });
});

it("keeps literal matches and limits fuzzy pinyin to Chinese names and longer queries", () => {
  expect(clubNameMatcher("alice")("李测")).toBe(false);
  expect(clubNameMatcher("xiewei")("解伟")).toBe(true);
  expect(clubNameMatcher("zl")("查理")).toBe(true);
  expect(clubNameMatcher("shan")("单明")).toBe(true);
  expect(clubNameMatcher("AJ")("A酱")).toBe(true);
  expect(clubNameMatcher("zhngsan")("张三")).toBe(true);
  expect(clubNameMatcher("zs")("张四")).toBe(true);
  expect(clubNameMatcher("zx")("张三")).toBe(false);
  expect(clubNameMatcher("alic")("Alice")).toBe(true);
  expect(clubNameMatcher("alce")("Alice")).toBe(false);
});

describe("splitClubHubMentions", () => {
  it("highlights only known members with longest-match and composer-aligned boundaries", () => {
    expect(
      splitClubHubMentions("@乐迪Pro 和 @乐迪 看下（＠李四）", ["乐迪", "乐迪Pro", "李四"]),
    ).toEqual([
      { text: "@乐迪Pro", mention: true, offset: 0 },
      { text: " 和 ", mention: false, offset: 6 },
      { text: "@乐迪", mention: true, offset: 9 },
      { text: " 看下（", mention: false, offset: 12 },
      { text: "＠李四", mention: true, offset: 16 },
      { text: "）", mention: false, offset: 19 },
    ]);
    expect(
      splitClubHubMentions("mail ops@Ann.com https://a.co/@Ann @Annabel @路人", ["Ann"]),
    ).toEqual([
      { text: "mail ops@Ann.com https://a.co/@Ann @Annabel @路人", mention: false, offset: 0 },
    ]);
  });
});
