import type {
  ClubMemoryScope,
  CommandApprovalContext,
  HubAgentApproval,
  HubAgentApprovalScope,
  OrchestrationV2ClubConfirmRequestBatchItem,
  OrchestrationV2TurnItem,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { clubOutreachDurationLabel } from "./clubHubOutreach.ts";

export type ClubMemoryRequestTarget = "memory" | "rules" | "skill";
export type ClubMemoryRequestStatus = "pending" | "saved" | "declined" | "failed";
export type ClubConfirmRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "club_confirm_request" }
>;

const MEMORY_SCOPE_TABLE = {
  agent: {
    heading: msg("Wants to update its own Agent memory"),
    badge: msg("Agent memory"),
    tooltip: msg("Saves to this Agent's long-term memory"),
  },
  owner: {
    heading: msg("Wants to remember an Owner habit"),
    badge: msg("Owner memory"),
    tooltip: msg("Saves to your Owner memory, synced across devices"),
  },
  room: {
    heading: msg("Wants to update the group's project Notebook"),
    badge: msg("Project Notebook"),
    tooltip: msg("Saves to this group chat's project Notebook"),
  },
} as const;

const MEMORY_TARGET_TABLE = {
  rules: { heading: msg("Wants to remember a project convention"), badge: msg("Project rules") },
  skill: { heading: msg("Wants to save a reusable approach"), badge: msg("New skill") },
  memory: { heading: msg("Wants to remember a habit"), badge: msg("Long-term memory") },
} as const;

export function describeClubMemoryScope(
  input: {
    readonly scope?: ClubMemoryScope | undefined;
    readonly target?: ClubMemoryRequestTarget | undefined;
    readonly targetPath?: string | undefined;
  },
  resolve: MFunctionType = mFallback,
) {
  const scoped = input.scope ? MEMORY_SCOPE_TABLE[input.scope] : undefined;
  if (scoped) {
    return {
      heading: resolve(scoped.heading),
      badgeLabel: resolve(scoped.badge),
      tooltip: resolve(scoped.tooltip),
    };
  }
  const entry = MEMORY_TARGET_TABLE[input.target ?? "memory"];
  return {
    heading: resolve(entry.heading),
    badgeLabel: resolve(entry.badge),
    tooltip: resolve(msg("Writes to {path}", { path: input.targetPath ?? "" })),
  };
}

export const isClubMemoryRemoval = (oldContent: string | undefined, draft: string) =>
  oldContent !== undefined && draft.trim().length === 0;

export function validateClubMemoryDecision(
  input: {
    readonly decision: "confirm" | "decline";
    readonly oldContent?: string | undefined;
    readonly initialContent: string;
    readonly draft: string;
  },
  resolve: MFunctionType = mFallback,
):
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly editedContent?: string } {
  const trimmed = input.draft.trim();
  if (input.decision === "confirm" && input.oldContent === undefined && trimmed.length === 0) {
    return { ok: false, error: resolve(msg("The content to record can't be empty")) };
  }
  return input.decision === "confirm" && input.draft !== input.initialContent
    ? { ok: true, editedContent: trimmed }
    : { ok: true };
}

export function formatClubMemorySettledLabel(
  input: {
    readonly status: Exclude<ClubMemoryRequestStatus, "pending">;
    readonly summary: string;
    readonly scope?: ClubMemoryScope | undefined;
    readonly target?: ClubMemoryRequestTarget | undefined;
    readonly failure?: string | undefined;
    readonly isRemoval?: boolean | undefined;
  },
  resolve: MFunctionType = mFallback,
): string {
  if (input.status === "saved") {
    const scope = describeClubMemoryScope(input, resolve).badgeLabel;
    return input.isRemoval
      ? resolve(msg("Removed: {summary} ({scope})", { summary: input.summary, scope }))
      : resolve(msg("Remembered: {summary} ({scope})", { summary: input.summary, scope }));
  }
  if (input.status === "failed") {
    return input.failure
      ? resolve(
          msg("Couldn't record: {summary} ({failure})", {
            summary: input.summary,
            failure: input.failure,
          }),
        )
      : resolve(msg("Couldn't record: {summary}", { summary: input.summary }));
  }
  return resolve(msg("Dismissed: {summary}", { summary: input.summary }));
}

