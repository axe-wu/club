import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { resolveClubHubPrimaryThread } from "@t3tools/client-runtime/club-hub-tasks";
import { describe, expect, it } from "vite-plus/test";
import { indexClubHubPrimaryThreads, resolveClubTaskCardStatus } from "./clubTaskState";

const ENV_ID = EnvironmentId.make("env-local");

function makeShell(overrides: {
  id: string;
  club?: EnvironmentThreadShell["club"];
  runtimeStatus?: "idle" | "completed";
  latestRunStatus?: "completed" | "interrupted";
  startedAt?: string | null;
  deletedAt?: string | null;
  latestUserMessageAt?: string | null;
  latestVisibleMessage?: {
    id: string;
    role: "user" | "assistant";
    text: string;
    createdAt: string;
  } | null;
}): EnvironmentThreadShell {
  const createdAt = "2026-11-25T10:01:00.000Z";
  const visible =
    overrides.latestVisibleMessage !== undefined
      ? overrides.latestVisibleMessage === null
        ? null
        : {
            ...overrides.latestVisibleMessage,
            createdAt: DateTime.makeUnsafe(overrides.latestVisibleMessage.createdAt),
            updatedAt: DateTime.makeUnsafe(overrides.latestVisibleMessage.createdAt),
          }
      : overrides.latestUserMessageAt === null
        ? null
        : {
            id: "msg-1",
            role: "assistant" as const,
            text: "进展",
            createdAt: DateTime.makeUnsafe(createdAt),
            updatedAt: DateTime.makeUnsafe(createdAt),
          };
  return {
    id: ThreadId.make(overrides.id),
    environmentId: ENV_ID,
    title: overrides.id,
    createdAt: "2026-11-25T10:00:00.000Z",
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: null,
    delegatedFrom: null,
    lineage: { parentThreadId: null, relationshipToParent: null, sideChat: false },
    settledOverride: null,
    snoozedUntil: null,
    unreadMessageCount: 0,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: false,
    pendingBackgroundTasks: [],
    club: overrides.club,
    runtime: {
      status: overrides.runtimeStatus ?? "idle",
      startedAt: null,
      activeTurnStartedAt: null,
    },
    latestRun:
      overrides.startedAt === null
        ? null
        : {
            status: overrides.latestRunStatus ?? "completed",
            startedAt: overrides.startedAt ?? createdAt,
            requestedAt: overrides.startedAt ?? createdAt,
            completedAt: "2026-11-25T10:02:00.000Z",
          },
    latestUserMessageAt:
      overrides.latestUserMessageAt === undefined ? createdAt : overrides.latestUserMessageAt,
    source: { latestVisibleMessage: visible, pendingRuntimeRequest: null },
  } as unknown as EnvironmentThreadShell;
}

describe("clubTaskState (web)", () => {
  it("resolveClubTaskCardStatus 准确呈现待回复、稍后隐藏、中断隐藏与协作者回复状态", () => {
    const readCompleted = makeShell({
      id: "task-replied-read",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
    });
    expect(resolveClubTaskCardStatus(readCompleted, { segment: "following" })).toEqual({
      status: "ready",
      replied: true,
      stateAttr: "done",
      label: "Replied",
      visible: true,
    });
    expect(resolveClubTaskCardStatus(readCompleted, { segment: "later" })).toEqual({
      status: "ready",
      replied: false,
      stateAttr: "ready",
      label: null,
      visible: false,
    });

    const interrupted = makeShell({
      id: "task-interrupted",
      club: { kind: "task", agentId: "ajiang" },
      runtimeStatus: "completed",
      latestRunStatus: "interrupted",
    });
    const silentCompletedPeer = makeShell({
      id: "club-participant:task-interrupted:sol",
      club: {
        kind: "participant",
        agentId: "sol",
        sourceThreadId: ThreadId.make("task-interrupted"),
      },
      runtimeStatus: "completed",
      latestRunStatus: "completed",
      latestVisibleMessage: null,
    });
    expect(
      resolveClubTaskCardStatus(interrupted, {
        segment: "following",
        participants: [silentCompletedPeer],
      }),
    ).toEqual({
      status: "ready",
      replied: false,
      stateAttr: "ready",
      label: null,
      visible: false,
    });

    const repliedWithoutPrimaryRun = makeShell({
      id: "task-peer-replied",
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
    expect(resolveClubTaskCardStatus(repliedWithoutPrimaryRun, { segment: "following" })).toEqual({
      status: "ready",
      replied: true,
      stateAttr: "done",
      label: "Replied",
      visible: true,
    });
  });

  it("群任务主责线程索引与逐个扫描结果一致：跳过已删除、按主责 Agent 匹配、无主责取首个", () => {
    const threads = [
      makeShell({
        id: "deleted",
        deletedAt: "2026-11-25T11:00:00.000Z",
        club: { kind: "task", agentId: "a1", hubRoomId: "room-1" },
      }),
      makeShell({ id: "helper", club: { kind: "task", agentId: "a2", hubRoomId: "room-1" } }),
      makeShell({ id: "primary", club: { kind: "task", agentId: "a1", hubRoomId: "room-1" } }),
      makeShell({ id: "club-hub:room-2:a3", club: { kind: "task", agentId: "a3" } }),
      makeShell({ id: "dm", club: { kind: "dm", agentId: "a1" } }),
    ];
    const rooms = [
      { id: "room-1", kind: "task" as const, assigneeAgentId: "a1" },
      { id: "room-1", kind: "task" as const, assigneeAgentId: null },
      { id: "room-1", kind: "task" as const, assigneeAgentId: "missing" },
      { id: "room-2", kind: "task" as const, assigneeAgentId: "a3" },
      { id: "room-2", kind: "group" as const, assigneeAgentId: null },
      { id: "room-3", kind: "task" as const, assigneeAgentId: null },
    ];
    const find = indexClubHubPrimaryThreads(threads);
    expect(rooms.map((room) => find(room)?.id ?? null)).toEqual(
      rooms.map((room) => resolveClubHubPrimaryThread(room, threads)?.id ?? null),
    );
    expect(rooms.map((room) => find(room)?.id ?? null)).toEqual([
      "primary",
      "helper",
      null,
      "club-hub:room-2:a3",
      null,
      null,
    ]);
  });
});
