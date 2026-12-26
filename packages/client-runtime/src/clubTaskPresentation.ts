import { scopeThreadRef } from "./environment/scoped.ts";
import type {
  EnvironmentId,
  CreatedThreadItem,
  HubLocalRoomSummary,
  HubRoom,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { resolveClubHubPrimaryThread, type ClubHubTaskThreadLike } from "./clubHubTasks.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

/**
 * How one agent's output reads inside a task (local DM task or Hub task).
 * - `primary-full`: unboxed, with process (tool calls, work log).
 * - `bubble-result`: a bubble with turn results only, no process.
 */
export type ClubTaskAgentPresentation = "primary-full" | "bubble-result";

/**
 * Whether the viewer is allowed to inspect an agent's full session (thinking,
 * tool calls, intermediate turns) inside a collaborative task. Any agent owned
 * by the viewer ("me") is inspectable in full, whether primary or collaborator;
 * non-owners only see turn outputs and results.
 */
export function canViewTaskAgentFullSession(input: {
  readonly agentOwnerUserId: string | null | undefined;
  readonly viewerUserId: string | null | undefined;
}): boolean {
  const { agentOwnerUserId, viewerUserId } = input;
  return Boolean(agentOwnerUserId && viewerUserId && agentOwnerUserId === viewerUserId);
}

/**
 * Only the task's primary agent, seen by that agent's owner, renders unboxed
 * inline with its process; collaborators and non-owner agents read as result
 * bubbles in the task timeline (while owned collaborators still allow opening
 * their full session via `canViewTaskAgentFullSession`).
 */
export function resolveTaskAgentPresentation(input: {
  readonly primaryAgentId: string | null | undefined;
  readonly agentId: string;
  readonly agentOwnerUserId: string | null | undefined;
  readonly viewerUserId: string | null | undefined;
}): ClubTaskAgentPresentation {
  const { primaryAgentId, agentId, agentOwnerUserId, viewerUserId } = input;
  if (!primaryAgentId || agentId !== primaryAgentId) return "bubble-result";
  return canViewTaskAgentFullSession({ agentOwnerUserId, viewerUserId })
    ? "primary-full"
    : "bubble-result";
}

export type ClubHubTaskOpenTarget<T> =
  | { readonly kind: "local-thread"; readonly thread: T }
  | {
      readonly kind: "hub";
      /** The viewer owns the primary agent but this device has no local thread for it. */
      readonly primaryThreadMissing: boolean;
    };

/**
 * Where opening a Hub task lands: the primary agent's local thread for its
 * owner, the Hub task room for everyone else. A local primary thread only
 * exists on the owner's node, so it also stands in for an unknown owner.
 */
export function resolveClubHubTaskOpenTarget<T extends ClubHubTaskThreadLike>(input: {
  readonly room: Pick<HubRoom, "id" | "kind" | "assigneeAgentId"> & {
    readonly assigneeOwnerUserId?: string | null | undefined;
  };
  readonly localThreads: ReadonlyArray<T>;
  readonly viewerUserId: string | null | undefined;
}): ClubHubTaskOpenTarget<T> {
  const { room, localThreads, viewerUserId } = input;
  const ownerKnown = room.assigneeOwnerUserId != null;
  const viewerOwnsPrimary =
    room.assigneeAgentId !== null &&
    resolveTaskAgentPresentation({
      primaryAgentId: room.assigneeAgentId,
      agentId: room.assigneeAgentId,
      agentOwnerUserId: room.assigneeOwnerUserId,
      viewerUserId,
    }) === "primary-full";
  if (ownerKnown && !viewerOwnsPrimary) return { kind: "hub", primaryThreadMissing: false };
  const thread = resolveClubHubPrimaryThread(room, localThreads);
  if (thread) return { kind: "local-thread", thread };
  return { kind: "hub", primaryThreadMissing: viewerOwnsPrimary };
}

function isThreadApprovalPending(
  thread: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "pendingSubagentRequest">,
): boolean {
  return thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval";
}

/**
 * 我发起的群任务已完成且存在未读结果：
 * 仅当 taskStatus === "done"（不含废弃 closed）、发起人为当前用户、且 unreadCount > 0 时返回 true；
 * 用户进入查看后 markRead 将 unreadCount 清零，即刻返回 false。
 */
export function isInitiatedClubHubTaskCompletedUnread(
  room: Pick<HubLocalRoomSummary, "unreadCount"> &
    Partial<Pick<HubLocalRoomSummary, "taskStatus" | "ownerUserId">>,
  currentUserId: string | null | undefined,
): boolean {
  return (
    currentUserId != null &&
    room.ownerUserId === currentUserId &&
    room.taskStatus === "done" &&
    room.unreadCount > 0
  );
}

/**
 * 双端统一的本地任务未读判定：存在未读消息或主责/协作者存在待审批；
 * 已归档任务不再提示未读；已验收任务默认不提示未读，但关联「我发起且已完成未读」群任务时仍提示未读。
 */
export function isClubLocalTaskUnread(
  task: Pick<
    EnvironmentThreadShell,
    "unreadMessageCount" | "hasPendingApprovals" | "pendingSubagentRequest"
  > &
    Partial<Pick<EnvironmentThreadShell, "settledOverride" | "archivedAt">>,
  participants?: ReadonlyArray<
    Pick<EnvironmentThreadShell, "hasPendingApprovals" | "pendingSubagentRequest">
  >,
  options?: {
    readonly hubRoom?:
      | (Pick<HubLocalRoomSummary, "unreadCount"> &
          Partial<Pick<HubLocalRoomSummary, "taskStatus" | "ownerUserId">>)
      | null
      | undefined;
    readonly currentUserId?: string | null | undefined;
  },
): boolean {
  if ((task.archivedAt ?? null) !== null) return false;
  if (task.settledOverride === "settled") {
    return options?.hubRoom
      ? isInitiatedClubHubTaskCompletedUnread(options.hubRoom, options.currentUserId)
      : false;
  }
  return (
    (task.unreadMessageCount ?? 0) > 0 ||
    isThreadApprovalPending(task) ||
    (participants?.some(isThreadApprovalPending) ?? false)
  );
}

/**
 * 双端统一的群任务未读判定：
 * - 已关闭（closed）任务不提示未读；
 * - 已完成（done）任务仅在「我发起且存在未读结果」时提示未读，进入查看后即刻清零；
 * - 进行中任务存在未读消息或待当前用户处理的审批时提示未读。
 */
export function isClubHubTaskUnread(
  room: Pick<HubLocalRoomSummary, "unreadCount"> &
    Partial<Pick<HubLocalRoomSummary, "taskStatus" | "ownerUserId">>,
  options?: {
    readonly currentUserId?: string | null | undefined;
    readonly pendingApprovalsCount?: number | undefined;
    readonly hasPendingApproval?: boolean | undefined;
  },
): boolean {
  if (room.taskStatus === "closed") return false;
  if (room.taskStatus === "done") {
    return isInitiatedClubHubTaskCompletedUnread(room, options?.currentUserId);
  }
  return (
    room.unreadCount > 0 ||
    (options?.pendingApprovalsCount ?? 0) > 0 ||
    options?.hasPendingApproval === true
  );
}

function pickLatestClubTaskTimestamp(
  ...candidates: ReadonlyArray<string | null | undefined>
): string | null {
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  let fallback: string | null = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    fallback ??= candidate;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && ms > latestMs) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest ?? fallback;
}

