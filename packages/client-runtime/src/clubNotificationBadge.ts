import type { HubAgentApproval, HubLocalRoomSummary } from "@t3tools/contracts";

import {
  collectClubLocalRuntimePendingApprovals,
  collectPendingOwnerApprovalTaskRoomIds,
  extractClubHubTaskRoomId,
  isClubHubTaskRelevantToUser,
} from "./clubHubTasks.ts";
import { isActiveLocalGroupClub } from "./clubLocalGroup.ts";
import { isInitiatedClubHubTaskCompletedUnread } from "./clubTaskPresentation.ts";
import {
  clubTaskParticipantKey,
  clubTaskSegment,
  collectClubTaskParticipantsMap,
  isTopLevelClubTask,
} from "./clubTaskState.ts";
import type { EnvironmentThreadShell } from "./state/shell.ts";

export interface ClubHubRoomIndicator {
  readonly hasUnreadMention?: boolean;
  readonly hasPendingApproval?: boolean;
}

export function isClubHubRoomHidden(
  roomId: string,
  lastSeq: number,
  hiddenHubRoomSeqs: Readonly<Record<string, number>>,
): boolean {
  const hiddenSeq = hiddenHubRoomSeqs[roomId];
  return hiddenSeq !== undefined && lastSeq <= hiddenSeq;
}

export interface ClubNotificationBadgeSummary {
  readonly inboxBadgeCount: number;
  readonly tasksBadgeCount: number;
  readonly totalBadgeCount: number;
}

function isClubThreadStrictApprovalPending(thread: EnvironmentThreadShell): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.source.pendingRuntimeRequest?.kind === "auth_refresh" ||
    thread.pendingSubagentRequest === "approval"
  );
}

export function isClubThreadApprovalPending(thread: EnvironmentThreadShell): boolean {
  return (
    isClubThreadStrictApprovalPending(thread) ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest === "user_input"
  );
}

function isClubThreadCompletedUnread(thread: EnvironmentThreadShell): boolean {
  return thread.latestRun?.status === "completed" && (thread.unreadMessageCount ?? 0) > 0;
}

/**
 * 跨端（桌面导航栏 / 移动底部 Tab / 应用图标）统一的未读与通知角标口径：
 * - 收件箱：计未读/审批/被@；免打扰（muted）会话的普通未读绝不计入，仅 @ 本人与待审批计入；
 * - 任务：计关注中本机任务（审批/待回复或本轮完成未读）、进行中待本人审批群任务，
 *   以及我发起且已完成（done）未读的群任务。
 */
