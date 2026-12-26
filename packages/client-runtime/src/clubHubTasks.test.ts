import { ThreadId } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  changeClubTaskStatus,
  clubHubTaskStatusForAction,
  collectClubLocalRuntimePendingApprovals,
  recappedTaskRoomIds,
  clubHubTaskRelation,
  collectClubTaskSearchParticipantNames,
  collectOwnedClubAgentIds,
  collectPendingOwnerApprovalTaskRoomIds,
  extractClubHubTaskRoomId,
  filterPersonalClubHubTasks,
  hasActiveThreadGrant,
  hasPendingClubLocalRuntimeApproval,
  hubRoomDisplayName,
  isClubHubTaskRelevantToUser,
  listPendingOwnerApprovals,
  loadOlderMessagesUntilSeq,
  resolveClubHubAgentThread,
  resolveClubHubPrimaryThread,
  resolveClubHubTaskCardParticipants,
  resolveClubHubTaskStatus,
  resolveLocalClubHubTaskMeta,
  selectClubRoomPendingLocalRuntimeThreads,
} from "./clubHubTasks.ts";
import { makeHubApproval as approval } from "./clubHubTestFixtures.ts";

describe("clubHubTasks", () => {
  it("prefixes group task numbers so they never read like local task numbers", () => {
    expect(
      hubRoomDisplayName(
        { kind: "dm_human", name: null, taskNumber: null },
        [
          { actorKind: "user", actorId: "me", name: "我" },
          { actorKind: "user", actorId: "u2", name: "陈工" },
        ],
        "me",
        mFallback,
      ),
    ).toBe("陈工");
    expect(
      hubRoomDisplayName(
        { kind: "task", name: "导出日志", taskNumber: 12, taskKey: "CLUB2", groupTaskSeq: 4 },
        [],
        null,
        mFallback,
      ),
    ).toBe("CLUB2-4 导出日志");
    expect(
      hubRoomDisplayName({ kind: "task", name: "导出日志", taskNumber: 12 }, [], null, mFallback),
    ).toBe("Group task #12 导出日志");
    expect(
      hubRoomDisplayName(
        { kind: "dm_agent", name: null, taskNumber: null },
        [
          { actorKind: "user", actorId: "me", name: "我" },
          { actorKind: "agent", actorId: "a1", name: "小杜" },
        ],
        "me",
        mFallback,
      ),
    ).toBe("小杜");
  });

  it("tells initiated tasks from tasks my agent handles or collaborates on for someone else", () => {
    const task = { kind: "task" as const, ownerUserId: "u-req", assigneeOwnerUserId: "u-owner" };
    expect(clubHubTaskRelation(task, "u-req")).toBe("mine");
    expect(clubHubTaskRelation(task, "u-owner")).toBe("assist");
    expect(clubHubTaskRelation(task, "u-other")).toBeNull();
    expect(clubHubTaskRelation({ kind: "task", ownerUserId: "u-req" }, "u-owner")).toBeNull();
    expect(
      clubHubTaskRelation(
        {
          kind: "task",
          ownerUserId: "u-req",
          assigneeOwnerUserId: "u-other",
          memberAgentOwnerUserIds: ["u-other", "u-collab"],
        },
        "u-collab",
      ),
    ).toBe("assist");
    expect(
      clubHubTaskRelation(
        {
          kind: "task",
          ownerUserId: "u-req",
          assigneeAgentId: "agent-other",
          members: [{ actorKind: "agent", actorId: "agent-mine", name: "A酱", avatarUrl: null }],
        },
        "u-collab",
        new Set(["agent-mine"]),
      ),
    ).toBe("assist");
  });

  it("resolves deduplicated group task card participants with initiator first then assignee and collaborators", () => {
    const participants = resolveClubHubTaskCardParticipants({
      room: {
        ownerUserId: "u-init",
        assigneeAgentId: "agent-primary",
        members: [
          {
            actorKind: "agent",
            actorId: "agent-collab",
            name: "小智",
            avatarUrl: "/avatars/v1/gaze/2.svg",
            ownerName: "杜小宇",
          },
          {
            actorKind: "user",
            actorId: "u-other",
            name: "路人甲",
            avatarUrl: null,
          },
          {
            actorKind: "user",
            actorId: "u-init",
            name: "吴同学",
            avatarUrl: "https://example.com/wu.png",
          },
          {
            actorKind: "agent",
            actorId: "agent-primary",
            name: "A酱",
            avatarUrl: "/avatars/v1/gaze/1.svg",
            ownerName: "吴同学",
          },
        ],
      },
      localAgents: [
        {
          agentId: "agent-primary",
          name: "A酱本地",
          avatarUrl: "/avatars/v1/gaze/local.svg",
          ownerName: "吴同学",
        },
        {
          agentId: "agent-local-extra",
          name: "小P",
          avatarUrl: "/avatars/v1/gaze/3.svg",
          ownerName: "吴同学",
        },
      ],
    });
    expect(participants).toEqual([
      {
        key: "user:u-init",
        kind: "user",
        id: "u-init",
        name: "吴同学",
        avatarUrl: "https://example.com/wu.png",
        role: "initiator",
      },
      {
        key: "agent:agent-primary",
        kind: "agent",
        id: "agent-primary",
        name: "A酱",
        avatarUrl: "/avatars/v1/gaze/1.svg",
        role: "primary",
        ownerName: "吴同学",
      },
      {
        key: "agent:agent-collab",
        kind: "agent",
        id: "agent-collab",
        name: "小智",
        avatarUrl: "/avatars/v1/gaze/2.svg",
        role: "collaborator",
        ownerName: "杜小宇",
      },
      {
        key: "agent:agent-local-extra",
        kind: "agent",
        id: "agent-local-extra",
        name: "小P",
        avatarUrl: "/avatars/v1/gaze/3.svg",
        role: "collaborator",
        ownerName: "吴同学",
      },
    ]);

    const withFallbackOwner = resolveClubHubTaskCardParticipants({
      room: {
        ownerUserId: "u-me",
        assigneeAgentId: "agent-a",
        members: [],
      },
      localAgents: [{ agentId: "agent-a", name: "A酱", avatarUrl: null, ownerName: "我" }],
      fallbackOwner: { id: "u-me", name: "我", avatarUrl: null },
    });
    expect(withFallbackOwner.map((item) => [item.kind, item.id, item.role])).toEqual([
      ["user", "u-me", "initiator"],
      ["agent", "agent-a", "primary"],
    ]);
  });

  it("collects deduplicated search participant names across initiator, collaborators, agent owners, and local agents", () => {
    const hubRoom = {
      ownerUserId: "u-init",
      assigneeAgentId: "agent-primary",
      members: [
        { actorKind: "user" as const, actorId: "u-init", name: "吴同学", avatarUrl: null },
        { actorKind: "user" as const, actorId: "u-collab", name: "李工", avatarUrl: null },
        {
          actorKind: "agent" as const,
          actorId: "agent-primary",
          name: "A酱",
          avatarUrl: null,
          ownerName: "吴同学",
        },
        {
          actorKind: "agent" as const,
          actorId: "agent-collab",
          name: "小智",
          avatarUrl: null,
          ownerName: "杜小宇",
        },
      ],
    };
    const cardParticipants = resolveClubHubTaskCardParticipants({
      room: hubRoom,
      localAgents: [{ agentId: "agent-local", name: "小P", avatarUrl: null }],
    });
    expect(
      collectClubTaskSearchParticipantNames({
        cardParticipants,
        hubRoom,
        localAgentNames: ["A酱", "小P", "  "],
      }),
    ).toEqual(["吴同学", "A酱", "小智", "杜小宇", "小P", "李工"]);

    expect(
      collectClubTaskSearchParticipantNames({
        hubRoom: { ownerUserId: "u-me", members: [] },
        fallbackOwner: { id: "u-me", name: "张工" },
      }),
    ).toEqual(["张工"]);

    expect(
      collectClubTaskSearchParticipantNames({
        hubRoom: { ownerUserId: "u-other", members: [] },
        fallbackOwner: { id: "u-me", name: "张工" },
      }),
    ).toEqual([]);
  });

  it("lists only my pending approvals in request order", () => {
    const list = listPendingOwnerApprovals(
      [
        approval({ id: "late", requestSeq: 9 }),
        approval({ id: "other-owner", requestSeq: 2, ownerUserId: "u-x" }),
        approval({ id: "done", requestSeq: 3, status: "approved" }),
        approval({ id: "early", requestSeq: 4 }),
      ],
      "u-owner",
    );
    expect(list.map((item) => item.id)).toEqual(["early", "late"]);
  });

  it("aggregates local runtime pending approvals by hub room and agent", () => {
    const base = {
      deletedAt: null,
      archivedAt: null,
      hasPendingApprovals: false,
      pendingSubagentRequest: null as "approval" | "user_input" | null,
      source: { pendingRuntimeRequest: null as { kind: string } | null },
    };

    const result = collectClubLocalRuntimePendingApprovals([
      // 群聊 room 线程触发运行时权限审批 -> 计入房间和 Agent
      {
        ...base,
        hasPendingApprovals: true,
        club: { kind: "room", agentId: "agent-group", hubRoomId: "group-1" },
      },
      // 群任务线程 auth_refresh -> 计入房间和 Agent
      {
        ...base,
        source: { pendingRuntimeRequest: { kind: "auth_refresh" } },
        club: { kind: "task", agentId: "agent-task", hubRoomId: "task-1" },
      },
      // 子代理审批阻塞 -> 计入房间和 Agent
      {
        ...base,
        pendingSubagentRequest: "approval",
        club: { kind: "room", agentId: "agent-sub", hubRoomId: "group-1" },
      },
      // DM 线程本机审批 -> 仅计入 Agent（无 hubRoomId）
      {
        ...base,
        hasPendingApprovals: true,
        club: { kind: "dm", agentId: "agent-dm" },
      },
      // 普通 user_input / 已归档 / 已删除线程不计入阻塞型权限审批
      {
        ...base,
        source: { pendingRuntimeRequest: { kind: "user_input" } },
        club: { kind: "room", agentId: "agent-input", hubRoomId: "group-2" },
      },
      {
        ...base,
        hasPendingApprovals: true,
        archivedAt: "2026-12-22T00:00:00.000Z",
        club: { kind: "room", agentId: "agent-archived", hubRoomId: "group-3" },
      },
      {
        ...base,
        hasPendingApprovals: true,
        deletedAt: "2026-12-22T00:00:00.000Z",
        club: { kind: "room", agentId: "agent-deleted", hubRoomId: "group-4" },
      },
    ]);

    expect([...result.pendingCountByRoomId.entries()]).toEqual([
      ["group-1", 2],
      ["task-1", 1],
    ]);
    expect([...result.pendingAgentIds].toSorted()).toEqual([
      "agent-dm",
      "agent-group",
      "agent-sub",
      "agent-task",
    ]);
    expect(
      hasPendingClubLocalRuntimeApproval({
        ...base,
        source: { pendingRuntimeRequest: { kind: "command" } },
      }),
    ).toBe(true);

    // 传入 Hub 房间列表时，群任务与群任务协作者的本机审批一并归集到父群，并记录 Agent -> Hub 房间直达索引。
    const parentRollupThreads = [
      {
        ...base,
        id: "thread-task-1",
        environmentId: "env-1",
        club: { kind: "task" as const, agentId: "agent-main", hubRoomId: "task-1" },
      },
      {
        ...base,
        id: "thread-part-1",
        environmentId: "env-1",
        hasPendingApprovals: true,
        club: {
          kind: "participant" as const,
          agentId: "agent-peer",
          sourceThreadId: ThreadId.make("thread-task-1"),
        },
      },
      {
        ...base,
        id: "thread-task-2",
        environmentId: "env-1",
        pendingSubagentRequest: "approval" as const,
        club: { kind: "task" as const, agentId: "agent-sub", hubRoomId: "task-2" },
      },
    ];
    const withParentRollup = collectClubLocalRuntimePendingApprovals(parentRollupThreads, [
      { id: "task-1", parentRoomId: "group-parent" },
      { id: "task-2", parentRoomId: "group-parent" },
      { id: "group-parent", parentRoomId: null },
    ]);
    expect([...withParentRollup.pendingCountByRoomId.entries()]).toEqual([
      ["task-1", 1],
      ["group-parent", 2],
      ["task-2", 1],
    ]);
    expect(withParentRollup.hasPendingTaskApproval).toBe(true);
    expect([...withParentRollup.pendingHubRoomIdsByAgentId.entries()]).toEqual([
      ["agent-peer", ["task-1"]],
      ["agent-sub", ["task-2"]],
    ]);

    const roomEntries = selectClubRoomPendingLocalRuntimeThreads({
      roomId: "group-parent",
      childTaskRoomIds: new Set(["task-1", "task-2"]),
      localThreads: parentRollupThreads,
    });
    expect(roomEntries.map((entry) => [entry.thread.id, entry.hubRoomId])).toEqual([
      ["thread-part-1", "task-1"],
      ["thread-task-2", "task-2"],
    ]);

    // 已归档/已删除的父线程不应再承接孤儿子代理或协作者的房间归属。
    const orphanedRollup = collectClubLocalRuntimePendingApprovals([
      {
        ...base,
        id: "archived-root",
        environmentId: "env-1",
        archivedAt: "2026-12-25T00:00:00.000Z",
        club: { kind: "task", agentId: "agent-main", hubRoomId: "task-archived" },
      },
      {
        ...base,
        id: "orphan-sub-reauth",
        environmentId: "env-1",
        club: null,
        lineage: { relationshipToParent: "subagent", rootThreadId: "archived-root" },
        source: { pendingRuntimeRequest: { kind: "auth_refresh" } },
      },
      {
        ...base,
        id: "orphan-part",
        environmentId: "env-1",
        hasPendingApprovals: true,
        club: {
          kind: "participant",
          agentId: "agent-peer",
          sourceThreadId: ThreadId.make("archived-root"),
        },
      },
    ]);
    expect(orphanedRollup.pendingCountByRoomId.size).toBe(0);

    // 子代理的 auth_refresh 不会被 threadShell 汇总到父线程 pendingSubagentRequest，需单独归属回根线程房间；
    // 子代理的普通命令审批已由父线程 pendingSubagentRequest="approval" 汇总，不重复计数。
    const subagentAuthThreads = [
      {
        ...base,
        id: "thread-task-auth",
        environmentId: "env-1",
        pendingSubagentRequest: "approval" as const,
        club: { kind: "task" as const, agentId: "agent-main", hubRoomId: "task-auth" },
      },
      {
        ...base,
        id: "sub-cmd",
        environmentId: "env-1",
        hasPendingApprovals: true,
        club: null,
        lineage: { relationshipToParent: "subagent", rootThreadId: "thread-task-auth" },
      },
      {
        ...base,
        id: "sub-reauth",
        environmentId: "env-1",
        club: null,
        lineage: { relationshipToParent: "subagent", rootThreadId: "thread-task-auth" },
        source: { pendingRuntimeRequest: { kind: "auth_refresh" } },
      },
    ];
    const subagentRollup = collectClubLocalRuntimePendingApprovals(subagentAuthThreads, [
      { id: "task-auth", parentRoomId: "group-auth" },
    ]);
    expect([...subagentRollup.pendingCountByRoomId.entries()]).toEqual([
      ["task-auth", 2],
      ["group-auth", 2],
    ]);
    expect(
      selectClubRoomPendingLocalRuntimeThreads({
        roomId: "task-auth",
        localThreads: subagentAuthThreads,
      }).map((entry) => `${entry.thread.id}:${entry.agentId}`),
    ).toEqual(["thread-task-auth:agent-main", "sub-reauth:agent-main"]);
    // 非 Owner 只读环境或非自有 Agent 的线程绝不暴露在角标或内联审批卡中。
    const mixedOwnershipThreads = [
      {
        ...base,
        id: "t-owned",
        environmentId: "env-owned",
        hasPendingApprovals: true,
        club: { kind: "task" as const, agentId: "agent-mine", hubRoomId: "task-shared" },
      },
      {
        ...base,
        id: "t-readonly-env",
        environmentId: "env-readonly",
        hasPendingApprovals: true,
        club: { kind: "task" as const, agentId: "agent-mine", hubRoomId: "task-shared" },
      },
      {
        ...base,
        id: "t-foreign-agent",
        environmentId: "env-owned",
        hasPendingApprovals: true,
        club: { kind: "task" as const, agentId: "agent-other", hubRoomId: "task-shared" },
      },
    ];
    const ownerFilter = {
      ownedEnvironmentIds: new Set(["env-owned"]),
      ownedAgentIds: new Set(["agent-mine"]),
    };
    const filteredSummary = collectClubLocalRuntimePendingApprovals(
      mixedOwnershipThreads,
      [{ id: "task-shared", parentRoomId: "group-shared" }],
      ownerFilter,
    );
    expect([...filteredSummary.pendingCountByRoomId.entries()]).toEqual([
      ["task-shared", 1],
      ["group-shared", 1],
    ]);
    expect([...filteredSummary.pendingAgentIds]).toEqual(["agent-mine"]);
    expect(
      selectClubRoomPendingLocalRuntimeThreads({
        roomId: "task-shared",
        localThreads: mixedOwnershipThreads,
        ...ownerFilter,
      }).map((entry) => entry.thread.id),
    ).toEqual(["t-owned"]);
    expect(
      hasPendingClubLocalRuntimeApproval({
        ...base,
        source: { pendingRuntimeRequest: { kind: "user_input" } },
      }),
    ).toBe(false);
  });

  it("treats only unrevoked thread-scope approvals as an active grant", () => {
    const granted = approval({ status: "approved", scope: "thread", taskRoomId: "t1" });
    expect(hasActiveThreadGrant([granted], "t1")).toBe(true);
    expect(hasActiveThreadGrant([{ ...granted, scope: "once" }], "t1")).toBe(false);
    expect(
      hasActiveThreadGrant([{ ...granted, revokedAt: "2026-11-27T01:00:00.000Z" }], "t1"),
    ).toBe(false);
    expect(hasActiveThreadGrant([granted], "t2")).toBe(false);
  });

  it("walks backward across pages until the target seq is loaded", async () => {
    const requestedBefore: number[] = [];
    const pages = new Map<
      number,
      { readonly hasMore: boolean; readonly messages: ReadonlyArray<{ readonly seq: number }> }
    >([
      [20, { hasMore: true, messages: [{ seq: 19 }, { seq: 15 }] }],
      [15, { hasMore: true, messages: [{ seq: 12 }, { seq: 10 }] }],
    ]);

    const found = await loadOlderMessagesUntilSeq({
      targetSeq: 12,
      oldestLoadedSeq: 20,
      hasMore: true,
      loadPage: async (beforeSeq) => {
        requestedBefore.push(beforeSeq);
        return pages.get(beforeSeq) ?? { hasMore: false, messages: [] };
      },
    });

    expect(found).toBe(true);
    expect(requestedBefore).toEqual([20, 15]);
  });

  it("stops locating older messages when exhausted, stalled, capped, or cancelled", async () => {
    expect(
      await loadOlderMessagesUntilSeq({
        targetSeq: 2,
        oldestLoadedSeq: 10,
        hasMore: true,
        loadPage: async () => ({ hasMore: false, messages: [{ seq: 6 }] }),
      }),
    ).toBe(false);

    expect(
      await loadOlderMessagesUntilSeq({
        targetSeq: 2,
        oldestLoadedSeq: 10,
        hasMore: true,
        loadPage: async () => ({ hasMore: true, messages: [] }),
      }),
    ).toBe(false);

    expect(
      await loadOlderMessagesUntilSeq({
        targetSeq: 2,
        oldestLoadedSeq: 10,
        hasMore: true,
        loadPage: async () => ({ hasMore: true, messages: [{ seq: 10 }] }),
      }),
    ).toBe(false);

    let calls = 0;
    expect(
      await loadOlderMessagesUntilSeq({
        targetSeq: 1,
        oldestLoadedSeq: 50,
        hasMore: true,
        maxPages: 2,
        loadPage: async (beforeSeq) => {
          calls += 1;
          return { hasMore: true, messages: [{ seq: beforeSeq - 5 }] };
        },
      }),
    ).toBe(false);
    expect(calls).toBe(2);

    let cancelled = false;
    expect(
      await loadOlderMessagesUntilSeq({
        targetSeq: 1,
        oldestLoadedSeq: 10,
        hasMore: true,
        isCancelled: () => cancelled,
        loadPage: async () => {
          cancelled = true;
          return { hasMore: true, messages: [{ seq: 1 }] };
        },
      }),
    ).toBe(false);
  });

  it("extracts hubRoomId from explicit metadata or legacy club-hub task thread ids", () => {
    expect(
      extractClubHubTaskRoomId({
        id: "local-uuid",
        club: { kind: "task", agentId: "agent-a", hubRoomId: "room-123" },
      }),
    ).toBe("room-123");
    expect(
      extractClubHubTaskRoomId({
        id: "club-hub:room_456:agent-b",
        club: { kind: "task", agentId: "agent-b" },
      }),
    ).toBe("room_456");
    expect(
      extractClubHubTaskRoomId({
        id: "club-hub:room_456:agent-b",
        club: { kind: "room", agentId: "agent-b", hubRoomId: "room_456" },
      }),
    ).toBeNull();
    expect(
      extractClubHubTaskRoomId({
        id: "local-thread",
        club: { kind: "task", agentId: "agent-a" },
      }),
    ).toBeNull();
  });

  it("matches only non-deleted local primary task threads matching the hub task assignee", () => {
    const room = { id: "room-1", kind: "task" as const, assigneeAgentId: "agent-primary" };
    const matched = resolveClubHubPrimaryThread(room, [
      {
        id: "deleted-primary",
        deletedAt: "2026-11-28T00:00:00.000Z",
        club: { kind: "task", agentId: "agent-primary", hubRoomId: "room-1" },
      },
      {
        id: "collab-room",
        deletedAt: null,
        club: { kind: "room", agentId: "agent-collab", hubRoomId: "room-1" },
      },
      {
        id: "other-agent-task",
        deletedAt: null,
        club: { kind: "task", agentId: "agent-other", hubRoomId: "room-1" },
      },
      {
        id: "club-hub:room-1:agent-primary",
        deletedAt: null,
        club: { kind: "task", agentId: "agent-primary", hubRoomId: "room-1" },
      },
    ]);
    expect(matched?.id).toBe("club-hub:room-1:agent-primary");
    expect(
      resolveClubHubPrimaryThread({ id: "g1", kind: "group", assigneeAgentId: null }, [matched!]),
    ).toBeNull();
  });

  it("resolves owned local session threads for both primary and collaborator hub agents", () => {
    const threads = [
      {
        id: "club-hub:room-1:agent-collab",
        deletedAt: "2026-11-28T00:00:00.000Z",
        club: { kind: "room", agentId: "agent-collab", hubRoomId: "room-1" },
      },
      {
        id: "club-hub:room-1:agent-collab",
        deletedAt: null,
        club: { kind: "room", agentId: "agent-collab", hubRoomId: "room-1" },
      },
      {
        id: "club-hub:room-1:agent-primary",
        deletedAt: null,
        club: { kind: "task", agentId: "agent-primary", hubRoomId: "room-1" },
      },
    ];
    expect(resolveClubHubAgentThread("room-1", "agent-collab", threads)?.club?.kind).toBe("room");
    expect(resolveClubHubAgentThread("room-1", "agent-primary", threads)?.club?.kind).toBe("task");
    expect(resolveClubHubAgentThread("room-1", "agent-other", threads)).toBeNull();
    expect(resolveClubHubAgentThread("room-2", "agent-collab", threads)).toBeNull();
  });

  it("resolves all hub task statuses in priority order", () => {
    const cases = [
      [{ taskStatus: "done" as const, activeAgentIds: ["a1"] }, 2, true, "done"],
      [{ taskStatus: "closed" as const, activeAgentIds: ["a1"] }, 1, true, "closed"],
      [{ taskStatus: "open" as const, activeAgentIds: ["a1"] }, 1, true, "waiting"],
      [{ taskStatus: "open" as const, activeAgentIds: ["a1"] }, 0, false, "running"],
      [
        { taskStatus: "open" as const, assigneeAgentId: null, activeAgentIds: [] as string[] },
        0,
        false,
        "unassigned",
      ],
      [{ taskStatus: "open" as const, activeAgentIds: [] as string[] }, 0, false, "replied"],
    ] as const;
    for (const [room, pendingApprovalsCount, hasActiveStreams, expectedKey] of cases) {
      expect(
        resolveClubHubTaskStatus({
          room: { id: "r1", ...room },
          pendingApprovalsCount,
          hasActiveStreams,
        }).key,
      ).toBe(expectedKey);
    }
  });

  it("collects owned club agent ids only from environments with settings write scope", () => {
    const configs = new Map([
      ["env-owned", { settings: { clubAgents: { "agent-a": {}, "agent-b": {} } } }],
      ["env-readonly", { settings: { clubAgents: { "agent-foreign": {} } } }],
    ]);
    expect([...collectOwnedClubAgentIds(configs, new Set(["env-owned"]))].toSorted()).toEqual([
      "agent-a",
      "agent-b",
    ]);
  });

  it("collects pending approval room ids owned by the current user", () => {
    const ids = collectPendingOwnerApprovalTaskRoomIds(
      [
        approval({
          id: "p-group-linked",
          roomId: "g1",
          taskRoomId: "t-pending",
          status: "pending",
        }),
        approval({ id: "p-in-task", roomId: "t-in-task", taskRoomId: null, status: "pending" }),
        approval({
          id: "p-other-owner",
          roomId: "g1",
          taskRoomId: "t-other-owner",
          ownerUserId: "u-other",
          status: "pending",
        }),
        approval({
          id: "p-approved",
          roomId: "g1",
          taskRoomId: "t-approved",
          status: "approved",
        }),
      ],
      "u-owner",
    );
    expect([...ids].toSorted()).toEqual(["g1", "t-in-task", "t-pending"]);
    expect(collectPendingOwnerApprovalTaskRoomIds([approval({})], null).size).toBe(0);
  });

  it("filters personal hub tasks by ownership, collaboration, approvals, direct members, and local thread coverage", () => {
    const me = "u-me";
    const other = "u-other";
    const ownedAgentIds = new Set(["my-agent", "my-collab-agent"]);

    const rooms = [
      { id: "g1", kind: "group", ownerUserId: other, parentRoomId: null },
      {
        id: "t-mine",
        kind: "task",
        ownerUserId: me,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
      },
      {
        id: "t-assist-meta",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
        assigneeOwnerUserId: me,
      },
      {
        id: "t-assist-agent",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "my-agent",
      },
      {
        id: "t-pending-approval",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
      },
      {
        id: "t-pending-in-room",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
      },
      {
        id: "t-collab-owner-meta",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
        memberAgentOwnerUserIds: [other, me],
        members: [{ actorKind: "user" as const, actorId: me }],
      },
      {
        id: "t-collab-member-agent",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
        members: [{ actorKind: "agent" as const, actorId: "my-collab-agent" }],
      },
      {
        id: "t-standalone-direct-user",
        kind: "task",
        ownerUserId: other,
        parentRoomId: null,
        assigneeAgentId: "other-a",
        members: [{ actorKind: "user" as const, actorId: me }],
      },
      {
        // 父群继承的用户成员行不算任务直属参与，应被个人全局任务列表过滤掉。
        id: "t-unrelated-group-task",
        kind: "task",
        ownerUserId: other,
        parentRoomId: "g1",
        assigneeAgentId: "other-a",
        assigneeOwnerUserId: other,
        memberAgentOwnerUserIds: [other],
        members: [
          { actorKind: "user" as const, actorId: me },
          { actorKind: "agent" as const, actorId: "other-a" },
        ],
      },
      {
        id: "t-covered-by-local",
        kind: "task",
        ownerUserId: me,
        parentRoomId: "g1",
        assigneeAgentId: "my-agent",
      },
      {
        id: "t-deleted-local",
        kind: "task",
        ownerUserId: me,
        parentRoomId: "g1",
        assigneeAgentId: "my-agent",
      },
    ];

    const approvals = [
      approval({
        id: "a-pending",
        roomId: "g1",
        taskRoomId: "t-pending-approval",
        ownerUserId: me,
        status: "pending",
      }),
      approval({
        id: "a-in-room",
        roomId: "t-pending-in-room",
        taskRoomId: null,
        ownerUserId: me,
        status: "pending",
      }),
      approval({
        id: "a-other-owner",
        roomId: "g1",
        taskRoomId: "t-unrelated-group-task",
        ownerUserId: other,
        status: "pending",
      }),
      approval({
        id: "a-already-approved",
        roomId: "g1",
        taskRoomId: "t-unrelated-group-task",
        ownerUserId: me,
        status: "approved",
      }),
    ];

    const filtered = filterPersonalClubHubTasks({
      hubRooms: rooms,
      currentUserId: me,
      ownedAgentIds,
      pendingApprovals: approvals,
      localThreads: [
        {
          id: "club-hub:t-covered-by-local:my-agent",
          deletedAt: null,
          club: { kind: "task", agentId: "my-agent", hubRoomId: "t-covered-by-local" },
        },
        {
          id: "club-hub:t-deleted-local:my-agent",
          deletedAt: "2026-11-29T00:00:00.000Z",
          club: { kind: "task", agentId: "my-agent", hubRoomId: "t-deleted-local" },
        },
        {
          // 协作者本地房映射是 kind: "room"，不覆盖群任务列表中的任务房。
          id: "club-hub:t-collab-member-agent:my-collab-agent",
          deletedAt: null,
          club: { kind: "room", agentId: "my-collab-agent", hubRoomId: "t-collab-member-agent" },
        },
      ],
    });

    expect(filtered.map((room) => room.id)).toEqual([
      "t-mine",
      "t-assist-meta",
      "t-assist-agent",
      "t-pending-approval",
      "t-pending-in-room",
      "t-collab-owner-meta",
      "t-collab-member-agent",
      "t-standalone-direct-user",
      "t-deleted-local",
    ]);
    expect(
      isClubHubTaskRelevantToUser({
        room: rooms.find((room) => room.id === "t-unrelated-group-task")!,
        currentUserId: me,
        ownedAgentIds,
      }),
    ).toBe(false);
    expect(filterPersonalClubHubTasks({ hubRooms: rooms, currentUserId: null })).toEqual([]);
  });

  it("为本机已接管的群任务线程解析群任务编号、所属群名与本人关系，未同步房仍标记为群任务", () => {
    const hubRoomsById = new Map([
      [
        "group-dev",
        {
          id: "group-dev",
          kind: "group" as const,
          name: "研发协作群",
          taskKey: "CLUB2",
          taskNumber: null,
          parentRoomId: null,
          ownerUserId: "user-other",
          assigneeOwnerUserId: null,
        },
      ],
      [
        "room-task-1",
        {
          id: "room-task-1",
          kind: "task" as const,
          name: "修复协作任务模型与档位配置丢失",
          taskNumber: 18,
          groupTaskSeq: 6,
          parentRoomId: "group-dev",
          ownerUserId: "user-me",
          assigneeOwnerUserId: "user-me",
        },
      ],
      [
        "room-task-assist",
        {
          id: "room-task-assist",
          kind: "task" as const,
          name: "协办任务",
          taskNumber: null,
          parentRoomId: "group-dev",
          ownerUserId: "user-other",
          assigneeOwnerUserId: "user-me",
        },
      ],
    ]);

    expect(
      resolveLocalClubHubTaskMeta({
        thread: {
          id: "club-hub:room-task-1:ajiang",
          club: { kind: "task", agentId: "ajiang", hubRoomId: "room-task-1" },
        },
        hubRoomsById,
        currentUserId: "user-me",
      }),
    ).toEqual({
      hubRoomId: "room-task-1",
      taskNumber: 18,
      taskKey: "CLUB2",
      groupTaskSeq: 6,
      taskCode: "CLUB2-6",
      groupName: "研发协作群",
      relation: "mine",
    });

    expect(
      resolveLocalClubHubTaskMeta({
        thread: {
          id: "club-hub:room-task-assist:ajiang",
          club: { kind: "task", agentId: "ajiang", hubRoomId: "room-task-assist" },
        },
        hubRoomsById,
        currentUserId: "user-me",
      }),
    ).toEqual({
      hubRoomId: "room-task-assist",
      taskNumber: undefined,
      taskKey: "CLUB2",
      groupTaskSeq: undefined,
      taskCode: null,
      groupName: "研发协作群",
      relation: "assist",
    });

    // Hub 房间尚未同步到位时，仍然识别为群任务，不回退成个人任务
    expect(
      resolveLocalClubHubTaskMeta({
        thread: {
          id: "club-hub:room-unsynced:ajiang",
          club: { kind: "task", agentId: "ajiang", hubRoomId: "room-unsynced" },
        },
        hubRoomsById,
        currentUserId: "user-me",
      }),
    ).toEqual({
      hubRoomId: "room-unsynced",
      taskNumber: undefined,
      taskKey: null,
      groupTaskSeq: undefined,
      taskCode: null,
      groupName: null,
      relation: null,
    });

    // 普通私聊任务返回 null
    expect(
      resolveLocalClubHubTaskMeta({
        thread: {
          id: "thread:dm-task",
          club: { kind: "task", agentId: "ajiang" },
        },
        hubRoomsById,
        currentUserId: "user-me",
      }),
    ).toBeNull();
  });
});