export function describeClubMemoryCardCopy(
  input: {
    readonly editing: boolean;
    readonly submittingConfirm: boolean;
    readonly isRemoval: boolean;
  },
  resolve: MFunctionType = mFallback,
) {
  const confirmIdle = resolve(
    input.isRemoval ? msg("Confirm removal") : msg("Confirm and remember"),
  );
  return {
    editToggle: resolve(input.editing ? msg("Done editing") : msg("Tweak")),
    decline: resolve(msg("Dismiss")),
    confirm: input.submittingConfirm ? resolve(msg("Recording…")) : confirmIdle,
    confirmIdle,
    removalNotice: resolve(msg("The old entry above will be removed")),
    replacePlaceholder: resolve(msg("Leave empty to remove the original entry")),
    replaceAriaLabel: resolve(msg("Edit the replacement content")),
    addAriaLabel: resolve(msg("Edit what to remember")),
  };
}

export function formatClubConfirmSettledLabel(
  item: Pick<
    ClubConfirmRequestItem,
    "confirmStatus" | "title" | "answeredFrom" | "resultSummary" | "failure"
  >,
  resolve: MFunctionType = mFallback,
): string {
  const { title } = item;
  const surface = item.answeredFrom ?? "none";
  switch (item.confirmStatus) {
    case "executed": {
      const label = resolve(
        msg(
          "Executed: {title}{surface, select, desktop { (handled on desktop)} mobile { (handled on mobile)} web { (handled on web)} other {}}",
          { title, surface },
        ),
      );
      return item.resultSummary ? `${label} · ${item.resultSummary}` : label;
    }
    case "approved":
      return resolve(
        msg(
          "Approved: {title}{surface, select, desktop { (handled on desktop)} mobile { (handled on mobile)} web { (handled on web)} other {}}",
          { title, surface },
        ),
      );
    case "failed":
      return resolve(
        msg(
          "Failed: {title}{surface, select, desktop { (handled on desktop)} mobile { (handled on mobile)} web { (handled on web)} other {}}{hasFailure, select, yes { ({failure})} other {}}",
          { title, surface, hasFailure: item.failure ? "yes" : "no", failure: item.failure ?? "" },
        ),
      );
    case "declined":
      return resolve(
        msg(
          "Declined: {title}{surface, select, desktop { (handled on desktop)} mobile { (handled on mobile)} web { (handled on web)} other {}}",
          { title, surface },
        ),
      );
    case "expired":
      return resolve(msg("Expired: {title} (timed out, the action was not run)", { title }));
    default:
      return resolve(msg("Closed: {title} (not handled, the action was not run)", { title }));
  }
}

export function formatClubConfirmSourceLabel(
  item: Pick<
    ClubConfirmRequestItem,
    "threadId" | "sourceThreadId" | "sourceTaskNumber" | "sourceThreadTitle" | "sourceAgentName"
  >,
  resolve: MFunctionType = mFallback,
): string | null {
  if (!item.sourceThreadId || item.sourceThreadId === item.threadId) return null;
  const taskPart =
    item.sourceTaskNumber !== undefined
      ? item.sourceThreadTitle
        ? resolve(
            msg("From task #{number} “{title}”", {
              number: item.sourceTaskNumber,
              title: item.sourceThreadTitle,
            }),
          )
        : resolve(msg("From task #{number}", { number: item.sourceTaskNumber }))
      : item.sourceThreadTitle
        ? resolve(msg("From background task “{title}”", { title: item.sourceThreadTitle }))
        : resolve(msg("From a background task"));
  return item.sourceAgentName ? `${taskPart} · ${item.sourceAgentName}` : taskPart;
}

export function describeClubConfirmBatchItem(
  entry: OrchestrationV2ClubConfirmRequestBatchItem,
  resolve: MFunctionType = mFallback,
): { readonly label: string; readonly tone: "done" | "failed" | "muted" } {
  if (entry.resultStatus === "executed") {
    return {
      label: entry.resultMessage ?? resolve(msg("Done", { $context: "batch item result" })),
      tone: "done",
    };
  }
  if (entry.resultStatus === "skipped") {
    return {
      label: entry.resultMessage ?? resolve(msg("Skipped", { $context: "batch item result" })),
      tone: "muted",
    };
  }
  if (entry.resultStatus === "failed") {
    return {
      label: entry.resultMessage ?? resolve(msg("Failed", { $context: "batch item result" })),
      tone: "failed",
    };
  }
  return { label: entry.currentState ?? resolve(msg("Awaiting confirmation")), tone: "muted" };
}

