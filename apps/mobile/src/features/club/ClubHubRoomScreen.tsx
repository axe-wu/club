import { autolinkClubThreads, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { HistoryControl } from "../../components/ui/HistoryControl";
import { resolveClubHubAgentThread } from "@t3tools/client-runtime/club-hub-tasks";
import { canViewTaskAgentFullSession } from "@t3tools/client-runtime/club-task-presentation";
import { clubTaskReferenceLabel } from "./clubTaskHeaderCode";
import { forwardClubMessage } from "./clubMessageForwardRequest";
import { matchComposerClubTaskItems } from "@t3tools/client-runtime/composer-club-task-items";
import { detectComposerTrigger, replaceTextRange } from "@t3tools/shared/composerTrigger";
import {
  clubHubAttachmentLimitMessage,
  splitClubHubLiveHtml,
  splitClubHubSkillShareAttachment,
} from "@t3tools/client-runtime/club-hub-attachments";
import {
  canTargetEndClubOutreach,
  clubAgentDmCanCompose,
  clubAgentDmOwnerLabel,
  clubAgentDmPeer,
  clubOutreachColleagueBudgetLabel,
} from "@t3tools/client-runtime/club-hub-outreach";
import { continueComposerListAfterNewline } from "@t3tools/client-runtime/composer-list-continuation";
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  CLUB_ROOM_MEMORY_MAX_BYTES,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_ATTACHMENTS,
  type ClubMemory,
  type HubAgentApproval,
  type HubAgentApprovalScope,
  type HubLocalMessage,
  type HubLocalRoomSummary,
  type HubRoom,
  type HubRoomMemoryRequest,
  readHubSkillShareCard,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  isRemovedHubAgentMember,
  activeHubMentionQuery,
  activeTaskCollaboratorOwnerUserIds,
  buildClubHubTaskDispatchMessage,
  groupApprovalsByRequestSeq,
  groupReactionsByMessage,
  groupTaskCardFollowUps,
  groupTasksBySourceSeq,
  hubTaskPermissions,
  isClubHubTaskUnassigned,
  listOwnGroupAgents,
  parseTaskCardBody,
  replaceHubMentionQuery,
  resolveClubHubOfflineQueueNotice,
  taskCardFollowUpKey,
  type OwnGroupAgent,
  type ParsedTaskCardBody,
} from "@t3tools/client-runtime/club-hub-collab";
import { findOriginLocalGroupThread } from "@t3tools/client-runtime/club-local-group";
import {
  CLUB_HUB_TASK_RELATION_MESSAGES,
  approvalTaskRoomIds,
  clubHubTaskRelation,
  collectClubLocalRuntimePendingApprovals,
  collectOwnedClubAgentIds,
  collectPendingOwnerApprovalTaskRoomIds,
  extractClubHubTaskRoomId,
  formatClubHubRoomTaskCode,
  formatClubTaskCode,
  hubRoomDisplayName,
  isClubHubTaskRelevantToUser,
  listPendingOwnerApprovals,
  loadOlderMessagesUntilSeq,
  recappedTaskRoomIds,
  resolveClubHubTaskCardParticipants,
  resolveClubHubTaskStatus,
  selectClubRoomPendingLocalRuntimeThreads,
} from "@t3tools/client-runtime/club-hub-tasks";
import {
  clubRoomComposerPlaceholder,
  clubNameMatcher,
  clubRoomSupportsMentions,
  rebaseHubDraftMentions,
  removeHubDraftMention,
  resolveComposerMentions,
} from "@t3tools/client-runtime/club-hub-mentions";
import {
  CLUB_TASK_ACTION_LABELS,
  clubTaskAbandonConfirm,
} from "@t3tools/client-runtime/club-task-labels";
import {
  compareClubTaskRowsDesc,
  isClubHubTaskUnread,
  resolveClubHubTaskActivityTimestamp,
  resolveClubHubTaskOpenTarget,
} from "@t3tools/client-runtime/club-task-presentation";
import {
  collectHubRoomUnreadJumpTargets,
  computeUnreadJumpPills,
  markVisibleUnreadTargetsSeen,
  resolveOrderRangeTargetPositions,
  resolveSliceOrderRange,
  unreadJumpPillsEqual,
  type UnreadJumpPillModel,
  type UnreadJumpViewportPosition,
} from "@t3tools/client-runtime/unread-jump";
import {
  KeyboardAwareLegendList,
  useKeyboardChatComposerInset,
  useKeyboardScrollToEnd,
} from "@legendapp/list/keyboard";
import type { LegendListRef } from "@legendapp/list/react-native";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Haptics from "expo-haptics";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Keyboard,
  Linking,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
  type ViewInstance,
} from "react-native";
import { useClubPaneWidth } from "./useClubPaneWidth";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorSelection,
} from "../../components/ComposerEditor";
import { m as resolveMessage } from "../../i18n/messages";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ClubText as Text } from "./ClubText";
import { ClubTaskHeaderTitle } from "./ClubTaskHeaderTitle";
import { CLUB_FONT_SIZE } from "./clubType";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { SearchField } from "../../components/ui/SearchField";
import { Sheet } from "../../components/ui/Sheet";
import { useBarOverlap } from "../../components/ui/useBarInset";
import {
  convertPastedImagesToAttachments,
  pickComposerFiles,
  pickComposerImages,
  removePersistedComposerAttachmentFile,
  type DraftComposerAttachment,
} from "../../lib/composerImages";
import { ComposerAttachmentButton } from "../threads/ComposerAttachmentButton";
import { ComposerAttachmentStrip } from "../../components/ComposerAttachmentStrip";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  ComposerDictationCancelAction,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { hasWideMarkdownBlock } from "../../lib/wideMarkdownBlocks";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useLegendListLanding } from "../../lib/useLegendListLanding";
import { formatClubDisplayTime, startsClubTimeCluster } from "../threads/messageTimestamp";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { useWorkspaceState } from "../../state/workspace";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  removeComposerDraftAttachment,
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { ClubStandaloneMarkdownContent } from "../threads/AssistantMarkdown";
import { ClubMemoryRequestCard } from "../threads/ClubRequestCards";
import { CLUB_TASK_SEGMENT_HEIGHT, ClubTaskSegmentBar } from "./ClubDeliverablesView";
import { ClubHubDeliverablesView } from "./ClubHubDeliverablesView";
import { ClubHubLiveHtml } from "./ClubHubLiveHtml";
import { ClubHubReplyExtras } from "./ClubHubReplyExtras";
import { ClubSkillShareCard } from "./ClubSkillShareCard";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FloatingWorkingControl, type FloatingJumpPill } from "../threads/floating-working-control";
import { ClubAvatar } from "./ClubAvatarView";
import {
  addClubHubMembers,
  answerClubHubRoomMemoryRequest,
  clubHubOutreaches,
  createClubHubRoom,
  getClubHubKnownUser,
  useClubHubOutreachAgentBlocked,
  completeClubHubTask,
  decideClubHubApproval,
  dissolveClubHubRoom,
  getClubHubRoomMemory,
  hubMessageText,
  listClubHubRoomMemoryRequests,
  loadOlderClubHubMessages,
  markClubHubRoomRead,
  putClubHubRoomMemory,
  refreshClubHubRoom,
  removeClubHubRoomMember,
  retryClubHubMessage,
  discardClubHubMessage,
  cancelQueuedClubHubMessage,
  revokeClubHubTaskGrant,
  searchClubHubAgents,
  searchClubHubUsers,
  sendClubHubMessage,
  enqueueClubHubAttachmentMessage,
  setClubHubTaskStatus,
  takeoverClubHubTask,
  toggleClubHubReaction,
  updateClubHubRoom,
  useClubHubActiveStreamRoomIds,
  useClubHubActiveTaskGrant,
  useClubHubHealth,
  useClubHubPendingApprovals,
  useClubHubRoomIndicators,
  useClubHubRoomLoadError,
  useClubHubRoomMemoryRevision,
  useClubHubRoomSnapshot,
  useClubHubStreamRows,
  useClubHubStreamText,
  useClubHubRooms,
  type HubStreamRow,
  type HubRoomIndicator,
} from "./clubHubClient";
import {
  resolveClubHubRoomConnectionStatus,
  useDebouncedClubConnectionLabel,
} from "./clubConnectionStatus";
import {
  hubTaskStatusLabel,
  isHubMentionHref,
  linkHubMentionsInMarkdown,
  linkHubMentionsInMarkdownCached,
} from "./clubHubRoomPresentation";
import { useClubAccountAuth } from "./clubAccountAuth";
import { ClubComposerSurface } from "./ClubComposerSurface";
import { ClubChatTimeSeparator } from "./ClubChatTimeSeparator";
import { ClubHubMessageAttachments } from "./ClubHubRoomAttachments";
import { ClubLocalRuntimeApprovalItem } from "./ClubParticipantPendingRequests";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { clubHubTaskDisplayStatus, stripClubMarkdownPreview } from "./clubTaskPresentation";
import { ClubTaskCardFace, ClubTaskStatusLine } from "./ClubTasksScreen";
import { ClubTaskStatusIcon } from "./ClubTaskStatusIcon";
import {
  CLUB_HISTORY_START_REACHED_THRESHOLD,
  resolveAutoLoadAnchorAfterCompletion,
  shouldRearmTopHistoryAutoLoad,
  shouldTriggerTopHistoryLoad,
} from "./clubHistoryAutoLoad";
import { clubMobileSpacing, useClubMobilePalette } from "./clubTheme";
import {
  CLUB_MESSAGE_AVATAR_GAP,
  CLUB_MESSAGE_AVATAR_SIZE,
  CLUB_MESSAGE_FAR_GUTTER,
  clubShowOwnAvatarPreference,
  computeClubBubbleWidths,
  resolveClubOwnAvatarSlot,
} from "./clubMessageLayout";
import { buildClubMessageMenuActions, parseClubMessageMenuEvent } from "./clubMessageMenu";
import { ClubMessageTextSelectionSheet } from "./ClubMessageTextSelectionSheet";
import { mobilePreferencesAtom } from "../../state/preferences";
import { AsyncResult } from "effect/reactivity";
import { useClubBackToList } from "./useClubBackToList";
import { getActiveClubHubUrl } from "./clubHubEnvironment";

const NO_OP = () => undefined;
// 32pt 图标按钮四周各扩 6pt、30pt 胶囊按钮上下各扩 7pt，触控区不小于 44pt。
const ICON_BUTTON_HIT_SLOP =
  Platform.OS === "android"
    ? ({ top: 8, bottom: 8, left: 8, right: 8 } as const)
    : ({ top: 6, bottom: 6, left: 6, right: 6 } as const);
const ICON_VERTICAL_HIT_SLOP =
  Platform.OS === "android" ? ({ top: 8, bottom: 8 } as const) : ({ top: 6, bottom: 6 } as const);
const PILL_HIT_SLOP =
  Platform.OS === "android" ? ({ top: 9, bottom: 9 } as const) : ({ top: 7, bottom: 7 } as const);

/** 成员入口与成员弹窗标题：私聊不称「群成员」。 */
function hubRoomMembersTitle(kind: string | undefined): string {
  if (kind === "dm_human" || kind === "dm_agent") return msg("Chat members ({count})");
  if (kind === "task") return msg("Task members ({count})");
  return msg("Group members ({count})");
}

// 与私聊 ThreadFeedScrollView 相同：iOS 注册到导航栏以保留滚动边缘模糊。
function HubRoomScrollView(props: ComponentPropsWithRef<typeof Animated.ScrollView>) {
  return (
    <NativeScrollViewMarker style={{ flex: 1 }}>
      <Animated.ScrollView {...props} />
    </NativeScrollViewMarker>
  );
}

// 与私聊 ThreadFeed 一致：停在底部时，新消息、流式增量、行高变化与列表尺寸变化（键盘、审批条）都保持贴底。
const HUB_ROOM_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

/** 群聊头像列；连续消息隐藏头像时仍保留这列宽度对齐气泡。 */
const HUB_AVATAR_SIZE = CLUB_MESSAGE_AVATAR_SIZE;
const HUB_AVATAR_GAP = CLUB_MESSAGE_AVATAR_GAP;

const WIDE_MARKDOWN_BLOCK_OPTIONS = {
  // iOS blockquotes and selectable text measure separately; definite bubble width matches UIKit's drawing width.
  includeBlockquotes: Platform.OS === "ios",
  includeOrderedLists: Platform.OS === "android",
} as const;

function LiveReply({
  stream,
  render,
}: {
  stream: HubStreamRow;
  render: (stream: HubStreamRow, text: string) => ReactNode;
}) {
  const text = useClubHubStreamText(stream.roomId, stream.runId);
  return render(stream, text);
}

type HubFeedItem =
  | { readonly kind: "message"; readonly message: HubLocalMessage }
  | { readonly kind: "stream"; readonly stream: HubStreamRow };

export type ClubHubRoomRouteProps = StaticScreenProps<{
  readonly roomId: string;
  readonly focusSeq?: string | number | undefined;
}>;

/** 审批条默认展开的条数，更多请求折叠为「还有 N 条」。 */
const APPROVAL_DOCK_COLLAPSED_COUNT = 1;
const HUB_COMPOSER_INSET = 6;
const HUB_COMPOSER_MIN_HEIGHT = 32;
const HUB_COMPOSER_MAX_HEIGHT = 128;
const HUB_COMPOSER_TEXT_STYLE = { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22 } as const;

interface ResolvedMember {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly agentOwnerUserId?: string | undefined;
  readonly mentionable?: boolean | undefined;
  readonly online?: boolean | undefined;
  /** Owner 已删除的 Agent：保留用于历史消息显示名字，不进 @ 候选和成员列表。 */
  readonly removed?: boolean | undefined;
}

async function enqueueHubAttachmentDraft(
  input: Omit<Parameters<typeof enqueueClubHubAttachmentMessage>[0], "clientMsgId" | "files">,
  attachments: readonly DraftComposerAttachment[],
) {
  const files = attachments.map((attachment) => {
    const uri = attachment.fileUri;
    const dataUrl =
      !uri && attachment.type === "image"
        ? (attachment.dataUrl ?? attachment.previewUri)
        : undefined;
    if (!uri && !dataUrl) {
      throw new Error(resolveMessage(msg("Couldn't read the attachment")));
    }
    return {
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      ...(uri ? { uri } : {}),
      ...(dataUrl ? { dataUrl } : {}),
    };
  });
  await enqueueClubHubAttachmentMessage({ ...input, files });
}

function parseRouteFocusSeq(value: string | number | undefined): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function ClubHubRoomScreen(props: ClubHubRoomRouteProps) {
  return <ClubHubRoomScreenBody key={props.route.params.roomId} {...props} />;
}