describe("club task status changes", () => {
  it("maps local actions to hub task statuses, writes the Hub first, and leaves local state alone on Hub refusal", async () => {
    expect(clubHubTaskStatusForAction("settle", false)).toBe("done");
    expect(clubHubTaskStatusForAction("archive", true)).toBe("closed");
    expect(clubHubTaskStatusForAction("unsettle", true)).toBe("open");
    expect(clubHubTaskStatusForAction("unarchive", true)).toBe("done");
    expect(clubHubTaskStatusForAction("unarchive", false)).toBe("open");

    const calls: string[] = [];
    const ok = await changeClubTaskStatus({
      hubRoomId: "room-1",
      action: "settle",
      settled: false,
      writeHub: async (input) => {
        calls.push(`hub:${input.roomId}:${input.taskStatus}`);
      },
      writeLocal: async () => {
        calls.push("local");
        return "settled";
      },
    });
    expect(ok).toEqual({ kind: "done", local: "settled" });
    const error = new Error("forbidden");
    const failed = await changeClubTaskStatus({
      hubRoomId: "room-1",
      action: "archive",
      settled: false,
      writeHub: async () => {
        throw error;
      },
      writeLocal: async () => {
        calls.push("unexpected local");
      },
    });
    expect(failed).toEqual({ kind: "hub-failed", error });
    const local = await changeClubTaskStatus({
      hubRoomId: null,
      action: "unsettle",
      settled: true,
      writeHub: async () => {
        calls.push("unexpected hub");
      },
      writeLocal: async () => {
        calls.push("local only");
      },
    });
    expect(local.kind).toBe("done");
    expect(calls).toEqual(["hub:room-1:done", "local", "local only"]);
  });

  it("collapses branch rows only for done tasks that already have a recap card", () => {
    expect([
      ...recappedTaskRoomIds(
        [{ taskRoomId: "done-carded" }, { taskRoomId: "reopened" }, { taskRoomId: null }],
        [
          { id: "done-carded", taskStatus: "done" },
          { id: "reopened", taskStatus: "open" },
          { id: "done-no-card", taskStatus: "done" },
        ],
      ),
    ]).toEqual(["done-carded"]);
  });
});
