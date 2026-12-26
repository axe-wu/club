import {
  filterLocalGroupMentionOptions,
  isActiveLocalGroupClub,
  normalizeLocalGroupMemberIds,
} from "@t3tools/client-runtime/club-local-group";
import { collectOwnedClubAgentIds } from "@t3tools/client-runtime/club-hub-tasks";
import {
  useClubHubPendingApprovals,
  useClubHubRooms,
  useClubHubState,
} from "../club/clubHubClient";
import { useWorkspaceState } from "../../state/workspace";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import {
  preparePastedSecretMessage,
  type PastedSecretDraft,
} from "@t3tools/client-runtime/secret-request";

import { useAtomCommand } from "../../state/use-atom-command";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { matchComposerClubTaskItems } from "@t3tools/client-runtime/composer-club-task-items";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { pastedTextDisposition, replaceTextSelection } from "@t3tools/client-runtime/text-paste";
import {
  AuthOrchestrationOperateScope,
  canAttachPastedSecretToThread,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ChatAttachment,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
  type UsageLimitsReport,
} from "@t3tools/contracts";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  isUsageLimitsCommand,
} from "@t3tools/shared/usageLimits";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  Keyboard,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";
import type { ScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useClubMobilePalette } from "../club/clubTheme";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  getComposerDraftSnapshot,
  setComposerDraftClubRecipients,
  setComposerDraftText,
  composerContextImportsAtom,
  countComposerDraftAttachmentsAfterSelection,
  useComposerDraft,
  useComposerDraftResetGeneration,
} from "../../state/use-composer-drafts";
import type { ComposerDocumentAttachment } from "../../lib/composerContext";
import { useProject, useQuietThreadShell, useVisibleThreadShells } from "../../state/entities";
import { useMentionableEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { uuidv4 } from "../../lib/uuid";
import { Chip } from "../../components/ui/Chip";
import { getCurrentClubSession, subscribeClubSession } from "../club/clubAccountAuth";
import { ComposerSecretSheet, type ComposerSecretSend } from "./ComposerSecretSheet";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import {
  ComposerAttachmentStrip,
  ComposerAttachmentThumbnail,
} from "../../components/ComposerAttachmentStrip";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  COMPOSER_TRANSITION_DURATION_MS,
  ComposerSurface,
  INLINE_EDITOR_MIN_WIDTH,
  useComposerChrome,
  useCompactComposerEditor,
} from "../../components/ComposerSurface";
import { fileRoutePathSegments } from "../files/filePath";
import {
  ComposerActionButton,
  ComposerInlineControl,
  ComposerToolbarRow,
} from "../../components/ComposerToolbar";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import {
  type ComposerMediaSource,
  composerStripAttachments,
  type DraftComposerFileAttachment,
} from "../../lib/composerImages";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import {
  buildModelOptions,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { Menu } from "../../components/ui/Menu";
import {
  composerRunsDraftLocally,
  type ActiveTurnComposerAction,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  resolveComposerSendPresentation,
  type ComposerSendPresentation,
} from "./composerSendPresentation";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  ComposerDictationCancelAction,
  ComposerDictationDraftContent,
  ComposerDictationError,
  ComposerDictationPrimaryAction,
  ComposerDictationStartAction,
  ComposerDictationStatus,
  ComposerDictationToolbar,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "./ThreadSettingsSheet";
import { ClubModelPickerModal } from "../club/ClubModelPickerModal";
import { ClubComposerSurface } from "../club/ClubComposerSurface";
import { resolveClubTaskComposerModelTarget } from "../club/clubRecipientModelSelection";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { ClubRecipientsControl } from "../club/ClubRecipientsControl";
import {
  deriveClubTaskMemberIds,
  inviteClubRecipient,
  selectSingleClubRecipient,
  toggleClubRecipientMulti,
} from "../club/clubTaskRecipients";
import {
  filterClubMentionOptions,
  resolveClubMentions,
  updateClubMentionRecipients,
  type ClubMentionOption,
} from "@t3tools/shared/clubComposerMentions";
import {
  useThreadSettingsSheetPresentation,
  type NavigationWithFinishTransitioning,
} from "./use-thread-settings-sheet-presentation";

export const COMPOSER_COLLAPSED_CHROME = 60;
export const THREAD_COMPOSER_BOTTOM_GUTTER = COMPOSER_BOTTOM_GUTTER;

const NO_PASTED_SECRETS: readonly PastedSecretDraft[] = [];
const readSecretOwner = () => getCurrentClubSession()?.user.id ?? null;

const NO_MACHINES: ReadonlyArray<ComposerEnvironmentCandidate> = [];
const INLINE_EDITOR_HEIGHT = 36;

const COLLAPSED_EDITOR_DEFAULT_INSET = 6;
// iOS puts line-height slack above glyphs. DM Sans's lowercase midline is
// descender (0.31em) + half x-height (0.504em) above the line bottom.
const LOWERCASE_MIDLINE_EM = 0.562;

function lowercaseMidline(text: ScaledTextRole): number {
  return text.lineHeight - LOWERCASE_MIDLINE_EM * text.fontSize;
}

function collapsedEditorInset(text: ScaledTextRole): number {
  const shift = lowercaseMidline(text) - lowercaseMidline(MOBILE_TYPOGRAPHY.body);
  return Math.max(0, Math.round(COLLAPSED_EDITOR_DEFAULT_INSET - shift));
}

function useClubComposerEditor(text: ScaledTextRole, maxHeight: number) {
  const [contentHeight, setContentHeight] = useState(0);
  const inset = collapsedEditorInset(text);
  const minimum = Math.max(INLINE_EDITOR_HEIGHT, Math.ceil(text.lineHeight) + 2 * inset);
  const height = Math.max(minimum, Math.min(maxHeight, contentHeight + 2 * inset));
  const editorStyle: ViewStyle = {
    position: "absolute",
    overflow: "hidden",
    height,
    left: 14,
    right: 14,
    bottom: 52,
  };
  return {
    isExpanded: true,
    containerStyle: { height: height + 52 },
    editorStyle,
    toolbarControlsEntering: undefined,
    onRowLayout: undefined,
    onEditorLayout: undefined,
    editorProps: {
      singleLineCentered: false,
      scrollEnabled: contentHeight + 2 * inset > maxHeight,
      contentInsetVertical: inset,
      onContentSizeChange: (size: { width: number; height: number }) =>
        setContentHeight(size.height),
      style: { flex: 1 },
    },
  };
}

export interface ThreadComposerProps {
  readonly clubConversation?: boolean;
  readonly clubEditorMaxHeight?: number;
  readonly isDraft?: boolean;
  readonly canOperateThread: boolean;
  readonly placeholder: string;
  readonly promptSuggestion?: string | null;
  readonly contentMaxWidth?: number;
  readonly draftControls?: ReactNode;
  readonly bottomInset?: number;
  readonly connectionState: RemoteClientConnectionState;
  readonly environmentLabel: string | null;
  readonly selectedThread: EnvironmentThreadShell;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly hasCompactableConversation: boolean;
  /** Set while the next send compacts the thread first. */
  readonly compactBeforeSend?: {
    readonly tokens: number;
    readonly keepFullHistory: boolean;
    readonly toggleKeepFullHistory: () => void;
  } | null;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  readonly offersSideChat?: boolean;
  readonly serverConfig: T3ServerConfig | null;
  readonly queueCount: number;
  readonly activeThreadBusy: boolean;
  /** Sending declines a pending approval and redirects the agent, so `/side` is plain text. */
  readonly redirectsApproval: boolean;
  readonly canStopThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sendBlockedReason?: string | null;
  readonly interactionLocked?: boolean;
  readonly draftKey?: string;
  readonly queuedEdit?: {
    readonly existingAttachments: ReadonlyArray<ChatAttachment>;
    readonly saving: boolean;
    readonly onRemoveExistingAttachment: (attachmentId: string) => void;
  } | null;
  readonly followUpBehavior: FollowUpBehavior;
  readonly canSteerActiveTurn: boolean;
  readonly hidden: boolean;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  /** `stillSendable` reports whether the draft is unchanged after any wait before sending. */
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
    secretSend?: ComposerSecretSend,
  ) => Promise<MessageId | null>;
  readonly onShowUsageLimits: (report: UsageLimitsReport | null) => void;
  readonly canSwitchProvider: boolean;
  readonly onHeightChange?: (height: number) => void;
  readonly onEditorFocusChange?: (focused: boolean) => void;
}

