import { HistoryControl } from "../components/chat/HistoryControl";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../state/session";
import {
  matchComposerClubTaskItems,
  type ComposerClubTaskItem,
} from "@t3tools/client-runtime/composer-club-task-items";
import {
  clubAgentDmCanCompose,
  clubAgentDmPeer,
  resolveClubHubDmPeer,
} from "@t3tools/client-runtime/club-hub-outreach";
import { useMessages } from "gt-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  clubHubAttachmentLimitMessage,
  splitClubHubLiveHtml,
  splitClubHubSkillShareAttachment,
} from "@t3tools/client-runtime/club-hub-attachments";
import {
  approvalTaskRoomIds,
  collectClubLocalRuntimePendingApprovals,
  collectOwnedClubAgentIds,
  extractClubHubTaskRoomId,
  formatClubHubRoomTaskCode,
  formatClubTaskCode,
  hubRoomDisplayName,
  hasActiveThreadGrant,
  listPendingOwnerApprovals,
  loadOlderMessagesUntilSeq,
  recappedTaskRoomIds,
  resolveClubHubAgentThread,
  resolveClubHubTaskStatus,
  selectClubRoomPendingLocalRuntimeThreads,
} from "@t3tools/client-runtime/club-hub-tasks";
import {
  activeHubMentionQuery,
  activeTaskCollaboratorOwnerUserIds,
  groupApprovalsByRequestSeq,
  groupReactionsByMessage,
  buildClubHubTaskDispatchMessage,
  groupTaskCardFollowUps,
  groupTasksBySourceSeq,
  hubTaskPermissions,
  isClubHubTaskUnassigned,
  isRemovedHubAgentMember,
  listOwnGroupAgents,
  parseTaskCardBody,
  replaceHubMentionQuery,
  resolveClubHubOfflineQueueNotice,
  taskCardFollowUpKey,
  type OwnGroupAgent,
  type ParsedTaskCardBody,
  type TaskCardFollowUp,
} from "@t3tools/client-runtime/club-hub-collab";
import {
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  type HubAgentApproval,
  type HubAgentApprovalScope,
  type HubLocalMessage,
  type HubDraftMention,
  type HubLocalRoomSummary,
  type HubRoom,
  type HubRoomMemoryRequest,
  type HubRoomSnapshot,
  readHubSkillShareCard,
} from "@t3tools/contracts";
import {
  ArrowLeftIcon,
  AtSignIcon,
  BanIcon,
  BotIcon,
  ImageIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  ListChecksIcon,
  PackageCheckIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  QuoteIcon,
  RotateCcwIcon,
  SmilePlusIcon,
  UserPlusIcon,
  UsersIcon,
  BellOffIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  CLUB_UNREAD_MENTION_LABEL,
  clubRoomComposerPlaceholder,
  clubNameMatcher,
  clubRoomSupportsMentions,
  rebaseHubDraftMentions,
  removeHubDraftMention,
  resolveComposerMentions,
} from "@t3tools/client-runtime/club-hub-mentions";
import {
  CLUB_TASK_ACTION_LABELS,
  clubTaskAbandonPrompt,
} from "@t3tools/client-runtime/club-task-labels";
import {
  canViewTaskAgentFullSession,
  resolveClubHubTaskOpenTarget,
} from "@t3tools/client-runtime/club-task-presentation";
import { createPortal } from "react-dom";
import { T, Var, msg, useGT } from "gt-react";

import ChatMarkdown from "../components/ChatMarkdown";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../components/ComposerPromptEditorTiptap";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../components/composerContextPresentation";
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
  ComposerFilePreviewDialog,
} from "../components/chat/ComposerAttachmentStrip";
import { ExpandedImageDialog } from "../components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import { ComposerImageThumbnail } from "../components/chat/ComposerImageThumbnail";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useMediaQuery } from "../hooks/useMediaQuery";
import {
  canAutoFocusComposer,
  shouldEnableRoomComposerAutoFocus,
} from "../components/chat/composerAutoFocus.logic";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { useTheme } from "../hooks/useTheme";
import { buildThreadRouteParams } from "../threadRoutes";
import { composerListEditForKey } from "../components/chat/composerCommandKey";
import { MessageForwardButton } from "../components/chat/MessageForwardButton";
import { MESSAGE_HEADING_LEVEL } from "../components/chat/TimelineRowParts";
import { ScrollToEndButton, type TimelineJumpPill } from "../components/chat/TimelineOverlays";
import type { TimelineViewport } from "../components/chat/timelineViewport";
import {
  collectHubRoomUnreadJumpTargets,
  measureRectViewportPosition,
} from "@t3tools/client-runtime/unread-jump";
import { useUnreadJumpPills } from "../components/chat/useUnreadJumpPills";
import { TIMELINE_MAINTAIN_SCROLL_AT_END } from "../components/chat/timelineScrollAnchoring";
import { useTimelineFollow } from "../components/chat/useTimelineFollow";
import { useTimelineListPosition } from "../components/chat/useTimelineListPosition";
import { composerSubmissionIntentForKey, detectComposerTrigger } from "../composer-logic";
import {
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../composerDraftStore";
import { useClientSettings } from "../hooks/useSettings";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  clubHubAgentMarkdownRemarkPlugins,
  clubHubUserMarkdownRemarkPlugins,
} from "./clubHubMarkdown";

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { animateSidebarLayoutChanges } from "../components/Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "../components/sidebar/SidebarThreadRow";
import { startsClubTimeCluster } from "@t3tools/shared/clubDisplayTime";
import { truncateMiddleText } from "@t3tools/shared/middleTruncate";
import { ClubChatTimeDivider } from "../components/RelativeTime";
import {
  ComposerBody,
  ComposerFooter,
  ComposerForm,
  ComposerInputFrame,
  ComposerQuestionDock,
} from "../components/chat/ChatComposerPresentation";
import { ChatComposerFrame } from "../components/chat/ChatConversationLayout";
import { SendArrow } from "../components/chat/ComposerPrimaryActions";
import {
  ComposerUsageDrawer,
  ComposerUsageTrigger,
  useComposerUsageDrawer,
} from "../components/usage/ComposerUsageButton";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { formatClubPlainMessagePreview } from "./clubSidebarMode";
import { ClubTaskBadge } from "./ClubTaskBadge";
import { ClubHubTaskCard, openClubHubTask } from "./ClubTaskList";
import {
  clubTaskFeedbackAt,
  compareClubTaskRowsDesc,
  indexClubHubPrimaryThreads,
  resolveClubHubTaskActivityTimestamp,
} from "./clubTaskState";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { randomUUID } from "../lib/utils";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { readQuietThreadShells, readServerConfigs, useQuietThreadShells } from "../state/entities";
import { useDebouncedValue } from "../state/queries";
import { ClubAvatar } from "./ClubAvatar";
import { ClubBubbleActionAnchor } from "./ClubBubbleActionAnchor";
import { ClubAgentDmOwnerTag, ClubHubRoomAvatar, ClubInboxRowContent } from "./ClubInboxRow";
import { ClubLocalRuntimeApprovalItem } from "./ClubApprovalCard";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { ClubAgentReply, ClubRecipients } from "./ClubCollaboration";
import { ClubLearnRequestCard } from "./ClubLearnRequestCard";
import { resolveComposerMenuActiveItemId } from "../components/chat/composerMenuHighlight";
import {
  CLUB_QUICK_REACTIONS,
  type ClubGroupTaskFilterSegment,
  filterClubGroupTasks,
  splitTextWithLinks,
} from "./clubGroupConversation.logic";
import { ClubRoomMessageAttachments } from "./ClubRoomAttachments";
import { ClubHubDeliverablesPanel } from "./ClubHubDeliverablesPanel";
import { ClubTaskTitleContent, resolveHubClubTaskHeaderPresentation } from "./clubTaskHeader";
import { ClubTaskWatchersPopover } from "./ClubTaskWatchersPopover";
import { ClubHubLiveHtml } from "./ClubHubLiveHtml";
import { ClubHubReplyExtras } from "./ClubHubReplyExtras";
import { ClubSkillShareCard } from "./ClubSkillShareCard";
import {
  RoomComposerSpeech,
  RoomComposerSpeechControls,
  RoomComposerSpeechPreview,
} from "./RoomComposerSpeech";
import {
  addClubHubMember,
  completeClubHubTask,
  decideClubHubApproval,
  readClubHubApprovals,
  readClubHubRooms,
  revokeClubHubTaskGrant,
  useClubHubApprovals,
  hubMessageText,
  listClubHubRoomMemoryRequests,
  loadOlderClubHubMessages,
  markClubHubRoomRead,
  searchClubHubAgents,
  searchClubHubUsers,
  sendClubHubMessage,
  enqueueClubHubAttachmentMessage,
  retryClubHubMessage,
  discardClubHubMessage,
  setClubHubTaskStatus,
  takeoverClubHubTask,
  toggleClubHubReaction,
  useClubHubOffline,
  useClubHubRoomHasActiveStreams,
  useClubHubRoomLastReadSeq,
  useClubHubRoomScope,
  useClubHubRoomSnapshot,
  useClubHubStream,
  useClubHubStreamRows,
  useClubHubRoomSyncRevision,
  useClubHubRooms,
  useClubHubState,
  setClubHubOutreachBlocked,
  setClubHubRoomPrefs,
} from "./clubHubStore";
import { ClubAgentDmEndedNotice, ClubAgentDmStatusBar } from "./ClubOutreach";
import { findOriginLocalGroupThread } from "./clubLocalGroup.logic";
import { HiddenThreadContext } from "../components/chat/backgroundThread";
import { useSidebar } from "../components/ui/sidebar";
import { useOpenChangeRequestLink } from "../lib/openPullRequestLink";
import { readLocalApi } from "../localApi";
import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { applyClubTaskFinishExit, useClubWorkspaceLayout } from "./ClubWorkspaceLayout";

type MentionCandidate = {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly online?: boolean;
  readonly ownerUserId?: string;
};

function computeGroupMessageTimeDividers(
  messages: ReadonlyArray<{ readonly createdAt: string }>,
): boolean[] {
  let previousMessageMs: number | undefined;
  const flags: boolean[] = [];
  for (const message of messages) {
    const messageMs = Date.parse(message.createdAt);
    const show = Number.isFinite(messageMs) && startsClubTimeCluster(messageMs, previousMessageMs);
    if (Number.isFinite(messageMs)) {
      previousMessageMs = messageMs;
    }
    flags.push(show);
  }
  return flags;
}

type RoomStream = ReturnType<typeof useClubHubStreamRows>[number];

const RoomStreamRow = memo(function RoomStreamRow({
  roomId,
  runId,
  actorByKey,
  isTaskRoom,
  onOpenProcess,
}: {
  roomId: string;
  runId: string;
  actorByKey: ReadonlyMap<string, { readonly name: string; readonly avatarUrl: string | null }>;
  isTaskRoom: boolean;
  onOpenProcess?: (() => void) | undefined;
}) {
  const gt = useGT();
  const stream = useClubHubStream(roomId, runId, !isTaskRoom);
  if (!stream) return null;
  const agent = actorByKey.get(`agent:${stream.agentId}`);
  const agentName = agent?.name ?? stream.agentId;
  const avatar = (
    <ClubAvatar
      avatarId={stream.agentId}
      name={agentName}
      avatarUrl={agent?.avatarUrl ?? null}
      size={22}
    />
  );
  if (isTaskRoom || !stream.text.trim()) {
    return (
      <article
        data-club-hub-stream={stream.runId}
        data-club-hub-stream-waiting=""
        className="flex items-center gap-2 px-1 py-0.5 text-xs text-muted-foreground"
      >
        {onOpenProcess ? (
          <button
            type="button"
            aria-label={gt("View {name}’s work process", { name: agentName })}
            className="shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-ring"
            onClick={onOpenProcess}
          >
            {avatar}
          </button>
        ) : (
          avatar
        )}
        <span className="font-medium text-foreground/85">{agentName}</span>
        <span aria-hidden>·</span>
        <span>
          {stream.status ??
            (isTaskRoom
              ? gt("Running…", { $context: "task room stream status" })
              : gt("Replying…"))}
        </span>
        {onOpenProcess ? (
          <Button
            type="button"
            size="xs-pill"
            variant="surface"
            data-club-open-session=""
            onClick={onOpenProcess}
          >
            <T>View process</T>
          </Button>
        ) : null}
      </article>
    );
  }
  return (
    <article data-club-hub-stream={stream.runId} className="max-w-[min(88%,42rem)]">
      <ClubAgentReply
        agent={{
          name: agentName,
          ...(agent?.avatarUrl ? { avatarUrl: agent.avatarUrl } : {}),
        }}
        onOpenProcess={onOpenProcess}
        meta={
          <span className="inline-flex items-center gap-2 text-xs font-normal text-muted-foreground">
            <span>{stream.status ?? gt("Replying…")}</span>
          </span>
        }
      >
        <ChatMarkdown text={stream.text} cwd={undefined} isStreaming />
      </ClubAgentReply>
    </article>
  );
});

const NO_COMPOSER_SKILLS: ReadonlyArray<never> = [];
const clubHubRoomDraftId = (roomId: string) => DraftId.make(`club-hub-room:${roomId}`);

