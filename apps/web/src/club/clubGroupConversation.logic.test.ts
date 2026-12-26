import type { HubLocalApprovalSummary, HubLocalRoomSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clubDecidedApprovalMessages,
  filterClubGroupTasks,
  splitTextWithLinks,
} from "./clubGroupConversation.logic";

const CREATED_AT = "2026-11-22T06:00:00.000Z";

describe("clubGroupConversation.logic", () => {
  it("splitTextWithLinks 切分外链并保留括号配对", () => {
    expect(splitTextWithLinks("详见 https://github.com/org/repo/pull/42，已合并")).toEqual([
      { kind: "text", value: "详见 ", offset: 0 },
      {
        kind: "link",
        url: "https://github.com/org/repo/pull/42",
        label: "https://github.com/org/repo/pull/42",
        offset: 3,
      },
      { kind: "text", value: "，已合并", offset: 38 },
    ]);
    expect(splitTextWithLinks("(https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
      { kind: "text", value: "(", offset: 0 },
      {
        kind: "link",
        url: "https://en.wikipedia.org/wiki/Foo_(bar)",
        label: "https://en.wikipedia.org/wiki/Foo_(bar)",
        offset: 1,
      },
      { kind: "text", value: ")", offset: 40 },
    ]);
  });
});

describe("clubDecidedApprovalMessages", () => {
  const approval = (
    overrides: Partial<HubLocalApprovalSummary> & Pick<HubLocalApprovalSummary, "id">,
  ): HubLocalApprovalSummary => ({
    roomId: "group-1",
    requestSeq: 3,
    requesterUserId: "user-2",
    agentId: "agent-1",
    ownerUserId: "user-1",
    status: "pending",
    decisionSeq: null,
    taskRoomId: null,
    scope: null,
    revokedAt: null,
    createdAt: CREATED_AT,
    roomName: "设计群",
    requesterName: "张三",
    agentName: "小助手",
    agentAvatarUrl: null,
    requestText: "帮我看下首页",
    taskNumber: null,
    ...overrides,
  });

  it("只把该 Agent 已处理的审批变成按请求时间落位的普通消息，待审批的留在末尾卡片", () => {
    const approved = approval({ id: "a1", status: "approved", scope: "once", taskNumber: 7 });
    const rejected = approval({ id: "a2", status: "rejected" });
    const approvals = [
      approval({ id: "pending" }),
      approved,
      rejected,
      approval({ id: "other-agent", agentId: "agent-2", status: "approved" }),
    ];
    const messages = clubDecidedApprovalMessages(approvals, "agent-1");
    expect(messages.map((message) => [message.id, message.role, message.createdAt])).toEqual([
      ["club-hub-approval:a1", "assistant", CREATED_AT],
      ["club-hub-approval:a2", "assistant", CREATED_AT],
    ]);
    expect(messages[0]!.text).toBe(
      "Approved once: **张三**'s request in “设计群”, converted to Group task #7\n\n> 帮我看下首页",
    );
    expect(messages[1]!.text.startsWith("Declined: **张三**")).toBe(true);
    // 同一审批对象复用同一条消息，时间线增量比较才不会每次重建。
    expect(clubDecidedApprovalMessages(approvals, "agent-1")[0]).toBe(messages[0]);
    expect(clubDecidedApprovalMessages(approvals, undefined)).toEqual([]);
  });
});

describe("filterClubGroupTasks", () => {
  const task = (
    overrides: Partial<HubLocalRoomSummary> & Pick<HubLocalRoomSummary, "id">,
  ): Pick<
    HubLocalRoomSummary,
    | "id"
    | "kind"
    | "taskStatus"
    | "ownerUserId"
    | "assigneeAgentId"
    | "assigneeOwnerUserId"
    | "memberAgentOwnerUserIds"
  > => ({
    kind: "task",
    taskStatus: "open",
    ownerUserId: "user-other",
    assigneeAgentId: "agent-other",
    assigneeOwnerUserId: "user-other",
    memberAgentOwnerUserIds: [],
    ...overrides,
  });

  const rows = [
    task({ id: "t-mine-open", ownerUserId: "user-me", taskStatus: "open" }),
    task({ id: "t-assist-open", assigneeAgentId: "agent-me", taskStatus: "open" }),
    task({ id: "t-other-open", taskStatus: "open" }),
    task({ id: "t-mine-done", ownerUserId: "user-me", taskStatus: "done" }),
    task({ id: "t-other-closed", taskStatus: "closed" }),
  ];

  it("按进行中/已完成与仅我相关筛选并计算对应计数", () => {
    const open = filterClubGroupTasks(rows, {
      segment: "open",
      onlyMine: false,
      currentUserId: "user-me",
      ownedAgentIds: new Set(["agent-me"]),
    });
    expect(open.items.map((item) => item.id)).toEqual([
      "t-mine-open",
      "t-assist-open",
      "t-other-open",
    ]);
    expect({
      openCount: open.openCount,
      completedCount: open.completedCount,
      allCount: open.allCount,
    }).toEqual({ openCount: 3, completedCount: 2, allCount: 5 });

    const completed = filterClubGroupTasks(rows, {
      segment: "completed",
      onlyMine: false,
      currentUserId: "user-me",
    });
    expect(completed.items.map((item) => item.id)).toEqual(["t-mine-done", "t-other-closed"]);

    const onlyMineOpen = filterClubGroupTasks(rows, {
      segment: "open",
      onlyMine: true,
      currentUserId: "user-me",
      ownedAgentIds: new Set(["agent-me"]),
    });
    expect(onlyMineOpen.items.map((item) => item.id)).toEqual(["t-mine-open", "t-assist-open"]);
    expect({
      openCount: onlyMineOpen.openCount,
      completedCount: onlyMineOpen.completedCount,
      allCount: onlyMineOpen.allCount,
    }).toEqual({ openCount: 2, completedCount: 1, allCount: 3 });
  });
});
