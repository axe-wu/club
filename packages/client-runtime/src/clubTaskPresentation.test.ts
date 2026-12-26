import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type CreatedThreadItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeClubThreadShell, makeHubRoom } from "./clubHubTestFixtures.ts";
import {
  compareClubTaskRowsDesc,
  compareClubTaskTimestampsDesc,
  createdTaskNumber,
  createdThreadTarget,
  isClubHubTaskUnread,
  isClubLocalTaskUnread,
  isInitiatedClubHubTaskCompletedUnread,
  resolveClubHubTaskActivityTimestamp,
  resolveClubHubTaskOpenTarget,
  resolveClubLocalTaskActivityTimestamp,
} from "./clubTaskPresentation.ts";

describe("resolveClubHubTaskOpenTarget", () => {
  const primaryThread = {
    id: "club-hub:room-1:agent-p",
    deletedAt: null,
    club: { kind: "task", agentId: "agent-p", hubRoomId: "room-1" },
  };
  const baseRoom = makeHubRoom({ id: "room-1", kind: "task", assigneeAgentId: "agent-p" });

  it.each([
    [
      "opens local primary thread for primary agent owner",
      { ...baseRoom, assigneeOwnerUserId: "me" },
      [primaryThread],
      { kind: "local-thread", thread: primaryThread },
    ],
    [
      "keeps non-owners in the Hub room even when a matching local thread exists",
      { ...baseRoom, assigneeOwnerUserId: "owner" },
      [primaryThread],
      { kind: "hub", primaryThreadMissing: false },
    ],
    [
      "flags owner's Hub view when this device has no local primary thread",
      { ...baseRoom, assigneeOwnerUserId: "me" },
      [],
      { kind: "hub", primaryThreadMissing: true },
    ],
    [
      "falls back to local thread when owner is unknown and thread exists",
      baseRoom,
      [primaryThread],
      { kind: "local-thread", thread: primaryThread },
    ],
    [
      "falls back to Hub without missing flag when owner is unknown and no local thread exists",
      baseRoom,
      [],
      { kind: "hub", primaryThreadMissing: false },
    ],
  ] as const)("%s", (_label, room, localThreads, expected) => {
    expect(
      resolveClubHubTaskOpenTarget({
        room,
        localThreads,
        viewerUserId: "me",
      }),
    ).toEqual(expected);
  });
});

