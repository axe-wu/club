import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeClubThreadShell, type ClubThreadShellOverrides } from "./clubHubTestFixtures.ts";
import {
  buildClubTaskRows,
  CLUB_LATER_SNOOZE_UNTIL,
  clubTaskParticipantKey,
  clubTaskSegment,
  clubTaskStatusKey,
  collectClubTaskParticipantsMap,
  hasPendingClubParticipantCard,
  isClubTaskAnyActive,
  isTopLevelClubTask,
  resolveClubTaskAttentionParticipant,
  resolveClubTaskParticipants,
  resolveClubThreadRuntimeStatus,
} from "./clubTaskState.ts";
import {
  resolveClubTaskActiveStartedAt,
  resolveClubTaskWaitingStartedAt,
  type EnvironmentThreadShell,
} from "./state/models.ts";

const ENV_ID = EnvironmentId.make("env-local");

function makeShell(overrides: ClubThreadShellOverrides): EnvironmentThreadShell {
  return makeClubThreadShell({
    environmentId: ENV_ID,
    latestUserMessageAt:
      overrides.latestUserMessageAt === undefined
        ? "2026-11-25T10:01:00.000Z"
        : overrides.latestUserMessageAt,
    latestVisibleMessage:
      overrides.latestVisibleMessage !== undefined
        ? overrides.latestVisibleMessage
        : overrides.latestUserMessageAt === null
          ? null
          : {
              id: "msg-1",
              role: "assistant",
              text: "进展",
              createdAt: "2026-11-25T10:01:00.000Z",
            },
    ...overrides,
  });
}

describe("buildClubTaskRows", () => {
  it("合并本地与群任务，按最近动态倒序，同一时间按 key 稳定排序，并跳过返回 null 的项", () => {
    const rows = buildClubTaskRows({
      localTasks: [
        { id: "a", at: "2026-12-01T00:00:02.000Z" },
        { id: "skip", at: "2026-12-01T00:00:09.000Z" },
        { id: "b", at: "2026-12-01T00:00:01.000Z" },
      ],
      localRow: (task) =>
        task.id === "skip" ? null : { kind: "local" as const, key: task.id, timestamp: task.at },
      hubTasks: [
        { id: "h1", at: "2026-12-01T00:00:01.000Z" },
        { id: "h2", at: "2026-12-01T00:00:03.000Z" },
      ],
      hubRow: (room) => ({ kind: "hub" as const, key: `hub:${room.id}`, timestamp: room.at }),
    });
    expect(rows.map((row) => row.key)).toEqual(["hub:h2", "a", "hub:h1", "b"]);
  });
});

describe("resolveClubThreadRuntimeStatus", () => {
  const base = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
  } as const;

  it("按审批、输入、访客请求、运行态的优先级给出状态", () => {
    expect(resolveClubThreadRuntimeStatus(base)).toBe("ready");
    expect(resolveClubThreadRuntimeStatus({ ...base, hasPendingApprovals: true })).toBe("approval");
    expect(resolveClubThreadRuntimeStatus({ ...base, pendingGuestMessageCount: 1 })).toBe(
      "request",
    );
    expect(
      resolveClubThreadRuntimeStatus({
        ...base,
        runtime: { status: "running" },
        blockedOnThreadWait: true,
      } as never),
    ).toBe("waiting");
    expect(
      resolveClubThreadRuntimeStatus({
        ...base,
        runtime: { status: "failed", lastErrorClass: "usage_limit" },
      } as never),
    ).toBe("limited");
  });
});