const COMPOSER_ATTACHMENT_ENTERING =
  Platform.OS === "android"
    ? FadeIn.duration(160)
    : FadeIn.delay(COMPOSER_TRANSITION_DURATION_MS).duration(160).reduceMotion(ReduceMotion.System);

const FOLLOW_UP_ACTION_LABEL = {
  queue: msg("Queue", { $context: "verb, send after the current turn" }),
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
} as const;

const FOLLOW_UP_ACTION_SUBTITLE = {
  queue: msg("Run after the current turn"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
} as const;

function canFillSuggestion(draft: ReturnType<typeof getComposerDraftSnapshot>) {
  return (
    !draft.text && !draft.attachments.length && !draft.context && !draft.clubRecipients?.length
  );
}

function SendActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly presentation: ComposerSendPresentation;
  readonly disabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { presentation } = props;
  const gt = useGT();
  const m = useMessages();
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      onPress={() => props.onSend()}
    />
  );
  if (!presentation.offersFollowUpChoice || presentation.action === null || props.disabled) {
    return button;
  }
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <Menu
      accessibilityLabel={gt("Choose how to send this message")}
      shouldOpenOnLongPress
      actions={actions.map((action) => ({
        id: action,
        title: m(FOLLOW_UP_ACTION_LABEL[action]),
        subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
        state: action === presentation.action ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) =>
        props.onSend(nativeEvent.event as ActiveTurnComposerAction)
      }
    >
      {button}
    </Menu>
  );
}

function collectCurrentProviderUsageLimits(
  instanceId: Parameters<typeof collectProviderUsageLimits>[0],
  serverConfig: ThreadComposerProps["serverConfig"],
) {
  return collectProviderUsageLimits(
    instanceId,
    serverConfig?.providers ?? [],
    serverConfig?.usageLimitSources ?? [],
    Date.now(),
  );
}