describe("createdThreadTarget & createdTaskNumber", () => {
  const localEnvId = EnvironmentId.make("env-local");
  const peerEnvId = EnvironmentId.make("env-peer");
  const targetThreadId = ThreadId.make("thread:mcp:task-6");
  const now = DateTime.makeUnsafe("2026-11-24T14:26:00.000Z");
  const baseCreated = {
    id: TurnItemId.make("item-created-1"),
    threadId: ThreadId.make("thread-parent"),
    runId: RunId.make("run-1"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed" as const,
    ordinal: 1,
    title: "核对任务",
    targetThreadId,
    targetRunId: null,
    targetProviderInstanceId: ProviderInstanceId.make("antigravity"),
    targetModel: "gemini-4-neon",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };

  it("scopes local, remote cross-machine, and group created-thread targets and resolves task numbers", () => {
    const localItem: CreatedThreadItem = { ...baseCreated, type: "thread_created" };
    const remoteItem: CreatedThreadItem = {
      ...baseCreated,
      type: "external_task_created",
      externalTask: { kind: "remote", environmentId: peerEnvId, taskNumber: 6 },
    };
    const groupItem: CreatedThreadItem = {
      ...baseCreated,
      type: "external_task_created",
      externalTask: { kind: "group", roomId: "room-group-1" },
    };

    expect(createdThreadTarget(localItem, localEnvId)).toEqual({
      environmentId: localEnvId,
      threadId: targetThreadId,
    });
    expect(createdThreadTarget(remoteItem, localEnvId)).toEqual({
      environmentId: peerEnvId,
      threadId: targetThreadId,
    });
    expect(createdThreadTarget(groupItem, localEnvId)).toEqual({ roomId: "room-group-1" });

    const localTaskShell = makeClubThreadShell({
      id: targetThreadId,
      club: { kind: "task", agentId: "ajiang" },
      taskNumber: 6,
    });
    const plainShell = makeClubThreadShell({ id: "thread-plain-1" });
    expect(createdTaskNumber(localItem, localTaskShell)).toBe(6);
    expect(createdTaskNumber(localItem, plainShell)).toBeUndefined();
    expect(createdTaskNumber(remoteItem, null)).toBe(6);
    expect(createdTaskNumber(groupItem, null)).toBeUndefined();
  });
});

describe("isClubLocalTaskUnread & isClubHubTaskUnread", () => {
  it("marks local tasks unread on unread messages or approvals, and read once cleared", () => {
    const readBase = {
      unreadMessageCount: 0,
      hasPendingApprovals: false,
      pendingSubagentRequest: null as "approval" | "user_input" | null,
    };
    expect(isClubLocalTaskUnread(readBase)).toBe(false);
    expect(isClubLocalTaskUnread({ ...readBase, unreadMessageCount: 1 })).toBe(true);
    expect(isClubLocalTaskUnread({ ...readBase, hasPendingApprovals: true })).toBe(true);
    expect(isClubLocalTaskUnread({ ...readBase, pendingSubagentRequest: "approval" })).toBe(true);
    expect(
      isClubLocalTaskUnread(readBase, [
        { hasPendingApprovals: false, pendingSubagentRequest: null },
        { hasPendingApprovals: true, pendingSubagentRequest: null },
      ]),
    ).toBe(true);
    const unreadWithApproval = { ...readBase, unreadMessageCount: 2, hasPendingApprovals: true };
    expect(isClubLocalTaskUnread({ ...unreadWithApproval, settledOverride: "settled" })).toBe(
      false,
    );
    expect(
      isClubLocalTaskUnread({ ...unreadWithApproval, archivedAt: "2026-12-01T00:00:00.000Z" }),
    ).toBe(false);

    // Settled local thread covering an initiated completed unread group task remains unread until viewed
    const initiatedDoneRoom = {
      unreadCount: 1,
      taskStatus: "done" as const,
      ownerUserId: "user-1",
    };
    expect(
      isClubLocalTaskUnread({ ...readBase, settledOverride: "settled" }, undefined, {
        hubRoom: initiatedDoneRoom,
        currentUserId: "user-1",
      }),
    ).toBe(true);
    expect(
      isClubLocalTaskUnread({ ...readBase, settledOverride: "settled" }, undefined, {
        hubRoom: { ...initiatedDoneRoom, unreadCount: 0 },
        currentUserId: "user-1",
      }),
    ).toBe(false);
    expect(
      isClubLocalTaskUnread({ ...readBase, settledOverride: "settled" }, undefined, {
        hubRoom: initiatedDoneRoom,
        currentUserId: "user-2",
      }),
    ).toBe(false);
    expect(
      isClubLocalTaskUnread(
        { ...readBase, settledOverride: "settled", archivedAt: "2026-12-01T00:00:00.000Z" },
        undefined,
        { hubRoom: initiatedDoneRoom, currentUserId: "user-1" },
      ),
    ).toBe(false);
  });

  it("marks hub tasks unread on open activity and initiated completed unread results, clearing once read", () => {
    expect(isClubHubTaskUnread({ unreadCount: 0 })).toBe(false);
    expect(isClubHubTaskUnread({ unreadCount: 2 })).toBe(true);
    expect(isClubHubTaskUnread({ unreadCount: 0 }, { pendingApprovalsCount: 1 })).toBe(true);
    expect(isClubHubTaskUnread({ unreadCount: 0 }, { hasPendingApproval: true })).toBe(true);
    expect(isClubHubTaskUnread({ unreadCount: 2, taskStatus: "open" })).toBe(true);

    // Without initiator identity or for non-initiator / closed tasks, completed stays read
    for (const taskStatus of ["done", "closed"] as const) {
      expect(
        isClubHubTaskUnread({ unreadCount: 2, taskStatus }, { pendingApprovalsCount: 1 }),
      ).toBe(false);
    }
    expect(
      isClubHubTaskUnread(
        { unreadCount: 2, taskStatus: "done", ownerUserId: "user-1" },
        { currentUserId: "user-1" },
      ),
    ).toBe(true);
    expect(
      isClubHubTaskUnread(
        { unreadCount: 0, taskStatus: "done", ownerUserId: "user-1" },
        { currentUserId: "user-1" },
      ),
    ).toBe(false);
    expect(
      isClubHubTaskUnread(
        { unreadCount: 2, taskStatus: "done", ownerUserId: "user-2" },
        { currentUserId: "user-1" },
      ),
    ).toBe(false);
    expect(
      isClubHubTaskUnread(
        { unreadCount: 2, taskStatus: "closed", ownerUserId: "user-1" },
        { currentUserId: "user-1" },
      ),
    ).toBe(false);

    expect(
      isInitiatedClubHubTaskCompletedUnread(
        { unreadCount: 1, taskStatus: "done", ownerUserId: "user-1" },
        "user-1",
      ),
    ).toBe(true);
    expect(
      isInitiatedClubHubTaskCompletedUnread(
        { unreadCount: 1, taskStatus: "done", ownerUserId: "user-2" },
        "user-1",
      ),
    ).toBe(false);
    expect(
      isInitiatedClubHubTaskCompletedUnread(
        { unreadCount: 1, taskStatus: "closed", ownerUserId: "user-1" },
        "user-1",
      ),
    ).toBe(false);
    expect(
      isInitiatedClubHubTaskCompletedUnread(
        { unreadCount: 0, taskStatus: "done", ownerUserId: "user-1" },
        "user-1",
      ),
    ).toBe(false);
  });
});

describe("Club task activity sorting", () => {
  const localTask = (input: {
    readonly createdAt: string;
    readonly latestVisibleMessage?: {
      readonly id: string;
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly createdAt: string;
    } | null;
    readonly latestUserMessageAt?: string | null;
    readonly latestUserAuthoredMessageAt?: string | null;
  }) =>
    makeClubThreadShell({
      id: "task-sort",
      createdAt: input.createdAt,
      latestUserMessageAt: input.latestUserMessageAt ?? null,
      latestUserAuthoredMessageAt: input.latestUserAuthoredMessageAt ?? null,
      latestVisibleMessage: input.latestVisibleMessage ?? null,
    });

  it("promotes an older local task above newer tasks when the user sends a new message", () => {
    const olderWithNewUserInput = localTask({
      createdAt: "2026-12-01T08:00:00.000Z",
      latestVisibleMessage: {
        id: "m-user-new",
        role: "user",
        text: "补充一条新需求",
        createdAt: "2026-12-02T10:30:00.000Z",
      },
    });
    const newerTaskWithEarlierReply = localTask({
      createdAt: "2026-12-02T09:00:00.000Z",
      latestVisibleMessage: {
        id: "m-agent-old",
        role: "assistant",
        text: "已完成",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
    });
    const hubTask = {
      createdAt: "2026-12-01T07:00:00.000Z",
      updatedAt: "2026-12-02T10:15:00.000Z",
      lastMessage: {
        text: "群任务里的新回复",
        senderName: "Alice",
        createdAt: "2026-12-02T10:20:00.000Z",
      },
    };

    const rows = [
      {
        key: "local:newer",
        timestamp: resolveClubLocalTaskActivityTimestamp(newerTaskWithEarlierReply),
      },
      {
        key: "hub:group-task",
        timestamp: resolveClubHubTaskActivityTimestamp(hubTask),
      },
      {
        key: "local:older",
        timestamp: resolveClubLocalTaskActivityTimestamp(olderWithNewUserInput),
      },
    ].toSorted(compareClubTaskRowsDesc);

    expect(rows.map((row) => row.key)).toEqual(["local:older", "hub:group-task", "local:newer"]);
  });

  it("uses the newer hub room message timestamp for a local-backed group task", () => {
    const localBacked = localTask({
      createdAt: "2026-12-01T08:00:00.000Z",
      latestVisibleMessage: {
        id: "m-local",
        role: "assistant",
        text: "本地回复",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
    });
    const timestamp = resolveClubLocalTaskActivityTimestamp(localBacked, {
      lastMessage: {
        text: "同事在群任务补充了说明",
        senderName: "Bob",
        createdAt: "2026-12-02T10:45:00.000Z",
      },
    });
    expect(timestamp).toBe("2026-12-02T10:45:00.000Z");
  });

  it("compares mixed ISO timestamp precisions and timezone offsets by epoch time", () => {
    expect(
      compareClubTaskTimestampsDesc("2026-12-02T10:00:00Z", "2026-12-02T10:00:00.500Z"),
    ).toBeGreaterThan(0);
    expect(
      compareClubTaskTimestampsDesc("2026-12-02T18:01:00+08:00", "2026-12-02T10:00:00.000Z"),
    ).toBeLessThan(0);
  });
});
