import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type HubAgentApproval,
  type HubLocalMessage,
  type HubLocalRoomSummary,
  type HubRoom,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "./state/models.ts";

const DEFAULT_HUB_TIMESTAMP = "2026-11-27T00:00:00.000Z";
const DEFAULT_ENV_ID = EnvironmentId.make("env-local");
const DEFAULT_PROJECT_ID = ProjectId.make("proj-1");

export function makeHubApproval(overrides: Partial<HubAgentApproval> = {}): HubAgentApproval {
  return {
    id: "a1",
    roomId: "g1",
    requestSeq: 1,
    requesterUserId: "u-req",
    agentId: "agent-1",
    ownerUserId: "u-owner",
    status: "pending",
    decisionSeq: null,
    taskRoomId: null,
    scope: null,
    revokedAt: null,
    createdAt: DEFAULT_HUB_TIMESTAMP,
    ...overrides,
  };
}

export function makeHubRoom(overrides: Partial<HubRoom> = {}): HubRoom {
  const kind = overrides.kind ?? "task";
  const id = overrides.id ?? "t1";
  return {
    id,
    kind,
    visibility: "private",
    name: kind === "group" || kind === "task" ? "导出日志" : null,
    description: null,
    parentRoomId: kind === "task" ? "g1" : null,
    sourceSeq: kind === "task" ? 3 : null,
    ownerUserId: "u-req",
    assigneeAgentId: kind === "task" ? "agent-1" : null,
    taskNumber: kind === "task" ? 12 : null,
    taskStatus: kind === "task" ? "open" : null,
    lastSeq: 4,
    createdAt: DEFAULT_HUB_TIMESTAMP,
    updatedAt: DEFAULT_HUB_TIMESTAMP,
    ...overrides,
  };
}

export function makeHubRoomSummary(
  overrides: Partial<HubLocalRoomSummary> = {},
): HubLocalRoomSummary {
  const kind = overrides.kind ?? "task";
  const id = overrides.id ?? "task-1";
  return {
    id,
    kind,
    visibility: "private",
    name: kind === "group" || kind === "task" ? id : null,
    description: null,
    parentRoomId: null,
    sourceSeq: null,
    ownerUserId: "user-1",
    assigneeAgentId: null,
    taskNumber: null,
    taskStatus: null,
    lastSeq: 1,
    createdAt: DEFAULT_HUB_TIMESTAMP,
    updatedAt: DEFAULT_HUB_TIMESTAMP,
    lastReadSeq: 0,
    unreadCount: 0,
    memberCount: 2,
    members: [],
    lastMessage: null,
    ...overrides,
  };
}

export function makeHubLocalMessage(overrides: Partial<HubLocalMessage> = {}): HubLocalMessage {
  return {
    id: "m1",
    roomId: "room",
    seq: 1,
    clientMsgId: null,
    senderKind: "user",
    senderId: "u1",
    msgType: "text",
    body: { text: "hi" },
    replyToSeq: null,
    mentions: [],
    createdAt: DEFAULT_HUB_TIMESTAMP,
    state: "committed",
    ...overrides,
  };
}

export interface ClubThreadShellOverrides {
  readonly id: string;
  readonly environmentId?: EnvironmentId;
  readonly title?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly club?: EnvironmentThreadShell["club"];
  readonly taskNumber?: number;
  readonly pullRequests?: EnvironmentThreadShell["source"]["pullRequests"];
  readonly runtimeStatus?: "idle" | "running" | "preparing" | "failed" | "completed";
  readonly lastErrorClass?: "usage_limit";
  readonly latestRunStatus?: "running" | "completed" | "interrupted" | "cancelled" | "failed";
  readonly startedAt?: string | null;
  readonly latestRunCompletedAt?: string | null;
  readonly latestRunBackgroundWake?: boolean;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly unreadMessageCount?: number;
  readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"];
  readonly blockedOnThreadWait?: boolean;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"];
  readonly snoozedUntil?: string | null;
  readonly settledOverride?: "settled" | "unsettled" | null;
  readonly settledAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"];
  readonly lineage?: EnvironmentThreadShell["lineage"];
  readonly latestUserMessageAt?: string | null;
  readonly latestUserAuthoredMessageAt?: string | null;
  readonly latestVisibleMessage?: {
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
  } | null;
}

export function makeClubThreadShell(overrides: ClubThreadShellOverrides): EnvironmentThreadShell {
  const createdAt = overrides.createdAt ?? "2026-11-25T10:00:00.000Z";
  const updatedAt = overrides.updatedAt ?? "2026-11-25T10:02:00.000Z";
  const runtimeStatus = overrides.runtimeStatus ?? "idle";
  const isRunning = runtimeStatus === "running" || runtimeStatus === "preparing";
  const visible = overrides.latestVisibleMessage ?? null;
  return {
    id: ThreadId.make(overrides.id),
    environmentId: overrides.environmentId ?? DEFAULT_ENV_ID,
    projectId: DEFAULT_PROJECT_ID,
    title: overrides.title ?? overrides.id,
    modelSelection: {
      provider: "codex",
      instanceId: "codex" as never,
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    error: null,
    createdAt,
    updatedAt,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    linkOrigin: null,
    goal: null,
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    delegatedFrom: overrides.delegatedFrom ?? null,
    lineage: overrides.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      sideChat: false,
    },
    settledOverride: overrides.settledOverride ?? null,
    settledAt: overrides.settledAt ?? null,
    snoozedUntil: overrides.snoozedUntil ?? null,
    unreadMessageCount: overrides.unreadMessageCount ?? 0,
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    pendingSubagentRequest: overrides.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: 0,
    blockedOnThreadWait: overrides.blockedOnThreadWait ?? false,
    pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
    club: overrides.club,
    runtime: {
      status: runtimeStatus,
      ...(overrides.lastErrorClass === undefined
        ? {}
        : { lastErrorClass: overrides.lastErrorClass }),
      startedAt: isRunning ? (overrides.startedAt ?? "2026-11-25T10:05:00.000Z") : null,
      activeTurnStartedAt: isRunning ? (overrides.startedAt ?? "2026-11-25T10:05:00.000Z") : null,
    },
    latestRun:
      overrides.startedAt === null
        ? null
        : {
            status: overrides.latestRunStatus ?? (isRunning ? "running" : "completed"),
            startedAt: overrides.startedAt ?? "2026-11-25T10:01:00.000Z",
            requestedAt: overrides.startedAt ?? "2026-11-25T10:01:00.000Z",
            completedAt: isRunning
              ? null
              : (overrides.latestRunCompletedAt ?? "2026-11-25T10:02:00.000Z"),
          },
    latestUserMessageAt:
      overrides.latestUserMessageAt === undefined ? updatedAt : overrides.latestUserMessageAt,
    latestUserAuthoredMessageAt: overrides.latestUserAuthoredMessageAt ?? null,
    source: {
      taskNumber: overrides.taskNumber,
      latestVisibleMessage: visible
        ? {
            ...visible,
            id: MessageId.make(visible.id),
            createdAt: DateTime.makeUnsafe(visible.createdAt),
            updatedAt: DateTime.makeUnsafe(visible.createdAt),
          }
        : null,
      latestAssistantMessageAt: visible?.role === "assistant" ? visible.createdAt : null,
      pullRequests: overrides.pullRequests,
      pendingRuntimeRequest: null,
      ...(overrides.latestRunBackgroundWake === undefined
        ? {}
        : { latestRunBackgroundWake: overrides.latestRunBackgroundWake }),
    },
  } as unknown as EnvironmentThreadShell;
}
