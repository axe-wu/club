import {
  resolveClubTaskWaitingStartedAt as resolveSharedClubTaskWaitingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { clubTaskSegment, clubTaskStatusKey } from "@t3tools/client-runtime/club-task-state";
import type { ClubHubTaskStatus } from "@t3tools/client-runtime/club-hub-tasks";
import {
  CLUB_TASK_STATUS_LABELS,
  type ClubTaskStatusKey,
} from "@t3tools/client-runtime/club-task-labels";
import { formatClubTaskCodeTitle } from "@t3tools/client-runtime/club-task-code";
import type { ClubAgent } from "@t3tools/contracts";

import type { MessageResolver } from "../../i18n/messages";
export { stripClubMarkdownPreview } from "@t3tools/shared/clubMessagePreview";
export type { ClubTaskStatusKey } from "@t3tools/client-runtime/club-task-labels";

export type ClubTaskSegment = "following" | "later" | "completed";

// 分段与状态推导与桌面端共用 @t3tools/client-runtime/club-task-state。
export {
  buildClubTaskRows,
  CLUB_LATER_SNOOZE_UNTIL,
  clubTaskParticipantKey,
  clubTaskSegment,
  clubTaskStatusKey,
  collectClubTaskParticipantsMap,
  hasPendingClubParticipantCard,
  isClubTaskLaterSnoozed,
  isClubTaskUnstarted,
  isTopLevelClubTask,
  resolveClubTaskAttentionParticipant,
  resolveClubTaskParticipants,
} from "@t3tools/client-runtime/club-task-state";

/** 本地任务标题「任务 #N 标题」；渲染中传 useMessages()，回调里传 `m`。 */
export function clubTaskTitle(
  title: string,
  taskNumber: number | null | undefined,
  resolve: MessageResolver,
): string {
  return formatClubTaskCodeTitle("local", taskNumber, title, resolve);
}

export type ClubTaskStatusTone =
  | "statusDone"
  | "statusFailed"
  | "statusRunning"
  | "statusWaiting"
  | "muted";

export interface ClubTaskDisplayStatus {
  readonly key: ClubTaskStatusKey | "replied" | "unassigned";
  readonly label: string;
  readonly tone: ClubTaskStatusTone;
}

// 对齐桌面端 SidebarThreadRow.tsx 的任务卡片展示口径：
// idle 与「稍后」分组不展示状态标签；已完成本轮回复无论是否已读均保留「待回复」（绿色）。
// 标签表与桌面端共用 @t3tools/client-runtime/club-task-labels。
export const clubTaskStatusLabel = CLUB_TASK_STATUS_LABELS;

/** 对齐桌面端 SidebarThreadRow：later/idle 隐藏状态标签；完成回复持续显示「已回复」；后台等待显示「监听中」。 */
export function clubTaskDisplayStatus(
  task: EnvironmentThreadShell,
  options?: {
    readonly segment?: ClubTaskSegment;
    readonly participants?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  },
): ClubTaskDisplayStatus | null {
  const segment =
    options?.segment ?? clubTaskSegment(task, { participants: options?.participants });
  const key = clubTaskStatusKey(task, options?.participants);
  if (segment === "later" || key === "idle") {
    return null;
  }
  if (key === "ready") {
    const hasPublicReply =
      task.latestRun?.status === "completed" ||
      (task.latestRun === null &&
        (task.source.latestVisibleMessage?.role === "assistant" ||
          task.source.latestAssistantMessageAt != null));
    return hasPublicReply
      ? { key: "replied", label: CLUB_TASK_STATUS_LABELS.replied, tone: "statusDone" }
      : null;
  }
  const label = clubTaskStatusLabel[key];
  switch (key) {
    case "done":
      return { key, label, tone: "statusDone" };
    case "closed":
      return { key, label, tone: "muted" };
    case "preparing":
    case "working":
    case "waiting":
      return { key, label, tone: "statusRunning" };
    case "failed":
      return { key, label, tone: "statusFailed" };
    case "input":
    case "approval":
    case "request":
    case "limited":
    case "auth-refresh":
      return { key, label, tone: "statusWaiting" };
  }
}

/** 群任务房状态映射到与本地任务卡相同的状态键与色调，图标与筛选直接按状态键对应。 */
export function clubHubTaskDisplayStatus(status: ClubHubTaskStatus): ClubTaskDisplayStatus {
  switch (status.key) {
    case "done":
      return { key: "done", label: status.label, tone: "statusDone" };
    case "closed":
      return { key: "closed", label: status.label, tone: "muted" };
    case "unassigned":
      return { key: "unassigned", label: status.label, tone: "statusWaiting" };
    case "waiting":
      return { key: "approval", label: status.label, tone: "statusWaiting" };
    case "running":
      return { key: "working", label: status.label, tone: "statusRunning" };
    case "replied":
      return { key: "replied", label: status.label, tone: "statusDone" };
  }
}

export function clubTaskStatus(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): ClubTaskDisplayStatus | null {
  return clubTaskDisplayStatus(task, { participants });
}

export { resolveClubTaskActiveStartedAt } from "@t3tools/client-runtime/state/models";

export function resolveClubTaskWaitingStartedAt(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): string | null {
  return (
    resolveSharedClubTaskWaitingStartedAt(task, participants) ?? task.latestRun?.startedAt ?? null
  );
}

export interface ClubTaskCardAgent {
  readonly agentId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

/**
 * 收集本地任务卡片右下角展示的协同 Agent 列表：创建/主负责 Agent 排首位，
 * 其后按创建时间升序附加所有关联的 `participant` 协同 Agent（去重）。
 */
export function resolveClubLocalTaskAgents(
  task: EnvironmentThreadShell,
  allThreads: Iterable<EnvironmentThreadShell>,
  clubAgents: Readonly<Record<string, ClubAgent>> | undefined,
): readonly ClubTaskCardAgent[] {
  const seen = new Set<string>();
  const result: ClubTaskCardAgent[] = [];
  const pushAgent = (agentId: string, fallbackName?: string) => {
    if (!agentId || seen.has(agentId)) return;
    seen.add(agentId);
    const config = clubAgents?.[agentId];
    if (!config && !fallbackName) return;
    result.push({
      agentId,
      name: config?.name ?? fallbackName ?? agentId,
      avatarUrl: config?.avatarUrl ?? null,
    });
  };

  if (task.club?.kind === "task" && task.club.agentId) {
    pushAgent(task.club.agentId);
  }

  const participants: EnvironmentThreadShell[] = [];
  for (const candidate of allThreads) {
    if (
      candidate.environmentId === task.environmentId &&
      !candidate.deletedAt &&
      candidate.club?.kind === "participant" &&
      candidate.club.sourceThreadId === task.id
    ) {
      participants.push(candidate);
    }
  }
  participants.sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      (left.club?.kind === "participant" ? left.club.agentId : "").localeCompare(
        right.club?.kind === "participant" ? right.club.agentId : "",
      ),
  );
  for (const participant of participants) {
    if (participant.club?.kind === "participant") {
      pushAgent(participant.club.agentId, participant.title);
    }
  }
  return result;
}
