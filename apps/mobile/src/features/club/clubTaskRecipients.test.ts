import { describe, expect, it } from "vite-plus/test";

import {
  deriveClubTaskMemberIds,
  inviteClubRecipient,
  resolvePersistedRecipientsAfterSend,
  selectSingleClubRecipient,
  toggleClubRecipientMulti,
} from "./clubTaskRecipients";

const OPTIONS = [
  ["agent-kobe", { name: "Kobe", avatarUrl: "" }],
  ["agent-a", { name: "A酱", avatarUrl: "" }],
  ["agent-p", { name: "小P", avatarUrl: "" }],
] as const;

const VALID_IDS = new Set(OPTIONS.map(([id]) => id));

describe("clubTaskRecipients", () => {
  it("任务成员条按主责、已加入 participant、当前新拉入收件人去重排序", () => {
    expect(
      deriveClubTaskMemberIds({
        primaryAgentId: "agent-kobe",
        participantAgentIds: ["agent-p", "agent-kobe"],
        selectedAgentIds: ["agent-a", "agent-p"],
        options: OPTIONS,
      }),
    ).toEqual(["agent-kobe", "agent-p", "agent-a"]);
  });

  it("覆盖拉入 A 酱 → 连续两条发给 A 酱 → 切到 Kobe → 再切回 A 酱的完整流转", () => {
    // 1. 初始仅主责 Kobe，拉入 A 酱后直接选中 A 酱
    const afterInvite = inviteClubRecipient({
      targetAgentId: "agent-a",
      currentShown: ["agent-kobe"],
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(afterInvite).toEqual(["agent-a"]);

    // 2. 第一条发给 A 酱后，收件人保持为 A 酱，不回弹 Kobe
    const afterFirstSend = resolvePersistedRecipientsAfterSend({
      clubTaskSupportsMentions: true,
      combinedRecipients: afterInvite,
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(afterFirstSend).toEqual(["agent-a"]);

    // 3. 第二条继续发给 A 酱后，依然保持 A 酱
    const afterSecondSend = resolvePersistedRecipientsAfterSend({
      clubTaskSupportsMentions: true,
      combinedRecipients: afterFirstSend ?? [],
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(afterSecondSend).toEqual(["agent-a"]);

    // 4. 用户主动单点切到 Kobe（默认主责归一化为空数组）
    const switchedToKobe = selectSingleClubRecipient({
      targetAgentId: "agent-kobe",
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(switchedToKobe).toEqual([]);
    expect(
      resolvePersistedRecipientsAfterSend({
        clubTaskSupportsMentions: true,
        combinedRecipients: ["agent-kobe"],
        primaryAgentId: "agent-kobe",
        validAgentIds: VALID_IDS,
      }),
    ).toEqual([]);

    // 5. 再切回 A 酱
    const switchedBackToA = selectSingleClubRecipient({
      targetAgentId: "agent-a",
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(switchedBackToA).toEqual(["agent-a"]);
  });

  it("多选模式支持同时 @ 多人、在多人态继续拉人追加、取消到 0 人时安全回落主责", () => {
    // 默认主责态点选 A 酱：直接切到 A 酱（不强行保留 Kobe）
    const pickPeer = toggleClubRecipientMulti({
      agentId: "agent-a",
      currentShown: ["agent-kobe"],
      explicitSelected: [],
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(pickPeer).toEqual(["agent-a"]);

    // 再勾选 Kobe：进入多人多选态
    const multi = toggleClubRecipientMulti({
      agentId: "agent-kobe",
      currentShown: pickPeer,
      explicitSelected: pickPeer,
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(multi).toEqual(["agent-a", "agent-kobe"]);

    // 多人态通过「+ 拉人」追加小P
    const invitedInMulti = inviteClubRecipient({
      targetAgentId: "agent-p",
      currentShown: multi,
      primaryAgentId: "agent-kobe",
      validAgentIds: VALID_IDS,
    });
    expect(invitedInMulti).toEqual(["agent-a", "agent-kobe", "agent-p"]);

    // 取消最后一个显式选中的同伴，安全回落到默认主责（空数组）
    expect(
      toggleClubRecipientMulti({
        agentId: "agent-a",
        currentShown: ["agent-a"],
        explicitSelected: ["agent-a"],
        primaryAgentId: "agent-kobe",
        validAgentIds: VALID_IDS,
      }),
    ).toEqual([]);
  });
});
