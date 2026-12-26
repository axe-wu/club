import { useAtomValue } from "@effect/atom-react";
import {
  canTerminateClubOutreach,
  clubOutreachStateLabel,
  isClubOutreachEnded,
} from "@t3tools/client-runtime/club-hub-outreach";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  describeClubHubApproval,
  describeRuntimeApprovalTitle,
  formatRuntimeApprovalOptionLabel,
  partitionRuntimeApprovalOptions,
  selectClubAgentDmApprovals,
} from "@t3tools/client-runtime/club-request-cards";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  describeApprovalCommand,
  fullAccessOverrideExplanation,
  summarizeApprovalRequest,
} from "@t3tools/client-runtime/state/thread-requests";
import type {
  ClubAgent,
  HubAgentApprovalScope,
  HubLocalApprovalSummary,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  RuntimeRequestId,
} from "@t3tools/contracts";
import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import { msg, T, useGT, useMessages } from "gt-react";

import { RelativeTime } from "../components/RelativeTime";
import { Button, InlineButton } from "../components/ui/button";
import { Dialog, DialogPopup } from "../components/ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { ChildThreadApprovals } from "../components/chat/ChildThreadApprovals";
import { toastManager } from "../components/ui/toast";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { derivePendingApprovals, type PendingApproval } from "../session-logic";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ClubAgentAvatar } from "./ClubAgentAvatar";
import { ClubOutreachTaskView } from "./ClubOutreach";
import { ClubTaskBadge } from "./ClubTaskBadge";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import {
  decideClubHubApproval,
  terminateClubHubOutreach,
  useClubHubApprovals,
  useClubHubOutreach,
} from "./clubHubStore";

export interface ClubApprovalTaskContext {
  readonly code?: string | null | undefined;
  readonly title?: string | null | undefined;
}

