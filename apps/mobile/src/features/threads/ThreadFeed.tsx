import { HistoryControl } from "../../components/ui/HistoryControl";
import { displaySecretAttachments } from "@t3tools/shared/clubMessagePreview";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import { CollapsibleUserMessageBody } from "./CollapsibleUserMessageBody";
import {
  AssistantMarkdownContent,
  CLUB_MARKDOWN_FONT_SIZE,
  CLUB_MARKDOWN_HEADING_FONT_SIZES,
  CLUB_MARKDOWN_LINE_HEIGHT,
  type MarkdownLinkHandlers,
  type MarkdownLinkReply,
  type MarkdownStyleSet,
  type MarkdownStyleSets,
} from "./AssistantMarkdown";
import { msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { m, type MessageResolver } from "../../i18n/messages";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { stripClubMarkdownPreview } from "@t3tools/shared/clubMessagePreview";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useAtomValue } from "@effect/atom-react";
import * as Dialog from "../../components/ui/Dialog";
import type { AssistantCitation } from "@t3tools/contracts";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import {
  ThreadMarkdownVideo,
  ThreadMediaRetainContext,
  ThreadMediaVisibleContext,
} from "./ThreadMarkdownVideo";
import { useMarkdownImageSource } from "../../native/useMarkdownImageSource";
import {
  enrichedContextLinkCustomization,
  enrichedThreadLinkCustomization,
  withThreadLinkCustomization,
} from "../../native/useEnrichedLinkVariants";
import {
  enrichedSkillInstructionsPath,
  enrichedSkillReference,
} from "../../lib/enrichedLinkPresentation";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import {
  ThreadContextDivider,
  ThreadStatusLine,
  type ThreadStatusLineModel,
} from "./thread-context-divider";
import { NativeChildWorkInline } from "./NativeChildWorkSheet";
import {
  ThreadHandoffDivider,
  ThreadHandoffRow,
  ThreadModelSwitchDivider,
} from "./thread-handoff-row";
import { GuestBubbleTint, GuestMessageName } from "./guestMessageStyle";
import { ThreadGuestPendingMessage, useThreadGuestShare } from "./ThreadGuestShareBar";
import {
  ClubConfirmRequestCard,
  ClubLearnRequestCard,
  type ClubConfirmRequestAnswerHandler,
  type ClubLearnRequestAnswerHandler,
} from "./ClubRequestCards";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { CreatedThreadCard } from "./CreatedThreadCard";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import {
  CLUB_HISTORY_START_REACHED_THRESHOLD,
  resolveAutoLoadAnchorAfterCompletion,
  shouldRearmTopHistoryAutoLoad,
  shouldTriggerTopHistoryLoad,
} from "../club/clubHistoryAutoLoad";
import {
  WorktreePreparingHeader,
  WorktreeSetupCard,
  WorktreeSetupDetails,
  WorktreeSetupFoldChip,
  worktreeSetupHandedOff,
  type WorktreeSetupCardProps,
} from "./worktree-setup-card";
import * as Haptics from "expo-haptics";
import { KeyboardAwareLegendList } from "@legendapp/list/keyboard";
import { useViewabilityAmount, type LegendListRef } from "@legendapp/list/react-native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { HandoffEndpoints } from "@t3tools/client-runtime/handoff";
import {
  IDLE_COMPACTING_LABELS,
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
} from "@t3tools/client-runtime/user-message";
import {
  checkpointFileTotals,
  type ThreadCheckpointSummary,
} from "@t3tools/client-runtime/state/thread-checkpoints";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { WorkflowOpening } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  AuthFilesystemReadScope,
  idleCompactionOf,
  isOrchestrationV2WorkActive,
  type OrchestrationMessageContext,
  ThreadId,
  type ChatAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type ClubAgent,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type ResponseContextRecord,
  type RunId,
  type ScheduledTaskId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import {
  createAssistantResponseOpening,
  renderAssistantCitationsAsText,
} from "@t3tools/shared/assistantCitations";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { hostedThreadLink, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { PROMPT_LINK_MAX_PROMPT_LENGTH } from "@t3tools/shared/promptLinks";
import {
  parseComposerContextHref,
  collectComposerContextReferences,
  replaceComposerContextReferences,
  formatComposerContextReference,
  responseContextRecord,
} from "@t3tools/shared/composerContextReferences";
import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";
import { sanitizeClubWorkLabel } from "@t3tools/shared/clubActivityLabel";
import { ClubChatTimeSeparator } from "../club/ClubChatTimeSeparator";
import { useClubAccountAuth } from "../club/clubAccountAuth";
import {
  ClubActiveParticipantsFooter,
  ClubAgentAuthorHeader,
  ClubAgentBubble,
  ClubCrossAgentNoticeRow,
  ClubCrossAgentSourceRow,
  ClubDeliveryChips,
  ClubForkableMessageMenu,
  ClubJoinNoticeRow,
  ClubMessageContextMenu,
  ClubPrivateDeliveryNoticeRow,
  ClubProcessBar,
  ClubRunTimingRow,
  isClubPrimaryThreadLive,
  resolveClubInlineDeliveries,
  useClubAssistantFork,
  useClubMessageExtraMenuActions,
  type ClubAuthorIdentity,
  type ClubMessageMenuProps,
} from "../club/ClubThreadComponents";
import { ComposerContextSheet } from "../../components/ComposerContextSheet";
import { writeComposerContextClipboard } from "../../lib/composerContextClipboard";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  executeAtomQuery,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import {
  contextCompactionTokenCounts,
  resolveViewedImageAsset,
} from "@t3tools/client-runtime/work-log/presentation";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useFocusEffect, useIsFocused, useNavigation } from "@react-navigation/native";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useDeviceType } from "../../native/native-layout-metrics";
import { isDuoDevice } from "../../lib/device-type";
import { useLegendListLanding } from "../../lib/useLegendListLanding";
import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useId,
  type ComponentPropsWithRef,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  Image,
  ScrollView,
  Platform,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  StyleSheet,
  type ColorValue,
  type PressableProps,
  View,
} from "react-native";
import { Image as ExpoImage } from "expo-image";
import { useResolveClassNames } from "uniwind";
import { useReduceMotionEnabled } from "../../lib/appState";
import { useFilePreviewGallery, FilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { assetImageSource } from "../../lib/assetImageSource";
import { filePreviewSourceIdentifier } from "../../lib/filePreviewGallery";
import { composerImageGallery } from "../../lib/composerImageGallery";
import {
  isFileBackedComposerAttachment,
  type FileBackedComposerAttachment,
} from "../../lib/composerImages";
import { useLocalAttachmentPreview } from "../../lib/localAttachmentPreview";
import {
  rememberSentImage,
  sentImageHandoff,
  type SentImageHandoff,
} from "../../lib/sentImageHandoff";
import { messageImageGallery } from "./messageImageGallery";
import { MARKDOWN_IMAGE_MAX_WIDTH, resolveMarkdownImageDisplaySize } from "./markdownImageSize";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { inlineFilePreviewKind, isPdfFile } from "../../lib/filePreview";
import { ThreadInlineFilePreview } from "./ThreadInlineFilePreview";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { NativeScrollViewMarker } from "../../native/NativeScrollViewMarker";
import Animated, { FadeIn, FadeInDown, type SharedValue } from "react-native-reanimated";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { flattenThemeColor, themeColorWithContrast } from "../../lib/mobileTheme";
import { FONT_FAMILIES } from "../../lib/fontFamilies";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { clubMobileSpacing, useClubMobilePalette, type ClubMobilePalette } from "../club/clubTheme";
import { clubTaskTitle } from "../club/clubTaskPresentation";
import { ClubAvatar } from "../club/ClubAvatarView";
import { useClubHubRoomSnapshot } from "../club/clubHubClient";
import {
  CLUB_MESSAGE_AVATAR_LANE,
  CLUB_MESSAGE_AVATAR_SIZE,
  computeClubBubbleWidths,
  resolveClubOwnAvatarSlot,
} from "../club/clubMessageLayout";
import { forwardClubMessage } from "../club/clubMessageForwardRequest";
import { ClubMessageTextSelectionSheet } from "../club/ClubMessageTextSelectionSheet";
import { MiddleTruncateText } from "../../components/ui/MiddleTruncateText";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  notifyClipboardWriteStart,
  subscribeClipboardWriteStart,
} from "../../lib/clipboardWriteObserver";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import { hasWideMarkdownBlock } from "../../lib/wideMarkdownBlocks";
import {
  SelectableMarkdownText,
  type MarkdownImageRenderer,
  type SelectableMarkdownSkill,
} from "../../native/SelectableMarkdownText";

import { AppText as Text } from "../../components/ui/AppText";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { markdownFileEmbedLabel, resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import {
  attachmentVideoPreviewSource,
  mediaVideoThumbnailKey,
  type MediaVideoPreviewSource,
} from "../../lib/videoPreviewSource";
import { CopyTextButton } from "./CopyTextButton";
import { getReviewSectionIdForCheckpoint } from "../review/reviewModel";
import { setReviewSelectedSectionId } from "../review/reviewState";
import { Menu } from "../../components/ui/Menu";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { useBarInset, useContentTopInset } from "../../components/ui/useBarInset";
import { copyPromptLink } from "../prompt-links/prompt-link-actions";
import { parseReviewCommentMessageSegments } from "../review/reviewCommentSelection";
import {
  ReviewCommentCard,
  useReviewCommentColors,
  type ReviewCommentColors,
} from "../review/ReviewCommentCard";
import { cn } from "../../lib/cn";
import {
  deriveCenteredContentHorizontalPadding,
  deriveThreadWorkLogSizing,
  type LayoutVariant,
} from "../../lib/layout";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import {
  normalizeNativeMarkdownUrl,
  resolveMarkdownLinkPresentation,
} from "../../lib/markdownLinks";
import {
  createThreadFeedCache,
  createWorkRowCopyCoordinator,
  threadFeedCompactionLabels,
  failedFeedRunIds,
  deriveThreadFeedPresentation,
  threadFeedRunIsUnsettled,
  isContextCompactionActivityGroup,
  isContextHandoffActivityGroup,
  isCreatedThreadActivityGroup,
  isClubConfirmRequestActivityGroup,
  isLearnRequestActivityGroup,
  isLinkRequestActivityGroup,
  isSecretRequestActivityGroup,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
  type WorkRowCopyCoordinator,
  type WorkRowCopyRequest,
  messageFoldRunId,
} from "../../lib/threadActivity";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import { type ThreadWorkGroupScrollPosition } from "./thread-feed-scroll-position";
import {
  ThreadDisclosureChevron,
  THREAD_DISCLOSURE_TRANSITION_MS,
} from "./ThreadDisclosureChevron";
import {
  collapsedWorkLogHeight,
  ThreadWorkGroupToggle,
  ThreadThinkingRow,
  ThreadWorkLog,
  WORK_GROUP_TOGGLE_HEIGHT,
} from "./thread-work-log";
import { useRetryCountdownSuffix } from "./use-visible-second-clock";
import {
  appendGuestPendingMessages,
  appendPendingThreadMessages,
  createPendingTurnAppender,
  createThreadFeedGrouping,
  isCompactionCommandFeedEntry,
  type GroupedThreadFeedRow,
  type ThreadFeedRow,
} from "./pending-thread-feed";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { resolveThreadFeedFixedItemSize } from "./thread-feed-item-size";
import { ThreadHtmlRender } from "./HtmlRenderWebView";
import { ThreadMcpApp } from "./McpAppWebView";
import { assetEnvironment, useAssetUrl, useRefreshAssetUrl } from "../../state/assets";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { readEnvironmentScope, usePreparedConnection } from "../../state/session";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import {
  agentWorkingDirectories,
  findAgentDirectoryMatch,
  needsWorkspaceBasenameLookup,
  pickProjectLinkMatch,
  pickWorkspaceLinkMatch,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import {
  resolveThreadLink,
  useEnvironmentPreviewTunnelOff,
  useLiveThreadLinkLabels,
  useQuietThreadShell,
  useThreadChipPresentations,
} from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useModelMentions } from "../../state/model-mentions";
import { composerDocumentAttachmentRecord } from "../../lib/composerContext";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { ThreadWorkflowOpening, useWorkflowOpening } from "./thread-workflow-opening";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  fileRoutePathSegments,
  isAbsolutePath,
  resolveFileLinkPath,
  resolveWorkspaceFilePath,
  resolveWorkspaceRelativeFilePath,
} from "../files/filePath";
import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";
import { fileChipClipboardPath, fileChipMenu, resolveFileChipTarget } from "./fileChipMenu";
import { useFileChipShare } from "./useFileChipShare";
import { useOpenLinkedThread } from "./useOpenLinkedThread";
import {
  MarkdownImageAvailableWidthContext,
  ThreadMarkdownImage,
  ThreadMarkdownImageUnavailable,
  ThreadMarkdownImageView,
} from "./ThreadMarkdownImage";
import { ZoomableImagePressable } from "./ZoomableImagePressable";
import { openSettings } from "../settings/settings-navigation";
import { loopbackUrlForDevice } from "../browser/browserTabs";
import { useOpenLocalPreview } from "../browser/useOpenLocalPreview";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

const WIDE_MARKDOWN_BLOCK_OPTIONS = {
  // iOS blockquotes and selectable text measure separately; definite bubble width matches UIKit's drawing width.
  includeBlockquotes: Platform.OS === "ios",
  includeOrderedLists: Platform.OS === "android",
} as const;

const TURN_FOLD_HEIGHT = 42;
const FEED_PADDING_TOP = 12;
const VIEWED_IMAGE_GAP = 8;
const USER_BUBBLE_HORIZONTAL_PADDING = 3.5 * 3.5;
const ASSISTANT_ROW_HORIZONTAL_PADDING = 3.5;
// Virtualization remounts old rows; only newly created content should replay an entrance.
const FRESH_ENTRY_WINDOW_MS = 3_000;
function isFreshTimestamp(input: string): boolean {
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ENTRY_WINDOW_MS;
}

export interface ThreadFeedHistoryControls {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly onLoadEarlier: () => Promise<void> | void;
  /** Loads earlier history down to the entry, in one request. */
  readonly onLoadThrough: (entryId: string) => void;
  /** A visible turn item holds a deferred turn fold, which can hide a jump target. */
  readonly hasDeferredTurnWork: boolean;
}

export interface ThreadFeedProps {
  /** The cached messages can be out of date while the thread checks in; they dim until it is current. */
  readonly syncing?: boolean;
  readonly clubConversation?: boolean;
  readonly clubThread?: boolean;
  /** Settings → 外观 → 聊天「显示我的头像」；由路由层读取偏好后传入。 */
  readonly clubShowOwnAvatar?: boolean;
  readonly clubAgentId?: string | undefined;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
  readonly canOperateThread?: boolean;
  readonly onQuoteResponse?: ((record: ResponseContextRecord) => void) | undefined;
  readonly toolCallVisibility?: ToolCallVisibility;
  readonly worktreeSetup?: WorktreeSetupCardProps | null;
  readonly preparingWorktree?: boolean;
  readonly queuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly dispatchingMessageId: MessageId | null;
  readonly pendingDeliveryLabel?: string | null;
  readonly onEditPendingMessage: ((message: QueuedThreadMessage) => void) | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Null while the thread's creation is queued: reading detail then caches a not-found as deleted. */
  readonly detailRef: ScopedThreadRef | null;
  readonly threadTitle: string;
  readonly workspaceRoot?: string | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly nativeChildWork?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly active?: boolean | undefined;
  } | null;
  readonly pendingHandoff?: HandoffEndpoints | null;
  /** Thread states that close the feed: background work, then snooze or settle. */
  readonly statusLines?: ReadonlyArray<ThreadStatusLineModel>;
  readonly contentPresentation: ThreadContentPresentation;
  readonly latestRun: ThreadFeedLatestRun | null;
  readonly activeWorkStartedAt: string | null;
  readonly runlessWorkActive?: boolean;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly freeze: SharedValue<boolean>;
  /** A message to scroll to once it is in the feed; see `onJumpedToMessage`. */
  readonly jumpToMessageId?: MessageId | null;
  readonly onJumpedToMessage?: () => void;
  readonly contentInsetEndAdjustment: SharedValue<number>;
  readonly keyboardOffset: number;
  readonly sendingWithKeyboard?: boolean;
  readonly fitShortFeedToViewport?: boolean;
  readonly contentBottomInset?: number;
  readonly extraTopInset?: number;
  readonly historyControls?: ThreadFeedHistoryControls;
  readonly contentMaxWidth?: number;
  readonly viewportWidth: number | null;
  readonly fontScale?: number;
  readonly initialViewportHeight?: number | null;
  readonly contentSideInsets?: { readonly left: number; readonly right: number };
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onIsAtEndChange?: (isAtEnd: boolean) => void;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly onUseArtifactTemplate?: (template: CodexArtifactTemplate) => void;
  readonly onCiteAssistantText?: (citation: AssistantCitation) => void;
  readonly onAnswerClubConfirmRequest?: ClubConfirmRequestAnswerHandler | undefined;
  readonly onAnswerClubLearnRequest?: ClubLearnRequestAnswerHandler | undefined;
  readonly onOpenClubThread?: ((threadId: ThreadId) => void) | undefined;
  readonly onPressPendingParticipant?: ((participantThreadId: ThreadId) => void) | undefined;
}

const USER_MESSAGE_COPY_MENU_ACTIONS = [
  { id: "copy-prompt-link", title: msg("Copy prompt link"), image: "link" },
];

function UserMessageCopyButton(props: {
  readonly text: string;
  readonly onBeforeCopy: () => void;
  readonly onCopy: (() => Promise<void>) | undefined;
  readonly tintColor: ColorValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const button = (
    <CopyTextButton
      accessibilityLabel={gt("Copy message")}
      text={props.text}
      onBeforeCopy={props.onBeforeCopy}
      onCopy={props.onCopy}
      tintColor={props.tintColor}
      buttonSize={28}
      iconSize={13}
    />
  );
  const linkText = replaceComposerContextReferences(props.text, (reference) => reference.label);
  if (linkText.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return button;
  return (
    <Menu
      actions={USER_MESSAGE_COPY_MENU_ACTIONS.map((action) => ({
        ...action,
        title: m(action.title),
      }))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "copy-prompt-link") {
          props.onBeforeCopy();
          void copyPromptLink(linkText);
        }
      }}
      shouldOpenOnLongPress
    >
      {button}
    </Menu>
  );
}

function AssistantForkButton(props: {
  readonly environmentId: EnvironmentId;
  readonly iconColor: ColorValue;
  readonly buttonSize: number;
  readonly iconSize: number;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly sourceTitle: string;
}) {
  const gt = useGT();
  const { canFork, busy, fork } = useClubAssistantFork({
    environmentId: props.environmentId,
    projectedItem: props.projectedItem,
    sourceTitle: props.sourceTitle,
  });

  if (!canFork || !fork) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Fork from this response")}
      disabled={busy}
      onPress={fork}
      className="h-7 w-7 items-center justify-center disabled:opacity-40"
      style={
        Platform.OS === "android"
          ? { width: props.buttonSize, height: props.buttonSize }
          : undefined
      }
    >
      {busy ? (
        <AppActivityIndicator size="small" />
      ) : (
        <SymbolView
          name="arrow.triangle.branch"
          size={props.iconSize}
          tintColor={props.iconColor}
          type="monochrome"
        />
      )}
    </Pressable>
  );
}

function MessageImage(props: {
  readonly source: ComponentPropsWithRef<typeof ExpoImage>["source"];
  readonly className: string;
  readonly maxWidth?: number;
  readonly height?: number;
  readonly accessibilityLabel: string;
  readonly handoff?: SentImageHandoff;
  readonly onTouchStart?: PressableProps["onTouchStart"];
  readonly onPress: PressableProps["onPress"];
  readonly onLongPress?: () => void;
  readonly onLoad?: (size: { readonly width: number; readonly height: number }) => void;
  readonly onError?: () => void;
}) {
  const imageStyle = useResolveClassNames(props.className);
  const [loadedSize, setSize] = useState<{ width: number; height: number } | null>(null);
  // Until it loads, assume a handed-off image is a photo larger than the bubble's caps.
  const size =
    loadedSize ??
    (props.handoff ? { width: props.handoff.aspectRatio * 4096, height: 4096 } : null);
  const contentFit = props.maxWidth === undefined ? "cover" : "contain";
  const displaySize =
    props.maxWidth !== undefined && size !== null
      ? resolveMarkdownImageDisplaySize({
          sourceWidth: size.width,
          sourceHeight: size.height,
          availableWidth: props.maxWidth,
        })
      : null;
  return (
    <ZoomableImagePressable
      accessibilityRole="imagebutton"
      accessibilityLabel={props.accessibilityLabel}
      onTouchStart={props.onTouchStart}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      style={[
        imageStyle,
        { overflow: "hidden" },
        props.maxWidth !== undefined
          ? (displaySize ?? {
              width: Math.min(props.maxWidth, MARKDOWN_IMAGE_MAX_WIDTH),
              aspectRatio: 1.3,
            })
          : props.height !== undefined
            ? { height: props.height }
            : undefined,
      ]}
    >
      <ExpoImage
        source={props.source}
        cachePolicy="memory-disk"
        style={{ width: "100%", height: "100%" }}
        contentFit={contentFit}
        placeholder={props.handoff ? { uri: props.handoff.uri } : undefined}
        placeholderContentFit={contentFit}
        onLoad={(event) => {
          if (props.maxWidth !== undefined) setSize(event.source);
          props.onLoad?.(event.source);
        }}
        onError={props.onError}
      />
    </ZoomableImagePressable>
  );
}

function MessageAttachmentImage(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly className: string;
  readonly maxWidth?: number;
  readonly height?: number;
  readonly handoff?: SentImageHandoff;
  readonly clubMenu?: ClubMessageMenuProps | undefined;
  readonly onImageLoad?: (image: SentImageHandoff) => void;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const resource = {
    _tag: "attachment" as const,
    attachmentId: props.attachmentId,
    fileName: props.name,
    mimeType: props.mimeType,
  };
  const sourceIdentifier = filePreviewSourceIdentifier({
    kind: "image",
    environmentId: props.environmentId,
    resource,
  });
  const uri = useAssetUrl(props.environmentId, resource);
  const refreshAssetUrl = useRefreshAssetUrl(props.environmentId, resource);
  const retriedImage = useRef(false);
  const { handoff } = props;
  const source =
    uri !== null
      ? assetImageSource(props.environmentId, resource, uri)
      : handoff !== undefined
        ? { uri: handoff.uri }
        : null;

  if (source === null) {
    return (
      <View
        className={`${props.className} items-center justify-center`}
        style={
          props.maxWidth !== undefined
            ? { width: Math.min(props.maxWidth, MARKDOWN_IMAGE_MAX_WIDTH), aspectRatio: 1.3 }
            : props.height !== undefined
              ? { height: props.height }
              : undefined
        }
      >
        <AppActivityIndicator />
      </View>
    );
  }

  const imageNode = (
    <MessageImage
      key={props.attachmentId}
      source={source}
      className={props.className}
      maxWidth={props.maxWidth}
      height={props.height}
      accessibilityLabel={gt("Open {name}", { name: props.name })}
      {...handoffProps(handoff)}
      onPress={() =>
        props.onPressPreview(
          withGallery({
            kind: "image",
            environmentId: props.environmentId,
            resource,
            name: props.name,
            sourceIdentifier,
            actionsSource: {
              name: props.name,
              mimeType: props.mimeType,
              environmentId: props.environmentId,
              resource,
            },
          }),
        )
      }
      onLoad={(size) => {
        retriedImage.current = false;
        if (handoff)
          props.onImageLoad?.({ uri: handoff.uri, aspectRatio: size.width / size.height });
      }}
      onError={() => {
        if (retriedImage.current) return;
        retriedImage.current = true;
        void refreshAssetUrl();
      }}
    />
  );

  return (
    <PresentationSource identifier={sourceIdentifier}>
      {props.clubMenu ? (
        <ClubMessageContextMenu {...props.clubMenu} attachToChild>
          {imageNode}
        </ClubMessageContextMenu>
      ) : (
        imageNode
      )}
    </PresentationSource>
  );
}

function isImageAttachment(attachment: ChatAttachment): attachment is ChatImageAttachment {
  return attachment.type === "image" || imageMimeType(attachment) !== null;
}

function isFileAttachment(attachment: ChatAttachment): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

function isMediaAttachment(attachment: ChatAttachment): boolean {
  return (
    isImageAttachment(attachment) ||
    (isFileAttachment(attachment) && videoMimeType(attachment) !== null)
  );
}

