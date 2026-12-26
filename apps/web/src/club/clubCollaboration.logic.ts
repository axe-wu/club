import {
  MessageId,
  TurnItemId,
  type ClubAgent,
  type ClubTurnDelivery,
  type EnvironmentId,
  type OrchestrationMessageContext,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export interface ClubTaskMember {
  readonly agentId: string;
  readonly name: string;
  readonly avatarUrl: string;
  readonly role: "primary" | "collaborator";
  readonly threadId: ThreadId;
  readonly running: boolean;
}

/**
 * 推导 Club 任务的成员列表：主责 Agent 始终排首位且不被协作者覆盖，
 * 其后按创建时间升序附加所有未删除的 `participant` 协作者（去重）。
 */
export function resolveClubTaskMembers(input: {
  readonly task: Pick<EnvironmentThreadShell, "id" | "environmentId" | "club" | "runtime">;
  readonly allThreads: Iterable<EnvironmentThreadShell>;
  readonly clubAgents: Readonly<Record<string, ClubAgent>> | undefined;
}): ReadonlyArray<ClubTaskMember> {
  const { task, allThreads, clubAgents } = input;
  if (task.club?.kind !== "task") return [];
  const seen = new Set<string>();
  const members: ClubTaskMember[] = [];
  const push = (
    agentId: string,
    role: ClubTaskMember["role"],
    threadId: ThreadId,
    running: boolean,
    fallbackName?: string,
  ) => {
    if (!agentId || seen.has(agentId)) return;
    seen.add(agentId);
    const profile =
      clubAgents && Object.hasOwn(clubAgents, agentId) ? clubAgents[agentId] : undefined;
    if (!profile && !fallbackName) return;
    members.push({
      agentId,
      name: profile?.name ?? fallbackName ?? agentId,
      avatarUrl: profile?.avatarUrl ?? "",
      role,
      threadId,
      running,
    });
  };

  if (task.club.agentId) {
    push(task.club.agentId, "primary", task.id, threadRuntimeIsActive(task.runtime));
  }

  const participants: EnvironmentThreadShell[] = [];
  for (const candidate of allThreads) {
    if (
      candidate.environmentId === task.environmentId &&
      candidate.deletedAt === null &&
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
      push(
        participant.club.agentId,
        "collaborator",
        participant.id,
        threadRuntimeIsActive(participant.runtime),
        participant.title,
      );
    }
  }
  return members;
}

/**
 * 合并当前主责线程、时间线中的投递记录与已关联的 `participant` 会话，确保协作唤醒主责、
 * 跨任务二次加入或历史翻页后，主责与协作者的实时过程气泡均不会漏显或重复。
 */
export function collectClubActivityDeliveries(input: {
  readonly primaryAgentId?: string | undefined;
  readonly rowDeliveries: ReadonlyArray<ClubTurnDelivery>;
  readonly environmentId: EnvironmentId;
  readonly taskThreadId: ThreadId | undefined;
  readonly allThreads: Iterable<EnvironmentThreadShell>;
}): ReadonlyArray<ClubTurnDelivery> {
  const byThread = new Map<ThreadId, ClubTurnDelivery>();
  if (input.primaryAgentId !== undefined && input.taskThreadId !== undefined) {
    byThread.set(input.taskThreadId, {
      agentId: input.primaryAgentId,
      threadId: input.taskThreadId,
      messageId: MessageId.make(`club-primary-activity:${input.taskThreadId}`),
    });
  }
  for (const delivery of input.rowDeliveries) {
    byThread.set(delivery.threadId, delivery);
  }
  if (input.taskThreadId !== undefined) {
    for (const shell of input.allThreads) {
      if (
        shell.environmentId === input.environmentId &&
        shell.deletedAt === null &&
        shell.archivedAt === null &&
        shell.club?.kind === "participant" &&
        shell.club.sourceThreadId === input.taskThreadId &&
        !byThread.has(shell.id)
      ) {
        byThread.set(shell.id, {
          agentId: shell.club.agentId,
          threadId: shell.id,
          messageId: MessageId.make(`club-participant-activity:${shell.id}`),
          publicProjection: true,
        });
      }
    }
  }
  return [...byThread.values()];
}

export function isClubDeliveryWorking(status: OrchestrationV2Run["status"] | undefined): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

export function resolveClubActivityRun(
  runs: ReadonlyArray<OrchestrationV2Run> | undefined,
): OrchestrationV2Run | undefined {
  return (
    runs?.findLast((candidate) => isClubDeliveryWorking(candidate.status)) ??
    runs?.findLast((candidate) => candidate.status === "queued")
  );
}

type ClubInlineDeliveryTone = "working" | "pending" | "failed" | "stopped" | "done";

interface ClubDeliveryPresentation {
  readonly label: string;
  readonly tone: ClubInlineDeliveryTone;
  readonly statusText: string | null;
}

/** 统一推导协作投递的弹窗文案与行内徽标状态，避免状态判断在组件与徽标处各写一遍。 */
export function clubDeliveryPresentation(
  input: {
    readonly status: OrchestrationV2Run["status"] | undefined;
    readonly deliveryFailed: boolean;
    readonly fallbackLabel: string;
  },
  resolve: MessageResolver = m,
): ClubDeliveryPresentation {
  const { status, deliveryFailed, fallbackLabel } = input;
  if (isClubDeliveryWorking(status)) {
    return status === "waiting"
      ? {
          label: resolve(msg("Waiting to be handled")),
          tone: "working",
          statusText: resolve(msg("Waiting to be handled")),
        }
      : {
          label: resolve(msg("Running", { $context: "delivery status" })),
          tone: "working",
          statusText: null,
        };
  }
  if (status === "queued") {
    return {
      label: resolve(msg("Queued for handling")),
      tone: "pending",
      statusText: resolve(msg("Pending", { $context: "delivery status" })),
    };
  }
  if (status === "failed") {
    return {
      label: resolve(msg("Run failed", { $context: "delivery status" })),
      tone: "failed",
      statusText: resolve(msg("Run failed", { $context: "delivery status" })),
    };
  }
  if (status === "interrupted" || status === "cancelled") {
    return {
      label: resolve(msg("This turn was stopped")),
      tone: "stopped",
      statusText: resolve(msg("Stopped", { $context: "delivery status" })),
    };
  }
  if (status === "completed") {
    return {
      label: resolve(msg("Finished", { $context: "delivery status" })),
      tone: "done",
      statusText: null,
    };
  }
  if (deliveryFailed) {
    return {
      label: resolve(msg("Delivery failed")),
      tone: "failed",
      statusText: resolve(msg("Delivery failed")),
    };
  }
  return { label: fallbackLabel, tone: "pending", statusText: null };
}

/** 拆分 L2 协作消息的行内接收对象条与行下残留投递，避免重复展示并兼容带同伴开局的 clubPublication。 */
export function partitionClubUserDeliveries(input: {
  readonly deliveries: ReadonlyArray<ClubTurnDelivery>;
  readonly primaryAgentId: string | undefined;
  readonly senderAgentId?: string | undefined;
  readonly skipInlineStrip: boolean;
}): {
  readonly inlineStrip: ReadonlyArray<ClubTurnDelivery>;
  readonly belowRow: ReadonlyArray<ClubTurnDelivery>;
} {
  if (input.skipInlineStrip || input.deliveries.length === 0) {
    return { inlineStrip: [], belowRow: input.deliveries };
  }
  const hasExternalTarget =
    input.senderAgentId !== undefined
      ? input.deliveries.some((delivery) => delivery.agentId !== input.senderAgentId)
      : input.deliveries.some((delivery) => delivery.agentId !== input.primaryAgentId);
  if (!hasExternalTarget) {
    return { inlineStrip: [], belowRow: input.deliveries };
  }
  // 开局分工或中途公开派活（clubPublication）以发话 Agent 身份发言，行内条只列出非发话者本人的接收对象；普通用户消息列出全部接收者。
  const inlineStrip =
    input.senderAgentId === undefined
      ? input.deliveries
      : input.deliveries.filter((delivery) => delivery.agentId !== input.senderAgentId);
  // 已被行内条覆盖且公开投影（或主责自身）的投递不再在行下重复挂载状态卡；运行中过程仍由底部 footer 展示。
  const coveredIds = new Set(inlineStrip.map((delivery) => delivery.messageId));
  const belowRow = input.deliveries.filter(
    (delivery) =>
      !coveredIds.has(delivery.messageId) ||
      (delivery.agentId !== input.primaryAgentId && !delivery.publicProjection),
  );
  return { inlineStrip, belowRow };
}

export function isActiveClubTaskParticipant(
  candidate: Pick<EnvironmentThreadShell, "environmentId" | "deletedAt" | "club" | "runtime">,
  environmentId: EnvironmentId,
  taskThreadId: ThreadId,
): boolean {
  return (
    candidate.environmentId === environmentId &&
    candidate.deletedAt === null &&
    candidate.club?.kind === "participant" &&
    candidate.club.sourceThreadId === taskThreadId &&
    threadRuntimeIsActive(candidate.runtime)
  );
}

export function resolveClubInterruptTargets(input: {
  readonly task: Pick<EnvironmentThreadShell, "id" | "environmentId" | "club"> | undefined;
  readonly canInterruptPrimary: boolean;
  readonly allThreads: Iterable<EnvironmentThreadShell>;
}): ReadonlyArray<ThreadId> {
  const { task, canInterruptPrimary, allThreads } = input;
  const targets: ThreadId[] = [];
  if (canInterruptPrimary && task !== undefined) {
    targets.push(task.id);
  }
  if (task?.club?.kind !== "task") return targets;
  for (const candidate of allThreads) {
    if (
      isActiveClubTaskParticipant(candidate, task.environmentId, task.id) &&
      !targets.includes(candidate.id)
    ) {
      targets.push(candidate.id);
    }
  }
  return targets;
}

export function shouldShowClubTimelineStatusRow(input: {
  readonly kind: string;
  readonly rowRunId?: RunId | null | undefined;
  readonly rowActive?: boolean | undefined;
  readonly isPendingApproval?: boolean | undefined;
  readonly compacting: boolean;
  readonly isCompacting: boolean;
  readonly isPreparingWorktree: boolean;
  readonly primaryActivityRunId: RunId | undefined;
  readonly activeRunIds?: ReadonlySet<RunId> | undefined;
}): boolean {
  if (input.kind === "thinking" || input.kind === "assistant-meta") return false;
  if (input.kind === "work-live") {
    if (input.isPendingApproval) return true;
    if (input.primaryActivityRunId === undefined) return true;
    if (input.rowActive) return false;
    if (input.rowRunId == null) return false;
    if (input.rowRunId === input.primaryActivityRunId) return false;
    if (input.activeRunIds?.has(input.rowRunId)) return false;
    return true;
  }
  if (input.kind === "working") {
    return input.compacting || input.isCompacting || input.isPreparingWorktree;
  }
  return true;
}

export interface ClubInjectedInput {
  readonly senderName: string;
  /** Set when the turn carried no text of its own and the model read the task's public message. */
  readonly source: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | null;
}

/**
 * Club 代投给协作者的输入。公开分工（dispatch）与公开发言触发的定向回复（reply）只在
 * 协作者线程留空正文，原文位于任务线程：优先使用服务端记录的 `publicItemId`，历史记录回退
 * `club-input:<publicMessageId>`，由服务端注入给 Runtime 并在过程页回查展示。
 */
export function resolveClubInjectedInput(input: {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly club: EnvironmentThreadShell["club"] | null | undefined;
}): ClubInjectedInput | null {
  const delivery = input.context?.clubAgentInput;
  if (delivery === undefined) return null;
  const sourceItemId =
    delivery.publicItemId ??
    (delivery.publicMessageId !== undefined
      ? TurnItemId.make(`club-input:${delivery.publicMessageId}`)
      : undefined);
  return {
    senderName: delivery.senderName,
    source:
      input.text.trim() === "" && sourceItemId !== undefined && input.club?.kind === "participant"
        ? {
            threadId: input.club.sourceThreadId,
            itemId: sourceItemId,
          }
        : null,
  };
}

export function resolveClubInjectedSourceText(
  item: OrchestrationV2TurnItem | null | undefined,
): string | undefined {
  if (item?.type === "user_message" || item?.type === "assistant_message") {
    return item.text;
  }
  return undefined;
}