export const ThreadComposer = function ThreadComposer(props: ThreadComposerProps) {
  const gt = useGT();
  const messages = useMessages();
  const clubConversation = props.clubConversation === true && Platform.OS === "ios";
  const clubPalette = useClubMobilePalette();
  const [clubModelPickerOpen, setClubModelPickerOpen] = useState(false);
  const project = useProject(scopeProjectRef(props.environmentId, props.selectedThread.projectId));
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const composerPanel = materialTheme["--color-composer-panel"];
  const navigation = useNavigation();
  const themeForegroundColor = useUniwindTheme()["--color-foreground"];
  const foregroundColor = clubConversation ? clubPalette.ink : themeForegroundColor;
  const scaledBodyText = useComposerTextRole();
  const { fontScale } = useWindowDimensions();
  const bodyText = clubConversation
    ? { fontSize: 16 * fontScale, lineHeight: 22 * fontScale }
    : scaledBodyText;
  const fallbackInputRef = useRef<ComposerEditorHandle>(null);
  const inputRef = props.editorRef ?? fallbackInputRef;
  const [isFocused, setIsFocused] = useState(false);
  const pendingPastedTextAttachmentCountRef = useRef(0);
  const pendingNativeImagePasteCountRef = useRef(0);
  const [pendingPastedTextAttachmentCount, setPendingPastedTextAttachmentCount] = useState(0);
  const settingsRoutePresentedRef = useRef(false);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: inputRef,
    onPresent: () => {
      if (settingsRoutePresentedRef.current) return;
      settingsRoutePresentedRef.current = true;
      // The draft composer edits the new-task flow, which owns its own settings route.
      navigation.dispatch(
        props.isDraft
          ? StackActions.push("NewTaskThreadSettings")
          : StackActions.push("ThreadSettingsSheet", {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
            } satisfies ExistingThreadSettingsRouteParams),
      );
    },
  });
  const disposeSettingsSheetPresentation = useEffectEvent(settingsSheetPresentation.dispose);
  const wasExpandedBeforePreviewRef = useRef(false);
  const inFlightThreadIdsRef = useRef(new Set<string>());

  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const composerOwnerKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerDraftKey = props.draftKey ?? composerOwnerKey;
  const readResetGeneration = useComposerDraftResetGeneration(composerDraftKey);
  const draft = useComposerDraft(composerDraftKey);
  const {
    text: draftMessage,
    attachments: draftAttachments,
    context: draftContext,
    clubRecipients: draftClubRecipients,
  } = draft;
  const queuedEdit = props.queuedEdit ?? null;
  const activeLocalGroup = isActiveLocalGroupClub(props.selectedThread.club)
    ? props.selectedThread.club
    : null;
  const clubTaskMentionsEnabled =
    clubConversation &&
    (props.selectedThread.club?.kind === "task" || activeLocalGroup !== null) &&
    props.selectedThread.archivedAt === null &&
    queuedEdit === null;
  const secretOwner = useSyncExternalStore(subscribeClubSession, readSecretOwner);
  const [secretOwnerGeneration, advanceSecretOwnerGeneration] = useState(0);
  const originId =
    props.selectedThread.club?.kind === "task"
      ? props.selectedThread.club.sourceThreadId
      : undefined;
  const secretOrigin = useQuietThreadShell(
    originId === undefined ? null : scopeThreadRef(props.environmentId, originId),
  );
  const secretTarget =
    secretOwner !== null &&
    !props.isDraft &&
    props.canOperateThread &&
    props.serverConfig?.pastedSecretFiles === true &&
    canAttachPastedSecretToThread(props.selectedThread) &&
    (secretOrigin === null ||
      (secretOrigin.club?.kind === "dm" && canAttachPastedSecretToThread(secretOrigin)))
      ? JSON.stringify([secretOwner, secretOwnerGeneration, composerDraftKey])
      : null;
  const [secretDraft, setSecretDraft] = useState<{
    readonly target: string;
    readonly secrets: readonly PastedSecretDraft[];
  } | null>(null);
  const [secretSheetTarget, setSecretSheetTarget] = useState<string | null>(null);
  const [sendingSecretTarget, setSendingSecretTarget] = useState<string | null>(null);
  const sendingSecrets = sendingSecretTarget !== null && sendingSecretTarget === secretTarget;
  const secrets =
    secretDraft !== null && secretDraft.target === secretTarget
      ? secretDraft.secrets
      : NO_PASTED_SECRETS;
  const hasSecrets = secrets.length > 0;
  const canOpenSecretSheet =
    secretTarget !== null &&
    queuedEdit === null &&
    !props.hidden &&
    !props.redirectsApproval &&
    props.connectionState === "connected";
  if (secretDraft !== null && secretDraft.target !== secretTarget) setSecretDraft(null);
  if (secretSheetTarget !== null && (secretSheetTarget !== secretTarget || !canOpenSecretSheet)) {
    setSecretSheetTarget(null);
  }
  const currentSecrets = useRef(secrets);
  const secretScope = useRef<{ target: string | null; signal: AbortSignal } | null>(null);
  const storeSecret = useAtomCommand(serverEnvironment.storePastedSecret, {
    reportFailure: false,
    reportDefect: false,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate the in-memory send on target changes and unmount
  useLayoutEffect(() => {
    const controller = new AbortController();
    secretScope.current = { target: secretTarget, signal: controller.signal };
    currentSecrets.current = NO_PASTED_SECRETS;
    const unsubscribe = subscribeClubSession((session) => {
      if ((session?.user.id ?? null) === secretOwner) return;
      controller.abort();
      currentSecrets.current = NO_PASTED_SECRETS;
      setSecretDraft(null);
      setSecretSheetTarget(null);
      advanceSecretOwnerGeneration((generation) => generation + 1);
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [secretOwner, secretTarget, secretScope]);

  function replaceSecrets(target: string, next: readonly PastedSecretDraft[]) {
    currentSecrets.current = next;
    setSecretDraft(next.length > 0 ? { target, secrets: next } : null);
  }

  const hasContent =
    hasSecrets ||
    draftMessage.trim().length > 0 ||
    draftAttachments.length > 0 ||
    (queuedEdit?.existingAttachments.length ?? 0) > 0;
  const showStopAction = !hasContent && props.canStopThread && queuedEdit === null;
  const onResumeQueue = props.onResumeQueue;
  const [resumingQueue, setResumingQueue] = useState(false);
  const showResumeAction =
    !hasContent && !showStopAction && queuedEdit === null && onResumeQueue !== null;
  const handleResumeQueue = async () => {
    if (resumingQueue || onResumeQueue === null) return;
    setResumingQueue(true);
    await onResumeQueue();
    setResumingQueue(false);
  };

  const operateDenied = useEnvironmentScopeDenied(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const stripAttachments = composerStripAttachments(
    draftAttachments,
    (attachment) => uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)],
  );
  const attachmentsUploading =
    props.connectionState === "connected" &&
    composerAttachmentsStillUploading({
      environmentId: props.environmentId,
      attachments: draftAttachments,
      serverConfig: props.serverConfig,
      states: uploadStates,
    });
  const currentModelSelection = props.selectedThread.modelSelection;
  const modelUnavailable =
    props.connectionState === "connected" &&
    isModelSelectionUnavailable(
      props.serverConfig,
      currentModelSelection,
      props.selectedThread.projectId,
    );
  const selectedProviderStatus = (() => {
    if (!props.serverConfig) return null;
    return (
      props.serverConfig.providers.find(
        (p) => p.instanceId === props.selectedThread.modelSelection.instanceId,
      ) ?? null
    );
  })();
  const refreshProvider = useAtomCommand(serverEnvironment.refreshProviders);
  const [reconnecting, setReconnecting] = useState(false);
  const expired = selectedProviderStatus?.auth.status === "unauthenticated";
  const showRecovery =
    props.connectionState === "connected" &&
    selectedProviderStatus?.driver === "antigravity" &&
    selectedProviderStatus.enabled &&
    selectedProviderStatus.installed &&
    (expired ||
      selectedProviderStatus.status === "error" ||
      (modelUnavailable &&
        (selectedProviderStatus.status === "warning" ||
          selectedProviderStatus.availability === "unavailable" ||
          !selectedProviderStatus.models.length)));
  const openDraftDocument = (attachment: ComposerDocumentAttachment) => {
    Keyboard.dismiss();
    navigation.navigate("ThreadAttachment", {
      environmentId: String(props.environmentId),
      threadId: String(props.selectedThread.id),
      attachmentId: attachment.attachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: String(attachment.sizeBytes),
      draftKey: composerDraftKey,
    });
  };
  const { onSendMessage, onChangeDraftMessage, onShowUsageLimits } = props;
  const usageLimitsOffered =
    selectedProviderStatus !== null &&
    hasProviderUsageLimits(
      selectedProviderStatus.driver,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
    );
  const draftRunsLocally = composerRunsDraftLocally({
    text: draftMessage,
    holdsOnlyText: draftAttachments.length === 0 && !hasSecrets,
    // A redirect's text answers its approval, so `/side` there is that text.
    sideChat: !props.redirectsApproval,
    usageLimits: usageLimitsOffered,
    codexFeedback: selectedProviderStatus?.driver === "codex",
    freshSession: props.onFreshSession !== undefined && draftContext === undefined,
  });
  const sendPresentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null,
      running: props.activeThreadBusy && !draftRunsLocally,
      canSteer: props.canSteerActiveTurn,
      followUpBehavior: props.followUpBehavior,
      deliveryDeferred:
        !draftRunsLocally &&
        (props.connectionState !== "connected" || props.queueCount > 0 || attachmentsUploading),
    },
    messages,
  );
  const sendLabel = sendPresentation.label;
  const openUsageLimits = () => {
    const report = collectCurrentProviderUsageLimits(
      currentModelSelection.instanceId,
      props.serverConfig,
    );
    onShowUsageLimits(report);
    if (!report) {
      Dialog.alert(
        gt("Usage limits unavailable"),
        gt("This provider does not currently report limits."),
      );
    }
    return report !== null;
  };

  const mentionableEnvironments = useMentionableEnvironments();
  // Mentions name any model for the agent, so they aren't limited to models this thread can switch to.
  const mentionModelOptions = buildModelOptions(
    props.serverConfig,
    currentModelSelection,
    undefined,
    props.selectedThread.projectId,
  );
  const visibleThreadShells = useVisibleThreadShells();
  const primaryClubAgentId =
    clubTaskMentionsEnabled &&
    (props.selectedThread.club?.kind === "task" || activeLocalGroup !== null)
      ? props.selectedThread.club?.agentId
      : undefined;
  const clubMentionOptions: ReadonlyArray<ClubMentionOption> =
    clubTaskMentionsEnabled && props.serverConfig
      ? activeLocalGroup !== null
        ? [
            ...filterLocalGroupMentionOptions(
              props.serverConfig.settings.clubAgents,
              activeLocalGroup,
            ),
          ]
        : [
            ...filterClubMentionOptions(props.serverConfig.settings.clubAgents, primaryClubAgentId),
          ].sort((left, right) => left[1].name.localeCompare(right[1].name, "zh-CN"))
      : [];
  const mentionClubAgents =
    !clubTaskMentionsEnabled || !props.serverConfig
      ? undefined
      : activeLocalGroup !== null
        ? Object.fromEntries(
            normalizeLocalGroupMemberIds(
              activeLocalGroup.agentId,
              activeLocalGroup.memberAgentIds,
            ).flatMap((id) => {
              const agent = props.serverConfig?.settings.clubAgents[id];
              return agent ? ([[id, agent]] as const) : [];
            }),
          )
        : props.serverConfig.settings.clubAgents;
  const validClubMentionIds = new Set(clubMentionOptions.map(([id]) => id));
  const textClubMentionRecipients = clubTaskMentionsEnabled
    ? resolveClubMentions(draftMessage, clubMentionOptions).recipients
    : [];
  const textClubMentionSet = new Set(textClubMentionRecipients);
  const residualDraftClubRecipients = clubTaskMentionsEnabled
    ? (draftClubRecipients ?? []).filter(
        (id) => validClubMentionIds.has(id) && !textClubMentionSet.has(id),
      )
    : [];
  const explicitClubRecipients = clubTaskMentionsEnabled
    ? [...new Set([...residualDraftClubRecipients, ...textClubMentionRecipients])]
    : [];
  const shownClubRecipients =
    explicitClubRecipients.length > 0
      ? explicitClubRecipients
      : primaryClubAgentId && validClubMentionIds.has(primaryClubAgentId)
        ? [primaryClubAgentId]
        : [];
  const clubModelTarget = clubConversation
    ? resolveClubTaskComposerModelTarget({
        clubTaskMentionsEnabled,
        shownClubRecipients,
        primaryClubAgentId,
        threadAgentId: props.selectedThread.club?.agentId,
        clubAgents: props.serverConfig?.settings.clubAgents,
        threadModelSelection: currentModelSelection,
      })
    : null;
  const showModelControl = !clubConversation || clubModelTarget?.kind !== "hidden";
  if (!showModelControl && clubModelPickerOpen) {
    setClubModelPickerOpen(false);
  }
  const openClubModelPickerIfAvailable = () => {
    if (!showModelControl) return;
    Keyboard.dismiss();
    setClubModelPickerOpen(true);
  };
  const hubRooms = useClubHubRooms();
  const pendingApprovals = useClubHubPendingApprovals();
  const currentUserId = useClubHubState().userId;
  const configs = useAtomValue(environmentServerConfigsAtom);
  const workspace = useWorkspaceState();
  const owned = useEnvironmentsWithScope(workspace.environments, AuthSettingsWriteScope);
  const composerMenu = useComposerCommandMenu({
    draftMessage: draftMessage,
    ownerKey: composerDraftKey,
    environmentId: props.environmentId,
    threadShells: visibleThreadShells,
    findClubTasks:
      props.selectedThread.club?.kind === "task" ||
      props.selectedThread.club?.kind === "dm" ||
      activeLocalGroup !== null
        ? (query) =>
            matchComposerClubTaskItems(
              {
                localThreads: visibleThreadShells,
                hubRooms,
                currentEnvironmentId: props.environmentId,
                currentUserId,
                ownedAgentIds: collectOwnedClubAgentIds(configs, owned),
                pendingApprovals,
                excludeThreadId: props.selectedThread.id,
                query,
                limit: 6,
              },
              messages,
            )
        : undefined,
    environments: offersLinkedEnvironments(props.serverConfig)
      ? mentionableEnvironments
      : NO_MACHINES,
    linkedEnvironments: useLinkedEnvironments(props.environmentId),
    currentThreadId: props.selectedThread.id,
    projectCwd: props.projectCwd,
    pullRequestProjectId: props.serverConfig ? (project?.id ?? null) : null,
    pullRequestRepository: project?.repositoryIdentity?.displayName ?? null,
    threadPullRequests: props.selectedThread.pullRequests,
    selectedProviderStatus,
    hasThread: !props.isDraft,
    hasCompactableConversation: props.hasCompactableConversation,
    onChangeDraftMessage: props.onChangeDraftMessage,
    offersUsageLimits: usageLimitsOffered,
    offersModelPicker: showModelControl,
    onUsageLimits:
      usageLimitsOffered && draftAttachments.length === 0 ? openUsageLimits : undefined,
    onOpenModelPicker:
      clubConversation && !props.isDraft
        ? openClubModelPickerIfAvailable
        : settingsSheetPresentation.open,
    modelOptions: mentionModelOptions,
    modelProviders: props.serverConfig?.providers,
    clubAgents: mentionClubAgents,
    clubPrimaryAgentId: primaryClubAgentId,
    onSelectClubAgent: clubTaskMentionsEnabled
      ? (agentId) => {
          const current = getComposerDraftSnapshot(composerDraftKey).clubRecipients ?? [];
          if (!current.includes(agentId)) {
            setComposerDraftClubRecipients(composerDraftKey, [...current, agentId]);
          }
        }
      : undefined,
    ...(props.onFreshSession === undefined ? {} : { onFreshSession: props.onFreshSession }),
    offersSideChat: props.offersSideChat === true,
  });
  const effectiveModelSelection =
    clubModelTarget && clubModelTarget.kind !== "hidden"
      ? clubModelTarget.modelSelection
      : currentModelSelection;
  const effectiveProviderStatus = (() => {
    if (!props.serverConfig) return null;
    return (
      props.serverConfig.providers.find(
        (p) => p.instanceId === effectiveModelSelection.instanceId,
      ) ?? null
    );
  })();
  const taskParticipantShells = clubTaskMentionsEnabled
    ? visibleThreadShells.filter(
        (shell) =>
          shell.environmentId === props.environmentId &&
          shell.club?.kind === "participant" &&
          shell.club.sourceThreadId === props.selectedThread.id &&
          shell.deletedAt === null &&
          shell.archivedAt === null,
      )
    : [];
  const taskParticipantAgentIds = taskParticipantShells.flatMap((shell) =>
    shell.club?.agentId ? [shell.club.agentId] : [],
  );
  const workingClubAgentIds = new Set<string>();
  if (clubTaskMentionsEnabled) {
    if (primaryClubAgentId && threadRuntimeIsActive(props.selectedThread.runtime)) {
      workingClubAgentIds.add(primaryClubAgentId);
    }
    for (const shell of taskParticipantShells) {
      if (shell.club?.agentId && threadRuntimeIsActive(shell.runtime)) {
        workingClubAgentIds.add(shell.club.agentId);
      }
    }
  }
  const clubTaskMemberIds = clubTaskMentionsEnabled
    ? deriveClubTaskMemberIds({
        primaryAgentId: primaryClubAgentId,
        participantAgentIds: taskParticipantAgentIds,
        selectedAgentIds: shownClubRecipients,
        options: clubMentionOptions,
      })
    : [];
  const syncClubRecipientsToDraft = (nextRecipients: ReadonlyArray<string>) => {
    const retainedTextMentions = textClubMentionRecipients.filter((id) =>
      nextRecipients.includes(id),
    );
    const retainedTextSet = new Set(retainedTextMentions);
    const nextResidualIds = nextRecipients.filter((id) => !retainedTextSet.has(id));
    setComposerDraftClubRecipients(composerDraftKey, nextResidualIds);
    if (retainedTextMentions.length !== textClubMentionRecipients.length) {
      const nextText = updateClubMentionRecipients(
        draftMessage,
        clubMentionOptions,
        retainedTextMentions,
      );
      if (nextText !== draftMessage) {
        props.onChangeDraftMessage(nextText);
        composerMenu.onSelectionChange({ start: nextText.length, end: nextText.length });
      }
    }
  };
  const selectClubRecipient = (agentId: string) => {
    syncClubRecipientsToDraft(
      selectSingleClubRecipient({
        targetAgentId: agentId,
        primaryAgentId: primaryClubAgentId,
        validAgentIds: validClubMentionIds,
      }),
    );
  };
  const inviteNewClubRecipient = (agentId: string) => {
    syncClubRecipientsToDraft(
      inviteClubRecipient({
        targetAgentId: agentId,
        currentShown: shownClubRecipients,
        primaryAgentId: primaryClubAgentId,
        validAgentIds: validClubMentionIds,
      }),
    );
  };
  const toggleClubRecipient = (agentId: string) => {
    syncClubRecipientsToDraft(
      toggleClubRecipientMulti({
        agentId,
        currentShown: shownClubRecipients,
        explicitSelected: explicitClubRecipients,
        primaryAgentId: primaryClubAgentId,
        validAgentIds: validClubMentionIds,
      }),
    );
  };
  const voiceInput = useVoiceInputController({
    ownerKey: composerDraftKey,
    label:
      resolveClubThreadTitle(
        props.selectedThread,
        configs.get(props.selectedThread.environmentId)?.settings.clubAgents,
      ) || gt("Untitled thread"),
    readDraftMessage: () => getComposerDraftSnapshot(composerDraftKey).text,
    selection: composerMenu.selection,
    onChangeDraftMessage: (text) => setComposerDraftText(composerDraftKey, text),
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const isSubmissionLocked =
    props.interactionLocked === true || queuedEdit?.saving === true || voiceInput.blocksSubmission;
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    voiceInput.elapsedSeconds,
    messages,
  );
  const { usesLargeControls, paddingVertical: basePaddingVertical } = useComposerChrome();
  const suggestion =
    !isSubmissionLocked &&
    !showStopAction &&
    !showResumeAction &&
    !queuedEdit &&
    !hasSecrets &&
    canFillSuggestion(draft)
      ? props.promptSuggestion
      : null;
  const isVoiceInputPresented = voicePresentation.statusKind === "active";
  const isExpanded =
    clubConversation || isFocused || settingsSheetPresentation.keepsComposerExpanded;
  const surfacePaddingVertical = clubConversation ? 8 : basePaddingVertical;
  const [compactRowWidth, setCompactRowWidth] = useState(0);
  const compactAttachmentLimit = compactRowWidth >= 500 ? 3 : 1;
  // Animate only while typing; a thread switch or restored draft lands in place.
  const standardEditor = useCompactComposerEditor(
    bodyText,
    draftMessage,
    Platform.OS === "ios" && isFocused,
  );
  const clubEditor = useClubComposerEditor(bodyText, props.clubEditorMaxHeight ?? 340);
  const compactEditor = clubConversation ? clubEditor : standardEditor;
  const Surface = clubConversation ? ClubComposerSurface : ComposerSurface;
  const showsCompactDictation = isVoiceInputPresented;
  const isToolbarVisible = isVoiceInputPresented;
  const hasEditingAttachments =
    (queuedEdit !== null && queuedEdit.existingAttachments.length > 0) ||
    stripAttachments.length > 0;
  const rawAttachmentBlockReason = composerAttachmentUploadBlockReason(
    {
      environmentId: props.environmentId,
      attachments: draftAttachments,
      connected: props.connectionState === "connected",
      serverConfig: props.serverConfig,
      states: uploadStates,
    },
    messages,
  );
  const failedAttachmentReason = (() => {
    if (rawAttachmentBlockReason === null) return null;
    if (!clubConversation) return rawAttachmentBlockReason;
    for (const attachment of draftAttachments) {
      const state = uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)];
      if (state?.status === "failed") {
        const detail = state.reason.trim();
        return detail
          ? gt("Attachment upload failed ({detail}). Tap the thumbnail to retry or remove it.", {
              detail,
            })
          : gt("Attachment upload failed. Tap the thumbnail to retry or remove it.");
      }
    }
    return gt("Attachment upload failed. Tap the thumbnail to retry or remove it.");
  })();
  const attachmentBlockReason = failedAttachmentReason;
  const contextImports = useAtomValue(composerContextImportsAtom);
  const secretBlockReason = !hasSecrets
    ? null
    : props.connectionState !== "connected"
      ? gt("Connect to send attached secrets.")
      : props.redirectsApproval || queuedEdit !== null
        ? gt("Send attached secrets in a regular message.")
        : null;
  const sendBlockedReason =
    secretBlockReason ??
    (queuedEdit?.saving === true ? gt("Saving…") : null) ??
    props.sendBlockedReason ??
    (pendingPastedTextAttachmentCount > 0 ? gt("Attaching pasted text") : null) ??
    attachmentBlockReason;
  const canSend =
    (props.canOperateThread || props.connectionState !== "connected") &&
    hasContent &&
    !contextImports[composerDraftKey] &&
    !isSubmissionLocked &&
    !sendingSecrets &&
    secretSheetTarget === null &&
    sendBlockedReason === null &&
    !modelUnavailable;

  // A pending sheet presentation or focus restore has no composer left to act on.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the pending settings sheet presentation and focus restore on unmount
  useEffect(() => () => disposeSettingsSheetPresentation(), []);

  const onPressPreview = (source: FilePreviewSource) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewVideo(null);
    setPreviewFile(
      (current) =>
        current ?? {
          ...source,
          gallery: filePreviewGallery(source, composerImageGallery(draftAttachments)),
        },
    );
  };

  const closePreview = () => {
    setPreviewFile(null);
    setPreviewVideo(null);
    if (wasExpandedBeforePreviewRef.current) {
      setTimeout(() => {
        if (navigation.isFocused()) inputRef.current?.focus();
      }, 100);
    }
  };

  const onPressVideo = (attachment: DraftComposerFileAttachment, sourceIdentifier: string) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewFile(null);
    setPreviewVideo((current) => current ?? { type: "local", attachment, sourceIdentifier });
  };

  const onEditorFocusChange = props.onEditorFocusChange;
  const handleFocus = () => {
    setIsFocused(true);
    settingsSheetPresentation.onEditorFocusChange(true);
    onEditorFocusChange?.(true);
  };

  const handleBlur = () => {
    setIsFocused(false);
    settingsSheetPresentation.onEditorFocusChange(false);
    onEditorFocusChange?.(false);
  };
  const handleSend = async (followUp?: ActiveTurnComposerAction) => {
    if (isSubmissionLocked || secretSheetTarget !== null || sendBlockedReason !== null) return;
    // Sending now would leave a still-converting pasted image out of the turn, so wait for it.
    if (nativeImageSubmit.deferSend(followUp)) return;
    if (pendingPastedTextAttachmentCountRef.current > 0) return;
    if (
      !hasSecrets &&
      usageLimitsOffered &&
      isUsageLimitsCommand(draftMessage) &&
      draftAttachments.length === 0
    ) {
      if (openUsageLimits()) onChangeDraftMessage("");
      return;
    }
    const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
    if (inFlightThreadIdsRef.current.has(threadKey)) return;
    inFlightThreadIdsRef.current.add(threadKey);
    const scope = secretScope.current?.signal;
    const resetGeneration = readResetGeneration();
    if (hasSecrets) setSendingSecretTarget(secretTarget);
    const submit = async () => {
      await inputRef.current?.flushPendingInput();
      const draftAtSend = getComposerDraftSnapshot(composerDraftKey);
      const stillSendable = () => {
        const draft = getComposerDraftSnapshot(composerDraftKey);
        return (
          pendingPastedTextAttachmentCountRef.current === 0 &&
          pendingNativeImagePasteCountRef.current === 0 &&
          draft.text === draftAtSend.text &&
          draft.attachments.length === draftAtSend.attachments.length &&
          draft.attachments.every(
            (attachment, index) => attachment.id === draftAtSend.attachments[index]?.id,
          )
        );
      };
      if (!hasSecrets) {
        if (currentSecrets.current.length > 0) return;
        const sent = await settlePromise(() => onSendMessage(followUp, stillSendable));
        if (AsyncResult.isFailure(sent)) {
          console.error("[composer] send failed", squashAtomCommandFailure(sent));
        }
        return;
      }
      const isCurrent = () =>
        scope?.aborted === false &&
        navigation.isFocused() &&
        secretOwner === readSecretOwner() &&
        currentSecrets.current === secrets &&
        readResetGeneration() === resetGeneration &&
        stillSendable();
      if (secretTarget === null || scope === undefined || !isCurrent()) return;
      const sent = await settlePromise(() =>
        onSendMessage(followUp, stillSendable, {
          isCurrent,
          prepare: (text, canContinue) =>
            preparePastedSecretMessage(
              text,
              props.selectedThread.id,
              secrets,
              async (input) => {
                const result = await storeSecret(
                  { environmentId: props.environmentId, input },
                  { signal: scope },
                );
                return result._tag === "Success" ? result.value : null;
              },
              canContinue,
            ),
        }),
      );
      if (scope?.aborted || readSecretOwner() !== secretOwner) return;
      if (
        AsyncResult.isSuccess(sent) &&
        sent.value !== null &&
        currentSecrets.current === secrets
      ) {
        replaceSecrets(secretTarget, NO_PASTED_SECRETS);
      } else if (AsyncResult.isFailure(sent) && isCurrent()) {
        Dialog.alert(gt("Could not send attached secrets. Try again."));
      }
    };
    await submit().finally(() => {
      inFlightThreadIdsRef.current.delete(threadKey);
      if (hasSecrets)
        setSendingSecretTarget((current) => (current === secretTarget ? null : current));
    });
  };

  const nativeImageSubmit = useSubmitAfterNativeImages({
    draftKey: composerDraftKey,
    readResetGeneration,
    blocked: isSubmissionLocked || secretSheetTarget !== null || sendBlockedReason !== null,
    onPasteImages: props.onNativePasteImages,
    onSubmit: (followUp) => void handleSend(followUp),
  });

  const sendOrFill = suggestion ? (
    <ComposerActionButton
      size={usesLargeControls ? "large" : "regular"}
      accessibilityLabel={gt("Use suggested prompt")}
      icon="arrow.right"
      onPress={async () => {
        const editor = inputRef.current;
        await editor?.flushPendingInput();
        if (editor !== inputRef.current) return;
        if (!canFillSuggestion(getComposerDraftSnapshot(composerDraftKey))) return;
        props.onChangeDraftMessage(suggestion);
        const end = suggestion.length;
        composerMenu.onSelectionChange({ start: end, end });
        editor?.focus();
      }}
    />
  ) : (
    <SendActionButton
      size={usesLargeControls ? "large" : "regular"}
      accessibilityLabel={sendBlockedReason ?? sendLabel}
      presentation={sendPresentation}
      disabled={!canSend}
      onSend={handleSend}
    />
  );

  const lockedProviderInstanceId =
    clubModelTarget && clubModelTarget.kind !== "hidden"
      ? clubModelTarget.lockedProviderInstanceId
      : props.canSwitchProvider
        ? undefined
        : effectiveModelSelection.instanceId;
  const allowSameRuntimeAccounts =
    clubModelTarget != null && clubModelTarget.kind !== "hidden" && props.canSwitchProvider;
  const modelOptions = buildModelOptions(
    serverConfigForCwd(props.serverConfig, props.projectCwd),
    effectiveModelSelection,
    lockedProviderInstanceId,
    props.selectedThread.projectId,
    false,
    allowSameRuntimeAccounts,
  );
  const currentModelOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === effectiveModelSelection.instanceId &&
        option.selection.model === effectiveModelSelection.model,
    ) ?? null;
  const openSettings = () => {
    settingsSheetPresentation.open();
  };

  useFocusEffect(() => {
    if (!settingsRoutePresentedRef.current) {
      return;
    }

    settingsRoutePresentedRef.current = false;
    settingsSheetPresentation.onDismissed();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the native stack's finishTransitioning event to restore the keyboard after a sheet dismisses
  useEffect(
    () =>
      // The native-stack patch exposes UIKit dismissal completion; restore the keyboard then.
      (navigation as unknown as NavigationWithFinishTransitioning).addListener(
        "finishTransitioning",
        settingsSheetPresentation.onStackTransitionsFinished,
      ),
    [navigation, settingsSheetPresentation.onStackTransitionsFinished],
  );

  // Removable attachments: inside the card, or above the focused one-row composer.
  const editingAttachments = hasEditingAttachments ? (
    <>
      {queuedEdit !== null && queuedEdit.existingAttachments.length > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerQueuedEditAttachments
            environmentId={props.environmentId}
            attachments={queuedEdit.existingAttachments}
            disabled={isSubmissionLocked}
            onRemove={queuedEdit.onRemoveExistingAttachment}
          />
        </Animated.View>
      ) : null}
      {stripAttachments.length > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={stripAttachments}
            onRemove={isSubmissionLocked ? () => undefined : props.onRemoveDraftImage}
            onPressPreview={isSubmissionLocked ? undefined : onPressPreview}
            onPressVideo={isSubmissionLocked ? undefined : onPressVideo}
            onPressDocument={
              isSubmissionLocked
                ? undefined
                : (attachment) =>
                    openDraftDocument({
                      attachmentId: attachment.id,
                      name: attachment.name,
                      mimeType: attachment.mimeType,
                      sizeBytes: attachment.sizeBytes,
                    })
            }
          />
        </Animated.View>
      ) : null}
    </>
  ) : null;

  const modelControl = showModelControl ? (
    <View
      className={compactEditor.isExpanded ? "min-w-0 shrink" : "shrink-0"}
      style={
        clubConversation
          ? {
              backgroundColor: clubPalette.surfaceRaised,
              borderRadius: 16,
              height: 32,
              justifyContent: "center",
              overflow: "hidden",
              marginRight: 4,
            }
          : undefined
      }
    >
      <ComposerModelControl
        size={usesLargeControls ? "large" : "regular"}
        modelOption={currentModelOption}
        selection={effectiveModelSelection}
        provider={effectiveProviderStatus?.driver}
        reportedSelection={props.reportedModelSelection}
        prompt={draftMessage}
        surfaceColor={composerPanel}
        iconOnly={clubConversation ? false : !compactEditor.isExpanded}
        compactClub={clubConversation}
        accessibilityTitle={
          props.selectedThread.club ? gt("Switch model and reasoning settings") : undefined
        }
        onPress={clubConversation && !props.isDraft ? openClubModelPickerIfAvailable : openSettings}
      />
    </View>
  ) : null;

  const compactBeforeSend =
    props.compactBeforeSend && !showResumeAction && queuedEdit === null
      ? props.compactBeforeSend
      : null;
  const compactTokens = compactBeforeSend ? formatTokens(compactBeforeSend.tokens) : null;
  const compactControl =
    compactBeforeSend && compactTokens !== null ? (
      <ComposerInlineControl
        size={usesLargeControls ? "large" : "regular"}
        icon="arrow.down.right.and.arrow.up.left"
        label={compactTokens}
        selected={!compactBeforeSend.keepFullHistory}
        showChevron={false}
        disabled={!props.canOperateThread}
        accessibilityLabel={
          compactBeforeSend.keepFullHistory
            ? gt("Next send keeps all {tokens} tokens of history", { tokens: compactTokens })
            : gt("Next send compacts {tokens} tokens of history first", { tokens: compactTokens })
        }
        accessibilityHint={
          compactBeforeSend.keepFullHistory ? gt("Compacts first") : gt("Keeps the full history")
        }
        onPress={compactBeforeSend.toggleKeepFullHistory}
      />
    ) : null;

  const clubBottomFadeId = useId();
  return (
    <Animated.View
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      className={clubConversation ? "px-[14px]" : "px-[12px]"}
      style={{
        paddingTop: 6,
        paddingBottom: (props.bottomInset ?? 0) + THREAD_COMPOSER_BOTTOM_GUTTER,
        backgroundColor:
          Platform.OS === "android"
            ? clubConversation
              ? clubPalette.canvas
              : themeColorWithAlpha(composerPanel, 1)
            : undefined,
      }}
    >
      {/* Use a plain View: Reanimated Animated.View drops experimental_backgroundImage on Android. */}
      {clubConversation && Platform.OS !== "android" ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={StyleSheet.absoluteFill}
        >
          <Svg width="100%" height="100%">
            <Defs>
              <LinearGradient id={clubBottomFadeId} x1="0%" x2="0%" y1="0%" y2="100%">
                <Stop offset="0%" stopColor={clubPalette.canvas} stopOpacity={0} />
                <Stop offset="34%" stopColor={clubPalette.canvas} stopOpacity={0.84} />
                <Stop offset="62%" stopColor={clubPalette.canvas} stopOpacity={1} />
                <Stop offset="100%" stopColor={clubPalette.canvas} stopOpacity={1} />
              </LinearGradient>
            </Defs>
            <Rect width="100%" height="100%" fill={`url(#${clubBottomFadeId})`} />
          </Svg>
        </View>
      ) : (
        <View
          className={
            Platform.OS === "android"
              ? "hidden"
              : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
          }
          pointerEvents="none"
        />
      )}
      <Animated.View
        className="relative w-full self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {props.draftControls}
        {!isSubmissionLocked &&
        composerMenu.trigger &&
        (composerMenu.items.length > 0 || composerMenu.trigger.kind === "pull-request") ? (
          <ComposerPopoverAnchor>
            <ComposerCommandPopover
              items={composerMenu.items}
              triggerKind={composerMenu.trigger.kind}
              isLoading={composerMenu.isLoading}
              error={composerMenu.error}
              onSelect={composerMenu.onSelect}
            />
          </ComposerPopoverAnchor>
        ) : null}

        {selectedProviderStatus?.compatibilityAdvisory?.message &&
        (selectedProviderStatus.compatibilityAdvisory.status === "unsupported" ||
          selectedProviderStatus.compatibilityAdvisory.status === "broken") ? (
          <Text
            accessibilityRole={
              selectedProviderStatus.compatibilityAdvisory.status === "broken" ? "alert" : undefined
            }
            accessibilityLiveRegion={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "assertive"
                : "polite"
            }
            className={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "bg-danger px-3 py-2 text-xs text-danger-foreground"
                : "px-3 py-2 text-xs text-foreground"
            }
          >
            {selectedProviderStatus.compatibilityAdvisory.message}
          </Text>
        ) : null}
        {showRecovery && selectedProviderStatus ? (
          <View className="flex-row items-center justify-between gap-2 px-2">
            <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
              {expired
                ? gt("Antigravity sign-in expired")
                : gt("Antigravity is temporarily unavailable")}
            </Text>
            <View className="flex-row items-center gap-3">
              {!expired ? (
                <Button
                  tone="text"
                  disabled={reconnecting}
                  label={gt("Reconnect")}
                  onPress={() => {
                    const environmentId = props.environmentId;
                    const instanceId = selectedProviderStatus.instanceId;
                    setReconnecting(true);
                    void refreshProvider({
                      environmentId,
                      input: { instanceId, refreshModels: true },
                    }).finally(() => setReconnecting(false));
                  }}
                />
              ) : null}
              <Button
                tone="text"
                disabled={reconnecting}
                label={gt("Sign in again")}
                onPress={() =>
                  navigation.navigate("SettingsProviderAccounts", {
                    environmentId: props.environmentId,
                    instanceId: selectedProviderStatus.instanceId,
                  })
                }
              />
            </View>
          </View>
        ) : showModelControl && modelUnavailable ? (
          <Button
            label={gt("Model unavailable. Open model settings.")}
            tone="text"
            onPress={
              clubConversation && !props.isDraft && clubModelTarget?.kind !== "hidden"
                ? openClubModelPickerIfAvailable
                : openSettings
            }
          />
        ) : null}

        <Surface
          animateLayout={false}
          style={{
            borderRadius: clubConversation ? 22 : usesLargeControls ? 31 : 27,
            borderCurve: clubConversation ? "continuous" : "circular",
            borderWidth: clubConversation ? StyleSheet.hairlineWidth : 0,
            borderColor: clubConversation ? clubPalette.hair : undefined,
            overflow: "hidden",
            paddingVertical: surfacePaddingVertical,
          }}
        >
          <ComposerDictationError
            error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
            onDismiss={voiceInput.cancel}
          />
          {isExpanded ? editingAttachments : null}
          {secretTarget !== null && hasSecrets ? (
            <View className="flex-row flex-wrap items-center gap-2 px-[14px] pt-2 pb-1">
              {secrets.map(({ requestId, name }) => (
                <Chip
                  key={requestId}
                  label={name}
                  icon={{ ios: "lock", android: "lock" }}
                  trailingIcon="xmark"
                  accessibilityLabel={gt("Remove {name}", { name })}
                  onPress={() => {
                    if (
                      readSecretOwner() !== secretOwner ||
                      secretScope.current?.target !== secretTarget ||
                      secretScope.current.signal.aborted
                    )
                      return;
                    replaceSecrets(
                      secretTarget,
                      currentSecrets.current.filter((item) => item.requestId !== requestId),
                    );
                  }}
                />
              ))}
            </View>
          ) : null}
          {secretBlockReason !== null ? (
            <Text
              accessibilityLiveRegion="polite"
              className="px-[14px] py-1 text-xs text-foreground-muted"
            >
              {secretBlockReason}
            </Text>
          ) : null}
          {attachmentBlockReason !== null ? (
            <View className="flex-row items-center gap-1.5 px-4 py-1.5">
              <SymbolView
                name="exclamationmark.triangle"
                size={13}
                tintColorClassName="accent-warning-foreground"
                type="monochrome"
              />
              <Text
                accessibilityRole="alert"
                className="min-w-0 flex-1 text-xs text-warning-foreground"
              >
                {attachmentBlockReason}
              </Text>
            </View>
          ) : null}
          <View
            onLayout={(event) => {
              compactEditor.onRowLayout?.(event);
              setCompactRowWidth(event.nativeEvent.layout.width);
            }}
          >
            <ComposerDictationDraftContent
              className="flex-row items-end"
              compact
              hidden={showsCompactDictation}
            >
              {clubTaskMentionsEnabled && clubMentionOptions.length > 0 ? (
                <View className="h-[44px] shrink-0 justify-center pl-2.5">
                  <ClubRecipientsControl
                    environmentId={props.environmentId}
                    options={clubMentionOptions}
                    memberIds={clubTaskMemberIds}
                    primaryAgentId={primaryClubAgentId}
                    workingAgentIds={workingClubAgentIds}
                    selected={shownClubRecipients}
                    explicit={explicitClubRecipients}
                    disabled={isSubmissionLocked}
                    onSelectSingle={selectClubRecipient}
                    onInvite={inviteNewClubRecipient}
                    onToggle={toggleClubRecipient}
                  />
                </View>
              ) : null}
              <ComposerAttachmentButton
                clubDirectMessage={clubConversation}
                size={usesLargeControls ? "large" : "regular"}
                disabled={isSubmissionLocked}
                supportsFiles={props.serverConfig !== null}
                onPickMedia={props.onPickDraftMedia}
                onPickFiles={props.onPickDraftFiles}
                onAttachSecret={
                  canOpenSecretSheet && !isSubmissionLocked && !sendingSecrets
                    ? () => {
                        if (
                          !navigation.isFocused() ||
                          readSecretOwner() !== secretOwner ||
                          !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
                        )
                          return;
                        inputRef.current?.blur();
                        Keyboard.dismiss();
                        setSecretSheetTarget(secretTarget);
                      }
                    : undefined
                }
              />
              <Animated.View
                className="min-w-0 flex-1"
                onLayout={compactEditor.onEditorLayout}
                style={[
                  {
                    minWidth:
                      compactEditor.isExpanded ||
                      stripAttachments.length > 0 ||
                      compactControl !== null
                        ? 0
                        : INLINE_EDITOR_MIN_WIDTH,
                  },
                  compactEditor.containerStyle,
                  compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
                ]}
              ></Animated.View>
              {/* TalkBack orders siblings by position; outside this row the editor reads after Send. */}
              <Animated.View
                style={[
                  compactEditor.editorStyle,
                  showsCompactDictation ? { display: "none" } : undefined,
                ]}
              >
                <ComposerEditor
                  hidden={props.hidden}
                  draftKey={composerDraftKey}
                  environmentId={props.environmentId}
                  onOpenMention={(path) => {
                    Keyboard.dismiss();
                    if (props.isDraft) {
                      navigation.navigate("NewTaskFile", {
                        environmentId: String(props.environmentId),
                        cwd: props.projectCwd ?? undefined,
                        path: fileRoutePathSegments(path),
                      });
                    } else {
                      navigation.navigate("ThreadFile", {
                        environmentId: String(props.environmentId),
                        threadId: String(props.selectedThread.id),
                        path: fileRoutePathSegments(path),
                      });
                    }
                  }}
                  onOpenAttachment={openDraftDocument}
                  chipsInert={!isExpanded}
                  onInertChipPress={() => inputRef.current?.focus()}
                  ref={inputRef}
                  multiline
                  value={draftMessage}
                  // The save uses a draft snapshot; further typing would be discarded on success.
                  readOnly={isSubmissionLocked}
                  skills={composerMenu.skills}
                  selection={composerMenu.selection}
                  onChangeText={(text) => {
                    if (!isSubmissionLocked) props.onChangeDraftMessage(text);
                  }}
                  onSelectionChange={composerMenu.onSelectionChange}
                  onPasteImages={(uris) => {
                    if (isSubmissionLocked) return;
                    pendingNativeImagePasteCountRef.current += 1;
                    void nativeImageSubmit.pasteImages(uris).finally(() => {
                      pendingNativeImagePasteCountRef.current -= 1;
                    });
                  }}
                  onPasteText={(paste) => {
                    if (isSubmissionLocked) return;
                    const insertPaste = () => {
                      const insertion = replaceTextSelection({
                        value: paste.value,
                        selection: paste.selection,
                        text: paste.text,
                      });
                      const selection = { start: insertion.cursor, end: insertion.cursor };
                      props.onChangeDraftMessage(insertion.value);
                      composerMenu.onSelectionChange(selection);
                    };
                    const capabilities = props.serverConfig?.environment.capabilities;
                    const advertisedMax = capabilities?.fileAttachments?.maxUploadBytes;
                    const maxBytes =
                      advertisedMax === undefined
                        ? null
                        : clampFileAttachmentUploadBytes(advertisedMax);
                    const wouldExceedInputLimit =
                      paste.value.length -
                        Math.max(0, paste.selection.end - paste.selection.start) +
                        paste.text.length >
                      PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
                    const canAttach =
                      maxBytes !== null &&
                      countComposerDraftAttachmentsAfterSelection(composerDraftKey, {
                        text: paste.value,
                        ...paste.selection,
                      }) < PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
                      new TextEncoder().encode(paste.text).byteLength <= maxBytes;
                    if (
                      pastedTextDisposition({
                        text: paste.text,
                        wouldExceedInputLimit,
                        canAttach: true,
                      }) === "attachment"
                    ) {
                      if (canAttach) {
                        pendingPastedTextAttachmentCountRef.current += 1;
                        setPendingPastedTextAttachmentCount(
                          pendingPastedTextAttachmentCountRef.current,
                        );
                        const finishAttachment = () => {
                          pendingPastedTextAttachmentCountRef.current = Math.max(
                            0,
                            pendingPastedTextAttachmentCountRef.current - 1,
                          );
                          setPendingPastedTextAttachmentCount(
                            pendingPastedTextAttachmentCountRef.current,
                          );
                        };
                        void props
                          .onNativePasteText(paste)
                          .then(finishAttachment, finishAttachment);
                      } else if (!wouldExceedInputLimit) {
                        insertPaste();
                      } else {
                        Dialog.alert(
                          gt("Pasted text is too large for this message"),
                          gt("Remove some text or an attachment, then paste again."),
                        );
                      }
                      return;
                    }
                    insertPaste();
                  }}
                  placeholder={suggestion ?? props.placeholder}
                  onFocus={handleFocus}
                  onBlur={handleBlur}
                  onSubmit={(alternate) =>
                    void handleSend(
                      alternate && sendPresentation.alternate !== null
                        ? sendPresentation.alternate
                        : undefined,
                    )
                  }
                  submitTitle={sendPresentation.label}
                  alternateSubmitTitle={
                    sendPresentation.alternate === null
                      ? sendPresentation.label
                      : messages(FOLLOW_UP_ACTION_LABEL[sendPresentation.alternate])
                  }
                  {...compactEditor.editorProps}
                  textStyle={{
                    ...bodyText,
                    ...(clubConversation ? { fontFamily: "System" } : {}),
                    color: foregroundColor,
                  }}
                />
              </Animated.View>
              {!isExpanded && stripAttachments.length > 0 ? (
                <View className="h-[44px] shrink-0 flex-row items-center gap-1 pl-1">
                  {stripAttachments.slice(0, compactAttachmentLimit).map((attachment) => (
                    <ComposerAttachmentThumbnail
                      environmentId={props.environmentId}
                      key={attachment.id}
                      attachment={attachment}
                      size={30}
                      borderRadius={8}
                      compact
                      onPressPreview={isSubmissionLocked ? undefined : onPressPreview}
                      onPressVideo={isSubmissionLocked ? undefined : onPressVideo}
                    />
                  ))}
                  {stripAttachments.length > compactAttachmentLimit ? (
                    <View className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong">
                      <Text className="text-foreground-muted text-2xs font-t3-bold">
                        +{stripAttachments.length - compactAttachmentLimit}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
              <View
                className="min-w-0 shrink flex-row items-center"
                style={
                  compactEditor.isExpanded ? { flex: 1, justifyContent: "flex-end" } : undefined
                }
              >
                <Animated.View
                  key={compactEditor.isExpanded ? "expanded" : "compact"}
                  className="min-w-0 shrink flex-row items-center"
                  entering={compactEditor.toolbarControlsEntering}
                >
                  {compactControl}
                  {modelControl}
                </Animated.View>
                <ComposerDictationStartAction
                  size={usesLargeControls ? "large" : "regular"}
                  state={voiceInput.state}
                  isAvailable={voiceInput.isAvailable}
                  disabled={isSubmissionLocked}
                  onStart={voiceInput.start}
                  onCancel={voiceInput.cancel}
                />
                {showStopAction ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={clubConversation ? gt("Stop") : gt("Stop agent")}
                    icon="stop.fill"
                    variant="danger"
                    disabled={!props.canOperateThread}
                    onPress={props.onStopThread}
                  />
                ) : showResumeAction ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={clubConversation ? gt("Continue") : gt("Resume thread")}
                    icon="play"
                    disabled={!props.canOperateThread || resumingQueue}
                    onPress={() => void handleResumeQueue()}
                  />
                ) : (
                  sendOrFill
                )}
              </View>
            </ComposerDictationDraftContent>
          </View>
          <Animated.View
            accessibilityElementsHidden={!isToolbarVisible}
            collapsable={false}
            importantForAccessibility={isToolbarVisible ? "auto" : "no-hide-descendants"}
            pointerEvents={isToolbarVisible ? "auto" : "none"}
            style={{ position: "absolute", bottom: surfacePaddingVertical, left: 0, right: 0 }}
          >
            <ComposerDictationToolbar
              showsDictation={isVoiceInputPresented}
              visible={isToolbarVisible}
            >
              <ComposerToolbarRow
                paddingBottom={0}
                paddingHorizontal={0}
                paddingTop={0}
                style={{ gap: 0 }}
              >
                <ComposerDictationCancelAction
                  size={usesLargeControls ? "large" : "regular"}
                  presentation={voicePresentation}
                  onCancel={voiceInput.cancel}
                />
                <ComposerDictationStatus
                  audioLevels={voiceInput.audioLevels}
                  elapsedSeconds={voiceInput.elapsedSeconds}
                  phase={voiceInput.state.phase}
                  presentation={voicePresentation}
                />
                <View className="shrink-0 flex-row items-center">
                  <ComposerDictationPrimaryAction
                    size={usesLargeControls ? "large" : "regular"}
                    state={voiceInput.state}
                    presentation={voicePresentation}
                    isAvailable={voiceInput.isAvailable}
                    disabled={isSubmissionLocked}
                    onStart={voiceInput.start}
                    onConfirm={voiceInput.stop}
                    onCancel={voiceInput.cancel}
                  />
                  {showStopAction ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt("Stop agent")}
                      icon="stop.fill"
                      variant="danger"
                      disabled={!props.canOperateThread}
                      onPress={props.onStopThread}
                    />
                  ) : showResumeAction && voicePresentation.showsSend ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt("Resume thread")}
                      icon="play"
                      disabled={!props.canOperateThread || resumingQueue}
                      onPress={() => void handleResumeQueue()}
                    />
                  ) : voicePresentation.showsSend ? (
                    sendOrFill
                  ) : null}
                </View>
              </ComposerToolbarRow>
            </ComposerDictationToolbar>
          </Animated.View>
        </Surface>

        {props.connectionState === "connected" && operateDenied ? (
          <Text className="pt-2 text-xs text-foreground-muted">
            <T>This connection cannot control this task. You can still edit your draft.</T>
          </Text>
        ) : null}
      </Animated.View>

      {clubConversation &&
      !props.isDraft &&
      clubModelTarget &&
      clubModelTarget.kind !== "hidden" ? (
        <ClubModelPickerModal
          visible={clubModelPickerOpen}
          environmentId={props.environmentId}
          threadId={props.selectedThread.id}
          projectId={props.selectedThread.projectId}
          serverConfig={serverConfigForCwd(props.serverConfig, props.projectCwd)}
          modelSelection={clubModelTarget.modelSelection}
          reportedModelSelection={props.reportedModelSelection}
          canSwitchProvider={false}
          lockedProviderInstanceId={clubModelTarget.lockedProviderInstanceId}
          prompt={draftMessage}
          onChangePrompt={props.onChangeDraftMessage}
          onClose={() => setClubModelPickerOpen(false)}
        />
      ) : null}

      {canOpenSecretSheet && secretTarget !== null && secretTarget === secretSheetTarget ? (
        <ComposerSecretSheet
          key={secretTarget}
          names={secrets.map(({ name }) => name)}
          onClose={() =>
            setSecretSheetTarget((current) => (current === secretTarget ? null : current))
          }
          onAttach={(name, value) => {
            if (
              readSecretOwner() !== secretOwner ||
              !navigation.isFocused() ||
              secretScope.current?.target !== secretTarget ||
              secretScope.current.signal.aborted
            )
              return;
            replaceSecrets(secretTarget, [
              ...currentSecrets.current,
              { requestId: uuidv4(), name, value },
            ]);
            setSecretSheetTarget(null);
          }}
        />
      ) : null}

      <VideoPreviewModal source={previewVideo} onRequestClose={closePreview} />
      <FilePreviewModal source={previewFile} onRequestClose={closePreview} />
    </Animated.View>
  );
};