function MessageAttachmentFile(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatFileAttachment;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly onPlaybackStart: () => void;
  readonly standaloneFile?: boolean;
  readonly available?: boolean;
  readonly clubMenu?: ClubMessageMenuProps | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const extraVideoMenuActions = useClubMessageExtraMenuActions(props.clubMenu);
  const sourceIdentifier = useId();
  const navigation = useNavigation();
  const { selectedThread } = useThreadSelection();
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const preparedConnection = usePreparedConnection(props.environmentId);
  const { attachment } = props;
  const videoType = videoMimeType(attachment);
  const isPdf = isPdfFile(attachment);
  const fileTypeLabel = isPdf
    ? "PDF"
    : (attachment.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() ??
      gt("File", { $context: "generic file type label" }));
  const sizeLabel = formatAttachmentSize(attachment.sizeBytes, messages);
  const httpBaseUrl = Option.isSome(preparedConnection)
    ? preparedConnection.value.httpBaseUrl
    : null;
  const openingRef = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);

  useFocusEffect(
    useCallback(() => {
      setOpening(false);
      return () => {
        openingRef.current?.abort();
        openingRef.current = null;
      };
      // oxlint-disable-next-line react/memo-dependencies -- Changing the attachment or connection cancels the previous file open even while this screen stays focused.
    }, [props.environmentId, attachment.id, httpBaseUrl]),
  );

  const shareFile = (sourceIdentifier?: string) => {
    if (props.available === false || httpBaseUrl === null || openingRef.current) return;
    const controller = new AbortController();
    openingRef.current = controller;
    setOpening(true);
    const finish = (message: string | null) => {
      if (message !== null && !controller.signal.aborted) {
        Dialog.alert(gt("Could not open attachment"), message);
      }
      if (openingRef.current === controller) {
        openingRef.current = null;
        setOpening(false);
      }
    };
    void (async () => {
      const result = await createAssetUrl({
        environmentId: props.environmentId,
        input: {
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
          },
        },
      });
      if (controller.signal.aborted) return finish(null);
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        return finish(errorDisplayMessage(error, m) ?? gt("The attachment is unavailable."));
      }
      const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (url === null) return finish(gt("The attachment could not be opened."));
      const shared = await settlePromise(() =>
        downloadAndShareAttachment({
          url,
          attachment,
          signal: controller.signal,
          sourceIdentifier,
        }),
      );
      if (shared._tag === "Failure") {
        const error = squashAtomCommandFailure(shared);
        return finish(errorDisplayMessage(error, m) ?? gt("The attachment is unavailable."));
      }
      finish(null);
    })();
  };

  const openAttachment = () =>
    isPdf
      ? props.onPressPreview({
          kind: "pdf",
          name: attachment.name,
          environmentId: props.environmentId,
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: "application/pdf",
          },
          sourceIdentifier,
        })
      : navigation.navigate("ThreadAttachment", {
          environmentId: String(props.environmentId),
          ...(selectedThread ? { threadId: String(selectedThread.id) } : {}),
          attachmentId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: String(attachment.sizeBytes),
        });
  const inlineKind = inlineFilePreviewKind(attachment);
  if (inlineKind) {
    const inlinePreview = (
      <ThreadInlineFilePreview
        key={attachment.id}
        source={{
          kind: "document",
          name: attachment.name,
          mimeType: attachment.mimeType,
          environmentId: props.environmentId,
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
            disposition: "inline",
          },
        }}
        sizeBytes={attachment.sizeBytes}
        onOpen={openAttachment}
        onPress={openAttachment}
        onPlaybackStart={props.onPlaybackStart}
        onLongPress={() => shareFile(sourceIdentifier)}
      />
    );
    return (
      <PresentationSource identifier={sourceIdentifier}>
        {props.clubMenu ? (
          <ClubMessageContextMenu {...props.clubMenu} attachToChild>
            {inlinePreview}
          </ClubMessageContextMenu>
        ) : (
          inlinePreview
        )}
      </PresentationSource>
    );
  }

  if (videoType !== null) {
    return (
      <View className="my-1" style={{ width: 224, maxWidth: "100%" }}>
        <ThreadMarkdownVideo
          source={attachmentVideoPreviewSource(props.environmentId, attachment, sourceIdentifier)}
          extraMenuActions={extraVideoMenuActions}
          onPlaybackStart={props.onPlaybackStart}
        />
      </View>
    );
  }

  const disabled = props.available === false || opening || httpBaseUrl === null;
  const filePressable = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("Open {name}", { name: attachment.name })}
      accessibilityValue={{ text: `${fileTypeLabel}, ${sizeLabel}` }}
      accessibilityState={{ disabled, busy: opening }}
      disabled={disabled}
      className="min-w-0 flex-1 flex-row items-center gap-2.5 py-2 active:opacity-70"
      onLongPress={() => shareFile(sourceIdentifier)}
      onPress={openAttachment}
    >
      {opening ? (
        <AppActivityIndicator size="small" />
      ) : (
        <PierreEntryIcon path={attachment.name} kind="file" size={22} />
      )}
      <View className="min-w-0 flex-1 gap-0.5">
        <MiddleTruncateText
          value={attachment.name}
          kind="filename"
          className="font-t3-medium text-sm text-foreground"
        />
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {fileTypeLabel} · {sizeLabel}
        </Text>
      </View>
      <SymbolView
        name="chevron.right"
        size={12}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
    </Pressable>
  );
  return (
    <PresentationSource identifier={sourceIdentifier} className="my-1 w-full">
      <View className="min-w-0 flex-row items-center">
        {props.clubMenu ? (
          <ClubMessageContextMenu {...props.clubMenu} attachToChild>
            {filePressable}
          </ClubMessageContextMenu>
        ) : (
          filePressable
        )}
        {props.standaloneFile ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Download {name}", { name: attachment.name })}
            accessibilityState={{ disabled, busy: opening }}
            disabled={disabled}
            className="mr-1 min-h-11 w-11 items-center justify-center rounded-lg active:bg-subtle disabled:opacity-40"
            onPress={() => shareFile(sourceIdentifier)}
          >
            <SymbolView name="arrow.down" size={16} tintColorClassName="accent-foreground-muted" />
          </Pressable>
        ) : null}
      </View>
    </PresentationSource>
  );
}

const handoffProps = (handoff: SentImageHandoff | undefined) => (handoff ? { handoff } : {});

function UserMessageMedia(props: {
  readonly messageId: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly pendingAttachments: QueuedThreadMessage["attachments"];
  readonly environmentId: EnvironmentId;
  readonly maxWidth: number | undefined;
  readonly clubMenu?: ClubMessageMenuProps | undefined;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly onPlaybackStart: () => void;
}) {
  const attachments = [...props.pendingAttachments, ...props.attachments];
  const collage = attachments.length > 1 && attachments.every(isImageAttachment);
  const imageProps = (index: number) => ({
    className: "w-full bg-user-bubble-foreground/15",
    maxWidth: collage ? undefined : props.maxWidth,
    height: !collage
      ? undefined
      : attachments.length === 2 || (attachments.length === 3 && index === 0)
        ? 192
        : attachments.length === 3
          ? (192 - StyleSheet.hairlineWidth) / 2
          : 96,
  });
  const media = [
    ...props.pendingAttachments.map((attachment, index) => {
      const image = isImageAttachment(attachment);
      return {
        image,
        content:
          image && attachment.uploadedAttachmentId ? (
            <MessageAttachmentImage
              environmentId={props.environmentId}
              attachmentId={attachment.uploadedAttachmentId}
              name={attachment.name}
              mimeType={attachment.mimeType}
              {...imageProps(index)}
              {...handoffProps(sentImageHandoff(props.messageId, index, attachment.id))}
              clubMenu={props.clubMenu}
              onImageLoad={(loaded) => rememberSentImage(props.messageId, index, loaded)}
              onPressPreview={props.onPressPreview}
            />
          ) : !image ? (
            <UserMessageVideo
              environmentId={props.environmentId}
              messageId={props.messageId}
              index={index}
              local={isFileBackedComposerAttachment(attachment) ? attachment : null}
              uploaded={
                attachment.uploadedAttachmentId === undefined
                  ? null
                  : { ...attachment, type: "file", id: attachment.uploadedAttachmentId }
              }
              clubMenu={props.clubMenu}
              onPlaybackStart={props.onPlaybackStart}
            />
          ) : (
            <PendingMessageImage
              attachment={attachment}
              {...imageProps(index)}
              {...handoffProps(sentImageHandoff(props.messageId, index, attachment.id))}
              onImageLoad={(image) => rememberSentImage(props.messageId, index, image)}
              onPressPreview={props.onPressPreview}
            />
          ),
      };
    }),
    ...props.attachments.map((attachment, index) => ({
      image: isImageAttachment(attachment),
      content: isImageAttachment(attachment) ? (
        <MessageAttachmentImage
          environmentId={props.environmentId}
          attachmentId={attachment.id}
          name={attachment.name}
          mimeType={attachment.mimeType}
          {...imageProps(props.pendingAttachments.length + index)}
          {...handoffProps(sentImageHandoff(props.messageId, index))}
          clubMenu={props.clubMenu}
          onPressPreview={props.onPressPreview}
        />
      ) : isFileAttachment(attachment) ? (
        <UserMessageVideo
          environmentId={props.environmentId}
          messageId={props.messageId}
          index={index}
          local={null}
          uploaded={attachment}
          clubMenu={props.clubMenu}
          onPlaybackStart={props.onPlaybackStart}
        />
      ) : null,
    })),
  ];
  return collage ? (
    <View
      className="overflow-hidden rounded-[20px] bg-border"
      style={{ width: 320, maxWidth: "100%", alignSelf: "flex-end", gap: StyleSheet.hairlineWidth }}
    >
      {media.length === 3 ? (
        <View className="flex-row" style={{ gap: StyleSheet.hairlineWidth }}>
          <View className="min-w-0" style={{ flex: 3 }}>
            {media[0]!.content}
          </View>
          <View className="min-w-0" style={{ flex: 2, gap: StyleSheet.hairlineWidth }}>
            {media[1]!.content}
            {media[2]!.content}
          </View>
        </View>
      ) : (
        media
          .filter((_, index) => index % 2 === 0)
          .map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- delivery re-ids attachments; position is the stable identity
            <View key={index} className="flex-row" style={{ gap: StyleSheet.hairlineWidth }}>
              <View className="min-w-0 flex-1">{item.content}</View>
              {media[index * 2 + 1] ? (
                <View className="min-w-0 flex-1">{media[index * 2 + 1]!.content}</View>
              ) : null}
            </View>
          ))
      )}
      <View pointerEvents="none" className="absolute inset-0 rounded-[20px] border border-border" />
    </View>
  ) : (
    <View className="items-end gap-2">
      {media.map((item, index) => (
        <View
          // oxlint-disable-next-line react/no-array-index-key -- delivery re-ids attachments; a new key would remount the media
          key={index}
          className="overflow-hidden rounded-[20px]"
          style={{ width: item.image ? undefined : 320, maxWidth: "100%" }}
        >
          {item.content}
          <View
            pointerEvents="none"
            className="absolute inset-0 rounded-[20px] border border-border"
          />
        </View>
      ))}
    </View>
  );
}

function PendingMessageImage(props: {
  readonly attachment: QueuedThreadMessage["attachments"][number];
  readonly className: string;
  readonly maxWidth?: number;
  readonly height?: number;
  readonly handoff?: SentImageHandoff;
  readonly onImageLoad?: (image: SentImageHandoff) => void;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const withGallery = useFilePreviewGallery();
  const { attachment, handoff } = props;
  const fileBacked = isFileBackedComposerAttachment(attachment);
  const preview = useLocalAttachmentPreview(fileBacked ? attachment : null);
  // The composer already showed this image; reuse its pixels and shape instead of a blank box.
  const uri =
    handoff?.uri ?? (fileBacked ? preview.uri : (attachment.dataUrl ?? attachment.previewUri));
  return (
    <MessageImage
      key={attachment.id}
      source={uri == null ? undefined : { uri }}
      className={props.className}
      maxWidth={props.maxWidth}
      height={props.height}
      accessibilityLabel={gt("Open {name}", { name: attachment.name })}
      {...handoffProps(handoff)}
      onLoad={(size) => {
        if (uri) props.onImageLoad?.({ uri, aspectRatio: size.width / size.height });
      }}
      onPress={() => {
        const source = composerImageGallery([attachment])[0];
        if (source) props.onPressPreview(withGallery(source));
      }}
    />
  );
}

/**
 * A sent video from queueing through delivery. Every stage renders this one player under a
 * thumbnail key of message and position, so swapping the local file for the server copy keeps
 * the poster on screen instead of remounting to black and extracting a frame again.
 */
function UserMessageVideo(props: {
  readonly environmentId: EnvironmentId;
  readonly messageId: string;
  readonly index: number;
  readonly local: FileBackedComposerAttachment | null;
  readonly uploaded: ChatFileAttachment | null;
  readonly clubMenu?: ClubMessageMenuProps | undefined;
  readonly onPlaybackStart: () => void;
}) {
  const sourceIdentifier = useId();
  const extraMenuActions = useClubMessageExtraMenuActions(props.clubMenu);
  const preview = useLocalAttachmentPreview(props.local);
  const current: MediaVideoPreviewSource | null =
    props.local !== null && preview.uri !== null
      ? {
          type: "media",
          name: props.local.name,
          mimeType: props.local.mimeType,
          uri: preview.uri,
        }
      : props.uploaded !== null
        ? attachmentVideoPreviewSource(props.environmentId, props.uploaded, sourceIdentifier)
        : null;
  // Each copy of a message reopens its local file; keep the last source while the next one loads.
  const [shown, setShown] = useState(current);
  if (
    current !== null &&
    (shown === null || mediaVideoThumbnailKey(current) !== mediaVideoThumbnailKey(shown))
  ) {
    setShown(current);
  }
  const source = current ?? shown;
  if (source === null) {
    return (
      <View className="aspect-video items-center justify-center bg-black">
        {preview.error ? (
          <Text className="p-3 text-center text-xs text-white/70">{preview.error.message}</Text>
        ) : (
          <AppActivityIndicator />
        )}
      </View>
    );
  }
  return (
    <ThreadMarkdownVideo
      source={source}
      thumbnailKey={JSON.stringify(["user-message-video", props.messageId, props.index])}
      extraMenuActions={extraMenuActions}
      onPlaybackStart={props.onPlaybackStart}
      borderRadius={20}
    />
  );
}

/** A message's files as its bubble shows them; a guest's waiting message uses it too. */
function MessageAttachmentList(props: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly environmentId: EnvironmentId;
  readonly onPressPreview: (source: FilePreviewSource) => void;
  readonly onPlaybackStart: () => void;
}) {
  return props.attachments.map((attachment) =>
    isImageAttachment(attachment) ? (
      <MessageAttachmentImage
        key={attachment.id}
        environmentId={props.environmentId}
        attachmentId={attachment.id}
        name={attachment.name}
        mimeType={attachment.mimeType}
        className="mt-1.5 aspect-[1.3] w-full rounded-[18px] bg-subtle-strong"
        onPressPreview={props.onPressPreview}
      />
    ) : isFileAttachment(attachment) ? (
      <MessageAttachmentFile
        key={attachment.id}
        environmentId={props.environmentId}
        attachment={attachment}
        onPressPreview={props.onPressPreview}
        onPlaybackStart={props.onPlaybackStart}
      />
    ) : (
      <MessageAttachmentUnknown key={attachment.id} name={attachment.name} />
    ),
  );
}

function MessageAttachmentUnknown(props: { readonly name: string }) {
  return (
    <View className="flex-row items-center gap-2 py-1">
      <PierreEntryIcon path={props.name} kind="file" size={16} />
      <MiddleTruncateText
        value={props.name}
        kind="filename"
        className="min-w-0 flex-1 text-sm text-foreground"
      />
    </View>
  );
}

// LegendList only computes hook visibility when the list has a viewability config.
const THREAD_MEDIA_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 0 };

const ThreadFeedBackgroundContext = createContext<string | undefined>(undefined);

// The composer and overlays beside the feed keep UIKit from finding it on its own, so
// register it with the screen controller. Header minimization observes this scroll view.
function ThreadFeedScrollView(props: ComponentPropsWithRef<typeof Animated.ScrollView>) {
  const backgroundColor = use(ThreadFeedBackgroundContext);
  return (
    <NativeScrollViewMarker style={{ flex: 1 }}>
      <Animated.ScrollView
        {...props}
        className={cn(props.className, backgroundColor === undefined && "bg-screen")}
        style={backgroundColor === undefined ? props.style : [props.style, { backgroundColor }]}
      />
    </NativeScrollViewMarker>
  );
}

function ThreadMediaVisibility(props: {
  readonly rowId: string;
  readonly setRetainedRowId: Dispatch<SetStateAction<string | null>>;
  readonly children: ReactNode;
}) {
  const { rowId, setRetainedRowId } = props;
  const [visible, setVisible] = useState(false);
  useViewabilityAmount<ThreadFeedEntry>(
    useCallback((token) => setVisible(token.sizeVisible > 0), []),
  );
  const retain = useCallback(
    (retained: boolean) =>
      setRetainedRowId((current) => (retained ? rowId : current === rowId ? null : current)),
    [rowId, setRetainedRowId],
  );
  return (
    <ThreadMediaRetainContext value={retain}>
      <ThreadMediaVisibleContext value={visible}>{props.children}</ThreadMediaVisibleContext>
    </ThreadMediaRetainContext>
  );
}

function useMarkdownStyles(clubConversation = false): MarkdownStyleSets {
  const { appearance } = useAppearancePreferences();
  const clubPalette = useClubMobilePalette();
  const nativeMarkdownTypography = resolveNativeMarkdownTypography(
    clubConversation ? CLUB_MARKDOWN_FONT_SIZE : appearance.baseFontSize,
  );
  const theme = useUniwindTheme();
  const markdownBodyColor = clubConversation ? clubPalette.body : theme["--color-md-body"];
  const markdownStrongColor = clubConversation ? clubPalette.ink : theme["--color-md-strong"];
  const markdownLinkColor = clubConversation ? clubPalette.statusRunning : theme["--color-md-link"];
  const markdownBlockquoteBorder = clubConversation
    ? clubPalette.muted
    : theme["--color-md-blockquote-border"];
  const markdownCodeBg = clubConversation ? clubPalette.surfaceRaised : theme["--color-md-code-bg"];
  const markdownCodeText = clubConversation ? clubPalette.ink : theme["--color-md-code-text"];
  const markdownInlineCodeText = clubConversation
    ? clubPalette.ink
    : theme["--color-foreground-secondary"];
  const markdownHrColor = clubConversation ? clubPalette.hair : theme["--color-md-hr"];
  // Native chip drawing parses opaque hex only, and this role is translucent.
  const contextChipBorderColor = flattenThemeColor(
    theme["--color-border"],
    theme["--color-user-bubble"],
  );
  const markdownUserBodyColor = clubConversation
    ? clubPalette.ink
    : theme["--color-user-bubble-foreground"];
  const markdownUserCodeBg = clubConversation
    ? clubPalette.surface
    : theme["--color-md-user-code-bg"];
  const markdownUserCodeText = clubConversation
    ? clubPalette.ink
    : theme["--color-md-user-code-text"];
  const markdownUserInlineCodeText = clubConversation
    ? clubPalette.body
    : theme["--color-user-bubble-foreground-muted"];
  const markdownUserFenceBg = clubConversation
    ? clubPalette.surface
    : theme["--color-md-user-fence-bg"];
  const regularFontFamily = FONT_FAMILIES.regular;
  const boldFontFamily = FONT_FAMILIES.bold;
  const resolvedHeadingFontSizes = clubConversation
    ? CLUB_MARKDOWN_HEADING_FONT_SIZES
    : nativeMarkdownTypography.headingFontSizes;
  const resolvedLineHeight = clubConversation
    ? CLUB_MARKDOWN_LINE_HEIGHT
    : nativeMarkdownTypography.lineHeight;

  return {
    user: {
      nativeTextStyle: {
        color: markdownUserBodyColor,
        strongColor: markdownUserBodyColor,
        mutedColor: markdownUserBodyColor,
        linkColor: themeColorWithContrast(markdownLinkColor, theme["--color-user-bubble"]),
        inlineCodeColor: markdownUserInlineCodeText,
        codeColor: markdownUserCodeText,
        codeBackgroundColor: markdownUserCodeBg,
        codeBlockBackgroundColor: markdownUserFenceBg,
        fileTextColor: markdownUserBodyColor,
        quoteMarkerColor: markdownUserBodyColor,
        dividerColor: markdownUserBodyColor,
        contextChipBorderColor,
        fontSize: nativeMarkdownTypography.fontSize,
        lineHeight: resolvedLineHeight,
        headingFontSizes: resolvedHeadingFontSizes,
        fontFamily: regularFontFamily,
        headingFontFamily: boldFontFamily,
        boldFontFamily,
      },
    },
    assistant: {
      nativeTextStyle: {
        color: markdownBodyColor,
        strongColor: markdownStrongColor,
        mutedColor: markdownBodyColor,
        linkColor: markdownLinkColor,
        inlineCodeColor: markdownInlineCodeText,
        codeColor: markdownCodeText,
        codeBackgroundColor: markdownCodeBg,
        codeBlockBackgroundColor: markdownCodeBg,
        fileTextColor: markdownCodeText,
        quoteMarkerColor: markdownBlockquoteBorder,
        dividerColor: markdownHrColor,
        contextChipBorderColor,
        fontSize: nativeMarkdownTypography.fontSize,
        lineHeight: resolvedLineHeight,
        headingFontSizes: resolvedHeadingFontSizes,
        fontFamily: regularFontFamily,
        headingFontFamily: boldFontFamily,
        boldFontFamily,
      },
    },
  };
}

/** Messages from other agents fold to one line so the user's own messages stay easy to find. */
function AgentMessageFoldHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly senderThreadId?: ThreadId;
  /** A linked environment's sender title, for when this client cannot reach it. */
  readonly senderTitle?: string;
  readonly summary: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly iconSubtleColor: ColorValue;
}) {
  const senderShell = useQuietThreadShell(
    props.senderThreadId ? scopeThreadRef(props.environmentId, props.senderThreadId) : null,
  );
  const gt = useGT();
  const label = senderShell?.title.trim() || props.senderTitle?.trim() || gt("Agent");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt("{label}: {summary}", { label, summary: props.summary })}
      accessibilityHint={
        props.expanded
          ? gt("Double tap to hide the message.")
          : gt("Double tap to show the message.")
      }
      accessibilityState={{ expanded: props.expanded }}
      hitSlop={4}
      className="min-h-10 flex-row items-center gap-1.5 px-3.5 py-2"
      onPress={() => {
        void Haptics.selectionAsync();
        props.onToggle();
      }}
    >
      <SymbolView
        name="bubble.left.and.bubble.right"
        size={14}
        weight="medium"
        tintColorClassName="accent-user-bubble-foreground-muted"
        type="monochrome"
      />
      <Text
        numberOfLines={1}
        className="max-w-[50%] shrink-0 font-t3-medium text-sm text-user-bubble-foreground-muted"
      >
        {label}
      </Text>
      <Text numberOfLines={1} className="min-w-0 shrink text-sm text-user-bubble-foreground">
        {props.summary}
      </Text>
      <ThreadDisclosureChevron
        expanded={props.expanded}
        collapsedDirection="down"
        size={11}
        tintColor={props.iconSubtleColor}
      />
    </Pressable>
  );
}

function OpenSenderThreadButton(props: {
  readonly environmentId: EnvironmentId;
  readonly senderThreadId: ThreadId;
  /** In a linked environment, shown only when this client is connected to it. */
  readonly linked?: boolean;
}) {
  const openLinkedThread = useOpenLinkedThread();
  const linkedEnvironment = useEnvironmentPresentation(props.linked ? props.environmentId : null);
  if (props.linked && linkedEnvironment.presentation === null) return null;
  return (
    <Pressable
      accessibilityRole="link"
      hitSlop={6}
      onPress={() =>
        openLinkedThread({
          environmentId: String(props.environmentId),
          threadId: String(props.senderThreadId),
        })
      }
    >
      <Text className="font-t3-medium text-xs text-foreground-secondary">
        <T>Open thread</T>
      </Text>
    </Pressable>
  );
}

