import { msg } from "gt-react";
import { CLUB_QUICK_REACTIONS } from "@t3tools/client-runtime/club-hub-messages";
import { clubHubTaskRelation, formatClubTaskCode } from "@t3tools/client-runtime/club-hub-tasks";
import {
  type HubLocalApprovalSummary,
  type HubLocalRoomSummary,
  MessageId,
} from "@t3tools/contracts";

import { m, type MessageResolver } from "../i18n/messages";
import type { ChatMessage } from "../types";

export { CLUB_QUICK_REACTIONS };

export { splitTextWithLinks, type InlineTextSegment } from "@t3tools/shared/url";

// Keyed by approval, then by resolver: a language switch hands in a new `useMessages()` resolver.
const decidedApprovalMessageCache = new WeakMap<
  HubLocalApprovalSummary,
  { readonly resolve: MessageResolver; readonly message: ChatMessage }
>();

function decidedApprovalText(approval: HubLocalApprovalSummary, resolve: MessageResolver): string {
  const room = approval.roomName ?? resolve(msg("Group chat"));
  const verdict =
    approval.status === "rejected"
      ? resolve(msg("Declined"))
      : approval.revokedAt
        ? resolve(msg("Approval revoked"))
        : approval.scope === "once"
          ? resolve(msg("Approved once"))
          : approval.scope === "thread"
            ? resolve(msg("Approved for the whole thread"))
            : resolve(msg("Approved"));
  const taskCode =
    approval.status === "approved" && approval.taskNumber !== null
      ? formatClubTaskCode("group", approval.taskNumber, resolve)
      : null;

  const quote = approval.requestText.trim()
    ? `\n\n${approval.requestText
        .trim()
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")}`
    : "";
  const requester = `**${approval.requesterName}**`;
  if (approval.outreach) {
    const sourceAgent = approval.outreach.sourceAgentName ?? approval.requesterName;
    const summary =
      approval.outreach.mode === "once"
        ? resolve(
            msg("{verdict}: single question from {requester}'s {agent}", {
              verdict,
              requester,
              agent: sourceAgent,
            }),
          )
        : resolve(
            msg("{verdict}: outreach session from {requester}'s {agent}", {
              verdict,
              requester,
              agent: sourceAgent,
            }),
          );
    return `${summary}${quote}`;
  }
  if (approval.kind === "direct_dm") {
    const summary = resolve(
      msg("{verdict}: direct message from {requester}", { verdict, requester }),
    );
    return `${summary}${quote}`;
  }
  if (approval.kind === "invite") {
    const summary = resolve(
      msg("{verdict}: {requester}'s invite to “{room}”", { verdict, requester, room }),
    );
    return `${summary}${quote}`;
  }
  const summary = taskCode
    ? resolve(
        msg("{verdict}: {requester}'s request in “{room}”, converted to {taskCode}", {
          verdict,
          requester,
          room,
          taskCode,
        }),
      )
    : resolve(msg("{verdict}: {requester}'s request in “{room}”", { verdict, requester, room }));
  return `${summary}${quote}`;
}

/**
 * 群聊里请求某 Agent 的审批会私信给 Owner：待审批的卡片停在私聊末尾等待处理，
 * 一旦处理（同意/拒绝）就按请求时间落回私聊时间线成为普通消息，随新消息滚走。
 * 同一审批对象复用同一条消息，时间线的增量比较才能命中。
 */
export function clubDecidedApprovalMessages(
  approvals: ReadonlyArray<HubLocalApprovalSummary>,
  agentId: string | undefined,
  resolve: MessageResolver = m,
): ChatMessage[] {
  if (agentId === undefined) return [];
  return approvals.flatMap((approval) => {
    if (approval.agentId !== agentId || approval.status === "pending") return [];
    const cached = decidedApprovalMessageCache.get(approval);
    if (cached?.resolve === resolve) return [cached.message];
    const message: ChatMessage = {
      id: MessageId.make(`club-hub-approval:${approval.id}`),
      role: "assistant",
      text: decidedApprovalText(approval, resolve),
      runId: null,
      streaming: false,
      createdAt: approval.createdAt,
      updatedAt: approval.createdAt,
    };
    decidedApprovalMessageCache.set(approval, { resolve, message });
    return [message];
  });
}

export type ClubGroupTaskFilterSegment = "open" | "completed" | "all";

function isClubGroupTaskCompleted(task: Pick<HubLocalRoomSummary, "taskStatus">): boolean {
  return task.taskStatus === "done" || task.taskStatus === "closed";
}

export function filterClubGroupTasks<
  T extends Pick<
    HubLocalRoomSummary,
    "kind" | "taskStatus" | "ownerUserId" | "assigneeOwnerUserId" | "memberAgentOwnerUserIds"
  > &
    Partial<Pick<HubLocalRoomSummary, "assigneeAgentId" | "members">>,
>(
  tasks: ReadonlyArray<T>,
  options: {
    readonly segment: ClubGroupTaskFilterSegment;
    readonly onlyMine: boolean;
    readonly currentUserId: string | null;
    readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  },
): {
  readonly items: readonly T[];
  readonly openCount: number;
  readonly completedCount: number;
  readonly allCount: number;
} {
  const scoped = options.onlyMine
    ? tasks.filter(
        (task) => clubHubTaskRelation(task, options.currentUserId, options.ownedAgentIds) !== null,
      )
    : tasks;
  let openCount = 0;
  let completedCount = 0;
  for (const task of scoped) {
    if (isClubGroupTaskCompleted(task)) {
      completedCount += 1;
    } else {
      openCount += 1;
    }
  }
  const items =
    options.segment === "all"
      ? scoped
      : scoped.filter((task) =>
          options.segment === "completed"
            ? isClubGroupTaskCompleted(task)
            : !isClubGroupTaskCompleted(task),
        );
  return {
    items,
    openCount,
    completedCount,
    allCount: scoped.length,
  };
}