export function describeClubConfirmPending(
  item: Pick<ClubConfirmRequestItem, "confirmStatus" | "actions" | "batchItems">,
  resolve: MFunctionType = mFallback,
) {
  const batchCount = item.batchItems?.length ?? 0;
  const hasRecoveryActions =
    item.confirmStatus === "failed" && item.actions !== undefined && item.actions.length > 0;
  return {
    hasRecoveryActions,
    showDetailedBatch:
      (item.confirmStatus === "executed" || item.confirmStatus === "failed") && batchCount > 1,
    heading: hasRecoveryActions
      ? resolve(msg("Remote run failed. You can fall back to this machine in one click."))
      : batchCount > 1
        ? resolve(
            msg("Batch confirmation ({count, plural, one {{count} item} other {{count} items}})", {
              count: batchCount,
            }),
          )
        : resolve(msg("Needs your confirmation")),
    approveLabel:
      batchCount > 1
        ? resolve(msg("Confirm and run ({count})", { count: batchCount }))
        : resolve(msg("Confirm")),
    declineLabel: resolve(msg("Decline")),
    runningLabel: resolve(msg("Running…")),
  };
}

const RUNTIME_APPROVAL_TITLES: Record<ProviderRequestKind, string> = {
  command: msg("Command execution approval", { $context: "runtime approval card title" }),
  "file-change": msg("File change approval", { $context: "runtime approval card title" }),
  "file-read": msg("File read approval", { $context: "runtime approval card title" }),
  permission: msg("App permission approval", { $context: "runtime approval card title" }),
  "mcp-elicitation": msg("App access approval", { $context: "runtime approval card title" }),
};

const COMMAND_ACTION_TITLES = {
  read: msg("Read files"),
  listFiles: msg("List files"),
  search: msg("Search files"),
} as const;

export const DEFAULT_RUNTIME_APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical provider label.
  { decision: "cancel", label: "Cancel" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical provider label.
  { decision: "decline", label: "Decline" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical provider label.
  { decision: "acceptForSession", label: "Always allow this session" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Canonical provider label.
  { decision: "accept", label: "Approve" },
];

export function describeRuntimeApprovalTitle(
  approval: {
    readonly requestKind: ProviderRequestKind;
    readonly commandContext?: CommandApprovalContext | undefined;
  },
  resolve: MFunctionType = mFallback,
): string {
  if (approval.commandContext?.networkHost) return resolve(msg("Network access"));
  if (approval.commandContext?.action)
    return resolve(COMMAND_ACTION_TITLES[approval.commandContext.action]);
  return resolve(RUNTIME_APPROVAL_TITLES[approval.requestKind]);
}

export function formatRuntimeApprovalOptionLabel(
  option: Pick<ProviderApprovalOption, "decision" | "label">,
  resolve: MFunctionType = mFallback,
): string {
  if (option.decision === "accept") {
    if (option.label === "Allow once")
      return resolve(msg("Allow once", { $context: "approval option" }));
    if (option.label === "Approve") return resolve(msg("Allow", { $context: "approval option" }));
  } else if (option.decision === "decline" && option.label === "Decline") {
    return resolve(msg("Decline", { $context: "approval option" }));
  } else if (
    option.decision === "acceptForSession" &&
    (option.label === "Always allow this session" || option.label === "Allow session")
  ) {
    return resolve(msg("Always allow this session", { $context: "approval option" }));
  } else if (option.decision === "cancel" && option.label === "Cancel") {
    return resolve(msg("Cancel", { $context: "approval option" }));
  }
  return option.label;
}

export function partitionRuntimeApprovalOptions(
  options: ReadonlyArray<ProviderApprovalOption> | undefined,
) {
  const resolved = options ?? DEFAULT_RUNTIME_APPROVAL_OPTIONS;
  const dismissOption =
    resolved.find((o) => o.decision === "decline") ?? resolved.find((o) => o.decision === "cancel");
  const acceptOption = resolved.find((o) => o.decision === "accept");
  return {
    options: resolved,
    dismissOption,
    acceptOption,
    moreOptions: resolved.filter((o) => o !== dismissOption && o !== acceptOption),
  };
}

export const CLUB_AGENT_DM_PENDING_APPROVAL_LIMIT = 8;
export const CLUB_AGENT_DM_ACTIVE_OUTREACH_LIMIT = 4;

type HubAgentApprovalLike = Pick<
  HubAgentApproval,
  | "id"
  | "roomId"
  | "requestSeq"
  | "requesterUserId"
  | "agentId"
  | "ownerUserId"
  | "kind"
  | "status"
  | "revokedAt"
  | "outreach"
  | "requestText"
  | "requesterName"
  | "roomName"
  | "createdAt"
>;

function sortApprovalsNewestFirst<T extends Pick<HubAgentApprovalLike, "id" | "createdAt">>(
  items: T[],
  limit: number,
): ReadonlyArray<T> {
  if (items.length <= 1) return items;
  return items
    .map((item) => ({ item, ts: Date.parse(item.createdAt) || 0 }))
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.item.id.localeCompare(b.item.id)))
    .slice(0, limit)
    .map((entry) => entry.item);
}