export function computeClubNotificationBadges(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly hubRooms: ReadonlyArray<HubLocalRoomSummary>;
  readonly hubPendingApprovals: ReadonlyArray<HubAgentApproval>;
  readonly hubRoomIndicators?: ReadonlyMap<string, ClubHubRoomIndicator>;
  readonly hiddenHubRoomSeqs?: Readonly<Record<string, number>>;
  readonly isThreadHidden?: (thread: EnvironmentThreadShell) => boolean;
  readonly currentUserId: string | null;
  readonly ownedEnvironmentIds?: ReadonlySet<string> | undefined;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  readonly notifyOnApproval?: boolean;
  readonly notifyOnCompletion?: boolean;
}): ClubNotificationBadgeSummary {
  const countApprovals = input.notifyOnApproval !== false;
  const countCompletions = input.notifyOnCompletion !== false;

  const pendingApprovalRoomIds = new Set<string>();
  const pendingOutreachAgentIds = new Set<string>();
  const pendingLocalRuntimeRoomIds = countApprovals
    ? collectClubLocalRuntimePendingApprovals(input.threads, input.hubRooms, {
        ownedEnvironmentIds: input.ownedEnvironmentIds,
        ownedAgentIds: input.ownedAgentIds,
      }).pendingCountByRoomId
    : new Map<string, number>();
  if (countApprovals) {
    for (const approval of input.hubPendingApprovals) {
      if (approval.status !== "pending") continue;
      if (input.currentUserId !== null && approval.ownerUserId !== input.currentUserId) continue;
      pendingApprovalRoomIds.add(approval.roomId);
      // 仅外派与跨 Owner 直连私聊（Owner 不在对应 dm_agent 房内）锚定到 Agent 主私聊行计数；
      // 群入群邀请（invite）所在群已在 pendingApprovalRoomIds 计数，避免重复 +2。
      if (approval.outreach !== undefined || approval.kind === "direct_dm") {
        pendingOutreachAgentIds.add(approval.agentId);
      }
    }
    for (const roomId of pendingLocalRuntimeRoomIds.keys()) {
      pendingApprovalRoomIds.add(roomId);
    }
  }
  const pendingApprovalTaskRoomIds = new Set(
    collectPendingOwnerApprovalTaskRoomIds(input.hubPendingApprovals, input.currentUserId),
  );
  if (countApprovals) {
    for (const roomId of pendingLocalRuntimeRoomIds.keys()) {
      pendingApprovalTaskRoomIds.add(roomId);
    }
  }
  const hubRoomsById = new Map(input.hubRooms.map((room) => [room.id, room] as const));
  const coveredHubTaskRoomIds = new Set<string>();

  let inboxBadgeCount = 0;
  let tasksBadgeCount = 0;
  const participantsByKey = collectClubTaskParticipantsMap(input.threads);

  for (const thread of input.threads) {
    if (thread.deletedAt || thread.archivedAt) continue;
    const canOperateLocalThread =
      input.ownedEnvironmentIds === undefined ||
      input.ownedEnvironmentIds.has(thread.environmentId);

    if (thread.club?.kind === "dm" || isActiveLocalGroupClub(thread.club)) {
      const groupParticipants =
        thread.club.kind === "group"
          ? participantsByKey.get(clubTaskParticipantKey(thread.environmentId, thread.id))
          : undefined;
      const hasHubOutreachApproval =
        thread.club.kind === "dm" &&
        thread.club.agentId !== undefined &&
        pendingOutreachAgentIds.has(thread.club.agentId);
      const hasStrictApproval =
        countApprovals &&
        ((canOperateLocalThread &&
          (isClubThreadStrictApprovalPending(thread) ||
            (groupParticipants?.some(isClubThreadStrictApprovalPending) ?? false))) ||
          hasHubOutreachApproval);
      const hasApproval =
        hasStrictApproval ||
        (countApprovals &&
          canOperateLocalThread &&
          (isClubThreadApprovalPending(thread) ||
            (groupParticipants?.some(isClubThreadApprovalPending) ?? false)));
      if (!hasStrictApproval && input.isThreadHidden?.(thread) === true) {
        continue;
      }
      const hasUnread = (thread.unreadMessageCount ?? 0) > 0;
      if (hasApproval || hasUnread) {
        inboxBadgeCount += 1;
      }
      continue;
    }

    const participants =
      thread.club?.kind === "task"
        ? participantsByKey.get(clubTaskParticipantKey(thread.environmentId, thread.id))
        : undefined;
    if (isTopLevelClubTask(thread)) {
      const coveredRoomId = extractClubHubTaskRoomId(thread);
      if (coveredRoomId !== null) coveredHubTaskRoomIds.add(coveredRoomId);
      const segment = clubTaskSegment(thread, { participants });
      if (segment === "following") {
        const hasStrictApproval =
          canOperateLocalThread &&
          (isClubThreadStrictApprovalPending(thread) ||
            (participants?.some(isClubThreadStrictApprovalPending) ?? false));
        const isHidden = input.isThreadHidden?.(thread) === true;
        if (isHidden && !(countApprovals && hasStrictApproval)) {
          continue;
        }
        const hasApproval =
          hasStrictApproval ||
          (canOperateLocalThread &&
            (isClubThreadApprovalPending(thread) ||
              (participants?.some(isClubThreadApprovalPending) ?? false)));
        const notify =
          (countApprovals && hasApproval) ||
          (countCompletions && isClubThreadCompletedUnread(thread));
        if (notify) {
          tasksBadgeCount += 1;
        }
      } else if (
        segment === "completed" &&
        coveredRoomId !== null &&
        countCompletions &&
        thread.settledOverride === "settled"
      ) {
        const linkedRoom = hubRoomsById.get(coveredRoomId);
        if (linkedRoom && isInitiatedClubHubTaskCompletedUnread(linkedRoom, input.currentUserId)) {
          tasksBadgeCount += 1;
        }
      }
    }
  }

  for (const room of input.hubRooms) {
    const indicator = input.hubRoomIndicators?.get(room.id);
    const hasApproval =
      countApprovals &&
      (pendingApprovalRoomIds.has(room.id) || indicator?.hasPendingApproval === true);

    if (room.kind === "group" || room.kind === "dm_human" || room.kind === "dm_agent") {
      if (
        room.hidden ||
        (input.hiddenHubRoomSeqs &&
          isClubHubRoomHidden(room.id, room.lastSeq, input.hiddenHubRoomSeqs))
      ) {
        continue;
      }
      // 免打扰的会话普通未读绝不计入角标，@ 本人和待审批照常计入。
      const hasUnreadMention =
        room.hasUnreadMention === true || indicator?.hasUnreadMention === true;
      const countsUnread = room.unreadCount > 0 && room.muted !== true;
      if (countsUnread || hasApproval || hasUnreadMention) {
        inboxBadgeCount += 1;
      }
    } else if (room.kind === "task") {
      if (
        coveredHubTaskRoomIds.has(room.id) ||
        !isClubHubTaskRelevantToUser({
          room,
          currentUserId: input.currentUserId,
          ownedAgentIds: input.ownedAgentIds,
          pendingApprovalTaskRoomIds,
        })
      ) {
        continue;
      }
      if (room.taskStatus === "closed") continue;
      if (room.taskStatus === "done") {
        // 我发起的群任务完成后移入「已完成」，存在未读结果时仍计入角标，查看后即刻清零；
        // 非本人发起的协办/围观群任务不计入，避免噪音。
        if (countCompletions && isInitiatedClubHubTaskCompletedUnread(room, input.currentUserId)) {
          tasksBadgeCount += 1;
        }
        continue;
      }
      if (hasApproval || (countApprovals && pendingApprovalTaskRoomIds.has(room.id))) {
        tasksBadgeCount += 1;
      }
    }
  }

  return {
    inboxBadgeCount,
    tasksBadgeCount,
    totalBadgeCount: inboxBadgeCount + tasksBadgeCount,
  };
}
