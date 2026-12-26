import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  filterClubMentionOptions,
  formatClubAgentMention,
  isUniqueClubAgentName,
  residualClubRecipients,
  resolveClubMentions,
  searchClubMentions,
  shouldHideClubComposerModelPicker,
  updateClubMentionRecipients,
  type ClubMentionOption,
} from "./clubComposerMentions.ts";

const options: ReadonlyArray<ClubMentionOption> = [
  ["agent-p", { name: "小 P", avatarUrl: "/avatars/v1/clay/clay-04.svg" }],
  ["agent-a", { name: "小a", avatarUrl: "/avatars/v1/thumbs/thumbs-23.svg" }],
  ["agent-dup-1", { name: "同名" }],
  ["agent-dup-2", { name: "同名" }],
];

describe("clubComposerMentions", () => {
  it("resolves plain @ mentions while ignoring tilde fences, link labels, continuation blockquotes, and code spans", () => {
    expect(resolveClubMentions("请@小 P 和 @小a 分别回复。", options).recipients).toEqual([
      "agent-p",
      "agent-a",
    ]);
    const ignored = [
      "> 引用行",
      "续行 @小a 不应触发",
      "",
      "~~~",
      "@小a 在波浪围栏内",
      "~~~",
      "",
      "链接 [@小a](https://example.com) 与 `@小 P` 代码以及 @同名 都不应触发。",
    ].join("\n");
    expect(resolveClubMentions(ignored, options).recipients).toEqual([]);
  });

  it("preserves exact duplicate-named agent ids via formatted mention tokens", () => {
    const tagged = `${formatClubAgentMention("agent-dup-2", "同名")} 请处理`;
    expect(resolveClubMentions(tagged, options)).toEqual({
      text: "@同名 请处理",
      recipients: ["agent-dup-2"],
      missing: false,
    });
  });

  it("adds and removes recipients consistently", () => {
    const added = updateClubMentionRecipients("检查结果", options, ["agent-p", "agent-a"]);
    expect(resolveClubMentions(added, options).recipients).toEqual(["agent-p", "agent-a"]);
    const removed = updateClubMentionRecipients(added, options, ["agent-a"]);
    expect(resolveClubMentions(removed, options).recipients).toEqual(["agent-a"]);
  });

  it("searches unique names ignoring whitespace and supports duplicate candidates when opted in", () => {
    expect(searchClubMentions(options, "小p").map(([id]) => id)).toEqual(["agent-p"]);
    expect(searchClubMentions(options, "同名")).toEqual([]);
    expect(
      searchClubMentions(options, "同名", { includeDuplicates: true }).map(([id]) => id),
    ).toEqual(["agent-dup-1", "agent-dup-2"]);
    expect(isUniqueClubAgentName(options, "agent-p")).toBe(true);
    expect(isUniqueClubAgentName(options, "agent-dup-1")).toBe(false);
  });

  it("retains only residual recipients not already represented by text mentions", () => {
    expect(residualClubRecipients("@小 P 请看一下", ["agent-p", "agent-dup-2"], options)).toEqual([
      "agent-dup-2",
    ]);
    expect(residualClubRecipients("已删除前缀", ["agent-p"], options)).toEqual(["agent-p"]);
  });

  it("hides the composer model picker whenever a Club task targets any non-primary collaborator", () => {
    const primaryAgentId = "agent-p";
    const isHidden = (recipients: ReadonlyArray<string>, clubTaskMentionsEnabled = true) =>
      shouldHideClubComposerModelPicker({
        clubTaskMentionsEnabled,
        recipients,
        primaryAgentId,
      });

    // 未 @ 他人或仅选主责 → 显示
    expect(isHidden([])).toBe(false);
    expect(isHidden([primaryAgentId])).toBe(false);
    expect(isHidden(resolveClubMentions("@小 P 继续推进", options).recipients)).toBe(false);

    // @ 协作者（文本键入或选人芯片） → 隐藏
    expect(isHidden(["agent-a"])).toBe(true);
    expect(isHidden(resolveClubMentions("请 @小a 一起看看", options).recipients)).toBe(true);
    expect(
      isHidden(
        resolveClubMentions(`${formatClubAgentMention("agent-dup-2", "同名")} 核对一下`, options)
          .recipients,
      ),
    ).toBe(true);

    // 多选含协作者 → 隐藏
    expect(isHidden([primaryAgentId, "agent-a"])).toBe(true);
    expect(isHidden(["agent-a", "agent-dup-1"])).toBe(true);

    // 切回主责 / 清空 @ → 恢复显示
    const withCollaborator = updateClubMentionRecipients("检查结果", options, [
      primaryAgentId,
      "agent-a",
    ]);
    expect(isHidden(resolveClubMentions(withCollaborator, options).recipients)).toBe(true);
    const backToPrimary = updateClubMentionRecipients(withCollaborator, options, [primaryAgentId]);
    expect(isHidden(resolveClubMentions(backToPrimary, options).recipients)).toBe(false);
    const cleared = updateClubMentionRecipients(withCollaborator, options, []);
    expect(isHidden(resolveClubMentions(cleared, options).recipients)).toBe(false);

    // 私聊或非任务场景 → 始终保留
    expect(isHidden(["agent-a"], false)).toBe(false);
  });

  it("keeps primary agent even without modelSelection and filters unconfigured peers", () => {
    const filtered = filterClubMentionOptions(
      {
        "agent-primary": { name: "主责", avatarUrl: "", modelSelection: null },
        "agent-ready": {
          name: "A酱",
          avatarUrl: "",
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
        },
        "agent-unconfigured-dup": { name: "A酱", avatarUrl: "", modelSelection: null },
      },
      "agent-primary",
    );
    expect(filtered.map(([id]) => id)).toEqual(["agent-primary", "agent-ready"]);
    expect(isUniqueClubAgentName(filtered, "agent-ready")).toBe(true);
    expect(resolveClubMentions("@A酱 请协助", filtered).recipients).toEqual(["agent-ready"]);
    expect(
      residualClubRecipients("@A酱 请协助", ["agent-ready", "agent-unconfigured-dup"], filtered),
    ).toEqual([]);
  });
});
