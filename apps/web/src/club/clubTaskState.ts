import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { CLUB_TASK_STATUS_LABELS } from "@t3tools/client-runtime/club-task-labels";
import {
  extractClubHubTaskRoomId,
  type ClubHubTaskThreadLike,
} from "@t3tools/client-runtime/club-hub-tasks";
import {
  compareClubTaskRowsDesc,
  compareClubTaskTimestampsDesc,
  isClubHubTaskUnread,
  isClubLocalTaskUnread,
  isInitiatedClubHubTaskCompletedUnread,
  resolveClubHubTaskActivityTimestamp,
  resolveClubLocalTaskActivityTimestamp,
} from "@t3tools/client-runtime/club-task-presentation";
import { clubTaskStatusKey } from "@t3tools/client-runtime/club-task-state";
import type { HubLocalRoomSummary, HubRoom } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export {
  compareClubTaskRowsDesc,
  compareClubTaskTimestampsDesc,
  isClubHubTaskUnread,
  isClubLocalTaskUnread,
  isInitiatedClubHubTaskCompletedUnread,
  resolveClubHubTaskActivityTimestamp,
};
export {
  resolveClubTaskActiveStartedAt,
  resolveClubTaskWaitingStartedAt,
} from "@t3tools/client-runtime/state/models";

export {
  buildClubTaskRows,
  CLUB_LATER_SNOOZE_UNTIL,
  clubTaskParticipantKey,
  clubTaskSegment,
  collectClubTaskParticipantsMap,
  hasPendingClubParticipantCard,
  isClubTaskUnstarted,
  isTopLevelClubTask,
  resolveClubTaskAttentionParticipant,
  resolveClubTaskParticipants,
  type ClubTaskIdentity,
} from "@t3tools/client-runtime/club-task-state";
/** 本地任务状态键（含协作者状态提升），与手机端同一推导。 */
export const clubTaskStatus = clubTaskStatusKey;

export type ClubTaskSegment = "following" | "later" | "completed" | "insights";

export function isClubTaskAccepted(task: Pick<EnvironmentThreadShell, "settledOverride">) {
  return task.settledOverride === "settled";
}

/** 按群任务房间归集本地线程，查找与 resolveClubHubPrimaryThread 一致但免去逐房间全量扫描。 */
export function indexClubHubPrimaryThreads<T extends ClubHubTaskThreadLike>(
  localThreads: ReadonlyArray<T>,
): (room: Pick<HubRoom, "id" | "kind" | "assigneeAgentId">) => T | null {
  const byRoomId = new Map<string, T[]>();
  for (const thread of localThreads) {
    if (thread.deletedAt != null) continue;
    const roomId = extractClubHubTaskRoomId(thread);
    if (roomId === null) continue;
    const list = byRoomId.get(roomId);
    if (list) list.push(thread);
    else byRoomId.set(roomId, [thread]);
  }
  return (room) => {
    if (room.kind !== "task") return null;
    const candidates = byRoomId.get(room.id);
    if (!candidates) return null;
    if (room.assigneeAgentId === null) return candidates[0] ?? null;
    return candidates.find((thread) => thread.club?.agentId === room.assigneeAgentId) ?? null;
  };
}

type ClubTaskStatusKey = ReturnType<typeof clubTaskStatus>;

interface ClubTaskCardStatusPresentation {
  readonly status: ClubTaskStatusKey;
  readonly replied: boolean;
  readonly stateAttr: ClubTaskStatusKey;
  readonly label: string | null;
  readonly visible: boolean;
}

export function resolveClubTaskCardStatus(
  task: EnvironmentThreadShell,
  options: {
    readonly segment: ClubTaskSegment;
    readonly participants?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  },
): ClubTaskCardStatusPresentation {
  const status = clubTaskStatus(task, options.participants);
  const isLater = options.segment === "later";
  const hasPublicReply =
    task.latestRun?.status === "completed" ||
    (task.latestRun === null &&
      (task.source.latestVisibleMessage?.role === "assistant" ||
        task.source.latestAssistantMessageAt != null));
  const replied = !isLater && status === "ready" && hasPublicReply;
  const visible = !isLater && status !== "idle" && (status !== "ready" || replied);
  return {
    status,
    replied,
    stateAttr: replied ? "done" : status,
    label: visible ? clubTaskStatusLabel[replied ? "replied" : status] : null,
    visible,
  };
}

export const clubTaskStatusLabel = CLUB_TASK_STATUS_LABELS;

export function clubTaskFinishedAt(task: EnvironmentThreadShell): string {
  return (isClubTaskAccepted(task) ? task.settledAt : task.archivedAt) ?? task.createdAt;
}

export function clubTaskVisibleMessage(task: EnvironmentThreadShell) {
  const message = task.source.latestVisibleMessage;
  return message
    ? {
        messageId: message.id,
        createdAt: DateTime.formatIso(message.createdAt ?? message.updatedAt),
      }
    : undefined;
}

export function clubTaskFeedbackAt(
  task: EnvironmentThreadShell,
  hubRoom?: Pick<HubLocalRoomSummary, "lastMessage"> | null | undefined,
): string {
  return resolveClubLocalTaskActivityTimestamp(task, hubRoom);
}

export type ClubStatusTone = "working" | "waiting" | "error" | "done" | "muted";

export const CLUB_STATUS_DOT_CLASS: Record<ClubStatusTone, string> = {
  working: "club-dot-working",
  waiting: "club-dot-waiting",
  error: "club-dot-error",
  done: "club-dot-done",
  muted: "club-dot-muted",
};

export const CLUB_STATUS_TEXT_CLASS: Record<ClubStatusTone, string> = {
  working: "club-tone-working",
  waiting: "club-tone-waiting",
  error: "club-tone-error",
  done: "club-tone-done",
  muted: "club-tone-muted",
};

export function resolveClubPillTone(dotClass: string): ClubStatusTone {
  if (dotClass.includes("sky")) return "working";
  if (dotClass.includes("red")) return "error";
  if (dotClass.includes("emerald")) return "done";
  if (dotClass.includes("muted")) return "muted";
  return "waiting";
}
