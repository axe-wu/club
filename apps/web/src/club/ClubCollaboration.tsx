import { resolveClubHubTaskCardParticipants } from "@t3tools/client-runtime/club-hub-tasks";
import { canViewTaskAgentFullSession } from "@t3tools/client-runtime/club-task-presentation";
import { derivePendingSecretRequests } from "@t3tools/client-runtime/secret-request";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  derivePendingThreadRequests,
  seedUserInputDraftAnswers,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  type ClubAgent,
  type ClubTurnDelivery,
  type HubLocalRoomSummary,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type RunId,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import {
  AtSignIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  HammerIcon,
  Maximize2Icon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { use, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ChatMarkdown from "../components/ChatMarkdown";
import { AssistantCitationSource } from "../components/chat/AssistantCitationSource";
import { ChildThreadApprovals } from "../components/chat/ChildThreadApprovals";
import { MessageCopyButton } from "../components/chat/MessageCopyButton";
import { MessageForwardButton } from "../components/chat/MessageForwardButton";
import { MessageQuoteButton } from "../components/chat/MessageQuoteButton";
import {
  failedToolIconClassName,
  ToolActivityIconView,
} from "../components/chat/TimelineToolActivityIcon";
import { RetryCountdownSuffix, SimpleWorkEntryRow } from "../components/chat/TimelineWorkEntryRow";
import { activeRetryCountdownWindow } from "../components/chat/TimelineWorkGroupRows.logic";
import {
  toolGroupSummaryIconName,
  workEntryIconName,
} from "../components/chat/TimelineWorkEntryRow.logic";
import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
  type WorkGroupViewState,
} from "../components/chat/timelineRowContext";
import { WorkLogList } from "../components/chat/WorkLog";
import { ComposerPendingUserInputPanel } from "../components/chat/ComposerPendingUserInputPanel";
import { SecretRequestCard } from "../components/chat/SecretRequestCard";
import { Button, InlineButton } from "../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { tickTextContent } from "../lib/tickTextContent";
import { m } from "../i18n/messages";
import { cn } from "../lib/utils";
import { ClubBubbleActionAnchor } from "./ClubBubbleActionAnchor";
import { observeVisibleAnimation } from "../lib/visibleAnimation";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  workEntryDisplayIndicatesToolFailure,
  type PendingApproval,
  type WorkLogEntry,
} from "../session-logic";
import {
  useAssistantMessageText,
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
  useTimelineVisibleTurnItems,
} from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { threadEnvironment } from "../state/threads";
import { orchestrationEnvironment } from "../state/orchestration";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ClubAccountContext } from "./ClubAccountContext";
import { ClubAvatar } from "./ClubAvatar";
import { ClubRuntimeApprovalCard } from "./ClubApprovalCard";
import { useClubHubState } from "./clubHubStore";
import { hasPendingClubParticipantCard, resolveClubTaskParticipants } from "./clubTaskState";
import {
  deriveClubRunWorkEntries,
  formatClubLiveWorkLabel,
  formatClubWorkingElapsed,
  formatClubWorkSummary,
  resolveClubRunStartIso,
  selectClubLiveWorkEntry,
} from "./clubActivity";
import {
  clubDeliveryPresentation,
  isClubDeliveryWorking,
  resolveClubActivityRun,
  resolveClubTaskMembers,
} from "./clubCollaboration.logic";
import { toolGroupSummaryKind } from "@t3tools/client-runtime/work-log/presentation";

const CLUB_THREAD_AVATAR_SIZE = 36;
const EMPTY_PENDING_APPROVALS: ReadonlyMap<RuntimeRequestId, PendingApproval> = new Map();
const EMPTY_RUN_IDS: ReadonlySet<RunId> = new Set();
const EMPTY_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
const CLUB_LOG_FOLLOW_EDGE_PX = 16;

export function clubTimelineDeliveries(
  item: OrchestrationV2TurnItem | undefined,
  primaryAgentId: string | undefined,
  local: boolean,
): ReadonlyArray<ClubTurnDelivery> {
  if (item?.type === "assistant_message") return item.clubDeliveries ?? [];
  if (item?.type !== "user_message") return [];
  return (
    item.clubDeliveries ??
    (primaryAgentId && item.runId && local
      ? [{ agentId: primaryAgentId, threadId: item.threadId, messageId: item.messageId }]
      : [])
  );
}

export function ClubRecipients({
  options,
  selected,
  explicit,
  menuOpen = false,
  disabled = false,
  onTriggerMention,
  mentionLabel: mentionLabelProp,
  scrollRecipients = false,
  describeRecipient,
  onRemove,
}: {
  options: ReadonlyArray<readonly [string, Pick<ClubAgent, "name" | "avatarUrl">]>;
  selected: ReadonlyArray<string>;
  explicit: ReadonlyArray<string>;
  menuOpen?: boolean | undefined;
  disabled?: boolean | undefined;
  onTriggerMention: () => void;
  mentionLabel?: string;
  scrollRecipients?: boolean;
  describeRecipient?: (id: string, name: string) => string;
  onRemove: (id: string) => void;
}) {
  const gt = useGT();
  const mentionLabel = mentionLabelProp ?? gt("Mention an Agent or file (@)");
  const recipients = selected.flatMap((id) => {
    const entry = options.find(([candidate]) => candidate === id);
    return entry ? [entry] : [];
  });
  const removableAvatars = (scrollRecipients ? recipients : recipients.slice(0, 4)).map(
    ([id, agent]) => {
      const label = describeRecipient?.(id, agent.name) ?? agent.name;
      return (
        <Tooltip key={id}>
          <TooltipTrigger
            render={
              <button
                type="button"
                disabled={disabled}
                aria-label={gt("Remove @{name}", { name: label })}
                data-club-recipient-avatar={id}
                onClick={() => onRemove(id)}
                className="relative grid size-6 shrink-0 cursor-pointer place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
              />
            }
          >
            <ClubAvatar avatarId={id} name={agent.name} avatarUrl={agent.avatarUrl} size={20} />
            <span
              data-club-recipient-remove=""
              className="absolute inset-0 grid place-items-center rounded-full bg-foreground text-background"
            >
              <XIcon aria-hidden className="size-3.5" />
            </span>
          </TooltipTrigger>
          <TooltipPopup side="top">{gt("Remove @{name}", { name: label })}</TooltipPopup>
        </Tooltip>
      );
    },
  );
  return (
    <div
      data-club-recipient-strip=""
      className="inline-flex h-8 max-w-[min(30vw,10rem)] min-w-0 items-center gap-0.5 rounded-full bg-muted pr-1.5 text-xs font-medium"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              aria-label={mentionLabel}
              aria-pressed={menuOpen}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onTriggerMention}
              className={cn(
                "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2 transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50",
                menuOpen && "bg-accent text-foreground",
              )}
            />
          }
        >
          <AtSignIcon aria-hidden className="size-4 shrink-0" />
          {explicit.length === 0 &&
            recipients.map(([id, agent]) => (
              <span key={id} data-club-recipient-avatar={id} className="flex shrink-0">
                <ClubAvatar avatarId={id} name={agent.name} avatarUrl={agent.avatarUrl} size={20} />
              </span>
            ))}
        </TooltipTrigger>
        <TooltipPopup side="top">{mentionLabel}</TooltipPopup>
      </Tooltip>
      {explicit.length > 0 &&
        (scrollRecipients ? (
          <div className="flex min-w-0 gap-0.5 overflow-x-auto px-0.5 py-0.5 [scrollbar-width:none]">
            {removableAvatars}
          </div>
        ) : (
          removableAvatars
        ))}
      {!scrollRecipients && recipients.length > 4 ? <span>+{recipients.length - 4}</span> : null}
    </div>
  );
}