function ClubHubRoomScreenBody(props: ClubHubRoomRouteProps) {
  const backToList = useClubBackToList();
  const resolveText = useMessages();
  const resolveMessage = resolveText;
  const gt = useGT();
  const roomId = props.route.params.roomId;
  const routeFocusSeq = parseRouteFocusSeq(props.route.params.focusSeq);
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const goBackToWorkspace = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const openPullRequest = useOpenPullRequest();
  const openLinkedThread = useOpenLinkedThread();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 离开群聊页（含左滑返回）时平滑收起键盘
  useEffect(() => navigation.addListener("beforeRemove", () => Keyboard.dismiss()), [navigation]);
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const { themeAppearance } = useAppearancePreferences();
  const topInset = useBarOverlap();
  const nowMs = useNowMinuteMs();
  const clubAccount = useClubAccountAuth();
  const currentUserId = clubAccount.session?.user.id ?? null;

  const rooms = useClubHubRooms();
  const hubPendingApprovals = useClubHubPendingApprovals();
  const hubRoomIndicators = useClubHubRoomIndicators();
  const activeStreamRoomIds = useClubHubActiveStreamRoomIds();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const { environments, state: workspaceState } = useWorkspaceState();
  const hubHealth = useClubHubHealth();
  const ownedEnvironments = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const ownedAgentIds = useMemo(
    () => collectOwnedClubAgentIds(configs, ownedEnvironments),
    [configs, ownedEnvironments],
  );
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const fallbackOwner = clubAccount.session?.user
    ? {
        id: clubAccount.session.user.id,
        name: clubAccount.session.user.name,
        avatarUrl: clubAccount.session.user.avatarUrl ?? null,
      }
    : null;
  const localThreads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const readableEnvironments = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const viewableThreads = useMemo(() => {
    const connected = new Set(
      environments
        .filter(
          (env) =>
            env.connectionState === "connected" && readableEnvironments.has(env.environmentId),
        )
        .map((env) => env.environmentId),
    );
    return localThreads.filter((thread) => connected.has(thread.environmentId));
  }, [localThreads, environments, readableEnvironments]);
  const snapshot = useClubHubRoomSnapshot(roomId);
  const snapshotLoadError = useClubHubRoomLoadError(roomId);
  const streams = useClubHubStreamRows(roomId);
  const summaryRoom = useMemo(
    () => rooms.find((item) => item.id === roomId) ?? null,
    [rooms, roomId],
  );
  const room = snapshot?.room ?? summaryRoom;

  const resolvedMembers = useMemo<readonly ResolvedMember[]>(() => {
    if (snapshot) {
      return snapshot.members.map((member) => {
        const actor = member.actor;
        const agent = actor && "ownerUserId" in actor ? actor : null;
        return {
          actorKind: member.actorKind,
          actorId: member.actorId,
          name: actor?.name ?? member.actorId,
          avatarUrl: actor?.avatarUrl ?? null,
          ...(agent
            ? {
                agentOwnerUserId: agent.ownerUserId,
                mentionable: agent.mentionable,
                online: agent.status === "online",
                removed: isRemovedHubAgentMember(member),
              }
            : {}),
        };
      });
    }
    if (summaryRoom) {
      return summaryRoom.members.map((member) => ({
        actorKind: member.actorKind,
        actorId: member.actorId,
        name: member.name ?? member.actorId,
        avatarUrl: member.avatarUrl ?? null,
      }));
    }
    return [];
  }, [snapshot, summaryRoom]);

  const messages = useMemo(() => snapshot?.messages ?? [], [snapshot?.messages]);
  const reactions = useMemo(() => snapshot?.reactions ?? [], [snapshot?.reactions]);
  const approvals = useMemo(() => snapshot?.approvals ?? [], [snapshot?.approvals]);
  const hasMore = snapshot?.hasMore ?? false;
  const feedItems = useMemo<readonly HubFeedItem[]>(
    () => [
      ...messages.map((message) => ({ kind: "message" as const, message })),
      ...streams.map((stream) => ({ kind: "stream" as const, stream })),
    ],
    [messages, streams],
  );

  // 草稿走私聊同一套 composer 草稿存储，切走再回来、重启后都还在。
  const draftKey = `club-hub-room:${roomId}`;
  const composerDraft = useComposerDraft(draftKey);
  const { text: draft, attachments: draftFiles } = composerDraft;
  const selectedMentions = composerDraft.hubMentions ?? [];
  const enqueueInProgress = useRef(false);
  const [localSelection, setLocalSelection] = useState<ComposerEditorSelection | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [openedAt] = useState(() => Date.now());
  const activeHubUrl = getActiveClubHubUrl();
  const selection = localSelection
    ? {
        start: Math.min(localSelection.start, draft.length),
        end: Math.min(localSelection.end, draft.length),
      }
    : { start: draft.length, end: draft.length };
  const cursor = selection.end;
  const [editorContentHeight, setEditorContentHeight] = useState(0);
  const [claimingSeq, setClaimingSeq] = useState<number | null>(null);
  const [claimingFollowUpKey, setClaimingFollowUpKey] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<HubLocalMessage | null>(null);

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadOlderError, setLoadOlderError] = useState<string | null>(null);
  const loadingOlderRef = useRef(false);
  const lastAutoLoadOldestSeqRef = useRef<number | null>(null);
  const lastListScrollOffsetYRef = useRef<number | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const [membersSuspended, setMembersSuspended] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 订阅导航焦点事件，从任务页返回群聊时恢复挂起的群聊资料弹窗。
  useEffect(() => {
    return navigation.addListener("focus", () => {
      setMembersSuspended(false);
    });
  }, [navigation]);
  const [taskBusy, setTaskBusy] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [memoryRequestsState, setMemoryRequestsState] = useState<{
    readonly roomId: string;
    readonly items: readonly HubRoomMemoryRequest[];
  }>({ roomId: "", items: [] });
  const roomMemoryRevision = useClubHubRoomMemoryRevision(roomId);
  const [approvalDockExpanded, setApprovalDockExpanded] = useState(false);
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [ownAgents, setOwnAgents] = useState<readonly ResolvedMember[]>([]);
  const listRef = useRef<LegendListRef>(null);
  const composerOverlayRef = useRef<ViewInstance>(null);
  // 底部审批条 / 引用条 / 验收条 / 输入框整体浮在列表之上，其实测高度作为列表底部留白，键盘由列表自身处理。
  const { contentInsetEndAdjustment, onComposerLayout } = useKeyboardChatComposerInset(
    listRef,
    composerOverlayRef,
    64,
  );
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef });
  const [isAtEnd, setIsAtEnd] = useState(true);
  const inputRef = useRef<ComposerEditorHandle>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingScrollTargetRef = useRef<{
    readonly roomId: string;
    readonly seq: number;
  } | null>(null);
  const scrollRequestRef = useRef(0);
  const activeRoomRef = useRef(roomId);
  const hadSnapshotRoomRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 群聊被解散或成员被移出收到 room.left 后自动退出当前对话页。
  useEffect(() => {
    if (snapshot !== null) {
      hadSnapshotRoomRef.current = roomId;
      return;
    }
    if (hadSnapshotRoomRef.current === roomId) {
      hadSnapshotRoomRef.current = null;
      goBackToWorkspace();
    }
  }, [goBackToWorkspace, roomId, snapshot]);
  const roomsById = useMemo(() => new Map(rooms.map((item) => [item.id, item])), [rooms]);
  const isTaskRoom = room?.kind === "task";
  const [taskTab, setTaskTab] = useState<"conversation" | "deliverables">("conversation");
  const pendingOwnerApprovals = useMemo(
    () =>
      room?.kind === "group" || room?.kind === "task"
        ? listPendingOwnerApprovals(approvals, currentUserId)
        : [],
    [approvals, currentUserId, room?.kind],
  );
  const paneWidth = useClubPaneWidth();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const showOwnAvatar = clubShowOwnAvatarPreference(
    AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : null,
  );
  const bubbleWidths = computeClubBubbleWidths({
    contentWidth: paneWidth - clubMobileSpacing.page * 2,
    showOwnAvatar,
  });
  const selfBubbleMaxWidth = bubbleWidths.self;
  const otherBubbleMaxWidth = bubbleWidths.other;
  const [selectionText, setSelectionText] = useState<string | null>(null);
  const composerBottomInset = Math.max(insets.bottom, 10);
  // 键盘弹起时输入框贴在键盘上方 8pt，安全区留白藏到键盘之下。
  const composerKeyboardOffset = composerBottomInset - 8;

  const lastCommittedSeq = useMemo(() => {
    let maxSeq = 0;
    for (const message of messages) {
      if (message.seq !== null && message.seq > maxSeq) maxSeq = message.seq;
    }
    return maxSeq;
  }, [messages]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks latest committed Hub room seq read while room is open
  useEffect(() => {
    if (lastCommittedSeq > 0) {
      markClubHubRoomRead(roomId, lastCommittedSeq);
    }
  }, [roomId, lastCommittedSeq]);

  // 同事不该看到任务说法：外派私聊按「和某人的代理私聊」展示，Owner 不是成员，名字从已知用户里取。
  const agentDmPeer = room ? clubAgentDmPeer(room, resolvedMembers) : undefined;
  const agentDmOwnerName =
    room?.kind === "dm_agent" ? (getClubHubKnownUser(room.ownerUserId)?.name ?? null) : null;
  const agentDmBlocked = useClubHubOutreachAgentBlocked(agentDmPeer?.actorId);
  const agentDmEnded = room?.kind === "dm_agent" && !clubAgentDmCanCompose(room);
  // 快照与目录都未到达前无法判断是群聊还是私聊，标题用中性占位。
  const title = agentDmPeer
    ? agentDmPeer.name
    : room
      ? hubRoomDisplayName(room, resolvedMembers, currentUserId, resolveText)
      : gt("Chat");
  const parentRoom =
    room?.kind === "task" && room.parentRoomId
      ? (rooms.find((item) => item.id === room.parentRoomId) ?? null)
      : null;
  const openTaskCount = rooms.filter(
    (item) => item.kind === "task" && item.parentRoomId === roomId && item.taskStatus === "open",
  ).length;
  const localRuntimePendingByRoomId = useMemo(
    () =>
      collectClubLocalRuntimePendingApprovals(viewableThreads, undefined, ownedRuntimeFilter)
        .pendingCountByRoomId,
    [ownedRuntimeFilter, viewableThreads],
  );
  const childTaskRoomIds = useMemo(() => {
    if (room?.kind !== "group") return undefined;
    return new Set(
      rooms.flatMap((item) =>
        item.kind === "task" && item.parentRoomId === roomId ? [item.id] : [],
      ),
    );
  }, [room?.kind, roomId, rooms]);
  const pendingLocalRuntimeEntries = useMemo(
    () =>
      selectClubRoomPendingLocalRuntimeThreads({
        roomId,
        localThreads: viewableThreads,
        childTaskRoomIds,
        ...ownedRuntimeFilter,
      }),
    [childTaskRoomIds, ownedRuntimeFilter, roomId, viewableThreads],
  );
  const pendingTaskApprovalsCount = useMemo(() => {
    if (room?.kind !== "task") return 0;
    const ids = new Set<string>();
    for (const approval of approvals) {
      if (approval.status === "pending" && approval.taskRoomId === roomId) ids.add(approval.id);
    }
    for (const approval of hubPendingApprovals) {
      if (approval.status === "pending" && approval.taskRoomId === roomId) ids.add(approval.id);
    }
    return ids.size + (localRuntimePendingByRoomId.get(roomId) ?? 0);
  }, [approvals, hubPendingApprovals, localRuntimePendingByRoomId, room?.kind, roomId]);
  const taskResolvedStatus =
    room?.kind === "task"
      ? resolveClubHubTaskStatus({
          room,
          pendingApprovalsCount: pendingTaskApprovalsCount,
          hasActiveStreams: streams.length > 0,
        })
      : null;
  const taskDisplayStatus = taskResolvedStatus
    ? clubHubTaskDisplayStatus(taskResolvedStatus)
    : null;
  const openHubTask = (targetRoomId: string, fallbackRoom?: HubLocalRoomSummary) => {
    const targetRoom = fallbackRoom ?? roomsById.get(targetRoomId) ?? null;
    const target = targetRoom
      ? resolveClubHubTaskOpenTarget({
          room: targetRoom,
          localThreads,
          viewerUserId: currentUserId,
        })
      : null;
    if (target?.kind === "local-thread") {
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: target.thread.environmentId,
          threadId: target.thread.id,
        }),
      );
      return;
    }
    navigation.dispatch(StackActions.push("ClubHubRoom", { roomId: targetRoomId }));
  };
  const [noteOnlyBusy, setNoteOnlyBusy] = useState(false);
  const roomSummary = rooms.find((candidate) => candidate.id === roomId);
  const initialRoomLastReadSeq = roomSummary ? roomSummary.lastReadSeq : null;
  const [entryReadSeqState, setEntryReadSeqState] = useState<{
    readonly roomId: string;
    readonly seq: number | null;
  }>(() => ({ roomId, seq: initialRoomLastReadSeq }));
  if (
    entryReadSeqState.roomId !== roomId ||
    (entryReadSeqState.seq === null && initialRoomLastReadSeq !== null)
  ) {
    setEntryReadSeqState({ roomId, seq: initialRoomLastReadSeq });
  }
  const entryReadSeq =
    entryReadSeqState.roomId === roomId ? entryReadSeqState.seq : initialRoomLastReadSeq;
  const [seenJumpState, setSeenJumpState] = useState<{
    readonly roomId: string;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ roomId, ids: new Set() }));
  const seenJumpIds = seenJumpState.roomId === roomId ? seenJumpState.ids : new Set<string>();
  const [jumpPillsState, setJumpPillsState] = useState<{
    readonly roomId: string;
    readonly positions: ReadonlyMap<string, UnreadJumpViewportPosition>;
    readonly pills: readonly UnreadJumpPillModel[];
  }>(() => ({ roomId, positions: new Map(), pills: [] }));
  const jumpSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showCustodyStatusBar =
    room?.kind === "dm_human" &&
    room.outreach?.mode === "custody" &&
    room.outreach.open &&
    room.outreach.ownerUserId !== currentUserId;
  const custodyBudget =
    showCustodyStatusBar && room?.outreach
      ? clubOutreachColleagueBudgetLabel(room.outreach, nowMs, resolveText)
      : null;

  const handleCustodyNoteOnly = () => {
    const outreachId = room?.outreach?.id;
    if (!outreachId || noteOnlyBusy) return;
    setNoteOnlyBusy(true);
    void clubHubOutreaches
      .noteOnly(outreachId)
      .catch((reason: unknown) => {
        Dialog.alert(
          gt("Couldn't change this setting"),
          reason instanceof Error ? reason.message : gt("Please try again later"),
        );
      })
      .finally(() => {
        setNoteOnlyBusy(false);
      });
  };

  const agentDmBudget =
    room?.kind === "dm_agent" && room.outreach
      ? clubOutreachColleagueBudgetLabel(room.outreach, nowMs, resolveText)
      : null;
  const hubConnectionLabel = useDebouncedClubConnectionLabel(
    resolveClubHubRoomConnectionStatus(
      {
        networkStatus: workspaceState.networkStatus,
        hubHealth,
      },
      resolveText,
    ),
    { immediateClearKey: room?.lastSeq ?? 0 },
  );
  const [pendingTickMs, setPendingTickMs] = useState(() => Date.now());
  const nextPendingTransitionDelayMs = useMemo(() => {
    let nextDelay: number | null = null;
    for (const item of snapshot?.messages ?? []) {
      if (item.state !== "pending" || !item.clientMsgId) continue;
      const meta = hubHealth.outboxMeta.get(item.clientMsgId);
      if (!meta?.everSent || meta.sentAtMs === null) continue;
      const elapsed = Math.max(0, pendingTickMs - meta.sentAtMs);
      const delay = elapsed < 1_000 ? 1_000 - elapsed : elapsed < 5_000 ? 5_000 - elapsed : null;
      if (delay !== null && (nextDelay === null || delay < nextDelay)) {
        nextDelay = delay;
      }
    }
    return nextDelay;
  }, [snapshot?.messages, hubHealth.outboxMeta, pendingTickMs]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules one-shot transitions only for the 1s and 5s in-flight delivery hint thresholds
  useEffect(() => {
    if (nextPendingTransitionDelayMs === null) return;
    const timer = setTimeout(() => setPendingTickMs(Date.now()), nextPendingTransitionDelayMs);
    return () => clearTimeout(timer);
  }, [nextPendingTransitionDelayMs]);

  const subtitle =
    room?.kind === "dm_agent"
      ? [
          clubAgentDmOwnerLabel(agentDmOwnerName, resolveText),
          agentDmPeer?.online === undefined
            ? null
            : agentDmPeer.online
              ? gt("Online")
              : gt("Offline"),
          agentDmBudget,
        ]
          .filter(Boolean)
          .join(" · ")
      : room?.kind === "task"
        ? [
            formatClubHubRoomTaskCode(room, resolveText, parentRoom?.taskKey),
            taskResolvedStatus
              ? resolveMessage(taskResolvedStatus.label)
              : hubTaskStatusLabel(room.taskStatus, resolveMessage),
            parentRoom?.name ? gt("From {name}", { name: parentRoom.name }) : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : room?.kind === "group"
          ? openTaskCount > 0
            ? gt(
                "{memberCount, plural, one {{memberCount} member} other {{memberCount} members}} · {taskCount, plural, one {{taskCount} task in progress} other {{taskCount} tasks in progress}}",
                { memberCount: resolvedMembers.length, taskCount: openTaskCount },
              )
            : gt("{count, plural, one {{count} member} other {{count} members}}", {
                count: resolvedMembers.length,
              })
          : undefined;

  const memberByKey = useMemo(() => {
    const map = new Map<string, ResolvedMember>();
    for (const member of resolvedMembers) {
      map.set(`${member.actorKind}:${member.actorId}`, member);
    }
    return map;
  }, [resolvedMembers]);

  // 消息发送者可能不在房间成员里（如人人私聊中对方代发的跨 Owner Agent），补齐 snapshot.actors 避免退化成裸 UUID。
  const actorByKey = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly avatarUrl: string | null }>();
    for (const user of snapshot?.actors?.users ?? []) {
      map.set(`user:${user.id}`, { name: user.name, avatarUrl: user.avatarUrl });
    }
    for (const agent of snapshot?.actors?.agents ?? []) {
      map.set(`agent:${agent.id}`, { name: agent.name, avatarUrl: agent.avatarUrl });
    }
    for (const [key, member] of memberByKey) {
      map.set(key, { name: member.name, avatarUrl: member.avatarUrl });
    }
    return map;
  }, [snapshot?.actors, memberByKey]);

  const messageBySeq = useMemo(() => {
    const map = new Map<number, HubLocalMessage>();
    for (const message of messages) {
      if (message.seq !== null) map.set(message.seq, message);
    }
    return map;
  }, [messages]);

  // 移动端只用到计数与是否本人点过，参与者名单直接用 actorId 即可。
  const reactionsBySeq = useMemo(
    () => groupReactionsByMessage(reactions, currentUserId, (_kind, actorId) => actorId),
    [reactions, currentUserId],
  );
  const approvalsBySeq = useMemo(() => groupApprovalsByRequestSeq(approvals), [approvals]);
  // 按界面上看到的状态明确发送加或取消；同一表情请求未回前不重复发送，失败要告诉用户。
  const reactionsInFlight = useRef(new Set<string>());
  const sendReaction = (messageSeq: number, emoji: string) => {
    const key = `${messageSeq}:${emoji}`;
    if (reactionsInFlight.current.has(key)) return;
    reactionsInFlight.current.add(key);
    const mine = (reactionsBySeq.get(messageSeq) ?? []).some(
      (reaction) => reaction.emoji === emoji && reaction.reactedByMe,
    );
    toggleClubHubReaction({ roomId, messageSeq, emoji, active: !mine })
      .catch((error: unknown) =>
        Dialog.alert(
          gt("Couldn't send reaction"),
          error instanceof Error ? error.message : gt("Please try again later."),
        ),
      )
      .finally(() => reactionsInFlight.current.delete(key));
  };
  const approvalTaskIds = useMemo(() => approvalTaskRoomIds(approvals), [approvals]);

  const agentOwnerById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of resolvedMembers) {
      if (member.agentOwnerUserId) map.set(member.actorId, member.agentOwnerUserId);
    }
    return map;
  }, [resolvedMembers]);
  const mentionNames = useMemo(
    () => [
      ...new Set([
        ...resolvedMembers.map((member) => member.name),
        ...Array.from(actorByKey.values(), (actor) => actor.name),
      ]),
    ],
    [actorByKey, resolvedMembers],
  );
  const assigneeOwnerUserId = room?.assigneeAgentId
    ? (agentOwnerById.get(room.assigneeAgentId) ?? summaryRoom?.assigneeOwnerUserId ?? null)
    : null;
  const collaboratorOwnerUserIds =
    room?.kind === "task" && snapshot
      ? activeTaskCollaboratorOwnerUserIds(room.id, snapshot.members, snapshot.approvals)
      : [];
  const taskActions = hubTaskPermissions(
    room,
    assigneeOwnerUserId,
    currentUserId,
    collaboratorOwnerUserIds,
  );
  const canAct = taskActions.compose && (room === null || clubAgentDmCanCompose(room));
  const supportsMentions = clubRoomSupportsMentions(room?.kind);
  const voiceMessages = useMessages();
  const voiceInput = useVoiceInputController({
    ownerKey: canAct ? draftKey : null,
    label: title,
    readDraftMessage: () => getComposerDraftSnapshot(draftKey).text,
    selection,
    disabled: !canAct,
    onChangeDraftMessage: (text) => setComposerDraftText(draftKey, text),
    onChangeSelection: setLocalSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
    voiceMessages,
  );
  const isVoiceInputPresented = voicePresentation.statusKind === "active";
  const canSend =
    !voiceInput.blocksSubmission && (draft.trim().length > 0 || draftFiles.length > 0);
  const mentionLinkCustomization = useMemo(
    () => (href: string) =>
      isHubMentionHref(href) ? { color: palette.statusRunning, wrapsInline: true } : undefined,
    [palette.statusRunning],
  );
  const isGroupRoom = room?.kind === "group";
  const snapshotMembers = snapshot?.members;
  const myGroupAgents = useMemo<readonly OwnGroupAgent[]>(
    () =>
      isGroupRoom && snapshotMembers ? listOwnGroupAgents(snapshotMembers, currentUserId) : [],
    [isGroupRoom, snapshotMembers, currentUserId],
  );
  const tasksBySourceSeq = useMemo(
    () =>
      isGroupRoom
        ? groupTasksBySourceSeq(rooms, roomId)
        : new Map<number, readonly HubLocalRoomSummary[]>(),
    [isGroupRoom, rooms, roomId],
  );
  // 已出回告卡的已完成任务由卡片承担入口，来源消息下不再重复挂分支行。
  const recappedTaskIds = useMemo(
    () =>
      isGroupRoom
        ? recappedTaskRoomIds(
            messages.flatMap((message) =>
              message.msgType === "task_card"
                ? [{ taskRoomId: parseTaskCardBody(message.body)?.taskRoomId ?? null }]
                : [],
            ),
            rooms,
          )
        : new Set<string>(),
    [isGroupRoom, messages, rooms],
  );
  const followUpsByKey = useMemo(
    () =>
      isGroupRoom
        ? groupTaskCardFollowUps(messages, tasksBySourceSeq, currentUserId)
        : new Map<string, never>(),
    [isGroupRoom, messages, tasksBySourceSeq, currentUserId],
  );
  const isAssigneeOwner =
    currentUserId !== null &&
    room?.assigneeAgentId != null &&
    agentOwnerById.get(room.assigneeAgentId) === currentUserId;
  const isUnassignedTask = isClubHubTaskUnassigned(room);
  const parentRoomIdForTakeover = isUnassignedTask ? (room?.parentRoomId ?? null) : null;
  const parentGroupSnapshot = useClubHubRoomSnapshot(parentRoomIdForTakeover ?? "");
  // 直接从任务列表或推送进入无主任务时，父群目录可能尚未拉取，按需补拉一次以避免误判无可用 Agent。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches parent group members on demand when opening an unassigned task directly
  useEffect(() => {
    if (!parentRoomIdForTakeover || parentGroupSnapshot !== null) return;
    void refreshClubHubRoom(parentRoomIdForTakeover).catch(() => undefined);
  }, [parentRoomIdForTakeover, parentGroupSnapshot]);
  const ownParentAgents = useMemo<readonly OwnGroupAgent[]>(
    () =>
      isUnassignedTask && parentGroupSnapshot
        ? listOwnGroupAgents(parentGroupSnapshot.members, currentUserId)
        : [],
    [isUnassignedTask, parentGroupSnapshot, currentUserId],
  );
  const [takeoverBusy, setTakeoverBusy] = useState(false);
  const handleTakeoverTask = async (agentId: string) => {
    if (!room || takeoverBusy) return;
    setTakeoverBusy(true);
    try {
      await takeoverClubHubTask({ roomId: room.id, agentId });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't take over task"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setTakeoverBusy(false);
  };
  const confirmTakeoverAgent = (agent: OwnGroupAgent) => {
    if (takeoverBusy) return;
    Dialog.confirm({
      title: gt("Take over with {agent}?", { agent: agent.name }),
      message: gt("Assign {agent} as the new owner of this task and continue.", {
        agent: agent.name,
      }),
      confirmText: gt("Take over"),
      cancelText: gt("Cancel"),
      onConfirm: () => void handleTakeoverTask(agent.id),
    });
  };
  const hasThreadGrant = useClubHubActiveTaskGrant(roomId);
  const canRevokeGrant =
    isTaskRoom && room?.taskStatus === "open" && isAssigneeOwner && hasThreadGrant;
  const supportsRoomMemoryRequests = isGroupRoom || isTaskRoom;
  const parentRoomOwnerUserId =
    room?.kind === "task"
      ? (parentRoom?.ownerUserId ?? room.ownerUserId)
      : (room?.ownerUserId ?? null);
  const memoryRequestsFetchKey = supportsRoomMemoryRequests
    ? `${roomId}:${roomMemoryRevision}`
    : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Hub room memory confirmation requests and refreshes on realtime revision bumps
  useEffect(() => {
    if (!memoryRequestsFetchKey) return;
    let cancelled = false;
    void listClubHubRoomMemoryRequests(roomId)
      .then((items) => {
        if (!cancelled) setMemoryRequestsState({ roomId, items });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [memoryRequestsFetchKey, roomId]);

  const memoryRequests = useMemo(
    () =>
      supportsRoomMemoryRequests && memoryRequestsState.roomId === roomId
        ? memoryRequestsState.items
        : [],
    [supportsRoomMemoryRequests, memoryRequestsState, roomId],
  );

  const memoryRequestsBySeq = useMemo(() => {
    const map = new Map<number, HubRoomMemoryRequest[]>();
    for (const item of memoryRequests) {
      const list = map.get(item.sourceSeq);
      if (list) list.push(item);
      else map.set(item.sourceSeq, [item]);
    }
    return map;
  }, [memoryRequests]);

  const handleAnswerMemoryRequest = async (
    request: HubRoomMemoryRequest,
    decision: "confirm" | "decline",
    editedContent?: string,
  ): Promise<string | null> => {
    const payload =
      editedContent !== undefined
        ? { roomId, requestId: request.id, decision, editedContent }
        : { roomId, requestId: request.id, decision };
    try {
      const updated = await answerClubHubRoomMemoryRequest(payload);
      setMemoryRequestsState((prev) => ({
        roomId,
        items: (prev.roomId === roomId ? prev.items : []).map((item) =>
          item.id === updated.id ? updated : item,
        ),
      }));
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : gt("Couldn't update the project Notebook");
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 任务房内拉取当前用户自己的 Agent，供 @ 拉入任务同权协作。
  useEffect(() => {
    if (!isTaskRoom || !canAct) return;
    let cancelled = false;
    void searchClubHubAgents({ owner: "me", limit: 24 })
      .then((agents) => {
        if (cancelled) return;
        setOwnAgents(
          agents.map((agent) => ({
            actorKind: "agent" as const,
            actorId: agent.id,
            name: agent.name,
            avatarUrl: agent.avatarUrl,
            agentOwnerUserId: agent.ownerUserId,
            online: agent.status === "online",
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [canAct, isTaskRoom]);

  const applyHighlight = (seq: number) => {
    setHighlightedSeq(seq);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedSeq(null), 1600);
  };

  const scrollLoadedIndex = useEffectEvent((index: number) => {
    void listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 补载更早消息并更新列表后，滚动定位到目标消息。
  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending || pending.roomId !== roomId) return;
    const index = messages.findIndex((message) => message.seq === pending.seq);
    if (index === -1) return;
    pendingScrollTargetRef.current = null;
    scrollLoadedIndex(index);
  }, [messages, roomId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 卸载或切换房间时取消进行中的补载定位并清理高亮计时器。
  useEffect(() => {
    activeRoomRef.current = roomId;
    loadingOlderRef.current = false;
    lastAutoLoadOldestSeqRef.current = null;
    lastListScrollOffsetYRef.current = null;
    return () => {
      scrollRequestRef.current += 1;
      pendingScrollTargetRef.current = null;
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
      if (jumpSettleTimerRef.current !== null) {
        clearTimeout(jumpSettleTimerRef.current);
        jumpSettleTimerRef.current = null;
      }
    };
  }, [roomId]);

  const unreadJumpTargets = useMemo(
    () =>
      collectHubRoomUnreadJumpTargets({
        pendingOwnerApprovals,
        messages,
        currentUserId,
        entryReadSeq,
      }),
    [pendingOwnerApprovals, messages, currentUserId, entryReadSeq],
  );
  const remainingUnreadJumpTargets = useMemo(
    () => unreadJumpTargets.filter((t) => !seenJumpIds.has(t.id)),
    [unreadJumpTargets, seenJumpIds],
  );
  const activeJumpPositions = jumpPillsState.roomId === roomId ? jumpPillsState.positions : null;
  const hasUnmeasuredJumpTarget =
    remainingUnreadJumpTargets.length > 0 &&
    (activeJumpPositions === null ||
      remainingUnreadJumpTargets.some((t) => !activeJumpPositions.has(t.id)));

  const measureJumpSlice = () => {
    const state = listRef.current?.getState();
    const range = state
      ? resolveSliceOrderRange(feedItems, state.start, state.end, (item) =>
          item.kind === "message" ? item.message.seq : null,
        )
      : null;
    return {
      range,
      positions: resolveOrderRangeTargetPositions(remainingUnreadJumpTargets, range),
    };
  };

  const commitJumpPills = (
    nextPositions: ReadonlyMap<string, UnreadJumpViewportPosition>,
    nextPills: readonly UnreadJumpPillModel[],
  ) => {
    if (
      jumpPillsState.roomId === roomId &&
      unreadJumpPillsEqual(jumpPillsState.pills, nextPills) &&
      remainingUnreadJumpTargets.every((t) => jumpPillsState.positions.has(t.id))
    ) {
      return;
    }
    setJumpPillsState({ roomId, positions: nextPositions, pills: nextPills });
  };

  const settleVisibleJumpTargets = useEffectEvent(() => {
    if (remainingUnreadJumpTargets.length === 0) return;
    const { range, positions } = measureJumpSlice();
    if (range === null) return;
    const updated = markVisibleUnreadTargetsSeen(
      remainingUnreadJumpTargets,
      seenJumpIds,
      positions,
    );
    if (updated !== seenJumpIds) setSeenJumpState({ roomId, ids: updated });
  });

  const syncJumpPills = () => {
    if (jumpSettleTimerRef.current !== null) {
      clearTimeout(jumpSettleTimerRef.current);
      jumpSettleTimerRef.current = null;
    }
    const { positions } = measureJumpSlice();
    commitJumpPills(
      positions,
      computeUnreadJumpPills(remainingUnreadJumpTargets, seenJumpIds, positions),
    );
    if ([...positions.values()].includes("visible")) {
      jumpSettleTimerRef.current = setTimeout(() => {
        jumpSettleTimerRef.current = null;
        settleVisibleJumpTargets();
      }, 260);
    }
  };

  const markJumpSeen = (id: string) => {
    if (!seenJumpIds.has(id)) setSeenJumpState({ roomId, ids: new Set(seenJumpIds).add(id) });
  };

  // 快照到达前不挂列表（空列表首挂会耗掉 initialScrollAtEnd），挂上后落到底部前保持透明，与私聊一致。
  const listMounted = snapshot !== null;
  const landing = useLegendListLanding(roomId, feedItems.length > 0);
  const reportListMetrics = (ready: boolean) => {
    const state = listRef.current?.getState();
    if (!state) return;
    landing.reportMetrics(state, ready);
    setIsAtEnd(landing.settling || state.isAtEnd || state.isFollowingEnd);
    if (ready && remainingUnreadJumpTargets.length > 0) syncJumpPills();
  };
  const reportIsAtEnd = useEffectEvent(() => reportListMetrics(landing.loaded));
  const syncUnmeasuredJumpTargets = useEffectEvent(() => {
    if (landing.loaded) syncJumpPills();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 远端新增未测量的未读重要目标时补测一次视口位置；已撤销目标已在渲染期直接过滤。
  useEffect(() => {
    if (!listMounted || !hasUnmeasuredJumpTarget) return;
    const rafId = requestAnimationFrame(() => syncUnmeasuredJumpTargets());
    return () => cancelAnimationFrame(rafId);
  }, [listMounted, hasUnmeasuredJumpTarget]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 订阅列表的贴底状态，离开底部时显示「回到底部」，并判定首屏是否已落到底部。
  useLayoutEffect(() => {
    const state = listMounted ? listRef.current?.getState() : undefined;
    if (!state) return;
    reportIsAtEnd();
    const stops = [
      state.listen("isAtEnd", () => reportIsAtEnd()),
      state.listen("isFollowingEnd", () => reportIsAtEnd()),
      state.listen("totalSize", () => reportIsAtEnd()),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [listMounted]);

  const handleScrollToEnd = () => {
    void Haptics.selectionAsync();
    void scrollMessageToEnd({ animated: true, closeKeyboard: false }).catch(() => {
      freeze.set(false);
    });
  };

  const resolveSender = (
    senderKind: "user" | "agent" | "system",
    senderId: string,
  ): { readonly name: string; readonly avatarUrl: string | null } => {
    if (senderKind === "system")
      return { name: gt("System", { $context: "message sender name" }), avatarUrl: null };
    const found = actorByKey.get(`${senderKind}:${senderId}`);
    return {
      name: found?.name ?? senderId,
      avatarUrl: found?.avatarUrl ?? null,
    };
  };

  const assigneeName = room?.assigneeAgentId
    ? resolveSender("agent", room.assigneeAgentId).name
    : null;

  const oldestCommittedSeq = useMemo(
    () => messages.find((item) => item.seq !== null)?.seq ?? null,
    [messages],
  );
  const latestOldestCommittedSeqRef = useRef<number | null>(oldestCommittedSeq);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步最新最旧消息序号供异步补载校验，并在锚点推进后自动解除去重锁。
  useLayoutEffect(() => {
    latestOldestCommittedSeqRef.current = oldestCommittedSeq;
    if (
      lastAutoLoadOldestSeqRef.current !== null &&
      oldestCommittedSeq !== lastAutoLoadOldestSeqRef.current
    ) {
      lastAutoLoadOldestSeqRef.current = null;
    }
  }, [oldestCommittedSeq]);

  const scrollToMessageSeq = async (seq: number) => {
    const index = messages.findIndex((message) => message.seq === seq);
    if (index !== -1) {
      scrollRequestRef.current += 1;
      pendingScrollTargetRef.current = null;
      void listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
      applyHighlight(seq);
      return;
    }
    if (!hasMore || oldestCommittedSeq === null || seq >= oldestCommittedSeq) return;
    const targetRoomId = roomId;
    const requestId = ++scrollRequestRef.current;
    pendingScrollTargetRef.current = { roomId: targetRoomId, seq };
    setLoadingOlder(true);
    const outcome = await loadOlderMessagesUntilSeq({
      targetSeq: seq,
      oldestLoadedSeq: oldestCommittedSeq,
      hasMore,
      isCancelled: () =>
        scrollRequestRef.current !== requestId || activeRoomRef.current !== targetRoomId,
      loadPage: (beforeSeq) => loadOlderClubHubMessages(targetRoomId, beforeSeq),
    }).then(
      (found) => ({ ok: true as const, found }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (scrollRequestRef.current !== requestId || activeRoomRef.current !== targetRoomId) {
      return;
    }
    setLoadingOlder(false);
    if (!outcome.ok) {
      pendingScrollTargetRef.current = null;
      Dialog.alert(
        gt("Couldn't load earlier messages"),
        outcome.error instanceof Error ? outcome.error.message : gt("Please try again later."),
      );
      return;
    }
    if (!outcome.found) {
      pendingScrollTargetRef.current = null;
      return;
    }
    applyHighlight(seq);
  };

  const activeJumpPills =
    remainingUnreadJumpTargets.length > 0 && activeJumpPositions !== null
      ? computeUnreadJumpPills(remainingUnreadJumpTargets, seenJumpIds, activeJumpPositions)
      : [];
  const mobileJumpPills: FloatingJumpPill[] = activeJumpPills.map((pill) => ({
    id: pill.nextId,
    kind: pill.kind,
    count: pill.count,
    direction: pill.direction,
    label:
      pill.kind === "approval"
        ? gt("Pending approval", { $context: "jump pill for unread approval" })
        : gt("@me", { $context: "jump pill for unread mention" }),
  }));
  const handlePressJumpPill = (pill: FloatingJumpPill) => {
    markJumpSeen(pill.id);
    const seq = Number(pill.id.split(":")[1]);
    if (Number.isFinite(seq)) void scrollToMessageSeq(seq);
  };

  const handledFocusSeqRef = useRef<number | null>(null);
  const triggerRouteFocusSeq = useEffectEvent((seq: number) => {
    void scrollToMessageSeq(seq);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 通过通知深链带入 focusSeq 时，在房间快照加载完成后定位并高亮目标消息。
  useEffect(() => {
    if (routeFocusSeq === null || snapshot === null) return;
    if (handledFocusSeqRef.current === routeFocusSeq) return;
    handledFocusSeqRef.current = routeFocusSeq;
    triggerRouteFocusSeq(routeFocusSeq);
  }, [routeFocusSeq, snapshot]);

  const originLocalGroup = useMemo(
    () => (isGroupRoom ? findOriginLocalGroupThread(localThreads, roomId) : null),
    [isGroupRoom, localThreads, roomId],
  );
  const openOriginLocalGroup = () => {
    if (!originLocalGroup) return;
    selectDetail({
      name: "Thread",
      params: {
        environmentId: originLocalGroup.environmentId,
        threadId: originLocalGroup.id,
      },
    });
  };
  const showOriginLocalHistoryLink = originLocalGroup !== null && !hasMore;

  const redirectedRuntimeApprovalRef = useRef(false);
  const openLocalApprovalThread = useEffectEvent((environmentId: string, threadId: string) => {
    selectDetail({ name: "Thread", params: { environmentId, threadId } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 提问（user_input）仍直达本地线程问答卡；无指定楼层进入本人主责群任务与桌面端保持一致直达本地任务线程；运行时权限审批则直接在当前群/任务底部内联处理。
  useEffect(() => {
    if (redirectedRuntimeApprovalRef.current) return;
    const pendingUserInput = viewableThreads.find(
      (thread) =>
        !thread.deletedAt &&
        ownedRuntimeFilter.ownedEnvironmentIds.has(thread.environmentId) &&
        (extractClubHubTaskRoomId(thread) === roomId ||
          (thread.club?.kind === "room" && thread.club.hubRoomId === roomId)) &&
        thread.hasPendingUserInput,
    );
    if (pendingUserInput) {
      redirectedRuntimeApprovalRef.current = true;
      openLocalApprovalThread(pendingUserInput.environmentId, pendingUserInput.id);
      return;
    }
    if (routeFocusSeq === null && room?.kind === "task") {
      const target = resolveClubHubTaskOpenTarget({
        room,
        localThreads,
        viewerUserId: currentUserId,
      });
      if (target.kind === "local-thread") {
        redirectedRuntimeApprovalRef.current = true;
        openLocalApprovalThread(target.thread.environmentId, target.thread.id);
      }
    }
  }, [
    currentUserId,
    localThreads,
    ownedRuntimeFilter.ownedEnvironmentIds,
    room,
    roomId,
    routeFocusSeq,
    viewableThreads,
  ]);

  const mentionToken = useMemo(
    () => (supportsMentions ? activeHubMentionQuery(draft, cursor) : null),
    [supportsMentions, draft, cursor],
  );
  const hashTrigger =
    selection.start === cursor && canAct ? detectComposerTrigger(draft, cursor) : null;
  const taskReferences =
    hashTrigger?.kind === "pull-request"
      ? matchComposerClubTaskItems(
          {
            localThreads,
            hubRooms: rooms,
            currentEnvironmentId: null,
            currentUserId,
            ownedAgentIds,
            pendingApprovals: hubPendingApprovals,
            excludeRoomId: roomId,
            query: hashTrigger.query,
            limit: 8,
          },
          resolveText,
        )
      : [];
  const mentionCandidates = useMemo(() => {
    if (!mentionToken) return [];
    const matchesMention = clubNameMatcher(mentionToken.query);
    const extraAgents =
      isTaskRoom && canAct
        ? ownAgents.filter(
            (agent) =>
              !resolvedMembers.some(
                (member) => member.actorKind === "agent" && member.actorId === agent.actorId,
              ),
          )
        : [];
    return [...resolvedMembers, ...extraAgents]
      .filter((member) => {
        if (member.actorKind === "user" && member.actorId === currentUserId) return false;
        if (member.removed) return false;
        return matchesMention(member.name);
      })
      .sort((a, b) => (a.actorKind === b.actorKind ? 0 : a.actorKind === "agent" ? -1 : 1))
      .slice(0, 8);
  }, [mentionToken, resolvedMembers, ownAgents, isTaskRoom, canAct, currentUserId]);

  // 主责 Agent 的 Owner 在这台设备上没有对应的主会话时，仍看群任务视图，并说明为什么不是完整过程。
  const taskOpenTarget =
    room?.kind === "task"
      ? resolveClubHubTaskOpenTarget({
          room: {
            id: room.id,
            kind: room.kind,
            assigneeAgentId: room.assigneeAgentId,
            assigneeOwnerUserId:
              (room.assigneeAgentId ? agentOwnerById.get(room.assigneeAgentId) : undefined) ??
              summaryRoom?.assigneeOwnerUserId ??
              null,
          },
          localThreads,
          viewerUserId: currentUserId,
        })
      : null;
  const primaryThreadMissing =
    taskOpenTarget?.kind === "hub" && taskOpenTarget.primaryThreadMissing;

  // 编辑器的文本与光标一起受控，插入后光标随新文本落到插入点之后。
  const moveCaret = (position: number) => {
    setLocalSelection({ start: position, end: position });
  };

  const selectedAgents = useMemo(
    () =>
      supportsMentions
        ? [
            ...new Set(
              selectedMentions
                .filter(({ actorKind }) => actorKind === "agent")
                .map(({ actorId }) => actorId),
            ),
          ].flatMap((id) => {
            const target = [...resolvedMembers, ...ownAgents].find(
              ({ actorKind, actorId }) => actorKind === "agent" && actorId === id,
            );
            return target ? [target] : [];
          })
        : [],
    [supportsMentions, selectedMentions, resolvedMembers, ownAgents],
  );
  const offlineQueueNotice = useMemo(
    () =>
      snapshot
        ? resolveClubHubOfflineQueueNotice({
            room: snapshot.room,
            members: snapshot.members,
            messages,
            approvals,
            hasActiveStreams: streams.length > 0,
            draftMentionAgentIds: selectedAgents.map((agent) => agent.actorId),
          })
        : null,
    [snapshot, messages, approvals, streams.length, selectedAgents],
  );
  const insertMention = (member: ResolvedMember) => {
    if (!mentionToken) return;
    const next = replaceHubMentionQuery(draft, mentionToken, member.name);
    const { actorKind, actorId, name } = member;
    setComposerDraftText(draftKey, next.text, [
      ...rebaseHubDraftMentions(draft, next.text, selectedMentions).filter(
        ({ start }) => start !== mentionToken.start,
      ),
      { actorKind, actorId, name, start: mentionToken.start },
    ]);
    moveCaret(next.cursor);
  };

  const showSelectedAgent = (member: ResolvedMember) => {
    const owner = resolvedMembers.find(
      ({ actorKind, actorId }) => actorKind === "user" && actorId === member.agentOwnerUserId,
    )?.name;
    Dialog.confirm({
      title: member.name,
      ...(owner ? { message: gt("{owner}'s Agent", { owner }) } : {}),
      confirmText: gt("Remove"),
      cancelText: gt("Back", { $context: "navigate back" }),
      onConfirm: () => {
        const current = getComposerDraftSnapshot(draftKey);
        const next = removeHubDraftMention(current.text, current.hubMentions ?? [], member.actorId);
        setComposerDraftText(draftKey, next.text, next.selected);
        moveCaret(Math.min(cursor, next.text.length));
      },
    });
  };

  const addHubAttachments = async (
    incoming: readonly DraftComposerAttachment[],
    pickerError: string | null,
  ) => {
    const existing = getComposerDraftSnapshot(draftKey).attachments;
    const reason = enqueueInProgress.current
      ? gt("Uploading attachments")
      : resolveText(clubHubAttachmentLimitMessage([...existing, ...incoming]));
    if (reason) {
      await Promise.all(
        incoming.flatMap((attachment) =>
          attachment.fileUri
            ? [removePersistedComposerAttachmentFile(attachment.fileUri).catch(() => undefined)]
            : [],
        ),
      );
      Dialog.alert(reason);
      return;
    }
    appendComposerDraftAttachments(draftKey, incoming, {
      maxAttachments: HUB_MESSAGE_MAX_ATTACHMENTS,
    });
    if (pickerError) Dialog.alert(gt("Couldn't add attachment"), pickerError);
  };

  const handleSend = async () => {
    if (enqueueInProgress.current || voiceInput.blocksSubmission) return;
    enqueueInProgress.current = true;
    const sendDraft = async () => {
      await inputRef.current?.flushPendingInput();
      const current = getComposerDraftSnapshot(draftKey);
      const text = current.text.trim();
      if (!text && current.attachments.length === 0) return;
      const activeMentions = supportsMentions
        ? resolveComposerMentions(
            current.text,
            [
              ...resolvedMembers.filter(
                (member) => !(member.actorKind === "user" && member.actorId === currentUserId),
              ),
              ...(isTaskRoom && canAct ? ownAgents : []),
            ],
            current.hubMentions,
          )
        : [];
      const currentReplyTarget = replyTarget;
      const message = {
        ...(activeMentions.length > 0 ? { mentions: activeMentions } : {}),
        ...(currentReplyTarget?.seq != null ? { replyToSeq: currentReplyTarget.seq } : {}),
      };
      if (current.attachments.length) {
        await enqueueHubAttachmentDraft({ roomId, text, ...message }, current.attachments);
      } else {
        await sendClubHubMessage({
          roomId,
          clientMsgId: uuidv4(),
          msgType: "text",
          body: { text },
          ...message,
        });
      }
      const after = getComposerDraftSnapshot(draftKey);
      const sameAttachments =
        after.attachments.length === current.attachments.length &&
        after.attachments.every((item, index) => item.id === current.attachments[index]?.id);
      const prevMentions = current.hubMentions ?? [];
      const nextMentions = after.hubMentions ?? [];
      const sameMentions =
        nextMentions.length === prevMentions.length &&
        nextMentions.every(
          (item, index) =>
            item.actorKind === prevMentions[index]?.actorKind &&
            item.actorId === prevMentions[index]?.actorId &&
            item.name === prevMentions[index]?.name &&
            item.start === prevMentions[index]?.start,
        );
      if (after.text === current.text && sameAttachments && sameMentions) {
        clearComposerDraft(draftKey);
      } else if (current.attachments.length > 0) {
        for (const { id } of current.attachments) removeComposerDraftAttachment(draftKey, id);
      }
      setLocalSelection(null);
      setReplyTarget((currentTarget) =>
        currentTarget === currentReplyTarget ? null : currentTarget,
      );
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      listRef.current?.scrollToEnd({ animated: true });
    };
    await sendDraft().catch((error: unknown) => {
      Dialog.alert(
        gt("Send failed"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    });
    enqueueInProgress.current = false;
  };

  const handleRetryMessage = async (clientMsgId: string) => {
    try {
      await retryClubHubMessage(roomId, clientMsgId);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Resend failed"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
  };

  const handleDiscardMessage = async (clientMsgId: string) => {
    try {
      await discardClubHubMessage(roomId, clientMsgId);
    } catch (error) {
      Dialog.alert(
        gt("Delete failed"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
  };

  const handleLoadOlder = async (options?: { readonly manual?: boolean }): Promise<void> => {
    const manual = options?.manual === true;
    if (loadingOlderRef.current || loadingOlder || !hasMore) return;
    const attemptedOldestSeq = oldestCommittedSeq;
    if (!attemptedOldestSeq) return;
    if (!manual && loadOlderError !== null) return;
    if (!manual && lastAutoLoadOldestSeqRef.current === attemptedOldestSeq) return;
    const targetRoomId = roomId;
    loadingOlderRef.current = true;
    lastAutoLoadOldestSeqRef.current = manual ? null : attemptedOldestSeq;
    setLoadingOlder(true);
    setLoadOlderError(null);
    let loadError: string | null = null;
    let loadedMessages: readonly HubLocalMessage[] = [];
    try {
      const result = await loadOlderClubHubMessages(targetRoomId, attemptedOldestSeq);
      loadedMessages = result.messages;
    } catch (error) {
      loadError = error instanceof Error ? error.message : gt("Couldn't load earlier messages");
    }
    if (activeRoomRef.current === targetRoomId) {
      loadingOlderRef.current = false;
      let nextOldestSeq = attemptedOldestSeq;
      for (const message of loadedMessages) {
        if (message.seq !== null && message.seq < nextOldestSeq) {
          nextOldestSeq = message.seq;
        }
      }
      const currentAnchorSeq =
        nextOldestSeq !== attemptedOldestSeq ? nextOldestSeq : latestOldestCommittedSeqRef.current;
      lastAutoLoadOldestSeqRef.current = resolveAutoLoadAnchorAfterCompletion({
        succeeded: loadError === null,
        attemptedAnchorKey: attemptedOldestSeq,
        currentAnchorKey: currentAnchorSeq,
      });
      setLoadingOlder(false);
      if (loadError !== null) {
        setLoadOlderError(loadError);
      }
    }
  };

  const handleListScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!landing.settling && remainingUnreadJumpTargets.length > 0) syncJumpPills();
    const offsetY = event.nativeEvent.contentOffset.y;
    const previousOffsetY = lastListScrollOffsetYRef.current;
    lastListScrollOffsetYRef.current = offsetY;
    const viewportHeight = event.nativeEvent.layoutMeasurement.height;
    const listTopInset = topInset + (isTaskRoom ? CLUB_TASK_SEGMENT_HEIGHT : 0) + 12;
    if (
      shouldRearmTopHistoryAutoLoad({
        offsetY,
        viewportHeight,
        topInset: listTopInset,
        lastAttemptedAnchorKey: lastAutoLoadOldestSeqRef.current,
      })
    ) {
      lastAutoLoadOldestSeqRef.current = null;
    }
    const listState = listRef.current?.getState();
    if (
      shouldTriggerTopHistoryLoad({
        enabled: listMounted,
        settling: landing.settling,
        hasMore,
        loading: loadingOlder || loadingOlderRef.current,
        hasError: loadOlderError !== null,
        isFollowingEnd: listState?.isFollowingEnd === true,
        offsetY,
        previousOffsetY,
        viewportHeight,
        topInset: listTopInset,
        currentAnchorKey: oldestCommittedSeq,
        lastAttemptedAnchorKey: lastAutoLoadOldestSeqRef.current,
      })
    ) {
      void handleLoadOlder();
    }
  };

  const handleSetTaskStatus = async (taskStatus: "open" | "closed") => {
    if (!room || room.kind !== "task" || taskBusy) return;
    const statusInput = room.taskStatus
      ? { roomId, taskStatus, expectedStatus: room.taskStatus }
      : { roomId, taskStatus };
    setTaskBusy(true);
    let succeeded = false;
    try {
      await setClubHubTaskStatus(statusInput);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      succeeded = true;
    } catch (error) {
      Dialog.alert(
        gt("Couldn't update task status"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setTaskBusy(false);
    if (succeeded && taskStatus === "closed") {
      goBackToWorkspace();
    }
  };

  const confirmCloseTask = () => {
    if (taskBusy) return;
    Dialog.confirm({
      ...clubTaskAbandonConfirm(resolveMessage),
      destructive: true,
      onConfirm: () => void handleSetTaskStatus("closed"),
    });
  };

  const handleInsertMentionTrigger = () => {
    const position = Math.max(0, Math.min(cursor, draft.length));
    const before = draft.slice(0, position);
    const prefix = before.length === 0 || /[\s\p{P}]$/u.test(before) ? "@" : " @";
    setComposerDraftText(draftKey, `${before}${prefix}${draft.slice(position)}`);
    moveCaret(position + prefix.length);
    inputRef.current?.focus();
  };

  // 发起人验收：落 done 后由 clubHubClient 在后台把总结卡发回父群（失败时线程内出现「重发总结」）。
  const handleAcceptTask = async () => {
    if (!room || room.kind !== "task" || taskBusy) return;
    setTaskBusy(true);
    let succeeded = false;
    try {
      await completeClubHubTask(roomId);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      succeeded = true;
    } catch (error) {
      Dialog.alert(
        gt("Couldn't accept task"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setTaskBusy(false);
    if (succeeded) {
      goBackToWorkspace();
    }
  };

  const agentDmAgentId = agentDmPeer?.actorId ?? null;
  const agentDmOutreachId =
    room?.kind === "dm_agent" && canTargetEndClubOutreach(room.outreach)
      ? (room.outreach?.id ?? null)
      : null;
  const endingAgentDmRef = useRef(false);
  const confirmEndAgentDm = () => {
    if (agentDmOutreachId === null || endingAgentDmRef.current) return;
    Dialog.confirm({
      title: gt("End this conversation?"),
      message: gt(
        "This chat will close right away, and {agent} can still contact you later if needed.",
        { agent: title },
      ),
      confirmText: gt("End chat"),
      destructive: true,
      onConfirm: () => {
        if (endingAgentDmRef.current) return;
        endingAgentDmRef.current = true;
        void clubHubOutreaches
          .end(agentDmOutreachId)
          .catch((error: unknown) =>
            Dialog.alert(
              gt("Couldn't end the conversation"),
              error instanceof Error ? error.message : gt("Please try again later."),
            ),
          )
          .finally(() => {
            endingAgentDmRef.current = false;
          });
      },
    });
  };
  const confirmStopReceiving = () => {
    if (agentDmAgentId === null) return;
    Dialog.confirm({
      title: gt("Stop receiving messages from {agent}?", { agent: title }),
      message: gt(
        "The current conversation ends right away and this agent can't message you again. You can turn this back on later.",
      ),
      confirmText: gt("Stop receiving"),
      destructive: true,
      onConfirm: () =>
        void clubHubOutreaches.block(agentDmAgentId).then(
          () =>
            Dialog.alert(
              gt("Stopped receiving"),
              gt("{agent} can no longer message you.", { agent: title }),
            ),
          (error: unknown) =>
            Dialog.alert(
              gt("Couldn't update the setting"),
              error instanceof Error ? error.message : gt("Please try again later."),
            ),
        ),
    });
  };
  const resumeReceiving = () => {
    if (agentDmAgentId === null) return;
    void clubHubOutreaches
      .unblock(agentDmAgentId)
      .catch((error: unknown) =>
        Dialog.alert(
          gt("Couldn't update the setting"),
          error instanceof Error ? error.message : gt("Please try again later."),
        ),
      );
  };
  const agentDmOwnerUserId = room?.kind === "dm_agent" ? room.ownerUserId : null;
  const openOwnerDm = () => {
    if (agentDmOwnerUserId === null) return;
    void createClubHubRoom({ kind: "dm_human", peerUserId: agentDmOwnerUserId }).then(
      (created) => navigation.dispatch(StackActions.push("ClubHubRoom", { roomId: created.id })),
      (error: unknown) =>
        Dialog.alert(
          gt("Couldn't open the chat"),
          error instanceof Error ? error.message : gt("Please try again later."),
        ),
    );
  };

  // 「转为任务」= 回复选中消息并 @ Agent，Hub 直接建任务挂到这条消息下（与桌面端共用构造）。
  const claimMessageAsTask = async (messageSeq: number, agent: OwnGroupAgent) => {
    if (claimingSeq === messageSeq) return;
    setClaimingSeq(messageSeq);
    const dispatch = buildClubHubTaskDispatchMessage({
      agent,
      target: { kind: "message", seq: messageSeq },
    });
    try {
      await sendClubHubMessage({ roomId, clientMsgId: uuidv4(), msgType: "text", ...dispatch });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't convert to task"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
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
    setClaimingFollowUpKey(key);
    try {
      await sendClubHubMessage({
        roomId,
        clientMsgId: uuidv4(),
        msgType: "text",
        ...buildClubHubTaskDispatchMessage({
          agent,
          target: { kind: "follow-up", cardSeq, index, text: itemText },
        }),
      });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't convert to task"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setClaimingFollowUpKey((current) => (current === key ? null : current));
  };

  const openHubLink = (href: string) => {
    if (isHubMentionHref(href)) return;
    const link = parseThreadLinkHref(href);
    if (link) {
      if (link.environmentId && readableEnvironments.has(link.environmentId)) {
        openLinkedThread({ environmentId: link.environmentId, threadId: link.threadId });
      } else {
        Dialog.alert(gt("Thread unavailable"));
      }
      return;
    }
    if (sourceControlClients.parseChangeRequestUrl(href) !== null) {
      void openPullRequest(href);
      return;
    }
    void Linking.openURL(href).catch(() => undefined);
  };

  const handleRevokeGrant = async () => {
    if (!room || room.kind !== "task" || taskBusy) return;
    setTaskBusy(true);
    try {
      await revokeClubHubTaskGrant(roomId);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't revoke authorization"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setTaskBusy(false);
  };

  const handleDecideApproval = async (
    approvalId: string,
    decision: "approved" | "rejected",
    scope?: HubAgentApprovalScope,
  ) => {
    if (approvalBusyId) return;
    setApprovalBusyId(approvalId);
    const input = scope
      ? { roomId, approvalId, decision, scope }
      : { roomId, approvalId, decision };
    try {
      await decideClubHubApproval(input);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't submit approval"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setApprovalBusyId(null);
  };

  // 人与 Agent 的正文都走私聊同一套 Markdown 渲染，@成员 作为内联链接着色。
  // 已落库正文按内容缓存 @ 链接解析结果；流式正文每次都在变，不进缓存。
  const renderHubMarkdown = (text: string, userMessage = false, streaming = false) => (
    <ClubStandaloneMarkdownContent
      markdown={autolinkClubThreads(
        streaming
          ? linkHubMentionsInMarkdown(text, mentionNames)
          : linkHubMentionsInMarkdownCached(text, mentionNames),
      )}
      onLinkPress={openHubLink}
      linkCustomization={mentionLinkCustomization}
      userMessage={userMessage}
    />
  );

  // 群任务卡：编号 + 状态 + 标题 + 结果摘要；待处理项可「转为任务」，底部「打开任务 ›」，对齐桌面端。
  const renderTaskCard = (message: HubLocalMessage, card: ParsedTaskCardBody) => {
    const { recap, taskRoomId, taskNumber } = card;
    const taskRoom = taskRoomId ? roomsById.get(taskRoomId) : undefined;
    const cardCode = taskRoom
      ? formatClubHubRoomTaskCode(taskRoom, resolveText, room?.taskKey)
      : formatClubTaskCode("group", taskNumber, resolveText);
    const taskStatus = taskRoom?.taskStatus ?? "done";
    const statusColor =
      taskStatus === "done"
        ? palette.statusDone
        : taskStatus === "closed"
          ? palette.muted
          : palette.statusRunning;
    const cardSeq = message.seq;
    return (
      <View
        style={[styles.taskCard, { backgroundColor: palette.surface, borderColor: palette.hair }]}
      >
        <View style={styles.taskCardHeader}>
          {cardCode !== null ? (
            <View
              style={[
                styles.taskNumberBadge,
                {
                  backgroundColor: palette.hubTaskBadgeBg,
                  borderColor: palette.hubTaskBadgeBorder,
                },
              ]}
            >
              <SymbolView name="person.2" size={10} tintColor={palette.muted} />
              <Text style={[styles.taskNumberBadgeText, { color: palette.hubTaskBadgeInk }]}>
                {cardCode}
              </Text>
            </View>
          ) : null}
          <Text style={[styles.taskCardMeta, { color: palette.muted }]}>
            {gt("Task summary ·")}
          </Text>
          <Text style={[styles.taskCardMeta, { color: statusColor, fontWeight: "600" }]}>
            {hubTaskStatusLabel(taskStatus, resolveMessage)}
          </Text>
        </View>
        <Text style={[styles.taskCardTitle, { color: palette.ink }]}>{recap.title}</Text>
        {renderHubMarkdown(recap.result)}
        {recap.remaining.length > 0 ? (
          <View style={[styles.taskCardRemaining, { backgroundColor: palette.surfaceSoft }]}>
            <Text style={[styles.taskCardMeta, { color: palette.muted }]}>{gt("To do")}</Text>
            {recap.remaining.map((itemText, itemIndex) => {
              const key = cardSeq !== null ? taskCardFollowUpKey(cardSeq, itemIndex) : null;
              const followUp = key ? followUpsByKey.get(key) : undefined;
              const busy = key !== null && claimingFollowUpKey === key;
              return (
                <View key={itemText} style={styles.taskCardRemainingRow}>
                  <Text style={[styles.taskCardRemainingText, { color: palette.body }]}>
                    {itemText}
                  </Text>
                  {followUp ? (
                    followUp.tasks.length > 0 ? (
                      followUp.tasks.map((task) => {
                        const taskCode = formatClubHubRoomTaskCode(task, resolveText);
                        return (
                          <Pressable
                            key={task.id}
                            accessibilityRole="button"
                            onPress={() => openHubTask(task.id)}
                            style={[
                              styles.taskCardChip,
                              { backgroundColor: palette.surfaceRaised },
                            ]}
                          >
                            <Text
                              style={[styles.taskCardChipText, { color: palette.statusRunning }]}
                            >
                              {taskCode !== null
                                ? gt("Converted to {code}", { code: taskCode })
                                : gt("Converted to task")}
                            </Text>
                          </Pressable>
                        );
                      })
                    ) : (
                      <Text style={[styles.taskCardChipText, { color: palette.muted }]}>
                        {gt("Creating…")}
                      </Text>
                    )
                  ) : isGroupRoom && cardSeq !== null && myGroupAgents.length > 0 ? (
                    myGroupAgents.length === 1 ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt("Ask {name} to create a task", {
                          name: myGroupAgents[0]!.name,
                        })}
                        disabled={busy}
                        hitSlop={PILL_HIT_SLOP}
                        onPress={() =>
                          claimFollowUpAsTask(cardSeq, itemIndex, itemText, myGroupAgents[0]!)
                        }
                        style={[
                          styles.pillButton,
                          {
                            backgroundColor: palette.ink,
                            borderColor: palette.ink,
                            opacity: busy ? 0.5 : 1,
                          },
                        ]}
                      >
                        <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                          {gt("Convert to task")}
                        </Text>
                      </Pressable>
                    ) : (
                      <Menu
                        title={gt("Choose the responsible Agent")}
                        actions={myGroupAgents.map((agent) => ({
                          id: agent.id,
                          title: agent.name,
                          subtitle: agent.online ? gt("Online") : gt("Offline"),
                        }))}
                        onPressAction={({ nativeEvent }) => {
                          const agent = myGroupAgents.find(
                            (candidate) => candidate.id === nativeEvent.event,
                          );
                          if (agent) claimFollowUpAsTask(cardSeq, itemIndex, itemText, agent);
                        }}
                      >
                        <View
                          style={[
                            styles.pillButton,
                            {
                              backgroundColor: palette.ink,
                              borderColor: palette.ink,
                              opacity: busy ? 0.5 : 1,
                            },
                          ]}
                        >
                          <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                            {gt("Convert to task")}
                          </Text>
                        </View>
                      </Menu>
                    )
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
        {taskRoom?.kind === "task" ? (
          <View style={styles.taskCardFooter}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Open task {title}", { title: recap.title })}
              hitSlop={PILL_HIT_SLOP}
              onPress={() => openHubTask(taskRoom.id)}
              style={[
                styles.pillButton,
                { backgroundColor: palette.surface, borderColor: palette.hair },
              ]}
            >
              <Text style={[styles.pillButtonLabel, { color: palette.ink }]}>
                {gt("Open task ›")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  // 引用块：点按跳到原消息（未加载时先补载更早消息再定位）。
  const renderQuote = (replyToSeq: number | null) => {
    if (replyToSeq === null) return null;
    const quoted = messageBySeq.get(replyToSeq);
    if (!quoted && !hasMore) return null;
    const quotedSender = quoted ? resolveSender(quoted.senderKind, quoted.senderId) : null;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Jump to quoted message")}
        onPress={() => void scrollToMessageSeq(replyToSeq)}
        style={({ pressed }) => [
          styles.quoteBox,
          { borderLeftColor: palette.muted },
          pressed && { opacity: 0.55 },
        ]}
      >
        <Text numberOfLines={1} style={[styles.quoteSender, { color: palette.muted }]}>
          {quotedSender?.name ?? gt("Quoted message")}
        </Text>
        <Text numberOfLines={2} style={[styles.quoteText, { color: palette.body }]}>
          {quoted ? hubMessageText(quoted.body) : gt("View original message")}
        </Text>
      </Pressable>
    );
  };

  const handleCancelQueuedMessage = async (clientMsgId: string) => {
    try {
      const canceled = await cancelQueuedClubHubMessage(roomId, clientMsgId);
      if (!canceled) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't cancel message"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
  };

  const renderDeliveryHint = (item: HubLocalMessage) => {
    if (item.state === "pending") {
      if (item.error) {
        return (
          <Text style={[styles.deliveryHint, { color: palette.statusWaiting }]}>{item.error}</Text>
        );
      }
      const meta = item.clientMsgId ? hubHealth.outboxMeta.get(item.clientMsgId) : undefined;
      if (meta && meta.phase === "queued" && !meta.everSent) {
        const waitingForNetwork =
          workspaceState.networkStatus === "offline" ||
          hubHealth.networkOffline ||
          hubHealth.status !== "connected";
        return (
          <View style={styles.deliveryHintRow}>
            <Text
              style={[
                styles.deliveryHint,
                { color: waitingForNetwork ? palette.statusWaiting : palette.muted },
              ]}
            >
              {waitingForNetwork
                ? gt("Waiting for network · Auto-sends when back online")
                : gt("Waiting to send")}
            </Text>
            {item.clientMsgId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Cancel queued message")}
                hitSlop={8}
                onPress={() => void handleCancelQueuedMessage(item.clientMsgId!)}
              >
                <Text style={[styles.deliveryHint, { color: palette.muted }]}>{gt("Cancel")}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      }
      const elapsedMs = meta?.sentAtMs != null ? Math.max(0, pendingTickMs - meta.sentAtMs) : 1_000;
      if (elapsedMs < 1_000) return null;
      return (
        <Text style={[styles.deliveryHint, { color: palette.muted }]}>
          {elapsedMs >= 5_000
            ? gt("Confirming delivery…", { $context: "message delivery state" })
            : gt("Sending…", { $context: "message delivery state" })}
        </Text>
      );
    }
    if (item.state === "failed") {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Resend message")}
          disabled={!item.clientMsgId}
          onPress={() => {
            if (item.clientMsgId) void handleRetryMessage(item.clientMsgId);
          }}
        >
          <Text style={[styles.deliveryHint, { color: palette.statusFailed }]}>
            {item.clientMsgId
              ? gt("{error} · Tap to retry, long press to delete", {
                  error: item.error || gt("Send failed"),
                })
              : item.error || gt("Send failed")}
          </Text>
        </Pressable>
      );
    }
    return null;
  };

  // 对齐桌面端：真人（自己与同事）一种底色，Agent 更弱的中性底 + 细描边；Agent 正文仍走 Markdown。
  const bubbleStyle = (
    isAgent: boolean,
    isSelf: boolean,
    markdown: string | null,
    grouping?: { readonly groupedWithPrevious?: boolean; readonly groupedWithNext?: boolean },
  ) => {
    const maxWidth = isSelf ? selfBubbleMaxWidth : otherBubbleMaxWidth;
    const wide = markdown !== null && hasWideMarkdownBlock(markdown, WIDE_MARKDOWN_BLOCK_OPTIONS);
    return [
      styles.bubble,
      isAgent
        ? { backgroundColor: palette.agentBubble, borderColor: palette.agentBubbleBorder }
        : { backgroundColor: palette.humanBubble, borderColor: palette.humanBubbleBorder },
      grouping?.groupedWithPrevious &&
        (isSelf ? { borderTopRightRadius: 6 } : { borderTopLeftRadius: 6 }),
      grouping?.groupedWithNext &&
        (isSelf ? { borderBottomRightRadius: 6 } : { borderBottomLeftRadius: 6 }),
      { maxWidth },
      wide && { width: maxWidth },
    ];
  };

  const openAgentProcess = (agentId: string) => {
    if (
      (!isGroupRoom && !isTaskRoom) ||
      !canViewTaskAgentFullSession({
        agentOwnerUserId: agentOwnerById.get(agentId),
        viewerUserId: currentUserId,
      })
    )
      return undefined;
    const thread = resolveClubHubAgentThread(roomId, agentId, viewableThreads);
    return thread
      ? () =>
          selectDetail({
            name: "Thread",
            params: { environmentId: thread.environmentId, threadId: thread.id },
          })
      : undefined;
  };

  const renderProcessAction = (onPress: (() => void) | undefined) =>
    onPress ? (
      <Pressable accessibilityRole="button" onPress={onPress} hitSlop={8}>
        <Text style={[styles.senderMeta, { color: palette.muted }]}>{gt("View process")}</Text>
      </Pressable>
    ) : null;

  const renderSenderLine = (
    name: string,
    isAgent: boolean,
    meta?: string,
    onOpenProcess?: () => void,
  ) => (
    <View style={styles.senderLine}>
      <Text numberOfLines={1} style={[styles.senderName, { color: palette.ink }]}>
        {name}
      </Text>
      {isAgent ? (
        <View style={[styles.agentPill, { backgroundColor: palette.surfaceRaised }]}>
          <Text style={[styles.agentPillText, { color: palette.muted }]}>{gt("Agent")}</Text>
        </View>
      ) : null}
      {renderProcessAction(onOpenProcess)}
      {meta ? (
        <Text numberOfLines={1} style={[styles.senderMeta, { color: palette.muted }]}>
          {meta}
        </Text>
      ) : null}
    </View>
  );

  const renderAvatarColumn = (
    actorId: string,
    sender: { readonly name: string; readonly avatarUrl: string | null } | null,
  ) => (
    <View style={styles.avatarColumn}>
      {sender ? (
        <ClubAvatar
          environmentId={null}
          avatarId={actorId}
          avatarUrl={sender.avatarUrl}
          name={sender.name}
          size={HUB_AVATAR_SIZE}
          fontSize={14}
        />
      ) : null}
    </View>
  );

  const renderReactions = (item: HubLocalMessage, alignEnd: boolean) => {
    const msgReactions = item.seq !== null ? (reactionsBySeq.get(item.seq) ?? []) : [];
    if (msgReactions.length === 0 || item.seq === null) return null;
    const messageSeq = item.seq;
    return (
      <View style={[styles.reactionRow, alignEnd && styles.reactionRowEnd]}>
        {msgReactions.map((reaction) => (
          <Pressable
            key={reaction.emoji}
            accessibilityRole="button"
            accessibilityLabel={gt(
              "{count, plural, one {{emoji} {count} person} other {{emoji} {count} people}}",
              { emoji: reaction.emoji, count: reaction.count },
            )}
            accessibilityHint={
              reaction.reactedByMe ? gt("Remove your reaction") : gt("Add the same reaction")
            }
            accessibilityState={{ selected: reaction.reactedByMe }}
            onPress={() => sendReaction(messageSeq, reaction.emoji)}
            style={[
              styles.reactionPill,
              {
                backgroundColor: reaction.reactedByMe
                  ? palette.surfaceOverlay
                  : palette.surfaceRaised,
                borderColor: reaction.reactedByMe ? palette.ink : palette.hair,
              },
            ]}
          >
            <Text style={[styles.reactionText, { color: palette.ink }]}>
              {`${reaction.emoji} ${reaction.count}`}
            </Text>
          </Pressable>
        ))}
      </View>
    );
  };

  const renderMessageMenu = (item: HubLocalMessage, bodyText: string, children: ReactNode) => {
    const canClaim = isGroupRoom && item.seq !== null && myGroupAgents.length > 0;
    return (
      <Menu
        shouldOpenOnLongPress
        actions={buildClubMessageMenuActions({
          canRetry: item.state === "failed" && Boolean(item.clientMsgId),
          canQuote: item.seq !== null,
          hasText: bodyText.length > 0,
          canReact: item.seq !== null,
          claimAgents: canClaim ? myGroupAgents : [],
          claimBusy: claimingSeq === item.seq,
        })}
        onPressAction={({ nativeEvent }) => {
          const action = parseClubMessageMenuEvent(nativeEvent.event);
          if (!action) return;
          switch (action.kind) {
            case "retry":
              if (item.clientMsgId) void handleRetryMessage(item.clientMsgId);
              return;
            case "discard":
              if (item.clientMsgId) void handleDiscardMessage(item.clientMsgId);
              return;
            case "forward":
              forwardClubMessage(
                {
                  id: item.id,
                  text: bodyText,
                  senderName: resolveSender(item.senderKind, item.senderId).name,
                  attachments: item.attachments?.map((file) => ({
                    source: "hub",
                    roomId,
                    attachmentId: file.id,
                    name: file.name,
                    mimeType: file.mimeType,
                  })),
                },
                roomId,
              );
              return;
            case "quote":
              setReplyTarget(item);
              return;
            case "copy":
              copyTextWithHaptic(bodyText);
              return;
            case "select":
              setSelectionText(bodyText);
              return;
            case "claim": {
              const agent = myGroupAgents.find((candidate) => candidate.id === action.agentId);
              if (agent && item.seq !== null) claimMessageAsTask(item.seq, agent);
              return;
            }
            case "react":
              if (item.seq !== null) {
                sendReaction(item.seq, action.emoji);
              }
              return;
          }
        }}
      >
        {children}
      </Menu>
    );
  };

  const renderMessageItem = (item: HubLocalMessage, index: number) => {
    const previous = messages[index - 1];
    const itemMs = Date.parse(item.createdAt);
    const prevMs = previous ? Date.parse(previous.createdAt) : undefined;
    const showTime =
      Number.isFinite(itemMs) &&
      startsClubTimeCluster(itemMs, Number.isFinite(prevMs) ? prevMs : undefined);
    const timeSeparator = showTime ? <ClubChatTimeSeparator timestamp={item.createdAt} /> : null;
    const bodyText = hubMessageText(item.body);
    const skillShare = readHubSkillShareCard(item.body);
    const liveHtml = splitClubHubLiveHtml({
      body: item.body,
      attachments: item.attachments ?? [],
      hubUrl: activeHubUrl,
      now: openedAt,
    });
    const skillAttachment = splitClubHubSkillShareAttachment(liveHtml.attachments, skillShare);

    if (item.senderKind === "system") {
      return (
        <View style={styles.systemRow}>
          {timeSeparator}
          <View style={[styles.systemCapsule, { backgroundColor: palette.surfaceRaised }]}>
            <Text style={[styles.systemText, { color: palette.muted }]}>{bodyText}</Text>
          </View>
          {renderBranchRows(item.seq, false)}
        </View>
      );
    }

    const isSelf =
      item.senderKind === "user" && currentUserId !== null && item.senderId === currentUserId;
    const isAgent = item.senderKind === "agent";
    const sender = resolveSender(item.senderKind, item.senderId);
    const card = item.msgType === "task_card" ? parseTaskCardBody(item.body) : null;
    const next = messages[index + 1];
    const nextMs = next ? Date.parse(next.createdAt) : undefined;
    const continuesPrevious =
      !showTime &&
      previous !== undefined &&
      previous.senderKind === item.senderKind &&
      previous.senderId === item.senderId &&
      previous.msgType !== "task_card" &&
      Number.isFinite(itemMs) &&
      Number.isFinite(prevMs) &&
      itemMs - (prevMs ?? 0) <= 120_000;
    const groupedWithPrevious = !isSelf && continuesPrevious;
    const ownAvatarSlot = isSelf
      ? resolveClubOwnAvatarSlot({ showOwnAvatar, groupedWithPrevious: continuesPrevious })
      : "none";
    const groupedWithNext =
      next !== undefined &&
      next.senderKind === item.senderKind &&
      next.senderId === item.senderId &&
      next.msgType !== "task_card" &&
      Number.isFinite(itemMs) &&
      Number.isFinite(nextMs) &&
      (nextMs ?? 0) - itemMs <= 120_000 &&
      !startsClubTimeCluster(nextMs ?? 0, itemMs);

    const content = card
      ? renderTaskCard(item, card)
      : renderMessageMenu(
          item,
          bodyText,
          <Pressable
            style={bubbleStyle(isAgent, isSelf, isAgent ? bodyText : null, {
              groupedWithPrevious: continuesPrevious,
              groupedWithNext,
            })}
          >
            {renderQuote(item.replyToSeq)}
            {bodyText ? renderHubMarkdown(bodyText, !isAgent) : null}
            {skillShare ? (
              <ClubSkillShareCard
                roomId={roomId}
                card={skillShare}
                attachment={skillAttachment.archive}
              />
            ) : null}
            {liveHtml.live.map((render) => (
              <ClubHubLiveHtml
                key={render.url}
                roomId={roomId}
                render={render}
                onPressPreviewImage={setPreviewFile}
              />
            ))}
            {skillAttachment.remaining.length > 0 ? (
              <ClubHubMessageAttachments
                roomId={roomId}
                attachments={skillAttachment.remaining}
                hasText={Boolean(bodyText)}
                onPressPreviewImage={setPreviewFile}
              />
            ) : null}
            {isAgent ? (
              <ClubHubReplyExtras
                body={item.body}
                renderMarkdown={(text) => renderHubMarkdown(text)}
              />
            ) : null}
            {renderDeliveryHint(item)}
          </Pressable>,
        );

    return (
      <View
        style={[
          styles.messageItem,
          groupedWithNext && styles.messageItemCompact,
          highlightedSeq !== null &&
            item.seq === highlightedSeq && {
              backgroundColor: palette.surfaceRaised,
              borderRadius: 12,
            },
        ]}
      >
        {timeSeparator}
        {isSelf ? (
          <View style={styles.selfRow}>
            <View style={styles.selfColumn}>
              {content}
              {renderReactions(item, true)}
              {renderBranchRows(item.seq, true)}
            </View>
            {ownAvatarSlot === "none"
              ? null
              : renderAvatarColumn(item.senderId, ownAvatarSlot === "avatar" ? sender : null)}
          </View>
        ) : (
          <View style={styles.otherRow}>
            {renderAvatarColumn(item.senderId, groupedWithPrevious ? null : sender)}
            <View style={styles.otherColumn}>
              {groupedWithPrevious
                ? null
                : renderSenderLine(
                    sender.name,
                    isAgent,
                    undefined,
                    isAgent ? openAgentProcess(item.senderId) : undefined,
                  )}
              {content}
              {renderReactions(item, false)}
              {renderBranchRows(item.seq, false)}
            </View>
          </View>
        )}
      </View>
    );
  };

  // 流式回复与已落库的 Agent 消息同一套头像列 + 名称行 + 气泡；尚无正文时只显示一行轻状态。
  const renderStreamItem = ({ agentId, status }: HubStreamRow, text: string) => {
    const agent = resolveSender("agent", agentId);
    const onOpenProcess = openAgentProcess(agentId);
    const statusText = status || (isTaskRoom ? gt("Running…") : gt("Replying…"));
    // 任务线程运行中只显示状态，正文以最终提交为准（与桌面端一致）。
    if (isTaskRoom || !text.trim()) {
      return (
        <View style={[styles.messageItem, styles.streamWaitingRow]}>
          <ClubAvatar
            environmentId={null}
            avatarId={agentId}
            avatarUrl={agent.avatarUrl}
            name={agent.name}
            size={22}
            fontSize={10}
          />
          <Text numberOfLines={1} style={[styles.streamWaitingText, { color: palette.muted }]}>
            <Text style={{ color: palette.ink, fontWeight: "500" }}>{agent.name}</Text>
            {` · ${statusText}`}
          </Text>
          {renderProcessAction(onOpenProcess)}
        </View>
      );
    }
    return (
      <View style={styles.messageItem}>
        <View style={styles.otherRow}>
          {renderAvatarColumn(agentId, agent)}
          <View style={styles.otherColumn}>
            {renderSenderLine(agent.name, true, statusText, onOpenProcess)}
            <View style={bubbleStyle(true, false, text)}>
              {renderHubMarkdown(text, false, true)}
            </View>
          </View>
        </View>
      </View>
    );
  };

  const branchLineColor = palette.muted;
  const renderBranchRows = (messageSeq: number | null, alignEnd: boolean) => {
    if (messageSeq === null || !room) return null;
    // 与桌面端一致：审批产生的任务挂在审批（原请求消息）下，其余任务按 sourceSeq 挂。
    const tasks = (tasksBySourceSeq.get(messageSeq) ?? []).filter(
      (task) => !approvalTaskIds.has(task.id) && !recappedTaskIds.has(task.id),
    );
    const rowApprovals = approvalsBySeq.get(messageSeq) ?? [];
    const rowMemoryRequests = memoryRequestsBySeq.get(messageSeq) ?? [];
    if (tasks.length === 0 && rowApprovals.length === 0 && rowMemoryRequests.length === 0) {
      return null;
    }
    const line = (
      <View
        style={[
          styles.branchLine,
          alignEnd ? styles.branchLineEnd : styles.branchLineStart,
          { borderColor: branchLineColor },
        ]}
      />
    );
    const renderTaskRow = (entry: {
      readonly key: string;
      readonly targetRoomId: string;
      readonly accessibilityLabel: string;
      readonly titleText: string;
      readonly middleText: string;
      readonly statusKey: ReturnType<typeof resolveClubHubTaskStatus>["key"];
      readonly statusLabel: string;
      readonly targetRoom?: HubLocalRoomSummary;
      readonly agentId: string | null;
      readonly agent: { readonly name: string; readonly avatarUrl: string | null } | null;
    }) => {
      const statusColor =
        entry.statusKey === "done" || entry.statusKey === "replied"
          ? palette.statusDone
          : entry.statusKey === "closed"
            ? palette.muted
            : entry.statusKey === "waiting"
              ? palette.statusWaiting
              : palette.statusRunning;
      return (
        <Pressable
          key={entry.key}
          accessibilityRole="button"
          accessibilityLabel={entry.accessibilityLabel}
          onPress={() => openHubTask(entry.targetRoomId, entry.targetRoom)}
          style={({ pressed }) => [
            styles.branchRow,
            alignEnd && styles.branchRowEnd,
            pressed && { backgroundColor: palette.surfaceOverlay },
          ]}
        >
          {alignEnd ? null : line}
          {entry.agent && entry.agentId ? (
            <ClubAvatar
              environmentId={null}
              avatarId={entry.agentId}
              avatarUrl={entry.agent.avatarUrl}
              name={entry.agent.name}
              size={18}
              fontSize={9}
            />
          ) : null}
          <Text numberOfLines={1} style={[styles.branchStrong, { color: palette.ink }]}>
            {entry.titleText}
          </Text>
          <Text style={[styles.branchText, { color: palette.muted }]}>{entry.middleText}</Text>
          <Text style={[styles.branchStrong, { color: statusColor }]}>{entry.statusLabel}</Text>
          <SymbolView name="chevron.right" size={11} tintColor={palette.muted} />
          {alignEnd ? line : null}
        </Pressable>
      );
    };
    return (
      <View
        style={[styles.branchGroup, alignEnd ? styles.branchGroupEnd : styles.branchGroupStart]}
      >
        {tasks.map((task) => {
          const agent = task.assigneeAgentId ? resolveSender("agent", task.assigneeAgentId) : null;
          const replies = Math.max(task.lastSeq - 1, 0);
          const taskPendingCount =
            hubPendingApprovals.filter(
              (item) => item.taskRoomId === task.id && item.status === "pending",
            ).length + (localRuntimePendingByRoomId.get(task.id) ?? 0);
          const resolved = resolveClubHubTaskStatus({
            room: task,
            pendingApprovalsCount: taskPendingCount,
            hasActiveStreams: activeStreamRoomIds.has(task.id),
          });
          return renderTaskRow({
            key: task.id,
            targetRoomId: task.id,
            accessibilityLabel: gt("Open task {title}", { title: task.name ?? "" }),
            titleText: formatClubHubRoomTaskCode(task, resolveText) ?? task.name ?? gt("Task"),
            middleText:
              replies > 0
                ? gt("{count, plural, one {· {count} reply ·} other {· {count} replies ·}}", {
                    count: replies,
                  })
                : "·",
            statusKey: resolved.key,
            statusLabel: resolved.label,
            targetRoom: task,
            agentId: task.assigneeAgentId,
            agent,
          });
        })}
        {rowApprovals.map((approval) => {
          const agent = resolveSender("agent", approval.agentId);
          if (
            approval.status === "approved" &&
            approval.taskRoomId &&
            approval.taskRoomId !== roomId
          ) {
            const taskRoom = roomsById.get(approval.taskRoomId);
            const taskPendingCount =
              hubPendingApprovals.filter(
                (item) => item.taskRoomId === approval.taskRoomId && item.status === "pending",
              ).length + (localRuntimePendingByRoomId.get(approval.taskRoomId) ?? 0);
            const resolved = resolveClubHubTaskStatus({
              room: taskRoom ?? {
                id: approval.taskRoomId,
                taskStatus: "open",
              },
              pendingApprovalsCount: taskPendingCount,
              hasActiveStreams: activeStreamRoomIds.has(approval.taskRoomId),
            });
            return renderTaskRow({
              key: approval.id,
              targetRoomId: approval.taskRoomId,
              accessibilityLabel: gt("Open task {title}", {
                title: taskRoom?.name ?? gt("{name}'s task", { name: agent.name }),
              }),
              titleText:
                (taskRoom ? formatClubHubRoomTaskCode(taskRoom, resolveText) : null) ??
                taskRoom?.name ??
                gt("{name}'s task", { name: agent.name }),
              middleText: "·",
              statusKey: resolved.key,
              statusLabel: resolved.label,
              ...(taskRoom ? { targetRoom: taskRoom } : {}),
              agentId: approval.agentId,
              agent,
            });
          }
          const isOwner = currentUserId !== null && approval.ownerUserId === currentUserId;
          const ownerName = isOwner ? gt("You") : resolveSender("user", approval.ownerUserId).name;
          const revoked = approval.revokedAt !== null;
          const dotColor =
            approval.status === "pending"
              ? palette.statusWaiting
              : approval.status === "approved" && !revoked
                ? palette.statusDone
                : palette.muted;
          const label =
            approval.status === "pending"
              ? isOwner
                ? gt("Waiting for your confirmation")
                : gt("Waiting for {name} to confirm", { name: ownerName })
              : approval.status === "approved"
                ? revoked
                  ? gt("{name} revoked authorization", { name: ownerName })
                  : approval.scope === "thread"
                    ? gt("{name} approved the entire thread", { name: ownerName })
                    : approval.scope === "once"
                      ? gt("{name} approved this time", { name: ownerName })
                      : gt("{name} approved", { name: ownerName })
                : gt("{name} rejected", { name: ownerName });
          return (
            <View key={approval.id} style={[styles.branchRow, alignEnd && styles.branchRowEnd]}>
              {alignEnd ? null : line}
              <ClubAvatar
                environmentId={null}
                avatarId={approval.agentId}
                avatarUrl={agent.avatarUrl}
                name={agent.name}
                size={18}
                fontSize={9}
              />
              <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
              <Text numberOfLines={1} style={[styles.branchText, { color: palette.muted }]}>
                {label}
              </Text>
              {alignEnd ? line : null}
            </View>
          );
        })}
        {rowMemoryRequests.map((request) => {
          const agent = resolveSender("agent", request.agentId);
          const canAnswer =
            currentUserId !== null &&
            (request.requesterUserId === currentUserId || parentRoomOwnerUserId === currentUserId);
          return (
            <ClubMemoryRequestCard
              key={request.id}
              status={request.status}
              summary={request.summary}
              scope="room"
              target="memory"
              oldContent={request.oldContent}
              initialContent={request.newContent}
              iconColor={palette.muted}
              className="mt-1 mb-0 self-stretch"
              leadingAccessory={
                <ClubAvatar
                  environmentId={null}
                  avatarId={request.agentId}
                  avatarUrl={agent.avatarUrl}
                  name={agent.name}
                  size={18}
                  fontSize={9}
                />
              }
              readOnlyNotice={gt(
                "Only the requester or group owner can confirm writing to the project Notebook.",
              )}
              onSubmit={
                canAnswer
                  ? (decision, editedContent) =>
                      handleAnswerMemoryRequest(request, decision, editedContent)
                  : undefined
              }
            />
          );
        })}
      </View>
    );
  };

  return (
    <View style={[styles.screen, { backgroundColor: palette.canvas }]}>
      <AppBar
        title={title}
        subtitle={hubConnectionLabel ?? subtitle}
        surfaceColor={palette.canvas}
        onBackToList={backToList}
        iosTitleContent={
          room?.kind === "task" ? (
            <ClubTaskHeaderTitle
              title={room.name ?? title}
              taskCode={formatClubHubRoomTaskCode(room, resolveText, parentRoom?.taskKey)}
              taskCodeKind="group"
              originLabel={parentRoom?.name ? gt("From {name}", { name: parentRoom.name }) : null}
              connectionLabel={hubConnectionLabel}
              statusKey={taskDisplayStatus?.key ?? null}
              statusLabel={taskDisplayStatus ? resolveMessage(taskDisplayStatus.label) : null}
              statusTone={taskDisplayStatus?.tone ?? null}
            />
          ) : undefined
        }
        // 主操作（验收通过 / 重新打开）放在标题栏；低频操作收进「更多」，废弃放最后、标红并二次确认。
        actions={
          taskActions.accept
            ? [
                {
                  accessibilityLabel: resolveMessage(CLUB_TASK_ACTION_LABELS.accept),
                  icon: "checkmark.circle",
                  disabled: taskBusy,
                  onPress: () => void handleAcceptTask(),
                },
              ]
            : taskActions.reopen
              ? [
                  {
                    accessibilityLabel: resolveMessage(CLUB_TASK_ACTION_LABELS.reopen),
                    icon: "arrow.uturn.backward",
                    disabled: taskBusy,
                    onPress: () => void handleSetTaskStatus("open"),
                  },
                ]
              : []
        }
        menus={[
          {
            title: gt("More"),
            icon: "ellipsis",
            items: [
              {
                id: "members",
                title:
                  room?.kind === "group"
                    ? gt("Group profile")
                    : voiceMessages(hubRoomMembersTitle(room?.kind), {
                        count: resolvedMembers.length,
                      }),
                icon: room?.kind === "group" ? "info.circle" : "person.2",
                onPress: () => setMembersOpen(true),
              },
              ...(agentDmOutreachId !== null
                ? [
                    {
                      id: "end-outreach",
                      title: gt("End chat"),
                      icon: "xmark.circle" as const,
                      destructive: true,
                      onPress: confirmEndAgentDm,
                    },
                  ]
                : []),
              ...(agentDmAgentId !== null
                ? [
                    agentDmBlocked
                      ? {
                          id: "resume-receiving",
                          title: gt("Receive messages from this agent again"),
                          icon: "bell.badge" as const,
                          onPress: resumeReceiving,
                        }
                      : {
                          id: "stop-receiving",
                          title: gt("Stop receiving from this agent"),
                          icon: "bell.slash" as const,
                          destructive: true,
                          onPress: confirmStopReceiving,
                        },
                  ]
                : []),
              ...(canRevokeGrant
                ? [
                    {
                      id: "revoke-grant",
                      title: gt("Revoke authorization for entire thread"),
                      icon: "hand.raised" as const,
                      disabled: taskBusy,
                      onPress: () => void handleRevokeGrant(),
                    },
                  ]
                : []),
              ...(taskActions.close
                ? [
                    {
                      id: "danger",
                      inline: true,
                      items: [
                        {
                          id: "close-task",
                          title: resolveMessage(CLUB_TASK_ACTION_LABELS.abandon),
                          icon: "xmark.circle",
                          destructive: true,
                          disabled: taskBusy,
                          onPress: confirmCloseTask,
                        },
                      ],
                    },
                  ]
                : []),
            ],
          },
        ]}
        hideBottomBorder
      />

      {showCustodyStatusBar && room?.outreach ? (
        <View
          style={[
            styles.custodyStatusBar,
            { backgroundColor: palette.surface, borderColor: palette.hair },
          ]}
        >
          <View style={styles.custodyStatusCopy}>
            <Text style={[styles.custodyStatusTitle, { color: palette.ink }]} numberOfLines={1}>
              {gt("{owner} is away · {agent} is handling", {
                owner: title,
                agent: room.outreach.agentName ?? gt("Assistant"),
              })}
            </Text>
            {custodyBudget ? (
              <Text style={[styles.custodyStatusMeta, { color: palette.muted }]} numberOfLines={1}>
                {custodyBudget}
              </Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={noteOnlyBusy}
            hitSlop={PILL_HIT_SLOP}
            onPress={handleCustodyNoteOnly}
            style={[
              styles.custodyNoteOnlyBtn,
              { borderColor: palette.hair, opacity: noteOnlyBusy ? 0.5 : 1 },
            ]}
          >
            <Text style={[styles.custodyNoteOnlyLabel, { color: palette.ink }]}>
              {gt("Leave note only")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.flex}>
        {listMounted ? (
          // oxlint-disable-next-line t3code/require-registered-list-scroll -- HubRoomScrollView is passed through the iOS-only spread below (same as ThreadFeed); the prop is untyped and rejects undefined.
          <KeyboardAwareLegendList
            ref={listRef}
            dataKey={roomId}
            style={[styles.flex, { backgroundColor: palette.canvas }, landing.settlingStyle]}
            {...(Platform.OS === "ios" ? { ScrollViewComponent: HubRoomScrollView } : {})}
            // RN 0.81+ drops inset-area touches (facebook/react-native#54123), making blank post-send space unscrollable.
            applyWorkaroundForContentInsetHitTestBug
            data={feedItems}
            extraData={{
              reactionsBySeq,
              approvalsBySeq,
              tasksBySourceSeq,
              mentionNames,
              nowMs,
              highlightedSeq,
              roomsById,
              memberByKey,
              actorByKey,
              selfBubbleMaxWidth,
              otherBubbleMaxWidth,
              hubOutboxMeta: hubHealth.outboxMeta,
              pendingTickMs,
            }}
            estimatedItemSize={88}
            keyExtractor={(item) =>
              item.kind === "stream"
                ? `stream:${item.stream.runId}`
                : (item.message.clientMsgId ?? item.message.id)
            }
            getItemType={(item) => item.kind}
            contentInsetAdjustmentBehavior="never"
            scrollIndicatorInsets={Platform.OS === "ios" ? { top: topInset } : undefined}
            contentContainerStyle={[
              styles.messageList,
              { paddingTop: topInset + (isTaskRoom ? CLUB_TASK_SEGMENT_HEIGHT : 0) + 12 },
            ]}
            contentInsetEndAdjustment={contentInsetEndAdjustment}
            keyboardOffset={composerKeyboardOffset}
            keyboardLiftBehavior="whenAtEnd"
            freeze={freeze}
            initialScrollAtEnd
            onReady={() => {
              landing.onReady();
              reportListMetrics(true);
            }}
            maintainScrollAtEnd={HUB_ROOM_MAINTAIN_SCROLL_AT_END}
            maintainVisibleContentPosition
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={16}
            onScroll={handleListScroll}
            onStartReached={
              !landing.settling && hasMore && !loadingOlder && loadOlderError === null
                ? () => handleLoadOlder()
                : undefined
            }
            onStartReachedThreshold={CLUB_HISTORY_START_REACHED_THRESHOLD}
            ListHeaderComponent={
              primaryThreadMissing ||
              showOriginLocalHistoryLink ||
              hasMore ||
              loadingOlder ||
              loadOlderError !== null ? (
                <>
                  {primaryThreadMissing ? (
                    <Text style={[styles.primaryThreadHint, { color: palette.muted }]}>
                      {gt(
                        "This device doesn't have the task's main thread. Only collaboration results are shown here.",
                      )}
                    </Text>
                  ) : null}
                  {showOriginLocalHistoryLink ? (
                    <HistoryControl
                      color={palette.muted}
                      label={gt("View earlier local messages")}
                      onPress={openOriginLocalGroup}
                    />
                  ) : null}
                  <HistoryControl
                    color={palette.muted}
                    loading={loadingOlder}
                    error={loadOlderError}
                    onPress={hasMore ? () => void handleLoadOlder({ manual: true }) : undefined}
                  />
                </>
              ) : undefined
            }
            ListEmptyComponent={
              <View style={styles.emptyState}>
                <Text style={[styles.emptyTitle, { color: palette.muted }]}>
                  {gt("No messages yet. Say something to get started.")}
                </Text>
              </View>
            }
            renderItem={({ item, index }) =>
              item.kind === "stream" ? (
                isTaskRoom ? (
                  renderStreamItem(item.stream, "")
                ) : (
                  <LiveReply stream={item.stream} render={renderStreamItem} />
                )
              ) : (
                renderMessageItem(item.message, index)
              )
            }
          />
        ) : (
          <View style={[styles.flex, styles.emptyState, { backgroundColor: palette.canvas }]}>
            {snapshotLoadError ? (
              <>
                <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                  {gt("Messages couldn't be loaded")}
                </Text>
                <Text style={[styles.loadErrorDetail, { color: palette.muted }]}>
                  {snapshotLoadError}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Retry loading messages")}
                  onPress={() => void refreshClubHubRoom(roomId).catch(() => {})}
                  style={styles.retryButton}
                >
                  <Text style={[styles.loadOlderText, { color: palette.statusRunning }]}>
                    {gt("Retry")}
                  </Text>
                </Pressable>
              </>
            ) : !clubAccount.loading && clubAccount.session === null ? (
              <>
                <Text style={[styles.emptyTitle, { color: palette.ink }]}>
                  {gt("Please sign in first")}
                </Text>
                <Text style={[styles.loadErrorDetail, { color: palette.muted }]}>
                  {gt("Sign in to view messages in this group or task.")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Back", { $context: "navigate back" })}
                  onPress={goBackToWorkspace}
                  style={styles.retryButton}
                >
                  <Text style={[styles.loadOlderText, { color: palette.statusRunning }]}>
                    {gt("Back", { $context: "navigate back" })}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Text style={[styles.emptyTitle, { color: palette.muted }]}>
                {gt("Loading messages…")}
              </Text>
            )}
          </View>
        )}

        <KeyboardStickyView
          style={styles.composerOverlay}
          offset={{ closed: 0, opened: composerKeyboardOffset }}
        >
          <View ref={composerOverlayRef} collapsable={false} onLayout={onComposerLayout}>
            <FloatingWorkingControl
              colorScheme={themeAppearance === "dark" ? "dark" : "light"}
              status={null}
              devicePreview={null}
              browserPreview={null}
              agents={null}
              onOpenAgents={NO_OP}
              queuedCount={0}
              onOpenQueue={NO_OP}
              showScrollToEnd={listMounted && feedItems.length > 0 && !isAtEnd}
              jumpPills={listMounted ? mobileJumpPills : undefined}
              onPressJumpPill={handlePressJumpPill}
              onScrollToEnd={handleScrollToEnd}
            />

            {isUnassignedTask ? (
              <View
                testID="club-task-unassigned-banner"
                style={[
                  styles.statusBanner,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <Text style={[styles.statusBannerText, { color: palette.body }]}>
                  {gt(
                    "This task is currently unassigned. Existing progress is preserved. Assign one of your Agents to take over and continue.",
                  )}
                </Text>
                {parentGroupSnapshot === null ? (
                  <Text style={[styles.statusBannerHint, { color: palette.muted }]}>
                    {gt("Loading available Agents…")}
                  </Text>
                ) : ownParentAgents.length > 0 ? (
                  <View style={styles.takeoverActionsRow}>
                    {ownParentAgents.map((agent) => (
                      <Pressable
                        key={agent.id}
                        accessibilityRole="button"
                        disabled={takeoverBusy}
                        onPress={() => confirmTakeoverAgent(agent)}
                        style={({ pressed }) => [
                          styles.takeoverBtn,
                          { backgroundColor: palette.ink },
                          (pressed || takeoverBusy) && { opacity: 0.7 },
                        ]}
                      >
                        <Text style={[styles.takeoverBtnLabel, { color: palette.canvas }]}>
                          {gt("Take over with {agent}", { agent: agent.name })}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : (
                  <Text style={[styles.statusBannerHint, { color: palette.muted }]}>
                    {gt("Add one of your Agents to the group first to take over.")}
                  </Text>
                )}
              </View>
            ) : null}

            {offlineQueueNotice ? (
              <View
                testID="club-offline-queue-notice"
                style={[
                  styles.statusBanner,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.hair },
                ]}
              >
                <Text style={[styles.statusBannerHint, { color: palette.muted }]}>
                  {offlineQueueNotice.queued
                    ? gt(
                        "Host offline for {agents}. Message queued and will be handled once back online.",
                        { agents: offlineQueueNotice.agentNames.join(", ") },
                      )
                    : gt(
                        "Host offline for {agents}. New messages will queue and run once back online.",
                        { agents: offlineQueueNotice.agentNames.join(", ") },
                      )}
                </Text>
              </View>
            ) : null}
            {pendingLocalRuntimeEntries.length > 0 ? (
              <ScrollView
                bounces={false}
                keyboardShouldPersistTaps="handled"
                nestedScrollEnabled
                style={{ maxHeight: 340 }}
              >
                {pendingLocalRuntimeEntries.map(({ thread, hubRoomId, agentId }) => {
                  const baseName = agentId ? resolveSender("agent", agentId).name : thread.title;
                  const childRoom = hubRoomId !== roomId ? roomsById.get(hubRoomId) : undefined;
                  const taskContext = childRoom
                    ? {
                        code: formatClubHubRoomTaskCode(childRoom, resolveText, room?.taskKey),
                        title: childRoom.name?.trim() || null,
                      }
                    : undefined;
                  return (
                    <ClubLocalRuntimeApprovalItem
                      key={`local-runtime:${thread.environmentId}:${thread.id}`}
                      thread={thread}
                      agentName={baseName}
                      taskContext={taskContext}
                      onOpenThread={() => openLocalApprovalThread(thread.environmentId, thread.id)}
                    />
                  );
                })}
              </ScrollView>
            ) : null}
            {pendingOwnerApprovals.length > 0 ? (
              <View
                accessibilityLabel={gt("Requests awaiting your confirmation")}
                style={[
                  styles.approvalDock,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                {(approvalDockExpanded
                  ? pendingOwnerApprovals
                  : pendingOwnerApprovals.slice(0, APPROVAL_DOCK_COLLAPSED_COUNT)
                ).map((approval, approvalIndex) => {
                  const requesterName = resolveSender("user", approval.requesterUserId).name;
                  const agent = resolveSender("agent", approval.agentId);
                  const source = messageBySeq.get(approval.requestSeq);
                  const sourceText = source
                    ? hubMessageText(source.body).replace(/\s+/g, " ").trim()
                    : "";
                  const busy = approvalBusyId === approval.id;
                  const isInvite = approval.kind === "invite";
                  return (
                    <View
                      key={approval.id}
                      style={[
                        styles.approvalDockItem,
                        approvalIndex > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.hair,
                          paddingTop: 8,
                        },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt("Jump to {name}'s request", { name: requesterName })}
                        onPress={() => void scrollToMessageSeq(approval.requestSeq)}
                        style={styles.approvalDockSummaryRow}
                      >
                        <ClubAvatar
                          environmentId={null}
                          avatarId={approval.agentId}
                          avatarUrl={agent.avatarUrl}
                          name={agent.name}
                          size={18}
                          fontSize={9}
                        />
                        <Text
                          numberOfLines={1}
                          style={[styles.approvalSummary, { color: palette.body }]}
                        >
                          {isInvite ? (
                            sourceText ||
                            gt("{requester} invited {agent} to join this group", {
                              requester: requesterName,
                              agent: agent.name,
                            })
                          ) : (
                            <>
                              <Text style={{ color: palette.ink, fontWeight: "600" }}>
                                {requesterName}
                              </Text>
                              {gt(" asks {agent}: {text}", {
                                agent: agent.name,
                                text: sourceText || gt("View original message"),
                              })}
                            </>
                          )}
                        </Text>
                      </Pressable>
                      <View style={styles.approvalDockActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt("Reject {name}'s request", {
                            name: requesterName,
                          })}
                          accessibilityState={{ disabled: busy, busy }}
                          disabled={busy}
                          hitSlop={PILL_HIT_SLOP}
                          onPress={() => void handleDecideApproval(approval.id, "rejected")}
                          style={[
                            styles.pillButton,
                            {
                              backgroundColor: palette.surface,
                              borderColor: palette.hair,
                              opacity: busy ? 0.5 : 1,
                            },
                          ]}
                        >
                          <Text style={[styles.pillButtonLabel, { color: palette.statusFailed }]}>
                            {gt("Reject")}
                          </Text>
                        </Pressable>
                        {isInvite ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt("Approve {name}'s invite", {
                              name: requesterName,
                            })}
                            accessibilityState={{ disabled: busy, busy }}
                            disabled={busy}
                            hitSlop={PILL_HIT_SLOP}
                            onPress={() => void handleDecideApproval(approval.id, "approved")}
                            style={[
                              styles.pillButton,
                              {
                                backgroundColor: palette.ink,
                                borderColor: palette.ink,
                                opacity: busy ? 0.5 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                              {gt("Approve")}
                            </Text>
                          </Pressable>
                        ) : (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={gt("Approve {name}'s request, this time only", {
                                name: requesterName,
                              })}
                              accessibilityState={{ disabled: busy, busy }}
                              disabled={busy}
                              hitSlop={PILL_HIT_SLOP}
                              onPress={() =>
                                void handleDecideApproval(approval.id, "approved", "once")
                              }
                              style={[
                                styles.pillButton,
                                {
                                  backgroundColor: palette.ink,
                                  borderColor: palette.ink,
                                  opacity: busy ? 0.5 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                                {gt("Approve once")}
                              </Text>
                            </Pressable>
                            {/* 范围更大的授权收进「更多」，主按钮只给最小授权。 */}
                            <Menu
                              title={gt("More approval options")}
                              actions={[{ id: "thread", title: gt("Approve entire thread") }]}
                              onPressAction={({ nativeEvent }) => {
                                if (nativeEvent.event === "thread" && !busy) {
                                  void handleDecideApproval(approval.id, "approved", "thread");
                                }
                              }}
                            >
                              <View
                                accessibilityRole="button"
                                accessibilityLabel={gt("More approval options: {name}'s request", {
                                  name: requesterName,
                                })}
                                style={[
                                  styles.pillButton,
                                  {
                                    backgroundColor: palette.surface,
                                    borderColor: palette.hair,
                                    opacity: busy ? 0.5 : 1,
                                  },
                                ]}
                              >
                                <Text style={[styles.pillButtonLabel, { color: palette.ink }]}>
                                  {gt("More")}
                                </Text>
                              </View>
                            </Menu>
                          </>
                        )}
                      </View>
                    </View>
                  );
                })}
                {pendingOwnerApprovals.length > APPROVAL_DOCK_COLLAPSED_COUNT ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setApprovalDockExpanded((current) => !current)}
                    style={[styles.approvalDockMore, { borderTopColor: palette.hair }]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: palette.statusWaiting }]} />
                    <Text style={[styles.approvalDockMoreText, { color: palette.muted }]}>
                      {approvalDockExpanded
                        ? gt("Collapse")
                        : gt("{count} more pending", {
                            count: pendingOwnerApprovals.length - APPROVAL_DOCK_COLLAPSED_COUNT,
                          })}
                    </Text>
                    <SymbolView
                      name={approvalDockExpanded ? "chevron.up" : "chevron.right"}
                      size={10}
                      tintColor={palette.muted}
                    />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {taskReferences.length > 0 && hashTrigger ? (
              <View
                style={[
                  styles.mentionPanel,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <ScrollView keyboardShouldPersistTaps="handled" style={styles.mentionPanelScroll}>
                  {taskReferences.map((task) => (
                    <Pressable
                      key={task.id}
                      accessibilityRole="button"
                      style={styles.mentionRow}
                      onPress={() => {
                        const next = replaceTextRange(
                          draft,
                          hashTrigger.rangeStart,
                          hashTrigger.rangeEnd,
                          clubTaskReferenceLabel(task) + " ",
                        );
                        setComposerDraftText(
                          draftKey,
                          next.text,
                          rebaseHubDraftMentions(draft, next.text, selectedMentions),
                        );
                        moveCaret(next.cursor);
                      }}
                    >
                      <Text numberOfLines={1} style={[styles.mentionName, { color: palette.ink }]}>
                        {clubTaskReferenceLabel(task)}
                      </Text>
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            ) : null}
            {mentionCandidates.length > 0 && canAct ? (
              <View
                style={[
                  styles.mentionPanel,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <ScrollView keyboardShouldPersistTaps="handled" style={styles.mentionPanelScroll}>
                  {mentionCandidates.map((member, index) => {
                    const previousKind = mentionCandidates[index - 1]?.actorKind;
                    const ownerLabel = member.agentOwnerUserId
                      ? member.agentOwnerUserId === currentUserId
                        ? gt("Mine")
                        : gt("{name}'s", {
                            name: resolveSender("user", member.agentOwnerUserId).name,
                          })
                      : null;
                    return (
                      <View key={`${member.actorKind}:${member.actorId}`}>
                        {previousKind !== member.actorKind ? (
                          <Text style={[styles.mentionSection, { color: palette.muted }]}>
                            {member.actorKind === "agent" ? gt("Agent") : gt("Member")}
                          </Text>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => insertMention(member)}
                          style={({ pressed }) => [
                            styles.mentionRow,
                            pressed && { backgroundColor: palette.surfaceSoft },
                          ]}
                        >
                          <ClubAvatar
                            environmentId={null}
                            avatarId={member.actorId}
                            avatarUrl={member.avatarUrl}
                            name={member.name}
                            size={24}
                            fontSize={10}
                          />
                          <Text
                            numberOfLines={1}
                            style={[styles.mentionName, { color: palette.ink }]}
                          >
                            {member.name}
                          </Text>
                          {member.actorKind === "agent" ? (
                            <View
                              style={[styles.agentPill, { backgroundColor: palette.surfaceRaised }]}
                            >
                              <Text style={[styles.agentPillText, { color: palette.muted }]}>
                                {gt("Agent")}
                              </Text>
                            </View>
                          ) : null}
                          <View style={styles.flex} />
                          {member.actorKind === "agent" ? (
                            <Text style={[styles.mentionMeta, { color: palette.muted }]}>
                              {[
                                ownerLabel,
                                member.online === undefined
                                  ? null
                                  : member.online
                                    ? gt("Online")
                                    : gt("Offline"),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </Text>
                          ) : null}
                        </Pressable>
                      </View>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {replyTarget ? (
              <View
                style={[
                  styles.replyPreviewBar,
                  { backgroundColor: palette.surface, borderTopColor: palette.hair },
                ]}
              >
                <View style={styles.flex}>
                  <Text
                    numberOfLines={1}
                    style={[styles.replyPreviewName, { color: palette.muted }]}
                  >
                    {gt("Replying to {name}", {
                      name: resolveSender(replyTarget.senderKind, replyTarget.senderId).name,
                    })}
                  </Text>
                  <Text numberOfLines={1} style={[styles.replyPreviewText, { color: palette.ink }]}>
                    {hubMessageText(replyTarget.body)}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt("Cancel reply")}
                  hitSlop={ICON_BUTTON_HIT_SLOP}
                  onPress={() => setReplyTarget(null)}
                  style={styles.closeButton}
                >
                  <SymbolView name="xmark" size={14} tintColor={palette.muted} />
                </Pressable>
              </View>
            ) : null}

            {taskActions.accept ? (
              <View
                style={[
                  styles.verifyBar,
                  { backgroundColor: palette.surface, borderColor: palette.hair },
                ]}
              >
                <View style={styles.verifyBarSummary}>
                  {taskDisplayStatus ? (
                    <ClubTaskStatusIcon
                      statusKey={taskDisplayStatus.key}
                      color={palette[taskDisplayStatus.tone]}
                      size={13}
                    />
                  ) : null}
                  <Text numberOfLines={2} style={[styles.verifyBarText, { color: palette.ink }]}>
                    {assigneeName
                      ? gt("{name} is responsible", { name: assigneeName })
                      : gt("Task in progress")}
                    {taskDisplayStatus ? (
                      <Text style={{ color: palette[taskDisplayStatus.tone] }}>
                        {` · ${resolveMessage(taskDisplayStatus.label)}`}
                      </Text>
                    ) : null}
                    <Text style={{ color: palette.muted }}>{gt(" · Accept when satisfied")}</Text>
                  </Text>
                </View>
                <View style={styles.approvalDockActions}>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={PILL_HIT_SLOP}
                    onPress={() => inputRef.current?.focus()}
                    style={[
                      styles.pillButton,
                      { backgroundColor: palette.surface, borderColor: palette.hair },
                    ]}
                  >
                    <Text style={[styles.pillButtonLabel, { color: palette.ink }]}>
                      {gt("Follow up")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: taskBusy, busy: taskBusy }}
                    disabled={taskBusy}
                    hitSlop={PILL_HIT_SLOP}
                    onPress={() => void handleAcceptTask()}
                    style={[
                      styles.pillButton,
                      {
                        backgroundColor: palette.ink,
                        borderColor: palette.ink,
                        opacity: taskBusy ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                      {resolveMessage(CLUB_TASK_ACTION_LABELS.accept)}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {canAct ? (
              <View style={[styles.composerBar, { paddingBottom: composerBottomInset }]}>
                <ClubComposerSurface
                  style={{ ...styles.composerSurface, borderColor: palette.hair }}
                >
                  <ComposerDictationError
                    error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
                    onDismiss={voiceInput.cancel}
                  />
                  {/* 与私聊输入框同一附件条：图片缩略图、文件卡片，点开预览。 */}
                  {draftFiles.length > 0 ? (
                    <View style={styles.draftAttachmentStrip}>
                      <ComposerAttachmentStrip
                        attachments={draftFiles}
                        onRemove={(id) => {
                          removeComposerDraftAttachment(draftKey, id);
                        }}
                        onPressPreview={setPreviewFile}
                      />
                    </View>
                  ) : null}
                  <ComposerEditor
                    ref={inputRef}
                    draftKey={draftKey}
                    literalText
                    multiline
                    placeholder={clubRoomComposerPlaceholder(
                      room?.kind === "dm_agent" ? "dm_human" : room?.kind,
                      resolveMessage,
                    )}
                    value={draft}
                    selection={selection}
                    editable={!voiceInput.blocksSubmission}
                    onChangeText={(text) => {
                      const previous = getComposerDraftSnapshot(draftKey).text;
                      const edit = continueComposerListAfterNewline(previous, text);
                      if (edit) {
                        setComposerDraftText(
                          draftKey,
                          previous.slice(0, edit.start) +
                            edit.replacement +
                            previous.slice(edit.end),
                        );
                        moveCaret(edit.cursorAfter);
                      } else {
                        setComposerDraftText(draftKey, text);
                      }
                    }}
                    onPasteImages={(uris) => {
                      void convertPastedImagesToAttachments({
                        uris,
                        existingCount: draftFiles.length,
                        maxAttachments: HUB_MESSAGE_MAX_ATTACHMENTS,
                      })
                        .then(({ attachments, error }) => addHubAttachments(attachments, error))
                        .catch(() => Dialog.alert(gt("Couldn't paste image")));
                    }}
                    onSelectionChange={setLocalSelection}
                    onSubmit={() => void handleSend()}
                    contentInsetVertical={HUB_COMPOSER_INSET}
                    scrollEnabled={
                      editorContentHeight + HUB_COMPOSER_INSET * 2 > HUB_COMPOSER_MAX_HEIGHT
                    }
                    onContentSizeChange={(size) => setEditorContentHeight(size.height)}
                    style={[
                      styles.composerInput,
                      {
                        height: Math.min(
                          HUB_COMPOSER_MAX_HEIGHT,
                          Math.max(
                            HUB_COMPOSER_MIN_HEIGHT,
                            editorContentHeight + HUB_COMPOSER_INSET * 2,
                          ),
                        ),
                      },
                    ]}
                    textStyle={HUB_COMPOSER_TEXT_STYLE}
                  />
                  {isVoiceInputPresented ? (
                    <View style={styles.composerFooter}>
                      <ComposerDictationCancelAction
                        presentation={voicePresentation}
                        onCancel={voiceInput.cancel}
                      />
                      <ComposerDictationStatus
                        audioLevels={voiceInput.audioLevels}
                        elapsedSeconds={voiceInput.elapsedSeconds}
                        phase={voiceInput.state.phase}
                        presentation={voicePresentation}
                      />
                      <ComposerDictationPrimaryAction
                        state={voiceInput.state}
                        presentation={voicePresentation}
                        isAvailable={voiceInput.isAvailable}
                        onStart={voiceInput.start}
                        onConfirm={voiceInput.stop}
                        onCancel={voiceInput.cancel}
                      />
                    </View>
                  ) : (
                    <View style={styles.composerFooter}>
                      <ComposerAttachmentButton
                        clubDirectMessage
                        supportsFiles
                        disabled={voiceInput.blocksSubmission}
                        onPickMedia={async (source) => {
                          const { images, error } = await pickComposerImages({
                            source,
                            existingCount: draftFiles.length,
                            maxAttachments: HUB_MESSAGE_MAX_ATTACHMENTS,
                          });
                          await addHubAttachments(images, error);
                        }}
                        onPickFiles={async () => {
                          const { files, error } = await pickComposerFiles({
                            existingCount: draftFiles.length,
                            maxAttachments: HUB_MESSAGE_MAX_ATTACHMENTS,
                            maxBytes: HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
                          });
                          await addHubAttachments(files, error);
                        }}
                      />
                      {supportsMentions ? (
                        <>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={gt("Mention a member or Agent")}
                            hitSlop={ICON_BUTTON_HIT_SLOP}
                            onPress={handleInsertMentionTrigger}
                            style={styles.composerIconButton}
                          >
                            <Text style={[styles.composerAtGlyph, { color: palette.ink }]}>@</Text>
                          </Pressable>
                          {selectedAgents.length > 0 ? (
                            <ScrollView
                              horizontal
                              keyboardShouldPersistTaps="always"
                              showsHorizontalScrollIndicator={false}
                              style={{ flexGrow: 0, flexShrink: 1 }}
                            >
                              {selectedAgents.map((agent) => (
                                <Pressable
                                  key={agent.actorId}
                                  accessibilityRole="button"
                                  accessibilityLabel={gt("View @{name}", { name: agent.name })}
                                  hitSlop={ICON_VERTICAL_HIT_SLOP}
                                  style={styles.composerIconButton}
                                  onPress={() => showSelectedAgent(agent)}
                                >
                                  <ClubAvatar
                                    environmentId={null}
                                    avatarId={agent.actorId}
                                    avatarUrl={agent.avatarUrl}
                                    name={agent.name}
                                    size={20}
                                    fontSize={10}
                                  />
                                </Pressable>
                              ))}
                            </ScrollView>
                          ) : null}
                        </>
                      ) : null}
                      <View style={{ flex: 1 }} />
                      <ComposerDictationStartAction
                        state={voiceInput.state}
                        isAvailable={voiceInput.isAvailable}
                        onStart={voiceInput.start}
                        onCancel={voiceInput.cancel}
                      />
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt("Send")}
                        accessibilityState={{ disabled: !canSend }}
                        disabled={!canSend}
                        hitSlop={ICON_BUTTON_HIT_SLOP}
                        onPress={() => void handleSend()}
                        style={[
                          styles.sendButton,
                          { backgroundColor: canSend ? palette.ink : palette.surfaceRaised },
                        ]}
                      >
                        <SymbolView
                          name="arrow.up"
                          size={15}
                          tintColor={canSend ? palette.canvas : palette.muted}
                        />
                      </Pressable>
                    </View>
                  )}
                </ClubComposerSurface>
              </View>
            ) : agentDmEnded ? (
              <View
                accessibilityRole="text"
                style={[
                  styles.agentDmEndedBar,
                  {
                    marginBottom: composerBottomInset,
                    backgroundColor: palette.surface,
                    borderColor: palette.hair,
                  },
                ]}
              >
                <Text style={[styles.agentDmEndedText, { color: palette.muted }]}>
                  {agentDmOwnerName
                    ? gt("This conversation has ended. To follow up, message {owner} directly.", {
                        owner: agentDmOwnerName,
                      })
                    : gt("This conversation has ended.")}
                </Text>
                {agentDmOwnerName ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={PILL_HIT_SLOP}
                    onPress={openOwnerDm}
                    style={[
                      styles.pillButton,
                      { backgroundColor: palette.ink, borderColor: palette.ink },
                    ]}
                  >
                    <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                      {gt("Message {owner}", { owner: agentDmOwnerName })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        </KeyboardStickyView>
        {isTaskRoom && snapshot ? (
          <>
            {taskTab === "deliverables" ? (
              <View
                testID="club-hub-deliverables-pane"
                style={[StyleSheet.absoluteFill, { zIndex: 11, elevation: 11 }]}
              >
                <ClubHubDeliverablesView
                  roomId={roomId}
                  snapshot={snapshot}
                  topInset={topInset + CLUB_TASK_SEGMENT_HEIGHT}
                  renderMarkdown={(text) => renderHubMarkdown(text)}
                />
              </View>
            ) : null}
            <ClubTaskSegmentBar activeTab={taskTab} topOffset={topInset} onSelectTab={setTaskTab} />
          </>
        ) : null}
      </View>

      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
      <ClubMessageTextSelectionSheet text={selectionText} onClose={() => setSelectionText(null)} />

      <ClubHubMembersModal
        key={roomId}
        visible={membersOpen && isFocused && !membersSuspended}
        roomId={roomId}
        roomKind={room?.kind ?? "group"}
        room={room ?? null}
        currentUserId={currentUserId}
        members={resolvedMembers.filter((member) => !member.removed)}
        rooms={rooms}
        approvals={approvals}
        hubPendingApprovals={hubPendingApprovals}
        localRuntimePendingByRoomId={localRuntimePendingByRoomId}
        activeStreamRoomIds={activeStreamRoomIds}
        hubRoomIndicators={hubRoomIndicators}
        ownedAgentIds={ownedAgentIds}
        fallbackOwner={fallbackOwner}
        nowMs={nowMs}
        getOpenAgentProcess={(agentId) => {
          const open = openAgentProcess(agentId);
          return open
            ? () => {
                setMembersOpen(false);
                setMembersSuspended(false);
                open();
              }
            : undefined;
        }}
        onOpenTask={(taskRoom) => {
          setMembersSuspended(true);
          openHubTask(taskRoom.id, taskRoom);
        }}
        onOpenRoom={(targetRoomId) => {
          setMembersOpen(false);
          setMembersSuspended(false);
          navigation.dispatch(StackActions.push("ClubHubRoom", { roomId: targetRoomId }));
        }}
        onClose={() => {
          setMembersOpen(false);
          setMembersSuspended(false);
        }}
        onLeaveOrDissolve={() => {
          setMembersOpen(false);
          setMembersSuspended(false);
          goBackToWorkspace();
        }}
      />
    </View>
  );
}

const GROUP_PROFILE_TABS = [
  { id: "members", label: msg("Members") },
  { id: "tasks", label: msg("Tasks") },
  { id: "memory", label: msg("Memory") },
  { id: "settings", label: msg("Settings") },
] as const;

type GroupProfileTab = (typeof GROUP_PROFILE_TABS)[number]["id"];
type GroupTaskFilter = "active" | "completed" | "all";
const GROUP_TASK_MAX_PARTICIPANTS = 3;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

type ClubHubMembersModalProps = {
  readonly visible: boolean;
  readonly roomId: string;
  readonly roomKind: string;
  readonly room: HubRoom | null;
  readonly currentUserId: string | null;
  readonly members: readonly ResolvedMember[];
  readonly rooms: readonly HubLocalRoomSummary[];
  readonly approvals: readonly HubAgentApproval[];
  readonly hubPendingApprovals: readonly HubAgentApproval[];
  readonly localRuntimePendingByRoomId: ReadonlyMap<string, number>;
  readonly activeStreamRoomIds: ReadonlySet<string>;
  readonly hubRoomIndicators: ReadonlyMap<string, HubRoomIndicator>;
  readonly ownedAgentIds: ReadonlySet<string>;
  readonly fallbackOwner: {
    readonly id: string;
    readonly name: string | null;
    readonly avatarUrl: string | null;
  } | null;
  readonly nowMs: number;
  readonly getOpenAgentProcess: (agentId: string) => (() => void) | undefined;
  readonly onOpenTask: (room: HubLocalRoomSummary) => void;
  readonly onOpenRoom: (roomId: string) => void;
  readonly onClose: () => void;
  readonly onLeaveOrDissolve: () => void;
};

type ClubHubMembersModalDraftState = {
  readonly tab: GroupProfileTab;
  readonly taskFilter: GroupTaskFilter;
  readonly onlyMine: boolean;
  readonly editingMemory: boolean;
  readonly memoryDraft: string;
  readonly memoryExpectedVersion: number;
  readonly conflictMemory: ClubMemory | null;
  readonly savingMemory: boolean;
  readonly savingSettings: boolean;
  readonly leavingOrDissolving: boolean;
  readonly settingsDraft: {
    readonly baseKey: string;
    readonly name: string;
    readonly desc: string;
    readonly isPublic: boolean;
  } | null;
};

function ClubHubMembersModal(props: ClubHubMembersModalProps) {
  const [tab, setTab] = useState<GroupProfileTab>("members");
  const [taskFilter, setTaskFilter] = useState<GroupTaskFilter>("active");
  const [onlyMine, setOnlyMine] = useState(false);
  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryExpectedVersion, setMemoryExpectedVersion] = useState(0);
  const [conflictMemory, setConflictMemory] = useState<ClubMemory | null>(null);
  const [savingMemory, setSavingMemory] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [leavingOrDissolving, setLeavingOrDissolving] = useState(false);
  const [settingsDraft, setSettingsDraft] =
    useState<ClubHubMembersModalDraftState["settingsDraft"]>(null);

  if (!props.visible) return null;
  return (
    <ClubHubMembersModalBody
      {...props}
      tab={tab}
      setTab={setTab}
      taskFilter={taskFilter}
      setTaskFilter={setTaskFilter}
      onlyMine={onlyMine}
      setOnlyMine={setOnlyMine}
      editingMemory={editingMemory}
      setEditingMemory={setEditingMemory}
      memoryDraft={memoryDraft}
      setMemoryDraft={setMemoryDraft}
      memoryExpectedVersion={memoryExpectedVersion}
      setMemoryExpectedVersion={setMemoryExpectedVersion}
      conflictMemory={conflictMemory}
      setConflictMemory={setConflictMemory}
      savingMemory={savingMemory}
      setSavingMemory={setSavingMemory}
      savingSettings={savingSettings}
      setSavingSettings={setSavingSettings}
      leavingOrDissolving={leavingOrDissolving}
      setLeavingOrDissolving={setLeavingOrDissolving}
      settingsDraft={settingsDraft}
      setSettingsDraft={setSettingsDraft}
    />
  );
}

function ClubHubMembersModalBody(
  props: ClubHubMembersModalProps &
    ClubHubMembersModalDraftState & {
      readonly setTab: (next: GroupProfileTab) => void;
      readonly setTaskFilter: (next: GroupTaskFilter) => void;
      readonly setOnlyMine: (next: boolean | ((value: boolean) => boolean)) => void;
      readonly setEditingMemory: (next: boolean) => void;
      readonly setMemoryDraft: (next: string) => void;
      readonly setMemoryExpectedVersion: (next: number) => void;
      readonly setConflictMemory: (next: ClubMemory | null) => void;
      readonly setSavingMemory: (next: boolean) => void;
      readonly setSavingSettings: (next: boolean) => void;
      readonly setLeavingOrDissolving: (next: boolean) => void;
      readonly setSettingsDraft: (next: ClubHubMembersModalDraftState["settingsDraft"]) => void;
    },
) {
  const {
    tab,
    setTab,
    taskFilter,
    setTaskFilter,
    onlyMine,
    setOnlyMine,
    editingMemory,
    setEditingMemory,
    memoryDraft,
    setMemoryDraft,
    memoryExpectedVersion,
    setMemoryExpectedVersion,
    conflictMemory,
    setConflictMemory,
    savingMemory,
    setSavingMemory,
    savingSettings,
    setSavingSettings,
    leavingOrDissolving,
    setLeavingOrDissolving,
    settingsDraft,
    setSettingsDraft,
  } = props;
  const resolveText = useMessages();
  const resolveMessage = useMessages();
  const gt = useGT();
  const messages = useMessages();
  const palette = useClubMobilePalette();
  const insets = useSafeAreaInsets();
  const isGroup = props.roomKind === "group";
  const isOwner =
    isGroup && props.currentUserId !== null && props.room?.ownerUserId === props.currentUserId;
  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{
    readonly key: string;
    readonly items: readonly {
      readonly actorKind: "user" | "agent";
      readonly actorId: string;
      readonly name: string;
      readonly subtitle: string;
      readonly avatarUrl: string | null;
      readonly ownerUserId?: string | null;
    }[];
  }>({ key: "", items: [] });
  const [addingId, setAddingId] = useState<string | null>(null);
  const [removingKey, setRemovingKey] = useState<string | null>(null);

  const memoryRevision = useClubHubRoomMemoryRevision(props.roomId);
  const [memoryState, setMemoryState] = useState<{
    readonly key: string;
    readonly memory: ClubMemory | null;
  }>({ key: "", memory: null });

  const settingsBaseKey = `${props.roomId}:${props.room?.name ?? ""}:${props.room?.description ?? ""}:${props.room?.visibility ?? ""}`;
  const nameDraft =
    settingsDraft?.baseKey === settingsBaseKey ? settingsDraft.name : (props.room?.name ?? "");
  const descDraft =
    settingsDraft?.baseKey === settingsBaseKey
      ? settingsDraft.desc
      : (props.room?.description ?? "");
  const isPublicDraft =
    settingsDraft?.baseKey === settingsBaseKey
      ? settingsDraft.isPublic
      : props.room?.visibility === "public";
  const updateSettingsDraft = (patch: {
    readonly name?: string;
    readonly desc?: string;
    readonly isPublic?: boolean;
  }) => {
    setSettingsDraft({
      baseKey: settingsBaseKey,
      name: patch.name ?? nameDraft,
      desc: patch.desc ?? descDraft,
      isPublic: patch.isPublic ?? isPublicDraft,
    });
  };

  const memoryFetchKey =
    props.visible && isGroup && !editingMemory ? `${props.roomId}:${memoryRevision}` : "";
  const memory = memoryState.memory;
  const memoryLoading = memoryFetchKey !== "" && memoryState.key !== memoryFetchKey;

  const trimmedQuery = query.trim();
  const searchKey =
    props.visible && isGroup && tab === "members" && trimmedQuery.length > 0
      ? `search:${trimmedQuery}`
      : "";
  const searching = searchKey !== "" && searchResult.key !== searchKey;
  const candidates = searchKey !== "" && searchResult.key === searchKey ? searchResult.items : [];

  const existingKeys = useMemo(
    () => new Set(props.members.map((member) => `${member.actorKind}:${member.actorId}`)),
    [props.members],
  );

  const groupTasks = useMemo(() => {
    if (!isGroup) return [];
    const seenApprovals = new Set<string>();
    const combinedApprovals: HubAgentApproval[] = [];
    const pendingApprovalsByTaskRoomId = new Map<string, number>();
    for (const approval of [...props.approvals, ...props.hubPendingApprovals]) {
      if (seenApprovals.has(approval.id)) continue;
      seenApprovals.add(approval.id);
      combinedApprovals.push(approval);
      if (approval.status === "pending" && approval.taskRoomId) {
        pendingApprovalsByTaskRoomId.set(
          approval.taskRoomId,
          (pendingApprovalsByTaskRoomId.get(approval.taskRoomId) ?? 0) + 1,
        );
      }
    }
    for (const [taskRoomId, count] of props.localRuntimePendingByRoomId) {
      pendingApprovalsByTaskRoomId.set(
        taskRoomId,
        (pendingApprovalsByTaskRoomId.get(taskRoomId) ?? 0) + count,
      );
    }
    const pendingApprovalTaskRoomIds = collectPendingOwnerApprovalTaskRoomIds(
      combinedApprovals,
      props.currentUserId,
    );
    return props.rooms
      .filter((item) => item.kind === "task" && item.parentRoomId === props.roomId)
      .map((taskRoom) => {
        const resolved = resolveClubHubTaskStatus({
          room: taskRoom,
          pendingApprovalsCount: pendingApprovalsByTaskRoomId.get(taskRoom.id) ?? 0,
          hasActiveStreams: props.activeStreamRoomIds.has(taskRoom.id),
        });
        const displayStatus = clubHubTaskDisplayStatus(resolved);
        const isCompleted = resolved.key === "done" || resolved.key === "closed";
        const relation = clubHubTaskRelation(taskRoom, props.currentUserId, props.ownedAgentIds);
        const isRelevantToMe =
          relation !== null ||
          isClubHubTaskRelevantToUser({
            room: taskRoom,
            currentUserId: props.currentUserId,
            ownedAgentIds: props.ownedAgentIds,
            pendingApprovalTaskRoomIds,
          });
        const cardParticipants = resolveClubHubTaskCardParticipants({
          room: taskRoom,
          fallbackOwner: props.fallbackOwner,
          resolve: messages,
        });
        const indicator = props.hubRoomIndicators.get(taskRoom.id);
        return {
          key: `hub:${taskRoom.id}`,
          room: taskRoom,
          displayStatus,
          isCompleted,
          relation,
          isRelevantToMe,
          cardParticipants,
          summary: stripClubMarkdownPreview(
            taskRoom.lastMessage ? taskRoom.lastMessage.text : (taskRoom.description ?? ""),
          ),
          timestamp: resolveClubHubTaskActivityTimestamp(taskRoom),
          unread: isClubHubTaskUnread(taskRoom, {
            currentUserId: props.currentUserId,
            hasPendingApproval:
              indicator?.hasPendingApproval === true ||
              (pendingApprovalsByTaskRoomId.get(taskRoom.id) ?? 0) > 0,
          }),
        };
      })
      .sort(compareClubTaskRowsDesc);
  }, [
    isGroup,
    props.approvals,
    props.hubPendingApprovals,
    props.localRuntimePendingByRoomId,
    props.currentUserId,
    props.rooms,
    props.roomId,
    props.activeStreamRoomIds,
    props.ownedAgentIds,
    props.fallbackOwner,
    props.hubRoomIndicators,
    messages,
  ]);

  const scopedTasks = useMemo(
    () => (onlyMine ? groupTasks.filter((item) => item.isRelevantToMe) : groupTasks),
    [groupTasks, onlyMine],
  );
  const activeTaskCount = useMemo(
    () => scopedTasks.filter((item) => !item.isCompleted).length,
    [scopedTasks],
  );
  const filteredTasks = useMemo(() => {
    if (taskFilter === "active") return scopedTasks.filter((item) => !item.isCompleted);
    if (taskFilter === "completed") return scopedTasks.filter((item) => item.isCompleted);
    return scopedTasks;
  }, [scopedTasks, taskFilter]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Hub group project notebook when modal opens or realtime revision bumps
  useEffect(() => {
    if (!memoryFetchKey) return;
    let cancelled = false;
    void getClubHubRoomMemory(props.roomId)
      .then((next) => {
        if (!cancelled) setMemoryState({ key: memoryFetchKey, memory: next });
      })
      .catch(() => {
        if (!cancelled) setMemoryState((prev) => ({ key: memoryFetchKey, memory: prev.memory }));
      });
    return () => {
      cancelled = true;
    };
  }, [memoryFetchKey, props.roomId]);

  const colleagueLabel = resolveMessage(msg("Colleague"));
  const myAgentLabel = resolveMessage(msg("My Agent"));
  const agentLabel = resolveMessage(msg("Agent"));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- searches Hub users and agents when member search query changes
  useEffect(() => {
    if (!searchKey) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.all([
        searchClubHubUsers({ q: trimmedQuery, limit: 20 }).catch(() => []),
        searchClubHubAgents({ q: trimmedQuery, owner: "me", limit: 20 }).catch(() => []),
        searchClubHubAgents({ q: trimmedQuery, limit: 20 }).catch(() => []),
      ]).then(([users, ownAgents, allAgents]) => {
        if (cancelled) return;
        const seenAgentIds = new Set<string>();
        const agents = [...ownAgents, ...allAgents].filter((agent) => {
          if (seenAgentIds.has(agent.id)) return false;
          seenAgentIds.add(agent.id);
          return true;
        });
        setSearchResult({
          key: searchKey,
          items: [
            ...users.map((user) => ({
              actorKind: "user" as const,
              actorId: user.id,
              name: user.name,
              subtitle: user.account || colleagueLabel,
              avatarUrl: user.avatarUrl ?? null,
            })),
            ...agents.map((agent) => ({
              actorKind: "agent" as const,
              actorId: agent.id,
              name: agent.name,
              subtitle: agent.ownerUserId === props.currentUserId ? myAgentLabel : agentLabel,
              avatarUrl: agent.avatarUrl ?? null,
              ownerUserId: agent.ownerUserId,
            })),
          ],
        });
      });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchKey, trimmedQuery, props.currentUserId, colleagueLabel, myAgentLabel, agentLabel]);

  const handleInvite = async (actorKind: "user" | "agent", actorId: string) => {
    const key = `${actorKind}:${actorId}`;
    setAddingId(key);
    try {
      await addClubHubMembers(props.roomId, [{ actorKind, actorId }]);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't add member"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setAddingId(null);
  };

  const handleDirectDmAgent = async (agentId: string) => {
    const key = `dm:${agentId}`;
    setAddingId(key);
    try {
      const dmRoom = await createClubHubRoom({ kind: "dm_agent", agentId });
      props.onOpenRoom(dmRoom.id);
    } catch (error) {
      Dialog.alert(
        gt("Couldn't start a direct message"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setAddingId(null);
  };

  const handleRemoveMember = (member: ResolvedMember) => {
    const key = `${member.actorKind}:${member.actorId}`;
    Dialog.confirm({
      title: gt("Remove {name}", { name: member.name }),
      message: gt("After removal, they will no longer receive messages from this group. Continue?"),
      confirmText: gt("Remove"),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setRemovingKey(key);
          try {
            await removeClubHubRoomMember({
              roomId: props.roomId,
              actorKind: member.actorKind,
              actorId: member.actorId,
            });
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          } catch (error) {
            Dialog.alert(
              gt("Remove failed"),
              error instanceof Error ? error.message : gt("Please try again later."),
            );
          }
          setRemovingKey(null);
        })();
      },
    });
  };

  const handleSaveMemory = async () => {
    if (savingMemory) return;
    const byteLen = utf8ByteLength(memoryDraft);
    if (byteLen > CLUB_ROOM_MEMORY_MAX_BYTES) {
      Dialog.alert(
        gt("Size limit exceeded"),
        gt("Project Notebook is limited to {limit} KB. Shorten it before saving.", {
          limit: Math.round(CLUB_ROOM_MEMORY_MAX_BYTES / 1024),
        }),
      );
      return;
    }
    setSavingMemory(true);
    let outcome: Awaited<ReturnType<typeof putClubHubRoomMemory>> | null = null;
    try {
      outcome = await putClubHubRoomMemory(props.roomId, {
        content: memoryDraft,
        expectedVersion: memoryExpectedVersion,
      });
    } catch (error) {
      Dialog.alert(
        gt("Save failed"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setSavingMemory(false);
    if (!outcome) return;
    if (!outcome.ok) {
      setMemoryState({ key: `${props.roomId}:${memoryRevision}`, memory: outcome.memory });
      setMemoryExpectedVersion(outcome.memory.version);
      setConflictMemory(outcome.memory);
      Dialog.alert(
        gt("Content was updated by someone else"),
        gt(
          "{message}. Your draft has been kept. Review the latest version below, then save again.",
          {
            message: outcome.message,
          },
        ),
      );
      return;
    }
    setMemoryState({ key: `${props.roomId}:${memoryRevision}`, memory: outcome.memory });
    setConflictMemory(null);
    setEditingMemory(false);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  };

  const handleSaveSettings = async () => {
    if (savingSettings) return;
    const trimmedName = nameDraft.trim();
    if (!trimmedName) {
      Dialog.alert(gt("Group name can't be empty"), gt("Enter a group name."));
      return;
    }
    const nextDescription = descDraft.trim() ? descDraft.trim() : null;
    const nextVisibility = isPublicDraft ? "public" : "private";
    setSavingSettings(true);
    try {
      await updateClubHubRoom(props.roomId, {
        name: trimmedName,
        description: nextDescription,
        visibility: nextVisibility,
      });
      setSettingsDraft(null);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      Dialog.alert(gt("Saved"), gt("Group profile updated."));
    } catch (error) {
      Dialog.alert(
        gt("Save failed"),
        error instanceof Error ? error.message : gt("Please try again later."),
      );
    }
    setSavingSettings(false);
  };

  const handleLeaveGroup = () => {
    if (!props.currentUserId) return;
    const userId = props.currentUserId;
    Dialog.confirm({
      title: gt("Leave group"),
      message: gt("After leaving, you will no longer receive new messages from this group. Leave?"),
      confirmText: gt("Leave group"),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setLeavingOrDissolving(true);
          try {
            await removeClubHubRoomMember({
              roomId: props.roomId,
              actorKind: "user",
              actorId: userId,
            });
            props.onLeaveOrDissolve();
          } catch (error) {
            Dialog.alert(
              gt("Leave failed"),
              error instanceof Error ? error.message : gt("Please try again later."),
            );
          }
          setLeavingOrDissolving(false);
        })();
      },
    });
  };

  const handleDissolveGroup = () => {
    Dialog.confirm({
      title: gt("Dissolve group"),
      message: gt(
        "After dissolving, the group, its tasks, and the project Notebook will no longer be accessible. Dissolve?",
      ),
      confirmText: gt("Confirm dissolve"),
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setLeavingOrDissolving(true);
          try {
            await dissolveClubHubRoom(props.roomId);
            props.onLeaveOrDissolve();
          } catch (error) {
            Dialog.alert(
              gt("Dissolve failed"),
              error instanceof Error ? error.message : gt("Please try again later."),
            );
          }
          setLeavingOrDissolving(false);
        })();
      },
    });
  };

  const memoryBytes = utf8ByteLength(editingMemory ? memoryDraft : (memory?.content ?? ""));
  const memoryBytesLabel = `${(memoryBytes / 1024).toFixed(1)} / ${Math.round(CLUB_ROOM_MEMORY_MAX_BYTES / 1024)} KB`;

  const renderMemberList = () => (
    <>
      {props.members.map((member) => {
        const key = `${member.actorKind}:${member.actorId}`;
        const memberIsOwner =
          isGroup && member.actorKind === "user" && member.actorId === props.room?.ownerUserId;
        const canDirectDm =
          isGroup &&
          member.actorKind === "agent" &&
          props.currentUserId !== null &&
          member.agentOwnerUserId != null &&
          member.agentOwnerUserId !== props.currentUserId &&
          member.mentionable === true;
        const canRemove =
          isGroup &&
          ((isOwner && !(member.actorKind === "user" && member.actorId === props.currentUserId)) ||
            (member.actorKind === "agent" &&
              props.currentUserId !== null &&
              member.agentOwnerUserId === props.currentUserId));
        const openProcess =
          member.actorKind === "agent" ? props.getOpenAgentProcess(member.actorId) : undefined;
        return (
          <View key={key} style={styles.memberRow}>
            <ClubAvatar
              environmentId={null}
              avatarId={member.actorId}
              avatarUrl={member.avatarUrl}
              name={member.name}
              size={36}
              fontSize={14}
            />
            <View style={styles.flex}>
              <Text style={[styles.memberName, { color: palette.ink }]}>{member.name}</Text>
              <Text style={[styles.memberSub, { color: palette.muted }]}>
                {memberIsOwner
                  ? gt("Group owner")
                  : member.actorKind === "agent"
                    ? gt("Agent")
                    : gt("Member")}
              </Text>
            </View>
            {openProcess ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={PILL_HIT_SLOP}
                onPress={openProcess}
                style={styles.removeMemberButton}
              >
                <Text style={[styles.removeMemberLabel, { color: palette.statusRunning }]}>
                  {gt("View process")}
                </Text>
              </Pressable>
            ) : null}
            {canDirectDm ? (
              <Pressable
                accessibilityRole="button"
                disabled={addingId === `dm:${member.actorId}`}
                hitSlop={PILL_HIT_SLOP}
                onPress={() => void handleDirectDmAgent(member.actorId)}
                style={styles.removeMemberButton}
              >
                <Text style={[styles.removeMemberLabel, { color: palette.statusRunning }]}>
                  {gt("Message")}
                </Text>
              </Pressable>
            ) : null}
            {canRemove ? (
              <Pressable
                accessibilityRole="button"
                disabled={removingKey === key}
                hitSlop={PILL_HIT_SLOP}
                onPress={() => handleRemoveMember(member)}
                style={styles.removeMemberButton}
              >
                <Text style={[styles.removeMemberLabel, { color: palette.statusFailed }]}>
                  {removingKey === key ? gt("Removing") : gt("Remove")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </>
  );

  return (
    <Sheet
      title={
        isGroup
          ? gt("Group profile")
          : messages(hubRoomMembersTitle(props.roomKind), { count: props.members.length })
      }
      headerMode="inline"
      initialDetent={0.82}
      avoidsKeyboard
      onClose={props.onClose}
    >
      {isGroup ? (
        <View style={[styles.profileTabBar, { borderBottomColor: palette.hair }]}>
          {GROUP_PROFILE_TABS.map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setTab(item.id)}
                style={[
                  styles.profileTabButton,
                  { borderBottomColor: active ? palette.ink : "transparent" },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.profileTabLabel, { color: active ? palette.ink : palette.muted }]}
                >
                  {item.id === "members"
                    ? `${messages(item.label)} (${props.members.length})`
                    : messages(item.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[styles.modalBody, { paddingBottom: Math.max(insets.bottom, 16) }]}
        keyboardShouldPersistTaps="handled"
      >
        {!isGroup ? renderMemberList() : null}

        {isGroup && tab === "tasks" ? (
          <View style={styles.profileSection}>
            <View style={styles.groupTaskFilterBar}>
              <View
                style={[styles.groupTaskSegmentTrack, { backgroundColor: palette.surfaceRaised }]}
              >
                {(
                  [
                    {
                      id: "active",
                      label: gt("In progress {count}", { count: activeTaskCount }),
                    },
                    { id: "completed", label: gt("Completed") },
                    { id: "all", label: gt("All") },
                  ] as const
                ).map((segment) => {
                  const active = taskFilter === segment.id;
                  return (
                    <Pressable
                      key={segment.id}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      hitSlop={PILL_HIT_SLOP}
                      onPress={() => setTaskFilter(segment.id)}
                      style={[
                        styles.groupTaskSegmentPill,
                        active && { backgroundColor: palette.ink },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.groupTaskFilterText,
                          { color: active ? palette.canvas : palette.muted },
                        ]}
                      >
                        {segment.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: onlyMine }}
                hitSlop={PILL_HIT_SLOP}
                onPress={() => setOnlyMine((value) => !value)}
                style={[
                  styles.groupTaskMinePill,
                  {
                    backgroundColor: onlyMine ? palette.ink : "transparent",
                    borderColor: onlyMine ? palette.ink : palette.hair,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.groupTaskFilterText,
                    { color: onlyMine ? palette.canvas : palette.muted },
                  ]}
                >
                  {gt("Mine only")}
                </Text>
              </Pressable>
            </View>

            {filteredTasks.length === 0 ? (
              <Text style={[styles.profileEmptyText, { color: palette.muted }]}>
                {onlyMine && groupTasks.length > 0
                  ? gt("No group tasks related to you")
                  : taskFilter === "active"
                    ? gt("No group tasks in progress")
                    : taskFilter === "completed"
                      ? gt("No completed group tasks")
                      : gt("This group has no tasks yet")}
              </Text>
            ) : (
              <View style={styles.groupTaskList}>
                {filteredTasks.map((item) => {
                  const visibleParticipants = item.cardParticipants.slice(
                    0,
                    GROUP_TASK_MAX_PARTICIPANTS,
                  );
                  const relationLabel =
                    item.relation === "assist"
                      ? resolveText(CLUB_HUB_TASK_RELATION_MESSAGES.assist)
                      : null;
                  const time = formatClubDisplayTime(item.timestamp, props.nowMs, "stamp");
                  return (
                    <ClubTaskCardFace
                      key={item.room.id}
                      isHubTask
                      surfaceColor="transparent"
                      taskNumber={item.room.taskNumber}
                      taskCode={formatClubHubRoomTaskCode(
                        item.room,
                        resolveText,
                        props.rooms.find((entry) => entry.id === props.roomId)?.taskKey,
                      )}
                      title={item.room.name ?? gt("Task")}
                      relationLabel={relationLabel}
                      relationTone={item.relation === "assist" ? "waiting" : "neutral"}
                      unread={item.unread}
                      summary={item.summary}
                      hasStatus
                      status={
                        <ClubTaskStatusLine
                          statusKey={item.displayStatus.key}
                          statusTone={item.displayStatus.tone}
                          statusLabel={resolveMessage(item.displayStatus.label)}
                          active={props.visible}
                        />
                      }
                      sourceLabel={null}
                      time={time}
                      participants={visibleParticipants.map((participant) => ({
                        key: participant.key,
                        kind: participant.kind,
                        environmentId: null,
                        avatarId: participant.id,
                        avatarUrl: participant.avatarUrl,
                        name: participant.name,
                      }))}
                      extraParticipantCount={Math.max(
                        0,
                        item.cardParticipants.length - visibleParticipants.length,
                      )}
                      accessibilityLabel={[
                        item.room.taskNumber
                          ? gt("Group task number {number}", { number: item.room.taskNumber })
                          : gt("Group task"),
                        item.unread
                          ? gt("Unread")
                          : gt("Read", { $context: "message state, already read" }),
                        item.room.name,
                        relationLabel,
                        item.summary,
                        resolveMessage(item.displayStatus.label),
                        ...item.cardParticipants.map((participant) => participant.name),
                        time,
                      ]
                        .filter(Boolean)
                        .join("，")}
                      onPress={() => props.onOpenTask(item.room)}
                    />
                  );
                })}
              </View>
            )}
          </View>
        ) : null}

        {isGroup && tab === "memory" ? (
          <View style={styles.profileSection}>
            <View style={styles.profileSectionHeader}>
              <Text style={[styles.profileMeta, { color: palette.muted }]}>
                {gt("Project Notebook · {size}", { size: memoryBytesLabel })}
              </Text>
              {!editingMemory && !memoryLoading ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setMemoryDraft(memory?.content ?? "");
                    setMemoryExpectedVersion(memory?.version ?? 0);
                    setConflictMemory(null);
                    setEditingMemory(true);
                  }}
                >
                  <Text style={[styles.inlineActionText, { color: palette.statusRunning }]}>
                    {gt("Edit")}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {memoryLoading && memory === null ? (
              <ActivityIndicator size="small" color={palette.muted} />
            ) : editingMemory ? (
              <View style={styles.profileEditorStack}>
                <TextInput
                  accessibilityLabel={gt("Edit project Notebook")}
                  editable={!savingMemory}
                  multiline
                  placeholder={gt(
                    "Record shared project background, architecture conventions, release rules, etc. (Markdown)",
                  )}
                  placeholderTextColor={palette.muted}
                  value={memoryDraft}
                  onChangeText={setMemoryDraft}
                  style={[
                    styles.profileTextArea,
                    {
                      color: palette.ink,
                      backgroundColor: palette.canvas,
                      borderColor: palette.hair,
                    },
                  ]}
                />
                {conflictMemory ? (
                  <View
                    style={[
                      styles.profileField,
                      {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.hair,
                        paddingTop: 10,
                      },
                    ]}
                  >
                    <View style={styles.profileSectionHeader}>
                      <Text style={[styles.profileMeta, { color: palette.statusFailed }]}>
                        {gt("Latest server version (v{version})", {
                          version: conflictMemory.version,
                        })}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        disabled={savingMemory}
                        onPress={() => {
                          setMemoryDraft(conflictMemory.content);
                          setConflictMemory(null);
                        }}
                      >
                        <Text style={[styles.inlineActionText, { color: palette.statusRunning }]}>
                          {gt("Use latest version")}
                        </Text>
                      </Pressable>
                    </View>
                    <Text selectable style={[styles.profileEmptyText, { color: palette.muted }]}>
                      {conflictMemory.content || gt("(Empty document)")}
                    </Text>
                  </View>
                ) : null}
                <View style={styles.profileEditorActions}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={savingMemory}
                    hitSlop={PILL_HIT_SLOP}
                    onPress={() => {
                      setConflictMemory(null);
                      setEditingMemory(false);
                    }}
                    style={[styles.pillButton, { borderColor: palette.hair }]}
                  >
                    <Text style={[styles.pillButtonLabel, { color: palette.muted }]}>
                      {gt("Cancel")}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={savingMemory}
                    hitSlop={PILL_HIT_SLOP}
                    onPress={() => void handleSaveMemory()}
                    style={[
                      styles.pillButton,
                      { backgroundColor: palette.ink, borderColor: palette.ink },
                    ]}
                  >
                    <Text style={[styles.pillButtonLabel, { color: palette.canvas }]}>
                      {savingMemory ? gt("Saving") : gt("Save")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : memory?.content.trim() ? (
              <ClubStandaloneMarkdownContent
                markdown={memory.content}
                onLinkPress={(href) => {
                  void Linking.openURL(href).catch(() => undefined);
                }}
              />
            ) : (
              <Text style={[styles.profileEmptyText, { color: palette.muted }]}>
                {gt(
                  "No project Notebook yet. Project background, standards, and conventions confirmed in the group will be collected here.",
                )}
              </Text>
            )}
          </View>
        ) : null}

        {isGroup && tab === "members" ? (
          <View style={styles.profileSection}>
            <SearchField
              autoFocus={false}
              className="w-full"
              accessibilityLabel={gt("Search colleagues or Agents")}
              placeholder={gt("Search colleague name, account, or Agent")}
              value={query}
              onChangeText={setQuery}
            />
            {trimmedQuery.length === 0 ? (
              renderMemberList()
            ) : searching ? (
              <ActivityIndicator size="small" color={palette.muted} />
            ) : candidates.length === 0 ? (
              <Text style={[styles.profileEmptyText, { color: palette.muted }]}>
                {gt("No matching colleagues or Agents")}
              </Text>
            ) : (
              candidates.map((item) => {
                const key = `${item.actorKind}:${item.actorId}`;
                const isMember = existingKeys.has(key);
                const isOtherAgent =
                  item.actorKind === "agent" &&
                  (props.currentUserId === null || item.ownerUserId !== props.currentUserId);
                const ownerInGroup =
                  isOtherAgent &&
                  item.ownerUserId != null &&
                  props.members.some(
                    (member) => member.actorKind === "user" && member.actorId === item.ownerUserId,
                  );
                const invitePending =
                  isOtherAgent &&
                  props.approvals.some(
                    (approval) =>
                      approval.kind === "invite" &&
                      approval.status === "pending" &&
                      approval.agentId === item.actorId,
                  );
                const inviteStatus = isMember
                  ? gt("Joined")
                  : invitePending
                    ? gt("Invited")
                    : isOtherAgent && !ownerInGroup
                      ? gt("Owner not in group")
                      : null;
                return (
                  <View key={key} style={styles.memberRow}>
                    <ClubAvatar
                      environmentId={null}
                      avatarId={item.actorId}
                      avatarUrl={item.avatarUrl}
                      name={item.name}
                      size={36}
                      fontSize={14}
                    />
                    <View style={styles.flex}>
                      <Text numberOfLines={1} style={[styles.memberName, { color: palette.ink }]}>
                        {item.name}
                      </Text>
                      <Text numberOfLines={1} style={[styles.memberSub, { color: palette.muted }]}>
                        {item.subtitle}
                      </Text>
                    </View>
                    {inviteStatus !== null ? (
                      <View
                        style={[
                          styles.inviteStatusBadge,
                          { backgroundColor: palette.surfaceRaised },
                        ]}
                      >
                        <Text style={[styles.inviteStatusLabel, { color: palette.muted }]}>
                          {inviteStatus}
                        </Text>
                      </View>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        disabled={addingId === key}
                        hitSlop={PILL_HIT_SLOP}
                        onPress={() => void handleInvite(item.actorKind, item.actorId)}
                        style={[styles.inviteButton, { backgroundColor: palette.ink }]}
                      >
                        <Text style={[styles.inviteButtonLabel, { color: palette.canvas }]}>
                          {addingId === key
                            ? gt("Adding")
                            : isOtherAgent
                              ? gt("Invite")
                              : gt("Add")}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                );
              })
            )}
          </View>
        ) : null}

        {isGroup && tab === "settings" ? (
          <View style={styles.profileSection}>
            <View style={styles.profileField}>
              <Text style={[styles.profileFieldLabel, { color: palette.muted }]}>
                {gt("Group name")}
              </Text>
              <TextInput
                accessibilityLabel={gt("Group name")}
                editable={isOwner && !savingSettings}
                value={nameDraft}
                onChangeText={(value) => updateSettingsDraft({ name: value })}
                placeholder={gt("Enter group name")}
                placeholderTextColor={palette.muted}
                style={[
                  styles.inviteSearch,
                  {
                    color: palette.ink,
                    backgroundColor: palette.canvas,
                    borderColor: palette.hair,
                    opacity: isOwner ? 1 : 0.7,
                  },
                ]}
              />
            </View>

            <View style={styles.profileField}>
              <Text style={[styles.profileFieldLabel, { color: palette.muted }]}>
                {gt("Group description")}
              </Text>
              <TextInput
                accessibilityLabel={gt("Group description")}
                editable={isOwner && !savingSettings}
                multiline
                value={descDraft}
                onChangeText={(value) => updateSettingsDraft({ desc: value })}
                placeholder={gt("Describe the group's purpose or collaboration scope")}
                placeholderTextColor={palette.muted}
                style={[
                  styles.profileDescInput,
                  {
                    color: palette.ink,
                    backgroundColor: palette.canvas,
                    borderColor: palette.hair,
                    opacity: isOwner ? 1 : 0.7,
                  },
                ]}
              />
            </View>

            <View style={styles.profileSwitchRow}>
              <View style={styles.flex}>
                <Text style={[styles.memberName, { color: palette.ink }]}>
                  {gt("Public group")}
                </Text>
                <Text style={[styles.memberSub, { color: palette.muted }]}>
                  {gt("When on, members of your organization can find and join this group")}
                </Text>
              </View>
              <Switch
                disabled={!isOwner || savingSettings}
                value={isPublicDraft}
                onValueChange={(value) => updateSettingsDraft({ isPublic: value })}
              />
            </View>

            {isOwner ? (
              <Pressable
                accessibilityRole="button"
                disabled={savingSettings}
                onPress={() => void handleSaveSettings()}
                style={[styles.profilePrimaryButton, { backgroundColor: palette.ink }]}
              >
                <Text style={[styles.inviteButtonLabel, { color: palette.canvas }]}>
                  {savingSettings ? gt("Saving") : gt("Save profile")}
                </Text>
              </Pressable>
            ) : null}

            <View style={[styles.dangerSection, { borderTopColor: palette.hair }]}>
              {isOwner ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={leavingOrDissolving}
                  onPress={handleDissolveGroup}
                  style={[styles.dangerButton, { borderColor: palette.statusFailed }]}
                >
                  <Text style={[styles.dangerButtonLabel, { color: palette.statusFailed }]}>
                    {leavingOrDissolving ? gt("Processing") : gt("Dissolve group")}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  disabled={leavingOrDissolving}
                  onPress={handleLeaveGroup}
                  style={[styles.dangerButton, { borderColor: palette.statusFailed }]}
                >
                  <Text style={[styles.dangerButtonLabel, { color: palette.statusFailed }]}>
                    {leavingOrDissolving ? gt("Processing") : gt("Leave group")}
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  messageList: { paddingHorizontal: clubMobileSpacing.page, paddingTop: 12, paddingBottom: 8 },
  retryButton: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  loadErrorDetail: {
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
    marginTop: 4,
    paddingHorizontal: 32,
    textAlign: "center",
  },
  loadOlderText: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  emptyState: { minHeight: 200, alignItems: "center", justifyContent: "center" },
  emptyTitle: { fontSize: CLUB_FONT_SIZE.body },
  primaryThreadHint: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 17,
    textAlign: "center",
    marginBottom: 8,
  },
  systemRow: { alignItems: "center", marginBottom: 12 },
  // 系统消息（如「X 已同意本次」）用灰色胶囊居中展示，弱于正文。
  systemCapsule: {
    maxWidth: "90%",
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  systemText: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 17, textAlign: "center" },
  // 间距用每条消息自己的 marginBottom：换人 18、同一发言人连续气泡 6，对齐桌面端紧凑分组节奏。
  messageItem: { marginBottom: 18 },
  messageItemCompact: { marginBottom: 6 },
  // 自己：右对齐气泡、无头像；同事与 Agent：左侧头像列 + 名称行 + 气泡，对齐桌面端群聊。
  selfRow: { flexDirection: "row", alignItems: "flex-start", gap: HUB_AVATAR_GAP },
  selfColumn: {
    flex: 1,
    minWidth: 0,
    alignItems: "flex-end",
    gap: 4,
    paddingLeft: CLUB_MESSAGE_FAR_GUTTER,
  },
  otherRow: { flexDirection: "row", alignItems: "flex-start", gap: HUB_AVATAR_GAP },
  avatarColumn: { width: HUB_AVATAR_SIZE },
  otherColumn: { flex: 1, minWidth: 0, alignItems: "flex-start", gap: 4 },
  senderLine: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" },
  senderName: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 18, fontWeight: "600", flexShrink: 1 },
  senderMeta: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16, flexShrink: 1 },
  agentPill: { borderRadius: 5, paddingHorizontal: 6, paddingVertical: 2 },
  agentPillText: { fontSize: CLUB_FONT_SIZE.micro, lineHeight: 15, fontWeight: "600" },
  bubble: {
    minWidth: 0,
    borderRadius: 16,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 6,
  },
  streamWaitingRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  streamWaitingText: { flexShrink: 1, fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  quoteBox: {
    borderLeftWidth: 2,
    paddingLeft: 8,
    gap: 2,
    opacity: 0.85,
  },
  quoteSender: { fontSize: CLUB_FONT_SIZE.micro, fontWeight: "600" },
  quoteText: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  deliveryHint: { fontSize: CLUB_FONT_SIZE.micro, opacity: 0.75 },
  deliveryHintRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  branchGroup: { gap: 2 },
  branchGroupStart: { alignItems: "flex-start" },
  branchGroupEnd: { alignItems: "flex-end" },
  branchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    paddingHorizontal: 6,
    borderRadius: 8,
    maxWidth: "100%",
  },
  branchRowEnd: { justifyContent: "flex-end" },
  branchLine: { width: 10, height: 14, marginTop: -12, borderBottomWidth: 1.5, opacity: 0.35 },
  branchLineStart: { marginLeft: 6, borderLeftWidth: 1.5, borderBottomLeftRadius: 7 },
  branchLineEnd: { marginRight: 6, borderRightWidth: 1.5, borderBottomRightRadius: 7 },
  branchText: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16, flexShrink: 1 },
  branchStrong: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "500",
    flexShrink: 1,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  approvalDock: {
    marginHorizontal: 10,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 16,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  approvalDockItem: { gap: 8 },
  approvalDockSummaryRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  approvalSummary: { flex: 1, minWidth: 0, fontSize: CLUB_FONT_SIZE.label, lineHeight: 18 },
  approvalDockActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  approvalDockMore: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  approvalDockMoreText: { fontSize: CLUB_FONT_SIZE.caption },
  pillButton: {
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  pillButtonLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  verifyBar: {
    marginHorizontal: 10,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 16,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  verifyBarSummary: { flexDirection: "row", alignItems: "center", gap: 8 },
  verifyBarText: {
    flex: 1,
    minWidth: 0,
    fontSize: CLUB_FONT_SIZE.label,
    lineHeight: 18,
    fontWeight: "500",
  },
  reactionRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  reactionRowEnd: { justifyContent: "flex-end" },
  reactionPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reactionText: { fontSize: CLUB_FONT_SIZE.caption },
  taskCard: {
    maxWidth: "100%",
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  taskCardHeader: { flexDirection: "row", alignItems: "center", gap: 6 },
  taskNumberBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  taskNumberBadgeText: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  taskCardMeta: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  taskCardTitle: { fontSize: CLUB_FONT_SIZE.body, lineHeight: 22, fontWeight: "600" },
  taskCardRemaining: { marginTop: 4, padding: 8, borderRadius: 10, gap: 6 },
  taskCardRemainingRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  taskCardRemainingText: { flex: 1, minWidth: 0, fontSize: CLUB_FONT_SIZE.label, lineHeight: 18 },
  taskCardChip: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  taskCardChipText: { fontSize: CLUB_FONT_SIZE.micro, fontWeight: "600" },
  taskCardFooter: { flexDirection: "row", justifyContent: "flex-end", marginTop: 6 },
  mentionPanel: {
    marginHorizontal: 14,
    marginBottom: 6,
    padding: 6,
    borderRadius: 14,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  mentionPanelScroll: { maxHeight: 240 },
  mentionSection: {
    fontSize: CLUB_FONT_SIZE.micro,
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 2,
  },
  mentionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: Platform.OS === "android" ? 48 : 44,
    paddingHorizontal: 8,
    borderRadius: 9,
  },
  mentionName: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "500", flexShrink: 1 },
  mentionMeta: { fontSize: CLUB_FONT_SIZE.micro },
  replyPreviewBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  replyPreviewName: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  replyPreviewText: { fontSize: CLUB_FONT_SIZE.label },
  composerOverlay: { position: "absolute", left: 0, right: 0, bottom: 0 },
  composerBar: { paddingHorizontal: 14, paddingTop: 6 },
  agentDmEndedBar: {
    marginHorizontal: 14,
    marginTop: 6,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
    alignItems: "flex-start",
    borderRadius: 18,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  agentDmEndedText: { fontSize: CLUB_FONT_SIZE.label, lineHeight: 19 },
  statusBanner: {
    marginHorizontal: 12,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  statusBannerText: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 17 },
  statusBannerHint: { fontSize: CLUB_FONT_SIZE.caption, lineHeight: 16 },
  takeoverActionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  takeoverBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  takeoverBtnLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  composerSurface: {
    gap: 4,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
    borderRadius: 22,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  composerInput: { alignSelf: "stretch" },
  composerFooter: { flexDirection: "row", alignItems: "center", gap: 2 },
  draftAttachmentStrip: { paddingTop: 4, paddingBottom: 6 },
  composerIconButton: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  composerAtGlyph: { fontSize: CLUB_FONT_SIZE.headline, fontWeight: "500" },
  sendButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  closeButton: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
  modalBody: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 16, gap: 10 },
  memberRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  memberName: { fontSize: CLUB_FONT_SIZE.body, fontWeight: "600" },
  memberSub: { fontSize: CLUB_FONT_SIZE.caption },
  inviteSearch: {
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: CLUB_FONT_SIZE.footnote,
  },
  inviteButton: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  inviteButtonLabel: { fontSize: CLUB_FONT_SIZE.label, fontWeight: "600" },
  inviteStatusBadge: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  inviteStatusLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "500" },
  groupTaskFilterBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  groupTaskSegmentTrack: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 999,
    padding: 2,
    gap: 2,
    flexShrink: 1,
  },
  groupTaskSegmentPill: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  groupTaskMinePill: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  groupTaskFilterText: {
    fontSize: CLUB_FONT_SIZE.caption,
    lineHeight: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  groupTaskList: { marginHorizontal: -16 },
  custodyStatusBar: {
    marginHorizontal: 12,
    marginTop: 6,
    marginBottom: 2,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  custodyStatusCopy: { flex: 1, minWidth: 0, gap: 2 },
  custodyStatusTitle: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  custodyStatusMeta: { fontSize: CLUB_FONT_SIZE.caption, fontVariant: ["tabular-nums"] },
  custodyNoteOnlyBtn: {
    minHeight: 30,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    justifyContent: "center",
    flexShrink: 0,
  },
  custodyNoteOnlyLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  profileTabBar: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
  },
  profileTabButton: {
    flex: 1,
    minHeight: Platform.OS === "android" ? 48 : 44,
    alignItems: "center",
    justifyContent: "center",
    borderBottomWidth: 2,
  },
  profileTabLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  profileSection: { gap: 12, paddingTop: 4 },
  profileSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  profileMeta: { fontSize: CLUB_FONT_SIZE.caption, fontVariant: ["tabular-nums"] },
  inlineActionText: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
  profileEditorStack: { gap: 10 },
  profileTextArea: {
    minHeight: 160,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 20,
    textAlignVertical: "top",
  },
  profileEditorActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  profileEmptyText: { fontSize: CLUB_FONT_SIZE.footnote, lineHeight: 20, paddingVertical: 8 },
  removeMemberButton: {
    minHeight: 30,
    paddingHorizontal: 8,
    paddingVertical: 6,
    justifyContent: "center",
  },
  removeMemberLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "600" },
  profileField: { gap: 6 },
  profileFieldLabel: { fontSize: CLUB_FONT_SIZE.caption, fontWeight: "500" },
  profileDescInput: {
    minHeight: 76,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: CLUB_FONT_SIZE.footnote,
    lineHeight: 19,
    textAlignVertical: "top",
  },
  profileSwitchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingVertical: 4,
  },
  profilePrimaryButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  dangerSection: {
    marginTop: 6,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  dangerButton: {
    minHeight: Platform.OS === "android" ? 48 : 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  dangerButtonLabel: { fontSize: CLUB_FONT_SIZE.footnote, fontWeight: "600" },
});