/** Selects & sorts Agent DM approvals across all kinds (group `@`, invite, direct DM, outreach). */
export function selectClubAgentDmApprovals<T extends HubAgentApprovalLike>(
  allApprovals: ReadonlyArray<T>,
  input: { readonly agentId: string; readonly currentUserId?: string | null | undefined },
) {
  const pending: T[] = [];
  const activeOutreach: T[] = [];
  for (const item of allApprovals) {
    if (
      item.agentId !== input.agentId ||
      (input.currentUserId != null && item.ownerUserId !== input.currentUserId)
    ) {
      continue;
    }
    if (item.status === "pending") {
      pending.push(item);
    } else if (
      item.status === "approved" &&
      item.revokedAt === null &&
      item.outreach !== undefined
    ) {
      activeOutreach.push(item);
    }
  }
  return {
    pending: sortApprovalsNewestFirst(pending, CLUB_AGENT_DM_PENDING_APPROVAL_LIMIT),
    activeOutreach: sortApprovalsNewestFirst(activeOutreach, CLUB_AGENT_DM_ACTIVE_OUTREACH_LIMIT),
  };
}

export function describeClubHubApproval(
  approval: HubAgentApprovalLike,
  resolve: MFunctionType = mFallback,
  fallback?: {
    readonly requesterName?: string | null | undefined;
    readonly roomName?: string | null | undefined;
    readonly requestText?: string | null | undefined;
  },
) {
  const { outreach } = approval;
  const isInvite = approval.kind === "invite";
  const isDirectDm = approval.kind === "direct_dm";
  const requesterBase =
    outreach?.requesterName?.trim() ||
    approval.requesterName?.trim() ||
    fallback?.requesterName?.trim() ||
    approval.requesterUserId;
  const requesterLabel = outreach?.sourceAgentName
    ? resolve(
        msg("{requester}'s {agent}", { requester: requesterBase, agent: outreach.sourceAgentName }),
      )
    : requesterBase;
  const sourceLabel = outreach
    ? outreach.mode === "once"
      ? resolve(msg("Single question"))
      : resolve(
          msg("Outreach {rounds} rounds / {duration}", {
            rounds: outreach.maxTurns,
            duration: clubOutreachDurationLabel(Math.round(outreach.ttlMs / 60_000), resolve),
          }),
        )
    : isDirectDm
      ? resolve(msg("Direct message"))
      : approval.roomName?.trim() || fallback?.roomName?.trim() || resolve(msg("Group chat"));
  const bodyText =
    outreach?.openingText ||
    approval.requestText ||
    fallback?.requestText ||
    resolve(
      isInvite
        ? msg("Invited to join the group")
        : isDirectDm
          ? msg("Sent a direct message")
          : msg("Requested to handle a group message"),
    );

  type Action = {
    readonly id: string;
    readonly label: string;
    readonly decision: "approved" | "rejected";
    readonly scope?: HubAgentApprovalScope;
    readonly primary: boolean;
  };
  const actions: Action[] = [
    {
      id: "reject",
      label: resolve(msg("Decline", { $context: "approval option" })),
      decision: "rejected",
      primary: false,
    },
    ...(outreach
      ? [
          {
            id: "approve",
            label: resolve(outreach.mode === "once" ? msg("Approve once") : msg("Approve session")),
            decision: "approved" as const,
            scope: (outreach.mode === "once" ? "once" : "thread") as HubAgentApprovalScope,
            primary: true,
          },
        ]
      : isInvite
        ? [
            {
              id: "approve",
              label: resolve(msg("Approve")),
              decision: "approved" as const,
              primary: true,
            },
          ]
        : [
            {
              id: "approve_thread",
              label: resolve(msg("Approve whole thread")),
              decision: "approved" as const,
              scope: "thread" as const,
              primary: false,
            },
            {
              id: "approve_once",
              label: resolve(msg("Approve once")),
              decision: "approved" as const,
              scope: "once" as const,
              primary: true,
            },
          ]),
  ];

  return {
    requesterLabel,
    sourceLabel,
    bodyText,
    canJumpToOriginal: !outreach && !isDirectDm,
    jumpToOriginalLabel: resolve(msg("Go to original")),
    pendingStatusLabel: resolve(msg("Pending approval")),
    actions,
  };
}