function RoomComposer({
  roomId,
  roomKind,
  roomTitle,
  visible,
  hidden = false,
  inSidePanel = false,
  members,
  currentUserId,
  activeReplyTo,
  onClearReplyTo,
  onRestoreReplyTo,
  onScrollToMessageSeq,
  onMessageSent,
  error,
  onError,
  editorRef,
  resolveSenderName,
  extraMentionAgents = [],
}: {
  roomId: string;
  roomKind: HubRoom["kind"];
  roomTitle?: string | null | undefined;
  visible: boolean;
  hidden?: boolean;
  inSidePanel?: boolean;
  members: HubRoomSnapshot["members"];
  extraMentionAgents?: readonly MentionCandidate[];
  currentUserId: string | null;
  activeReplyTo: HubLocalMessage | null;
  onClearReplyTo: () => void;
  onRestoreReplyTo: (message: HubLocalMessage) => void;
  onScrollToMessageSeq: (seq: number) => void;
  onMessageSent: () => void;
  error: string;
  onError: (message: string) => void;
  editorRef: RefObject<ComposerPromptEditorHandle | null>;
  resolveSenderName: (message: HubLocalMessage) => string;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const draftId = clubHubRoomDraftId(roomId);
  const draft = useComposerThreadDraft(draftId);
  const text = draft.prompt;
  const files = draft.files;
  const selectedMentions = draft.hubMentions ?? [];
  const [cursor, setCursor] = useState(text.length);
  const enqueueInProgress = useRef(false);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const { resolvedTheme } = useTheme();
  // 与私聊输入框一致：图片显示缩略图，其余文件列在缩略图下方。
  const isImageDraft = (
    file: (typeof files)[number],
  ): file is (typeof files)[number] & { file: File } =>
    file.file !== null && file.mimeType.startsWith("image/");
  const imageFiles = files.filter(isImageDraft);
  const otherFiles = files.filter((file) => !isImageDraft(file));
  const previewFile = files.find((file) => file.id === previewFileId) ?? null;
  const removeFile = (fileId: string) =>
    useComposerDraftStore.getState().removeFile(draftId, fileId);

  const formRef = useRef<HTMLFormElement | null>(null);
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const isMobileViewport = useMediaQuery("max-sm");
  const focusComposerOnOpen = useEffectEvent(() => {
    if (
      !shouldEnableRoomComposerAutoFocus({
        visible,
        hidden,
        isCoarsePointer,
        isMobileViewport,
      })
    ) {
      return;
    }
    if (!canAutoFocusComposer(formRef.current)) return;
    editorRef.current?.focusAtEnd();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 桌面端打开或切换房间/任务后自动聚焦输入框末尾。
  useEffect(() => {
    if (!roomId || !visible || isCoarsePointer || isMobileViewport) return;
    focusComposerOnOpen();
  }, [isCoarsePointer, isMobileViewport, roomId, visible]);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const supportsMentions = clubRoomSupportsMentions(roomKind);
  const hasContent = text.trim().length > 0 || files.length > 0;
  const selectedAgents = supportsMentions
    ? [
        ...new Set(
          selectedMentions
            .filter(({ actorKind }) => actorKind === "agent")
            .map(({ actorId }) => actorId),
        ),
      ]
    : [];
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  // 配额抽屉展示本机已连接环境（即自己 Agent 的运行时）的额度，便于在群里派活前判断谁还有额度；真人私聊无 Agent 派活不显示。
  const usageDrawer = useComposerUsageDrawer();
  const showUsageTrigger =
    roomKind !== "dm_human" && roomKind !== "dm_agent" && usageDrawer.enabled;

  const [dismissedMentionRangeStart, setDismissedMentionRangeStart] = useState<number | null>(null);
  const [highlightedMention, setHighlightedMention] = useState<{
    readonly itemId: string | null;
    readonly searchKey: string | null;
  }>({ itemId: null, searchKey: null });
  const [dismissedTaskRangeStart, setDismissedTaskRangeStart] = useState<number | null>(null);
  const [activeTaskIndex, setActiveTaskIndex] = useState(0);
  const rawMentionTrigger = supportsMentions ? activeHubMentionQuery(text, cursor) : null;
  const mentionTrigger =
    rawMentionTrigger && dismissedMentionRangeStart !== rawMentionTrigger.start
      ? rawMentionTrigger
      : null;
  const mentionSearchKey = mentionTrigger
    ? `${mentionTrigger.start}:${mentionTrigger.query.trim().toLowerCase()}`
    : null;
  const rawHashTrigger = mentionTrigger ? null : detectComposerTrigger(text, cursor);
  const taskTrigger =
    rawHashTrigger?.kind === "pull-request" &&
    primaryEnvironmentId !== null &&
    dismissedTaskRangeStart !== rawHashTrigger.rangeStart
      ? rawHashTrigger
      : null;
  const taskCandidates: ReadonlyArray<ComposerClubTaskItem> =
    taskTrigger && primaryEnvironmentId !== null
      ? (() => {
          const configs = readServerConfigs();
          return matchComposerClubTaskItems(
            {
              localThreads: readQuietThreadShells(),
              hubRooms: readClubHubRooms(),
              currentEnvironmentId: primaryEnvironmentId,
              currentUserId,
              ownedAgentIds: collectOwnedClubAgentIds(configs, new Set(configs.keys())),
              pendingApprovals: readClubHubApprovals(),
              excludeRoomId: roomId,
              query: taskTrigger.query,
              limit: 8,
            },
            resolveMessage,
          );
        })()
      : [];
  const boundedTaskIndex =
    taskCandidates.length > 0 ? Math.min(activeTaskIndex, taskCandidates.length - 1) : 0;
  const insertTaskReference = (item: ComposerClubTaskItem) => {
    if (!taskTrigger) return;
    const referenceText = item.title.includes(item.taskCode)
      ? `${item.title} `
      : `${item.taskCode} ${item.title} `;
    const nextText =
      text.slice(0, taskTrigger.rangeStart) + referenceText + text.slice(taskTrigger.rangeEnd);
    setDismissedTaskRangeStart(null);
    setActiveTaskIndex(0);
    replaceText(
      0,
      text.length,
      nextText,
      taskTrigger.rangeStart + referenceText.length,
      rebaseHubDraftMentions(text, nextText, selectedMentions),
    );
  };
  const memberCandidates: MentionCandidate[] = members
    .filter((member) => !(member.actorKind === "user" && member.actorId === currentUserId))
    .filter((member) => !isRemovedHubAgentMember(member))
    .map((member) => ({
      actorKind: member.actorKind,
      actorId: member.actorId,
      name: member.actor?.name ?? member.actorId,
      avatarUrl: member.actor?.avatarUrl ?? null,
      ...(member.actor && "status" in member.actor
        ? { online: member.actor.status === "online", ownerUserId: member.actor.ownerUserId }
        : {}),
    }));
  const ownerNames = new Map(
    members.flatMap((member) =>
      member.actorKind === "user" && member.actor
        ? [[member.actorId, member.actor.name] as const]
        : [],
    ),
  );
  const allCandidates: MentionCandidate[] = [
    ...memberCandidates,
    ...extraMentionAgents.filter(
      (agent) =>
        !memberCandidates.some(
          (member) => member.actorKind === "agent" && member.actorId === agent.actorId,
        ),
    ),
  ];
  const matchesMention = clubNameMatcher(mentionTrigger?.query ?? "");
  const mentionCandidates: MentionCandidate[] = mentionTrigger
    ? allCandidates.filter((candidate) => matchesMention(candidate.name)).slice(0, 8)
    : [];
  const mentionItems = mentionCandidates.map((candidate) => ({
    id: `${candidate.actorKind}:${candidate.actorId}`,
    candidate,
  }));
  const activeMentionItemId = resolveComposerMenuActiveItemId({
    items: mentionItems,
    highlightedItemId: highlightedMention.itemId,
    currentSearchKey: mentionSearchKey,
    highlightedSearchKey: highlightedMention.searchKey,
  });
  const activeMentionIndex =
    activeMentionItemId === null
      ? -1
      : mentionItems.findIndex((item) => item.id === activeMentionItemId);
  if (
    dismissedMentionRangeStart !== null &&
    rawMentionTrigger?.start !== dismissedMentionRangeStart
  ) {
    setDismissedMentionRangeStart(null);
  }
  if (highlightedMention.searchKey !== null && highlightedMention.searchKey !== mentionSearchKey) {
    setHighlightedMention({ itemId: null, searchKey: null });
  }
  const scrollMentionOptionIntoView = (node: HTMLButtonElement | null) => {
    node?.scrollIntoView({ block: "nearest" });
  };

  const replaceText = (
    start: number,
    end: number,
    replacement: string,
    nextCursor?: number,
    mentions?: readonly HubDraftMention[],
  ) => {
    const nextText = text.slice(0, start) + replacement + text.slice(end);
    const caret = nextCursor ?? start + replacement.length;
    useComposerDraftStore.getState().setPrompt(draftId, nextText, mentions);
    setCursor(caret);
    window.requestAnimationFrame(() => editorRef.current?.focusAt(caret));
  };

  const toggleMentionTrigger = () => {
    if (rawMentionTrigger && dismissedMentionRangeStart === rawMentionTrigger.start) {
      setDismissedMentionRangeStart(null);
      window.requestAnimationFrame(() => editorRef.current?.focusAt(cursor));
      return;
    }
    if (mentionTrigger && mentionTrigger.query.length === 0) {
      replaceText(mentionTrigger.start, cursor, "");
      return;
    }
    const pos = editorRef.current?.readSelectionRange().start ?? cursor;
    const before = text.slice(0, pos);
    const needsSpace = before.length > 0 && !/[\s\p{P}]$/u.test(before);
    replaceText(pos, pos, needsSpace ? " @" : "@");
  };

  const insertMention = (candidate: MentionCandidate) => {
    if (!mentionTrigger) return;
    const next = replaceHubMentionQuery(text, mentionTrigger, candidate.name);
    const { actorId, actorKind, name } = candidate;
    setHighlightedMention({ itemId: null, searchKey: null });
    replaceText(0, text.length, next.text, next.cursor, [
      ...rebaseHubDraftMentions(text, next.text, selectedMentions).filter(
        ({ start }) => start !== mentionTrigger.start,
      ),
      { actorId, actorKind, name, start: mentionTrigger.start },
    ]);
  };

  const addFiles = async (incoming: File[]) => {
    if (enqueueInProgress.current || incoming.length === 0) return false;
    const picked = incoming.map((file) => ({
      id: randomUUID(),
      type: "file" as const,
      name: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      file,
    }));
    const reason = clubHubAttachmentLimitMessage([
      ...files.filter(({ file }) => file !== null),
      ...picked,
    ]);
    if (reason) {
      onError(resolveMessage(reason));
      return false;
    }
    useComposerDraftStore.getState().addFiles(draftId, picked);
    onError("");
    return true;
  };

  const removeAgent = (id: string) => {
    const next = removeHubDraftMention(text, selectedMentions, id);
    replaceText(0, text.length, next.text, Math.min(cursor, next.text.length), next.selected);
  };

  const submit = async () => {
    // 听写完成可能在本轮渲染前写入草稿，发送时实时读取存储中的最新文本与提及。
    const sendText = readComposerDraftPrompt(draftId) ?? text;
    const sendMentions = supportsMentions
      ? sendText === text
        ? selectedMentions
        : rebaseHubDraftMentions(text, sendText, selectedMentions)
      : [];
    const trimmed = sendText.trim();
    if ((!trimmed && files.length === 0) || enqueueInProgress.current) return;
    const resolvedMentions = supportsMentions
      ? resolveComposerMentions(sendText, allCandidates, sendMentions)
      : [];
    const quotedMessage = activeReplyTo;
    const replyToSeq = quotedMessage?.seq ?? undefined;
    if (files.length > 0) {
      if (files.some(({ file }) => !file)) {
        onError(gt("Re-add the attachments before sending"));
        return;
      }
      enqueueInProgress.current = true;
      onError("");
      try {
        const queuedFiles = files.map(({ id, name, mimeType, sizeBytes, file }) => ({
          id,
          name,
          mimeType,
          sizeBytes,
          file: file!,
        }));
        await enqueueClubHubAttachmentMessage({
          roomId,
          text: trimmed,
          ...(resolvedMentions.length ? { mentions: resolvedMentions } : {}),
          ...(replyToSeq === undefined ? {} : { replyToSeq }),
          files: queuedFiles,
        });
        const store = useComposerDraftStore.getState();
        for (const { id } of queuedFiles) store.removeFile(draftId, id);
        if (readComposerDraftPrompt(draftId) === sendText) store.setPrompt(draftId, "");
        setCursor(0);
        setDismissedMentionRangeStart(null);
        setHighlightedMention({ itemId: null, searchKey: null });
        onClearReplyTo();
        onMessageSent();
      } catch (reason) {
        onError(reason instanceof Error ? reason.message : gt("Couldn't send the attachments"));
      } finally {
        enqueueInProgress.current = false;
      }
      return;
    }
    // 入队前失败时恢复原文和选中的人。
    useComposerDraftStore.getState().clearDraftThread(draftId);
    setCursor(0);
    setDismissedMentionRangeStart(null);
    setHighlightedMention({ itemId: null, searchKey: null });
    onClearReplyTo();
    onError("");
    try {
      await sendClubHubMessage({
        roomId,
        clientMsgId: randomUUID(),
        msgType: "text",
        body: { text: trimmed },
        ...(replyToSeq !== undefined ? { replyToSeq } : {}),
        ...(resolvedMentions.length > 0 ? { mentions: resolvedMentions } : {}),
      });
      onMessageSent();
    } catch (reason) {
      if (!readComposerDraftPrompt(draftId)) {
        useComposerDraftStore.getState().setPrompt(draftId, sendText, sendMentions);
        setCursor(sendText.length);
      }
      if (quotedMessage) onRestoreReplyTo(quotedMessage);
      onError(reason instanceof Error ? reason.message : gt("Couldn't send"));
    }
  };

  const isSubmitKey = (event: KeyboardEvent) =>
    composerSubmissionIntentForKey({
      event,
      keybindings,
      context: {},
      isSoftwareKeyboardOpen: false,
      isDraftThread: false,
      isRunning: false,
      sendShortcut,
      prompt: readComposerDraftPrompt(draftId) ?? text,
    }) !== null;

  const onCommandKeyDown = (key: string, event: KeyboardEvent, requestSubmit: () => void) => {
    if (event.isComposing || event.keyCode === 229) return false;
    if (mentionTrigger && mentionItems.length > 0) {
      const hasModifier = event.shiftKey || event.altKey || event.metaKey || event.ctrlKey;
      if ((key === "ArrowDown" || key === "ArrowUp") && !hasModifier) {
        const step = key === "ArrowDown" ? 1 : -1;
        const base = activeMentionIndex >= 0 ? activeMentionIndex : 0;
        const nextItem = mentionItems[(base + step + mentionItems.length) % mentionItems.length]!;
        setHighlightedMention({ itemId: nextItem.id, searchKey: mentionSearchKey });
        return true;
      }
      if (key === "Escape" && !event.altKey && !event.metaKey && !event.ctrlKey) {
        setDismissedMentionRangeStart(mentionTrigger.start);
        return true;
      }
      if (
        (key === "Tab" && !hasModifier) ||
        (key === "Enter" && !event.shiftKey && !event.altKey)
      ) {
        const selected = (
          activeMentionIndex >= 0 ? mentionItems[activeMentionIndex] : mentionItems[0]
        )?.candidate;
        if (selected) insertMention(selected);
        return true;
      }
    }
    if (taskTrigger && taskCandidates.length > 0) {
      if (key === "ArrowDown") {
        event.preventDefault();
        setActiveTaskIndex((boundedTaskIndex + 1) % taskCandidates.length);
        return true;
      }
      if (key === "ArrowUp") {
        event.preventDefault();
        setActiveTaskIndex((boundedTaskIndex - 1 + taskCandidates.length) % taskCandidates.length);
        return true;
      }
      if (key === "Escape") {
        event.preventDefault();
        setDismissedTaskRangeStart(taskTrigger.rangeStart);
        return true;
      }
      if (key === "Enter" && !event.shiftKey) {
        insertTaskReference(taskCandidates[boundedTaskIndex]!);
        return true;
      }
    }
    if (isSubmitKey(event)) {
      requestSubmit();
      return true;
    }
    const selection = editorRef.current?.readSelectionRange();
    const edit = selection ? composerListEditForKey(key, event, text, selection) : null;
    if (!edit) return false;
    replaceText(edit.start, edit.end, edit.replacement, edit.cursorAfter);
    return true;
  };

  if (!visible) {
    return error ? (
      <p role="alert" className="px-5 py-2 text-sm text-destructive">
        {error}
      </p>
    ) : null;
  }

  const composerAriaLabel =
    roomKind === "dm_human" || roomKind === "dm_agent"
      ? gt("Direct message")
      : roomKind === "task"
        ? gt("Task message")
        : gt("Group message");

  return (
    <RoomComposerSpeech
      environmentId={primaryEnvironmentId}
      ownerKey={draftId}
      label={roomTitle ?? null}
      presented={!hidden}
      disabled={hidden}
      focusedOnly={inSidePanel}
      persistentDraft={{
        readStoredText: () => readComposerDraftPrompt(draftId),
        commitStoredText: (nextText) =>
          useComposerDraftStore.getState().setPrompt(draftId, nextText),
        open: () => {
          if (inSidePanel) layout?.selectHubTask(roomId);
          else layout?.openGroup(roomId);
        },
      }}
      formRef={formRef}
      isSubmitKey={isSubmitKey}
      onSubmit={() => void submit()}
      readDraft={() => {
        const storedText = readComposerDraftPrompt(draftId) ?? text;
        return {
          text: storedText,
          selection: editorRef.current?.readSelectionRange() ?? {
            start: storedText.length,
            end: storedText.length,
          },
        };
      }}
      commitDraft={(nextText, selection) => {
        useComposerDraftStore.getState().setPrompt(draftId, nextText);
        setCursor(selection.start);
        window.requestAnimationFrame(() => editorRef.current?.focusAt(selection.start));
      }}
    >
      {(speech, requestSubmit) => (
        <div className="chat-composer-lane shrink-0 pt-2">
          {mentionItems.length > 0 ? (
            <div
              role="listbox"
              aria-label={gt("Members or Agents you can mention")}
              className="mx-auto mb-1.5 max-h-48 w-full max-w-(--chat-content-max-width) overflow-y-auto rounded-lg border bg-popover p-1 shadow-md"
            >
              {mentionItems.map(({ id, candidate }) => {
                const isSelected = id === activeMentionItemId;
                return (
                  <button
                    key={id}
                    ref={isSelected ? scrollMentionOptionIntoView : undefined}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent${
                      isSelected ? " bg-accent" : ""
                    }`}
                    onMouseMove={() => {
                      if (!isSelected) {
                        setHighlightedMention({ itemId: id, searchKey: mentionSearchKey });
                      }
                    }}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      insertMention(candidate);
                    }}
                  >
                    <ClubAvatar
                      avatarId={candidate.actorId}
                      name={candidate.name}
                      avatarUrl={candidate.avatarUrl}
                      size={22}
                    />
                    <span className="truncate">{candidate.name}</span>
                    {candidate.actorKind === "agent" ? (
                      <span className="ms-auto text-xs text-muted-foreground">
                        {candidate.ownerUserId === currentUserId
                          ? candidate.online
                            ? gt("Mine · Online Agent")
                            : gt("Mine · Offline Agent")
                          : candidate.ownerUserId && ownerNames.get(candidate.ownerUserId)
                            ? candidate.online
                              ? gt("{owner} · Online Agent", {
                                  owner: ownerNames.get(candidate.ownerUserId),
                                })
                              : gt("{owner} · Offline Agent", {
                                  owner: ownerNames.get(candidate.ownerUserId),
                                })
                            : candidate.online
                              ? gt("Online Agent")
                              : gt("Offline Agent")}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          {!mentionTrigger && taskCandidates.length > 0 ? (
            <div
              role="listbox"
              aria-label={gt("Following tasks you can reference")}
              className="mx-auto mb-1.5 max-h-48 w-full max-w-(--chat-content-max-width) overflow-y-auto rounded-lg border bg-popover p-1 shadow-md"
            >
              {taskCandidates.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={index === boundedTaskIndex}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent${
                    index === boundedTaskIndex ? " bg-accent" : ""
                  }`}
                  onMouseMove={() => {
                    if (activeTaskIndex !== index) setActiveTaskIndex(index);
                  }}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    insertTaskReference(item);
                  }}
                >
                  <ClubTaskBadge
                    code={item.taskCode}
                    number={item.taskNumber}
                    hub={item.taskKind === "group"}
                    size="sm"
                  />
                  <span className="min-w-0 max-w-[48%] shrink-0 truncate font-medium text-foreground">
                    {item.title}
                  </span>
                  {item.description ? (
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {item.description}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
          <ChatComposerFrame>
            <ComposerForm
              ref={formRef}
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                requestSubmit();
              }}
            >
              <ComposerQuestionDock
                before={
                  roomKind === "dm_human" || roomKind === "dm_agent" ? undefined : (
                    <ComposerUsageDrawer drawer={usageDrawer} />
                  )
                }
              />
              {error ? (
                <p role="alert" className="px-4 pt-3 text-sm text-destructive">
                  {error}
                </p>
              ) : null}
              <ComposerInputFrame>
                {activeReplyTo ? (
                  <div
                    data-club-quote-banner=""
                    className="flex items-center gap-2 border-b border-border/70 bg-muted/45 px-3.5 py-2 text-xs"
                  >
                    <QuoteIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                    <button
                      type="button"
                      className="min-w-0 flex-1 cursor-pointer truncate text-start text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => {
                        if (activeReplyTo.seq !== null) onScrollToMessageSeq(activeReplyTo.seq);
                      }}
                    >
                      <strong className="me-1.5 font-semibold text-foreground">
                        {gt("Quoting {name}", { name: resolveSenderName(activeReplyTo) })}
                      </strong>
                      {hubMessageText(activeReplyTo.body).replace(/\s+/g, " ").trim()}
                    </button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Cancel quote")}
                      onClick={onClearReplyTo}
                    >
                      <XIcon className="size-3.5" />
                    </Button>
                  </div>
                ) : null}
                <ComposerBody
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    if (event.dataTransfer.files.length === 0) return;
                    event.preventDefault();
                    void addFiles(Array.from(event.dataTransfer.files));
                  }}
                >
                  {imageFiles.length > 0 ? (
                    <div className="mb-3 flex max-w-full flex-wrap gap-2">
                      {imageFiles.map((file) => (
                        <div
                          key={file.id}
                          className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background"
                        >
                          <button
                            type="button"
                            className="h-full w-full cursor-zoom-in"
                            aria-label={gt("Preview {name}", { name: file.name })}
                            onClick={() => setPreviewFileId(file.id)}
                          >
                            <ComposerImageThumbnail
                              file={file.file}
                              alt={file.name}
                              className="h-full w-full object-cover"
                              fallback={
                                <span className="flex size-full items-center justify-center text-secondary-label">
                                  <ImageIcon aria-hidden="true" className="size-4" />
                                </span>
                              }
                            />
                          </button>
                          <span className="absolute right-1 top-1 flex">
                            <Button
                              type="button"
                              variant="media-close"
                              size="icon-xs"
                              disabled={false}
                              aria-label={gt("Remove {name}", { name: file.name })}
                              onClick={() => removeFile(file.id)}
                            >
                              <XIcon />
                            </Button>
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {otherFiles.length > 0 ? (
                    <ComposerAttachmentFileList
                      files={otherFiles}
                      resolvedTheme={resolvedTheme}
                      supportsAttachmentUploads={false}
                      maxFileAttachmentBytes={null}
                      fileStagingLimit={HUB_MESSAGE_MAX_ATTACHMENT_BYTES}
                      environmentId={null}
                      attachmentDraftTarget={draftId}
                      canOperateThread
                      onPreviewFile={setPreviewFileId}
                      onRemoveFile={removeFile}
                    />
                  ) : null}
                  {previewFile ? (
                    <ComposerFilePreviewDialog
                      file={previewFile}
                      onRemove={removeFile}
                      onPreviewFileIdChange={setPreviewFileId}
                    />
                  ) : null}
                  <ComposerPromptEditorTiptap
                    draftKey={draftId}
                    ariaLabel={composerAriaLabel}
                    value={text}
                    cursor={cursor}
                    literalText
                    contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                    skills={NO_COMPOSER_SKILLS}
                    disabled={speech?.freezesEditor === true}
                    placeholder={clubRoomComposerPlaceholder(roomKind, resolveMessage)}
                    onChange={(nextText, nextCursor) => {
                      useComposerDraftStore.getState().setPrompt(draftId, nextText);
                      setCursor(nextCursor);
                      if (
                        dismissedTaskRangeStart !== null &&
                        detectComposerTrigger(nextText, nextCursor)?.rangeStart !==
                          dismissedTaskRangeStart
                      ) {
                        setDismissedTaskRangeStart(null);
                      }
                    }}
                    onCommandKeyDown={(key, event) => onCommandKeyDown(key, event, requestSubmit)}
                    onPaste={(event) => {
                      if (event.clipboardData.files.length === 0) return;
                      event.preventDefault();
                      void addFiles(Array.from(event.clipboardData.files));
                    }}
                    editorRef={editorRef}
                  />
                </ComposerBody>
                <RoomComposerSpeechPreview speech={speech} />
                <ComposerFooter
                  leading={
                    supportsMentions ? (
                      <div className="flex min-w-0 items-center gap-1">
                        {selectedAgents.length > 0 ? (
                          <ClubRecipients
                            options={allCandidates
                              .filter(({ actorKind }) => actorKind === "agent")
                              .map(
                                ({ actorId, name, avatarUrl }) =>
                                  [actorId, { name, avatarUrl: avatarUrl ?? "" }] as const,
                              )}
                            selected={selectedAgents}
                            explicit={selectedAgents}
                            menuOpen={Boolean(mentionTrigger)}
                            mentionLabel={gt("Mention a member or Agent")}
                            scrollRecipients
                            describeRecipient={(id, name) => {
                              const owner = allCandidates.find(
                                ({ actorId }) => actorId === id,
                              )?.ownerUserId;
                              const ownerName = owner && ownerNames.get(owner);
                              return ownerName
                                ? gt("{name} ({owner})", { name, owner: ownerName })
                                : name;
                            }}
                            onTriggerMention={toggleMentionTrigger}
                            onRemove={removeAgent}
                          />
                        ) : (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost-muted"
                                  aria-label={gt("Mention a member or Agent")}
                                  aria-pressed={Boolean(mentionTrigger)}
                                  className="shrink-0"
                                  onClick={toggleMentionTrigger}
                                />
                              }
                            >
                              <AtSignIcon className="size-4" aria-hidden="true" />
                            </TooltipTrigger>
                            <TooltipPopup side="top">
                              <T>Mention a member or Agent (@)</T>
                            </TooltipPopup>
                          </Tooltip>
                        )}
                        <ComposerAttachButton
                          addComposerAttachments={addFiles}
                          focusComposer={() => editorRef.current?.focus()}
                        />
                      </div>
                    ) : (
                      <ComposerAttachButton
                        addComposerAttachments={addFiles}
                        focusComposer={() => editorRef.current?.focus()}
                      />
                    )
                  }
                >
                  <RoomComposerSpeechControls
                    speech={speech}
                    disabled={false}
                    usageTriggerShown={showUsageTrigger}
                  />
                  {showUsageTrigger && (speech === null || speech.state.phase === "idle") ? (
                    <ComposerUsageTrigger drawer={usageDrawer} />
                  ) : null}
                  <button
                    type="submit"
                    data-slot="composer-primary-action"
                    aria-label={gt("Send")}
                    disabled={!hasContent && speech?.blocksSubmission !== true}
                    className="relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-message-action text-message-action-foreground transition-[background-color,transform] duration-150 enabled:cursor-pointer hover:bg-message-action-hover active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:bg-foreground/12 disabled:text-muted-foreground sm:h-8 sm:w-8 [&_svg]:pointer-events-none"
                  >
                    <SendArrow />
                  </button>
                </ComposerFooter>
              </ComposerInputFrame>
            </ComposerForm>
          </ChatComposerFrame>
        </div>
      )}
    </RoomComposerSpeech>
  );
}

type GroupTimelineRow =
  | {
      readonly kind: "message";
      readonly id: string;
      readonly message: HubLocalMessage;
      readonly showDivider: boolean;
    }
  | { readonly kind: "stream"; readonly id: string; readonly stream: RoomStream };

// Prepending older history keeps the rows being read in place.
const GROUP_TIMELINE_KEEP_VISIBLE_CONTENT = { data: true, size: true };

/** 审批条默认展开的条数，更多请求折叠为「还有 N 条」。 */
const APPROVAL_DOCK_COLLAPSED_COUNT = 2;

function RoomMessages({
  roomId,
  roomTitle,
  inSidePanel = false,
  snapshot,
  currentUserId,
  canCompose,
}: {
  roomId: string;
  roomTitle?: string | undefined;
  inSidePanel?: boolean;
  snapshot: HubRoomSnapshot;
  currentUserId: string | null;
  canCompose: boolean;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const resolveRoomText = useMessages();
  const hubUrl = useClubHubState().url;
  // Reply pages carry an expiry; checked against when the room opened, not every render.
  const [openedAt] = useState(() => Date.now());
  const navigate = useNavigate();
  const openChangeRequestLink = useOpenChangeRequestLink();
  const approvalTaskIds = approvalTaskRoomIds(snapshot.approvals);
  const referencedTaskIds = [...approvalTaskIds];
  const recapCards: Array<{ readonly taskRoomId: string | null }> = [];
  for (const message of snapshot.messages) {
    if (message.msgType !== "task_card") continue;
    const taskRoomId = parseTaskCardBody(message.body)?.taskRoomId ?? null;
    recapCards.push({ taskRoomId });
    if (taskRoomId) referencedTaskIds.push(taskRoomId);
  }
  const roomScope = useClubHubRoomScope(roomId, referencedTaskIds.toSorted());
  const { environments, presentationById } = useEnvironments();
  const readableEnvironments = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const threadShells = useQuietThreadShells();
  const localThreads = threadShells.filter(
    (thread) =>
      readableEnvironments.has(thread.environmentId) &&
      presentationById.get(thread.environmentId)?.connection.phase === "connected",
  );
  const [replyTo, setReplyTo] = useState<HubLocalMessage | null>(null);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [history, setHistory] = useState<{
    loading: boolean;
    error: string | null;
    targetSeq: number | null;
  }>({ loading: false, error: null, targetSeq: null });
  const [error, setError] = useState("");
  const { copyToClipboard } = useCopyToClipboard();
  const [openReactionSeq, setOpenReactionSeq] = useState<number | null>(null);
  const [openClaimSeq, setOpenClaimSeq] = useState<number | null>(null);
  const [claimingSeq, setClaimingSeq] = useState<number | null>(null);
  const [openFollowUpKey, setOpenFollowUpKey] = useState<string | null>(null);
  const [claimingFollowUpKey, setClaimingFollowUpKey] = useState<string | null>(null);
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);
  const [approvalDockExpanded, setApprovalDockExpanded] = useState(false);
  const [ownAgentCandidates, setOwnAgentCandidates] = useState<readonly MentionCandidate[]>([]);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<{
    readonly roomId: string;
    readonly seq: number;
  } | null>(null);
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const legendListRef = useRef<LegendListRef | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const scrollRequestRef = useRef(0);
  const activeRoomRef = useRef(roomId);

  const activeReplyTo = replyTo && replyTo.roomId === roomId ? replyTo : null;
  const isGroupRoom = snapshot.room.kind === "group";
  const isTaskRoom = snapshot.room.kind === "task";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 任务房内拉取当前用户自己的 Agent，供 @ 拉入任务同权协作。
  useEffect(() => {
    if (!isTaskRoom || !canCompose) return;
    let cancelled = false;
    void searchClubHubAgents({ owner: "me", limit: 24 })
      .then((agents) => {
        if (cancelled) return;
        setOwnAgentCandidates(
          agents.map((agent) => ({
            actorKind: "agent" as const,
            actorId: agent.id,
            name: agent.name,
            avatarUrl: agent.avatarUrl,
            online: agent.status === "online",
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [canCompose, isTaskRoom]);

  const actorByKey = new Map<
    string,
    { readonly name: string; readonly avatarUrl: string | null; readonly ownerUserId?: string }
  >([
    ...(snapshot.actors?.users ?? []).map(
      (user) => [`user:${user.id}`, { name: user.name, avatarUrl: user.avatarUrl }] as const,
    ),
    ...(snapshot.actors?.agents ?? []).map(
      (agent) =>
        [
          `agent:${agent.id}`,
          { name: agent.name, avatarUrl: agent.avatarUrl, ownerUserId: agent.ownerUserId },
        ] as const,
    ),
    ...snapshot.members.map(
      (member) =>
        [
          `${member.actorKind}:${member.actorId}`,
          {
            name: member.actor?.name ?? member.actorId,
            avatarUrl: member.actor?.avatarUrl ?? null,
            ...(member.actor && "ownerUserId" in member.actor
              ? { ownerUserId: member.actor.ownerUserId }
              : {}),
          },
        ] as const,
    ),
  ]);

  const resolveActorInfo = (actorKind: "user" | "agent", actorId: string) => {
    const known = actorByKey.get(`${actorKind}:${actorId}`);
    if (actorKind === "user" && currentUserId !== null && actorId === currentUserId) {
      return {
        name: gt("Me", { $context: "the current user, shown as a sender name" }),
        avatarUrl: known?.avatarUrl ?? null,
      };
    }
    return { name: known?.name ?? actorId, avatarUrl: known?.avatarUrl ?? null };
  };

  const resolveActorName = (actorKind: "user" | "agent", actorId: string) =>
    resolveActorInfo(actorKind, actorId).name;

  const roomMentionNames = [...new Set(Array.from(actorByKey.values(), (actor) => actor.name))];
  const userMarkdownRemarkPlugins = clubHubUserMarkdownRemarkPlugins(roomMentionNames);
  const agentMarkdownRemarkPlugins = clubHubAgentMarkdownRemarkPlugins(roomMentionNames);

  const myGroupAgents = isGroupRoom ? listOwnGroupAgents(snapshot.members, currentUserId) : [];
  const reactionsBySeq = groupReactionsByMessage(
    snapshot.reactions,
    currentUserId,
    resolveActorInfo,
  );
  const hasMemoryRequests = isGroupRoom || isTaskRoom;
  const hasApprovals = isGroupRoom || isTaskRoom || snapshot.room.kind === "dm_agent";
  const memorySyncRevision = useClubHubRoomSyncRevision(roomId);
  const memoryFetchKey = hasMemoryRequests ? `${roomId}:${memorySyncRevision}` : "";
  const [memoryRequestsState, setMemoryRequestsState] = useState<{
    readonly roomId: string;
    readonly items: readonly HubRoomMemoryRequest[];
  }>({ roomId: "", items: [] });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 群聊或群任务收到 memory.request.updated 同步事件时刷新项目 Notebook 确认卡。
  useEffect(() => {
    if (!memoryFetchKey) return;
    let active = true;
    void listClubHubRoomMemoryRequests(roomId)
      .then((list) => {
        if (active) setMemoryRequestsState({ roomId, items: list });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [memoryFetchKey, roomId]);
  const memoryRequests =
    hasMemoryRequests && memoryRequestsState.roomId === roomId ? memoryRequestsState.items : [];
  const setMemoryRequests = (
    updater: (prev: readonly HubRoomMemoryRequest[]) => readonly HubRoomMemoryRequest[],
  ) => {
    setMemoryRequestsState((prev) => ({
      roomId,
      items: updater(prev.roomId === roomId ? prev.items : []),
    }));
  };
  const memoryRequestsBySeq = new Map<number, HubRoomMemoryRequest[]>();
  for (const request of memoryRequests) {
    const existing = memoryRequestsBySeq.get(request.sourceSeq);
    if (existing) existing.push(request);
    else memoryRequestsBySeq.set(request.sourceSeq, [request]);
  }
  const approvalsBySeq = hasApprovals
    ? groupApprovalsByRequestSeq(snapshot.approvals)
    : new Map<number, readonly HubAgentApproval[]>();
  const pendingOwnerApprovals = hasApprovals
    ? listPendingOwnerApprovals(snapshot.approvals, currentUserId)
    : [];
  // 群聊/任务室映射的本机线程默认不在侧栏露出；Owner 在当前会话底部直接内联处理运行时权限审批，
  // 主群内同时透出未在右侧展开的子任务待批，避免停在主群看不到。
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const localRuntimePendingByRoomId = collectClubLocalRuntimePendingApprovals(
    localThreads,
    undefined,
    ownedRuntimeFilter,
  ).pendingCountByRoomId;
  const openLocalTaskThread = layout?.selectedTaskRef
    ? localThreads.find(
        (thread) =>
          thread.environmentId === layout.selectedTaskRef?.environmentId &&
          thread.id === layout.selectedTaskRef?.threadId,
      )
    : undefined;
  const openLocalTaskRoomId = openLocalTaskThread
    ? extractClubHubTaskRoomId(openLocalTaskThread)
    : null;
  const childTaskRoomIds = isGroupRoom
    ? new Set(
        roomScope.rooms.flatMap((room) =>
          room.parentRoomId === roomId &&
          room.id !== layout?.selectedHubTaskId &&
          room.id !== openLocalTaskRoomId
            ? [room.id]
            : [],
        ),
      )
    : undefined;
  const pendingLocalRuntimeEntries = selectClubRoomPendingLocalRuntimeThreads({
    roomId,
    localThreads,
    childTaskRoomIds,
    ...ownedRuntimeFilter,
  });
  const openLocalRuntimeThread = (thread: (typeof localThreads)[number]) => {
    const targetRef = scopeThreadRef(thread.environmentId, thread.id);
    if (layout) {
      layout.pushTask(targetRef);
    } else {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetRef),
      });
    }
  };
  const openAgentProcess = (agentId: string) => {
    if (
      (!isGroupRoom && !isTaskRoom) ||
      !canViewTaskAgentFullSession({
        agentOwnerUserId: actorByKey.get(`agent:${agentId}`)?.ownerUserId,
        viewerUserId: currentUserId,
      })
    )
      return undefined;
    const thread = resolveClubHubAgentThread(roomId, agentId, localThreads);
    return thread ? () => openLocalRuntimeThread(thread) : undefined;
  };
  const tasksBySourceSeq = isGroupRoom
    ? groupTasksBySourceSeq(roomScope.rooms, roomId)
    : new Map<number, readonly HubLocalRoomSummary[]>();
  // 已出回告卡的已完成任务由卡片承担入口，来源消息下不再重复挂分支行。
  const recappedTaskIds = isGroupRoom
    ? recappedTaskRoomIds(recapCards, roomScope.rooms)
    : new Set<string>();
  const followUpsByKey = isGroupRoom
    ? groupTaskCardFollowUps(snapshot.messages, tasksBySourceSeq, currentUserId)
    : new Map<string, TaskCardFollowUp>();
  const roomsById = new Map(roomScope.rooms.map((room) => [room.id, room]));
  const parentRoomOwnerUserId = isTaskRoom
    ? (roomsById.get(snapshot.room.parentRoomId ?? "")?.ownerUserId ?? snapshot.room.ownerUserId)
    : snapshot.room.ownerUserId;

  const messageBySeq = new Map<number, HubLocalMessage>(
    snapshot.messages.flatMap((message) =>
      message.seq !== null ? [[message.seq, message] as const] : [],
    ),
  );

  const streams = useClubHubStreamRows(roomId);
  const dividerFlags = computeGroupMessageTimeDividers(snapshot.messages);
  const rows: GroupTimelineRow[] = [
    ...snapshot.messages.map((message, index) => ({
      kind: "message" as const,
      id: `message:${message.id}`,
      message,
      showDivider: dividerFlags[index] === true,
    })),
    ...streams.map((stream) => ({
      kind: "stream" as const,
      id: `stream:${stream.runId}`,
      stream,
    })),
  ];
  const timelineKey = `hub:${roomId}`;
  const roomLastReadSeq = useClubHubRoomLastReadSeq(roomId);
  const [timelineViewport, setTimelineViewport] = useState<HTMLElement | null>(null);
  const [entryReadSeqState, setEntryReadSeqState] = useState<{
    readonly roomId: string;
    readonly seq: number | null;
  }>(() => ({ roomId, seq: roomLastReadSeq }));
  if (
    entryReadSeqState.roomId !== roomId ||
    (entryReadSeqState.seq === null && roomLastReadSeq !== null)
  ) {
    setEntryReadSeqState({ roomId, seq: roomLastReadSeq });
  }
  const entryReadSeq =
    entryReadSeqState.roomId === roomId ? entryReadSeqState.seq : roomLastReadSeq;
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: 0,
    routeThreadKey: timelineKey,
    activeThreadKey: timelineKey,
  });
  const attachGroupTimelineViewport = (viewport: TimelineViewport) => {
    setTimelineViewport(viewport.scrollNode);
    const detach = follow.attachTimelineViewport(viewport);
    return () => {
      setTimelineViewport((current) => (current === viewport.scrollNode ? null : current));
      detach?.();
    };
  };
  const {
    setList: setTimelineList,
    onScroll: onTimelineScroll,
    navigate: navigateTimeline,
    initialScrollAtEnd,
    restoringReadingPosition,
  } = useTimelineListPosition({
    listRef: legendListRef,
    identity: timelineKey,
    rows,
    liveFollowEnabled: follow.timelineLiveFollowEnabled,
    onIsAtEndChange: follow.onIsAtEndChangeStable,
    onViewportAttach: attachGroupTimelineViewport,
  });
  /** Centers a loaded message through the list, so off-screen rows still land. */
  const revealMessageSeq = (seq: number) => {
    const index = rows.findIndex((row) => row.kind === "message" && row.message.seq === seq);
    const list = legendListRef.current;
    if (index < 0 || !list) return false;
    navigateTimeline();
    void list.scrollToIndex({
      index,
      animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      viewPosition: 0.5,
    });
    return true;
  };

  const resolveSenderName = (message: HubLocalMessage) => {
    if (message.senderKind === "system") {
      return gt("System", { $context: "sender name of system messages" });
    }
    if (
      message.senderKind === "user" &&
      currentUserId !== null &&
      message.senderId === currentUserId
    ) {
      return gt("Me", { $context: "the current user, shown as a sender name" });
    }
    return actorByKey.get(`${message.senderKind}:${message.senderId}`)?.name ?? message.senderId;
  };

  const oldestCommittedSeq = snapshot.messages.find((message) => message.seq !== null)?.seq ?? null;

  const applyHighlight = (seq: number) => {
    setHighlightedSeq(seq);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedSeq(null), 1600);
  };

  const loadHistory = async (
    load: (isCurrent: () => boolean) => Promise<unknown>,
    targetSeq: number | null = null,
  ) => {
    const requestId = ++scrollRequestRef.current;
    const isCurrent = () =>
      scrollRequestRef.current === requestId && activeRoomRef.current === roomId;
    setHistory({ loading: true, error: null, targetSeq });
    try {
      await load(isCurrent);
      if (isCurrent()) setHistory({ loading: false, error: null, targetSeq: null });
    } catch (reason) {
      if (!isCurrent()) return;
      setHistory({
        loading: false,
        error: reason instanceof Error ? reason.message : gt("Couldn't load earlier messages"),
        targetSeq,
      });
    }
  };

  const canLoadEarlier = snapshot.hasMore && oldestCommittedSeq !== null;
  const canLoadTarget = (seq: number) => canLoadEarlier && seq < oldestCommittedSeq;
  const historyTargetSeq = history.targetSeq;

  const scrollToMessageSeq = async (seq: number) => {
    setPendingScrollTarget(null);
    if (revealMessageSeq(seq)) {
      scrollRequestRef.current += 1;
      setHistory({ loading: false, error: null, targetSeq: null });
      applyHighlight(seq);
      return;
    }
    if (!canLoadTarget(seq)) {
      if (history.targetSeq !== null) {
        setHistory({ loading: false, error: null, targetSeq: null });
      }
      toastManager.add({ type: "info", title: gt("Message not found") });
      return;
    }
    await loadHistory(async (isCurrent) => {
      const found = await loadOlderMessagesUntilSeq({
        targetSeq: seq,
        oldestLoadedSeq: oldestCommittedSeq,
        hasMore: snapshot.hasMore,
        isCancelled: () => !isCurrent(),
        loadPage: (beforeSeq) => loadOlderClubHubMessages(roomId, beforeSeq),
      });
      if (!isCurrent()) return;
      if (!found) {
        toastManager.add({ type: "info", title: gt("Message not found") });
        return;
      }
      setPendingScrollTarget({ roomId, seq });
    }, seq);
  };

  const quoteMessage = (message: HubLocalMessage) => {
    if (message.seq === null) return;
    setReplyTo(message);
    queueMicrotask(() => editorRef.current?.focus());
  };

  const hasPendingScrollMessage =
    pendingScrollTarget !== null &&
    pendingScrollTarget.roomId === roomId &&
    snapshot.messages.some((message) => message.seq === pendingScrollTarget.seq);
  const flushPendingScroll = useEffectEvent((seq: number) => {
    if (!revealMessageSeq(seq)) return;
    applyHighlight(seq);
    setPendingScrollTarget(null);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 补载更早消息并提交 DOM 后，滚动并高亮目标消息。
  useEffect(() => {
    if (!pendingScrollTarget || pendingScrollTarget.roomId !== roomId || !hasPendingScrollMessage) {
      return;
    }
    // The list lays the loaded rows out first; the next frame can scroll to them.
    const seq = pendingScrollTarget.seq;
    const frame = window.requestAnimationFrame(() => flushPendingScroll(seq));
    return () => window.cancelAnimationFrame(frame);
  }, [hasPendingScrollMessage, pendingScrollTarget, roomId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 卸载或切换房间时取消进行中的补载定位并清理引用跳转高亮计时器。
  useEffect(() => {
    activeRoomRef.current = roomId;
    return () => {
      scrollRequestRef.current += 1;
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, [roomId]);

  const groupFocusTarget =
    layout?.groupFocusTarget?.groupId === roomId ? layout.groupFocusTarget : null;
  const focusSeq = groupFocusTarget?.seq ?? null;
  const focusRequestId = groupFocusTarget?.requestId ?? null;
  const hasGroupFocusMessage =
    focusSeq !== null && snapshot.messages.some((m) => m.seq === focusSeq);
  const focusGroupMessage = useEffectEvent((seq: number, requestId: number) => {
    if (!revealMessageSeq(seq)) return;
    applyHighlight(seq);
    layout?.clearGroupFocusTarget(requestId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 从 Agent 私信审批卡点击「去原位置」跳回群聊后，滚动并高亮目标消息。
  useEffect(() => {
    if (focusSeq === null || focusRequestId === null || !hasGroupFocusMessage) return;
    const frame = window.requestAnimationFrame(() => focusGroupMessage(focusSeq, focusRequestId));
    return () => window.cancelAnimationFrame(frame);
  }, [focusRequestId, focusSeq, hasGroupFocusMessage]);

  const hiddenBehindModal = use(HiddenThreadContext);
  const latestCommittedSeq = snapshot.messages.reduce(
    (max, message) => (message.seq !== null && message.seq > max ? message.seq : max),
    0,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 仅在页面可见且未被应用模态页遮挡时推进当前房间已读序号，避免后台或模态遮挡期间误报已读。
  useEffect(() => {
    if (hiddenBehindModal || latestCommittedSeq <= 0) return;
    const report = () => {
      if (document.visibilityState === "visible") {
        void markClubHubRoomRead(roomId, latestCommittedSeq);
      }
    };
    report();
    document.addEventListener("visibilitychange", report);
    return () => document.removeEventListener("visibilitychange", report);
  }, [hiddenBehindModal, roomId, latestCommittedSeq]);

  const renderQuotedCard = (replySeq: number | null) => {
    if (replySeq === null) return null;
    const quoted = messageBySeq.get(replySeq);
    const quotedText = quoted ? hubMessageText(quoted.body).replace(/\s+/g, " ").trim() : "";
    const quotedAuthor = quoted ? resolveSenderName(quoted) : undefined;
    return (
      <button
        type="button"
        onClick={() => void scrollToMessageSeq(replySeq)}
        aria-label={
          quotedText
            ? gt("Go to quoted message: {text}", { text: quotedText })
            : gt("Go to quoted message")
        }
        className="mb-1.5 block w-full min-w-0 cursor-pointer rounded-md border-s-2 border-foreground/20 bg-foreground/6 px-2.5 py-1.5 text-start text-xs leading-snug text-muted-foreground hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-ring dark:bg-white/8 dark:hover:bg-white/12"
      >
        {quotedAuthor ? (
          <span className="mb-0.5 block truncate text-2xs font-semibold text-foreground/80">
            {quotedAuthor}
          </span>
        ) : null}
        <span className="line-clamp-2 break-words">
          {quotedText || gt("Quoted message not loaded yet")}
        </span>
      </button>
    );
  };

  // 按界面上看到的状态明确发送加或取消，而不是让服务端翻转（本地状态旧时会翻反）；同一表情请求未回前不重复发送。
  const reactionsInFlight = useRef(new Set<string>());
  const handleToggleReaction = async (messageSeq: number, emoji: string) => {
    setOpenReactionSeq(null);
    setError("");
    const key = `${messageSeq}:${emoji}`;
    if (reactionsInFlight.current.has(key)) return;
    reactionsInFlight.current.add(key);
    const mine = snapshot.reactions.some(
      (reaction) =>
        reaction.messageSeq === messageSeq &&
        reaction.emoji === emoji &&
        reaction.actorKind === "user" &&
        reaction.actorId === currentUserId,
    );
    try {
      await toggleClubHubReaction({ roomId, messageSeq, emoji, active: !mine });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't add the reaction"));
    } finally {
      reactionsInFlight.current.delete(key);
    }
  };

  const claimMessageAsTask = async (messageSeq: number, agent: OwnGroupAgent) => {
    if (claimingSeq === messageSeq) return;
    setOpenClaimSeq(null);
    setClaimingSeq(messageSeq);
    setError("");
    try {
      await sendClubHubMessage({
        roomId,
        clientMsgId: randomUUID(),
        msgType: "text",
        ...buildClubHubTaskDispatchMessage({ agent, target: { kind: "message", seq: messageSeq } }),
      });
      follow.scrollToEnd();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't turn into a task"));
    }
    setClaimingSeq((current) => (current === messageSeq ? null : current));
  };

  const claimFollowUpAsTask = async (
    cardSeq: number,
    index: number,
    itemText: string,
    agent: OwnGroupAgent,
  ) => {
    const key = taskCardFollowUpKey(cardSeq, index);
    if (claimingFollowUpKey === key) return;
    setOpenFollowUpKey(null);
    setClaimingFollowUpKey(key);
    setError("");
    try {
      await sendClubHubMessage({
        roomId,
        clientMsgId: randomUUID(),
        msgType: "text",
        ...buildClubHubTaskDispatchMessage({
          agent,
          target: { kind: "follow-up", cardSeq, index, text: itemText },
        }),
      });
      follow.scrollToEnd();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't turn into a task"));
    }
    setClaimingFollowUpKey((current) => (current === key ? null : current));
  };

  const handleApprovalDecision = async (
    approval: HubAgentApproval,
    decision: "approved" | "rejected",
    scope?: HubAgentApprovalScope,
  ) => {
    if (decidingApprovalId === approval.id) return;
    setDecidingApprovalId(approval.id);
    setError("");
    try {
      await decideClubHubApproval({
        roomId,
        approvalId: approval.id,
        decision,
        ...(scope ? { scope } : {}),
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt("Couldn't process the approval"));
    }
    setDecidingApprovalId((current) => (current === approval.id ? null : current));
  };

  const renderMessageActions = (message: HubLocalMessage, messageText: string) => {
    if (message.seq === null) return null;
    const messageSeq = message.seq;
    const activeReactions = new Set(
      (reactionsBySeq.get(messageSeq) ?? [])
        .filter((item) => item.reactedByMe)
        .map((item) => item.emoji),
    );
    return (
      <span className="inline-flex items-center gap-0.5">
        {canCompose && messageText.trim() ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt("Quote this message")}
                  onClick={() => quoteMessage(message)}
                />
              }
            >
              <QuoteIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {gt("Quote", { $context: "verb, quote a message" })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {messageText.trim() ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  aria-label={gt("Copy this message")}
                  onClick={() => copyToClipboard(messageText, undefined)}
                />
              }
            >
              <CopyIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              {gt("Copy", { $context: "verb, copy a message" })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <MessageForwardButton
          messageId={message.id}
          senderName={resolveSenderName(message)}
          text={messageText}
          createdAt={message.createdAt}
          attachments={(message.attachments ?? []).map((attachment) => ({
            source: "hub" as const,
            roomId,
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          }))}
          sourceRoomId={roomId}
          sourceTitle={roomTitle}
          variant="ghost-muted"
        />
        <Popover
          open={openReactionSeq === messageSeq}
          onOpenChange={(open) => setOpenReactionSeq(open ? messageSeq : null)}
        >
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                aria-label={gt("Add reaction")}
              />
            }
          >
            <SmilePlusIcon className="size-3" />
          </PopoverTrigger>
          <PopoverPopup side="top" padding="compact" width="auto">
            <div
              className="flex items-center gap-1"
              role="group"
              aria-label={gt("Quick reactions")}
            >
              {CLUB_QUICK_REACTIONS.map((emoji) => {
                const pressed = activeReactions.has(emoji);
                return (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={gt("React with {emoji}", { emoji })}
                    aria-pressed={pressed}
                    onClick={() => void handleToggleReaction(messageSeq, emoji)}
                    className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-sm transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring${
                      pressed ? " bg-foreground/10 ring-1 ring-foreground/20" : ""
                    }`}
                  >
                    {emoji}
                  </button>
                );
              })}
            </div>
          </PopoverPopup>
        </Popover>
        {isGroupRoom && myGroupAgents.length > 0 ? (
          myGroupAgents.length === 1 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt("Turn into task")}
                    disabled={claimingSeq === messageSeq}
                    onClick={() => void claimMessageAsTask(messageSeq, myGroupAgents[0]!)}
                  />
                }
              >
                <ListChecksIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                {gt("Ask {agent} to create a task", { agent: myGroupAgents[0]!.name })}
              </TooltipPopup>
            </Tooltip>
          ) : (
            <Popover
              open={openClaimSeq === messageSeq}
              onOpenChange={(open) => setOpenClaimSeq(open ? messageSeq : null)}
            >
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    aria-label={gt("Turn into task")}
                    disabled={claimingSeq === messageSeq}
                  />
                }
              >
                <ListChecksIcon className="size-3" />
              </PopoverTrigger>
              <PopoverPopup side="top" padding="compact" width="sm">
                <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                  <T>Choose the Agent in charge</T>
                </p>
                <div className="space-y-0.5">
                  {myGroupAgents.map((agent) => (
                    <button
                      key={agent.id}
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => void claimMessageAsTask(messageSeq, agent)}
                    >
                      <ClubAvatar
                        avatarId={agent.id}
                        name={agent.name}
                        avatarUrl={agent.avatarUrl}
                        size={20}
                      />
                      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {agent.online
                          ? gt("Online", { $context: "presence status" })
                          : gt("Offline", { $context: "presence status" })}
                      </span>
                    </button>
                  ))}
                </div>
              </PopoverPopup>
            </Popover>
          )
        ) : null}
      </span>
    );
  };

  const renderReactionPills = (messageSeq: number | null, align: "start" | "end" = "start") => {
    if (messageSeq === null) return null;
    const list = reactionsBySeq.get(messageSeq);
    if (!list || list.length === 0) return null;
    return (
      <div
        data-club-hub-reactions={messageSeq}
        className={`mt-1.5 -mx-0.5 flex flex-wrap items-center gap-1${
          align === "end" ? " justify-end" : ""
        }`}
      >
        {list.map((item) => (
          <Tooltip key={item.emoji}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-pressed={item.reactedByMe}
                  aria-label={`${item.emoji} ${item.count}`}
                  onClick={() => void handleToggleReaction(messageSeq, item.emoji)}
                  className={`inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full ps-1.5 pe-1.5 text-2xs font-medium tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-ring${
                    item.reactedByMe
                      ? " bg-foreground/[0.11] text-foreground ring-1 ring-foreground/15 hover:bg-foreground/[0.15] dark:bg-white/[0.16] dark:ring-white/20 dark:hover:bg-white/[0.2]"
                      : " bg-foreground/[0.06] text-foreground/85 hover:bg-foreground/[0.1] dark:bg-white/[0.09] dark:hover:bg-white/[0.14]"
                  }`}
                />
              }
            >
              <span>{item.emoji}</span>
              <span data-club-reaction-avatars="" className="inline-flex items-center gap-0.5">
                {item.actors.slice(0, 3).map((actor) => (
                  <span
                    key={`${actor.actorKind}:${actor.actorId}`}
                    className="inline-flex rounded-full"
                  >
                    <ClubAvatar
                      avatarId={actor.actorId}
                      name={actor.name}
                      avatarUrl={actor.avatarUrl}
                      size={15}
                    />
                  </span>
                ))}
              </span>
              {item.count > 3 ? <span className="pe-0.5">{item.count}</span> : null}
            </TooltipTrigger>
            <TooltipPopup side="top">{item.actorNames.join("、")}</TooltipPopup>
          </Tooltip>
        ))}
      </div>
    );
  };

  const renderTaskBranchRow = (options: {
    readonly key: string;
    readonly taskId: string;
    readonly align: "start" | "end";
    readonly task?: HubLocalRoomSummary | undefined;
    readonly fallbackAgentId?: string | null;
    readonly fallbackStatusText?: string;
    readonly approvalId?: string;
    readonly approvalStatus?: HubAgentApproval["status"];
  }) => {
    const {
      key,
      taskId,
      align,
      task,
      fallbackAgentId,
      fallbackStatusText,
      approvalId,
      approvalStatus,
    } = options;
    const agentId = task?.assigneeAgentId ?? fallbackAgentId ?? null;
    const agent = agentId ? actorByKey.get(`agent:${agentId}`) : undefined;
    const pendingTaskApprovals =
      (roomScope.pendingApprovalsByTask.get(taskId) ?? 0) +
      (localRuntimePendingByRoomId.get(taskId) ?? 0);
    const resolvedTaskStatus = task
      ? resolveClubHubTaskStatus({
          room: task,
          pendingApprovalsCount: pendingTaskApprovals,
          hasActiveStreams: roomScope.activeStreamRoomIds.has(task.id),
        })
      : null;
    const statusLabel = resolvedTaskStatus
      ? resolveMessage(resolvedTaskStatus.label)
      : (fallbackStatusText ?? gt("In progress"));
    const statusTone = resolvedTaskStatus
      ? resolvedTaskStatus.key === "done" || resolvedTaskStatus.key === "replied"
        ? "club-tone-done"
        : resolvedTaskStatus.key === "closed"
          ? "text-muted-foreground"
          : resolvedTaskStatus.key === "waiting"
            ? "club-tone-waiting"
            : "club-tone-working"
      : "club-tone-working";
    const replyCount = task ? Math.max(0, task.lastSeq - 1) : 0;
    const tooltipTitle = task
      ? hubRoomDisplayName(task, task.members, currentUserId, resolveRoomText)
      : (agent?.name ?? gt("Open task"));
    const branchClass = align === "end" ? "club-reply-branch-self" : "club-reply-branch";
    return (
      <Tooltip key={key}>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-club-hub-task-anchor={taskId}
              data-club-hub-approval={approvalId}
              data-club-hub-approval-status={approvalStatus}
              onClick={() =>
                openClubHubTask({
                  layout,
                  room: task ?? { id: taskId, kind: "task", assigneeAgentId: agentId },
                  localThreads,
                  viewerUserId: currentUserId,
                  fromGroup: true,
                })
              }
              className={`${branchClass} max-w-full cursor-pointer font-medium transition-colors hover:bg-foreground/[0.05] focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-white/[0.07]`}
            />
          }
        >
          {agentId ? (
            <ClubAvatar
              avatarId={agentId}
              name={agent?.name ?? agentId}
              avatarUrl={agent?.avatarUrl ?? null}
              size={18}
            />
          ) : (
            <MessageCircleIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {(() => {
            const taskCode = task
              ? formatClubHubRoomTaskCode(task, resolveMessage, snapshot?.room.taskKey)
              : null;
            return taskCode !== null ? (
              <>
                <span className="whitespace-nowrap tabular-nums text-muted-foreground">
                  {taskCode}
                </span>
                <span aria-hidden className="text-muted-foreground/60">
                  ·
                </span>
              </>
            ) : null;
          })()}
          <span className="whitespace-nowrap tabular-nums">
            {replyCount > 0
              ? gt("{count, plural, one {{count} reply} other {{count} replies}}", {
                  count: replyCount,
                })
              : gt("Enter task")}
          </span>
          <span aria-hidden className="text-muted-foreground/60">
            ·
          </span>
          <span className={`whitespace-nowrap ${statusTone}`}>{statusLabel}</span>
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltipTitle}</TooltipPopup>
      </Tooltip>
    );
  };

  const renderApprovalBranchRows = (messageSeq: number, align: "start" | "end") => {
    if (!hasApprovals) return null;
    const list = approvalsBySeq.get(messageSeq);
    if (!list || list.length === 0) return null;
    const branchClass = align === "end" ? "club-reply-branch-self" : "club-reply-branch";
    return list.map((approval) => {
      const agent = actorByKey.get(`agent:${approval.agentId}`);
      const agentName = agent?.name ?? approval.agentId;
      const ownerName = resolveActorName("user", approval.ownerUserId);
      const isOwner = currentUserId !== null && approval.ownerUserId === currentUserId;
      const taskRoom = approval.taskRoomId ? roomsById.get(approval.taskRoomId) : undefined;
      if (approval.status === "approved" && approval.taskRoomId && approval.taskRoomId !== roomId) {
        return renderTaskBranchRow({
          key: approval.id,
          taskId: approval.taskRoomId,
          align,
          task: taskRoom,
          fallbackAgentId: approval.agentId,
          fallbackStatusText: gt("Approved"),
          approvalId: approval.id,
          approvalStatus: approval.status,
        });
      }
      return (
        <span
          key={approval.id}
          data-club-hub-approval={approval.id}
          data-club-hub-approval-status={approval.status}
          className={`${branchClass} max-w-full`}
        >
          <Tooltip>
            <TooltipTrigger
              render={<span className="inline-flex shrink-0" aria-label={agentName} />}
            >
              <ClubAvatar
                avatarId={approval.agentId}
                name={agentName}
                avatarUrl={agent?.avatarUrl ?? null}
                size={18}
              />
            </TooltipTrigger>
            <TooltipPopup side="top">{agentName}</TooltipPopup>
          </Tooltip>
          {approval.status === "pending" ? (
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
              {isOwner
                ? gt("Waiting for your confirmation")
                : gt("Waiting for {owner} to confirm", { owner: ownerName })}
            </span>
          ) : approval.status === "approved" ? (
            <span className="whitespace-nowrap text-muted-foreground">
              {approval.revokedAt
                ? gt("{owner} revoked access", { owner: ownerName })
                : approval.scope === "once"
                  ? gt("{owner} approved this once", { owner: ownerName })
                  : approval.scope === "thread"
                    ? gt("{owner} approved the whole thread", { owner: ownerName })
                    : gt("{owner} approved", { owner: ownerName })}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-muted-foreground">
              <BanIcon className="size-3 shrink-0" />
              {gt("{owner} declined", { owner: ownerName })}
            </span>
          )}
        </span>
      );
    });
  };

  const renderMessageBranchRows = (messageSeq: number | null, align: "start" | "end") => {
    if (messageSeq === null) return null;
    const anchoredTasks = isGroupRoom
      ? (tasksBySourceSeq.get(messageSeq) ?? []).filter(
          (task) => !approvalTaskIds.has(task.id) && !recappedTaskIds.has(task.id),
        )
      : [];
    const approvals = approvalsBySeq.get(messageSeq) ?? [];
    const roomMemoryRequests = memoryRequestsBySeq.get(messageSeq) ?? [];
    if (anchoredTasks.length === 0 && approvals.length === 0 && roomMemoryRequests.length === 0)
      return null;
    return (
      <div
        data-club-msg-meta={messageSeq}
        className={`flex flex-col gap-1.5${align === "end" ? " items-end" : " items-start"}`}
      >
        {anchoredTasks.map((task) =>
          renderTaskBranchRow({
            key: task.id,
            taskId: task.id,
            align,
            task,
          }),
        )}
        {renderApprovalBranchRows(messageSeq, align)}
        {roomMemoryRequests.map((request) => {
          const canAnswer =
            currentUserId !== null &&
            (request.requesterUserId === currentUserId || parentRoomOwnerUserId === currentUserId);
          return (
            <ClubLearnRequestCard
              key={request.id}
              request={request}
              canAnswer={canAnswer}
              onAnswered={(updated) =>
                setMemoryRequests((current) =>
                  current.map((item) => (item.id === updated.id ? updated : item)),
                )
              }
            />
          );
        })}
      </div>
    );
  };

  const renderLocalRuntimeApprovals = () => {
    if (pendingLocalRuntimeEntries.length === 0) return null;
    return (
      <div
        data-club-local-runtime-approvals=""
        role="region"
        aria-label={gt("Local permission requests awaiting your confirmation")}
        className="mx-(--club-composer-inline-inset) mb-2 flex max-h-80 flex-col gap-1.5 overflow-y-auto"
      >
        {pendingLocalRuntimeEntries.map(({ thread, hubRoomId, agentId }) => {
          const agent = agentId ? actorByKey.get(`agent:${agentId}`) : undefined;
          const baseName = agent?.name ?? agentId ?? thread.title;
          const childRoom = hubRoomId !== roomId ? roomsById.get(hubRoomId) : undefined;
          const taskContext = childRoom
            ? {
                code: formatClubHubRoomTaskCode(childRoom, resolveMessage, snapshot.room.taskKey),
                title: childRoom.name?.trim() || null,
              }
            : undefined;
          return (
            <ClubLocalRuntimeApprovalItem
              key={`local-runtime:${thread.environmentId}:${thread.id}`}
              thread={thread}
              agentName={baseName}
              taskContext={taskContext}
              onOpenThread={() => openLocalRuntimeThread(thread)}
            />
          );
        })}
      </div>
    );
  };

  const renderApprovalDock = () => {
    if (pendingOwnerApprovals.length === 0) return null;
    const visible = approvalDockExpanded
      ? pendingOwnerApprovals
      : pendingOwnerApprovals.slice(0, APPROVAL_DOCK_COLLAPSED_COUNT);
    const hiddenCount = pendingOwnerApprovals.length - visible.length;
    return (
      <div
        data-club-approval-dock=""
        role="region"
        aria-label={gt("Requests awaiting your confirmation")}
        className="mx-(--club-composer-inline-inset) mb-2 overflow-hidden rounded-xl border border-border/75 bg-card/85 text-xs shadow-xs"
      >
        {pendingOwnerApprovals.length > 1 ? (
          <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-1.5 text-muted-foreground">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
            {gt(
              "{count, plural, one {{count} request awaits your confirmation} other {{count} requests await your confirmation}}",
              { count: pendingOwnerApprovals.length },
            )}
            {approvalDockExpanded &&
            pendingOwnerApprovals.length > APPROVAL_DOCK_COLLAPSED_COUNT ? (
              <Button
                type="button"
                size="xs-pill"
                variant="ghost-muted"
                className="ms-auto"
                onClick={() => setApprovalDockExpanded(false)}
              >
                <T>Collapse</T>
              </Button>
            ) : null}
          </div>
        ) : null}
        <ul className="m-0 list-none p-0">
          {visible.map((approval) => {
            const agent = actorByKey.get(`agent:${approval.agentId}`);
            const agentName = agent?.name ?? approval.agentId;
            const requesterName = resolveActorName("user", approval.requesterUserId);
            const source = messageBySeq.get(approval.requestSeq);
            const sourceText = source
              ? hubMessageText(source.body).replace(/\s+/g, " ").trim()
              : "";
            const busy = decidingApprovalId === approval.id;
            const isInvite = approval.kind === "invite";
            return (
              <li
                key={approval.id}
                data-club-approval-dock-item={approval.id}
                className="flex items-center gap-2 border-b border-border/60 px-3 py-1.5 last:border-b-0"
              >
                <ClubAvatar
                  avatarId={approval.agentId}
                  name={agentName}
                  avatarUrl={agent?.avatarUrl ?? null}
                  size={18}
                />
                <button
                  type="button"
                  onClick={() => void scrollToMessageSeq(approval.requestSeq)}
                  aria-label={gt("Go to the request from {name}", { name: requesterName })}
                  className="min-w-0 flex-1 cursor-pointer truncate text-start hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {isInvite ? (
                    <span className="text-muted-foreground">
                      {sourceText ||
                        gt("{requester} invited {agent} to join this group", {
                          requester: requesterName,
                          agent: agentName,
                        })}
                    </span>
                  ) : (
                    <T>
                      <strong className="font-semibold">
                        <Var>{requesterName}</Var>
                      </strong>
                      <span className="text-muted-foreground"> asks </span>
                      <strong className="font-semibold">
                        <Var>{agentName}</Var>
                      </strong>
                      <span className="text-muted-foreground">
                        : <Var>{sourceText || gt("View original message")}</Var>
                      </span>
                    </T>
                  )}
                </button>
                <Button
                  type="button"
                  size="xs-pill"
                  variant="ghost-muted"
                  disabled={busy}
                  onClick={() => void handleApprovalDecision(approval, "rejected")}
                >
                  <T>Decline</T>
                </Button>
                {isInvite ? (
                  <Button
                    type="button"
                    size="xs-pill"
                    variant="surface"
                    disabled={busy}
                    onClick={() => void handleApprovalDecision(approval, "approved")}
                  >
                    <T>Approve</T>
                  </Button>
                ) : (
                  <>
                    <Button
                      type="button"
                      size="xs-pill"
                      variant="surface"
                      disabled={busy}
                      onClick={() => void handleApprovalDecision(approval, "approved", "once")}
                    >
                      <T>Approve once</T>
                    </Button>
                    {/* 范围更大的授权收进「更多」，主按钮只给最小授权。 */}
                    <Menu>
                      <MenuTrigger
                        disabled={busy}
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost-muted"
                            aria-label={gt("More approval options")}
                          />
                        }
                      >
                        <EllipsisIcon />
                      </MenuTrigger>
                      <MenuPopup side="top" align="end" width="content">
                        <MenuItem
                          onClick={() =>
                            void handleApprovalDecision(approval, "approved", "thread")
                          }
                        >
                          <T>Approve whole thread</T>
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </>
                )}
              </li>
            );
          })}
        </ul>
        {hiddenCount > 0 ? (
          <button
            type="button"
            onClick={() => setApprovalDockExpanded(true)}
            className="block w-full cursor-pointer border-t border-border/60 px-3 py-1 text-center text-muted-foreground hover:bg-foreground/[0.04] focus-visible:outline-2 focus-visible:outline-ring"
          >
            {gt("{count, plural, one {{count} more} other {{count} more}}", { count: hiddenCount })}
          </button>
        ) : null}
      </div>
    );
  };

  const renderInlineLinks = (content: string) =>
    splitTextWithLinks(content).map((segment) =>
      segment.kind === "link" ? (
        <a
          key={`l:${segment.offset}:${segment.url}`}
          href={segment.url}
          aria-label={segment.url}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            openChangeRequestLink(event, segment.url);
          }}
          className="text-foreground underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {truncateMiddleText(segment.label, 52, { kind: "url" })}
        </a>
      ) : (
        <span key={`t:${segment.offset}`}>{segment.value}</span>
      ),
    );

  const renderTaskRecapCard = (
    message: HubLocalMessage,
    card: ParsedTaskCardBody,
    embedded = false,
  ) => {
    const { recap, taskRoomId, taskNumber } = card;
    const taskRoom = taskRoomId ? roomsById.get(taskRoomId) : undefined;
    const cardTaskCode = taskRoom
      ? formatClubHubRoomTaskCode(taskRoom, resolveMessage, snapshot?.room.taskKey)
      : formatClubTaskCode("group", taskNumber, resolveMessage);
    const mentionNames = message.mentions
      .map((mention) => actorByKey.get(`${mention.actorKind}:${mention.actorId}`)?.name)
      .filter((name): name is string => Boolean(name));
    const hasDetails = recap.delivery.length > 0 || recap.verification.length > 0;
    return (
      <div
        data-club-task-card={taskRoomId ?? message.id}
        className={
          embedded
            ? "w-full min-w-0 space-y-2 text-start text-sm"
            : "w-full min-w-0 space-y-2 rounded-xl border border-border/75 bg-card/85 p-3 text-start text-sm shadow-xs"
        }
      >
        {renderQuotedCard(message.replyToSeq)}
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="club-tone-done inline-flex items-center gap-1 font-medium">
            <CheckCircle2Icon className="size-3.5 shrink-0" />
            <T>Task completed</T>
          </span>
          {cardTaskCode !== null || taskNumber !== null ? (
            <ClubTaskBadge number={taskNumber ?? undefined} code={cardTaskCode} hub size="sm" />
          ) : null}
          {mentionNames.length > 0 ? (
            <span className="club-tone-working font-medium">
              {mentionNames.map((name) => `@${name}`).join(" ")}
            </span>
          ) : null}
        </div>
        <strong className="block break-words text-sm font-semibold text-foreground">
          {recap.title}
        </strong>
        <ChatMarkdown
          text={recap.result}
          cwd={undefined}
          extraRemarkPlugins={agentMarkdownRemarkPlugins}
        />
        {recap.remaining.length > 0 ? (
          <div
            data-club-task-card-remaining=""
            className="space-y-1.5 rounded-lg border border-border/60 bg-muted/35 p-2.5"
          >
            <span className="block text-2xs font-medium text-muted-foreground">
              <T>To do</T>
            </span>
            <ul className="space-y-1.5">
              {recap.remaining.map((item, index) => {
                const followUpKey =
                  message.seq !== null ? taskCardFollowUpKey(message.seq, index) : null;
                const followUp = followUpKey ? followUpsByKey.get(followUpKey) : undefined;
                const busy = followUpKey !== null && claimingFollowUpKey === followUpKey;
                return (
                  <li key={item} className="flex items-center gap-2 text-xs">
                    <span className="min-w-0 flex-1 break-words leading-relaxed text-foreground">
                      {renderInlineLinks(item)}
                    </span>
                    {followUp ? (
                      followUp.tasks.length > 0 ? (
                        <span className="inline-flex shrink-0 flex-wrap items-center gap-1">
                          {followUp.tasks.map((task) => (
                            <button
                              key={task.id}
                              type="button"
                              onClick={() =>
                                openClubHubTask({
                                  layout,
                                  room: task,
                                  localThreads,
                                  viewerUserId: currentUserId,
                                  fromGroup: true,
                                })
                              }
                              className="club-tone-working inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-full bg-foreground/[0.06] px-2 py-0.5 text-2xs font-medium transition-colors hover:bg-foreground/[0.1] focus-visible:outline-2 focus-visible:outline-ring dark:bg-white/[0.09] dark:hover:bg-white/[0.14]"
                            >
                              {(() => {
                                const taskCode = formatClubHubRoomTaskCode(
                                  task,
                                  resolveMessage,
                                  snapshot?.room.taskKey,
                                );
                                return taskCode !== null
                                  ? gt("Converted to {code}", { code: taskCode })
                                  : gt("Converted to task");
                              })()}
                            </button>
                          ))}
                        </span>
                      ) : (
                        <span className="shrink-0 text-2xs text-muted-foreground">
                          <T>Creating…</T>
                        </span>
                      )
                    ) : isGroupRoom &&
                      message.seq !== null &&
                      followUpKey !== null &&
                      myGroupAgents.length > 0 ? (
                      myGroupAgents.length === 1 ? (
                        <Button
                          type="button"
                          size="xs-pill"
                          variant="surface"
                          disabled={busy}
                          onClick={() =>
                            void claimFollowUpAsTask(message.seq!, index, item, myGroupAgents[0]!)
                          }
                        >
                          <T>Turn into task</T>
                        </Button>
                      ) : (
                        <Popover
                          open={openFollowUpKey === followUpKey}
                          onOpenChange={(open) => setOpenFollowUpKey(open ? followUpKey : null)}
                        >
                          <PopoverTrigger
                            render={
                              <Button
                                type="button"
                                size="xs-pill"
                                variant="surface"
                                disabled={busy}
                              />
                            }
                          >
                            <T>Turn into task</T>
                          </PopoverTrigger>
                          <PopoverPopup side="top" padding="compact" width="sm">
                            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                              <T>Choose the Agent in charge</T>
                            </p>
                            <div className="space-y-0.5">
                              {myGroupAgents.map((agent) => (
                                <button
                                  key={agent.id}
                                  type="button"
                                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                                  onClick={() =>
                                    void claimFollowUpAsTask(message.seq!, index, item, agent)
                                  }
                                >
                                  <ClubAvatar
                                    avatarId={agent.id}
                                    name={agent.name}
                                    avatarUrl={agent.avatarUrl}
                                    size={20}
                                  />
                                  <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                                  <span className="text-xs text-muted-foreground">
                                    {agent.online
                                      ? gt("Online", { $context: "presence status" })
                                      : gt("Offline", { $context: "presence status" })}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </PopoverPopup>
                        </Popover>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {hasDetails ? (
          <details data-club-task-card-details="" className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium hover:text-foreground">
              <T>View verification and delivery</T>
            </summary>
            <div className="mt-1.5 space-y-1.5 border-s-2 border-border/70 ps-2.5">
              {recap.delivery.length > 0 ? (
                <div className="space-y-0.5">
                  <span className="block text-2xs font-medium text-foreground/80">
                    <T>Delivery</T>
                  </span>
                  {recap.delivery.map((item) => (
                    <p key={`d:${item}`} className="break-words leading-relaxed">
                      {renderInlineLinks(item)}
                    </p>
                  ))}
                </div>
              ) : null}
              {recap.verification.length > 0 ? (
                <div className="space-y-0.5">
                  <span className="block text-2xs font-medium text-foreground/80">
                    <T>Verification</T>
                  </span>

                  {recap.verification.map((item) => (
                    <p key={`v:${item}`} className="break-words leading-relaxed">
                      {renderInlineLinks(item)}
                    </p>
                  ))}
                </div>
              ) : null}
            </div>
          </details>
        ) : null}
        {taskRoom?.kind === "task" ? (
          <div className="flex items-center justify-end border-t border-border/50 pt-2">
            <button
              type="button"
              onClick={() =>
                openClubHubTask({
                  layout,
                  room: taskRoom,
                  localThreads,
                  viewerUserId: currentUserId,
                  fromGroup: true,
                })
              }
              className="inline-flex cursor-pointer items-center gap-0.5 text-xs font-medium text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              <T>Open task</T>
              <ChevronRightIcon className="size-3.5" />
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  const renderMessageBodyText = (message: HubLocalMessage, messageText: string) => {
    const extraMentions = message.mentions
      .map((mention) => actorByKey.get(`${mention.actorKind}:${mention.actorId}`)?.name)
      .filter(
        (name): name is string =>
          Boolean(name) && !messageText.includes(`@${name}`) && !messageText.includes(`＠${name}`),
      );
    const human = message.senderKind === "user";
    return (
      <>
        {extraMentions.length > 0 ? (
          <span className="club-tone-working block text-sm font-medium">
            {extraMentions.map((name) => `@${name}`).join(" ")}
          </span>
        ) : null}
        {human ? (
          <ChatMarkdown
            text={messageText}
            cwd={undefined}
            className="text-message-foreground user-message-markdown"
            lineBreaks
            parseRawHtml={false}
            extraRemarkPlugins={userMarkdownRemarkPlugins}
            headingLevelOffset={MESSAGE_HEADING_LEVEL}
          />
        ) : (
          <ChatMarkdown
            text={messageText}
            cwd={undefined}
            extraRemarkPlugins={agentMarkdownRemarkPlugins}
          />
        )}
      </>
    );
  };

  const originLocalGroup = isGroupRoom ? findOriginLocalGroupThread(localThreads, roomId) : null;
  const openOriginLocalGroup = () => {
    if (!originLocalGroup) return;
    const targetRef = scopeThreadRef(originLocalGroup.environmentId, originLocalGroup.id);
    layout?.closeGroup();
    layout?.clearSelectedTask();
    layout?.setNavigationMode("messages");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };

  const listHeader = (
    <div className="pt-4 pb-3">
      {originLocalGroup && !snapshot.hasMore ? (
        <div data-club-origin-local-history="">
          <HistoryControl
            label={gt("View earlier local messages")}
            onClick={openOriginLocalGroup}
          />
        </div>
      ) : null}
      <HistoryControl
        loading={history.targetSeq === null && history.loading}
        error={history.targetSeq === null ? history.error : null}
        onClick={
          canLoadEarlier && !history.loading
            ? () => void loadHistory(() => loadOlderClubHubMessages(roomId, oldestCommittedSeq))
            : undefined
        }
      />
    </div>
  );

  const renderMessageRow = (message: HubLocalMessage, showDivider: boolean) => {
    const sender = actorByKey.get(`${message.senderKind}:${message.senderId}`);
    const senderName =
      message.senderKind === "system"
        ? gt("System", { $context: "sender name of system messages" })
        : (sender?.name ?? message.senderId);
    const messageText = hubMessageText(message.body);
    const skillShare = readHubSkillShareCard(message.body);
    const split = splitClubHubLiveHtml({
      body: message.body,
      attachments: message.attachments ?? [],
      hubUrl,
      now: openedAt,
    });
    const skillAttachment = splitClubHubSkillShareAttachment(split.attachments, skillShare);
    const liveHtml = split.live.map((render) => (
      <ClubHubLiveHtml
        key={render.url}
        roomId={roomId}
        render={render}
        onExpandImage={setExpandedImage}
      />
    ));
    const attachments =
      skillShare !== null || skillAttachment.remaining.length > 0 || liveHtml.length > 0 ? (
        <>
          {skillShare ? (
            <ClubSkillShareCard
              roomId={roomId}
              card={skillShare}
              attachment={skillAttachment.archive}
            />
          ) : null}
          {liveHtml}
          {skillAttachment.remaining.length > 0 ? (
            <ClubRoomMessageAttachments
              roomId={roomId}
              attachments={skillAttachment.remaining}
              hasText={Boolean(messageText)}
              onExpandImage={setExpandedImage}
            />
          ) : null}
        </>
      ) : null;
    const taskCard = message.msgType === "task_card" ? parseTaskCardBody(message.body) : null;
    const isHighlighted = message.seq !== null && highlightedSeq === message.seq;
    const divider = showDivider ? <ClubChatTimeDivider timestamp={message.createdAt} /> : null;
    if (message.senderKind === "system") {
      const systemBranchRows = renderMessageBranchRows(message.seq, "start");
      return (
        <Fragment key={message.id}>
          {divider}
          <article
            data-club-hub-seq={message.seq ?? undefined}
            data-club-message-side="center"
            data-club-bubble-kind="system"
            className="flex flex-col items-center py-1"
          >
            <span className="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
              {messageText}
            </span>
            {systemBranchRows}
          </article>
        </Fragment>
      );
    }
    const isSelf =
      message.senderKind === "user" && currentUserId !== null && message.senderId === currentUserId;
    const floatingActions =
      message.seq !== null ? renderMessageActions(message, messageText) : null;
    const keepActionsOpen = message.seq !== null && openReactionSeq === message.seq;
    if (isSelf) {
      return (
        <Fragment key={message.id}>
          {divider}
          <article
            data-club-hub-seq={message.seq ?? undefined}
            data-club-message-side="right"
            data-club-bubble-kind="human"
            className="group flex flex-col items-end"
          >
            {message.state === "pending" || message.state === "failed" ? (
              <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5 text-xs text-muted-foreground">
                {message.state === "pending" ? (
                  <span>
                    <T>Sending…</T>
                  </span>
                ) : (
                  <>
                    <span role="alert" className="text-destructive">
                      {message.error ?? gt("Couldn't send")}
                    </span>
                    {message.clientMsgId ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          void retryClubHubMessage(roomId, message.clientMsgId!).catch(
                            (error: unknown) =>
                              setError(
                                error instanceof Error ? error.message : gt("Couldn't resend"),
                              ),
                          );
                        }}
                      >
                        <T>Resend</T>
                      </Button>
                    ) : null}
                    {message.clientMsgId ? (
                      <Button
                        type="button"
                        variant="ghost-destructive"
                        size="sm"
                        onClick={() => {
                          void discardClubHubMessage(roomId, message.clientMsgId!).catch(
                            (error: unknown) =>
                              setError(
                                error instanceof Error ? error.message : gt("Couldn't delete"),
                              ),
                          );
                        }}
                      >
                        <T>Delete</T>
                      </Button>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
            <ClubBubbleActionAnchor
              actions={floatingActions}
              placementSide="left"
              forceOpen={keepActionsOpen}
              className="max-w-[min(88%,42rem)]"
            >
              {taskCard ? (
                <div
                  className={`rounded-xl transition-shadow${
                    isHighlighted ? " ring-2 ring-foreground/25" : ""
                  }`}
                >
                  {renderTaskRecapCard(message, taskCard)}
                  {renderReactionPills(message.seq, "end")}
                </div>
              ) : (
                <div
                  data-club-human-bubble="self"
                  className={`club-message-bubble-human rounded-2xl px-3.5 py-2 text-sm leading-relaxed break-words transition-shadow${
                    isHighlighted ? " ring-2 ring-foreground/25" : ""
                  }`}
                >
                  {renderQuotedCard(message.replyToSeq)}
                  {messageText ? renderMessageBodyText(message, messageText) : null}
                  {attachments}
                  {renderReactionPills(message.seq, "end")}
                </div>
              )}
            </ClubBubbleActionAnchor>
            {renderMessageBranchRows(message.seq, "end")}
          </article>
        </Fragment>
      );
    }
    if (message.senderKind === "agent") {
      return (
        <Fragment key={message.id}>
          {divider}
          <article
            data-club-hub-seq={message.seq ?? undefined}
            className={`group max-w-[min(88%,42rem)] rounded-2xl transition-shadow${
              isHighlighted ? " ring-2 ring-foreground/25" : ""
            }`}
          >
            <ClubAgentReply
              agent={{
                name: senderName,
                ...(sender?.avatarUrl ? { avatarUrl: sender.avatarUrl } : {}),
              }}
              onOpenProcess={openAgentProcess(message.senderId)}
              actions={floatingActions}
              actionsForceOpen={keepActionsOpen}
            >
              {taskCard ? (
                renderTaskRecapCard(message, taskCard, true)
              ) : (
                <>
                  {renderQuotedCard(message.replyToSeq)}
                  {messageText ? renderMessageBodyText(message, messageText) : null}
                  {attachments}
                  <ClubHubReplyExtras body={message.body} environmentId={primaryEnvironmentId} />
                </>
              )}
              {renderReactionPills(message.seq, "start")}
            </ClubAgentReply>
            <div className="ps-11.5">{renderMessageBranchRows(message.seq, "start")}</div>
          </article>
        </Fragment>
      );
    }
    return (
      <Fragment key={message.id}>
        {divider}
        <article
          data-club-hub-seq={message.seq ?? undefined}
          data-club-message-side="left"
          data-club-bubble-kind="human"
          className={`group flex max-w-[min(88%,42rem)] items-start gap-2.5 rounded-2xl transition-shadow${
            isHighlighted ? " ring-2 ring-foreground/25" : ""
          }`}
        >
          <ClubAvatar
            avatarId={message.senderId}
            name={senderName}
            avatarUrl={sender?.avatarUrl ?? null}
            size={36}
          />
          <div className="min-w-0">
            <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 text-(length:--club-font-size-small) leading-normal">
              <strong className="font-semibold text-foreground">{senderName}</strong>
            </div>
            <ClubBubbleActionAnchor
              actions={floatingActions}
              forceOpen={keepActionsOpen}
              className={taskCard ? undefined : "inline-block max-w-full align-top"}
            >
              {taskCard ? (
                <div>
                  {renderTaskRecapCard(message, taskCard)}
                  {renderReactionPills(message.seq, "start")}
                </div>
              ) : (
                <div
                  data-club-human-bubble="other"
                  className="club-message-bubble-human inline-block max-w-full rounded-2xl px-3.5 py-2 align-top text-sm leading-relaxed break-words"
                >
                  {renderQuotedCard(message.replyToSeq)}
                  {messageText ? renderMessageBodyText(message, messageText) : null}
                  {attachments}
                  {renderReactionPills(message.seq, "start")}
                </div>
              )}
            </ClubBubbleActionAnchor>
            {renderMessageBranchRows(message.seq, "start")}
          </div>
        </article>
      </Fragment>
    );
  };

  const unreadJumpTargets = collectHubRoomUnreadJumpTargets({
    pendingOwnerApprovals,
    messages: snapshot.messages,
    currentUserId,
    entryReadSeq,
  });
  const { pills: rawJumpPills, jumpTo: jumpToUnreadPill } = useUnreadJumpPills({
    scopeKey: timelineKey,
    viewport: timelineViewport,
    targets: unreadJumpTargets,
    measureDom: (viewport) => {
      const viewportRect = viewport.getBoundingClientRect();
      const mountedPositions = new Map<string, "above" | "visible" | "below">();
      let minOrder = Number.POSITIVE_INFINITY;
      let maxOrder = Number.NEGATIVE_INFINITY;
      for (const node of viewport.querySelectorAll<HTMLElement>("[data-club-hub-seq]")) {
        const raw = node.getAttribute("data-club-hub-seq");
        const seq = raw ? Number(raw) : Number.NaN;
        if (!Number.isFinite(seq)) continue;
        if (seq < minOrder) minOrder = seq;
        if (seq > maxOrder) maxOrder = seq;
        const pos = measureRectViewportPosition(viewportRect, node.getBoundingClientRect());
        mountedPositions.set(`approval:${seq}`, pos);
        mountedPositions.set(`mention:${seq}`, pos);
      }
      return {
        mountedPositions,
        mountedOrderRange:
          Number.isFinite(minOrder) && Number.isFinite(maxOrder) ? { minOrder, maxOrder } : null,
      };
    },
    onJump: (targetId) => {
      const seq = Number(targetId.split(":")[1]);
      if (Number.isFinite(seq)) void scrollToMessageSeq(seq);
    },
  });
  const jumpPills: TimelineJumpPill[] = rawJumpPills.map((pill) => ({
    kind: pill.kind,
    count: pill.count,
    direction: pill.direction,
    label:
      pill.kind === "approval"
        ? gt("Pending approval", { $context: "jump pill for unread approval" })
        : gt("@me", { $context: "jump pill for unread mention" }),
    onClick: () => jumpToUnreadPill(pill),
  }));

  return (
    <>
      <section aria-label={gt("Group messages")} className="relative min-h-0 flex-1">
        {rows.length === 0 ? (
          <div className="flex h-full flex-col">
            {listHeader}
            <p className="my-auto text-center text-sm text-muted-foreground">
              <T>No messages yet</T>
            </p>
          </div>
        ) : (
          <LegendList<GroupTimelineRow>
            key={timelineKey}
            ref={setTimelineList}
            data={rows}
            keyExtractor={(row) => row.id}
            getItemType={(row) => row.kind}
            renderItem={({ item }) => (
              <div className="mx-auto w-full max-w-(--chat-content-max-width) px-(--club-composer-inline-inset) pb-3">
                {item.kind === "message" ? (
                  renderMessageRow(item.message, item.showDivider)
                ) : (
                  <RoomStreamRow
                    roomId={roomId}
                    runId={item.stream.runId}
                    actorByKey={actorByKey}
                    isTaskRoom={isTaskRoom}
                    onOpenProcess={openAgentProcess(item.stream.agentId)}
                  />
                )}
              </div>
            )}
            extraData={{
              highlightedSeq,
              openReactionSeq,
              openClaimSeq,
              claimingSeq,
              openFollowUpKey,
              claimingFollowUpKey,
              snapshot,
              roomScope,
              localRuntimePendingByRoomId,
            }}
            estimatedItemSize={88}
            initialScrollAtEnd={initialScrollAtEnd}
            maintainScrollAtEnd={
              restoringReadingPosition || !follow.timelineLiveFollowEnabled
                ? false
                : TIMELINE_MAINTAIN_SCROLL_AT_END
            }
            maintainScrollAtEndThreshold={1}
            maintainVisibleContentPosition={
              restoringReadingPosition ? false : GROUP_TIMELINE_KEEP_VISIBLE_CONTENT
            }
            onScroll={onTimelineScroll}
            tabIndex={-1}
            className="messages-timeline-scroll h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none]"
            ListHeaderComponent={listHeader}
          />
        )}
        {follow.showScrollToBottom || jumpPills.length > 0 ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            showScrollToEnd={follow.showScrollToBottom}
            jumpPills={jumpPills}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </section>
      {historyTargetSeq !== null &&
      (history.loading || (history.error !== null && canLoadTarget(historyTargetSeq))) ? (
        <HistoryControl
          loading={history.loading}
          error={history.error}
          onClick={
            history.error && canLoadTarget(historyTargetSeq)
              ? () => void scrollToMessageSeq(historyTargetSeq)
              : undefined
          }
        />
      ) : null}
      {renderLocalRuntimeApprovals()}
      {canCompose ? renderApprovalDock() : null}
      <RoomComposer
        key={roomId}
        roomId={roomId}
        roomKind={snapshot.room.kind}
        roomTitle={roomTitle}
        visible={canCompose}
        hidden={hiddenBehindModal}
        inSidePanel={inSidePanel}
        members={snapshot.members}
        currentUserId={currentUserId}
        activeReplyTo={activeReplyTo}
        onClearReplyTo={() => setReplyTo(null)}
        onRestoreReplyTo={setReplyTo}
        onScrollToMessageSeq={(seq) => void scrollToMessageSeq(seq)}
        onMessageSent={() => follow.scrollToEnd()}
        error={error}
        onError={setError}
        editorRef={editorRef}
        resolveSenderName={resolveSenderName}
        extraMentionAgents={isTaskRoom ? ownAgentCandidates : []}
      />
      {expandedImage !== null ? (
        <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
      ) : null}
    </>
  );
}

function RoomMembers({
  roomId,
  snapshot,
  currentUserId,
}: {
  roomId: string;
  snapshot: HubRoomSnapshot;
  currentUserId: string | null;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const navigate = useNavigate();
  const { environments, presentationById } = useEnvironments();
  const readableEnvironments = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const threadShells = useQuietThreadShells();
  const localThreads = threadShells.filter(
    (thread) =>
      readableEnvironments.has(thread.environmentId) &&
      presentationById.get(thread.environmentId)?.connection.phase === "connected",
  );
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<"user" | "agent">("agent");
  const [q, setQuery] = useState("");
  const debounced = useDebouncedValue(q.trim(), 180);
  const [searchState, setSearchState] = useState<{
    readonly key: string;
    readonly items: readonly MentionCandidate[];
    readonly error: string;
  }>({ key: "", items: [], error: "" });
  const [inviteError, setInviteError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const canAddUsers = snapshot.room.kind !== "dm_human";
  const activeKind = canAddUsers ? kind : "agent";
  const searchScope = `${activeKind}:${currentUserId ?? ""}`;
  const searchKey = adding ? `${searchScope}:${debounced}` : "";
  const existingKeys = new Set(
    snapshot.members.map((member) => `${member.actorKind}:${member.actorId}`),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 搜索可添加到当前房间的远端人员或 Agent。
  useEffect(() => {
    if (!searchKey) return;
    let cancelled = false;
    const load =
      activeKind === "user"
        ? searchClubHubUsers({ q: debounced, limit: 24 }).then((users) =>
            users.map((user) => ({
              actorKind: "user" as const,
              actorId: user.id,
              name: user.name,
              avatarUrl: user.avatarUrl,
            })),
          )
        : searchClubHubAgents({ q: debounced, owner: "me", limit: 24 }).then((agents) =>
            agents
              .filter((agent) => agent.ownerUserId === currentUserId)
              .map((agent) => ({
                actorKind: "agent" as const,
                actorId: agent.id,
                name: agent.name,
                avatarUrl: agent.avatarUrl,
                online: agent.status === "online",
              })),
          );
    void load
      .then((items) => {
        if (!cancelled) setSearchState({ key: searchKey, items, error: "" });
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setSearchState({
            key: searchKey,
            items: [],
            error: reason instanceof Error ? reason.message : m(msg("Search failed")),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [searchKey, activeKind, debounced, currentUserId]);

  const sameSearchScope = adding && searchState.key.startsWith(`${searchScope}:`);
  const searching = searchKey !== "" && searchState.key !== searchKey;
  const results = sameSearchScope ? searchState.items : [];
  const error = inviteError || (searchState.key === searchKey ? searchState.error : "");

  const invite = async (candidate: MentionCandidate) => {
    setBusyId(candidate.actorId);
    setInviteError("");
    try {
      await addClubHubMember({
        roomId,
        actorKind: candidate.actorKind,
        actorId: candidate.actorId,
      });
    } catch (reason) {
      setInviteError(reason instanceof Error ? reason.message : gt("Couldn't add the member"));
    }
    setBusyId(null);
  };

  return (
    <section
      className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5"
      aria-label={gt("Group members")}
    >
      {snapshot.room.kind !== "dm_human" ? (
        <div className="space-y-2">
          <Button
            size="sm-pill"
            variant={adding ? "secondary" : "surface"}
            onClick={() => setAdding((open) => !open)}
          >
            <UserPlusIcon className="size-3.5" />
            {adding ? gt("Collapse") : gt("Add member")}
          </Button>
          {adding ? (
            <div className="space-y-2 rounded-lg bg-muted/50 p-3">
              {canAddUsers ? (
                <ToggleGroup
                  size="workspace"
                  variant="workspace"
                  value={[kind]}
                  onValueChange={(values) => {
                    if (values[0] === "user" || values[0] === "agent") setKind(values[0]);
                  }}
                >
                  <Toggle value="agent">
                    <T>My Agents</T>
                  </Toggle>
                  <Toggle value="user">
                    <T>Colleagues</T>
                  </Toggle>
                </ToggleGroup>
              ) : null}
              <Input
                type="search"
                placeholder={
                  activeKind === "agent"
                    ? gt("Search my Agents")
                    : gt("Search colleagues by name or account")
                }
                value={q}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
              <div
                className={
                  searching && results.length > 0
                    ? "h-36 space-y-1 overflow-y-auto opacity-60 transition-opacity"
                    : "h-36 space-y-1 overflow-y-auto transition-opacity"
                }
              >
                {results.map((candidate) => {
                  const alreadyIn = existingKeys.has(`${candidate.actorKind}:${candidate.actorId}`);
                  return (
                    <div
                      key={`${candidate.actorKind}:${candidate.actorId}`}
                      className="flex items-center gap-2 py-1 text-sm"
                    >
                      <ClubAvatar
                        avatarId={candidate.actorId}
                        name={candidate.name}
                        avatarUrl={candidate.avatarUrl}
                        size={24}
                      />
                      <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={searching || alreadyIn || busyId === candidate.actorId}
                        onClick={() => void invite(candidate)}
                      >
                        {alreadyIn
                          ? gt("Joined", { $context: "member already in the group" })
                          : gt("Add", { $context: "verb, add a member" })}
                      </Button>
                    </div>
                  );
                })}
                {results.length === 0 && searching ? (
                  <p className="py-1 text-xs text-muted-foreground">{gt("Searching…")}</p>
                ) : null}
              </div>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="space-y-1">
        {snapshot.members
          .filter((member) => !isRemovedHubAgentMember(member))
          .map((member) => {
            const name = member.actor?.name ?? member.actorId;
            const online =
              member.actor && "status" in member.actor && member.actor.status === "online";
            const ownerUserId =
              member.actor && "ownerUserId" in member.actor ? member.actor.ownerUserId : undefined;
            const ownedAgentThread =
              (snapshot.room.kind === "group" || snapshot.room.kind === "task") &&
              member.actorKind === "agent" &&
              canViewTaskAgentFullSession({
                agentOwnerUserId: ownerUserId,
                viewerUserId: currentUserId,
              })
                ? resolveClubHubAgentThread(roomId, member.actorId, localThreads)
                : null;
            return (
              <div
                key={`${member.actorKind}:${member.actorId}`}
                className="flex items-center gap-2.5 py-1.5 text-sm"
              >
                <ClubAvatar
                  avatarId={member.actorId}
                  name={name}
                  avatarUrl={member.actor?.avatarUrl ?? null}
                  size={28}
                />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {ownedAgentThread ? (
                  <Button
                    size="xs-pill"
                    variant="surface"
                    onClick={() => {
                      const targetRef = scopeThreadRef(
                        ownedAgentThread.environmentId,
                        ownedAgentThread.id,
                      );
                      if (layout) {
                        layout.pushTask(targetRef);
                      } else {
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: buildThreadRouteParams(targetRef),
                        });
                      }
                    }}
                  >
                    <T>View process</T>
                  </Button>
                ) : null}
                {member.actorKind === "agent" ? (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <BotIcon className="size-3.5" />
                    {online
                      ? gt("Online", { $context: "presence status" })
                      : gt("Offline", { $context: "presence status" })}
                  </span>
                ) : null}
              </div>
            );
          })}
      </div>
    </section>
  );
}

export function RoomTasks({
  groupId,
  snapshot,
  currentUserId,
}: {
  groupId: string;
  snapshot: HubRoomSnapshot;
  currentUserId: string | null;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const localThreads = useQuietThreadShells();
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const localRuntimePendingByRoomId = collectClubLocalRuntimePendingApprovals(
    localThreads,
    undefined,
    ownedRuntimeFilter,
  ).pendingCountByRoomId;
  const findPrimaryThread = indexClubHubPrimaryThreads(localThreads);
  const [segment, setSegment] = useState<ClubGroupTaskFilterSegment>("open");
  const [onlyMine, setOnlyMine] = useState(false);

  const roomScope = useClubHubRoomScope(groupId, []);
  const tasks = roomScope.rooms
    .filter((room) => room.kind === "task" && room.parentRoomId === groupId)
    .map((room) => {
      const primaryThread = findPrimaryThread(room);
      return {
        room,
        key: room.id,
        timestamp: primaryThread
          ? clubTaskFeedbackAt(primaryThread, room)
          : resolveClubHubTaskActivityTimestamp(room),
      };
    })
    .toSorted(compareClubTaskRowsDesc)
    .map(({ room }) => room);
  const assignableAgents = listOwnGroupAgents(snapshot.members, currentUserId);
  const ownedAgentIds = new Set(assignableAgents.map((agent) => agent.id));
  const filtered = filterClubGroupTasks(tasks, {
    segment,
    onlyMine,
    currentUserId,
    ownedAgentIds,
  });

  const emptyMessage =
    tasks.length === 0
      ? gt("No group tasks yet")
      : onlyMine
        ? segment === "open"
          ? gt("No in-progress tasks involving you")
          : segment === "completed"
            ? gt("No completed tasks involving you")
            : gt("No group tasks involving you")
        : segment === "open"
          ? gt("No in-progress group tasks")
          : segment === "completed"
            ? gt("No completed group tasks")
            : gt("No group tasks yet");

  return (
    <section
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-3"
      aria-label={gt("Group tasks")}
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 px-1"
        data-club-group-task-filter=""
      >
        <ToggleGroup
          size="workspace"
          variant="workspace"
          value={[segment]}
          role="tablist"
          aria-label={gt("Group task filter")}
        >
          <Toggle
            value="open"
            role="tab"
            aria-selected={segment === "open"}
            onClick={() => setSegment("open")}
          >
            {filtered.openCount > 0
              ? gt("In progress {count}", { count: filtered.openCount })
              : gt("In progress")}
          </Toggle>
          <Toggle
            value="completed"
            role="tab"
            aria-selected={segment === "completed"}
            onClick={() => setSegment("completed")}
          >
            <T>Completed</T>
          </Toggle>
          <Toggle
            value="all"
            role="tab"
            aria-selected={segment === "all"}
            onClick={() => setSegment("all")}
          >
            <T>All</T>
          </Toggle>
        </ToggleGroup>
        <Button
          type="button"
          size="xs"
          variant={onlyMine ? "secondary" : "ghost-muted"}
          aria-pressed={onlyMine}
          onClick={() => setOnlyMine((prev) => !prev)}
        >
          <T>Only mine</T>
        </Button>
      </div>
      {filtered.items.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{emptyMessage}</p>
      ) : null}
      <div className="flex flex-col gap-1">
        {filtered.items.map((task) => (
          <ClubHubTaskCard
            key={task.id}
            task={task}
            currentUserId={currentUserId}
            ownedAgentIds={ownedAgentIds}
            groupName={null}
            pendingApprovalsCount={
              (roomScope.pendingApprovalsByTask.get(task.id) ?? 0) +
              (localRuntimePendingByRoomId.get(task.id) ?? 0)
            }
            active={layout?.selectedHubTaskId === task.id}
            onOpen={() =>
              openClubHubTask({
                layout,
                room: task,
                localThreads,
                viewerUserId: currentUserId,
                fromGroup: true,
              })
            }
          />
        ))}
      </div>
    </section>
  );
}

export function ClubGroupConversation({
  groupId,
  inSidePanel = false,
}: {
  groupId: string;
  /** 在右侧任务区展开（群聊仍在主区）：不占用主区标题，返回按钮收起任务回到任务列表。 */
  inSidePanel?: boolean;
}) {
  const resolveMessage = useMessages();
  const resolveRoomText = resolveMessage;
  const gt = useGT();
  const [tab, setTab] = useState<"conversation" | "tasks" | "deliverables" | "members">(
    "conversation",
  );
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const layout = useClubWorkspaceLayout();
  const { isMobile, setOpenMobile } = useSidebar();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const titleHost = inSidePanel ? null : (layout?.conversationTitleHost ?? null);
  const hubState = useClubHubState();
  const hubOffline = useClubHubOffline();
  const roomSummaries = useClubHubRooms();
  const roomSummary = roomSummaries.find((room) => room.id === groupId) ?? null;
  const snapshot = useClubHubRoomSnapshot(groupId);
  const hadSnapshotRoomRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 群聊被解散或成员被移出收到 room.left 后自动收起对应对话。
  useEffect(() => {
    if (snapshot !== null) {
      hadSnapshotRoomRef.current = groupId;
      return;
    }
    if (hadSnapshotRoomRef.current === groupId && hubState.status === "connected") {
      hadSnapshotRoomRef.current = null;
      if (inSidePanel) layout?.clearSelectedTask();
      else layout?.closeGroup();
    }
  }, [groupId, hubState.status, inSidePanel, layout, snapshot]);
  const hasActiveStreams = useClubHubRoomHasActiveStreams(groupId);
  const ownedApprovals = useClubHubApprovals();
  const localThreads = useQuietThreadShells();
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const title = snapshot
    ? hubRoomDisplayName(
        snapshot.room,
        snapshot.members.map((member) => ({
          actorKind: member.actorKind,
          actorId: member.actorId,
          name: member.actor?.name ?? null,
        })),
        hubState.userId,
        resolveRoomText,
      )
    : roomSummary
      ? hubRoomDisplayName(
          roomSummary,
          roomSummary.members.map((member) => ({
            actorKind: member.actorKind,
            actorId: member.actorId,
            name: member.name,
          })),
          hubState.userId,
          resolveRoomText,
        )
      : undefined;
  const roomKind = snapshot?.room.kind ?? roomSummary?.kind ?? null;
  const isAgentDm = roomKind === "dm_agent";
  // 外派私聊对同事就是一个和 Agent 的私聊：与真人私聊一样不显示群聊页签。
  const isHumanDm = roomKind === "dm_human" || isAgentDm;
  const isTaskRoom = roomKind === "task";
  const parentRoomId = snapshot?.room.parentRoomId ?? roomSummary?.parentRoomId ?? null;
  const agentDmPeer =
    snapshot && isAgentDm ? clubAgentDmPeer(snapshot.room, snapshot.members) : undefined;
  const agentDmOwnerName = isAgentDm
    ? (roomSummary?.members.find((member) => member.actorKind === "agent")?.ownerName ?? null)
    : null;
  const agentDmCanCompose = snapshot ? clubAgentDmCanCompose(snapshot.room) : true;
  const pendingTaskApprovals = isTaskRoom
    ? new Set(
        [...(snapshot?.approvals ?? []), ...ownedApprovals]
          .filter((item) => item.taskRoomId === groupId && item.status === "pending")
          .map((item) => item.id),
      ).size +
      (collectClubLocalRuntimePendingApprovals(
        localThreads,
        undefined,
        ownedRuntimeFilter,
      ).pendingCountByRoomId.get(groupId) ?? 0)
    : 0;
  const activeTab = isHumanDm
    ? "conversation"
    : (isTaskRoom && tab === "tasks") || (!isTaskRoom && tab === "deliverables")
      ? "conversation"
      : tab;
  const assignee = snapshot?.room.assigneeAgentId
    ? snapshot.members.find(
        (member) =>
          member.actorKind === "agent" && member.actorId === snapshot.room.assigneeAgentId,
      )
    : undefined;
  const isAssigneeOwner =
    hubState.userId !== null &&
    assignee?.actor != null &&
    "ownerUserId" in assignee.actor &&
    assignee.actor.ownerUserId === hubState.userId;
  const assigneeOwnerUserId =
    assignee?.actor != null && "ownerUserId" in assignee.actor ? assignee.actor.ownerUserId : null;
  const collaboratorOwnerUserIds =
    isTaskRoom && snapshot
      ? activeTaskCollaboratorOwnerUserIds(snapshot.room.id, snapshot.members, snapshot.approvals)
      : [];
  const taskPermissions =
    isTaskRoom && snapshot
      ? hubTaskPermissions(
          snapshot.room,
          assigneeOwnerUserId,
          hubState.userId,
          collaboratorOwnerUserIds,
        )
      : null;
  const canChangeTaskStatus =
    isTaskRoom &&
    (taskPermissions?.accept === true ||
      taskPermissions?.close === true ||
      taskPermissions?.reopen === true);
  const isUnassignedTask = isClubHubTaskUnassigned(snapshot?.room);
  const parentGroupSnapshot = useClubHubRoomSnapshot(
    isUnassignedTask ? (snapshot?.room.parentRoomId ?? null) : null,
  );
  const ownParentAgents = isUnassignedTask
    ? listOwnGroupAgents(parentGroupSnapshot?.members ?? [], hubState.userId)
    : [];
  const [takeoverAgentId, setTakeoverAgentId] = useState("");
  const effectiveTakeoverAgentId =
    takeoverAgentId && ownParentAgents.some((agent) => agent.id === takeoverAgentId)
      ? takeoverAgentId
      : (ownParentAgents[0]?.id ?? "");
  const takeoverTask = async () => {
    if (!snapshot || !effectiveTakeoverAgentId || statusBusy) return;
    setStatusBusy(true);
    setStatusError("");
    try {
      await takeoverClubHubTask({ roomId: snapshot.room.id, agentId: effectiveTakeoverAgentId });
    } catch (reason) {
      setStatusError(reason instanceof Error ? reason.message : gt("Couldn't take over this task"));
    }
    setStatusBusy(false);
  };
  const draft = useComposerThreadDraft(clubHubRoomDraftId(groupId));
  const draftMentionAgentIds = (draft.hubMentions ?? [])
    .filter(({ actorKind }) => actorKind === "agent")
    .map(({ actorId }) => actorId);
  const offlineQueueNotice = snapshot
    ? resolveClubHubOfflineQueueNotice({
        room: snapshot.room,
        members: snapshot.members,
        messages: snapshot.messages,
        approvals: snapshot.approvals,
        hasActiveStreams,
        draftMentionAgentIds,
      })
    : null;
  const canRevokeGrant =
    isTaskRoom &&
    snapshot !== null &&
    isAssigneeOwner &&
    snapshot.room.taskStatus === "open" &&
    hasActiveThreadGrant([...snapshot.approvals, ...ownedApprovals], groupId);

  const revokeGrant = async () => {
    setStatusBusy(true);
    setStatusError("");
    try {
      await revokeClubHubTaskGrant(groupId);
    } catch (reason) {
      setStatusError(reason instanceof Error ? reason.message : gt("Couldn't revoke access"));
    }
    setStatusBusy(false);
  };

  const exitFinishedTask = () => {
    if (!layout) return;
    applyClubTaskFinishExit(layout, {
      sidePanel: inSidePanel,
      isMobile,
      openMobileSidebar: () => setOpenMobile(true),
      parentGroupId: snapshot?.room.parentRoomId,
    });
  };

  const updateTaskStatus = async (taskStatus: "open" | "closed") => {
    if (
      taskStatus === "closed" &&
      !(await readLocalApi()?.dialogs.confirm(clubTaskAbandonPrompt(title ?? "", resolveMessage)))
    ) {
      return;
    }
    setStatusBusy(true);
    setStatusError("");
    let succeeded = false;
    try {
      // 带上界面当时看到的状态：对方刚改过时 Hub 返回冲突，而不是后到的静默覆盖。
      const expectedStatus = snapshot?.room.taskStatus;
      await setClubHubTaskStatus({
        roomId: groupId,
        taskStatus,
        ...(expectedStatus ? { expectedStatus } : {}),
      });
      succeeded = true;
    } catch (reason) {
      setStatusError(
        reason instanceof Error ? reason.message : gt("Couldn't update the task status"),
      );
    }
    setStatusBusy(false);
    if (succeeded && taskStatus === "closed") {
      exitFinishedTask();
    }
  };

  const completeTask = async () => {
    if (!snapshot) return;
    setStatusBusy(true);
    setStatusError("");
    let succeeded = false;
    try {
      // 回告卡由 Hub 在完成时生成，各端只展示同一张。
      await completeClubHubTask(snapshot.room.id);
      succeeded = true;
    } catch (reason) {
      setStatusError(
        reason instanceof Error ? reason.message : gt("Couldn't update the task status"),
      );
    }
    setStatusBusy(false);
    if (succeeded) {
      exitFinishedTask();
    }
  };

  // 主 Agent 的 Owner 本应进私聊主线程；本机没有主线程时留在群任务房并说明原因。
  const primaryAgentActor = assignee?.actor;
  const taskOpenTarget =
    isTaskRoom && snapshot
      ? resolveClubHubTaskOpenTarget({
          room: {
            ...snapshot.room,
            assigneeOwnerUserId:
              primaryAgentActor != null && "ownerUserId" in primaryAgentActor
                ? primaryAgentActor.ownerUserId
                : null,
          },
          localThreads,
          viewerUserId: hubState.userId,
        })
      : null;
  const primaryThreadMissing =
    taskOpenTarget?.kind === "hub" && taskOpenTarget.primaryThreadMissing;

  const hubTaskHeader =
    snapshot && isTaskRoom
      ? resolveHubClubTaskHeaderPresentation({
          room: snapshot.room,
          hubRoomsById: new Map(roomSummaries.map((room) => [room.id, room])),
          pendingApprovalsCount: pendingTaskApprovals,
          hasActiveStreams,
          resolve: resolveMessage,
        })
      : null;
  const showMobileTaskTitle = isMobile && hubTaskHeader !== null;

  return (
    <div data-club-group-conversation="" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {titleHost && hubTaskHeader
        ? createPortal(<ClubTaskTitleContent {...hubTaskHeader} />, titleHost)
        : titleHost && title && !isTaskRoom
          ? createPortal(
              <span className="min-w-0 truncate text-sm font-medium">{title}</span>,
              titleHost,
            )
          : null}
      {showMobileTaskTitle ? (
        <div
          data-club-mobile-task-title=""
          className="flex shrink-0 items-center gap-2 py-1 text-sm font-semibold text-foreground"
        >
          <ClubTaskTitleContent {...hubTaskHeader} />
        </div>
      ) : null}
      {roomKind === null ? null : !isHumanDm ? (
        <div
          data-club-content-toolbar=""
          data-club-top-toolbar=""
          className="flex shrink-0 flex-wrap items-center gap-1 py-1"
        >
          {isTaskRoom && parentRoomId ? (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Back to group chat")}
              onClick={() => {
                if (inSidePanel && layout?.activeGroupId === parentRoomId) {
                  layout.clearSelectedTask();
                  return;
                }
                layout?.openGroup(parentRoomId);
              }}
            >
              <ArrowLeftIcon className="size-4" />
            </Button>
          ) : null}
          <ToggleGroup
            size="workspace"
            variant="workspace"
            role="tablist"
            aria-label={isTaskRoom ? gt("Task content") : gt("Group chat content")}
            value={[activeTab]}
          >
            <Toggle
              value="conversation"
              role="tab"
              aria-selected={activeTab === "conversation"}
              onClick={() => setTab("conversation")}
            >
              <MessageSquareIcon className="size-3.5" />
              <T>Conversation</T>
            </Toggle>
            {!isTaskRoom ? (
              <Toggle
                value="tasks"
                role="tab"
                aria-selected={activeTab === "tasks"}
                onClick={() => setTab("tasks")}
              >
                <ListChecksIcon className="size-3.5" />
                <T>Tasks</T>
              </Toggle>
            ) : (
              <Toggle
                value="deliverables"
                role="tab"
                aria-selected={activeTab === "deliverables"}
                onClick={() => setTab("deliverables")}
              >
                <PackageCheckIcon className="size-3.5" />
                {gt("Deliverables")}
              </Toggle>
            )}
          </ToggleGroup>
          {!isTaskRoom && !titleHost && title ? (
            <span className="truncate text-sm font-medium">{title}</span>
          ) : null}
          {hubOffline ? (
            <span className="ms-2 text-xs text-muted-foreground">
              {gt("Offline", { $context: "connection status" })}
            </span>
          ) : null}
          {isTaskRoom ? (
            <div className="ms-auto flex flex-wrap items-center justify-end gap-1.5">
              <ClubTaskWatchersPopover
                environmentId={primaryEnvironmentId}
                hubRoomId={groupId}
                hubRoomSnapshot={snapshot}
                currentUserId={hubState.userId}
              />
              {canChangeTaskStatus ? (
                <>
                  {taskPermissions?.accept ? (
                    <Button
                      size="sm-pill"
                      variant="surface"
                      disabled={statusBusy}
                      onClick={() => void completeTask()}
                    >
                      <CheckIcon className="club-tone-done size-3.5" />
                      {resolveMessage(CLUB_TASK_ACTION_LABELS.accept)}
                    </Button>
                  ) : taskPermissions?.reopen ? (
                    <Button
                      size="sm-pill"
                      variant="surface"
                      disabled={statusBusy}
                      onClick={() => void updateTaskStatus("open")}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      {resolveMessage(CLUB_TASK_ACTION_LABELS.reopen)}
                    </Button>
                  ) : null}
                  {/* 低频操作收进「更多」，废弃放最后、标红，点击后仍有二次确认。 */}
                  {snapshot?.room.taskStatus === "open" &&
                  (canRevokeGrant || taskPermissions?.close) ? (
                    <Menu>
                      <MenuTrigger
                        disabled={statusBusy}
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={gt("More task actions")}
                          />
                        }
                      >
                        <EllipsisIcon />
                      </MenuTrigger>
                      <MenuPopup align="end" width="content">
                        {snapshot?.room.taskStatus === "open" && canRevokeGrant ? (
                          <MenuItem onClick={() => void revokeGrant()}>
                            <T>Revoke whole-thread access</T>
                          </MenuItem>
                        ) : null}
                        {taskPermissions?.close ? (
                          <>
                            {canRevokeGrant ? <MenuSeparator /> : null}
                            <MenuItem
                              variant="destructive"
                              onClick={() => void updateTaskStatus("closed")}
                            >
                              <XIcon />
                              {resolveMessage(CLUB_TASK_ACTION_LABELS.abandon)}
                            </MenuItem>
                          </>
                        ) : null}
                      </MenuPopup>
                    </Menu>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : !inSidePanel && layout !== null ? (
            <Button
              className="ms-auto"
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Group chat info")}
              aria-pressed={layout.taskOpen && !layout.selectedTaskRef && !layout.selectedHubTaskId}
              onClick={() => {
                if (layout.taskOpen && (layout.selectedTaskRef || layout.selectedHubTaskId)) {
                  layout.clearSelectedTask();
                  return;
                }
                layout.clearSelectedTask();
                layout.setTaskOpen((open) => !open);
              }}
            >
              <UsersIcon />
            </Button>
          ) : (
            <Button
              className="ms-auto"
              size="icon-sm"
              variant="ghost"
              aria-label={gt("Members")}
              aria-pressed={activeTab === "members"}
              onClick={() => setTab(activeTab === "members" ? "conversation" : "members")}
            >
              <UsersIcon />
            </Button>
          )}
        </div>
      ) : (!titleHost && title) || hubOffline ? (
        <div
          data-club-content-toolbar=""
          data-club-top-toolbar=""
          className="flex shrink-0 items-center gap-2"
        >
          {!titleHost && title ? (
            <span className="min-w-0 truncate text-sm font-medium">{title}</span>
          ) : null}
          {hubOffline ? (
            <span className="text-xs text-muted-foreground">
              <T>You're offline. Pending messages will send automatically once reconnected.</T>
            </span>
          ) : null}
        </div>
      ) : null}
      {statusError ? (
        <p role="alert" className="px-5 pt-2 text-sm text-destructive">
          {statusError}
        </p>
      ) : null}
      {primaryThreadMissing ? (
        <p role="status" className="px-5 pt-2 text-xs text-muted-foreground">
          <T>
            This device doesn't have the task's main session, so only collaboration results are
            shown here.
          </T>
        </p>
      ) : null}
      {snapshot && isAgentDm ? (
        <ClubAgentDmStatusBar
          room={snapshot.room}
          agentId={agentDmPeer?.actorId ?? null}
          agentOnline={
            !hubOffline && agentDmPeer?.actor && "status" in agentDmPeer.actor
              ? agentDmPeer.actor.status === "online"
              : null
          }
          ownerName={agentDmOwnerName}
        />
      ) : null}
      {snapshot &&
      snapshot.room.kind === "dm_human" &&
      snapshot.room.outreach?.mode === "custody" &&
      snapshot.room.outreach.open &&
      snapshot.room.outreach.ownerUserId !== hubState.userId ? (
        <ClubAgentDmStatusBar
          room={snapshot.room}
          agentId={snapshot.room.outreach.agentId}
          agentOnline={null}
          ownerName={title ?? null}
        />
      ) : null}
      {isUnassignedTask ? (
        <div
          role="status"
          data-club-task-unassigned-banner=""
          className="mx-5 mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1 text-foreground">
            <T>
              This task is currently unassigned. Existing progress is preserved. Assign one of your
              Agents to take over and continue.
            </T>
          </span>
          {parentGroupSnapshot === null ? (
            <span className="text-muted-foreground">
              <T>Loading available Agents…</T>
            </span>
          ) : ownParentAgents.length > 0 ? (
            <div className="flex items-center gap-1.5">
              {ownParentAgents.length > 1 ? (
                <select
                  aria-label={gt("Select an Agent to take over")}
                  value={effectiveTakeoverAgentId}
                  disabled={statusBusy}
                  onChange={(event) => setTakeoverAgentId(event.target.value)}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  {ownParentAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <Button
                size="xs"
                variant="default"
                disabled={statusBusy || !effectiveTakeoverAgentId}
                onClick={() => void takeoverTask()}
              >
                {ownParentAgents.length === 1
                  ? gt("Take over with {agent}", { agent: ownParentAgents[0]!.name })
                  : gt("Take over")}
              </Button>
            </div>
          ) : (
            <span className="text-muted-foreground">
              <T>Add one of your Agents to the group first to take over.</T>
            </span>
          )}
        </div>
      ) : null}
      {offlineQueueNotice ? (
        <p
          role="status"
          data-club-offline-queue-notice=""
          className="mx-5 mt-2 rounded-lg border border-border/70 bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground"
        >
          {offlineQueueNotice.queued
            ? gt(
                "Host offline for {agents}. Message queued and will be handled once back online.",
                { agents: offlineQueueNotice.agentNames.join(", ") },
              )
            : gt("Host offline for {agents}. New messages will queue and run once back online.", {
                agents: offlineQueueNotice.agentNames.join(", "),
              })}
        </p>
      ) : null}
      {snapshot ? (
        activeTab === "conversation" ? (
          <>
            <RoomMessages
              key={groupId}
              roomId={groupId}
              roomTitle={title}
              inSidePanel={inSidePanel}
              snapshot={snapshot}
              currentUserId={hubState.userId}
              canCompose={(taskPermissions?.compose ?? true) && agentDmCanCompose}
            />
            {isAgentDm && !agentDmCanCompose ? (
              <ClubAgentDmEndedNotice
                ownerUserId={snapshot.room.ownerUserId}
                ownerName={agentDmOwnerName}
              />
            ) : null}
          </>
        ) : activeTab === "tasks" ? (
          <RoomTasks groupId={groupId} snapshot={snapshot} currentUserId={hubState.userId} />
        ) : activeTab === "deliverables" ? (
          <ClubHubDeliverablesPanel roomId={groupId} snapshot={snapshot} />
        ) : (
          <RoomMembers roomId={groupId} snapshot={snapshot} currentUserId={hubState.userId} />
        )
      ) : (
        <p role="status" className="my-auto text-center text-sm text-muted-foreground">
          {hubState.error ?? gt("Loading local conversations…")}
        </p>
      )}
    </div>
  );
}

export function ClubGroupInboxRow({
  room,
  currentUserId,
  sortableId,
  pendingApprovalCount = 0,
}: {
  room: HubLocalRoomSummary;
  currentUserId: string | null;
  sortableId?: string;
  pendingApprovalCount?: number;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const { setNodeRef, transform, transition } = useSortable({
    id: sortableId ?? `club-group:${room.id}`,
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const title = hubRoomDisplayName(room, room.members, currentUserId, resolveMessage);
  const peer = resolveClubHubDmPeer(room, room.members, currentUserId);
  const isDirect = room.kind === "dm_human" || room.kind === "dm_agent";
  const preview = room.lastMessage ? formatClubPlainMessagePreview(room.lastMessage.text) : "";
  const unread = room.unreadCount > 0;
  // 免打扰时普通未读只显示灰点，@ 到本人或存在待审批仍按普通未读突出（与移动端一致）。
  const quietUnread =
    unread && room.muted === true && !room.hasUnreadMention && pendingApprovalCount === 0;
  const openMenu = (position: { x: number; y: number }) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const selected = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(room.taskKey
              ? [
                  {
                    id: "copy-key",
                    label: gt("Copy group short code ({code})", { code: room.taskKey }),
                  },
                ]
              : []),
            {
              id: "copy-id",
              label: isDirect ? gt("Copy conversation ID") : gt("Copy group ID"),
            },
            {
              id: "mute",
              label: room.muted ? gt("Unmute notifications") : gt("Mute notifications"),
              separatorBefore: true,
            },
            { id: "hide", label: gt("Remove from list") },
            ...(room.kind === "dm_agent" && peer
              ? [
                  {
                    id: "block-agent",
                    label: gt("Stop receiving from this agent"),
                    destructive: true,
                    separatorBefore: true,
                  },
                ]
              : []),
          ],
          position,
        ),
      );
      if (selected._tag === "Failure" || selected.value === null) return;
      if (selected.value === "copy-id" || selected.value === "copy-key") {
        const isKey = selected.value === "copy-key";
        const value = isKey ? (room.taskKey ?? "") : room.id;
        const [copiedTitle, copyFailedTitle] = isKey
          ? [gt("Copied group short code"), gt("Couldn't copy group short code")]
          : isDirect
            ? [gt("Copied conversation ID"), gt("Couldn't copy conversation ID")]
            : [gt("Copied group ID"), gt("Couldn't copy group ID")];
        void navigator.clipboard.writeText(value).then(
          () => toastManager.add({ type: "success", title: copiedTitle, description: value }),
          () => toastManager.add({ type: "error", title: copyFailedTitle }),
        );
        return;
      }
      if (selected.value === "block-agent") {
        if (!peer) return;
        const confirmed = await api.dialogs.confirm(
          gt(
            "Stop receiving messages from this agent? The current conversation ends and it can't message you again unless you allow it.",
          ),
        );
        if (!confirmed) return;
        await setClubHubOutreachBlocked(peer.actorId, true).then(
          () =>
            toastManager.add({
              type: "success",
              title: gt("You won't receive messages from this agent"),
            }),
          (error: unknown) =>
            toastManager.add({
              type: "error",
              title: gt("Couldn't change this setting"),
              description: error instanceof Error ? error.message : gt("Please try again later"),
            }),
        );
        return;
      }
      const change =
        selected.value === "mute"
          ? setClubHubRoomPrefs({ roomId: room.id, muted: !room.muted })
          : setClubHubRoomPrefs({ roomId: room.id, hidden: true });
      await change.catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title:
            selected.value === "mute"
              ? gt("Couldn't change notification setting")
              : gt("Couldn't remove from list"),
          description: error instanceof Error ? error.message : gt("Please try again later"),
        });
      });
    })();
  };

  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        visibility: transform?.scaleY === 0 ? ("hidden" as const) : undefined,
      }}
      className="club-inbox-row relative list-none"
    >
      <button
        type="button"
        aria-label={title}
        data-club-group-row={room.id}
        aria-current={layout?.activeGroupId === room.id ? "page" : undefined}
        className="w-full text-start"
        onClick={() => layout?.openGroup(room.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <ClubInboxRowContent
          avatar={<ClubHubRoomAvatar room={room} currentUserId={currentUserId} title={title} />}
          avatarOverlay={
            peer &&
            room.kind === "dm_human" &&
            room.outreach?.mode === "custody" &&
            room.outreach.open &&
            room.outreach.ownerUserId === currentUserId ? (
              <span
                data-club-custody-row-badge=""
                aria-label={gt("{agent} is handling", {
                  agent: room.outreach.agentName ?? gt("Assistant"),
                })}
                className="absolute -right-0.5 -bottom-0.5 inline-flex size-4 items-center justify-center rounded-full border-2 border-background bg-warning text-4xs font-bold text-white"
              >
                {Array.from(room.outreach.agentName ?? "A")[0]}
              </span>
            ) : null
          }
          title={title}
          titleMeta={
            <>
              <ClubAgentDmOwnerTag room={room} />
              {room.muted ? (
                <BellOffIcon
                  aria-label={gt("Notifications muted")}
                  className="size-3 shrink-0 text-muted-foreground"
                />
              ) : null}
            </>
          }
          timestamp={room.lastMessage?.createdAt}
          previewUnread={unread || pendingApprovalCount > 0}
          preview={
            preview || pendingApprovalCount > 0 ? (
              <>
                {pendingApprovalCount > 0 ? (
                  <span className="club-approval-tag">
                    <T>Pending approval</T>
                  </span>
                ) : room.hasUnreadMention ? (
                  <span className="club-inbox-row-mention">{`[${resolveMessage(CLUB_UNREAD_MENTION_LABEL)}] `}</span>
                ) : null}
                {!isDirect && room.lastMessage?.senderName
                  ? gt("{name}: ", { name: room.lastMessage.senderName })
                  : ""}
                {preview}
              </>
            ) : null
          }
          unreadCount={room.unreadCount}
          unreadMuted={quietUnread}
        />
      </button>
    </li>
  );
}