describe("clubTaskState 多 Agent 协作与分段状态机", () => {
  it("当协作者处于待确认或待审批而提升状态时返回该协作者，否则返回 null", () => {
    const taskId = ThreadId.make("task-attention");
    const primary = makeShell({
      id: "task-attention",
      club: { kind: "task", agentId: "lead-agent" },
      runtimeStatus: "running",
    });
    const collaboratorSecret = makeShell({
      id: "club-participant:task-attention:backend",
      club: { kind: "participant", agentId: "backend", sourceThreadId: taskId },
      hasPendingUserInput: true,
    });
    const collaboratorWorking = makeShell({
      id: "club-participant:task-attention:frontend",
      club: { kind: "participant", agentId: "frontend", sourceThreadId: taskId },
      runtimeStatus: "running",
    });

    expect(clubTaskStatusKey(primary, [collaboratorWorking, collaboratorSecret])).toBe("input");
    expect(
      resolveClubTaskAttentionParticipant(primary, [collaboratorWorking, collaboratorSecret])?.id,
    ).toBe(ThreadId.make("club-participant:task-attention:backend"));
    expect(resolveClubTaskAttentionParticipant(primary, [collaboratorWorking])).toBeNull();

    // 主责自身也在待审批时，归属仍属于主责（返回 null）
    const primaryApproval = makeShell({
      id: "task-attention",
      club: { kind: "task", agentId: "lead-agent" },
      hasPendingApprovals: true,
    });
    expect(resolveClubTaskAttentionParticipant(primaryApproval, [collaboratorSecret])).toBeNull();
  });

  it("归集未删除协作者并提升运行态与最早活跃起点", () => {
    const taskId = ThreadId.make("task-1");
    const primary = makeShell({
      id: "task-1",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
    });
    const peerLate = makeShell({
      id: "club-participant:task-1:kobe",
      club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
      runtimeStatus: "running",
      startedAt: "2026-11-25T10:08:00.000Z",
    });
    const peerEarly = makeShell({
      id: "club-participant:task-1:sol",
      club: { kind: "participant", agentId: "sol", sourceThreadId: taskId },
      runtimeStatus: "running",
      startedAt: "2026-11-25T10:06:00.000Z",
    });
    const deletedPeer = makeShell({
      id: "club-participant:task-1:deleted",
      club: { kind: "participant", agentId: "old", sourceThreadId: taskId },
      runtimeStatus: "running",
      deletedAt: "2026-11-25T10:04:00.000Z",
    });
    const inheritedSubagent: EnvironmentThreadShell = {
      ...makeShell({
        id: "club-participant:task-1:subagent",
        club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
        runtimeStatus: "running",
        hasPendingApprovals: true,
      }),
      lineage: {
        rootThreadId: peerLate.id,
        parentThreadId: peerLate.id,
        relationshipToParent: "subagent",
      },
    };

    const allThreads = [primary, peerLate, peerEarly, deletedPeer, inheritedSubagent];
    const map = collectClubTaskParticipantsMap(allThreads);
    const participants = map.get(clubTaskParticipantKey(ENV_ID, taskId));
    expect(participants).toHaveLength(2);
    expect(resolveClubTaskParticipants(primary, allThreads)).toEqual(participants);
    expect(
      hasPendingClubParticipantCard({
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: "approval",
      }),
    ).toBe(true);
    expect(
      hasPendingClubParticipantCard({
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: "user_input",
      }),
    ).toBe(false);
    expect(clubTaskStatusKey(primary, participants)).toBe("working");
    expect(isClubTaskAnyActive(primary, participants)).toBe(true);
    expect(resolveClubTaskActiveStartedAt(primary, participants)).toBe("2026-11-25T10:06:00.000Z");
  });

  it("协作者审批/失败/限额按优先级提升，已验收或已废弃任务不被协作者状态覆盖", () => {
    const taskId = ThreadId.make("task-2");
    const primary = makeShell({
      id: "task-2",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
    });
    const runningPeer = makeShell({
      id: "club-participant:task-2:running",
      club: { kind: "participant", agentId: "sol", sourceThreadId: taskId },
      runtimeStatus: "running",
    });
    const approvalPeer = makeShell({
      id: "club-participant:task-2:kobe",
      club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
      runtimeStatus: "running",
      hasPendingApprovals: true,
    });
    const failedPeer = makeShell({
      id: "club-participant:task-2:failed",
      club: { kind: "participant", agentId: "failer", sourceThreadId: taskId },
      runtimeStatus: "failed",
      latestRunStatus: "failed",
    });
    const limitedPeer = makeShell({
      id: "club-participant:task-2:limited",
      club: { kind: "participant", agentId: "limiter", sourceThreadId: taskId },
      runtimeStatus: "failed",
      latestRunStatus: "failed",
      lastErrorClass: "usage_limit",
    });
    const monitoringPeer = makeShell({
      id: "club-participant:task-2:monitor",
      club: { kind: "participant", agentId: "monitor", sourceThreadId: taskId },
      runtimeStatus: "idle",
      pendingBackgroundTasks: [{ taskId: "ci-1", kind: "background_task" }],
    });

    expect(clubTaskStatusKey(primary, [runningPeer, approvalPeer])).toBe("approval");
    expect(clubTaskStatusKey(primary, [failedPeer])).toBe("failed");
    expect(clubTaskStatusKey(primary, [limitedPeer, monitoringPeer])).toBe("limited");

    const accepted = makeShell({
      id: "task-2",
      club: { kind: "task", agentId: "ajiang" },
      settledOverride: "settled",
    });
    expect(clubTaskStatusKey(accepted, [approvalPeer])).toBe("done");
    expect(clubTaskSegment(accepted, { participants: [approvalPeer] })).toBe("completed");

    const closed = makeShell({
      id: "task-2",
      club: { kind: "task", agentId: "ajiang" },
      archivedAt: "2026-11-25T10:10:00.000Z",
    });
    expect(clubTaskStatusKey(closed, [approvalPeer])).toBe("closed");
    expect(clubTaskSegment(closed, { participants: [approvalPeer] })).toBe("completed");
  });

  it("未开始、初始背景、首轮回滚、稍后搁置与协作者启动/公开回复的分段转换", () => {
    const taskId = ThreadId.make("task-3");
    const unstartedEmpty = makeShell({
      id: "task-3",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      startedAt: null,
      latestUserMessageAt: null,
      latestVisibleMessage: null,
    });
    expect(clubTaskSegment(unstartedEmpty)).toBe("later");
    expect(clubTaskStatusKey(unstartedEmpty)).toBe("idle");

    const deferredWithBrief = makeShell({
      id: "task-3",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      startedAt: null,
      latestUserMessageAt: null,
      latestVisibleMessage: {
        id: "msg-brief",
        role: "user",
        text: "背景：保留私聊讨论的接口约束",
        createdAt: "2026-11-25T10:00:00.000Z",
      },
    });
    expect(clubTaskSegment(deferredWithBrief)).toBe("later");
    expect(clubTaskStatusKey(deferredWithBrief)).toBe("idle");

    const activePeer = makeShell({
      id: "club-participant:task-3:kobe",
      club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
      runtimeStatus: "running",
      startedAt: "2026-11-25T10:12:00.000Z",
    });
    expect(clubTaskSegment(unstartedEmpty, { participants: [activePeer] })).toBe("following");
    expect(clubTaskStatusKey(unstartedEmpty, [activePeer])).toBe("working");

    const startedFirstTurn = makeShell({
      id: "task-3",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "running",
      startedAt: "2026-11-25T10:01:00.000Z",
      latestUserMessageAt: "2026-11-25T10:01:00.000Z",
      latestVisibleMessage: {
        id: "msg-first",
        role: "user",
        text: "按背景开始做吧",
        createdAt: "2026-11-25T10:01:00.000Z",
      },
    });
    expect(clubTaskSegment(startedFirstTurn)).toBe("following");
    expect(clubTaskStatusKey(startedFirstTurn)).toBe("working");

    const repliedWithoutPrimaryRun = makeShell({
      id: "task-3",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      startedAt: null,
      latestUserMessageAt: null,
      latestVisibleMessage: {
        id: "msg-reply",
        role: "assistant",
        text: "协作者已完成排查",
        createdAt: "2026-11-25T10:02:00.000Z",
      },
    });
    expect(clubTaskSegment(repliedWithoutPrimaryRun)).toBe("following");
    expect(clubTaskStatusKey(repliedWithoutPrimaryRun)).toBe("ready");

    const snoozed = makeShell({
      id: "task-3",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
      snoozedUntil: CLUB_LATER_SNOOZE_UNTIL,
    });
    expect(clubTaskSegment(snoozed, { now: "2026-11-25T11:00:00.000Z" })).toBe("later");
  });

  it("区分后台监听与非等待命令、保留失败态、准确取协作者监听起点且静默完成不误晋升", () => {
    const taskId = ThreadId.make("task-watch");
    const prWatch = makeShell({
      id: "task-watch",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      pendingBackgroundTasks: [
        {
          taskId: "pull-request-watch:github.com/axe-wu/club#2664",
          kind: "monitor",
          awaited: true,
        },
      ],
    });
    expect(clubTaskStatusKey(prWatch)).toBe("waiting");

    const wakeMonitor = makeShell({
      id: "task-wake-monitor",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
      latestRunBackgroundWake: true,
      pendingBackgroundTasks: [{ taskId: "ci-watch", kind: "monitor" }],
    });
    expect(clubTaskStatusKey(wakeMonitor)).toBe("waiting");

    const unawaitedCommand = makeShell({
      id: "task-dev-server",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
      pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" }],
    });
    expect(clubTaskStatusKey(unawaitedCommand)).toBe("ready");

    const threadWait = makeShell({
      id: "task-thread-wait",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "running",
      blockedOnThreadWait: true,
    });
    expect(clubTaskStatusKey(threadWait)).toBe("waiting");

    const failedWithWatch = makeShell({
      id: "task-failed-watch",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "failed",
      latestRunStatus: "failed",
      pendingBackgroundTasks: [
        {
          taskId: "pull-request-watch:github.com/axe-wu/club#2665",
          kind: "monitor",
          awaited: true,
        },
      ],
    });
    expect(clubTaskStatusKey(failedWithWatch)).toBe("failed");

    const unstartedWithWatch = makeShell({
      id: "task-unstarted-watch",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      startedAt: null,
      latestUserMessageAt: null,
      pendingBackgroundTasks: [
        {
          taskId: "pull-request-watch:github.com/axe-wu/club#2666",
          kind: "monitor",
          awaited: true,
        },
      ],
    });
    expect(clubTaskSegment(unstartedWithWatch)).toBe("following");
    expect(clubTaskStatusKey(unstartedWithWatch)).toBe("waiting");

    const primaryCompleted = makeShell({
      id: "task-watch",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
      latestRunCompletedAt: "2026-11-25T10:02:00.000Z",
    });
    const unstartedPrimary = makeShell({
      id: "task-watch",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "idle",
      startedAt: null,
      latestUserMessageAt: null,
      latestVisibleMessage: {
        id: "msg-brief",
        role: "user",
        text: "任务背景",
        createdAt: "2026-11-25T10:00:00.000Z",
      },
    });
    const monitoringPeer = makeShell({
      id: "club-participant:task-watch:kobe",
      club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
      runtimeStatus: "idle",
      latestRunStatus: "completed",
      latestRunCompletedAt: "2026-11-25T10:15:00.000Z",
      pendingBackgroundTasks: [{ taskId: "ci-watch", kind: "monitor", awaited: true }],
    });
    const silentCompletedPeer = makeShell({
      id: "club-participant:task-watch:sol",
      club: { kind: "participant", agentId: "sol", sourceThreadId: taskId },
      runtimeStatus: "completed",
      latestRunStatus: "completed",
      latestRunCompletedAt: "2026-11-25T10:20:00.000Z",
      latestVisibleMessage: null,
    });

    expect(clubTaskStatusKey(primaryCompleted, [monitoringPeer])).toBe("waiting");
    expect(clubTaskStatusKey(failedWithWatch, [monitoringPeer])).toBe("failed");
    expect(resolveClubTaskWaitingStartedAt(primaryCompleted, [monitoringPeer])).toBe(
      "2026-11-25T10:15:00.000Z",
    );
    expect(resolveClubTaskWaitingStartedAt(unstartedPrimary, [monitoringPeer])).toBe(
      "2026-11-25T10:15:00.000Z",
    );
    expect(clubTaskSegment(unstartedPrimary, { participants: [silentCompletedPeer] })).toBe(
      "later",
    );
    expect(clubTaskStatusKey(unstartedPrimary, [silentCompletedPeer])).toBe("idle");
  });
});