/**
 * 双端统一的本地任务最新可见消息时间：
 * 优先取主线程最新可见消息（含用户新输入、Agent 回复与协作者公开回复）与关联群任务房最新消息中的较晚者；
 * 无消息摘要时回退到用户消息时间或创建时间。
 */
export function resolveClubLocalTaskActivityTimestamp(
  task: Pick<
    EnvironmentThreadShell,
    "createdAt" | "latestUserMessageAt" | "latestUserAuthoredMessageAt"
  > & {
    readonly source: Pick<EnvironmentThreadShell["source"], "latestVisibleMessage">;
  },
  hubRoom?: Pick<HubLocalRoomSummary, "lastMessage"> | null | undefined,
): string {
  const message = task.source.latestVisibleMessage;
  const visibleAt = message ? DateTime.formatIso(message.createdAt ?? message.updatedAt) : null;
  const hubAt = hubRoom?.lastMessage?.createdAt ?? null;
  if (visibleAt !== null || hubAt !== null) {
    return pickLatestClubTaskTimestamp(visibleAt, hubAt) ?? task.createdAt;
  }
  return (
    pickLatestClubTaskTimestamp(task.latestUserAuthoredMessageAt, task.latestUserMessageAt) ??
    task.createdAt
  );
}

/** 双端统一的群任务最新可见消息时间。 */
export function resolveClubHubTaskActivityTimestamp(
  room: Pick<HubLocalRoomSummary, "lastMessage" | "updatedAt" | "createdAt">,
): string {
  return room.lastMessage?.createdAt ?? room.updatedAt ?? room.createdAt;
}

/** 按时间倒序比较 ISO 时间戳，兼容毫秒精度与时区偏移差异。 */
export function compareClubTaskTimestampsDesc(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    if (leftMs !== rightMs) return rightMs - leftMs;
  } else if (Number.isFinite(leftMs) !== Number.isFinite(rightMs)) {
    return Number.isFinite(rightMs) ? 1 : -1;
  }
  return right.localeCompare(left);
}

export function compareClubTaskRowsDesc(
  left: { readonly timestamp: string; readonly key: string },
  right: { readonly timestamp: string; readonly key: string },
): number {
  return (
    compareClubTaskTimestampsDesc(left.timestamp, right.timestamp) ||
    right.key.localeCompare(left.key)
  );
}

/** A Hub room has no local thread. A remote id is meaningful only on its own machine. */
export function createdThreadTarget(item: CreatedThreadItem, environmentId: EnvironmentId) {
  const target = item.externalTask;
  return target?.kind === "group"
    ? { roomId: target.roomId }
    : scopeThreadRef(target?.environmentId ?? environmentId, item.targetThreadId);
}

export function createdTaskNumber(item: CreatedThreadItem, thread: EnvironmentThreadShell | null) {
  return thread?.club?.kind === "task"
    ? thread.source.taskNumber
    : item.externalTask?.kind === "remote"
      ? item.externalTask.taskNumber
      : undefined;
}