export function ClubAgentReply({
  agent,
  children,
  heading,
  meta,
  onOpenProcess,
  deliveries,
  deliverySource,
  variant = "bubble",
  groupedWithPrevious = false,
  groupedWithNext = false,
  actions,
  actionsForceOpen = false,
}: {
  agent: Pick<ClubAgent, "name" | "avatarUrl">;
  children: ReactNode;
  heading?: ReactNode;
  meta?: ReactNode;
  onOpenProcess?: (() => void) | undefined;
  deliverySource?: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | undefined;
  deliveries?: ReadonlyArray<ClubTurnDelivery> | undefined;
  variant?: "bubble" | "card" | undefined;
  groupedWithPrevious?: boolean | undefined;
  groupedWithNext?: boolean | undefined;
  actions?: ReactNode;
  actionsForceOpen?: boolean | undefined;
}) {
  const gt = useGT();
  const avatar = (
    <ClubAvatar name={agent.name} avatarUrl={agent.avatarUrl} size={CLUB_THREAD_AVATAR_SIZE} />
  );
  const hasInlineMeta = Boolean(deliveries?.length) || meta !== undefined;
  const collapseAuthor = groupedWithPrevious && !hasInlineMeta;
  const isCard = variant === "card";
  return (
    <div
      className="flex min-w-0 items-start gap-2.5"
      data-club-message-side="left"
      data-club-bubble-kind="agent"
      data-club-agent-grouped={collapseAuthor ? "" : undefined}
    >
      {collapseAuthor ? (
        <span aria-hidden="true" className="w-9 shrink-0" />
      ) : onOpenProcess ? (
        <button
          type="button"
          aria-label={gt("View {name}’s work process", { name: agent.name })}
          className="shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-ring"
          onClick={onOpenProcess}
        >
          {avatar}
        </button>
      ) : (
        <span className="flex shrink-0">{avatar}</span>
      )}
      <div className={isCard ? "min-w-0 flex-1" : "min-w-0"}>
        {collapseAuthor ? null : (
          <div
            data-club-agent-author=""
            className="mb-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-(length:--club-font-size-small) leading-normal font-semibold text-foreground"
          >
            {heading ?? agent.name}
            <span className="club-agent-badge">
              <BotIcon aria-hidden="true" className="size-3 shrink-0" />
              {/* oxlint-disable-next-line t3code/no-untranslated-copy -- "Agent" is the product term in every locale. */}
              Agent
            </span>
            {onOpenProcess ? (
              <InlineButton tone="muted" data-club-open-session="" onClick={onOpenProcess}>
                <T>View process</T>
              </InlineButton>
            ) : null}
            {deliveries?.map((delivery) => (
              <ClubDelivery
                key={delivery.messageId}
                delivery={delivery}
                inlineSender={agent.name}
                {...(deliverySource ? { receipt: deliverySource } : {})}
              />
            ))}
            {meta}
          </div>
        )}
        <ClubBubbleActionAnchor
          actions={actions}
          forceOpen={actionsForceOpen}
          className={isCard ? "w-full" : "inline-block max-w-full align-top"}
        >
          {isCard ? (
            <div
              data-club-agent-card=""
              className="club-message-card-agent w-full overflow-hidden rounded-2xl p-1.5"
            >
              {children}
            </div>
          ) : (
            <div
              data-club-agent-bubble=""
              className={cn(
                "club-message-bubble-agent inline-block max-w-full rounded-2xl px-3.5 py-2.5 align-top break-words",
                collapseAuthor && "rounded-tl-md",
                groupedWithNext && "rounded-bl-md",
              )}
            >
              {children}
            </div>
          )}
        </ClubBubbleActionAnchor>
      </div>
    </div>
  );
}

// Every agent in a local Club thread belongs to the viewer, so both primary and owned collaborators expose their process.
const LOCAL_THREAD_OWNER = "local-thread-owner";

function localTaskAgentCanViewFullSession(agentId: string | undefined) {
  return (
    agentId !== undefined &&
    canViewTaskAgentFullSession({
      agentOwnerUserId: LOCAL_THREAD_OWNER,
      viewerUserId: LOCAL_THREAD_OWNER,
    })
  );
}

function ClubMessageActions({
  messageId,
  itemId,
  authorName,
  text,
}: {
  messageId: MessageId;
  itemId: TurnItemId;
  authorName: string;
  text: string;
}) {
  return (
    <div className="inline-flex items-center gap-0.5">
      <MessageCopyButton text={text} variant="ghost" />
      <MessageForwardButton
        messageId={messageId}
        senderName={authorName}
        text={text}
        variant="ghost-muted"
      />
      <MessageQuoteButton
        messageId={messageId}
        itemId={itemId}
        text={text}
        authorRole="other"
        authorName={authorName}
        variant="ghost-muted"
      />
    </div>
  );
}