describe("isTopLevelClubTask", () => {
  it("accepts active and archived top-level Club tasks only", () => {
    const topLevel = makeShell({
      id: "task-153",
      club: { kind: "task", agentId: "ajiang" },
    });
    const archived = makeShell({
      id: "task-152",
      club: { kind: "task", agentId: "ajiang" },
      archivedAt: "2026-12-08T10:00:00.000Z",
    });
    const deleted = makeShell({
      id: "task-deleted",
      club: { kind: "task", agentId: "ajiang" },
      deletedAt: "2026-12-08T10:00:00.000Z",
    });
    const providerSubagent = makeShell({
      id: "thread:subagent:wave-4d",
      club: { kind: "task", agentId: "ajiang", sourceThreadId: ThreadId.make("dm-1") },
      delegatedFrom: null,
      lineage: {
        parentThreadId: ThreadId.make("task-153"),
        rootThreadId: ThreadId.make("task-153"),
        relationshipToParent: "subagent",
        sideChat: false,
      },
    });
    const delegatedChild = makeShell({
      id: "thread-delegated",
      club: { kind: "task", agentId: "ajiang" },
      delegatedFrom: {
        environmentId: "env-parent" as never,
        threadId: ThreadId.make("task-153"),
        title: "Delegated task",
      },
      lineage: {
        parentThreadId: ThreadId.make("task-153"),
        rootThreadId: ThreadId.make("task-153"),
        relationshipToParent: "subagent",
        sideChat: false,
      },
    });
    const sideChat = makeShell({
      id: "thread-sidechat",
      club: { kind: "task", agentId: "ajiang" },
      lineage: {
        parentThreadId: ThreadId.make("task-153"),
        rootThreadId: ThreadId.make("task-153"),
        relationshipToParent: "fork",
        sideChat: true,
      },
    });
    const dm = makeShell({
      id: "dm-1",
      club: { kind: "dm", agentId: "ajiang" },
    });
    const participant = makeShell({
      id: "participant-1",
      club: { kind: "participant", agentId: "helper", sourceThreadId: ThreadId.make("task-153") },
    });

    expect(isTopLevelClubTask(topLevel)).toBe(true);
    expect(isTopLevelClubTask(archived)).toBe(true);
    expect(isTopLevelClubTask(deleted)).toBe(false);
    expect(isTopLevelClubTask(providerSubagent)).toBe(false);
    expect(isTopLevelClubTask(delegatedChild)).toBe(false);
    expect(isTopLevelClubTask(sideChat)).toBe(false);
    expect(isTopLevelClubTask(dm)).toBe(false);
    expect(isTopLevelClubTask(participant)).toBe(false);
  });
});