/** Automation prompts are long, repeated runbooks; a folded bubble keeps them out of the way. */
function ThreadAutomationMessageRow(props: {
  readonly environmentId: EnvironmentId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  readonly timestampLabel: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly bubbleColor: ColorValue;
  readonly bubbleMaxWidth: number | "85%";
  readonly contentMaxWidth: number;
  readonly iconSubtleColor: ColorValue;
  readonly markdownStyles: MarkdownStyleSet;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly renderImage: MarkdownImageRenderer;
  readonly onCancelPendingWorkRowCopy: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const tasks = useEnvironmentQuery(
    props.scheduledTaskId
      ? serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const taskTitle = tasks.data?.tasks.find((task) => task.id === props.scheduledTaskId)?.title;
  const summary = taskTitle ?? props.text.trim().split(/\r?\n/, 1)[0] ?? "";

  return (
    <View className="mb-2 items-end">
      <View
        className="min-w-0 rounded-[20px]"
        style={{
          backgroundColor: props.bubbleColor,
          maxWidth: props.bubbleMaxWidth,
          ...(props.expanded ? { width: props.bubbleMaxWidth } : null),
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Automation: {summary}", { summary })}
          accessibilityHint={
            props.expanded
              ? gt("Double tap to hide the prompt.")
              : gt("Double tap to show the prompt.")
          }
          accessibilityState={{ expanded: props.expanded }}
          hitSlop={4}
          className="min-h-10 flex-row items-center gap-1.5 px-3.5 py-2"
          onPress={() => {
            void Haptics.selectionAsync();
            props.onToggle();
          }}
        >
          <SymbolView
            name="calendar.badge.clock"
            size={14}
            weight="medium"
            tintColorClassName="accent-user-bubble-foreground-muted"
            type="monochrome"
          />
          <Text className="font-t3-medium text-sm text-user-bubble-foreground-muted">
            <T>Automation</T>
          </Text>
          <Text numberOfLines={1} className="min-w-0 shrink text-sm text-user-bubble-foreground">
            {summary}
          </Text>
          <ThreadDisclosureChevron
            expanded={props.expanded}
            collapsedDirection="down"
            size={11}
            tintColor={props.iconSubtleColor}
          />
        </Pressable>
        {props.expanded ? (
          <View className="px-3.5 pb-2.5">
            <MarkdownImageAvailableWidthContext value={props.contentMaxWidth}>
              <UserMessageContent
                text={props.text}
                environmentId={props.environmentId}
                context={props.context}
                markdownStyles={props.markdownStyles}
                reviewCommentColors={props.reviewCommentColors}
                skills={props.skills}
                linkHandlers={props.linkHandlers}
                renderImage={props.renderImage}
                onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
              />
            </MarkdownImageAvailableWidthContext>
          </View>
        ) : null}
      </View>
      {props.expanded ? (
        <View className="mt-1 flex-row items-center justify-end gap-2 pr-0.5">
          {props.scheduledTaskId ? (
            <Pressable
              accessibilityRole="link"
              hitSlop={6}
              onPress={() => openSettings(navigation, "SettingsScheduledTasks")}
            >
              <Text className="font-t3-medium text-xs text-foreground-secondary">
                <T>Open automation</T>
              </Text>
            </Pressable>
          ) : null}
          <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
            {props.timestampLabel}
          </Text>
          <UserMessageCopyButton
            text={props.text}
            onBeforeCopy={props.onCancelPendingWorkRowCopy}
            onCopy={undefined}
            tintColor={props.iconSubtleColor}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Leads with why T3 Code compacted, when it did so without being asked. */
function compactionLabel(
  label: string,
  title: string | undefined,
  item: OrchestrationV2ProjectedTurnItem["item"],
  m: ReturnType<typeof useMessages>,
) {
  const compacted =
    item.type === "compaction" &&
    item.status !== "failed" &&
    item.status !== "cancelled" &&
    item.status !== "interrupted" &&
    !isOrchestrationV2WorkActive(item.status);
  const tokens = compacted ? contextCompactionTokenCounts(item) : null;
  const text =
    title === undefined || !compacted
      ? label
      : tokens
        ? m(msg("{title} {before} → {after} tokens", { title, ...tokens }))
        : title;
  // Non-breaking spaces keep "549K → 16.8K tokens" on one line when the label wraps.
  return text.replace(/ (→|tokens)/g, "\u00A0$1").replace(/→ /g, "→\u00A0");
}

function RunFoldWorking(props: {
  environmentId: EnvironmentId;
  startedAt: string;
  rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  clubPresentation?: {
    readonly palette: ClubMobilePalette;
    readonly author?: ClubAuthorIdentity | undefined;
    readonly trailing?: ReactNode;
  };
}) {
  const nowMs = toServerClock(props.environmentId, useVisibleSecondClock(true));
  const seconds = Math.floor((nowMs - Date.parse(props.startedAt)) / 1_000);
  const gt = useGT();
  const messages = useMessages();
  const label = gt("Working for {duration}", {
    duration:
      seconds > 0 ? formatDuration(seconds * 1_000, messages) : gt("{seconds}s", { seconds: 0 }),
  });
  if (props.clubPresentation) {
    return (
      <ClubRunTimingRow
        environmentId={props.environmentId}
        palette={props.clubPresentation.palette}
        author={props.clubPresentation.author}
        label={label}
        running
        trailing={props.clubPresentation.trailing}
      />
    );
  }
  return (
    <View
      className="min-h-11 min-w-0 flex-1 flex-row items-center"
      style={{ minHeight: Math.max(TURN_FOLD_HEIGHT - 3.5, props.rowSizing.estimatedRowHeight) }}
    >
      <Text
        key={props.rowSizing.textSizeKey}
        numberOfLines={1}
        className="shrink font-t3-medium text-sm tabular-nums text-foreground-muted"
      >
        {label}
      </Text>
    </View>
  );
}

function useDeferredWorkLoading(
  entry: { expanded: boolean; deferredWorkItemIds?: ReadonlyArray<string> },
  environmentId: EnvironmentId,
  threadId: ThreadId,
  onToggle: () => void,
) {
  const gt = useGT();
  const loadWork = useAtomCommand(threadEnvironment.loadEarlierHistory, { reportFailure: false });
  const anchorsKey = entry.deferredWorkItemIds?.join("\n") ?? "";
  const [failed, setFailed] = useState(false);
  const load = () => {
    if (!anchorsKey) return;
    void Promise.all(
      anchorsKey
        .split("\n")
        .map((workAnchorId) => loadWork({ environmentId, input: { threadId, workAnchorId } })),
    ).then((results) =>
      setFailed(
        results.some((result) => result._tag === "Failure" || result.value._tag === "error"),
      ),
    );
  };
  const loadOnExpand = useEffectEvent(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restored expanded folds load their deferred server history on mount.
  useEffect(() => {
    if (entry.expanded && anchorsKey && environmentId && threadId) loadOnExpand();
  }, [entry.expanded, anchorsKey, environmentId, threadId]);
  const error = anchorsKey && failed ? gt("Couldn't load work. Tap to retry.") : null;
  const loading = anchorsKey !== "" && entry.expanded && !failed;
  const toggle = () => {
    setFailed(false);
    if (error && entry.expanded) load();
    else onToggle();
  };

  return { loading, error, toggle };
}

function DeferredWorkSkeleton(props: {
  readonly surfaceColor?: string | undefined;
  readonly insideCard?: boolean | undefined;
}) {
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className={props.surfaceColor === undefined ? "gap-2 px-1 pb-2" : undefined}
      style={
        props.surfaceColor === undefined
          ? undefined
          : {
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              ...(props.insideCard
                ? {}
                : { marginBottom: 6, borderRadius: 9, borderCurve: "continuous" as const }),
              backgroundColor: props.surfaceColor,
            }
      }
    >
      {(["40%", "60%", "33%"] as const).map((width) => (
        <View key={width} className="flex-row items-center gap-2">
          <View className="size-3 rounded bg-subtle-strong" />
          <View className="h-2.5 rounded-full bg-subtle-strong" style={{ width }} />
        </View>
      ))}
    </View>
  );
}

function RunFoldButton({
  entry,
  environmentId,
  threadId,
  onToggle,
  rowSizing,
  iconColor,
  clubPresentation,
}: {
  entry: Extract<ThreadFeedEntry, { type: "run-fold" }>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onToggle: (runId: RunId) => void;
  rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  iconColor: ColorValue;
  clubPresentation?: {
    readonly palette: ClubMobilePalette;
    readonly author?: ClubAuthorIdentity | undefined;
    readonly trailing?: ReactNode;
  };
}) {
  const gt = useGT();
  const { loading, error, toggle } = useDeferredWorkLoading(entry, environmentId, threadId, () =>
    onToggle(entry.runId),
  );

  if (clubPresentation) {
    const clubLabel = error
      ? gt("{label} · Couldn't load, tap to retry", { label: sanitizeClubWorkLabel(entry.label) })
      : sanitizeClubWorkLabel(entry.label);
    return (
      <ClubRunTimingRow
        environmentId={environmentId}
        palette={clubPresentation.palette}
        author={clubPresentation.author}
        label={clubLabel}
        expanded={entry.expanded}
        busy={loading}
        failed={Boolean(error)}
        trailing={clubPresentation.trailing}
        onPress={toggle}
      >
        {loading ? <DeferredWorkSkeleton surfaceColor={clubPresentation.palette.surface} /> : null}
      </ClubRunTimingRow>
    );
  }

  return (
    <View className="min-w-0 flex-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: entry.expanded, busy: loading }}
        onPress={toggle}
        hitSlop={4}
        className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2"
        style={{ minHeight: Math.max(TURN_FOLD_HEIGHT - 3.5, rowSizing.estimatedRowHeight) }}
      >
        <Text
          key={rowSizing.textSizeKey}
          numberOfLines={1}
          className="shrink font-t3-medium text-sm tabular-nums text-foreground-muted"
        >
          {entry.label}
          {error ? ` · ${error}` : ""}
        </Text>
        <ThreadDisclosureChevron
          expanded={entry.expanded}
          collapsedDirection="right"
          size={15}
          tintColor={iconColor}
        />
      </Pressable>
      {loading ? <DeferredWorkSkeleton /> : null}
    </View>
  );
}

function WorkToggleRow({
  entry,
  environmentId,
  threadId,
  rowSizing,
  iconSubtleColor,
  themeAppearance,
  onToggle,
  onOpenTurnDiff,
  clubPresentation,
}: {
  entry: Extract<ThreadFeedEntry, { type: "work-toggle" }>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  iconSubtleColor: ColorValue;
  themeAppearance: "light" | "dark";
  onToggle: () => void;
  onOpenTurnDiff: (checkpoint: ThreadCheckpointSummary) => void;
  clubPresentation?: {
    readonly palette: ClubMobilePalette;
    readonly author?: ClubAuthorIdentity | undefined;
  };
}) {
  const gt = useGT();
  const retrySuffix = useRetryCountdownSuffix(environmentId, entry.activeRetry ?? null);
  const { loading, error, toggle } = useDeferredWorkLoading(
    entry,
    environmentId,
    threadId,
    onToggle,
  );

  if (clubPresentation) {
    const baseClubLabel = entry.thought
      ? `${entry.thought} · ${sanitizeClubWorkLabel(entry.summary)}`
      : sanitizeClubWorkLabel(entry.summary) || entry.summary;
    const clubLabel = `${baseClubLabel}${retrySuffix}`;
    return (
      <View style={{ width: "100%" }}>
        <ClubProcessBar
          environmentId={environmentId}
          palette={clubPresentation.palette}
          author={clubPresentation.author}
          label={
            error ? gt("{label} · Couldn't load, tap to retry", { label: clubLabel }) : clubLabel
          }
          running={entry.shimmer || entry.live}
          busy={loading}
          failed={entry.hasFailure || Boolean(error)}
          expanded={entry.expanded}
          onPress={toggle}
        >
          {loading ? (
            <DeferredWorkSkeleton surfaceColor={clubPresentation.palette.surface} insideCard />
          ) : null}
        </ClubProcessBar>
        {entry.checkpointSummary ? (
          <View style={{ width: "100%", marginBottom: 6 }}>
            <TurnDiffStat
              checkpoint={entry.checkpointSummary}
              clubPalette={clubPresentation.palette}
              onOpenTurnDiff={onOpenTurnDiff}
            />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <ThreadWorkGroupToggle
      environmentId={environmentId}
      rowSizing={rowSizing}
      expanded={entry.expanded}
      busy={loading}
      error={error}
      hiddenCount={entry.hiddenCount}
      iconSubtleColor={iconSubtleColor}
      summary={`${entry.summary}${retrySuffix}`}
      summaryKind={entry.summaryKind}
      themeAppearance={themeAppearance}
      toolSurface={entry.toolSurface}
      toolIcon={entry.toolIcon}
      summaryToolIcon={entry.summaryToolIcon}
      hasFailure={entry.hasFailure}
      shimmer={entry.shimmer}
      thought={entry.thought}
      trailing={
        entry.checkpointSummary ? (
          <TurnDiffStat checkpoint={entry.checkpointSummary} onOpenTurnDiff={onOpenTurnDiff} />
        ) : null
      }
      onToggle={toggle}
    >
      {loading ? <DeferredWorkSkeleton /> : null}
    </ThreadWorkGroupToggle>
  );
}

function clubPublicAssistantSource(entry: ThreadFeedRow | undefined) {
  const item = entry?.type === "message" ? entry.message.projectedItem?.item : undefined;
  return item?.type === "assistant_message" ? item.clubSource : undefined;
}

function ClubPublicReplyFromSource(props: {
  readonly environmentId: EnvironmentId;
  readonly source: NonNullable<ReturnType<typeof clubPublicAssistantSource>>;
  readonly renderReply: (text: string) => ReactNode;
  readonly fallbackText: string;
}) {
  const text = useAtomValue(
    environmentThreadDetails.assistantMessageTextAtom(
      scopeThreadRef(props.environmentId, props.source.threadId),
      props.source.itemId,
    ),
  );
  return props.renderReply(text ?? props.fallbackText);
}

/** 行级订阅流式正文，避免每个增量分片重跑整条消息列表。 */
function StreamingAssistantReply(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: string;
  readonly fallbackText: string;
  readonly renderReply: (text: string) => ReactNode;
}) {
  const text = useAtomValue(
    environmentThreadDetails.assistantMessageTextAtom(
      scopeThreadRef(props.environmentId, props.threadId),
      props.itemId,
    ),
  );
  return props.renderReply(text ?? props.fallbackText);
}

function ViewedImagesStrip(props: {
  readonly entryId: string;
  readonly paths: ReadonlyArray<string>;
  readonly contentWidth: number | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null | undefined;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const [unavailable, setUnavailable] = useState<{
    readonly entryId: string;
    readonly paths: ReadonlySet<string>;
  }>(() => ({ entryId: props.entryId, paths: new Set() }));
  const unavailablePaths = unavailable.entryId === props.entryId ? unavailable.paths : null;
  const setPathAvailability = (path: string, available: boolean) => {
    setUnavailable((current) => {
      const base = current.entryId === props.entryId ? current.paths : new Set<string>();
      const isCurrentlyUnavailable = base.has(path);
      if (available ? !isCurrentlyUnavailable : isCurrentlyUnavailable) return current;
      const next = new Set(base);
      if (available) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return { entryId: props.entryId, paths: next };
    });
  };
  const resolvedItems = props.paths.flatMap((path) => {
    const viewedImage = resolveViewedImageAsset(path, {
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
    });
    if (!viewedImage) return [];
    const media = resolveMarkdownMediaPreview(path, {
      environmentId: props.environmentId,
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
      imageEmbed: true,
    });
    const actionsSource = media?.source.actionsSource;
    return [
      {
        path,
        viewedImage,
        actionsSource:
          actionsSource && "resource" in actionsSource
            ? { ...actionsSource, resource: viewedImage.resource }
            : undefined,
      },
    ];
  });
  if (resolvedItems.length === 0) return null;
  const visibleCount = resolvedItems.reduce(
    (count, { path }) => (unavailablePaths?.has(path) ? count : count + 1),
    0,
  );
  const thumbnailWidth = visibleCount === 1 ? Math.min(220, props.contentWidth ?? 220) : 132;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={visibleCount === 0 ? { display: "none" } : undefined}
      contentContainerStyle={
        visibleCount === 0 ? undefined : { gap: VIEWED_IMAGE_GAP, paddingBottom: 8 }
      }
    >
      {resolvedItems.map(({ path, viewedImage, actionsSource }) => {
        const isUnavailable = unavailablePaths?.has(path) ?? false;
        return (
          <View key={path} style={isUnavailable ? { display: "none" } : { width: thumbnailWidth }}>
            <ThreadMarkdownImage
              environmentId={props.environmentId}
              resource={viewedImage.resource}
              alt={viewedImage.alt}
              srcFragment={viewedImage.srcFragment}
              actionsSource={actionsSource}
              hideOnError
              onAvailabilityChange={(available) => setPathAvailability(path, available)}
              onPressPreview={props.onPressPreview}
            />
          </View>
        );
      })}
    </ScrollView>
  );
}

function renderFeedEntry(
  info: { item: ThreadFeedRow; index: number },
  props: Pick<
    ThreadFeedProps,
    | "environmentId"
    | "onUseArtifactTemplate"
    | "onCiteAssistantText"
    | "skills"
    | "dispatchingMessageId"
    | "pendingDeliveryLabel"
    | "onEditPendingMessage"
    | "threadId"
    | "workspaceRoot"
    | "clubConversation"
    | "clubThread"
    | "onQuoteResponse"
    | "onAnswerClubConfirmRequest"
    | "onAnswerClubLearnRequest"
    | "onOpenClubThread"
    | "worktreeSetup"
  > & {
    /** The fold row of the turn the worktree setup handed off to. */
    readonly setupFoldRowId: string | null;
    readonly setupDetailsOpen: boolean;
    readonly onOpenSetupDetails: () => void;
    readonly pendingFoldMessageId: string | null;
    readonly formatMessageTime: (input: string) => string;
    readonly copiedRowId: string | null;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly workRowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
    readonly workGroupScrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
    readonly terminalAssistantMessageIds: ReadonlySet<string>;
    readonly unsettledTurnId: RunId | null;
    readonly compactionLabelsByEntryId: ReadonlyMap<string, { title: string; compacting: string }>;
    readonly failedRunIds: ReadonlySet<RunId>;
    readonly onCancelPendingWorkRowCopy: () => void;
    readonly onCopyWorkRow: (request: WorkRowCopyRequest) => void;
    readonly onToggleWorkGroup: (groupId: string, anchorKey?: string) => void;
    readonly onToggleWorkRow: (
      rowId: string,
      anchorKey?: string,
      groupId?: string,
      defaultExpanded?: boolean,
    ) => void;
    readonly onToggleUserMessage: (rowId: string, anchorKey: string) => void;
    readonly onToggleTurnFold: (runId: RunId) => void;
    readonly onOpenTurnDiff: (checkpoint: ThreadCheckpointSummary) => void;
    readonly onPressPreview: (source: FilePreviewSource) => void;
    readonly onPlaybackStart: () => void;
    readonly markdownLinkHandlers: MarkdownLinkHandlers;
    readonly renderMarkdownImage: MarkdownImageRenderer;
    readonly renderViewedImage: MarkdownImageRenderer;
    readonly renderReasoning: (text: string) => ReactNode;
    readonly iconSubtleColor: string | import("react-native").ColorValue;
    readonly replyActionSize: { readonly button: number; readonly icon: number };
    readonly screenColor: string;
    readonly userBubbleColor: string | import("react-native").ColorValue;
    readonly markdownStyles: MarkdownStyleSets;
    readonly reviewCommentColors: ReviewCommentColors;
    readonly reviewCommentBubbleWidth: number | undefined;
    readonly themeAppearance: "light" | "dark";
    readonly duoColumns: boolean;
    readonly userBubbleMaxWidth: number | undefined;
    readonly markdownContentWidth: number;
    readonly contentWidth: number | null;
    readonly threadTitle: string;
    readonly workflowOpening: WorkflowOpening | null;
    readonly userMessageGrouping: GroupedThreadFeedRow["userMessageGrouping"];
    readonly clubPalette: ClubMobilePalette;
    readonly onSelectClubMessageText: (text: string) => void;
    readonly clubAssistantStartsGroup: boolean;
    readonly clubAssistantContinuesGroup: boolean;
    readonly clubAssistantBubbleGroupedWithPrevious: boolean;
    readonly clubProcessStartsAuthor: boolean;
    readonly clubReplyText?: string;
    readonly clubAssistantAgentId?: string | undefined;
    readonly clubAssistantAgent?: Pick<ClubAgent, "name" | "avatarUrl"> | undefined;
    readonly clubAgents?: Readonly<Record<string, ClubAgent>> | undefined;
    readonly clubSelfName?: string | undefined;
    readonly hubRoomSnapshot: ReturnType<typeof useClubHubRoomSnapshot>;
    /** 开启「显示我的头像」时才有值。 */
    readonly clubOwnAvatar?:
      | { readonly id: string; readonly name: string; readonly avatarUrl: string | null }
      | undefined;
    readonly isActiveRun?: boolean | undefined;
    readonly followedByCreatedThreadSummary?: boolean;
    readonly m: ReturnType<typeof useMessages>;
  },
) {
  const entry = info.item;
  const { markdownStyles, iconSubtleColor, userBubbleColor, m } = props;
  const userBubbleWidth = props.duoColumns ? "85%" : (props.userBubbleMaxWidth ?? "85%");
  const userMarkdownWidth =
    props.userBubbleMaxWidth === undefined
      ? 0
      : props.userBubbleMaxWidth - USER_BUBBLE_HORIZONTAL_PADDING * 2;
  const clubAuthorIdentity: ClubAuthorIdentity = {
    id: props.clubAssistantAgentId ?? "agent",
    name: props.clubAssistantAgent?.name ?? "Agent",
    avatarUrl: props.clubAssistantAgent?.avatarUrl,
  };
  const clubProcessAuthor = props.clubProcessStartsAuthor ? clubAuthorIdentity : undefined;

  if (entry.type === "guest-pending") {
    return (
      <ThreadGuestPendingMessage
        threadRef={scopeThreadRef(props.environmentId, props.threadId)}
        guestName={entry.guestName}
        message={entry.message}
        bubbleMaxWidth={userBubbleWidth}
        renderAttachments={(attachments) => (
          <MessageAttachmentList
            attachments={attachments}
            environmentId={props.environmentId}
            onPressPreview={props.onPressPreview}
            onPlaybackStart={props.onPlaybackStart}
          />
        )}
      />
    );
  }

  if (entry.type === "pending-fold") {
    if (props.clubConversation) {
      return (
        <ClubRunTimingRow
          environmentId={props.environmentId}
          palette={props.clubPalette}
          author={clubProcessAuthor}
          label={m(msg("Waiting to start…"))}
          running
        />
      );
    }
    return (
      <View className="mb-1 flex-row items-center border-b border-border-subtle px-2">
        <View
          className="min-h-11 min-w-0 flex-1 flex-row items-center"
          style={{
            minHeight: Math.max(TURN_FOLD_HEIGHT - 3.5, props.workRowSizing.estimatedRowHeight),
          }}
        >
          <Text
            key={props.workRowSizing.textSizeKey}
            numberOfLines={1}
            className="shrink font-t3-medium text-sm text-foreground-muted"
          >
            {m(msg("Pending", { $context: "message not yet sent" }))}
          </Text>
        </View>
      </View>
    );
  }

  if (entry.type === "run-fold") {
    const hasSetupChip = Boolean(props.worktreeSetup && entry.id === props.setupFoldRowId);
    const hasCheckpoint = Boolean(entry.checkpointSummary);
    const foldTrailing =
      hasSetupChip || hasCheckpoint ? (
        <>
          {props.worktreeSetup && entry.id === props.setupFoldRowId ? (
            <WorktreeSetupFoldChip
              {...props.worktreeSetup}
              detailsOpen={props.setupDetailsOpen}
              onOpenDetails={props.onOpenSetupDetails}
            />
          ) : null}
          {entry.checkpointSummary ? (
            <TurnDiffStat
              checkpoint={entry.checkpointSummary}
              clubPalette={props.clubConversation ? props.clubPalette : undefined}
              onOpenTurnDiff={props.onOpenTurnDiff}
            />
          ) : null}
        </>
      ) : undefined;
    if (props.clubConversation) {
      const clubPresentation = {
        palette: props.clubPalette,
        author: clubProcessAuthor,
        trailing: foldTrailing,
      };
      return entry.workingSince ? (
        <RunFoldWorking
          environmentId={props.environmentId}
          startedAt={entry.workingSince}
          rowSizing={props.workRowSizing}
          clubPresentation={clubPresentation}
        />
      ) : (
        <RunFoldButton
          key={entry.id}
          entry={entry}
          environmentId={props.environmentId}
          threadId={props.threadId}
          onToggle={props.onToggleTurnFold}
          rowSizing={props.workRowSizing}
          iconColor={iconSubtleColor}
          clubPresentation={clubPresentation}
        />
      );
    }
    return (
      <View className="mb-1 flex-row items-center border-b border-border-subtle px-2">
        {entry.workingSince ? (
          <RunFoldWorking
            environmentId={props.environmentId}
            startedAt={entry.workingSince}
            rowSizing={props.workRowSizing}
          />
        ) : (
          <RunFoldButton
            key={entry.id}
            entry={entry}
            environmentId={props.environmentId}
            threadId={props.threadId}
            onToggle={props.onToggleTurnFold}
            rowSizing={props.workRowSizing}
            iconColor={iconSubtleColor}
          />
        )}
        {foldTrailing}
      </View>
    );
  }

  if (entry.type === "thinking") {
    if (props.clubThread) {
      return (
        <ClubProcessBar
          environmentId={props.environmentId}
          palette={props.clubPalette}
          author={clubProcessAuthor}
          label={entry.providerStartingLabel ?? entry.label ?? m(msg("Thinking…"))}
          running
        />
      );
    }
    return (
      <ThreadThinkingRow
        rowSizing={props.workRowSizing}
        iconSubtleColor={iconSubtleColor}
        label={entry.label}
        providerStartingLabel={entry.providerStartingLabel}
      />
    );
  }

  if (entry.type === "html-render") {
    return (
      <ThreadHtmlRender
        key={`${scopedThreadKey(props.environmentId, props.threadId)}:${entry.render.attachmentId}`}
        environmentId={props.environmentId}
        threadId={props.threadId}
        render={entry.render}
        frameWidth={props.contentWidth ?? 0}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (entry.type === "sent-message") {
    return (
      <View className="mb-1 px-1">
        <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
          <AssistantMarkdownContent
            markdown={entry.text}
            environmentId={props.environmentId}
            markdownStyles={markdownStyles.assistant}
            linkHandlers={props.markdownLinkHandlers}
            onUseArtifactTemplate={props.onUseArtifactTemplate}
            renderImage={props.renderMarkdownImage}
            skills={props.skills}
          />
        </MarkdownImageAvailableWidthContext>
      </View>
    );
  }

  if (entry.type === "viewed-images") {
    return (
      <ViewedImagesStrip
        entryId={entry.id}
        paths={entry.paths}
        contentWidth={props.contentWidth}
        environmentId={props.environmentId}
        threadId={props.threadId}
        workspaceRoot={props.workspaceRoot}
        onPressPreview={props.onPressPreview}
      />
    );
  }

  if (entry.type === "mcp-app") {
    return (
      <ThreadMcpApp
        key={entry.app.attachmentId}
        environmentId={props.environmentId}
        threadId={entry.sourceThreadId}
        conversationThreadId={props.threadId}
        itemId={entry.itemId}
        revision={entry.revision}
        app={entry.app}
        width={props.contentWidth ?? 0}
      />
    );
  }

  if (entry.type === "work-toggle") {
    return (
      <WorkToggleRow
        entry={entry}
        environmentId={props.environmentId}
        threadId={props.threadId}
        rowSizing={props.workRowSizing}
        iconSubtleColor={iconSubtleColor}
        themeAppearance={props.themeAppearance}
        onToggle={() => props.onToggleWorkGroup(entry.groupId, entry.id)}
        onOpenTurnDiff={props.onOpenTurnDiff}
        {...(props.clubThread
          ? { clubPresentation: { palette: props.clubPalette, author: clubProcessAuthor } }
          : {})}
      />
    );
  }

  if (entry.type === "activity-group" && isContextHandoffActivityGroup(entry)) {
    return (
      <ThreadHandoffRow
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
        surfaceColor={props.screenColor}
      />
    );
  }

  if (entry.type === "activity-group" && isSecretRequestActivityGroup(entry)) {
    return (
      <SecretRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (entry.type === "activity-group" && isClubConfirmRequestActivityGroup(entry)) {
    return (
      <ClubConfirmRequestCard
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
        onAnswer={props.onAnswerClubConfirmRequest}
        onOpenThread={props.onOpenClubThread}
      />
    );
  }

  if (entry.type === "activity-group" && isLearnRequestActivityGroup(entry)) {
    return (
      <ClubLearnRequestCard
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
        onAnswer={props.onAnswerClubLearnRequest}
      />
    );
  }

  if (entry.type === "activity-group" && isLinkRequestActivityGroup(entry)) {
    return (
      <LinkRequestCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (entry.type === "activity-group" && isCreatedThreadActivityGroup(entry)) {
    return (
      <CreatedThreadCard
        environmentId={props.environmentId}
        projectedItem={entry.activities[0]!.projectedItem}
        resourceSummary={entry.resourceSummary}
        clubConversation={props.clubConversation}
        iconColor={iconSubtleColor}
      />
    );
  }

  if (entry.type === "activity-group" && isContextCompactionActivityGroup(entry)) {
    const label = entry.activities[0]!.summary;
    const item = entry.activities[0]!.projectedItem.item;
    const active =
      props.unsettledTurnId !== null &&
      entry.runId === props.unsettledTurnId &&
      item.status === "running";
    const labels = props.compactionLabelsByEntryId.get(entry.id);
    const failure =
      item.type === "compaction" && item.status === "failed" ? item.summary?.trim() : undefined;
    return (
      <ThreadContextDivider
        label={
          failure
            ? `${label} · ${failure}`
            : active && labels
              ? labels.compacting
              : compactionLabel(label, labels?.title, item, m)
        }
        icon={
          item.status === "failed" ? "exclamationmark.circle" : "arrow.down.right.and.arrow.up.left"
        }
        iconColor={iconSubtleColor}
        active={active}
        failed={item.status === "failed"}
      />
    );
  }

  if (entry.type === "message") {
    const { message } = entry;
    const publicSource = props.clubConversation ? clubPublicAssistantSource(entry) : undefined;
    if (
      publicSource &&
      !publicSource.external &&
      message.text.trim().length === 0 &&
      props.clubReplyText === undefined
    ) {
      return (
        <ClubPublicReplyFromSource
          environmentId={props.environmentId}
          source={publicSource}
          fallbackText={message.text}
          renderReply={(clubReplyText) => renderFeedEntry(info, { ...props, clubReplyText })}
        />
      );
    }
    const streamingAssistantItemId =
      !publicSource &&
      message.role === "assistant" &&
      message.streaming &&
      message.projectedItem?.item.type === "assistant_message"
        ? message.projectedItem.item.id
        : undefined;
    if (streamingAssistantItemId !== undefined && props.clubReplyText === undefined) {
      return (
        <StreamingAssistantReply
          environmentId={props.environmentId}
          threadId={props.threadId}
          itemId={streamingAssistantItemId}
          fallbackText={message.text}
          renderReply={(clubReplyText) => renderFeedEntry(info, { ...props, clubReplyText })}
        />
      );
    }
    const isUser = message.role === "user";
    const presentation = resolveUserMessagePresentation(message);
    const hubPeer = presentation.attribution === "hub_peer" ? presentation.hubSender : undefined;
    const peerAvatarUrl =
      hubPeer?.avatarUrl ??
      props.hubRoomSnapshot?.members.find(
        (member) => member.actorId === hubPeer?.id && member.actorKind === hubPeer?.kind,
      )?.actor?.avatarUrl ??
      null;
    const hasSecretAttachment = isUser && displaySecretAttachments(message.text) !== message.text;
    const liveMessageText = props.clubReplyText ?? presentation.text;
    const renderedText = props.clubConversation
      ? renderAssistantCitationsAsText(liveMessageText)
      : liveMessageText;
    const styles = isUser ? markdownStyles.user : markdownStyles.assistant;
    const attachments = message.attachments ?? [];
    const triggerForward = () =>
      forwardClubMessage({
        id: message.id,
        text: renderedText,
        senderName: isUser
          ? (hubPeer?.name ?? message.linkedSender?.title ?? props.clubSelfName ?? m(msg("You")))
          : (props.clubAssistantAgent?.name ?? m(msg("Assistant"))),
        attachments: attachments.map((file) => ({
          source: "environment",
          environmentId: props.environmentId,
          attachmentId: file.id,
          name: file.name,
          mimeType: file.mimeType,
        })),
      });
    const hasReviewCommentContext = presentation.text.includes("<review_comment");
    // Android does not reposition children after maxWidth clamps bubbles; definite width prevents wide-block overlap.
    const hasWideBlock = hasWideMarkdownBlock(renderedText, WIDE_MARKDOWN_BLOCK_OPTIONS);
    const assistantTurnStillInProgress =
      message.role === "assistant" &&
      props.unsettledTurnId !== null &&
      message.runId === props.unsettledTurnId;
    const showAssistantMeta =
      message.role === "assistant" &&
      props.terminalAssistantMessageIds.has(message.id) &&
      !assistantTurnStillInProgress &&
      !message.streaming;

    if (isUser && props.workflowOpening?.messageId === message.id) {
      return (
        <ThreadWorkflowOpening
          environmentId={props.environmentId}
          threadId={props.threadId}
          opening={props.workflowOpening}
        />
      );
    }
    if (isCompactionCommandFeedEntry(entry)) {
      // Stands in for the compaction item until the provider reports it.
      const active = props.unsettledTurnId !== null && message.runId === props.unsettledTurnId;
      const reason = idleCompactionOf(message);
      return (
        <ThreadContextDivider
          label={
            !active
              ? m(msg("Context compaction"))
              : reason === undefined
                ? m(msg("Compacting context"))
                : props.m(IDLE_COMPACTING_LABELS[reason])
          }
          icon="arrow.down.right.and.arrow.up.left"
          iconColor={iconSubtleColor}
          active={active}
        />
      );
    }
    if (isUser && presentation.attribution === "automation") {
      const rowId = `automation:${message.id}`;
      return (
        <ThreadAutomationMessageRow
          environmentId={props.environmentId}
          text={presentation.text}
          context={message.context}
          scheduledTaskId={presentation.scheduledTaskId}
          timestampLabel={props.clubConversation ? "" : props.formatMessageTime(message.createdAt)}
          expanded={props.expandedWorkRows[rowId] ?? false}
          onToggle={() => props.onToggleWorkRow(rowId, entry.id)}
          bubbleColor={userBubbleColor}
          bubbleMaxWidth={userBubbleWidth}
          contentMaxWidth={userMarkdownWidth}
          iconSubtleColor={iconSubtleColor}
          markdownStyles={markdownStyles.user}
          reviewCommentColors={props.reviewCommentColors}
          skills={props.skills}
          linkHandlers={props.markdownLinkHandlers}
          renderImage={props.renderMarkdownImage}
          onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
        />
      );
    }
    if (isUser) {
      const enterAnimated = isFreshTimestamp(message.createdAt);
      const contextRecords =
        presentation.attribution !== "guest" ? message.context?.records : undefined;
      const copyWithContext = contextRecords
        ? () =>
            writeComposerContextClipboard(displaySecretAttachments(message.text), {
              version: 1,
              source: { environmentId: props.environmentId, messageId: message.id },
              records: contextRecords,
            })
        : undefined;
      const copyClubMessage = () => {
        if (copyWithContext) {
          void copyWithContext().catch(() =>
            Dialog.alert(m(msg("Couldn't copy message")), m(msg("Try again."))),
          );
        } else {
          copyTextWithHaptic(presentation.text);
        }
      };
      const foldRowId = presentation.attribution === "agent" ? `agent:${message.id}` : null;
      const isClubTaskBrief = message.context?.clubTaskBrief === true;
      // A linked environment's agent sent it from a thread there.
      const senderRef =
        message.linkedSender ??
        (message.senderThreadId
          ? scopeThreadRef(props.environmentId, message.senderThreadId)
          : null);
      const foldExpanded =
        foldRowId !== null && (props.expandedWorkRows[foldRowId] ?? isClubTaskBrief);
      const bubbleBodyVisible = foldRowId === null || foldExpanded;
      const pendingSend =
        entry.pendingMessage !== undefined &&
        !entry.acknowledged &&
        entry.id !== props.pendingFoldMessageId;
      const intentBadge = props.userMessageGrouping.continuesSteer
        ? null
        : resolveUserMessageIntentBadge(
            message.inputIntent,
            message.projectedItem?.item.status === "pending",
            props.m,
          );
      const referenceIds = new Set(
        collectComposerContextReferences(message.text).map((reference) => reference.contextId),
      );
      const inlineAttachmentIds = new Set(
        message.context?.records.flatMap((record) =>
          "attachmentId" in record && referenceIds.has(record.contextId)
            ? [record.attachmentId]
            : [],
        ),
      );
      const standaloneMedia = foldRowId === null && presentation.attribution !== "guest";
      const mediaAttachments = standaloneMedia ? attachments.filter(isMediaAttachment) : [];
      const visibleAttachments = attachments.filter(
        (attachment) =>
          !(standaloneMedia && isMediaAttachment(attachment)) &&
          (isImageAttachment(attachment) || !inlineAttachmentIds.has(attachment.id)),
      );
      const pendingAttachments = entry.pendingMessage?.attachments ?? [];
      const pendingMedia = standaloneMedia ? pendingAttachments.filter(isMediaAttachment) : [];
      const pendingBubbleAttachments = standaloneMedia
        ? pendingAttachments.filter(
            (attachment) =>
              !isMediaAttachment(attachment) && !inlineAttachmentIds.has(attachment.id),
          )
        : pendingAttachments;
      const fileCards = standaloneMedia
        ? resolveUserMessageFileCards({
            text: presentation.text,
            attachments: attachments.length > 0 ? attachments : pendingAttachments,
            context: message.context,
          })
        : null;
      const clubUserItem =
        (props.clubConversation || props.clubThread) &&
        message.projectedItem?.item.type === "user_message"
          ? message.projectedItem.item
          : undefined;
      const clubJoinNotice = clubUserItem ? message.context?.clubJoinNotice : undefined;
      if (clubJoinNotice) {
        return (
          <ClubJoinNoticeRow
            environmentId={props.environmentId}
            notice={clubJoinNotice}
            clubAgents={props.clubAgents}
            palette={props.clubPalette}
          />
        );
      }
      const clubCrossAgentNotice = message.context?.clubCrossAgentNotice;
      if (clubCrossAgentNotice) {
        return (
          <ClubCrossAgentNoticeRow
            environmentId={props.environmentId}
            notice={clubCrossAgentNotice}
            text={presentation.text}
            clubAgents={props.clubAgents}
            palette={props.clubPalette}
            onOpenThread={props.onOpenClubThread}
          />
        );
      }
      const clubCrossAgentSource = message.context?.clubCrossAgentSource;
      if (clubCrossAgentSource) {
        return (
          <ClubCrossAgentSourceRow
            environmentId={props.environmentId}
            source={clubCrossAgentSource}
            text={presentation.text}
            defaultExpanded={message.context?.clubTaskBrief === true}
            clubAgents={props.clubAgents}
            palette={props.clubPalette}
            onOpenThread={props.onOpenClubThread}
          />
        );
      }
      const renderClubMarkdown = (markdown: string) => (
        <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
          <AssistantMarkdownContent
            markdown={markdown}
            environmentId={props.environmentId}
            markdownStyles={styles}
            linkHandlers={props.markdownLinkHandlers}
            onUseArtifactTemplate={props.onUseArtifactTemplate}
            renderImage={props.renderMarkdownImage}
            skills={props.skills}
          />
        </MarkdownImageAvailableWidthContext>
      );
      const clubDeliveryNotice = clubUserItem ? message.context?.clubDeliveryNotice : undefined;
      if (clubDeliveryNotice) {
        if (!clubUserItem?.clubDeliveries || clubUserItem.clubDeliveries.length === 0) {
          return null;
        }
        return (
          <ClubPrivateDeliveryNoticeRow
            environmentId={props.environmentId}
            threadId={props.threadId}
            itemId={clubUserItem.id}
            notice={clubDeliveryNotice}
            deliveries={resolveClubInlineDeliveries({
              deliveries: clubUserItem.clubDeliveries,
              primaryAgentId: props.clubAssistantAgentId,
              senderAgentId: clubDeliveryNotice.agentId,
            })}
            clubAgents={props.clubAgents}
            palette={props.clubPalette}
            renderMarkdown={renderClubMarkdown}
            onSelectText={props.onSelectClubMessageText}
          />
        );
      }
      const clubPublication = clubUserItem ? message.context?.clubPublication : undefined;
      const clubPeerMessage =
        clubUserItem && clubUserItem.createdBy === "agent"
          ? message.context?.clubAgentMessage
          : undefined;
      const clubLeftAgent = clubPublication
        ? { agentId: clubPublication.agentId, name: clubPublication.name, text: message.text }
        : clubPeerMessage;
      if (clubLeftAgent) {
        const peerProfile =
          props.clubAgents && Object.hasOwn(props.clubAgents, clubLeftAgent.agentId)
            ? props.clubAgents[clubLeftAgent.agentId]
            : undefined;
        const peerDisplayName = peerProfile?.name ?? clubLeftAgent.name;
        const peerText = clubLeftAgent.text;
        const peerHasText = peerText.trim().length > 0;
        const peerItemId = message.projectedItem?.sourceItemId;
        const peerSourceThreadId = message.projectedItem?.sourceThreadId;
        const quotePeerMessage =
          props.onQuoteResponse && peerHasText && peerItemId && peerSourceThreadId
            ? () => {
                const opening = createAssistantResponseOpening(peerText);
                if (!opening) return;
                props.onQuoteResponse?.(
                  responseContextRecord({
                    itemId: peerItemId,
                    citation: {
                      ...opening,
                      version: 1,
                      environmentId: props.environmentId,
                      threadId: peerSourceThreadId,
                      messageId: message.id,
                    },
                    authorRole: "other",
                    authorName: peerDisplayName,
                  }),
                );
              }
            : undefined;
        const markdownBody = renderClubMarkdown(peerText);
        return (
          <Animated.View
            style={{ width: "100%", paddingHorizontal: 0, marginBottom: 14 }}
            {...(enterAnimated ? { entering: FadeIn.duration(220) } : {})}
          >
            <ClubAgentAuthorHeader
              environmentId={props.environmentId}
              author={{
                id: clubLeftAgent.agentId,
                name: peerDisplayName,
                avatarUrl: peerProfile?.avatarUrl,
              }}
              deliveries={resolveClubInlineDeliveries({
                deliveries: clubUserItem?.clubDeliveries,
                primaryAgentId: props.clubAssistantAgentId,
                senderAgentId: clubLeftAgent.agentId,
              })}
              clubAgents={props.clubAgents}
              palette={props.clubPalette}
            />
            <ClubMessageContextMenu
              hasText={peerHasText}
              onQuote={quotePeerMessage}
              onForward={
                peerHasText
                  ? () =>
                      forwardClubMessage({
                        id: message.id,
                        text: peerText,
                        senderName: peerDisplayName,
                      })
                  : undefined
              }
              onCopy={peerHasText ? () => copyTextWithHaptic(peerText) : undefined}
              onSelectText={peerHasText ? () => props.onSelectClubMessageText(peerText) : undefined}
            >
              <ClubAgentBubble palette={props.clubPalette}>{markdownBody}</ClubAgentBubble>
            </ClubMessageContextMenu>
          </Animated.View>
        );
      }
      const userClubDeliveries = resolveClubInlineDeliveries({
        deliveries: clubUserItem?.clubDeliveries,
        primaryAgentId: props.clubAssistantAgentId,
      });
      const ownAvatarSlot = resolveClubOwnAvatarSlot({
        showOwnAvatar: !hubPeer && props.clubOwnAvatar !== undefined,
        groupedWithPrevious: props.userMessageGrouping.groupedWithPrevious,
      });
      const hasBubble =
        fileCards === null &&
        (foldRowId !== null ||
          presentation.text.trim().length > 0 ||
          visibleAttachments.length + pendingBubbleAttachments.length > 0);
      const userHasText = renderedText.trim().length > 0;
      const userQuoteAuthorRole =
        foldRowId !== null || presentation.guestName !== undefined || hubPeer ? "other" : "user";
      const userQuoteAuthorName =
        hubPeer?.name ??
        (foldRowId !== null
          ? (message.linkedSender?.title ?? m(msg("Agent")))
          : (presentation.guestName ?? props.clubSelfName ?? "我"));
      const userItemId = message.projectedItem?.sourceItemId;
      const userSourceThreadId = message.projectedItem?.sourceThreadId;
      const clubMenuEnabled = props.clubConversation || props.clubThread;
      const quoteUserMessage =
        clubMenuEnabled &&
        props.onQuoteResponse &&
        !pendingSend &&
        !hasSecretAttachment &&
        userHasText &&
        userItemId &&
        userSourceThreadId
          ? () => {
              const opening = createAssistantResponseOpening(renderedText);
              if (!opening) return;
              props.onQuoteResponse?.(
                responseContextRecord({
                  itemId: userItemId,
                  citation: {
                    ...opening,
                    version: 1,
                    environmentId: props.environmentId,
                    threadId: userSourceThreadId,
                    messageId: message.id,
                  },
                  authorRole: userQuoteAuthorRole,
                  authorName: userQuoteAuthorName,
                }),
              );
            }
          : undefined;
      const userClubMenu: ClubMessageMenuProps | undefined = clubMenuEnabled
        ? {
            hasText: userHasText,
            onQuote: quoteUserMessage,
            onForward:
              !pendingSend && !hasSecretAttachment && (userHasText || attachments.length > 0)
                ? triggerForward
                : undefined,
            onCopy: userHasText ? copyClubMessage : undefined,
            onSelectText:
              userHasText && !hasSecretAttachment
                ? () => props.onSelectClubMessageText(renderedText)
                : undefined,
          }
        : undefined;
      const userBubbleNode = hasBubble ? (
        <View
          className="min-w-0 rounded-[20px]"
          style={{
            backgroundColor: hubPeer ? props.clubPalette.agentBubble : userBubbleColor,
            ...(props.clubConversation
              ? {
                  borderRadius: 16,
                  ...(hubPeer ? { borderTopLeftRadius: 4 } : { borderTopRightRadius: 4 }),
                  borderCurve: "continuous" as const,
                }
              : {}),
            maxWidth: userBubbleWidth,
            ...(!bubbleBodyVisible
              ? null
              : hasReviewCommentContext
                ? { width: props.reviewCommentBubbleWidth }
                : hasWideBlock || foldExpanded
                  ? { width: userBubbleWidth }
                  : null),
          }}
        >
          {presentation.attribution === "guest" ? <GuestBubbleTint /> : null}
          {foldRowId !== null ? (
            <AgentMessageFoldHeader
              environmentId={senderRef?.environmentId ?? props.environmentId}
              senderThreadId={senderRef?.threadId}
              {...(message.linkedSender ? { senderTitle: message.linkedSender.title } : {})}
              summary={
                isClubTaskBrief
                  ? foldExpanded
                    ? ""
                    : stripClubMarkdownPreview(
                        replaceComposerContextReferences(presentation.text, (ref) => ref.label)
                          .split(/\r?\n/)
                          .find((line) => line.trim().length > 0)
                          ?.trim() ?? "",
                      )
                  : (replaceComposerContextReferences(presentation.text, (ref) => ref.label)
                      .split(/\r?\n/)
                      .find((line) => line.trim().length > 0)
                      ?.trim() ?? "")
              }
              expanded={foldExpanded}
              onToggle={() =>
                props.onToggleWorkRow(foldRowId, entry.id, undefined, isClubTaskBrief)
              }
              iconSubtleColor={iconSubtleColor}
            />
          ) : null}
          {bubbleBodyVisible ? (
            <View
              className={cn("gap-2 px-3.5 pb-2.5", foldRowId === null && "pt-2.5")}
              style={
                props.clubConversation
                  ? {
                      paddingHorizontal: 12,
                      paddingBottom: 9,
                      paddingTop: foldRowId === null ? 9 : 0,
                    }
                  : undefined
              }
            >
              {pendingBubbleAttachments.map((attachment) =>
                attachment.type === "image" && attachment.uploadedAttachmentId ? (
                  <MessageAttachmentImage
                    key={attachment.id}
                    environmentId={props.environmentId}
                    attachmentId={attachment.uploadedAttachmentId}
                    name={attachment.name}
                    mimeType={attachment.mimeType}
                    className="h-[140px] w-[180px] rounded-[14px]"
                    clubMenu={userClubMenu}
                    onPressPreview={props.onPressPreview}
                  />
                ) : attachment.type === "image" ? (
                  <Pressable
                    key={attachment.id}
                    accessibilityRole="imagebutton"
                    accessibilityLabel={m(msg("Open {name}", { name: attachment.name }))}
                    onPress={() => {
                      const source = composerImageGallery([attachment])[0];
                      if (source)
                        props.onPressPreview({
                          ...source,
                          gallery: composerImageGallery(
                            entry.pendingMessage?.attachments ?? [],
                            props.environmentId,
                          ),
                        });
                    }}
                  >
                    <Image
                      source={{ uri: attachment.previewUri }}
                      style={{ width: 180, height: 140, borderRadius: 14 }}
                    />
                  </Pressable>
                ) : (
                  <MessageAttachmentUnknown key={attachment.id} name={attachment.name} />
                ),
              )}
              {/* An empty container still takes a gap, which pads every attachment-free bubble. */}
              {visibleAttachments.length > 0 ? (
                <View className={inlineAttachmentIds.size ? "flex-row flex-wrap gap-2" : "gap-2"}>
                  {visibleAttachments.map((attachment) => {
                    return isImageAttachment(attachment) ? (
                      <MessageAttachmentImage
                        key={attachment.id}
                        environmentId={props.environmentId}
                        attachmentId={attachment.id}
                        name={attachment.name}
                        mimeType={attachment.mimeType}
                        className={
                          inlineAttachmentIds.size
                            ? "h-24 w-24 rounded-[14px] bg-user-bubble-foreground/15"
                            : "aspect-[1.3] w-full rounded-[14px] bg-user-bubble-foreground/15"
                        }
                        clubMenu={userClubMenu}
                        onPressPreview={props.onPressPreview}
                      />
                    ) : isFileAttachment(attachment) ? (
                      <MessageAttachmentFile
                        key={attachment.id}
                        environmentId={props.environmentId}
                        attachment={attachment}
                        clubMenu={userClubMenu}
                        onPressPreview={props.onPressPreview}
                        onPlaybackStart={props.onPlaybackStart}
                      />
                    ) : (
                      <MessageAttachmentUnknown key={attachment.id} name={attachment.name} />
                    );
                  })}
                </View>
              ) : null}
              {presentation.text.trim().length > 0 ? (
                <MarkdownImageAvailableWidthContext value={userMarkdownWidth}>
                  <CollapsibleUserMessageBody
                    collapsible={foldRowId === null}
                    expanded={props.expandedWorkRows[`message:${message.id}`] ?? false}
                    onToggle={() => props.onToggleUserMessage(`message:${message.id}`, entry.id)}
                    bubbleColor={userBubbleColor}
                  >
                    <UserMessageContent
                      text={renderedText}
                      environmentId={props.environmentId}
                      context={message.context}
                      markdownStyles={styles}
                      reviewCommentColors={props.reviewCommentColors}
                      skills={props.skills}
                      linkHandlers={props.markdownLinkHandlers}
                      renderImage={props.renderMarkdownImage}
                      onCancelPendingWorkRowCopy={props.onCancelPendingWorkRowCopy}
                    />
                  </CollapsibleUserMessageBody>
                </MarkdownImageAvailableWidthContext>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null;
      return (
        <Animated.View
          className={cn(
            hubPeer ? "items-start" : "items-end",
            props.userMessageGrouping.groupedWithNext ? "mb-1" : "mb-2",
          )}
          style={
            props.clubConversation
              ? {
                  marginBottom: props.userMessageGrouping.groupedWithNext ? 4 : 14,
                  ...(ownAvatarSlot === "none" ? null : { paddingRight: CLUB_MESSAGE_AVATAR_LANE }),
                }
              : undefined
          }
          {...(enterAnimated ? { entering: FadeInDown.duration(220) } : {})}
        >
          {ownAvatarSlot === "avatar" && props.clubOwnAvatar ? (
            <View style={{ position: "absolute", top: 0, right: 0 }}>
              <ClubAvatar
                environmentId={null}
                avatarId={props.clubOwnAvatar.id}
                avatarUrl={props.clubOwnAvatar.avatarUrl}
                name={props.clubOwnAvatar.name}
                size={CLUB_MESSAGE_AVATAR_SIZE}
                fontSize={14}
              />
            </View>
          ) : null}
          {presentation.attribution === "t3code" ? (
            <Text className="mb-1 pr-1 font-t3-medium text-2xs text-foreground-muted opacity-60">
              {m(msg("Sent by Club"))}
            </Text>
          ) : null}
          {hubPeer ? (
            <View className="mb-1 flex-row items-center gap-2">
              <ClubAvatar
                environmentId={null}
                avatarId={hubPeer.id ?? hubPeer.name}
                avatarUrl={peerAvatarUrl}
                name={hubPeer.name}
                size={24}
                fontSize={11}
              />
              <Text className="font-t3-medium text-xs text-foreground">{hubPeer.name}</Text>
              {hubPeer.kind === "agent" ? (
                <Text className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-foreground-muted">
                  {m(msg("Agent"))}
                </Text>
              ) : null}
            </View>
          ) : null}
          {presentation.guestName !== undefined ? (
            <GuestMessageName name={presentation.guestName} />
          ) : null}
          {userClubDeliveries.length > 0 ? (
            <View className="mb-1 flex-row flex-wrap justify-end gap-x-2 gap-y-0.5 pr-1">
              <ClubDeliveryChips
                environmentId={props.environmentId}
                deliveries={userClubDeliveries}
                senderName={props.clubSelfName}
                clubAgents={props.clubAgents}
                palette={props.clubPalette}
              />
            </View>
          ) : null}
          {mediaAttachments.length + pendingMedia.length > 0 ? (
            <View className={hasBubble ? "mb-2" : undefined} style={{ width: userBubbleWidth }}>
              <UserMessageMedia
                messageId={message.id}
                attachments={mediaAttachments}
                pendingAttachments={pendingMedia}
                environmentId={props.environmentId}
                maxWidth={props.userBubbleMaxWidth}
                clubMenu={userClubMenu}
                onPressPreview={props.onPressPreview}
                onPlaybackStart={props.onPlaybackStart}
              />
            </View>
          ) : null}
          {fileCards ? (
            <View className="items-end" style={{ maxWidth: userBubbleWidth }}>
              {fileCards.map((file) => {
                const pendingFile = pendingAttachments.find(
                  (attachment) => attachment.id === file.id,
                );
                return (
                  <MessageAttachmentFile
                    key={file.id}
                    environmentId={props.environmentId}
                    attachment={
                      pendingFile?.uploadedAttachmentId
                        ? { ...file, id: pendingFile.uploadedAttachmentId }
                        : file
                    }
                    available={
                      pendingFile === undefined || pendingFile.uploadedAttachmentId !== undefined
                    }
                    clubMenu={userClubMenu}
                    onPressPreview={props.onPressPreview}
                    onPlaybackStart={props.onPlaybackStart}
                    standaloneFile
                  />
                );
              })}
            </View>
          ) : null}
          {userBubbleNode ? (
            userClubMenu ? (
              <ClubMessageContextMenu {...userClubMenu}>{userBubbleNode}</ClubMessageContextMenu>
            ) : (
              userBubbleNode
            )
          ) : null}
          {bubbleBodyVisible &&
          (!props.clubConversation || pendingSend || intentBadge || (foldRowId && senderRef)) ? (
            <View className="mt-1 flex-row items-center justify-end gap-1 pr-0.5">
              {foldRowId !== null && senderRef ? (
                <OpenSenderThreadButton
                  environmentId={senderRef.environmentId}
                  senderThreadId={senderRef.threadId}
                  linked={message.linkedSender !== undefined}
                />
              ) : null}
              {intentBadge ? (
                <View
                  accessible
                  accessibilityLabel={intentBadge.accessibilityLabel}
                  className="flex-row items-center gap-1"
                >
                  <SymbolView name="arrow.uturn.forward" size={12} tintColor={iconSubtleColor} />
                  <Text className="font-t3-medium text-xs text-foreground-secondary">
                    {intentBadge.label}
                  </Text>
                </View>
              ) : null}
              {intentBadge && (!props.clubConversation || pendingSend) ? (
                <Text
                  accessible={false}
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                  className="font-t3-medium text-xs text-foreground-secondary"
                >
                  ·
                </Text>
              ) : null}
              {!props.clubConversation || pendingSend ? (
                <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
                  {pendingSend
                    ? (props.pendingDeliveryLabel ??
                      m(msg("Pending", { $context: "message not yet sent" })))
                    : props.formatMessageTime(message.createdAt)}
                </Text>
              ) : null}
              {props.onEditPendingMessage !== null &&
              entry.pendingMessage &&
              !entry.acknowledged &&
              !entry.pendingMessage.creation &&
              entry.pendingMessage.messageId !== props.dispatchingMessageId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={m(msg("Edit pending message"))}
                  hitSlop={8}
                  className="size-7 items-center justify-center"
                  onPress={() => {
                    if (entry.pendingMessage && props.onEditPendingMessage) {
                      props.onEditPendingMessage(entry.pendingMessage);
                    }
                  }}
                >
                  <SymbolView name="pencil" size={14} tintColor={iconSubtleColor} />
                </Pressable>
              ) : null}
              {!props.clubConversation && presentation.text.trim().length > 0 ? (
                <UserMessageCopyButton
                  text={presentation.text}
                  onBeforeCopy={props.onCancelPendingWorkRowCopy}
                  onCopy={copyWithContext}
                  tintColor={iconSubtleColor}
                />
              ) : null}
            </View>
          ) : null}
        </Animated.View>
      );
    }

    if (renderedText.trim().length === 0 && attachments.length === 0) {
      return null;
    }

    const assistantHasText = renderedText.trim().length > 0;
    const clubMenuEnabled = props.clubConversation || props.clubThread;
    const projectedResponse = message.projectedItem;
    const quoteResponse = props.onQuoteResponse;
    const assistantProjected =
      projectedResponse?.item.type === "assistant_message"
        ? {
            sourceItemId: projectedResponse.sourceItemId,
            sourceThreadId: projectedResponse.sourceThreadId,
            messageId: projectedResponse.item.messageId,
          }
        : null;
    const quoteAssistantMessage =
      clubMenuEnabled &&
      quoteResponse &&
      !message.streaming &&
      assistantHasText &&
      assistantProjected
        ? () => {
            const opening = createAssistantResponseOpening(renderedText);
            if (!opening) return;
            quoteResponse(
              responseContextRecord({
                itemId: publicSource?.itemId ?? assistantProjected.sourceItemId,
                citation: {
                  ...opening,
                  version: 1,
                  environmentId: props.environmentId,
                  threadId: publicSource?.threadId ?? assistantProjected.sourceThreadId,
                  messageId: assistantProjected.messageId,
                },
                authorRole: "assistant",
                authorName: clubAuthorIdentity.name,
                subagents: [],
              }),
            );
          }
        : undefined;
    const renderMessageContent = () => (
      <>
        {assistantHasText ? (
          <MarkdownImageAvailableWidthContext value={props.markdownContentWidth}>
            <AssistantMarkdownContent
              markdown={renderedText}
              environmentId={props.environmentId}
              citationSource={{ threadId: props.threadId, messageId: message.id }}
              onCiteAssistantText={props.onCiteAssistantText}
              markdownStyles={styles}
              linkHandlers={props.markdownLinkHandlers}
              reply={message.projectedItem}
              onUseArtifactTemplate={props.onUseArtifactTemplate}
              renderImage={props.renderMarkdownImage}
              skills={props.skills}
            />
          </MarkdownImageAvailableWidthContext>
        ) : null}
        <MessageAttachmentList
          attachments={attachments}
          environmentId={props.environmentId}
          onPressPreview={props.onPressPreview}
          onPlaybackStart={props.onPlaybackStart}
        />
      </>
    );
    const assistantDeliveries =
      props.clubConversation && message.projectedItem?.item.type === "assistant_message"
        ? resolveClubInlineDeliveries({
            deliveries: message.projectedItem.item.clubDeliveries,
            primaryAgentId: props.clubAssistantAgentId,
            senderAgentId: clubAuthorIdentity.id,
          })
        : undefined;
    const showClubAuthor =
      props.clubConversation &&
      (props.clubAssistantStartsGroup || (assistantDeliveries?.length ?? 0) > 0);
    const enterAnimated = isFreshTimestamp(message.createdAt);
    return (
      <Animated.View
        className={cn(
          showAssistantMeta && !(message.runId && props.failedRunIds.has(message.runId))
            ? "mb-5 px-1"
            : "mb-1 px-1",
          hasWideBlock && "w-full",
        )}
        {...(enterAnimated ? { entering: FadeIn.duration(220) } : {})}
        style={
          props.clubConversation
            ? {
                width: "100%",
                paddingHorizontal: 0,
                marginBottom: props.clubAssistantContinuesGroup
                  ? 8
                  : props.followedByCreatedThreadSummary
                    ? 10
                    : 18,
              }
            : undefined
        }
      >
        {showClubAuthor ? (
          <ClubAgentAuthorHeader
            environmentId={props.environmentId}
            author={clubAuthorIdentity}
            deliveries={assistantDeliveries}
            clubAgents={props.clubAgents}
            palette={props.clubPalette}
          />
        ) : null}
        {clubMenuEnabled ? (
          <ClubForkableMessageMenu
            environmentId={props.environmentId}
            projectedItem={message.projectedItem}
            sourceTitle={props.threadTitle}
            hasText={assistantHasText}
            onQuote={quoteAssistantMessage}
            onForward={
              !message.streaming && (assistantHasText || attachments.length > 0)
                ? triggerForward
                : undefined
            }
            onCopy={assistantHasText ? () => copyTextWithHaptic(renderedText) : undefined}
            onSelectText={
              assistantHasText ? () => props.onSelectClubMessageText(renderedText) : undefined
            }
          >
            {props.clubConversation ? (
              <ClubAgentBubble
                palette={props.clubPalette}
                groupedWithPrevious={
                  props.clubAssistantBubbleGroupedWithPrevious && !showClubAuthor
                }
                groupedWithNext={props.clubAssistantContinuesGroup}
              >
                {renderMessageContent()}
              </ClubAgentBubble>
            ) : (
              renderMessageContent()
            )}
          </ClubForkableMessageMenu>
        ) : (
          renderMessageContent()
        )}
        {showAssistantMeta && message.checkpointSummary ? (
          props.clubConversation ? (
            <View style={{ width: "100%", marginTop: 6 }}>
              <TurnDiffStat
                checkpoint={message.checkpointSummary}
                clubPalette={props.clubPalette}
                onOpenTurnDiff={props.onOpenTurnDiff}
              />
            </View>
          ) : (
            <TurnDiffStat
              checkpoint={message.checkpointSummary}
              onOpenTurnDiff={props.onOpenTurnDiff}
            />
          )
        ) : null}
        {showAssistantMeta && !props.clubConversation ? (
          <View className="mt-1 flex-row items-center gap-1">
            <CopyTextButton
              accessibilityLabel={m(msg("Copy message"))}
              text={renderedText}
              onBeforeCopy={props.onCancelPendingWorkRowCopy}
              tintColor={iconSubtleColor}
              buttonSize={props.replyActionSize.button}
              iconSize={props.replyActionSize.icon}
            />
            {message.projectedItem ? (
              <AssistantForkButton
                environmentId={props.environmentId}
                iconColor={iconSubtleColor}
                buttonSize={props.replyActionSize.button}
                iconSize={props.replyActionSize.icon}
                projectedItem={message.projectedItem}
                sourceTitle={props.threadTitle}
              />
            ) : null}
            <Text className="font-t3-medium text-xs tabular-nums text-foreground-secondary">
              {props.formatMessageTime(message.updatedAt)}
            </Text>
          </View>
        ) : null}
      </Animated.View>
    );
  }

  return (
    <ThreadWorkLog
      clubConversation={props.clubConversation}
      clubPalette={props.clubPalette}
      clubAuthor={clubProcessAuthor}
      isActiveRun={props.isActiveRun}
      activities={entry.activities}
      continuesWorkLog={entry.continuesWorkLog}
      environmentId={props.environmentId}
      workspaceRoot={props.workspaceRoot}
      anchorKey={entry.id}
      copiedRowId={props.copiedRowId}
      expandedRows={props.expandedWorkRows}
      rowSizing={props.workRowSizing}
      scrollPositions={props.workGroupScrollPositions}
      iconSubtleColor={iconSubtleColor}
      edgeFadeColor={props.screenColor}
      themeAppearance={props.themeAppearance}
      onCopyRow={props.onCopyWorkRow}
      onToggleRow={props.onToggleWorkRow}
      hideViewedImage={entry.viewedImagesShownInStrip === true}
      renderImage={props.renderViewedImage}
      renderReasoning={props.renderReasoning}
      onPressPreview={props.onPressPreview}
    />
  );
}

function turnDiffSummaryLabel(
  checkpoint: Pick<ThreadCheckpointSummary, "files" | "filesTotal">,
  resolve: MessageResolver,
): string {
  const { count } = checkpointFileTotals(checkpoint);
  const changed = resolve(
    msg("{count, plural, one {Changed {count} file} other {Changed {count} files}}", {
      count,
      $context: "turn diff summary chip",
    }),
  );
  if (count === 1) {
    const rawPath = checkpoint.files[0]?.path?.trim() ?? "";
    const normalized = rawPath.replace(/\\/g, "/");
    const lastSlash = normalized.lastIndexOf("/");
    const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
    return fileName || changed;
  }
  return changed;
}

function TurnDiffStat(props: {
  readonly checkpoint: ThreadCheckpointSummary;
  readonly clubPalette?: ClubMobilePalette | undefined;
  readonly onOpenTurnDiff: (checkpoint: ThreadCheckpointSummary) => void;
}) {
  const { count: fileCount, additions, deletions } = checkpointFileTotals(props.checkpoint);
  const gt = useGT();
  const messages = useMessages();
  const label = gt(
    "{files, plural, one {Review {files} file changed, {additions} additions, {deletions} deletions} other {Review {files} files changed, {additions} additions, {deletions} deletions}}",
    { files: fileCount, additions, deletions },
  );

  if (props.clubPalette) {
    const palette = props.clubPalette;
    const summaryText = turnDiffSummaryLabel(props.checkpoint, messages);
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => props.onOpenTurnDiff(props.checkpoint)}
        style={({ pressed }) => ({
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          minHeight: 34,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 9,
          borderCurve: "continuous",
          backgroundColor: pressed ? palette.surfaceRaised : palette.surfaceOverlay,
        })}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <SymbolView name="file.diff" size={13} tintColor={palette.muted} type="monochrome" />
          <Text
            allowFontScaling={false}
            numberOfLines={1}
            ellipsizeMode="middle"
            style={{
              flex: 1,
              fontFamily: "System",
              fontSize: 12.5,
              lineHeight: 17,
              fontWeight: "500",
              color: palette.body,
            }}
          >
            {summaryText}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Text className="font-t3-medium text-xs tabular-nums text-adaptive-emerald-700-300">
            +{formatDiffCount(additions)}
          </Text>
          <Text className="font-t3-medium text-xs tabular-nums text-adaptive-rose-700-300">
            −{formatDiffCount(deletions)}
          </Text>
          <SymbolView name="chevron.right" size={11} tintColor={palette.muted} type="monochrome" />
        </View>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => props.onOpenTurnDiff(props.checkpoint)}
      className="min-h-11 shrink-0 flex-row items-center gap-2 px-2 active:bg-subtle"
    >
      <Text className="font-t3-medium text-xs tabular-nums text-adaptive-emerald-700-300">
        +{formatDiffCount(additions)}
      </Text>
      <Text className="font-t3-medium text-xs tabular-nums text-adaptive-rose-700-300">
        −{formatDiffCount(deletions)}
      </Text>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

type UserMessageContentProps = {
  readonly text: string;
  readonly messageActions?: SelectableMarkdownTextProps["messageActions"];
  readonly environmentId: EnvironmentId;
  readonly context?: OrchestrationMessageContext;
  readonly markdownStyles: MarkdownStyleSet;
  readonly reviewCommentColors: ReviewCommentColors;
  readonly skills?: ReadonlyArray<SelectableMarkdownSkill>;
  readonly linkHandlers: MarkdownLinkHandlers;
  readonly renderImage: MarkdownImageRenderer;
  readonly onCancelPendingWorkRowCopy: () => void;
};

function UserMessageContent(props: UserMessageContentProps) {
  const gt = useGT();
  const [selected, setSelected] = useState<{ contextId: string; label: string } | null>(null);
  const navigation = useNavigation();
  const openLinkedThread = useOpenLinkedThread();
  const { selectedThread } = useThreadSelection();
  const liveText = useLiveThreadLinkLabels(props.text, props.environmentId);
  const threadPresentations = useThreadChipPresentations(
    props.environmentId,
    liveText,
    props.context?.records,
  );
  const text = replaceComposerContextReferences(liveText, (ref) => {
    const available = props.context?.records.some((record) => record.contextId === ref.contextId);
    const label =
      ref.kind === "image"
        ? available
          ? gt("Image")
          : gt("Image (unavailable)")
        : available
          ? ref.label
          : gt("{label} (unavailable)", { label: ref.label });
    return `[${label}](t3-context://v1/${ref.kind}/${ref.contextId})`;
  });
  const onLinkPress = (href: string) => {
    const reference = parseComposerContextHref(href);
    if (!reference) return props.linkHandlers.onLinkPress?.(href);
    const record = props.context?.records.find(
      (record) => record.contextId === reference.contextId,
    );
    if (record?.kind === "mention" && "path" in record) {
      props.linkHandlers.onLinkPress?.(record.path);
      return;
    }
    if (record?.kind === "thread" && "threadId" in record) {
      openLinkedThread({
        environmentId: String(record.environmentId),
        threadId: String(record.threadId),
      });
      return;
    }
    const document = composerDocumentAttachmentRecord(record);
    if (document) {
      navigation.navigate("ThreadAttachment", {
        environmentId: String(props.environmentId),
        ...(selectedThread ? { threadId: String(selectedThread.id) } : {}),
        attachmentId: document.attachmentId,
        name: document.name,
        mimeType: document.mimeType,
        sizeBytes: String(document.sizeBytes),
      });
      return;
    }
    setSelected({
      contextId: reference.contextId,
      label: record?.label ?? gt("Context unavailable"),
    });
  };
  return (
    <>
      <UserMessageMarkdownContent
        {...props}
        text={text}
        linkHandlers={{
          ...props.linkHandlers,
          onLinkPress,
          fileContextMenu: (href) => {
            const reference = parseComposerContextHref(href);
            if (!reference) return props.linkHandlers.fileContextMenu(href);
            const record = props.context?.records.find(
              (item) => item.contextId === reference.contextId,
            );
            return {
              title: record?.label ?? gt("Context unavailable"),
              actions: [
                { id: "open-context", title: gt("Open context") },
                { id: "copy-context", title: gt("Copy context"), disabled: !record },
              ],
            };
          },
          onFileContextMenuAction: (href, actionId) => {
            const reference = parseComposerContextHref(href);
            if (!reference) return props.linkHandlers.onFileContextMenuAction(href, actionId);
            if (actionId === "open-context") return onLinkPress(href);
            const record = props.context?.records.find(
              (item) => item.contextId === reference.contextId,
            );
            if (actionId === "copy-context" && record) {
              props.onCancelPendingWorkRowCopy();
              void writeComposerContextClipboard(
                formatComposerContextReference({
                  ...reference,
                  label: record.label,
                }),
                {
                  version: 1,
                  source: { environmentId: props.environmentId },
                  records: [record],
                },
              )
                .then(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success))
                .catch(() => {
                  Dialog.alert(gt("Could not copy context"), gt("Try copying this context again."));
                });
            }
          },
          linkCustomization: (href) => {
            const presentation = threadPresentations.get(href);
            const isThreadHref =
              parseThreadLinkHref(href) !== null ||
              parseComposerContextHref(href)?.kind === "thread";
            return withThreadLinkCustomization(
              enrichedContextLinkCustomization(href, props.context?.records ?? []) ??
                props.linkHandlers.linkCustomization?.(href),
              {
                iconUri: presentation?.iconUri,
                isTask: presentation?.isTask,
                wrapsInline: isThreadHref,
              },
            );
          },
        }}
      />
      {selected ? (
        <ComposerContextSheet
          label={selected.label}
          environmentId={props.environmentId}
          records={props.context?.records}
          record={props.context?.records.find((record) => record.contextId === selected.contextId)}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}

function UserMessageMarkdownContent(props: UserMessageContentProps) {
  const text = props.text;
  const models = useModelMentions(props.environmentId, text);
  const messages = useMessages();
  const segments = parseReviewCommentMessageSegments(text, messages);
  const hasReviewComment = segments.some((segment) => segment.kind === "review-comment");
  const contextClipboardFragment = props.context
    ? (encodeComposerContextFragment({
        version: 1,
        source: { environmentId: props.environmentId },
        records: props.context.records,
      }) ?? undefined)
    : undefined;
  if (!hasReviewComment) {
    return (
      <SelectableMarkdownText
        markdown={text}
        messageActions={props.messageActions}
        contextClipboardFragment={contextClipboardFragment}
        skills={props.skills}
        models={models}
        textStyle={props.markdownStyles.nativeTextStyle}
        preserveSoftBreaks
        {...props.linkHandlers}
        renderImage={props.renderImage}
      />
    );
  }

  return (
    <View className="w-full gap-2">
      {segments.map((segment) => {
        if (segment.kind === "review-comment") {
          return (
            <ReviewCommentCard
              key={segment.comment.id}
              comment={segment.comment}
              colors={props.reviewCommentColors}
            />
          );
        }

        const text = segment.text.trim();
        if (text.length === 0) {
          return null;
        }

        return (
          <SelectableMarkdownText
            key={segment.id}
            markdown={text}
            messageActions={props.messageActions}
            contextClipboardFragment={contextClipboardFragment}
            skills={props.skills}
            models={models}
            textStyle={props.markdownStyles.nativeTextStyle}
            preserveSoftBreaks
            {...props.linkHandlers}
            renderImage={props.renderImage}
          />
        );
      })}
    </View>
  );
}

function ThreadFeedPlaceholder(props: {
  readonly bottomInset: number;
  readonly detail: string;
  readonly horizontalPadding: number;
  readonly title: string;
  readonly topInset: number;
}) {
  return (
    <View
      style={{
        flex: 1,
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: props.topInset,
        paddingBottom: props.bottomInset,
        paddingHorizontal: props.horizontalPadding + 24,
      }}
    >
      <View className="max-w-[320px] items-center gap-2">
        <Text className="text-center font-t3-bold text-lg text-foreground">{props.title}</Text>
        <Text className="text-center text-sm leading-normal text-foreground-secondary">
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

// A hook's return value is frozen to the compiler, so ThreadFeed's later
// hooks can't drag this derivation into an uncached scope.
function useThreadFeedPresentation(
  props: ThreadFeedProps,
  expandedTurnIds: ReadonlySet<RunId>,
  expandedWorkGroups: Record<string, boolean>,
  revealedMessageId: MessageId | null,
) {
  const [feedCache] = useState(createThreadFeedCache);
  const messages = useMessages();
  const locale = useLocale();
  return appendPendingThreadMessages(
    deriveThreadFeedPresentation(
      props.feed,
      props.latestRun,
      expandedTurnIds,
      new Set(
        Object.entries(expandedWorkGroups)
          .filter(([, expanded]) => expanded)
          .map(([groupId]) => groupId),
      ),
      props.activeWorkStartedAt,
      props.runlessWorkActive ?? false,
      feedCache,
      {
        toolCallVisibility: props.toolCallVisibility ?? "showAll",
        revealedMessageId,
        clubConversation: props.clubConversation === true,
      },
      messages,
      locale,
    ),
    props.feed,
    props.queuedMessages,
  );
}

type DisclosureLayout = {
  /** Each row's top relative to the anchor row's top, before the toggle. */
  positions: ReadonlyMap<string, number>;
  anchorIndex: number;
  /** Distance from the anchor's top to the end of the content, before the toggle. */
  anchorToEnd: number;
  list: LegendListRef;
  playing: boolean;
};
const DISCLOSURE_DETAIL_DELAY_MS = 135;
const DISCLOSURE_DETAIL_FADE_MS = 70;
const unsubscribeNothing = () => {};

function feedContentEnd(state: ReturnType<LegendListRef["getState"]>): number | undefined {
  const last = state.data.length - 1;
  if (last < 0) return undefined;
  const position = state.positionAtIndex(last);
  return position === undefined ? undefined : position + state.sizeAtIndex(last);
}

const SYNC_DIMMED_STYLE = { opacity: 0.76 } as const;

function DisclosureRow(props: {
  itemKey: string;
  index: number;
  layout: DisclosureLayout | null;
  dimmed: boolean;
  children: ReactNode;
}) {
  const { itemKey, layout } = props;
  const previous = layout?.positions.get(itemKey);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!layout || layout.playing || previous === undefined) return unsubscribeNothing;
      const state = layout.list.getState();
      const stops = [
        state.listenToPosition(itemKey, notify),
        state.listen("totalSize", notify),
        state.listen("isAtEnd", notify),
        state.listen("isFollowingEnd", notify),
      ];
      return () => {
        for (const stop of stops) stop();
      };
    },
    [itemKey, layout, previous],
  );
  // Rows hold their old screen spot relative to whatever stays still: the content end
  // while the feed sits at the bottom (end follow, or a collapse that clamps the scroll),
  // otherwise the anchored disclosure row.
  const getOffset = () => {
    if (!layout || layout.playing || previous === undefined) return 0;
    const state = layout.list.getState();
    const position = state.positionAtIndex(props.index);
    if (position === undefined) return 0;
    if (state.isFollowingEnd || state.isAtEnd) {
      const end = feedContentEnd(state);
      return end === undefined ? 0 : previous - layout.anchorToEnd - (position - end);
    }
    if (previous <= 0) return 0;
    const anchor = state.positionAtIndex(layout.anchorIndex);
    return anchor === undefined ? 0 : previous - (position - anchor);
  };
  const offset = useSyncExternalStore(subscribe, getOffset, getOffset);
  const entering = !!layout && previous === undefined;
  return (
    <Animated.View
      collapsable={false}
      style={
        layout
          ? {
              opacity: entering && !layout.playing ? 0 : props.dimmed ? 0.76 : 1,
              transform: [{ translateY: offset }],
              transitionProperty: layout?.playing ? (entering ? "opacity" : "transform") : "none",
              transitionDuration: entering
                ? DISCLOSURE_DETAIL_FADE_MS
                : THREAD_DISCLOSURE_TRANSITION_MS,
              transitionDelay: entering ? DISCLOSURE_DETAIL_DELAY_MS : 0,
              transitionTimingFunction: "ease-out",
            }
          : props.dimmed
            ? SYNC_DIMMED_STYLE
            : undefined
      }
    >
      {props.children}
    </Animated.View>
  );
}

const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

function createFeedKeyExtractor() {
  return (entry: GroupedThreadFeedRow) => entry.id;
}

export const ThreadFeed = memo(function ThreadFeed(props: ThreadFeedProps) {
  // LegendList keys its WeakMap size cache by keyExtractor; a per-mount instance lets
  // unmounted feeds and their cached sizes be collected.
  const [keyExtractor] = useState(createFeedKeyExtractor);
  const clubConversation = props.clubConversation === true && Platform.OS === "ios";
  const autoLoadEarlierHistory = clubConversation || props.clubThread === true;
  const clubPalette = useClubMobilePalette();
  const clubAccount = useClubAccountAuth();
  const hubRoomId = /^club-hub:([A-Za-z0-9_-]+):[A-Za-z0-9_-]+$/.exec(props.threadId)?.[1] ?? "";
  const hubRoomSnapshot = useClubHubRoomSnapshot(hubRoomId, false);
  const gt = useGT();
  const m = useMessages();
  const clubSelfName = clubAccount.session?.user.name?.trim() || gt("Me");
  const showOwnAvatar = clubConversation && props.clubShowOwnAvatar === true;
  const clubOwnAvatar = showOwnAvatar
    ? {
        id: clubAccount.session?.user.id ?? "me",
        name: clubSelfName,
        avatarUrl: clubAccount.session?.user.avatarUrl ?? null,
      }
    : undefined;
  const formatMessageTime = useMessageTimeFormatter();
  const { listRef, onIsAtEndChange, onHeaderMaterialVisibilityChange } = props;
  const workflowOpening = useWorkflowOpening(props.detailRef);
  const guestShare = useThreadGuestShare(props.detailRef);
  const deviceType = useDeviceType();
  const duoColumns = useNativeWorkspaceColumnsSupported() && isDuoDevice(deviceType);
  const openPullRequest = useOpenPullRequest();
  const navigation = useNavigation();
  const openLinkedThread = useOpenLinkedThread();
  const openLocalPreview = useOpenLocalPreview();
  const previewTunnelOff = useEnvironmentPreviewTunnelOff(props.environmentId);
  // Without the tunnel, loopback links fall through to the system browser like any other link.
  const deviceLoopbackUrl = (href: string) =>
    previewTunnelOff ? null : loopbackUrlForDevice(href);
  // Recycling a row disposes its native audio player, so a started clip's row stays rendered.
  const [retainedMediaRowId, setRetainedMediaRowId] = useState<string | null>(null);
  const focused = useIsFocused();
  if (!focused && retainedMediaRowId !== null) setRetainedMediaRowId(null);
  const onOpenTurnDiff = useCallback(
    (checkpoint: ThreadCheckpointSummary) => {
      setReviewSelectedSectionId(
        scopedThreadKey(props.environmentId, props.threadId),
        getReviewSectionIdForCheckpoint(checkpoint),
      );
      navigation.navigate("ThreadReview", {
        environmentId: props.environmentId,
        threadId: props.threadId,
      });
    },
    [navigation, props.environmentId, props.threadId],
  );
  const { themeAppearance } = useAppearancePreferences();
  const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workRowCopyRef = useRef<WorkRowCopyCoordinator | null>(null);
  const headerMaterialVisibleRef = useRef(false);
  const { appearance } = useAppearancePreferences();
  const workRowSizing = deriveThreadWorkLogSizing({
    baseFontSize: appearance.baseFontSize,
    fontScale: props.fontScale ?? 1,
  });
  const splitLayout = (props.layoutVariant ?? "compact") !== "compact";
  const { viewportWidth } = props;
  const [measuredViewportHeight, setViewportHeight] = useState(0);
  const viewportHeight = measuredViewportHeight || props.initialViewportHeight || 0;
  const [disclosureLayout, setDisclosureLayout] = useState<DisclosureLayout | null>(null);
  const disclosureMotionRef = useRef<DisclosureLayout | null>(null);
  const disclosureMotionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disclosureSettleFrameRef = useRef<number | null>(null);
  const disclosureSettleSecondFrameRef = useRef<number | null>(null);
  const reduceMotion = useReduceMotionEnabled();
  const [interactionState, setInteractionState] = useState<{
    readonly copiedRowId: string | null;
    readonly expandedWorkGroups: Record<string, boolean>;
    readonly expandedWorkRows: Record<string, boolean>;
    readonly expandedTurnIds: ReadonlySet<RunId>;
    readonly revealedMessageId: MessageId | null;
  }>({
    copiedRowId: null,
    expandedWorkGroups: {},
    expandedWorkRows: {},
    expandedTurnIds: new Set(),
    revealedMessageId: null,
  });
  const { copiedRowId, expandedWorkGroups, expandedWorkRows, expandedTurnIds, revealedMessageId } =
    interactionState;
  const markdownLinkRequest = useRef<AbortController | null>(null);
  const onInlinePlaybackStart = () => {
    markdownLinkRequest.current?.abort();
  };
  const cancelPendingWorkRowCopy = () => {
    notifyClipboardWriteStart();
  };
  useFocusEffect(
    useCallback(
      () => () => {
        markdownLinkRequest.current?.abort();
        workRowCopyRef.current?.cancel();
      },
      [],
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to app clipboard writes so a slow work-row detail fetch never overwrites a newer copy
  useEffect(() => subscribeClipboardWriteStart(() => workRowCopyRef.current?.cancel()), []);
  // A preview belongs to the thread and presentation it was opened from: a change closes it and
  // aborts a pending lookup.
  const markdownLinkScope = JSON.stringify([
    props.environmentId,
    props.threadId,
    props.contentPresentation.kind,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A scope change (thread or presentation) aborts pending link lookups and copy detail fetches opened from the old scope.
  useLayoutEffect(
    () => () => {
      markdownLinkRequest.current?.abort();
      workRowCopyRef.current?.cancel();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- re-run cleanup whenever scope changes
    [markdownLinkScope],
  );
  const [preview, setPreview] = useState<{
    readonly scope: string;
    readonly file: FilePreviewSource | null;
    readonly video: VideoPreviewSource | null;
  } | null>(null);
  if (preview !== null && preview.scope !== markdownLinkScope) setPreview(null);
  const expandedFile = preview?.scope === markdownLinkScope ? preview.file : null;
  const expandedVideo = preview?.scope === markdownLinkScope ? preview.video : null;
  const openPreview = (
    scope: string,
    media: { file: FilePreviewSource } | { video: VideoPreviewSource },
  ) =>
    setPreview((current) => {
      const live = current?.scope === scope ? current : null;
      return {
        scope,
        file: "file" in media ? media.file : (live?.file ?? null),
        video: "video" in media ? media.video : (live?.video ?? null),
      };
    });
  const closeFilePreview = () =>
    setPreview((current) => (current === null ? null : { ...current, file: null }));
  const closeVideoPreview = () =>
    setPreview((current) => (current === null ? null : { ...current, video: null }));
  const fileShareSourceIdentifier = useId();
  const shareFileChip = useFileChipShare(
    props.environmentId,
    props.threadId,
    fileShareSourceIdentifier,
  );
  const horizontalPadding = clubConversation ? clubMobileSpacing.page : splitLayout ? 20 : 16;
  const contentLeftInset = props.contentSideInsets?.left ?? 0;
  const contentRightInset = props.contentSideInsets?.right ?? 0;
  const usableViewportWidth =
    viewportWidth === null
      ? null
      : Math.max(0, viewportWidth - contentLeftInset - contentRightInset);
  const contentHorizontalPadding =
    usableViewportWidth === null
      ? horizontalPadding
      : deriveCenteredContentHorizontalPadding({
          viewportWidth: usableViewportWidth,
          maxContentWidth: props.contentMaxWidth ?? null,
          minimumPadding: horizontalPadding,
        });
  const contentWidth =
    usableViewportWidth === null
      ? null
      : Math.max(0, usableViewportWidth - contentHorizontalPadding * 2);
  const userBubbleMaxWidth =
    contentWidth === null
      ? undefined
      : clubConversation
        ? computeClubBubbleWidths({ contentWidth, showOwnAvatar }).self
        : contentWidth * 0.85;
  const markdownContentWidth =
    contentWidth === null
      ? 0 // Markdown images can measure their container directly.
      : Math.max(0, contentWidth - (clubConversation ? 4 : ASSISTANT_ROW_HORIZONTAL_PADDING * 2));
  const reviewCommentBubbleWidth =
    contentWidth === null ? undefined : Math.min(Math.max(280, contentWidth * 0.85), contentWidth);
  const barInset = useBarInset();
  const columnTopInset = useContentTopInset();
  // Reserve this space in the list header so native scroll offsets start at zero.
  const topContentInset =
    (Platform.OS === "ios" && props.usesAutomaticContentInsets ? barInset : columnTopInset) +
    (props.extraTopInset ?? 0);
  const bottomContentInset = props.contentBottomInset ?? 18;

  const theme = useUniwindTheme();
  const iconSubtleColor = clubConversation ? clubPalette.muted : theme["--color-icon-subtle"];
  const { buttonSize: androidButtonSize, smallIconSize: androidIconSize } =
    useAndroidControlSizing();
  const replyActionSize = useMemo(
    () =>
      Platform.OS === "android"
        ? { button: androidButtonSize, icon: androidIconSize }
        : { button: 28, icon: 13 },
    [androidButtonSize, androidIconSize],
  );
  const screenColor = clubConversation ? clubPalette.canvas : theme["--color-screen"];
  // 私聊里自己的气泡与群聊真人气泡同色。
  const userBubbleColor = clubConversation ? clubPalette.humanBubble : theme["--color-user-bubble"];
  const [clubSelectionText, setClubSelectionText] = useState<string | null>(null);
  const openSkillInstructions = (path: string) => {
    void Haptics.selectionAsync();
    navigation.navigate("ThreadFile", {
      environmentId: String(props.environmentId),
      threadId: String(props.threadId),
      path: fileRoutePathSegments(path),
    });
  };
  const resolveLinkedThread = (href: string) => {
    const link = parseThreadLinkHref(href);
    if (!link) return null;
    const resolved = resolveThreadLink(
      (atom) => appAtomRegistry.get(atom),
      link,
      props.environmentId,
    );
    if (resolved !== null || link.environmentId !== null) return resolved;
    // A v1 link names no environment, so it falls back to this message's.
    return scopeThreadRef(props.environmentId, link.threadId);
  };
  // The file a chat link names: in this workspace, else in the one other project that has it.
  const findFileLinkTarget = async (
    linkPath: string,
    path: string,
    signal: AbortSignal,
    reply: MarkdownLinkReply | undefined,
  ): Promise<string> => {
    const relativePath = resolveWorkspaceRelativeFilePath(props.workspaceRoot, path);
    if (
      !props.workspaceRoot ||
      !relativePath ||
      /[\\/]$/.test(linkPath) ||
      workspaceLinkLookupQuery(linkPath, props.workspaceRoot) === null ||
      !readEnvironmentScope(props.environmentId, AuthFilesystemReadScope)
    ) {
      return relativePath ?? path;
    }
    const workspaceRoot = props.workspaceRoot;
    const originalPath = resolveWorkspaceFilePath(workspaceRoot, relativePath);
    const queryOptions = { signal, reportFailure: false, reportDefect: false };
    const searchRoot = (root: string) =>
      executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.searchEntries({
          environmentId: props.environmentId,
          input: {
            cwd: root,
            query: workspaceLinkLookupQuery(relativePath, root) ?? relativePath,
            kind: "file",
            limit: WORKSPACE_BASENAME_LOOKUP_LIMIT,
          },
        }),
        queryOptions,
      ).then((result) => ({
        root,
        entries: result._tag === "Success" ? result.value.entries : [],
      }));
    const metadataOf = (target: string) =>
      executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.fileMetadata({
          environmentId: props.environmentId,
          input: { path: target },
        }),
        queryOptions,
      );
    const lookup = async () => {
      const own = await searchRoot(workspaceRoot);
      let match = pickWorkspaceLinkMatch(relativePath, workspaceRoot, own.entries);
      const otherProject = match === null;
      if (otherProject) {
        const threadProjectId = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(
            scopeThreadRef(props.environmentId, props.threadId),
          ),
        )?.projectId;
        const otherRoots = appAtomRegistry
          .get(environmentProjects.projectsAtom)
          .flatMap((project) =>
            project.environmentId === props.environmentId &&
            project.id !== threadProjectId &&
            project.workspaceRoot !== workspaceRoot
              ? [project.workspaceRoot]
              : [],
          );
        match =
          otherRoots.length === 0
            ? null
            : pickProjectLinkMatch(relativePath, await Promise.all(otherRoots.map(searchRoot)));
      }
      if (match === null && reply !== undefined && !signal.aborted) {
        // No project has the file, so it opens where the agent last worked, as written.
        const agentRoots = agentWorkingDirectories(
          appAtomRegistry.get(
            environmentThreadDetails.quietThreadAtom(
              scopeThreadRef(props.environmentId, props.threadId),
            ),
          )?.projection.visibleTurnItems ?? [],
          reply,
        ).filter((root) => root !== workspaceRoot);
        const agentPaths = agentRoots.map((root) => resolveWorkspaceFilePath(root, relativePath));
        if (agentPaths.length === 0) return relativePath;
        const [original, ...found] = await Promise.all(
          [originalPath, ...agentPaths].map(metadataOf),
        );
        if (original?._tag !== "Success" || original.value !== null) return relativePath;
        const index = found.findIndex(
          (result) => result._tag === "Success" && result.value?.kind === "file",
        );
        const literal = agentPaths[index];
        if (literal !== undefined || !needsWorkspaceBasenameLookup(relativePath)) {
          return literal ?? relativePath;
        }
        return (
          (await findAgentDirectoryMatch(relativePath, agentRoots, searchRoot)) ?? relativePath
        );
      }
      if (!match || match === relativePath || signal.aborted) return relativePath;
      const metadata = await metadataOf(originalPath);
      // Another project's file never replaces a thread-local file the search missed.
      return metadata._tag === "Success" &&
        (needsWorkspaceBasenameLookup(relativePath) && !otherProject
          ? metadata.value?.kind !== "directory"
          : metadata.value === null)
        ? match
        : relativePath;
    };
    return lookup().catch(() => relativePath);
  };
  const onMarkdownLinkPress = (
    href: string,
    imageEmbed = false,
    reply?: MarkdownLinkReply,
    withGallery?: (source: FilePreviewSource) => FilePreviewSource,
  ) => {
    markdownLinkRequest.current?.abort();
    const request = new AbortController();
    markdownLinkRequest.current = request;
    const skill = enrichedSkillReference(href, props.skills);
    if (skill) {
      const instructionsPath = enrichedSkillInstructionsPath(skill);
      if (instructionsPath) openSkillInstructions(instructionsPath);
      return;
    }
    // Safari would open the phone's own localhost, so these open on the device by default.
    const deviceUrl = deviceLoopbackUrl(href);
    if (deviceUrl) {
      openLocalPreview(
        { environmentId: String(props.environmentId), threadId: String(props.threadId) },
        deviceUrl,
      );
      return;
    }
    if (parseThreadLinkHref(href)) {
      const target = resolveLinkedThread(href);
      if (target) {
        openLinkedThread({
          environmentId: String(target.environmentId),
          threadId: String(target.threadId),
        });
      }
      return;
    }
    const media = resolveMarkdownMediaPreview(href, {
      environmentId: props.environmentId,
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
      imageEmbed,
    });
    if (media && media.kind !== "file") {
      void Haptics.selectionAsync();
      const scope = markdownLinkScope;
      const openMediaPreview = () => {
        if (request.signal.aborted) return;
        openPreview(
          scope,
          media.kind === "video"
            ? { video: media.source }
            : { file: withGallery ? withGallery(media.source) : media.source },
        );
      };
      const resource = "resource" in media.source ? media.source.resource : null;
      const mediaPath = resource && "path" in resource ? resource.path : null;
      if (
        typeof mediaPath === "string" &&
        readEnvironmentScope(props.environmentId, AuthFilesystemReadScope)
      ) {
        void executeAtomQuery(
          appAtomRegistry,
          projectEnvironment.fileMetadata({
            environmentId: props.environmentId,
            input: { path: mediaPath },
          }),
          { signal: request.signal, reportFailure: false, reportDefect: false },
        ).then((result) => {
          if (request.signal.aborted) return;
          if (result._tag === "Success" && result.value?.kind === "directory") {
            navigation.navigate("ThreadFile", {
              environmentId: String(props.environmentId),
              threadId: String(props.threadId),
              path: fileRoutePathSegments(mediaPath),
            });
          } else openMediaPreview();
        }, openMediaPreview);
      } else openMediaPreview();
      return;
    }

    const presentation = resolveMarkdownLinkPresentation(href);
    if (presentation.kind === "file") {
      const path = resolveFileLinkPath(props.workspaceRoot, presentation.path);
      if (path === null) return;
      void findFileLinkTarget(presentation.path, path, request.signal, reply).then((target) => {
        if (request.signal.aborted) return;
        void Haptics.selectionAsync();
        navigation.navigate("ThreadFile", {
          environmentId: String(props.environmentId),
          threadId: String(props.threadId),
          path: fileRoutePathSegments(target),
          ...(presentation.line ? { line: String(presentation.line) } : {}),
        });
      });
      return;
    }

    if (presentation.href) {
      if (/^https?:\/\//i.test(presentation.href) && isPdfFile({ name: presentation.href })) {
        openPreview(markdownLinkScope, {
          file: { kind: "pdf", uri: presentation.href, name: "Document.pdf" },
        });
        return;
      }
      void openPullRequest(presentation.href);
    }
  };
  const resolveImageSource = useMarkdownImageSource({
    environmentId: props.environmentId,
    threadId: props.threadId,
    workspaceRoot: props.workspaceRoot ?? null,
  });
  const markdownLinkHandlers: MarkdownLinkHandlers = {
    fileEmbedLabel: (href, standalone) =>
      markdownFileEmbedLabel(
        href,
        {
          environmentId: props.environmentId,
          threadId: props.threadId,
          workspaceRoot: props.workspaceRoot,
        },
        standalone,
      ),
    onLinkPress: (href, reply) => onMarkdownLinkPress(href, false, reply),
    linkCustomization: enrichedThreadLinkCustomization,
    onImagePress: (href, withGallery) => onMarkdownLinkPress(href, true, undefined, withGallery),
    resolveImageSource,
    fileContextMenu: (href) => {
      const skill = enrichedSkillReference(href, props.skills);
      if (skill) {
        return {
          title: formatProviderSkillDisplayName(skill),
          actions: [
            {
              id: "open-skill",
              title: gt("View instructions"),
              disabled: !enrichedSkillInstructionsPath(skill),
            },
            { id: "copy-skill", title: gt("Copy skill") },
          ],
        };
      }
      const thread = resolveLinkedThread(href);
      if (thread) {
        const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(thread));
        const isTask = shell?.club?.kind === "task";
        const clubAgents =
          shell?.club?.kind === "dm"
            ? appAtomRegistry.get(serverEnvironment.configValueAtom(thread.environmentId))?.settings
                .clubAgents
            : undefined;
        const title = shell
          ? isTask
            ? clubTaskTitle(shell.title, shell.source.taskNumber, m)
            : resolveClubThreadTitle(shell, clubAgents)
          : gt("Thread");
        return {
          title,
          actions: [
            { id: "open-thread", title: isTask ? gt("Open task") : gt("Open thread") },
            { id: "copy-thread-link", title: gt("Copy link") },
          ],
        };
      }
      // The environment's localhost, which this device can only reach through the tunnel.
      if (deviceLoopbackUrl(href)) {
        return {
          title: href,
          actions: [
            { id: "open-on-device", title: gt("Open on this device") },
            { id: "copy-link", title: gt("Copy link") },
          ],
        };
      }
      const target = resolveFileChipTarget(href, props.workspaceRoot);
      return target ? fileChipMenu(target) : undefined;
    },
    onFileContextMenuAction: (href, actionId, reply) => {
      const skill = enrichedSkillReference(href, props.skills);
      if (skill) {
        const instructionsPath = enrichedSkillInstructionsPath(skill);
        if (actionId === "open-skill" && instructionsPath) openSkillInstructions(instructionsPath);
        else if (actionId === "copy-skill") {
          cancelPendingWorkRowCopy();
          copyTextWithHaptic(`$${skill.name}`);
        }
        return;
      }
      const thread = resolveLinkedThread(href);
      if (thread) {
        if (actionId === "open-thread") onMarkdownLinkPress(href);
        else if (actionId === "copy-thread-link") {
          cancelPendingWorkRowCopy();
          copyTextWithHaptic(hostedThreadLink(thread));
        }
        return;
      }
      const deviceUrl = deviceLoopbackUrl(href);
      if (deviceUrl) {
        if (actionId === "open-on-device") {
          markdownLinkRequest.current?.abort();
          openLocalPreview(
            { environmentId: String(props.environmentId), threadId: String(props.threadId) },
            deviceUrl,
          );
        } else if (actionId === "copy-link") {
          cancelPendingWorkRowCopy();
          copyTextWithHaptic(href);
        }
        return;
      }
      const target = resolveFileChipTarget(href, props.workspaceRoot);
      if (!target) return;
      switch (actionId) {
        case "copy-full-path":
        case "copy-relative-path": {
          const presentation = resolveMarkdownLinkPresentation(href);
          const path =
            presentation.kind === "file"
              ? resolveFileLinkPath(props.workspaceRoot, presentation.path)
              : null;
          if (presentation.kind !== "file" || path === null) return;
          cancelPendingWorkRowCopy();
          markdownLinkRequest.current?.abort();
          const request = new AbortController();
          markdownLinkRequest.current = request;
          void findFileLinkTarget(presentation.path, path, request.signal, reply).then((found) => {
            if (request.signal.aborted) return;
            const fullPath =
              props.workspaceRoot && !isAbsolutePath(found)
                ? resolveWorkspaceFilePath(props.workspaceRoot, found)
                : found;
            const clipboardPath = fileChipClipboardPath(
              {
                ...target,
                ...(target.fullPath ? { fullPath } : {}),
                ...(target.relativePath
                  ? {
                      relativePath:
                        resolveWorkspaceRelativeFilePath(props.workspaceRoot, fullPath) ??
                        target.relativePath,
                    }
                  : {}),
              },
              actionId,
            );
            if (clipboardPath !== undefined) copyTextWithHaptic(clipboardPath);
          });
          return;
        }
        case "open-file":
          onMarkdownLinkPress(href, false, reply);
          return;
        case "save":
          shareFileChip(target);
          return;
      }
    },
  };
  const renderMarkdownImage: MarkdownImageRenderer = (image) => {
    const media = resolveMarkdownMediaPreview(image.href, {
      environmentId: props.environmentId,
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
      imageEmbed: true,
    });
    if (media?.kind === "video") {
      return (
        <ThreadMarkdownVideo
          key={image.href}
          source={{ ...media.source, name: image.alt ?? media.source.name }}
          onPlaybackStart={onInlinePlaybackStart}
        />
      );
    }
    if (media?.kind === "audio") {
      return (
        <ThreadInlineFilePreview
          key={image.href}
          source={media.source}
          onOpen={() => onMarkdownLinkPress(image.href, true)}
          onPlaybackStart={onInlinePlaybackStart}
        />
      );
    }
    const fileLink = resolveMarkdownLinkPresentation(image.href);
    if (
      (media && (media.kind === "pdf" || media.kind === "document" || media.kind === "file")) ||
      (fileLink.kind === "file" && fileLink.line !== undefined)
    ) {
      const name =
        media?.source.name ?? (fileLink.kind === "file" ? fileLink.label : gt("Open file"));
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={gt("Open {name}", { name })}
          onPress={() => onMarkdownLinkPress(image.href, true)}
          style={{
            color: markdownStyles.assistant.nativeTextStyle.linkColor,
            fontSize: markdownStyles.assistant.nativeTextStyle.fontSize,
            lineHeight: markdownStyles.assistant.nativeTextStyle.lineHeight,
          }}
        >
          {name}
        </Text>
      );
    }
    const imageSource = classifyMarkdownImageSource(image.href, props.workspaceRoot ?? null);
    if (imageSource._tag === "Direct") {
      return (
        <ThreadMarkdownImageView
          uri={normalizeNativeMarkdownUrl(imageSource.uri)}
          sourceKey={imageSource.uri}
          format={
            /\.svg(?:[?#]|$)/i.test(imageSource.uri) ||
            imageSource.uri.startsWith("data:image/svg+xml")
              ? "svg"
              : undefined
          }
          unavailable={false}
          alt={image.alt}
          actionsSource={media?.source.actionsSource}
          onPressPreview={onPressPreview}
        />
      );
    }
    if (imageSource._tag === "Blocked") {
      return <ThreadMarkdownImageUnavailable alt={image.alt} />;
    }
    return (
      <ThreadMarkdownImage
        environmentId={props.environmentId}
        resource={{
          _tag: "media-file",
          threadId: props.threadId,
          path: imageSource.path,
        }}
        alt={image.alt}
        srcFragment={markdownImageSourceFragment(image.href)}
        actionsSource={media?.source.actionsSource}
        onPressPreview={onPressPreview}
      />
    );
  };
  const renderViewedImage: MarkdownImageRenderer = (image) => {
    const viewedImage = resolveViewedImageAsset(image.href, {
      threadId: props.threadId,
      workspaceRoot: props.workspaceRoot,
    });
    const media = viewedImage
      ? resolveMarkdownMediaPreview(image.href, {
          environmentId: props.environmentId,
          threadId: props.threadId,
          workspaceRoot: props.workspaceRoot,
          imageEmbed: true,
        })
      : null;
    const actionsSource = media?.source.actionsSource;
    return viewedImage ? (
      <ThreadMarkdownImage
        environmentId={props.environmentId}
        resource={viewedImage.resource}
        alt={viewedImage.alt}
        srcFragment={viewedImage.srcFragment}
        actionsSource={
          actionsSource && "resource" in actionsSource
            ? { ...actionsSource, resource: viewedImage.resource }
            : undefined
        }
        onPressPreview={onPressPreview}
      />
    ) : null;
  };
  const markdownStyles = useMarkdownStyles(clubConversation);
  const renderReasoning = (text: string) => (
    <AssistantMarkdownContent
      markdown={text}
      environmentId={props.environmentId}
      markdownStyles={markdownStyles.assistant}
      linkHandlers={markdownLinkHandlers}
      renderImage={renderMarkdownImage}
      skills={props.skills}
    />
  );
  const reviewCommentColors = useReviewCommentColors();
  const unsettledTurnId = threadFeedRunIsUnsettled(props.latestRun) ? props.latestRun.runId : null;
  const compactionLabelsByEntryId = useMemo(
    () => threadFeedCompactionLabels(props.feed, m),
    [props.feed, m],
  );
  // LegendList does not invalidate visible rows when only the renderItem closure changes.
  // Include turn completion so unchanged message rows reveal their footer and spacing
  // even when the final message update arrives before the turn settles.
  // One sheet for the setup's card, chip, and summary row, so it stays open as setup moves between them.
  const [setupDetailsThreadId, setSetupDetailsThreadId] = useState<string | null>(null);
  const setupDetailsOpen = setupDetailsThreadId === props.threadId && !!props.worktreeSetup;
  const openSetupDetails = () => setSetupDetailsThreadId(props.threadId);
  const listAppearanceData = {
    gt,
    syncing: props.syncing,
    setupDetailsOpen,
    disclosureLayout,
    reduceMotion,
    onCiteAssistantText: props.onCiteAssistantText,
    formatMessageTime,
    worktreeSetup: props.worktreeSetup,
    preparingWorktree: props.preparingWorktree,
    dispatchingMessageId: props.dispatchingMessageId,
    pendingDeliveryLabel: props.pendingDeliveryLabel,
    unsettledTurnId,
    copiedRowId,
    expandedWorkGroups,
    expandedWorkRows,
    workRowSizing,
    iconSubtleColor,
    markdownStyles,
    reviewCommentColors,
    themeAppearance,
    userBubbleColor,
    viewportWidth,
    contentWidth,
    skills: props.skills,
    workflowOpening,
    clubConversation,
    clubPalette,
    clubOwnAvatar,
    clubAgentId: props.clubAgentId,
    clubAgent: props.clubAgentId ? props.clubAgents?.[props.clubAgentId] : undefined,
  };
  const reportHeaderMaterialVisibility = (visible: boolean) => {
    if (headerMaterialVisibleRef.current === visible) {
      return;
    }
    headerMaterialVisibleRef.current = visible;
    onHeaderMaterialVisibilityChange?.(visible);
  };
  const feedThreadKey = scopedThreadKey(props.environmentId, props.threadId);
  const landing = useLegendListLanding(feedThreadKey, props.feed.length > 0);
  const { settling } = landing;
  const earlierLoadInFlightRef = useRef(false);
  const lastAutoLoadAnchorRef = useRef<string | null>(null);
  const lastScrollOffsetYRef = useRef<number | null>(null);
  const activeFeedThreadKeyRef = useRef(feedThreadKey);
  const currentOldestFeedKey = props.feed[0]?.id ?? null;
  const latestOldestFeedKeyRef = useRef<string | null>(currentOldestFeedKey);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets scroll-top auto-load guards when switching threads
  useEffect(() => {
    activeFeedThreadKeyRef.current = feedThreadKey;
    earlierLoadInFlightRef.current = false;
    lastAutoLoadAnchorRef.current = null;
    lastScrollOffsetYRef.current = null;
  }, [feedThreadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest oldest feed key synced for async completion and clears dedupe once the anchor advances
  useLayoutEffect(() => {
    latestOldestFeedKeyRef.current = currentOldestFeedKey;
    if (
      lastAutoLoadAnchorRef.current !== null &&
      currentOldestFeedKey !== lastAutoLoadAnchorRef.current
    ) {
      lastAutoLoadAnchorRef.current = null;
    }
  }, [currentOldestFeedKey]);

  const triggerLoadEarlier = (manual = false): Promise<void> | undefined => {
    const controls = props.historyControls;
    if (!controls || !controls.hasMoreHistory || controls.loading) return undefined;
    if (!manual && controls.error !== null) return undefined;
    if (earlierLoadInFlightRef.current) return undefined;
    const attemptedAnchorKey = currentOldestFeedKey;
    if (
      !manual &&
      attemptedAnchorKey !== null &&
      lastAutoLoadAnchorRef.current === attemptedAnchorKey
    ) {
      return undefined;
    }
    const targetFeedThreadKey = feedThreadKey;
    earlierLoadInFlightRef.current = true;
    lastAutoLoadAnchorRef.current = manual ? null : attemptedAnchorKey;
    let succeeded = true;
    return Promise.resolve(controls.onLoadEarlier())
      .catch(() => {
        succeeded = false;
      })
      .finally(() => {
        if (activeFeedThreadKeyRef.current !== targetFeedThreadKey) {
          return;
        }
        earlierLoadInFlightRef.current = false;
        lastAutoLoadAnchorRef.current = resolveAutoLoadAnchorAfterCompletion({
          succeeded,
          attemptedAnchorKey,
          currentAnchorKey: latestOldestFeedKeyRef.current,
        });
      });
  };

  const reportMetrics = (ready: boolean) => {
    const state = listRef.current?.getState();
    if (!state) return;
    landing.reportMetrics(state, ready, Boolean(props.jumpToMessageId));
    // Offset 0 before the first positioning, and the gaps while rows measure in, are not the
    // user leaving the end; only a scroll away stops end following.
    onIsAtEndChange?.(settling || state.isAtEnd || state.isFollowingEnd);
  };
  const handleMetricsChange = () => reportMetrics(landing.loaded);
  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offsetY = event.nativeEvent.contentOffset.y;
    const previousOffsetY = lastScrollOffsetYRef.current;
    lastScrollOffsetYRef.current = offsetY;
    reportHeaderMaterialVisibility(offsetY > 6);
    handleMetricsChange();
    const listViewportHeight = event.nativeEvent.layoutMeasurement.height || viewportHeight;
    if (
      shouldRearmTopHistoryAutoLoad({
        offsetY,
        viewportHeight: listViewportHeight,
        topInset: topContentInset,
        lastAttemptedAnchorKey: lastAutoLoadAnchorRef.current,
      })
    ) {
      lastAutoLoadAnchorRef.current = null;
    }
    const listState = listRef.current?.getState();
    if (
      shouldTriggerTopHistoryLoad({
        enabled: autoLoadEarlierHistory && !props.jumpToMessageId,
        settling,
        hasMore: props.historyControls?.hasMoreHistory === true,
        loading: props.historyControls?.loading === true || earlierLoadInFlightRef.current,
        hasError:
          props.historyControls?.error !== null && props.historyControls?.error !== undefined,
        isFollowingEnd: listState?.isFollowingEnd === true,
        offsetY,
        previousOffsetY,
        viewportHeight: listViewportHeight,
        topInset: topContentInset,
        currentAnchorKey: currentOldestFeedKey,
        lastAttemptedAnchorKey: lastAutoLoadAnchorRef.current,
      })
    ) {
      void triggerLoadEarlier(false);
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the list's end state to report it to the parent
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    handleMetricsChange();
    const stops = [
      state.listen("isAtEnd", handleMetricsChange),
      state.listen("isFollowingEnd", handleMetricsChange),
      state.listen("totalSize", handleMetricsChange),
      state.listen("footerSize", handleMetricsChange),
      state.listen("headerSize", handleMetricsChange),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [listRef, handleMetricsChange]);
  const [workGroupScrollPositions] = useState(
    () => new Map<string, ThreadWorkGroupScrollPosition>(),
  );

  // Opening at a message: once the filled list has loaded, the render that sees
  // the jump unfolds a run hiding the message and stops following the end, so
  // the committed list holds the target row with end maintenance off.
  const { jumpToMessageId } = props;
  const jumpReady = !!jumpToMessageId && landing.loaded;
  if (jumpReady && revealedMessageId !== jumpToMessageId) {
    setInteractionState((current) => ({ ...current, revealedMessageId: jumpToMessageId }));
  }
  const [appendPendingTurn] = useState(createPendingTurnAppender);
  const rawPresentedFeed = appendGuestPendingMessages(
    appendPendingTurn(
      useThreadFeedPresentation(props, expandedTurnIds, expandedWorkGroups, revealedMessageId),
      { zen: props.toolCallVisibility === "zen", pendingLabel: props.pendingDeliveryLabel },
      m,
    ),
    guestShare,
    m,
  );
  const clubPrimaryLiveState =
    clubConversation && props.clubAgentId !== undefined
      ? isClubPrimaryThreadLive({
          latestRun: props.latestRun,
          activeWorkStartedAt: props.activeWorkStartedAt,
        })
      : { isWorking: false, isQueued: false };
  const hidePrimaryLiveFeedRows = clubPrimaryLiveState.isWorking || clubPrimaryLiveState.isQueued;
  const presentedFeed = (() => {
    if (!hidePrimaryLiveFeedRows) return rawPresentedFeed;
    const hiddenLiveWorkGroupIds = new Set<string>();
    const filtered: ThreadFeedRow[] = [];
    for (const entry of rawPresentedFeed) {
      if (entry.type === "thinking") continue;
      if (entry.type === "work-toggle" && (entry.live || entry.shimmer)) {
        hiddenLiveWorkGroupIds.add(entry.groupId);
        continue;
      }
      if (entry.type === "activity-group") {
        if (
          entry.id.startsWith("work-details:") &&
          hiddenLiveWorkGroupIds.has(entry.id.slice("work-details:".length))
        ) {
          continue;
        }
        const single = entry.activities.length === 1 ? entry.activities[0] : undefined;
        if (single?.live === true && single.groupStandIn !== undefined) {
          continue;
        }
      }
      filtered.push(entry);
    }
    return filtered.length > 0 ? filtered : rawPresentedFeed;
  })();
  const pendingFoldMessageId =
    presentedFeed.findLast((entry) => entry.type === "pending-fold")?.messageId ?? null;
  const jumpRunId =
    jumpReady &&
    !presentedFeed.some((entry) => entry.type === "message" && entry.id === jumpToMessageId)
      ? messageFoldRunId(props.feed, jumpToMessageId, presentedFeed)
      : null;
  if (jumpRunId && !expandedTurnIds.has(jumpRunId)) {
    setInteractionState((current) => ({
      ...current,
      expandedTurnIds: new Set(current.expandedTurnIds).add(jumpRunId),
    }));
  }
  const setupAnchorIndex = presentedFeed.findIndex(
    (entry) => entry.type === "message" && entry.message.role === "user",
  );
  // As on web, setup still running after the agent took the turn rides on the live Working row.
  const setupFoldRowId =
    props.worktreeSetup &&
    worktreeSetupHandedOff(props.worktreeSetup) &&
    props.worktreeSetup.snapshot.phase === "running"
      ? (presentedFeed.find(
          (entry, index) =>
            index > setupAnchorIndex &&
            entry.type === "run-fold" &&
            entry.workingSince !== undefined,
        )?.id ?? null)
      : null;
  const [groupFeed] = useState(createThreadFeedGrouping);
  const groupedFeed = groupFeed(presentedFeed, {
    clubTimeSeparators: clubConversation,
    workflowOpeningMessageId: workflowOpening?.messageId,
    setupAnchorIndex: props.worktreeSetup || props.preparingWorktree ? setupAnchorIndex : undefined,
  });
  const { contentInsetEndAdjustment } = props;
  const attachList = (list: LegendListRef | null) => {
    listRef.current = list;
    const bottom = contentInsetEndAdjustment.get();
    if (list && bottom > 0) list.reportContentInset({ bottom });
  };
  const jumpIndex = jumpReady
    ? presentedFeed.findIndex((entry) => entry.type === "message" && entry.id === jumpToMessageId)
    : null;
  const landJump = useEffectEvent((index: number) => {
    const list = listRef.current;
    if (!list) return;
    let cancelled = false;
    const viewPosition = 0.2;
    const positioning =
      index === -1
        ? undefined
        : list.scrollToIndex({
            index,
            viewPosition,
            // Align within the viewport below the header, which now scrolls with the list.
            viewOffset: topContentInset * (1 - viewPosition),
            animated: false,
          });
    void Promise.resolve(positioning).then(() => {
      if (!cancelled && listRef.current === list) props.onJumpedToMessage?.();
    });
    return () => {
      cancelled = true;
    };
  });
  // A jump can unfold a run; keep end maintenance off until its position settles.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native list to the jump target after the commit that rendered its row
  useEffect(() => {
    if (jumpIndex !== null) return landJump(jumpIndex);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Jumping to a different message whose row index is unchanged must still land the jump.
  }, [jumpToMessageId, jumpIndex]);

  const handleViewportLayout = (event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewportHeight((current) => (Math.abs(current - nextHeight) > 1 ? nextHeight : current));
  };

  const failedRunIds = failedFeedRunIds(props.feed, props.latestRun);
  const terminalAssistantMessageIds = (() => {
    const terminalIdsByTurn = new Map<RunId, string>();
    for (const entry of props.feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.runId) {
        terminalIdsByTurn.set(entry.message.runId, entry.message.id);
      }
    }
    return new Set(terminalIdsByTurn.values());
  })();
  // An interrupted run unfolds; a run that is no longer latest folds back.
  const [previousLatestRun, setPreviousLatestRun] = useState(props.latestRun);
  if (previousLatestRun !== props.latestRun) {
    setPreviousLatestRun(props.latestRun);
    const latest = props.latestRun;
    const previous = previousLatestRun;
    if (latest && previous) {
      if (latest.runId !== previous.runId) {
        if (expandedTurnIds.has(previous.runId)) {
          setInteractionState((current) => {
            const next = new Set(current.expandedTurnIds);
            next.delete(previous.runId);
            return { ...current, expandedTurnIds: next };
          });
        }
      } else if (previous.status === "running" && latest.status === "interrupted") {
        setInteractionState((current) => ({
          ...current,
          expandedTurnIds: new Set(current.expandedTurnIds).add(latest.runId),
        }));
      }
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears copy feedback, pending copy fetches, disclosure animation timers, and frames on unmount
  useEffect(
    () => () => {
      workRowCopyRef.current?.cancel();
      if (copyFeedbackTimeoutRef.current) clearTimeout(copyFeedbackTimeoutRef.current);
      if (disclosureMotionTimer.current !== null) clearTimeout(disclosureMotionTimer.current);
      if (disclosureSettleFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleFrameRef.current);
      }
      if (disclosureSettleSecondFrameRef.current !== null) {
        cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
      }
    },
    [],
  );

  const settleDisclosureAfterLayout = () => {
    if (disclosureSettleFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleFrameRef.current);
    }
    if (disclosureSettleSecondFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSettleSecondFrameRef.current);
    }
    disclosureSettleFrameRef.current = requestAnimationFrame(() => {
      disclosureSettleSecondFrameRef.current = requestAnimationFrame(() => {
        const motion = disclosureMotionRef.current;
        if (motion && !motion.playing) {
          const playing = { ...motion, playing: true };
          disclosureMotionRef.current = playing;
          setDisclosureLayout(playing);
          disclosureMotionTimer.current = setTimeout(
            () => {
              disclosureMotionRef.current = null;
              setDisclosureLayout(null);
              disclosureMotionTimer.current = null;
            },
            DISCLOSURE_DETAIL_DELAY_MS + DISCLOSURE_DETAIL_FADE_MS + 16,
          );
        }
        disclosureSettleFrameRef.current = null;
        disclosureSettleSecondFrameRef.current = null;
      });
    });
  };

  const preserveDisclosurePosition = (anchorKey: string | null) => {
    const list = listRef.current;
    const working = props.activeWorkStartedAt !== null || props.runlessWorkActive === true;
    // An anchor ends end-follow until the reader scrolls, so a streaming turn keeps the live end.
    if (anchorKey !== null && list && !(working && list.getState().isFollowingEnd)) {
      list.cancelScroll();
      list.anchorVisibleContent({ key: anchorKey });
    }
    if (list && anchorKey && !reduceMotion) {
      const state = list.getState();
      const anchorIndex = state.indexByKey(anchorKey);
      if (anchorIndex !== undefined) {
        const anchor = state.positionAtIndex(anchorIndex);
        const anchorTop = state.elementAtIndex(anchorIndex)?.getBoundingClientRect().top;
        const positions = new Map<string, number>();
        for (let i = state.startBuffered; i <= state.endBuffered; i++) {
          const item = groupedFeed[i];
          if (!item) continue;
          const displayed =
            disclosureMotionRef.current &&
            state.elementAtIndex(i)?.firstElementChild?.getBoundingClientRect().top;
          positions.set(
            item.id,
            displayed != null && anchorTop !== undefined
              ? displayed - anchorTop
              : state.positionAtIndex(i) - anchor,
          );
        }
        const motion = {
          positions,
          anchorIndex,
          anchorToEnd: (feedContentEnd(state) ?? anchor) - anchor,
          list,
          playing: false,
        };
        if (disclosureMotionTimer.current !== null) clearTimeout(disclosureMotionTimer.current);
        disclosureMotionRef.current = motion;
        setDisclosureLayout(motion);
        settleDisclosureAfterLayout();
      }
    }
  };

  const handleItemSizeChanged = () => {
    if (disclosureMotionRef.current && !disclosureMotionRef.current.playing) {
      settleDisclosureAfterLayout();
    }
  };

  const commitCopyWorkRow = (rowId: string, value: string) => {
    copyTextWithHaptic(value, {
      target: "thread-work-row",
      feedback: "selection",
    });
    setInteractionState((current) => ({ ...current, copiedRowId: rowId }));
    if (copyFeedbackTimeoutRef.current) {
      clearTimeout(copyFeedbackTimeoutRef.current);
    }
    copyFeedbackTimeoutRef.current = setTimeout(() => {
      setInteractionState((current) =>
        current.copiedRowId === rowId ? { ...current, copiedRowId: null } : current,
      );
      copyFeedbackTimeoutRef.current = null;
    }, 1200);
  };

  const onCopyWorkRow = (request: WorkRowCopyRequest) => {
    let coordinator = workRowCopyRef.current;
    if (coordinator === null) {
      coordinator = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
      workRowCopyRef.current = coordinator;
    }
    void coordinator.copy({
      ...request,
      resolve: m,
      onCopy: commitCopyWorkRow,
    });
  };

  const onToggleWorkGroup = (groupId: string, anchorKey?: string) => {
    preserveDisclosurePosition(anchorKey ?? `work-toggle:${groupId}`);
    setInteractionState((current) => ({
      ...current,
      expandedWorkGroups: {
        ...current.expandedWorkGroups,
        [groupId]: !(current.expandedWorkGroups[groupId] ?? false),
      },
    }));
  };

  // Lone rows share their group's disclosure state so opened details survive a second call joining.
  const onToggleWorkRow = (
    rowId: string,
    anchorKey?: string,
    groupId?: string,
    defaultExpanded?: boolean,
  ) => {
    preserveDisclosurePosition(anchorKey ?? null);
    setInteractionState((current) => {
      const expanded = !(current.expandedWorkRows[rowId] ?? defaultExpanded ?? false);
      return {
        ...current,
        expandedWorkRows: { ...current.expandedWorkRows, [rowId]: expanded },
        ...(groupId === undefined
          ? {}
          : { expandedWorkGroups: { ...current.expandedWorkGroups, [groupId]: expanded } }),
      };
    });
  };

  const onToggleUserMessage = (rowId: string, anchorKey: string) => {
    const list = listRef.current;
    if (expandedWorkRows[rowId] && list) {
      const anchor = list.anchorVisibleContent({ key: anchorKey, hold: false });
      const nextKey = groupedFeed[groupedFeed.findIndex((item) => item.id === anchorKey) + 1]?.id;
      // Once the message top is scrolled away, collapse toward it like the web: what follows stays put.
      if (anchor && anchor.offset > 0 && nextKey) {
        onToggleWorkRow(rowId, nextKey);
        return;
      }
    }
    onToggleWorkRow(rowId, anchorKey);
  };

  const onToggleTurnFold = (runId: RunId) => {
    preserveDisclosurePosition(`run-fold:${runId}`);
    setInteractionState((current) => {
      const next = new Set(current.expandedTurnIds);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
      }
      return { ...current, expandedTurnIds: next };
    });
  };

  const onPressPreview = (source: FilePreviewSource) => {
    markdownLinkRequest.current?.abort();
    openPreview(markdownLinkScope, { file: source });
  };
  const isClubWorkRow = (row: GroupedThreadFeedRow | undefined): boolean =>
    row !== undefined &&
    (row.type === "pending-fold" ||
      row.type === "run-fold" ||
      row.type === "work-toggle" ||
      row.type === "thinking" ||
      (row.type === "activity-group" &&
        !isCreatedThreadActivityGroup(row) &&
        !isLinkRequestActivityGroup(row) &&
        !isSecretRequestActivityGroup(row) &&
        !isClubConfirmRequestActivityGroup(row) &&
        !isLearnRequestActivityGroup(row) &&
        !isContextCompactionActivityGroup(row) &&
        !isContextHandoffActivityGroup(row)));

  const clubAgentIdForRow = (row: GroupedThreadFeedRow | undefined) =>
    clubPublicAssistantSource(row)?.agentId ?? props.clubAgentId;
  const clubWorkStartsAuthor = (
    row: GroupedThreadFeedRow,
    previous: GroupedThreadFeedRow | undefined,
  ) =>
    isClubWorkRow(row) &&
    (Boolean(row.clubTimeSeparatorAt) ||
      (!isClubWorkRow(previous) &&
        !(previous?.type === "message" && previous.message.role === "assistant")) ||
      clubAgentIdForRow(row) !== clubAgentIdForRow(previous));

  // Without this, every row above the viewport is assumed to be
  // estimatedItemSize tall, and scrolling up through unmeasured content
  // corrects each row's height as it mounts — the feed visibly jumps.
  const getFixedItemSize = (entry: GroupedThreadFeedRow, index: number) => {
    if (
      entry.type === "guest-pending" ||
      entry.clubTimeSeparatorAt ||
      index === setupAnchorIndex ||
      (clubConversation && (entry.type === "pending-fold" || entry.type === "run-fold"))
    ) {
      return undefined;
    }
    const clubWork = props.clubThread === true;
    if (clubWork && clubConversation && clubWorkStartsAuthor(entry, groupedFeed[index - 1])) {
      return undefined;
    }
    if (entry.type === "pending-fold") {
      return workRowSizing.fixedRowHeight === undefined
        ? undefined
        : resolveThreadFeedFixedItemSize("run-fold");
    }
    if (workRowSizing.fixedRowHeight === undefined || entry.checkpointSummary) {
      return undefined;
    }
    switch (entry.type) {
      case "run-fold":
        return entry.expanded && (entry.deferredWorkItemIds?.length ?? 0) > 0
          ? undefined
          : resolveThreadFeedFixedItemSize(entry.type);
      case "work-toggle":
        if (clubWork) {
          return entry.expanded || entry.hasFailure || entry.deferredWorkItemIds?.length
            ? undefined
            : workRowSizing.fixedClubRowHeight;
        }
        return entry.thought || (entry.expanded && (entry.deferredWorkItemIds?.length ?? 0) > 0)
          ? undefined
          : WORK_GROUP_TOGGLE_HEIGHT;
      case "thinking":
        return clubWork ? workRowSizing.fixedClubRowHeight : WORK_GROUP_TOGGLE_HEIGHT;
      case "activity-group":
        if (
          entry.activities[0]?.projectedItem.item.type === "subagent" ||
          entry.activities[0]?.projectedItem.item.type === "todo_list"
        ) {
          return undefined;
        }
        if (
          isContextCompactionActivityGroup(entry) ||
          isContextHandoffActivityGroup(entry) ||
          isCreatedThreadActivityGroup(entry)
        ) {
          return undefined;
        }
        if (
          entry.activities[0]?.groupedToolDetail &&
          entry.activities.every((activity) => activity.workEntry.itemType === "reasoning")
        ) {
          return undefined;
        }
        return entry.activities.some(
          (activity) => activity.prominent || expandedWorkRows[activity.id],
        ) ||
          (clubWork && entry.activities.some((activity) => activity.groupStandIn))
          ? undefined
          : collapsedWorkLogHeight(entry.activities, entry.continuesWorkLog);
      default:
        return undefined;
    }
  };
  // Clear fixed row sizes after LegendList receives the new text geometry.
  const { textSizeKey } = workRowSizing;
  const previousTextSizeKey = useRef(textSizeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears LegendList size caches after the commit that brings new row geometry
  useLayoutEffect(() => {
    if (previousTextSizeKey.current === textSizeKey) return;
    previousTextSizeKey.current = textSizeKey;
    listRef.current?.clearCaches({ mode: "sizes" });
  }, [textSizeKey, listRef]);

  const renderItem = (info: { item: GroupedThreadFeedRow; index: number }) => {
    const previousEntry = groupedFeed[info.index - 1];
    const nextEntry = groupedFeed[info.index + 1];
    const followedByCreatedThreadSummary =
      nextEntry?.type === "activity-group" &&
      isCreatedThreadActivityGroup(nextEntry) &&
      nextEntry.resourceSummary === true;
    // Android keeps its normal message layout. Only subagent groups share the Club author row.
    const clubRow =
      clubConversation ||
      (props.clubAgentId !== undefined &&
        info.item.type === "activity-group" &&
        info.item.activities[0]?.projectedItem.item.type === "subagent");
    const clubSource = clubPublicAssistantSource(info.item);
    const clubAssistantAgentId = clubSource?.agentId ?? (clubRow ? props.clubAgentId : undefined);
    const clubAgents = clubRow ? props.clubAgents : undefined;
    const previousAgentId = clubAgentIdForRow(previousEntry);
    const nextAgentId = clubAgentIdForRow(nextEntry);
    const knownAssistantAgent =
      clubAssistantAgentId &&
      !clubSource?.external &&
      clubAgents &&
      Object.hasOwn(clubAgents, clubAssistantAgentId)
        ? clubAgents[clubAssistantAgentId]
        : undefined;
    const clubAssistantAgent =
      knownAssistantAgent ??
      (clubSource?.authorName
        ? {
            name: clubSource.authorName,
            ...(clubSource.authorAvatarUrl ? { avatarUrl: clubSource.authorAvatarUrl } : {}),
          }
        : undefined);
    const previousWasSameAgentAssistant =
      previousEntry?.type === "message" &&
      previousEntry.message.role === "assistant" &&
      previousAgentId === clubAssistantAgentId &&
      !info.item.clubTimeSeparatorAt &&
      (info.item.type !== "message" ||
        Date.parse(info.item.message.createdAt) - Date.parse(previousEntry.message.createdAt) <=
          120_000);
    const previousWasSameAgentWork =
      isClubWorkRow(previousEntry) &&
      previousAgentId === clubAssistantAgentId &&
      !info.item.clubTimeSeparatorAt;
    const clubAssistantStartsGroup = !previousWasSameAgentAssistant && !previousWasSameAgentWork;
    const clubAssistantBubbleGroupedWithPrevious = previousWasSameAgentAssistant;
    const clubAssistantContinuesGroup =
      info.item.type === "message" &&
      info.item.message.role === "assistant" &&
      nextEntry?.type === "message" &&
      nextEntry.message.role === "assistant" &&
      nextAgentId === clubAssistantAgentId &&
      !nextEntry.clubTimeSeparatorAt &&
      Date.parse(nextEntry.message.createdAt) - Date.parse(info.item.message.createdAt) <= 120_000;
    return (
      <DisclosureRow
        key={info.item.id}
        itemKey={info.item.id}
        index={info.index}
        layout={disclosureLayout}
        // Messages waiting to send are this device's own, so they stay clear.
        dimmed={
          props.syncing === true &&
          info.item.type !== "guest-pending" &&
          info.item.type !== "pending-fold" &&
          info.item.pendingMessage === undefined
        }
      >
        <MessageImageGalleryScope
          entry={info.item}
          environmentId={props.environmentId}
          threadId={props.threadId}
          workspaceRoot={props.workspaceRoot}
        >
          <ThreadMediaVisibility rowId={info.item.id} setRetainedRowId={setRetainedMediaRowId}>
            {info.item.clubTimeSeparatorAt ? (
              <ClubChatTimeSeparator timestamp={info.item.clubTimeSeparatorAt} />
            ) : null}
            {info.item.type === "message" &&
            info.item.message.projectedItem?.item.type === "user_message" &&
            info.item.message.projectedItem.item.freshContext ? (
              <ThreadContextDivider
                label={
                  clubConversation
                    ? gt("New session · Messages above are not in context")
                    : gt("New session")
                }
                icon="arrow.clockwise"
                iconColor={iconSubtleColor}
              />
            ) : null}
            {info.item.type === "message" &&
            !isCompactionCommandFeedEntry(info.item) &&
            info.item.message.projectedItem?.item.type === "user_message" &&
            info.item.message.projectedItem.item.modelSwitch ? (
              <ThreadModelSwitchDivider
                environmentId={props.environmentId}
                modelSwitch={info.item.message.projectedItem.item.modelSwitch}
                iconColor={iconSubtleColor}
              />
            ) : null}
            {renderFeedEntry(info, {
              m,
              clubConversation: clubRow,
              clubThread: props.clubThread,
              onQuoteResponse: props.onQuoteResponse,
              onSelectClubMessageText: setClubSelectionText,
              onAnswerClubConfirmRequest: props.onAnswerClubConfirmRequest,
              onAnswerClubLearnRequest: props.onAnswerClubLearnRequest,
              onOpenClubThread: props.onOpenClubThread,
              clubPalette,
              clubAssistantStartsGroup,
              clubAssistantContinuesGroup,
              clubAssistantBubbleGroupedWithPrevious,
              clubProcessStartsAuthor: clubRow && clubWorkStartsAuthor(info.item, previousEntry),
              clubAssistantAgentId,
              clubAssistantAgent,
              clubAgents,
              clubSelfName,
              hubRoomSnapshot,
              clubOwnAvatar,
              isActiveRun:
                props.activeWorkStartedAt !== null &&
                info.item.type === "activity-group" &&
                info.item.runId !== null &&
                info.item.runId === props.latestRun?.runId,
              followedByCreatedThreadSummary,
              userMessageGrouping: info.item.userMessageGrouping,
              formatMessageTime,
              environmentId: props.environmentId,
              dispatchingMessageId: props.dispatchingMessageId,
              pendingDeliveryLabel: props.pendingDeliveryLabel,
              pendingFoldMessageId,
              setupFoldRowId,
              worktreeSetup: props.worktreeSetup,
              setupDetailsOpen,
              onOpenSetupDetails: openSetupDetails,
              onEditPendingMessage: props.onEditPendingMessage,
              onUseArtifactTemplate: props.onUseArtifactTemplate,
              onCiteAssistantText: props.onCiteAssistantText,
              threadId: props.threadId,
              copiedRowId,
              expandedWorkRows,
              workRowSizing,
              workGroupScrollPositions,
              terminalAssistantMessageIds,
              unsettledTurnId,
              compactionLabelsByEntryId,
              failedRunIds,
              onCancelPendingWorkRowCopy: cancelPendingWorkRowCopy,
              onCopyWorkRow,
              onToggleWorkGroup,
              onToggleWorkRow,
              onToggleUserMessage,
              onToggleTurnFold,
              onOpenTurnDiff,
              onPressPreview,
              onPlaybackStart: onInlinePlaybackStart,
              markdownLinkHandlers,
              renderMarkdownImage,
              renderViewedImage,
              renderReasoning,
              iconSubtleColor,
              replyActionSize,
              screenColor,
              userBubbleColor,
              markdownStyles,
              reviewCommentColors,
              reviewCommentBubbleWidth,
              themeAppearance,
              duoColumns,
              userBubbleMaxWidth,
              markdownContentWidth,
              contentWidth,
              threadTitle: props.threadTitle,
              skills: props.skills,
              workspaceRoot: props.workspaceRoot,
              workflowOpening,
            })}
            {props.worktreeSetup && info.index === setupAnchorIndex ? (
              <WorktreeSetupCard
                key={props.threadId}
                {...props.worktreeSetup}
                detailsOpen={setupDetailsOpen}
                onOpenDetails={openSetupDetails}
              />
            ) : props.preparingWorktree && info.index === setupAnchorIndex ? (
              <WorktreePreparingHeader />
            ) : null}
          </ThreadMediaVisibility>
        </MessageImageGalleryScope>
      </DisclosureRow>
    );
  };

  if (props.contentPresentation.kind === "unavailable" && props.queuedMessages.length === 0) {
    return (
      <View className="flex-1" onLayout={handleViewportLayout}>
        <View style={{ flex: 1, marginLeft: contentLeftInset, marginRight: contentRightInset }}>
          <ThreadFeedPlaceholder
            title={props.contentPresentation.title}
            detail={props.contentPresentation.detail}
            topInset={topContentInset}
            bottomInset={bottomContentInset}
            horizontalPadding={contentHorizontalPadding}
          />
        </View>
      </View>
    );
  }

  return (
    <PresentationSource identifier={fileShareSourceIdentifier} style={{ flex: 1 }}>
      <View
        className="flex-1"
        style={clubConversation ? { backgroundColor: clubPalette.canvas } : undefined}
        onLayout={handleViewportLayout}
      >
        {/* In a split, rows only re-wrap in the render that hands the list its new width. A native
            column resize would re-wrap them first, and the list would place the taller or shorter
            rows at their old offsets until their measurements came back. */}
        <View
          className="flex-1"
          style={splitLayout && viewportWidth !== null ? { width: viewportWidth } : undefined}
        >
          <ThreadFeedBackgroundContext value={clubConversation ? clubPalette.canvas : undefined}>
            {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- ThreadFeedScrollView is passed through the iOS-only spread below; the prop rejects undefined. */}
            <KeyboardAwareLegendList
              ref={attachList}
              dataKey={feedThreadKey}
              style={[{ flex: 1 }, landing.settlingStyle]}
              // RN 0.81+ drops inset-area touches (facebook/react-native#54123), making blank post-send space unscrollable.
              applyWorkaroundForContentInsetHitTestBug
              {...(Platform.OS === "ios" ? { ScrollViewComponent: ThreadFeedScrollView } : {})}
              contentInsetAdjustmentBehavior="never"
              automaticallyAdjustsScrollIndicatorInsets={false}
              scrollIndicatorInsets={{ top: topContentInset, bottom: 0 }}
              contentInsetEndAdjustment={props.contentInsetEndAdjustment}
              keyboardOffset={props.keyboardOffset}
              freeze={props.freeze}
              maintainScrollAtEnd={jumpReady ? false : THREAD_FEED_MAINTAIN_SCROLL_AT_END}
              maintainVisibleContentPosition
              data={groupedFeed}
              extraData={listAppearanceData}
              renderItem={renderItem}
              viewabilityConfig={THREAD_MEDIA_VIEWABILITY_CONFIG}
              keyExtractor={keyExtractor}
              getItemType={(entry) => {
                // Same container as the live fold that replaces it.
                if (entry.type === "pending-fold") return "run-fold";
                if (entry.type === "activity-group" && isCreatedThreadActivityGroup(entry)) {
                  return entry.resourceSummary
                    ? "activity-group:thread-created-card"
                    : "activity-group:thread-created";
                }
                if (entry.type !== "message") return entry.type;
                if (isCompactionCommandFeedEntry(entry)) return "message:compaction";
                if (
                  entry.message.role === "assistant" &&
                  !terminalAssistantMessageIds.has(entry.message.id)
                ) {
                  return "message:assistant-progress";
                }
                const { attribution } = resolveUserMessagePresentation(entry.message);
                return attribution === "automation" ||
                  attribution === "agent" ||
                  attribution === "hub_peer"
                  ? `message:${attribution}`
                  : `message:${entry.message.role}`;
              }}
              getFixedItemSize={getFixedItemSize}
              drawDistance={500}
              {...(retainedMediaRowId ? { alwaysRender: { keys: [retainedMediaRowId] } } : {})}
              keyboardShouldPersistTaps="always"
              keyboardDismissMode={clubConversation ? "interactive" : "none"}
              // Android scrolls a tapped selectable message into view when it takes focus, which reads
              // as a user scroll and drops end following before the keyboard closes.
              scrollsChildToFocus={false}
              keyboardLiftBehavior={props.sendingWithKeyboard ? "persistent" : "whenAtEnd"}
              // Seed the initial viewport before native onLayout.
              {...(viewportHeight > 0 && viewportWidth !== null
                ? { estimatedListSize: { height: viewportHeight, width: viewportWidth } }
                : {})}
              scrollToOverflowEnabled
              estimatedItemSize={180}
              initialScrollAtEnd
              onReady={() => {
                landing.onReady();
                reportMetrics(true);
              }}
              onLayout={handleMetricsChange}
              onItemSizeChanged={handleItemSizeChanged}
              onScroll={handleScroll}
              onStartReached={
                autoLoadEarlierHistory &&
                !settling &&
                !jumpReady &&
                props.historyControls?.hasMoreHistory &&
                !props.historyControls.loading &&
                props.historyControls.error === null
                  ? () => triggerLoadEarlier(false)
                  : undefined
              }
              onStartReachedThreshold={
                autoLoadEarlierHistory ? CLUB_HISTORY_START_REACHED_THRESHOLD : undefined
              }
              scrollEventThrottle={16}
              ListHeaderComponent={
                <>
                  <View style={{ height: topContentInset }} />
                  {setupAnchorIndex < 0 && props.worktreeSetup ? (
                    <WorktreeSetupCard
                      key={props.threadId}
                      {...props.worktreeSetup}
                      detailsOpen={setupDetailsOpen}
                      onOpenDetails={openSetupDetails}
                    />
                  ) : setupAnchorIndex < 0 && props.preparingWorktree ? (
                    <WorktreePreparingHeader />
                  ) : null}
                  {props.historyControls ? (
                    <HistoryControl
                      color={theme["--color-icon-subtle"]}
                      onPress={
                        props.historyControls.hasMoreHistory
                          ? () => void triggerLoadEarlier(true)
                          : undefined
                      }
                      loading={props.historyControls.loading}
                      error={props.historyControls.error}
                      activity={!autoLoadEarlierHistory}
                    />
                  ) : null}
                </>
              }
              ListFooterComponent={
                props.nativeChildWork ||
                clubConversation ||
                props.pendingHandoff ||
                props.statusLines?.length ? (
                  <>
                    {props.nativeChildWork ? (
                      <NativeChildWorkInline
                        environmentId={props.nativeChildWork.environmentId}
                        threadId={props.nativeChildWork.threadId}
                        active={props.nativeChildWork.active}
                      />
                    ) : null}
                    {clubConversation ? (
                      <ClubActiveParticipantsFooter
                        environmentId={props.environmentId}
                        threadId={props.threadId}
                        primaryAgentId={props.clubAgentId}
                        primaryLatestRun={props.latestRun}
                        primaryActiveWorkStartedAt={props.activeWorkStartedAt}
                        clubAgents={props.clubAgents}
                        palette={clubPalette}
                        canOperateThread={props.canOperateThread}
                        onPressPendingParticipant={props.onPressPendingParticipant}
                      />
                    ) : null}
                    {props.pendingHandoff ? (
                      <ThreadHandoffDivider
                        environmentId={props.environmentId}
                        endpoints={props.pendingHandoff}
                        iconColor={iconSubtleColor}
                        surfaceColor={screenColor}
                        label={gt("Context handoff pending")}
                      />
                    ) : null}
                    {props.statusLines?.map((line) => (
                      <ThreadStatusLine key={line.key} line={line} iconColor={iconSubtleColor} />
                    ))}
                  </>
                ) : null
              }
              contentContainerStyle={{
                ...(props.fitShortFeedToViewport ? { minHeight: "100%" } : {}),
                paddingTop: FEED_PADDING_TOP,
                paddingLeft: contentHorizontalPadding + contentLeftInset,
                paddingRight: contentHorizontalPadding + contentRightInset,
              }}
            />
          </ThreadFeedBackgroundContext>
        </View>
        {presentedFeed.length === 0 &&
        !props.nativeChildWork &&
        !props.worktreeSetup &&
        props.activeWorkStartedAt === null &&
        props.contentPresentation.kind === "ready" ? (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { left: contentLeftInset, right: contentRightInset }]}
          >
            <ThreadFeedPlaceholder
              title={gt("No conversation yet")}
              detail={gt(
                "Ask the agent to inspect the repo, run a command, or continue the active thread.",
              )}
              topInset={topContentInset}
              bottomInset={bottomContentInset}
              horizontalPadding={contentHorizontalPadding}
            />
          </View>
        ) : null}
        <VideoPreviewModal source={expandedVideo} onRequestClose={closeVideoPreview} />
        {setupDetailsOpen && props.worktreeSetup ? (
          <WorktreeSetupDetails
            {...props.worktreeSetup}
            onClose={() => setSetupDetailsThreadId(null)}
          />
        ) : null}
        <FilePreviewModal source={expandedFile} onRequestClose={closeFilePreview} />
        <ClubMessageTextSelectionSheet
          text={clubSelectionText}
          onClose={() => setClubSelectionText(null)}
        />
      </View>
    </PresentationSource>
  );
});

function MessageImageGalleryScope(props: {
  entry: ThreadFeedRow;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  workspaceRoot: string | null | undefined;
  children: ReactNode;
}) {
  const { entry, environmentId, threadId, workspaceRoot } = props;
  const images =
    entry.type === "message"
      ? [
          ...messageImageGallery(entry.message, { environmentId, threadId, workspaceRoot }),
          ...composerImageGallery(entry.pendingMessage?.attachments ?? [], environmentId),
        ]
      : [];
  return <FilePreviewGallery value={images}>{props.children}</FilePreviewGallery>;
}