function ClubDeliveredMessage({
  agent,
  agentId,
  threadRef,
  itemId,
  inlineText,
  external,
  streaming,
  deliveries,
  deliverySource,
  messageId,
  itemKey,
}: {
  agent: Pick<ClubAgent, "name" | "avatarUrl">;
  agentId: string | undefined;
  threadRef: ScopedThreadRef;
  itemId: string;
  inlineText?: string;
  external?: boolean;
  streaming: boolean;
  deliverySource?: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | undefined;
  deliveries?: ReadonlyArray<ClubTurnDelivery> | undefined;
  messageId?: MessageId | undefined;
  itemKey?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const needsLiveSource = !external && !inlineText?.trim();
  const liveText = useAssistantMessageText(needsLiveSource ? threadRef : null, itemId);
  // 外部协作消息仅当本机存在该协作者线程（即当前用户是其 Owner）时才允许查看过程。
  const localOwnedExternalThread = useQuietThreadShell(external ? threadRef : null);
  const canOpenFullSession = external
    ? localOwnedExternalThread !== null && localOwnedExternalThread.deletedAt === null
    : localTaskAgentCanViewFullSession(agentId);
  const text = inlineText?.trim() ? inlineText : liveText;
  if (!text?.trim()) return null;
  const body = (
    <ChatMarkdown
      text={text}
      cwd={ctx.markdownCwd}
      threadRef={external ? undefined : threadRef}
      isStreaming={streaming}
      onImageExpand={ctx.onImageExpand}
    />
  );
  return (
    <div className="group/club-message" data-thread-find-text="true">
      <ClubAgentReply
        agent={agent}
        {...(canOpenFullSession
          ? { onOpenProcess: () => ctx.onOpenThread(threadRef.threadId) }
          : {})}
        deliveries={deliveries}
        deliverySource={deliverySource}
        actions={
          !streaming && messageId && deliverySource ? (
            <ClubMessageActions
              messageId={messageId}
              itemId={deliverySource.itemId}
              authorName={agent.name}
              text={text}
            />
          ) : undefined
        }
      >
        {messageId && itemKey ? (
          <AssistantCitationSource
            messageId={messageId}
            {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
            itemKey={itemKey}
            request={ctx.citationRequest}
            listRef={ctx.listRef}
          >
            {body}
          </AssistantCitationSource>
        ) : (
          body
        )}
      </ClubAgentReply>
    </div>
  );
}

function useClubAgentDisplay(
  environmentId: Parameters<typeof useEnvironmentSettings>[0],
  agentId: string,
  fallbackName: string,
) {
  const profile = useEnvironmentSettings(environmentId, (settings) =>
    Object.hasOwn(settings.clubAgents, agentId) ? settings.clubAgents[agentId] : undefined,
  );
  return { name: profile?.name ?? fallbackName, avatarUrl: profile?.avatarUrl ?? "" };
}

export function ClubJoinNotice({
  notice,
}: {
  notice: NonNullable<OrchestrationMessageContext["clubJoinNotice"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const agent = useClubAgentDisplay(ctx.activeThreadEnvironmentId, notice.agentId, notice.name);
  return (
    <div
      data-club-join-notice={notice.agentId}
      role="status"
      className="flex items-center justify-center py-1"
    >
      <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground">
        <ClubAvatar
          avatarId={notice.agentId}
          name={agent.name}
          avatarUrl={agent.avatarUrl}
          size={18}
        />
        <span className="min-w-0 truncate">
          <T>
            <span className="font-medium text-foreground">
              <Var>{agent.name}</Var>
            </span>{" "}
            joined the collaboration
          </T>
        </span>
      </span>
    </div>
  );
}

function resolveExpandableNoticeText(text: string | undefined, legacyPlaceholder?: string): string {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) return "";
  if (legacyPlaceholder !== undefined && trimmed === legacyPlaceholder) return "";
  return trimmed;
}

function ClubCrossAgentStrip({
  dataAttr,
  role,
  prefix,
  agent,
  suffix,
  targetThreadId,
  text,
  defaultExpanded = false,
}: {
  dataAttr: { readonly key: "notice" | "source"; readonly value: ThreadId };
  role?: "status" | undefined;
  prefix: string;
  agent: { readonly name: string; readonly avatarUrl: string };
  suffix: string;
  targetThreadId: ThreadId;
  text: string;
  defaultExpanded?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <div
      {...(dataAttr.key === "notice"
        ? { "data-club-cross-agent-notice": dataAttr.value }
        : { "data-club-cross-agent-source": dataAttr.value })}
      role={role}
      className="flex flex-col items-center gap-1.5 py-1"
    >
      <div className="inline-flex max-w-full items-center gap-1">
        <button
          type="button"
          onClick={() => ctx.onOpenThread(targetThreadId)}
          className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-muted-foreground/80 transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="shrink-0">{prefix}</span>
          <ClubAvatar name={agent.name} avatarUrl={agent.avatarUrl} size={16} />
          <span className="min-w-0 truncate font-medium text-foreground/85">
            {agent.name}
            {suffix ? <span className="font-normal text-muted-foreground">{suffix}</span> : null}
          </span>
        </button>
        {text.length > 0 ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? gt("Hide message") : gt("Show message")}
            onClick={() => setExpanded((value) => !value)}
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground/60 transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ChevronDownIcon
              className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
              aria-hidden
            />
          </button>
        ) : null}
      </div>
      {expanded && text.length > 0 ? (
        <div
          data-thread-find-text="true"
          className="w-full max-w-[88%] rounded-xl border border-border/60 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
        >
          <ChatMarkdown
            text={text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            onImageExpand={ctx.onImageExpand}
          />
        </div>
      ) : null}
    </div>
  );
}

export function ClubCrossAgentNoticeRow({
  notice,
  text,
}: {
  notice: NonNullable<OrchestrationMessageContext["clubCrossAgentNotice"]>;
  text?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const targetAgent = useClubAgentDisplay(
    ctx.activeThreadEnvironmentId,
    notice.targetAgentId,
    notice.targetAgentName,
  );
  const taskSuffix =
    notice.targetThreadKind === "task"
      ? notice.targetTaskNumber !== undefined
        ? ` · ${gt("Task #{number}", { number: notice.targetTaskNumber })}`
        : notice.targetTitle
          ? ` · ${notice.targetTitle}`
          : ""
      : "";
  const expandableText = resolveExpandableNoticeText(text, `已发消息给 ${notice.targetAgentName}`);
  return (
    <ClubCrossAgentStrip
      dataAttr={{ key: "notice", value: notice.targetThreadId }}
      role="status"
      prefix={gt("Sent message to")}
      agent={targetAgent}
      suffix={taskSuffix}
      targetThreadId={notice.targetThreadId}
      text={expandableText}
    />
  );
}

export function ClubCrossAgentSourceRow({
  source,
  text,
  defaultExpanded = false,
}: {
  source: NonNullable<OrchestrationMessageContext["clubCrossAgentSource"]>;
  text: string;
  defaultExpanded?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const senderAgent = useClubAgentDisplay(
    ctx.activeThreadEnvironmentId,
    source.agentId,
    source.name,
  );
  const sourceSuffix =
    source.sourceThreadKind === "task" && source.sourceTaskNumber !== undefined
      ? ` · ${gt("Task #{number}", { number: source.sourceTaskNumber })}`
      : "";
  return (
    <ClubCrossAgentStrip
      dataAttr={{ key: "source", value: source.sourceThreadId }}
      prefix={gt("Message from")}
      agent={senderAgent}
      suffix={sourceSuffix}
      targetThreadId={source.sourceThreadId}
      text={resolveExpandableNoticeText(text)}
      defaultExpanded={defaultExpanded}
    />
  );
}

export function ClubPrivateDeliveryNoticeRow({
  notice,
  deliveries,
  threadId,
  itemId,
}: {
  notice: NonNullable<OrchestrationMessageContext["clubDeliveryNotice"]>;
  deliveries: ReadonlyArray<ClubTurnDelivery>;
  threadId: ThreadId;
  itemId: TurnItemId;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const senderAgent = useClubAgentDisplay(
    ctx.activeThreadEnvironmentId,
    notice.agentId,
    notice.name,
  );
  return (
    <div data-club-delivery-notice={itemId}>
      <ClubAgentReply
        agent={senderAgent}
        deliveries={deliveries}
        deliverySource={{ threadId, itemId }}
        meta={
          <span className="text-xs font-normal text-muted-foreground">
            · {gt("Private", { $context: "peer-to-peer message between two agents" })}
          </span>
        }
      >
        <ClubPrivateNote threadId={threadId} itemId={itemId} />
      </ClubAgentReply>
    </div>
  );
}

export interface ClubTaskAvatarItem {
  readonly key: string;
  readonly kind?: "user" | "agent" | undefined;
  readonly name: string;
  readonly avatarUrl: string | null | undefined;
  readonly role?: string | undefined;
  readonly ownerName?: string | null | undefined;
}

const CLUB_TASK_PARTICIPANT_ROLE_LABEL = {
  initiator: msg("Initiator", { $context: "task member role" }),
  primary: msg("Lead", { $context: "task member role" }),
  collaborator: msg("Collaborator", { $context: "task member role" }),
} as const;

function ClubTaskMembersAvatarsView({
  task,
  threads,
  hubRoom,
  showSingle = false,
  size = 16,
  showTooltip = false,
}: {
  task: EnvironmentThreadShell;
  threads: ReadonlyArray<EnvironmentThreadShell>;
  hubRoom?: HubLocalRoomSummary | null | undefined;
  showSingle?: boolean;
  size?: number;
  showTooltip?: boolean;
}) {
  const account = use(ClubAccountContext);
  const resolve = useMessages();
  const hubUserId = useClubHubState().userId;
  const clubAgents = useEnvironmentSettings(task.environmentId, (settings) => settings.clubAgents);
  const localMembers = resolveClubTaskMembers({ task, allThreads: threads, clubAgents });
  const ownerName = account?.name ?? null;
  const items: ClubTaskAvatarItem[] = hubRoom
    ? resolveClubHubTaskCardParticipants({
        room: hubRoom,
        localAgents: localMembers.map((member) => ({
          agentId: member.agentId,
          name: member.name,
          avatarUrl: member.avatarUrl || null,
          ownerName,
        })),
        fallbackOwner:
          hubUserId && account
            ? {
                id: hubUserId,
                name: account.name,
                avatarUrl: account.avatarUrl,
              }
            : null,
        resolve,
      }).map((participant) => ({
        key: participant.key,
        kind: participant.kind,
        name: participant.name,
        avatarUrl: participant.avatarUrl,
        role: resolve(CLUB_TASK_PARTICIPANT_ROLE_LABEL[participant.role]),
        ownerName: participant.ownerName,
      }))
    : localMembers.map((member) => ({
        key: `agent:${member.agentId}`,
        kind: "agent" as const,
        name: member.name,
        avatarUrl: member.avatarUrl || null,
        role: resolve(
          member.role === "primary"
            ? CLUB_TASK_PARTICIPANT_ROLE_LABEL.primary
            : CLUB_TASK_PARTICIPANT_ROLE_LABEL.collaborator,
        ),
        ownerName,
      }));
  if (!showSingle && items.length <= 1) return null;
  if (items.length === 0) return null;
  return <ClubTaskAvatarStack members={items} size={size} showTooltip={showTooltip} />;
}

/**
 * 任务卡片 / 任务行右侧的协同成员头像列（个人任务与群任务共用）：
 * 统一正圆并排轻量间距展示，无叠压和外描边，最多 3 个，其余显示 +N。
 */
export function ClubTaskAvatarStack({
  members,
  size = 20,
  showTooltip = true,
}: {
  members: ReadonlyArray<ClubTaskAvatarItem>;
  size?: number;
  showTooltip?: boolean;
}) {
  const gt = useGT();
  if (members.length === 0) return null;
  const describeMember = (member: ClubTaskAvatarItem) => {
    const details = [
      member.role,
      member.kind !== "user" && member.ownerName
        ? gt("Owned by {owner}", { owner: member.ownerName })
        : null,
    ].filter(Boolean);
    return details.length > 0
      ? gt("{name} ({details})", { name: member.name, details: details.join(" · ") })
      : member.name;
  };
  const label = members.map(describeMember).join(gt(", ", { $context: "list separator" }));
  const visible = members.slice(0, 3);
  const stack = (
    <span
      data-club-task-card-members=""
      aria-label={gt("Task members: {members}", { members: label })}
      className="club-task-avatar-stack"
    >
      {visible.map((member) => {
        const isUser = member.kind === "user";
        return (
          <span
            key={member.key}
            data-club-avatar-kind={isUser ? "user" : "agent"}
            className="club-task-avatar-item"
          >
            <ClubAvatar
              avatarId={member.key}
              name={member.name}
              avatarUrl={member.avatarUrl}
              size={size}
            />
          </span>
        );
      })}
      {members.length > 3 ? (
        <span className="club-task-avatar-overflow tabular-nums">+{members.length - 3}</span>
      ) : null}
    </span>
  );
  if (!showTooltip) return stack;
  return (
    <Tooltip>
      <TooltipTrigger render={stack} />
      <TooltipPopup side="top" align="end">
        <div className="flex flex-col gap-1 py-0.5 text-xs">
          {members.map((member) => {
            const isUser = member.kind === "user";
            return (
              <div key={member.key} className="flex items-center gap-1.5 whitespace-nowrap">
                <ClubAvatar
                  avatarId={member.key}
                  name={member.name}
                  avatarUrl={member.avatarUrl}
                  size={16}
                />
                <span className="font-medium">{member.name}</span>
                {member.role ? <span className="opacity-75">· {member.role}</span> : null}
                {!isUser && member.ownerName ? (
                  <span className="opacity-70">
                    · {gt("Owned by {owner}", { owner: member.ownerName })}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function ClubTaskMembersAvatarsSubscribed({
  task,
  hubRoom,
  showSingle,
  size,
  showTooltip,
}: {
  task: EnvironmentThreadShell;
  hubRoom?: HubLocalRoomSummary | null | undefined;
  showSingle?: boolean;
  size?: number;
  showTooltip?: boolean;
}) {
  const allThreads = useQuietThreadShells();
  return (
    <ClubTaskMembersAvatarsView
      task={task}
      threads={allThreads}
      hubRoom={hubRoom}
      {...(showSingle !== undefined ? { showSingle } : {})}
      {...(size !== undefined ? { size } : {})}
      {...(showTooltip !== undefined ? { showTooltip } : {})}
    />
  );
}

export function ClubTaskMembersAvatars({
  task,
  participants,
  hubRoom,
  showSingle = false,
  size = 16,
  showTooltip = false,
}: {
  task: EnvironmentThreadShell;
  participants?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  hubRoom?: HubLocalRoomSummary | null | undefined;
  showSingle?: boolean;
  size?: number;
  showTooltip?: boolean;
}) {
  if (participants !== undefined) {
    return (
      <ClubTaskMembersAvatarsView
        task={task}
        threads={participants}
        hubRoom={hubRoom}
        showSingle={showSingle}
        size={size}
        showTooltip={showTooltip}
      />
    );
  }
  return (
    <ClubTaskMembersAvatarsSubscribed
      task={task}
      hubRoom={hubRoom}
      showSingle={showSingle}
      size={size}
      showTooltip={showTooltip}
    />
  );
}

export function ClubAgentMessage({
  message,
  messageId,
  itemId,
  itemKey,
  deliveries,
}: {
  message: Pick<
    NonNullable<OrchestrationMessageContext["clubAgentMessage"]>,
    "agentId" | "name" | "text"
  >;
  messageId?: MessageId | undefined;
  itemId?: TurnItemId | undefined;
  itemKey?: string | undefined;
  deliveries?: ReadonlyArray<ClubTurnDelivery> | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const agents = useEnvironmentSettings(ctx.activeThreadEnvironmentId).clubAgents;
  const agent = Object.hasOwn(agents, message.agentId) ? agents[message.agentId] : undefined;
  const body = (
    <ChatMarkdown
      text={message.text}
      cwd={ctx.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      onImageExpand={ctx.onImageExpand}
    />
  );
  return (
    <div
      className="group/club-message"
      data-club-agent-message={message.agentId}
      data-thread-find-text="true"
    >
      <ClubAgentReply
        agent={{ name: message.name, avatarUrl: agent?.avatarUrl ?? "" }}
        deliveries={deliveries}
        actions={
          messageId && itemId ? (
            <ClubMessageActions
              messageId={messageId}
              itemId={itemId}
              authorName={message.name}
              text={message.text}
            />
          ) : undefined
        }
      >
        {messageId && itemKey ? (
          <AssistantCitationSource
            messageId={messageId}
            {...(ctx.threadRef ? { threadRef: ctx.threadRef } : {})}
            itemKey={itemKey}
            request={ctx.citationRequest}
            listRef={ctx.listRef}
          >
            {body}
          </AssistantCitationSource>
        ) : (
          body
        )}
      </ClubAgentReply>
    </div>
  );
}

export function ClubPublicReply({
  item,
  itemKey,
}: {
  item: Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
  itemKey?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const source = item.clubSource;
  const agent = useEnvironmentSettings(ctx.activeThreadEnvironmentId, (settings) =>
    source && !source.external ? settings.clubAgents[source.agentId] : undefined,
  );
  const externalAvatarUrl = source?.authorAvatarUrl ?? agent?.avatarUrl ?? undefined;
  const displayAgent: Pick<ClubAgent, "name" | "avatarUrl"> = source?.external
    ? {
        name: source.authorName ?? agent?.name ?? "Agent",
        ...(externalAvatarUrl ? { avatarUrl: externalAvatarUrl } : {}),
      }
    : (agent ?? {
        name: source?.authorName ?? "Agent",
        ...(source?.authorAvatarUrl ? { avatarUrl: source.authorAvatarUrl } : {}),
      });
  return source ? (
    <ClubDeliveredMessage
      agent={displayAgent}
      agentId={source.agentId}
      threadRef={scopeThreadRef(ctx.activeThreadEnvironmentId, source.threadId)}
      itemId={source.itemId}
      inlineText={item.text}
      external={source.external === true}
      streaming={item.streaming}
      deliveries={item.clubDeliveries}
      deliverySource={{ threadId: item.threadId, itemId: item.id }}
      messageId={item.messageId}
      itemKey={itemKey}
    />
  ) : null;
}

function ClubPrivateNote({ threadId, itemId }: { threadId: ThreadId; itemId: TurnItemId }) {
  const ctx = use(TimelineRowCtx);
  const { activeThreadEnvironmentId: environmentId } = ctx;
  const gt = useGT();
  const { data, isPending } = useEnvironmentQuery(
    orchestrationEnvironment.turnItem({
      environmentId,
      input: { threadId, itemId, includeClubPrivate: true },
    }),
  );
  const noteText = data?.clubPrivateNote?.trim();
  return noteText ? (
    <div data-club-private-note="" data-thread-find-text="true">
      <ChatMarkdown
        text={noteText}
        cwd={ctx.markdownCwd}
        threadRef={ctx.threadRef ?? undefined}
        onImageExpand={ctx.onImageExpand}
      />
    </div>
  ) : (
    <span role="status" className="text-xs text-muted-foreground">
      {isPending
        ? gt("Loading…", { $context: "reading the private note" })
        : gt("Can’t show the private note right now")}
    </span>
  );
}

function ClubWorkingDots({ variant = "leading" }: { variant?: "leading" | "ellipsis" }) {
  const ellipsis = variant === "ellipsis";
  return (
    <span
      ref={observeVisibleAnimation}
      aria-hidden="true"
      data-club-activity-dots=""
      className={cn(
        "inline-flex shrink-0 items-center",
        ellipsis ? "-ms-1 gap-0.5 self-end pb-0.75" : "gap-1",
      )}
    >
      <span className={cn("rounded-full bg-current", ellipsis ? "size-0.5" : "size-1")} />
      <span className={cn("rounded-full bg-current", ellipsis ? "size-0.5" : "size-1")} />
      <span className={cn("rounded-full bg-current", ellipsis ? "size-0.5" : "size-1")} />
    </span>
  );
}

function ClubWorkingElapsed({ startIso, fallback }: { startIso: string; fallback: string }) {
  return (
    <span
      ref={tickTextContent(() => formatClubWorkingElapsed(startIso) ?? fallback, true)}
      className="tabular-nums"
    />
  );
}

function ClubActivityModalReplyItem({
  threadRef,
  itemId,
  streaming,
  cwd,
  onImageExpand,
}: {
  threadRef: ScopedThreadRef;
  itemId: TurnItemId;
  streaming: boolean;
  cwd: string | undefined;
  onImageExpand: TimelineRowSharedState["onImageExpand"];
}) {
  const text = useAssistantMessageText(threadRef, itemId);
  if (!text?.trim()) return null;
  return (
    <div className="rounded-xl border border-border/60 bg-background/80 px-3 py-2 text-sm">
      <ChatMarkdown
        text={text}
        cwd={cwd}
        threadRef={threadRef}
        isStreaming={streaming}
        onImageExpand={onImageExpand}
      />
    </div>
  );
}

function ClubActivityProcessLogBody({
  threadRef,
  workspaceRoot,
  entries,
  working,
  status,
  runId,
  fallbackLabel,
  scrollClassName,
  liveReplies,
  hasLiveReply = false,
}: {
  threadRef: ScopedThreadRef;
  workspaceRoot: string | undefined;
  entries: ReadonlyArray<WorkLogEntry>;
  working: boolean;
  status: OrchestrationV2Run["status"] | undefined;
  runId: RunId | undefined;
  fallbackLabel: string;
  scrollClassName: string;
  liveReplies?: ReadonlyArray<{
    readonly id: TurnItemId;
    readonly streaming: boolean;
  }>;
  hasLiveReply?: boolean | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const [workGroupViewState] = useState<WorkGroupViewState>(() => ({
    scrollPositions: new Map(),
    expandedEntries: new Set(),
  }));
  const scrollerRef = useRef<HTMLDivElement>(null);
  const atEndRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 展开的实时过程区在用户未上滑时跟随最新步骤滚到底部。
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (working && atEndRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  });

  const summary = formatClubWorkSummary(entries);
  const summaryIcon =
    entries.length > 0 ? toolGroupSummaryIconName(toolGroupSummaryKind(entries)) : undefined;
  const { onWorkEntryContentReady: _ignoredContentReady, ...baseCtx } = ctx;
  const peerTimelineCtx: TimelineRowSharedState = {
    ...baseCtx,
    threadRef,
    workspaceRoot: workspaceRoot ?? ctx.workspaceRoot,
    markdownCwd: workspaceRoot ?? ctx.markdownCwd,
    pendingApprovals: ctx.pendingApprovals ?? EMPTY_PENDING_APPROVALS,
    retryableWorkspacePreparationRunIds: ctx.retryableWorkspacePreparationRunIds ?? EMPTY_RUN_IDS,
    timestampFormat: ctx.timestampFormat ?? "locale",
    skills: ctx.skills ?? EMPTY_SKILLS,
    workGroupViewState,
    onToggleWorkEntry: () => {},
  };
  const peerActivityCtx: TimelineRowActivityState = {
    isWorking: working,
    isCompacting: false,
    isRevertingCheckpoint: false,
    awaitingUser: status === "waiting",
    isPreparingWorktree: false,
    providerStartingLabel: null,
    latestRunId: runId ?? null,
    backgroundWorktreeSetup: null,
    liveAnswerPreview: null,
  };
  const replies = liveReplies ?? [];

  return (
    <>
      {summary ? (
        <div className="flex shrink-0 min-w-0 items-center gap-1.5 border-b border-border/40 px-3 py-1.5 text-xs text-muted-foreground">
          {summaryIcon ? (
            <ToolActivityIconView
              icon={undefined}
              fallbackName={summaryIcon}
              className="size-3.5 shrink-0 stroke-2 text-icon-muted"
              muted
            />
          ) : (
            <HammerIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          )}
          <span className="min-w-0 truncate">{summary}</span>
        </div>
      ) : null}
      <div
        ref={scrollerRef}
        data-club-activity-log=""
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          atEndRef.current = scrollHeight - scrollTop - clientHeight <= CLUB_LOG_FOLLOW_EDGE_PX;
        }}
        className={cn("overflow-y-auto px-2.5 py-2", scrollClassName)}
      >
        {entries.length > 0 ? (
          <TimelineRowCtx value={peerTimelineCtx}>
            <TimelineRowActivityCtx value={peerActivityCtx}>
              <WorkLogList>
                {entries.map((workEntry) => (
                  <SimpleWorkEntryRow
                    key={workEntry.id}
                    workEntry={workEntry}
                    workspaceRoot={peerTimelineCtx.workspaceRoot}
                  />
                ))}
              </WorkLogList>
            </TimelineRowActivityCtx>
          </TimelineRowCtx>
        ) : replies.length === 0 ? (
          working ? (
            <div
              data-club-activity-empty-state=""
              className="flex items-center gap-2 px-1 py-1.5 text-xs text-muted-foreground"
            >
              <ClubWorkingDots />
              <span>
                {hasLiveReply
                  ? gt("Writing a reply…")
                  : status === "waiting"
                    ? gt("Waiting for confirmation or action…")
                    : status === "preparing" || status === "starting"
                      ? gt("Starting up and thinking…")
                      : gt("Thinking hard, no tool calls yet…")}
              </span>
            </div>
          ) : (
            <p className="px-1 py-1 text-xs text-muted-foreground">{fallbackLabel}</p>
          )
        ) : null}
        {replies.length > 0 ? (
          <div
            data-club-activity-modal-replies=""
            className={cn(
              "flex flex-col gap-2.5",
              entries.length > 0 && "mt-3 border-t border-border/50 pt-3",
            )}
          >
            <span className="px-1 text-2xs font-medium text-muted-foreground">
              <T>Output this turn</T>
            </span>
            {replies.map((reply) => (
              <ClubActivityModalReplyItem
                key={reply.id}
                threadRef={threadRef}
                itemId={reply.id}
                streaming={reply.streaming}
                cwd={peerTimelineCtx.markdownCwd}
                onImageExpand={ctx.onImageExpand}
              />
            ))}
          </div>
        ) : null}
      </div>
    </>
  );
}

function ClubActivityProcessCard({
  agentName,
  threadRef,
  workspaceRoot,
  entries,
  working,
  status,
  runId,
  runStartIso,
  fallbackLabel,
  hasLiveReply,
  canOperateThread,
  stopping,
  onCollapse,
  onOpenModal,
  onStop,
}: {
  agentName: string;
  threadRef: ScopedThreadRef;
  workspaceRoot: string | undefined;
  entries: ReadonlyArray<WorkLogEntry>;
  working: boolean;
  status: OrchestrationV2Run["status"] | undefined;
  runId: RunId | undefined;
  runStartIso: string | null;
  fallbackLabel: string;
  hasLiveReply: boolean;
  canOperateThread: boolean;
  stopping: boolean;
  onCollapse: () => void;
  onOpenModal: () => void;
  onStop: () => void;
}) {
  const gt = useGT();
  return (
    <div
      data-club-agent-activity=""
      data-club-activity-expanded=""
      className="mt-1 w-full max-w-[min(100%,38rem)] overflow-hidden rounded-2xl border border-border/80 bg-card/70 shadow-xs"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCollapse();
        }
      }}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <button
          type="button"
          aria-expanded="true"
          aria-label={gt("Collapse {name}’s work process", { name: agentName })}
          onClick={onCollapse}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {working ? <ClubWorkingDots /> : null}
          <span role="status" className="min-w-0 truncate">
            {working && runStartIso ? (
              <ClubWorkingElapsed startIso={runStartIso} fallback={fallbackLabel} />
            ) : (
              fallbackLabel
            )}
          </span>
          <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 opacity-75" />
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs-pill"
            variant="surface"
            data-club-activity-modal-trigger=""
            aria-label={gt("Expand {name}’s work process", { name: agentName })}
            onClick={onOpenModal}
          >
            <Maximize2Icon aria-hidden className="size-3" />
            {gt("Expand", { $context: "opens the work process in a large dialog" })}
          </Button>
          {working && canOperateThread ? (
            <Button
              size="xs-pill"
              variant="secondary-destructive"
              disabled={stopping}
              onClick={onStop}
            >
              {stopping ? gt("Stopping…") : gt("Stop")}
            </Button>
          ) : null}
        </div>
      </div>
      <ClubActivityProcessLogBody
        threadRef={threadRef}
        workspaceRoot={workspaceRoot}
        entries={entries}
        working={working}
        status={status}
        runId={runId}
        fallbackLabel={fallbackLabel}
        hasLiveReply={hasLiveReply}
        scrollClassName="max-h-72"
      />
    </div>
  );
}

function ClubActivityDialogMemberTab({
  delivery,
  selected,
  onSelect,
}: {
  delivery: ClubTurnDelivery;
  selected: boolean;
  onSelect: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const environmentId = ctx.activeThreadEnvironmentId;
  const gt = useGT();
  const agent = useClubAgentDisplay(environmentId, delivery.agentId, gt("Collaborating Agent"));
  const ref = scopeThreadRef(environmentId, delivery.threadId);
  const thread = useQuietThreadProjection(ref);
  const run = resolveClubActivityRun(thread?.projection.runs);
  const working = isClubDeliveryWorking(run?.status);
  const primary = ctx.threadRef?.threadId === delivery.threadId;

  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      data-club-activity-modal-tab={delivery.agentId}
      onClick={onSelect}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
        selected
          ? "border-foreground/20 bg-background text-foreground shadow-xs"
          : "border-transparent bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      <ClubAvatar
        avatarId={delivery.agentId}
        name={agent.name}
        avatarUrl={agent.avatarUrl}
        size={16}
      />
      <span className="max-w-28 truncate">{agent.name}</span>
      <span className="text-3xs text-muted-foreground">
        {primary
          ? gt("Lead", { $context: "task member role" })
          : gt("Collaborator", { $context: "task member role" })}
      </span>
      {working ? (
        <span aria-hidden="true" className="club-dot-working size-1.5 shrink-0 rounded-full" />
      ) : null}
    </button>
  );
}

function ClubActivityProcessDialogPane({
  delivery,
  activityOnly,
  onClose,
}: {
  delivery: ClubTurnDelivery;
  activityOnly: boolean;
  onClose: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const environmentId = ctx.activeThreadEnvironmentId;
  const gt = useGT();
  const agent = useClubAgentDisplay(environmentId, delivery.agentId, gt("Collaborating Agent"));
  const ref = scopeThreadRef(environmentId, delivery.threadId);
  const thread = useQuietThreadProjection(ref);
  const liveVisibleItems = useTimelineVisibleTurnItems(ref);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const primary = ctx.threadRef?.threadId === delivery.threadId;
  const runs = thread?.projection.runs;
  const run = activityOnly
    ? (resolveClubActivityRun(runs) ?? runs?.at(-1))
    : (runs?.find((candidate) => candidate.userMessageId === delivery.messageId) ??
      resolveClubActivityRun(runs) ??
      runs?.at(-1));
  const status = run?.status;
  const working = isClubDeliveryWorking(status);
  const presentation = clubDeliveryPresentation({
    status,
    deliveryFailed: false,
    fallbackLabel: gt("Syncing progress…"),
  });
  const sourceItems =
    liveVisibleItems.length > 0 ? liveVisibleItems : thread?.projection.visibleTurnItems;
  const runEntries = deriveClubRunWorkEntries(sourceItems, run?.id);
  const liveReplies =
    run && sourceItems
      ? sourceItems.flatMap(({ item, visibility }) =>
          visibility === "local" && item.type === "assistant_message" && item.runId === run.id
            ? [{ id: item.id, streaming: item.streaming }]
            : [],
        )
      : [];
  const peerWorkspaceRoot = thread?.projection.thread?.worktreePath ?? ctx.workspaceRoot;
  const runStartIso = resolveClubRunStartIso(run);
  const stop = async () => {
    if (!run || stopping) return;
    setStopping(true);
    const response = await interruptTurn({
      environmentId,
      input: { threadId: delivery.threadId, runId: run.id },
    }).finally(() => setStopping(false));
    if (response._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Can’t stop {name} right now", { name: agent.name })),
      });
    }
  };

  return (
    <>
      <DialogHeader>
        <div className="flex min-w-0 items-center gap-2.5 pe-8">
          <ClubAvatar
            avatarId={delivery.agentId}
            name={agent.name}
            avatarUrl={agent.avatarUrl}
            size={28}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <DialogTitle>{agent.name}</DialogTitle>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
                {primary
                  ? gt("Lead", { $context: "task member role" })
                  : gt("Collaborator", { $context: "task member role" })}
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              {working ? <ClubWorkingDots /> : null}
              <span role="status">
                {working && runStartIso ? (
                  <ClubWorkingElapsed startIso={runStartIso} fallback={presentation.label} />
                ) : (
                  presentation.label
                )}
              </span>
            </div>
          </div>
        </div>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col border-t border-border/60">
        <ClubActivityProcessLogBody
          threadRef={ref}
          workspaceRoot={peerWorkspaceRoot}
          entries={runEntries}
          working={working}
          status={status}
          runId={run?.id}
          fallbackLabel={presentation.label}
          scrollClassName="min-h-0 flex-1 px-4 py-3"
          liveReplies={liveReplies}
        />
      </div>
      <DialogFooter>
        <div className="flex w-full items-center justify-end gap-2">
          <div className="flex items-center gap-2">
            {working && ctx.canOperateThread ? (
              <Button
                size="sm"
                variant="secondary-destructive"
                data-club-activity-modal-stop=""
                disabled={stopping}
                onClick={() => void stop()}
              >
                {stopping ? gt("Stopping…") : gt("Stop")}
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
          </div>
        </div>
      </DialogFooter>
    </>
  );
}

function ClubActivityProcessDialog({
  initialDelivery,
  deliveries,
  activityOnly,
  onClose,
}: {
  initialDelivery: ClubTurnDelivery;
  deliveries: ReadonlyArray<ClubTurnDelivery>;
  activityOnly: boolean;
  onClose: () => void;
}) {
  const candidates = deliveries.some((candidate) => candidate.threadId === initialDelivery.threadId)
    ? deliveries
    : [initialDelivery, ...deliveries];
  const gt = useGT();
  const [selectedThreadId, setSelectedThreadId] = useState<ThreadId>(initialDelivery.threadId);
  const selected =
    candidates.find((candidate) => candidate.threadId === selectedThreadId) ?? initialDelivery;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        data-club-activity-modal=""
        className="flex min-h-72 max-h-[min(78vh,42rem)] max-w-2xl flex-col overflow-hidden"
      >
        {candidates.length > 1 ? (
          <div
            role="tablist"
            aria-label={gt("Switch the task member to view")}
            data-club-activity-modal-tabs=""
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/60 bg-muted/25 px-4 py-2 pe-12"
          >
            {candidates.map((candidate) => (
              <ClubActivityDialogMemberTab
                key={candidate.threadId}
                delivery={candidate}
                selected={candidate.threadId === selected.threadId}
                onSelect={() => setSelectedThreadId(candidate.threadId)}
              />
            ))}
          </div>
        ) : null}
        <ClubActivityProcessDialogPane
          key={selected.threadId}
          delivery={selected}
          activityOnly={activityOnly}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

export function ClubDelivery({
  delivery,
  activityDeliveries,
  agentMessage = false,
  receipt,
  inline = false,
  inlineSender,
  activityOnly = false,
}: {
  delivery: ClubTurnDelivery;
  activityDeliveries?: ReadonlyArray<ClubTurnDelivery> | undefined;
  agentMessage?: boolean;
  receipt?: { readonly threadId: ThreadId; readonly itemId: TurnItemId };
  inline?: boolean;
  inlineSender?: string;
  activityOnly?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const account = use(ClubAccountContext);
  const environmentId = ctx.activeThreadEnvironmentId;
  const gt = useGT();
  const agent = useClubAgentDisplay(environmentId, delivery.agentId, gt("Collaborating Agent"));
  const ref = scopeThreadRef(environmentId, delivery.threadId);
  const thread = useQuietThreadProjection(ref);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [stopping, setStopping] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const pillTriggerRef = useRef<HTMLButtonElement>(null);
  const isInline = inline || inlineSender !== undefined;
  const primary = ctx.threadRef?.threadId === delivery.threadId;
  const showsProcess = localTaskAgentCanViewFullSession(delivery.agentId);
  const runs = thread?.projection.runs;
  const run = activityOnly
    ? resolveClubActivityRun(runs)
    : runs?.find((candidate) => candidate.userMessageId === delivery.messageId);
  const status = run?.status;
  // 仅在打开 Agent 公开点名详情且尚未落成运行轮次时按需查询 outbox 失败状态，避免列表挂载时多发请求或缓存陈旧结果。
  const canQueryOutboxFailure =
    inlineSender !== undefined && receipt !== undefined && status === undefined;
  const deliveryDetailQuery = useEnvironmentQuery(
    detailsOpen && canQueryOutboxFailure
      ? orchestrationEnvironment.turnItem({
          environmentId,
          input: { ...receipt, clubDeliveryId: delivery.messageId },
        })
      : null,
  );
  const deliveryFailed = deliveryDetailQuery.data?.clubDeliveryFailed === true;
  const openDetails = (open: boolean) => {
    setDetailsOpen(open);
    if (open && canQueryOutboxFailure) {
      deliveryDetailQuery.refresh();
    }
  };
  const working = isClubDeliveryWorking(status);
  const pending = status === "queued";
  const activityAtEnd =
    !activityOnly &&
    ctx.clubPrimaryAgent !== undefined &&
    (working || pending || status === undefined);
  const replies =
    !activityOnly && !primary && run && !agentMessage && !delivery.publicProjection
      ? (thread?.projection.visibleTurnItems.flatMap(({ item, visibility }) =>
          visibility === "local" && item.type === "assistant_message" && item.runId === run.id
            ? [item]
            : [],
        ) ?? [])
      : [];
  const presentation = clubDeliveryPresentation({
    status,
    deliveryFailed,
    fallbackLabel: isInline ? gt("Awaiting delivery") : gt("Syncing progress…"),
  });
  const label = presentation.label;
  const inlineBadge = isInline ? presentation : null;
  const quietRunEntries = !isInline
    ? deriveClubRunWorkEntries(thread?.projection.visibleTurnItems, run?.id)
    : [];
  const quietLive = selectClubLiveWorkEntry(quietRunEntries, status);
  // 仅在展开或当前最新步骤为无标题思考项时按需订阅完整 turnItems，避免折叠态因流式思考文本高频重渲染。
  const needsLiveItems =
    !isInline &&
    showsProcess &&
    (expanded ||
      (quietLive?.entry.itemType === "reasoning" &&
        !quietLive.entry.detail?.trim() &&
        (quietLive.entry.label === "Thinking" || quietLive.entry.label === "Thought")));
  const liveVisibleItems = useTimelineVisibleTurnItems(needsLiveItems ? ref : null);
  const runEntries =
    needsLiveItems && liveVisibleItems.length > 0
      ? deriveClubRunWorkEntries(liveVisibleItems, run?.id)
      : quietRunEntries;
  const liveWork = selectClubLiveWorkEntry(runEntries, status);
  const hasLiveReply =
    !isInline &&
    run !== undefined &&
    (needsLiveItems && liveVisibleItems.length > 0
      ? liveVisibleItems
      : (thread?.projection.visibleTurnItems ?? [])
    ).some(
      ({ item, visibility }) =>
        visibility === "local" && item.type === "assistant_message" && item.runId === run.id,
    );
  const peerWorkspaceRoot = thread?.projection.thread?.worktreePath ?? ctx.workspaceRoot;
  const liveWorkText = liveWork
    ? formatClubLiveWorkLabel(liveWork.entry, peerWorkspaceRoot, liveWork.active)
    : working
      ? hasLiveReply
        ? gt("Writing a reply")
        : status === "running"
          ? gt("Thinking")
          : label
      : label;
  const liveWorkFailed = liveWork !== null && workEntryDisplayIndicatesToolFailure(liveWork.entry);
  const liveWorkActiveRetry = activeRetryCountdownWindow(liveWork?.entry.projectedItem?.item);
  const runStartIso = resolveClubRunStartIso(run);
  const stop = async () => {
    if (!run || stopping) return;
    setStopping(true);
    const response = await interruptTurn({
      environmentId,
      input: { threadId: delivery.threadId, runId: run.id },
    }).finally(() => setStopping(false));
    if (response._tag === "Failure")
      toastManager.add({ type: "error", title: m(msg("Can’t stop the Agent right now")) });
  };
  if (activityOnly && !working && !pending) {
    return showsProcess && modalOpen ? (
      <ClubActivityProcessDialog
        initialDelivery={delivery}
        deliveries={activityDeliveries ?? [delivery]}
        activityOnly={activityOnly}
        onClose={() => setModalOpen(false)}
      />
    ) : null;
  }
  if (!isInline && activityAtEnd && replies.length === 0) return null;
  if (!isInline && (primary || agentMessage || delivery.publicProjection) && status === "completed")
    return null;
  if (!isInline && primary && status === undefined && !agentMessage) return null;
  const userInlineSender =
    isInline && inlineSender === undefined
      ? account?.name?.trim() || gt("Me", { $context: "the current user" })
      : undefined;
  const directionText = isInline
    ? userInlineSender
      ? `${userInlineSender} → ${agent.name}`
      : `→ ${agent.name}`
    : undefined;
  const details = (
    <Popover open={detailsOpen} onOpenChange={openDetails}>
      <PopoverTrigger
        aria-label={
          inlineSender
            ? gt("View the message {sender} sent to {agent}", {
                sender: inlineSender,
                agent: agent.name,
              })
            : userInlineSender
              ? gt("View progress on what {sender} sent to {agent}", {
                  sender: userInlineSender,
                  agent: agent.name,
                })
              : gt("View messages for {target}", { target: agent.name })
        }
        render={
          <button
            type="button"
            className="flex min-w-0 max-w-full flex-col items-start rounded-md text-left focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        <span
          className={cn(
            "flex items-center gap-1 text-xs font-medium",
            inlineBadge?.tone === "failed" && "club-tone-error",
            inlineBadge?.tone === "working" && "club-tone-working",
          )}
          data-club-delivery-direction=""
          data-club-delivery-tone={inlineBadge?.tone}
        >
          {directionText}
          {inlineBadge?.statusText ? (
            <span
              className={cn(
                "font-normal",
                inlineBadge.tone === "failed"
                  ? "club-tone-error"
                  : inlineBadge.tone === "working"
                    ? "club-tone-working"
                    : "text-muted-foreground",
              )}
            >
              · {inlineBadge.statusText}
            </span>
          ) : null}
          <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
        </span>
      </PopoverTrigger>
      <PopoverPopup align={isInline && inlineSender === undefined ? "end" : "start"} width="sm">
        <p className="mb-2 text-xs text-muted-foreground">{label}</p>
        <div className="flex flex-wrap gap-1.5">
          {!primary && showsProcess ? (
            <Button
              size="xs-pill"
              variant="surface"
              onClick={() => {
                setDetailsOpen(false);
                ctx.onOpenThread(delivery.threadId);
              }}
            >
              <T>View process</T>
            </Button>
          ) : null}
          {working && ctx.canOperateThread ? (
            <Button
              size="xs-pill"
              variant="secondary-destructive"
              disabled={stopping}
              onClick={() => void stop()}
            >
              {stopping ? gt("Stopping…") : gt("Stop")}
            </Button>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
  if (isInline) return details;
  const showActivity =
    (activityOnly || !activityAtEnd) && (status !== "completed" || replies.length === 0);
  const collapseCard = () => {
    setExpanded(false);
    queueMicrotask(() => pillTriggerRef.current?.focus({ preventScroll: true }));
  };
  return (
    <div className="flex min-w-0 flex-col gap-2 py-1.5" data-club-delivery={delivery.agentId}>
      {replies.map((item) => (
        <ClubDeliveredMessage
          key={item.id}
          agent={agent}
          agentId={delivery.agentId}
          threadRef={ref}
          itemId={item.id}
          streaming={item.streaming}
        />
      ))}
      {showActivity ? (
        <div className="flex min-w-0 items-start gap-2">
          <ClubAvatar
            avatarId={delivery.agentId}
            name={agent.name}
            avatarUrl={agent.avatarUrl}
            size={CLUB_THREAD_AVATAR_SIZE}
          />
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <span className="flex items-center gap-1 text-xs font-medium text-foreground">
              {agent.name}
            </span>
            {!showsProcess ? (
              <div
                data-club-activity-shell=""
                className="mt-0.5 inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
              >
                <span role="status" className="inline-flex min-w-0 items-center gap-1.5">
                  {working ? <ClubWorkingDots /> : null}
                  <span className="block min-w-0 truncate">{label}</span>
                </span>
                {working && ctx.canOperateThread ? (
                  <Button
                    size="xs-pill"
                    variant="ghost-muted"
                    aria-label={gt("Stop {name}", { name: agent.name })}
                    disabled={stopping}
                    onClick={() => void stop()}
                  >
                    {stopping ? gt("Stopping…") : gt("Stop")}
                  </Button>
                ) : null}
              </div>
            ) : expanded ? (
              <ClubActivityProcessCard
                agentName={agent.name}
                threadRef={ref}
                workspaceRoot={peerWorkspaceRoot}
                entries={runEntries}
                working={working}
                status={status}
                runId={run?.id}
                runStartIso={runStartIso}
                fallbackLabel={label}
                hasLiveReply={hasLiveReply}
                canOperateThread={ctx.canOperateThread}
                stopping={stopping}
                onCollapse={collapseCard}
                onOpenModal={() => setModalOpen(true)}
                onStop={() => void stop()}
              />
            ) : (
              <div
                data-club-activity-shell=""
                className="mt-0.5 inline-flex max-w-full min-w-0 items-center gap-1.5"
              >
                <button
                  ref={pillTriggerRef}
                  type="button"
                  aria-expanded="false"
                  aria-label={gt("Expand {name}’s work process: {status}", {
                    name: agent.name,
                    status: liveWorkText,
                  })}
                  onClick={() => setExpanded(true)}
                  className="inline-flex min-h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span
                    role="status"
                    data-club-agent-activity=""
                    className="inline-flex max-w-full min-w-0 items-center gap-1.5"
                  >
                    {liveWork ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-3.5 shrink-0 items-center justify-center",
                          liveWorkFailed ? failedToolIconClassName : "text-icon-muted",
                        )}
                      >
                        <ToolActivityIconView
                          icon={liveWork.entry.toolIcon ?? liveWork.entry.toolSource?.icon}
                          fallbackName={workEntryIconName(liveWork.entry)}
                          className="block size-3.5 shrink-0 stroke-2"
                          muted
                        />
                      </span>
                    ) : working ? (
                      <ClubWorkingDots />
                    ) : null}
                    <span className="block min-w-0 truncate">
                      {liveWorkText}
                      {liveWorkActiveRetry ? (
                        <RetryCountdownSuffix
                          activeRetry={liveWorkActiveRetry}
                          environmentId={environmentId}
                        />
                      ) : null}
                    </span>
                    {liveWork && working ? <ClubWorkingDots variant="ellipsis" /> : null}
                  </span>
                  <ChevronDownIcon aria-hidden className="size-3 shrink-0 opacity-70" />
                </button>
                {working && ctx.canOperateThread ? (
                  <button
                    type="button"
                    data-club-activity-stop=""
                    data-stopping={stopping ? "" : undefined}
                    aria-label={gt("Stop {name}", { name: agent.name })}
                    disabled={stopping}
                    onClick={() => void stop()}
                    className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-background px-2 text-xs text-muted-foreground transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
                  >
                    <SquareIcon aria-hidden className="size-2.5 fill-current" />
                    <span>{stopping ? gt("Stopping…") : gt("Stop")}</span>
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>
      ) : null}
      {showsProcess && modalOpen ? (
        <ClubActivityProcessDialog
          initialDelivery={delivery}
          deliveries={activityDeliveries ?? [delivery]}
          activityOnly={activityOnly}
          onClose={() => setModalOpen(false)}
        />
      ) : null}
    </div>
  );
}

function ClubParticipantPendingItem({
  participant,
  canOperateThread,
  cwd,
  onOpenThread,
}: {
  readonly participant: EnvironmentThreadShell;
  readonly canOperateThread: boolean;
  readonly cwd?: string | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const ref = scopeThreadRef(participant.environmentId, participant.id);
  const gt = useGT();
  const projection = useQuietThreadProjection(ref)?.projection ?? null;
  const agentId = participant.club?.agentId;
  const agentName = useEnvironmentSettings(participant.environmentId, (settings) =>
    agentId && Object.hasOwn(settings.clubAgents, agentId)
      ? (settings.clubAgents[agentId]?.name ?? participant.title)
      : participant.title,
  );
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const [respondingIds, setRespondingIds] = useState<RuntimeRequestId[]>([]);
  const [answersByRequestId, setAnswersByRequestId] = useState<
    Record<string, Record<string, PendingUserInputDraftAnswer>>
  >({});
  const [questionIndexByRequestId, setQuestionIndexByRequestId] = useState<Record<string, number>>(
    {},
  );
  const pendingRequests = projection ? derivePendingThreadRequests(projection) : null;
  const approvals =
    pendingRequests && pendingRequests.approvals.length > 0
      ? derivePendingApprovals(pendingRequests.approvals)
      : [];
  const userInputs =
    pendingRequests && pendingRequests.userInputs.length > 0
      ? derivePendingUserInputs(pendingRequests.userInputs)
      : [];
  const pendingSecrets = derivePendingSecretRequests(projection);
  const hasSubagentApprovals = participant.pendingSubagentRequest === "approval";
  if (
    approvals.length === 0 &&
    userInputs.length === 0 &&
    pendingSecrets.length === 0 &&
    !hasSubagentApprovals
  ) {
    return null;
  }

  const handleRespondApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => {
    setRespondingIds((prev) => (prev.includes(requestId) ? prev : [...prev, requestId]));
    const result = await respondToApproval({
      environmentId: participant.environmentId,
      input: { threadId: participant.id, requestId, decision },
    }).finally(() => {
      setRespondingIds((prev) => prev.filter((id) => id !== requestId));
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn’t submit the approval decision for {name}", { name: agentName })),
      });
    }
    return result;
  };

  const activeUserInput = userInputs[0] ?? null;
  const activeAnswers = activeUserInput
    ? seedUserInputDraftAnswers(
        activeUserInput.questions,
        answersByRequestId[activeUserInput.requestId] ?? {},
      )
    : {};
  const activeQuestionIndex = activeUserInput
    ? (questionIndexByRequestId[activeUserInput.requestId] ?? 0)
    : 0;

  const handleToggleOption = (questionId: string, optionValue: string) => {
    if (!activeUserInput) return;
    const question = activeUserInput.questions.find((q) => q.id === questionId);
    if (!question) return;
    setAnswersByRequestId((prev) => {
      const current = seedUserInputDraftAnswers(
        activeUserInput.questions,
        prev[activeUserInput.requestId] ?? {},
      );
      return {
        ...prev,
        [activeUserInput.requestId]: {
          ...current,
          [questionId]: togglePendingUserInputOptionSelection(
            question,
            current[questionId],
            optionValue,
          ),
        },
      };
    });
  };

  const handleAdvanceUserInput = () => {
    if (!activeUserInput) return;
    if (activeQuestionIndex < activeUserInput.questions.length - 1) {
      setQuestionIndexByRequestId((prev) => ({
        ...prev,
        [activeUserInput.requestId]: activeQuestionIndex + 1,
      }));
      return;
    }
    const resolved = buildPendingUserInputAnswers(activeUserInput.questions, activeAnswers);
    if (!resolved) return;
    const requestId = activeUserInput.requestId;
    setRespondingIds((prev) => (prev.includes(requestId) ? prev : [...prev, requestId]));
    void respondToUserInput({
      environmentId: participant.environmentId,
      input: { threadId: participant.id, requestId, answers: resolved },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: m(msg("Couldn’t submit the reply for {name}", { name: agentName })),
          });
        }
      })
      .finally(() => {
        setRespondingIds((prev) => prev.filter((id) => id !== requestId));
      });
  };

  const handleDismissUserInput = (requestId: RuntimeRequestId) => {
    setRespondingIds((prev) => (prev.includes(requestId) ? prev : [...prev, requestId]));
    void dismissUserInput({
      environmentId: participant.environmentId,
      input: { threadId: participant.id, requestId },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: m(msg("Couldn’t dismiss the question from {name}", { name: agentName })),
          });
        }
      })
      .finally(() => {
        setRespondingIds((prev) => prev.filter((id) => id !== requestId));
      });
  };

  return (
    <>
      {approvals.map((approval) => (
        <ClubRuntimeApprovalCard
          key={approval.requestId}
          approval={approval}
          agentName={agentName}
          canOperateThread={canOperateThread}
          isResponding={respondingIds.includes(approval.requestId)}
          onRespondToApproval={handleRespondApproval}
        />
      ))}
      {userInputs.length > 0 ? (
        <div
          data-club-participant-user-input={participant.id}
          className="my-1.5 w-full max-w-[34rem]"
        >
          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{gt("{name} · Awaiting reply", { name: agentName })}</span>
            {onOpenThread ? (
              <InlineButton tone="muted" onClick={() => onOpenThread(participant.id)}>
                <T>View process</T>
              </InlineButton>
            ) : null}
          </div>
          <ComposerPendingUserInputPanel
            pendingUserInputs={userInputs}
            cwd={cwd}
            threadRef={ref}
            disabled={!canOperateThread}
            respondingRequestIds={respondingIds}
            answers={activeAnswers}
            questionIndex={activeQuestionIndex}
            onToggleOption={handleToggleOption}
            onAdvance={handleAdvanceUserInput}
            onDismiss={handleDismissUserInput}
          />
        </div>
      ) : null}
      {pendingSecrets.map(({ item, visibility }) => (
        <div
          key={item.id}
          data-club-participant-secret-request={participant.id}
          className="my-1.5 w-full max-w-[34rem]"
        >
          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{`${agentName} · ${gt("Ask for a secret")}`}</span>
            {onOpenThread ? (
              <InlineButton tone="muted" onClick={() => onOpenThread(participant.id)}>
                <T>View process</T>
              </InlineButton>
            ) : null}
          </div>
          <SecretRequestCard
            environmentId={participant.environmentId}
            item={item}
            visibility={visibility}
            disabled={!canOperateThread}
          />
        </div>
      ))}
      {hasSubagentApprovals ? <ChildThreadApprovals threadRef={ref} /> : null}
    </>
  );
}

export function ClubParticipantPendingRequests({
  task,
  canOperateThread,
  cwd,
  onOpenThread,
}: {
  readonly task: EnvironmentThreadShell;
  readonly canOperateThread: boolean;
  readonly cwd?: string | undefined;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const allThreads = useQuietThreadShells();
  const pendingParticipants = resolveClubTaskParticipants(task, allThreads).filter(
    hasPendingClubParticipantCard,
  );
  if (pendingParticipants.length === 0) return null;
  return (
    <div
      data-club-participant-pending-requests=""
      className="chat-content-lane flex flex-col gap-1 py-1"
    >
      {pendingParticipants.map((participant) => (
        <ClubParticipantPendingItem
          key={participant.id}
          participant={participant}
          canOperateThread={canOperateThread}
          cwd={cwd}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