function ApprovalOptionButton({
  option,
  size,
  variant,
  warningVariant,
  disabled,
  label,
  onClick,
}: {
  readonly option: ProviderApprovalOption;
  readonly size: "xs" | "sm" | "xs-pill";
  readonly variant: "ghost-muted" | "default";
  readonly warningVariant?: "ghost-muted" | "surface";
  readonly disabled: boolean;
  readonly label: string;
  readonly onClick: () => void;
}) {
  if (option.warning) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size={size}
              variant={warningVariant ?? variant}
              disabled={disabled}
              onClick={onClick}
            />
          }
        >
          <TriangleAlertIcon className="club-tone-waiting size-3" />
          {label}
        </TooltipTrigger>
        <TooltipPopup side="top">{option.warning}</TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <Button size={size} variant={variant} disabled={disabled} onClick={onClick}>
      {label}
    </Button>
  );
}
export function ClubRuntimeApprovalCard({
  approval,
  agentName,
  taskContext,
  canOperateThread,
  isResponding,
  onRespondToApproval,
  onOpenSession,
}: {
  readonly approval: PendingApproval;
  readonly agentName?: string | undefined;
  readonly taskContext?: ClubApprovalTaskContext | undefined;
  readonly canOperateThread: boolean;
  readonly isResponding: boolean;
  readonly onRespondToApproval?: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onOpenSession?: (() => void) | undefined;
}) {
  const command = approval.requestKind === "command" ? approval.detail : undefined;
  const m = useMessages();
  const gt = useGT();
  const commandContext = approval.commandContext;
  const commandDescription = command
    ? describeApprovalCommand(command, m, { cwd: commandContext?.cwd })
    : undefined;
  const title = describeRuntimeApprovalTitle(approval, m);
  const target = commandContext?.networkHost ?? commandContext?.target;
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const canRespond = approval.responseCapability === "live";
  const {
    dismissOption,
    acceptOption,
    moreOptions: rawMoreOptions,
  } = partitionRuntimeApprovalOptions(approval.options);
  const sessionOption = rawMoreOptions.find((option) => option.decision === "acceptForSession");
  const moreOptions = rawMoreOptions.filter(
    (option) =>
      option !== sessionOption && !(approval.options === undefined && option.decision === "cancel"),
  );
  const disabled = !canOperateThread || isResponding || !canRespond || !onRespondToApproval;
  const hasStructuredCommand = Boolean(
    commandDescription?.title ||
    commandDescription?.summary ||
    commandDescription?.whyPrompted ||
    commandDescription?.targets?.length ||
    commandDescription?.sideEffects?.length,
  );
  const { headline: actionHeadline, subtext: actionSubtext } = summarizeApprovalRequest(
    approval,
    commandDescription,
  );
  const hasSecondaryDetails = Boolean(
    actionSubtext ||
    commandDescription?.targets?.length ||
    target ||
    commandDescription?.sideEffects?.length ||
    commandDescription?.source ||
    commandDescription?.effects,
  );
  const overrideQuestion = m(FULL_ACCESS_OVERRIDE_QUESTION);

  return (
    <section
      role="group"
      aria-label={actionHeadline ?? title}
      data-v2-item-type="approval_request"
      data-club-runtime-approval={approval.requestId}
      className="my-1.5 w-full max-w-[34rem] rounded-xl border border-border bg-background px-4 py-3.5 text-sm"
    >
      <div className="flex items-center justify-between gap-3 text-xs leading-4">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span aria-hidden className="club-dot-waiting size-1.5 shrink-0 rounded-full" />
          {actionHeadline ? (
            <span className="min-w-0 truncate font-medium text-muted-foreground">
              {agentName ?? title}
            </span>
          ) : (
            <strong className="min-w-0 truncate font-semibold text-foreground">
              {agentName ? `${agentName} · ${title}` : title}
            </strong>
          )}
          {taskContext?.code ? <ClubTaskBadge code={taskContext.code} hub size="sm" /> : null}
          {approval.appName ? <span className="truncate">· {approval.appName}</span> : null}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <span className="club-tone-waiting shrink-0 text-xs font-medium">
            {canRespond ? gt("Awaiting confirmation") : gt("Process ended")}
          </span>
          {onOpenSession ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={onOpenSession}
                    aria-label={gt("View session")}
                    data-club-open-session=""
                    className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                  >
                    <EyeIcon className="size-3.5" />
                  </button>
                }
              />
              <TooltipPopup side="top">{gt("View session")}</TooltipPopup>
            </Tooltip>
          ) : null}
        </span>
      </div>

      {taskContext?.title ? (
        <p className="mt-1.5 line-clamp-2 text-xs leading-4.5 wrap-anywhere text-muted-foreground">
          {taskContext.title}
        </p>
      ) : null}

      {actionHeadline ? (
        <p className="mt-2 text-sm font-medium leading-snug wrap-anywhere text-foreground select-text">
          {actionHeadline}
        </p>
      ) : null}

      {hasSecondaryDetails ? (
        <div className="mt-2 space-y-1.5">
          {actionSubtext ? (
            <p className="text-xs leading-5 wrap-anywhere text-muted-foreground select-text">
              {actionSubtext}
            </p>
          ) : null}

          {commandDescription?.targets?.length ? (
            <div className="space-y-1">
              <ul className="space-y-1">
                {commandDescription.targets.map((pathItem) => (
                  <li
                    key={pathItem}
                    className="flex items-start gap-2 text-xs leading-5 text-foreground"
                  >
                    <span
                      aria-hidden
                      className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/70"
                    />
                    <code className="min-w-0 font-mono text-xs leading-5 wrap-anywhere text-foreground/90 select-text">
                      {pathItem}
                    </code>
                  </li>
                ))}
              </ul>
              {commandDescription.moreTargetsCount ? (
                <p className="pl-3 text-xs leading-5 text-muted-foreground">
                  {gt("{count, plural, =1 {1 more path} other {{count} more paths}}", {
                    count: commandDescription.moreTargetsCount,
                  })}
                </p>
              ) : null}
            </div>
          ) : null}

          {target ? (
            <p className="text-xs leading-5 wrap-anywhere text-muted-foreground">{target}</p>
          ) : null}

          {commandDescription?.sideEffects?.length ? (
            <div className="space-y-1">
              {commandDescription.sideEffects.map((effect) => (
                <p key={effect} className="text-xs leading-5 wrap-anywhere text-muted-foreground">
                  {effect}
                </p>
              ))}
            </div>
          ) : null}

          {commandDescription?.source ? (
            <p className="text-xs leading-5 wrap-anywhere text-muted-foreground">
              {commandDescription.source}
            </p>
          ) : null}

          {commandDescription?.effects ? (
            <p className="text-xs leading-5 text-muted-foreground">{commandDescription.effects}</p>
          ) : null}
        </div>
      ) : null}

      {command ? (
        <details className="group mt-2.5">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
            />
            <span>
              <T>View original command</T>
            </span>
          </summary>
          <div className="mt-2 flex items-start justify-between gap-3 text-xs leading-4 text-muted-foreground">
            {commandContext?.cwd ? (
              <p className="min-w-0 wrap-anywhere">
                {gt("Working directory: {cwd}", { cwd: commandContext.cwd })}
              </p>
            ) : (
              <span />
            )}
            <div className="shrink-0">
              <InlineButton onClick={() => copyToClipboard(command, undefined)}>
                {isCopied ? gt("Copied") : gt("Copy command")}
              </InlineButton>
            </div>
          </div>
          <pre
            data-approval-detail="complete"
            tabIndex={0}
            className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border/75 bg-code px-3 py-2 font-mono text-xs leading-5 text-foreground select-text focus-visible:outline-2 focus-visible:outline-ring"
          >
            {command}
          </pre>
        </details>
      ) : approval.detail ? (
        <p
          data-approval-detail="complete"
          tabIndex={0}
          className="mt-2.5 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-sm leading-5 text-foreground select-text focus-visible:outline-2 focus-visible:outline-ring"
        >
          {approval.detail}
        </p>
      ) : null}

      {!canRespond ? (
        <p className="mt-2 text-xs leading-4 text-muted-foreground">
          <T>Interrupt or resend to continue.</T>
        </p>
      ) : null}

      {approval.fullAccessOverride ? (
        <div className="mt-2 text-xs leading-4">
          <Popover>
            <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
              {overrideQuestion}
            </PopoverTrigger>
            <PopoverPopup
              aria-label={overrideQuestion}
              tooltipStyle
              side="top"
              className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
            >
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </PopoverPopup>
          </Popover>
        </div>
      ) : null}

      {canRespond && onRespondToApproval ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {sessionOption ? (
              <ApprovalOptionButton
                option={sessionOption}
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                label={formatRuntimeApprovalOptionLabel(sessionOption, m)}
                onClick={() => void onRespondToApproval(approval.requestId, sessionOption.decision)}
              />
            ) : null}
            {moreOptions.length === 1 ? (
              <ApprovalOptionButton
                option={moreOptions[0]!}
                size="xs"
                variant="ghost-muted"
                disabled={disabled}
                label={formatRuntimeApprovalOptionLabel(moreOptions[0]!, m)}
                onClick={() =>
                  void onRespondToApproval(approval.requestId, moreOptions[0]!.decision)
                }
              />
            ) : moreOptions.length > 1 ? (
              <Menu>
                <MenuTrigger
                  disabled={disabled}
                  render={
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      aria-label={gt("More approval options")}
                    />
                  }
                >
                  {gt("More", { $context: "more approval options menu" })}
                  <ChevronDownIcon className="size-3" />
                </MenuTrigger>
                <MenuPopup side="top" align="start" width="content">
                  {moreOptions.map((option) => (
                    <MenuItem
                      key={option.decision}
                      disabled={disabled}
                      aria-description={option.warning}
                      onClick={() => void onRespondToApproval(approval.requestId, option.decision)}
                    >
                      {option.warning ? (
                        <TriangleAlertIcon className="club-tone-waiting size-3" />
                      ) : null}
                      <span className="min-w-0 whitespace-normal wrap-break-word">
                        {formatRuntimeApprovalOptionLabel(option, m)}
                      </span>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {dismissOption ? (
              <Button
                size={hasStructuredCommand ? "sm" : "xs-pill"}
                variant={hasStructuredCommand ? "outline" : "ghost-muted"}
                disabled={disabled}
                onClick={() => void onRespondToApproval(approval.requestId, dismissOption.decision)}
              >
                {formatRuntimeApprovalOptionLabel(dismissOption, m)}
              </Button>
            ) : null}
            {acceptOption ? (
              <ApprovalOptionButton
                option={acceptOption}
                size={hasStructuredCommand ? "sm" : "xs-pill"}
                variant="default"
                warningVariant="surface"
                disabled={disabled}
                label={formatRuntimeApprovalOptionLabel(acceptOption, m)}
                onClick={() => void onRespondToApproval(approval.requestId, acceptOption.decision)}
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * 群聊/群任务底部直接内联渲染 Owner 本机线程的运行时权限审批卡（含子代理审批与重登提示），
 * 调用方已通过 `useOwnedClubRuntimeFilter` 前置确认 SettingsWrite ∩ OrchestrationOperate 权限。
 */
export function ClubLocalRuntimeApprovalItem({
  thread,
  agentName,
  taskContext,
  onOpenThread,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly agentName: string;
  readonly taskContext?: ClubApprovalTaskContext | undefined;
  readonly onOpenThread: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const [respondingIds, setRespondingIds] = useState<RuntimeRequestId[]>([]);

  const approvals =
    pendingRequests && pendingRequests.approvals.length > 0
      ? derivePendingApprovals(pendingRequests.approvals)
      : [];
  const hasSubagentApprovals = thread.pendingSubagentRequest === "approval";
  const isAuthRefresh = thread.source.pendingRuntimeRequest?.kind === "auth_refresh";

  const handleRespondApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    setRespondingIds((prev) => (prev.includes(requestId) ? prev : [...prev, requestId]));
    const result = await respondToApproval({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, requestId, decision },
    }).finally(() => {
      setRespondingIds((prev) => prev.filter((id) => id !== requestId));
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn’t submit the approval decision for {name}", { name: agentName })),
      });
    }
    return result;
  };

  if (approvals.length === 0 && !hasSubagentApprovals && !isAuthRefresh) {
    return null;
  }

  return (
    <div data-club-local-runtime-approval={thread.id} className="flex flex-col gap-1">
      {approvals.map((approval) => (
        <ClubRuntimeApprovalCard
          key={approval.requestId}
          approval={approval}
          agentName={agentName}
          taskContext={taskContext}
          canOperateThread
          isResponding={respondingIds.includes(approval.requestId)}
          onRespondToApproval={handleRespondApproval}
          onOpenSession={onOpenThread}
        />
      ))}
      {hasSubagentApprovals ? (
        <ChildThreadApprovals
          threadRef={ref}
          taskContext={taskContext}
          onOpenSession={onOpenThread}
        />
      ) : null}
      {isAuthRefresh ? (
        <div className="my-1 w-full max-w-[34rem] rounded-xl border border-border bg-background px-3.5 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span aria-hidden className="club-dot-waiting size-1.5 shrink-0 rounded-full" />
              <strong className="min-w-0 truncate font-semibold text-foreground">
                {agentName}
              </strong>
              {taskContext?.code ? <ClubTaskBadge code={taskContext.code} hub size="sm" /> : null}
              <span className="truncate text-muted-foreground">
                {gt("needs you to sign in again to continue")}
              </span>
            </span>
            <Button type="button" size="xs-pill" variant="surface" onClick={onOpenThread}>
              <T>Review</T>
            </Button>
          </div>
          {taskContext?.title ? (
            <p className="mt-1 line-clamp-2 text-xs leading-4.5 wrap-anywhere text-muted-foreground">
              {taskContext.title}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function HubApprovalCardItem({ approval }: { readonly approval: HubLocalApprovalSummary }) {
  const layout = useClubWorkspaceLayout();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();
  const resolve = useMessages();
  const presentation = describeClubHubApproval(approval, resolve);

  const decide = async (decision: "approved" | "rejected", scope?: HubAgentApprovalScope) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await decideClubHubApproval({
        roomId: approval.roomId,
        approvalId: approval.id,
        decision,
        ...(scope ? { scope } : {}),
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Failed to process approval"));
    }
    setBusy(false);
  };

  return (
    <div
      data-club-dm-approval={approval.id}
      data-club-dm-approval-status="pending"
      className="w-full max-w-[28rem] rounded-xl border border-border bg-background px-3.5 py-3 text-sm"
    >
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <span aria-hidden className="club-dot-waiting size-1.5 shrink-0 rounded-full" />
          <strong className="truncate font-semibold text-foreground">
            {presentation.requesterLabel}
          </strong>
          <span className="truncate">· {presentation.sourceLabel}</span>
        </span>
        <span className="club-tone-waiting shrink-0 text-2xs font-medium">
          {presentation.pendingStatusLabel}
        </span>
      </div>
      <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
        {presentation.bodyText}
      </p>
      {error ? (
        <p role="alert" className="mt-1.5 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div
        className={`mt-2.5 flex items-center gap-2 border-t border-border/55 pt-2 text-xs ${
          presentation.canJumpToOriginal ? "justify-between" : "justify-end"
        }`}
      >
        {presentation.canJumpToOriginal ? (
          <button
            type="button"
            onClick={() => layout?.openGroup(approval.roomId, { focusSeq: approval.requestSeq })}
            className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {presentation.jumpToOriginalLabel}
            <ChevronRightIcon className="size-3.5" />
          </button>
        ) : null}
        <div className="flex items-center gap-1.5">
          {presentation.actions.map((action) => (
            <Button
              key={action.id}
              size="xs-pill"
              variant={action.primary ? "default" : "ghost-muted"}
              disabled={busy}
              onClick={() => void decide(action.decision, action.scope)}
            >
              {action.label}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

function HubActiveOutreachCard({
  approval,
  agent,
}: {
  readonly approval: HubLocalApprovalSummary;
  readonly agent: Pick<ClubAgent, "name" | "avatarUrl">;
}) {
  const outreachMeta = approval.outreach;
  const outreach = useClubHubOutreach(outreachMeta?.id ?? null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const gt = useGT();
  const resolve = useMessages();

  if (!outreachMeta || !outreach || isClubOutreachEnded(outreach.state)) return null;
  const requesterLabel = gt("{requester}'s {agent}", {
    requester: approval.requesterName,
    agent: outreachMeta.sourceAgentName,
  });

  const endNow = async () => {
    if (ending) return;
    setEnding(true);
    try {
      await terminateClubHubOutreach(outreach.id);
    } finally {
      setEnding(false);
    }
  };

  return (
    <>
      <div
        data-club-dm-active-outreach={outreach.id}
        className="w-full max-w-[28rem] rounded-xl border border-border bg-background px-3.5 py-2.5 text-sm"
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <strong className="truncate font-semibold text-foreground">{requesterLabel}</strong>
            <span className="truncate tabular-nums">
              · {outreach.usedTurns}/{outreach.maxTurns}
            </span>
          </span>
          <span className="shrink-0 text-2xs font-medium text-info-foreground">
            {clubOutreachStateLabel(outreach, resolve)}
          </span>
        </div>
        <div className="mt-2 flex items-center justify-end gap-1.5">
          <Button size="xs-pill" variant="ghost-muted" onClick={() => setViewerOpen(true)}>
            <T>View conversation</T>
          </Button>
          {canTerminateClubOutreach(outreach) ? (
            <Button
              size="xs-pill"
              variant="secondary-destructive"
              disabled={ending}
              onClick={() => void endNow()}
            >
              {ending ? gt("Ending…") : gt("End chat")}
            </Button>
          ) : null}
        </div>
      </div>
      <Dialog open={viewerOpen} onOpenChange={setViewerOpen}>
        <DialogPopup className="flex h-[75vh] w-full max-w-2xl flex-col overflow-hidden">
          <ClubOutreachTaskView
            outreachId={outreach.id}
            targetName={outreachMeta.sourceAgentName}
            agent={agent}
          />
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function ClubAgentDmApprovals({
  agentId,
  agent,
}: {
  readonly agentId: string;
  readonly agent?: Pick<ClubAgent, "name" | "avatarUrl"> | undefined;
}) {
  const allApprovals = useClubHubApprovals();
  // 待审批卡片停在私聊末尾；已批准且进行中的跨 Owner 外派同步提供围观与一键中止入口。
  const { pending: approvals, activeOutreach: activeOutreachApprovals } =
    selectClubAgentDmApprovals(allApprovals, { agentId });
  if (approvals.length === 0 && activeOutreachApprovals.length === 0) return null;
  const first = approvals[0] ?? activeOutreachApprovals[0]!;
  const resolvedAgent: Pick<ClubAgent, "name" | "avatarUrl"> = {
    name: agent?.name ?? first.agentName,
    ...(agent?.avatarUrl
      ? { avatarUrl: agent.avatarUrl }
      : first.agentAvatarUrl
        ? { avatarUrl: first.agentAvatarUrl }
        : {}),
  };

  return (
    <div
      data-club-agent-dm-approvals={agentId}
      className="chat-content-lane flex min-w-0 items-start gap-2.5 py-2"
    >
      <span className="flex shrink-0">
        <ClubAgentAvatar agent={resolvedAgent} size={36} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-(length:--club-font-size-small) leading-normal font-semibold text-foreground">
          <span>{resolvedAgent.name}</span>
          <span className="club-agent-badge">
            <BotIcon aria-hidden="true" className="size-3 shrink-0" />
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- Product term, the same in every locale. */}
            Agent
          </span>
          <span className="text-xs font-normal text-muted-foreground">
            <RelativeTime timestamp={first.createdAt} />
          </span>
        </div>
        {approvals.map((approval) => (
          <HubApprovalCardItem key={approval.id} approval={approval} />
        ))}
        {activeOutreachApprovals.map((approval) => (
          <HubActiveOutreachCard key={approval.id} approval={approval} agent={resolvedAgent} />
        ))}
      </div>
    </div>
  );
}
