import * as Dialog from "../../components/ui/Dialog";
import { localGroupMergedHubRoomId } from "@t3tools/client-runtime/club-local-group";
import {
  CLUB_TASK_ACTION_LABELS,
  clubTaskAbandonConfirm,
} from "@t3tools/client-runtime/club-task-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { buildProjectThreadStartTurnInput } from "../../lib/projectThreadStartTurn";
import { useWorktreeSetup } from "./use-worktree-setup";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { AppBar } from "../../components/ui/AppBar";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { ScreenHeaderButton } from "../../components/ui/ScreenHeaderButton";
import { ClubOutreachTaskScreen } from "../club/ClubOutreachTaskScreen";
import {
  CLUB_TASK_SEGMENT_HEIGHT,
  ClubDeliverablesView,
  ClubTaskSegmentBar,
} from "../club/ClubDeliverablesView";
import {
  StackActions,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { memo, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { clubOutreachIdFromThreadId } from "@t3tools/client-runtime/club-hub-outreach";
import { useGT, useMessages } from "gt-react-native";
import * as Option from "effect/Option";
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  ThreadId,
  type ProjectScript,
} from "@t3tools/contracts";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { resolveClubThreadTitle } from "@t3tools/shared/clubThreadTitle";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useConnectionsReady } from "../../state/workspace";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { clearPendingThreadCreationOutcome } from "../../state/pending-thread-creation";
import { recoverFailedThreadDraft } from "../../state/recover-failed-thread-draft";
import { useEnvironmentQuery } from "../../state/query";
import { dismissGitActionResult, useGitActionProgress } from "../../state/use-vcs-action-state";
import { vcsEnvironment } from "../../state/vcs";
import { EmptyState } from "../../components/ui/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { connectionRetryLabel } from "./floating-working-status";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell } from "../../state/entities";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { uuidv4 } from "../../lib/uuid";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useThreadSelection } from "../../state/use-thread-selection";
import { GitActionProgressOverlay } from "./GitActionProgressOverlay";
import {
  buildTerminalMenuSessions,
  nextOpenTerminalId,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { ThreadScreenBinding, ThreadScreenFallback, ThreadScreenHost } from "./ThreadScreenHost";
import { draftRouteIdentity } from "./thread-route-state";
import { NewTaskDraftRouteScreen, type NewTaskDraftRouteParams } from "./NewTaskDraftRouteScreen";
import { GitOverviewSheet } from "./git/GitOverviewSheet";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadGitActions } from "../../state/use-selected-thread-git-actions";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import { setFreshSessionPending, useComposerDraftSettings } from "../../state/use-composer-drafts";
import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { SYNCING_SHOW_DELAY_MS } from "@t3tools/client-runtime/state/shell";
import {
  clubTaskParticipantUserInputsAtom,
  environmentThreadShells,
  threadEnvironment,
  unconfirmedEnvironmentAtom,
} from "../../state/threads";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { useProjects } from "../../state/entities";
import { useWorkspaceState } from "../../state/workspace";
import {
  projectThreadContentPresentation,
  threadSyncStatusLabel,
} from "./threadContentPresentation";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { ThreadFileNavigatorPane } from "../files/thread-file-navigator-pane";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import type { InspectorContent } from "../layout/inspector-panes";
import {
  threadDetailErrorIsCurrent,
  threadRouteIsHydrating,
  threadRouteOpensDraft,
} from "./thread-route-hydration";
import { useThreadHeader, type ThreadHeaderProps } from "./ThreadHeader";
import { ClubDmHeaderTitle } from "./ClubDmHeaderTitle";
import { ClubTaskHeaderTitle } from "../club/ClubTaskHeaderTitle";
import {
  resolveClubEnvironmentConnectionStatus,
  useDebouncedClubConnectionLabel,
} from "../club/clubConnectionStatus";
import { useClubHubRooms } from "../club/clubHubClient";
import { resolveClubTaskHeaderCode } from "../club/clubTaskHeaderCode";
import { isClubMobileApp } from "../club/clubMode";
import { useClubAccountAutoConnectPending } from "../club/clubAccountAutoConnect";
import {
  CLUB_LATER_SNOOZE_UNTIL,
  clubTaskStatus,
  isClubTaskLaterSnoozed,
  isTopLevelClubTask,
  resolveClubTaskParticipants,
} from "../club/clubTaskPresentation";
import { useClubMobilePalette } from "../club/clubTheme";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useThreadListActions } from "../home/useThreadListActions";
import { resumeThread } from "./resume-thread";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { openSettings } from "../settings/settings-navigation";
import {
  InspectorContentScope,
  ThreadInspectorHeader,
  ThreadInspectorPreview,
  type ThreadInspectorPresentation,
} from "./thread-inspector-preview";
import { useStartSideChat } from "./useStartSideChat";
import { useThreadStatusAnnouncements } from "./useThreadStatusAnnouncements";
import type { ThreadInspectorMode, ThreadInspectorTarget } from "./thread-inspector-navigation";

function ClubTaskRouteHeaderTitle(props: {
  readonly thread: EnvironmentThreadShell;
  readonly connectionLabel?: string | null;
}) {
  const resolveMessage = useMessages();
  const threads = useAtomValue(environmentThreadShells.threadShellsAtom);
  const { environments } = useWorkspaceState();
  const hubRooms = useClubHubRooms();
  const hubRoomsById = useMemo(() => new Map(hubRooms.map((room) => [room.id, room])), [hubRooms]);
  const headerCode = resolveClubTaskHeaderCode({
    thread: props.thread,
    localTaskNumber: props.thread.source.taskNumber,
    hubRoomsById,
  });
  const participants = resolveClubTaskParticipants(props.thread, threads);
  const clubTaskMeta = clubTaskStatus(props.thread, participants);
  const targetEnvironment = environments.find(
    (entry) => entry.environmentId === props.thread.environmentId,
  );
  const onlineCount = environments.filter(
    (entry) => entry.isEnabled && entry.connectionState === "connected",
  ).length;
  const machineLabel = onlineCount >= 2 ? targetEnvironment?.environmentLabel.trim() || null : null;
  return (
    <ClubTaskHeaderTitle
      title={props.thread.title}
      taskNumber={headerCode.taskNumber}
      taskCode={headerCode.taskCode}
      taskCodeKind={headerCode.kind}
      machineLabel={machineLabel}
      connectionLabel={props.connectionLabel}
      statusKey={clubTaskMeta?.key ?? null}
      statusLabel={clubTaskMeta?.label ? resolveMessage(clubTaskMeta.label) : null}
      statusTone={clubTaskMeta?.tone ?? null}
    />
  );
}
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useClubAccountAuth } from "../club/clubAccountAuth";
import { useClubBackToList } from "../club/useClubBackToList";

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const RECONNECT_ERROR_DELAY_MS = 5_000;

function ThreadRouteFallbackLayout(props: {
  readonly children: ReactNode;
  readonly opening?: boolean;
  readonly inspector?: ThreadInspectorPresentation | undefined;
}) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const title = props.opening ? "" : gt("Thread");
  return (
    <ThreadScreenFallback
      header={
        props.inspector ? (
          <ThreadInspectorHeader title={title} {...props.inspector} />
        ) : (
          <AppBar title={title} onBackToList={goBack} hideBottomBorder />
        )
      }
    >
      {props.children}
    </ThreadScreenFallback>
  );
}

const OpeningThreadLoadingScreen = memo(function OpeningThreadLoadingScreen(props: {
  readonly inspector?: ThreadInspectorPresentation | undefined;
}) {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout inspector={props.inspector} opening>
      <LoadingScreen message={gt("Opening thread…")} messagePlacement="above-spinner" embedded />
    </ThreadRouteFallbackLayout>
  );
});

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly draft?: NewTaskDraftRouteParams;
  readonly inspector?: ThreadInspectorTarget;
  readonly prompt?: string | string[];
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly inspectorPresentation?: ThreadInspectorPresentation;
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: () => ReactNode;
}

function ThreadUnavailableScreen(props: {
  readonly inspector?: ThreadInspectorPresentation | undefined;
  readonly actionLabel: string;
  readonly onAction: () => void;
}) {
  const gt = useGT();
  const club = isClubMobileApp();
  return (
    <ThreadRouteFallbackLayout inspector={props.inspector}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          paddingHorizontal: 24,
          paddingVertical: 32,
        }}
        className="bg-screen flex-1 android:bg-transparent"
      >
        <EmptyState
          title={club ? gt("Thread temporarily unavailable") : gt("Thread unavailable")}
          detail={
            club
              ? gt(
                  "This thread hasn't synced over the current connection yet. Try again later or go back to the inbox.",
                )
              : gt("This thread is not available in the current mobile snapshot.")
          }
          actionLabel={props.actionLabel}
          onAction={props.onAction}
        />
      </ScrollView>
    </ThreadRouteFallbackLayout>
  );
}

/** A thread that can't load opens a new task in its environment instead of a dead end. */
function UnavailableThreadDraftRedirect(props: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const projects = useProjects();
  const openDraft = useEffectEvent(() => {
    const project = projects.find((candidate) => candidate.environmentId === props.environmentId);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: project
          ? {
              requestId: uuidv4(),
              environmentId: String(project.environmentId),
              projectId: String(project.id),
            }
          : { requestId: uuidv4() },
      }),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces this route with a new draft thread route for the environment's project on mount
  useEffect(() => {
    openDraft();
  }, []);
  return <OpeningThreadLoadingScreen />;
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  // 外派任务（推送、工作记录或进度卡打开）是 Hub 上的对话，不是本机会话，换成只读的外派任务页。
  // 不放进 ThreadScreenHost：Host 底部自带占满剩余空间的 ThreadScreenOutlet，会把直接渲染的 children 挤成半屏。
  const outreachId = props.route.params?.draft
    ? null
    : clubOutreachIdFromThreadId(firstRouteParam(props.route.params?.threadId));
  if (outreachId !== null) {
    return <ClubOutreachTaskScreen key={outreachId} outreachId={outreachId} />;
  }
  return (
    <ThreadScreenHost>
      {props.route.params?.draft ? (
        <NewTaskDraftRouteScreen
          key={draftRouteIdentity(props.route.params.draft)}
          route={{ ...props.route, params: props.route.params.draft }}
        />
      ) : (
        <LiveThreadRouteController {...props} />
      )}
    </ThreadScreenHost>
  );
}

function LiveThreadRouteController(props: ThreadRouteScreenProps) {
  const gt = useGT();
  useAndroidWorkspaceBack();
  const connectionsReady = useConnectionsReady();
  const clubAccount = useClubAccountAuth();
  const autoConnectPending = useClubAccountAutoConnectPending();
  const selection = useThreadSelection(true);
  const {
    selectedThread,
    selectedThreadDetailState,
    selectedEnvironmentRuntime: routeEnvironmentRuntime,
  } = selection;
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const routeEnvironmentShellState = useEnvironmentShellReadiness(environmentId);
  const onReconnectEnvironment = useRetryEnvironment();
  const navigation = useNavigation();
  const routeName = useRoute().name;
  const routeConnectionState = routeEnvironmentRuntime?.connectionState ?? "available";
  const detailError = selectedThreadDetailState.error;
  const [errorBeforeConnected, setErrorBeforeConnected] = useState(() =>
    routeConnectionState === "connected" ? Option.none<string>() : detailError,
  );
  if (routeConnectionState !== "connected" && errorBeforeConnected !== detailError) {
    setErrorBeforeConnected(detailError);
  }
  if (environmentId === null || threadIdRaw === null) {
    return <OpeningThreadLoadingScreen inspector={props.inspectorPresentation} />;
  }

  if (selectedThread?.environmentId === environmentId && selectedThread.id === threadIdRaw) {
    return (
      <ThreadRouteContent
        {...props}
        selection={selection}
        selectedThread={selectedThread}
        onReconnectEnvironment={onReconnectEnvironment}
      />
    );
  }

  const stillHydrating = threadRouteIsHydrating({
    isLoadingConnections:
      !connectionsReady ||
      (isClubMobileApp() &&
        (clubAccount.loading ||
          (clubAccount.session !== null && routeEnvironmentRuntime === null && autoConnectPending))),
    environmentRegistered: routeEnvironmentRuntime !== null,
    localCacheRead:
      routeEnvironmentShellState.cacheRead &&
      selectedThreadDetailState !== EMPTY_ENVIRONMENT_THREAD_STATE,
    connectionState: routeConnectionState,
    shellStatus: routeEnvironmentShellState.status,
    shellHasError: routeEnvironmentShellState.hasError,
    detailStatus: selectedThreadDetailState.status,
    detailHasError: threadDetailErrorIsCurrent({
      connectionState: routeConnectionState,
      error: detailError,
      errorBeforeConnected,
    }),
  });

  if (stillHydrating) {
    return <OpeningThreadLoadingScreen inspector={props.inspectorPresentation} />;
  }

  if (
    !isClubMobileApp() &&
    routeName === "Thread" &&
    !props.inspectorPresentation &&
    threadRouteOpensDraft({
      connectionState: routeConnectionState,
      detailStatus: selectedThreadDetailState.status,
    })
  ) {
    return <UnavailableThreadDraftRedirect environmentId={environmentId} />;
  }

  return (
    <ThreadUnavailableScreen
      inspector={props.inspectorPresentation}
      actionLabel={
        isClubMobileApp()
          ? routeEnvironmentRuntime === null
            ? gt("Back to inbox")
            : gt("Reconnect machine")
          : routeEnvironmentRuntime === null
            ? gt("Manage environments")
            : gt("Reconnect environment")
      }
      onAction={() => {
        if (routeEnvironmentRuntime !== null) {
          onReconnectEnvironment(environmentId);
          return;
        }
        if (isClubMobileApp()) {
          if (navigation.canGoBack()) navigation.goBack();
          else navigation.dispatch(StackActions.replace("Home"));
          return;
        }
        openSettings(navigation, "SettingsEnvironments");
      }}
    />
  );
}

function ThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly selection: ReturnType<typeof useThreadSelection>;
    readonly selectedThread: EnvironmentThreadShell;
    readonly onReconnectEnvironment: ReturnType<typeof useRetryEnvironment>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { layout, showInspector, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const clubBackToList = useClubBackToList();
  const { selectedThread } = props;
  const {
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadProject,
    selectedEnvironmentConnection,
    selectedEnvironmentRuntime: routeEnvironmentRuntime,
    selectedThreadDetailState,
  } = props.selection;
  const segmentTopOffset = useBarOverlap();
  const [clubTaskTabState, setClubTaskTabState] = useState<{
    readonly threadKey: string;
    readonly tab: "conversation" | "deliverables";
  }>(() => ({ threadKey: "", tab: "conversation" }));
  useRememberThreadProject(selectedThreadProject);
  const rawCanOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const mergedLocalGroupHubRoomId = localGroupMergedHubRoomId(selectedThread?.club);
  const canOperateThread = rawCanOperateThread && mergedLocalGroupHubRoomId === null;
  const canReadTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalReadScope,
  );
  const canOperateTerminal = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthTerminalOperateScope,
  );
  const selectedThreadDetail = Option.getOrNull(selectedThreadDetailState.data);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const startSideChat = useStartSideChat();
  const composer = useThreadComposerState({ startSideChat });
  // This also revalidates the checkout status used by Club PRs and deliverables.
  const gitActions = useSelectedThreadGitActions();
  const { environmentId, id: threadId } = selectedThread;
  const routeThreadIdentity = scopedThreadKey(environmentId, threadId);
  const [focusedParticipantState, setFocusedParticipantState] = useState<{
    readonly threadKey: string;
    readonly participantId: ThreadId;
  } | null>(null);
  const focusedParticipantId =
    focusedParticipantState !== null && focusedParticipantState.threadKey === routeThreadIdentity
      ? focusedParticipantState.participantId
      : null;
  const participantUserInputs = useAtomValue(
    clubTaskParticipantUserInputsAtom(selectedThreadDetailRef),
  );
  const requests = useSelectedThreadRequests({
    participantUserInputs,
    focusedParticipantId,
  });
  useThreadStatusAnnouncements({
    threadKey:
      selectedThread === null || isProviderNativeSubagentThread(selectedThread.source)
        ? null
        : scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject:
      props.inspectorPresentation !== undefined && "onMaximize" in props.inspectorPresentation
        ? (selectedThread?.title ?? null)
        : null,
    approvalRequestId: requests.activePendingApproval?.requestId ?? null,
    userInputRequestId: requests.activePendingUserInputIsParticipant
      ? null
      : (requests.activePendingUserInput?.requestId ?? null),
    shellRequestId: selectedThread?.source.pendingRuntimeRequest?.id ?? null,
    shellPendingUserInput: selectedThread?.hasPendingUserInput === true,
    working: composer.activeWorkStartedAt !== null || composer.isCompacting,
    run: composer.selectedThreadAnnouncedRun,
    detailBehind: composer.selectedThreadDetailBehindShell,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, "thread interrupt");
  const resumeThreadQueue = useAtomCommand(threadEnvironment.resumeThreadQueue, {
    label: "resume queue",
    reportFailure: false,
  });
  const continueThreadRun = useAtomCommand(threadEnvironment.startTurn, {
    label: "continue thread",
    reportFailure: false,
  });
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "set thread runtime mode",
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    label: "set thread interaction mode",
    reportFailure: false,
  });
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "load earlier thread history",
    reportFailure: false,
  });
  const hasDeferredTurnWork =
    selectedThreadDetail?.visibleTurnItems.some(
      (row) => row.item.deferredWork?.deferredTurn === true,
    ) === true;
  const historyControls = (() => {
    const history = selectedThreadDetailState.history;
    if (!history.hasMoreHistory && history.error === null && !hasDeferredTurnWork) {
      return undefined;
    }
    return {
      hasMoreHistory: history.hasMoreHistory,
      loading: history.loading,
      error: history.error === null ? null : threadErrorText(history.error, m),
      hasDeferredTurnWork,
      onLoadEarlier: () =>
        loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        }).then(
          () => undefined,
          () => undefined,
        ),
      onLoadThrough: (throughEntryId: string) => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, throughEntryId },
        });
      },
    };
  })();
  const navigation = useNavigation();
  const goBackToWorkspace = useWorkspaceBackNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const clubPalette = useClubMobilePalette();
  const {
    settleThread,
    unsettleThread,
    archiveThread,
    unarchiveThread,
    snoozeThread,
    unsnoozeThread,
  } = useThreadListActions();
  const [clubTaskActionBusy, setClubTaskActionBusy] = useState(false);
  const clubTaskActionBusyRef = useRef(false);
  const exitClubTask = () => {
    if (props.onReturnToThread) {
      props.onReturnToThread();
      return;
    }
    goBackToWorkspace();
  };
  const runClubTaskAction = (
    action: () => Promise<boolean>,
    options?: { readonly exitOnSuccess?: boolean },
  ) => {
    if (clubTaskActionBusyRef.current) return;
    clubTaskActionBusyRef.current = true;
    setClubTaskActionBusy(true);
    void action()
      .then((succeeded) => {
        if (succeeded && options?.exitOnSuccess) {
          exitClubTask();
        }
      })
      .finally(() => {
        clubTaskActionBusyRef.current = false;
        setClubTaskActionBusy(false);
      });
  };
  const openPullRequest = useOpenPullRequest();
  const mergeBack = useAtomCommand(threadEnvironment.mergeBack, "merge thread back");
  const mergeBackTargetThreadId = resolveMergeBackTargetThreadId(selectedThreadDetail);
  const mergeBackRun =
    selectedThreadDetail === null ? null : resolveLatestMergeBackRun(selectedThreadDetail);
  const mergeBackBusyRef = useRef(false);
  const handleMergeBack = async () => {
    if (
      mergeBackBusyRef.current ||
      !selectedThread ||
      mergeBackTargetThreadId === null ||
      mergeBackRun === null
    ) {
      return;
    }
    mergeBackBusyRef.current = true;
    const result = await mergeBack({
      environmentId: selectedThread.environmentId,
      input: {
        sourceThreadId: selectedThread.id,
        targetThreadId: mergeBackTargetThreadId,
        runId: mergeBackRun.id,
        creationSource: "mobile",
      },
    });
    mergeBackBusyRef.current = false;
    if (result._tag !== "Success") return;
    selectDetail({
      name: "Thread",
      params: { environmentId: selectedThread.environmentId, threadId: mergeBackTargetThreadId },
    });
  };
  const params = props.route.params ?? {};
  // The chosen mode survives thread switches; "route" only applies while the route
  // supplies an inspector, which is also the default whenever it does.
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const previewTarget = props.inspectorPresentation ? undefined : params.inspector;
  const inspectorMode = (() => {
    if (previewTarget) return "preview";
    const mode =
      props.renderInspector === undefined
        ? chosenInspectorMode === "route"
          ? null
          : chosenInspectorMode
        : chosenInspectorMode === null || chosenInspectorMode === "route"
          ? "route"
          : chosenInspectorMode;
    return mode === "files" && selectedThreadCwd === null ? null : mode;
  })();
  const revealPreview = useEffectEvent(() => showInspector());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the workspace navigator's inspector pane when route params bring a preview target
  useEffect(() => {
    if (previewTarget) revealPreview();
  }, [previewTarget]);
  const { state: workspaceState } = useWorkspaceState();
  const routeConnectionState = routeEnvironmentRuntime?.connectionState ?? "available";
  const routeProbingSlow = routeEnvironmentRuntime?.probingSlow === true;
  const clubRouteConnectionLabel = useDebouncedClubConnectionLabel(
    resolveClubEnvironmentConnectionStatus(
      {
        networkStatus: workspaceState.networkStatus,
        connectionState: routeConnectionState,
        probingSlow: routeProbingSlow,
      },
      m,
    ),
  );
  const pendingDeliveryLabel =
    workspaceState.networkStatus === "offline"
      ? gt("Waiting for network")
      : routeConnectionState === "offline" ||
          routeConnectionState === "error" ||
          routeConnectionState === "unsupported"
        ? gt("Waiting for computer")
        : routeConnectionState !== "connected"
          ? gt("Waiting for connection")
          : null;
  const routeConnectionError = routeEnvironmentRuntime
    ? runtimeConnectionErrorText(routeEnvironmentRuntime, m)
    : null;
  const selectedThreadWithDraftSettings = selectedThread
    ? {
        ...selectedThread,
        modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
        runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
        interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      }
    : null;

  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const { sessions: knownTerminalSessions } = useKnownTerminalSessions({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
  });
  const terminalMenuSessions = buildTerminalMenuSessions(
    {
      knownSessions: knownTerminalSessions ?? [],
      workspaceRoot: selectedThreadProject?.workspaceRoot ?? null,
    },
    m,
  );
  const selectedThreadDetailWorktreePath = selectedThreadDetail?.thread.worktreePath ?? null;
  const handleReconnectEnvironment = () => {
    if (!environmentId) {
      return;
    }
    props.onReconnectEnvironment(environmentId);
  };

  const gitActionProgress = useGitActionProgress({
    environmentId,
    cwd: selectedThreadCwd,
  });

  const handleOpenGitInspector = () => {
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("git");
    showInspector();
  };
  const handleOpenFilesInspector = () => {
    if (selectedThread === null || selectedThreadCwd === null) {
      return;
    }
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode(props.renderInspector === undefined ? "files" : "route");
    showInspector();
  };
  const handleSelectInspectorFile = (path: string) => {
    if (selectedThread === null) {
      return;
    }
    const params = {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      path: path.split("/").filter((segment) => segment.length > 0),
    };
    navigation.navigate("ThreadFile", params);
  };
  const renderGitInspector = () => (
    <GitOverviewSheet presentation="inspector" route={{ params: { environmentId, threadId } }} />
  );
  const renderFilesInspector = () =>
    selectedThread !== null && selectedThreadCwd !== null ? (
      <InspectorSheetContext.Consumer>
        {(closeInspectorSheet) => (
          <ThreadFileNavigatorPane
            cwd={selectedThreadCwd}
            environmentId={selectedThread.environmentId}
            projectName={selectedThreadProject?.title ?? gt("Files")}
            selectedPath={null}
            onSelectFile={(path) =>
              closeInspectorSheet
                ? closeInspectorSheet(() => handleSelectInspectorFile(path))
                : handleSelectInspectorFile(path)
            }
          />
        )}
      </InspectorSheetContext.Consumer>
    ) : null;
  const renderPreviewInspector = () =>
    previewTarget ? (
      <ThreadInspectorPreviewWhileVisible
        target={previewTarget}
        renderThread={(screen) => <ThreadRouteScreen {...screen} />}
        onClose={toggleAuxiliaryPane}
        onOpen={(inspector) => {
          if (
            inspector.type === "thread" &&
            inspector.environmentId === environmentId &&
            inspector.threadId === threadId
          ) {
            toggleAuxiliaryPane();
            return;
          }
          navigation.setParams({ inspector });
        }}
      />
    ) : null;
  const inspectorContent: InspectorContent | null =
    inspectorMode === null
      ? null
      : {
          active: inspectorMode,
          resetKeys: [routeThreadIdentity, selectedThreadCwd],
          panes: [
            ...(inspectorMode === "preview"
              ? [
                  {
                    key: "preview",
                    render: renderPreviewInspector,
                  },
                ]
              : []),
            { key: "files", render: renderFilesInspector, prewarm: true },
            { key: "git", render: renderGitInspector, prewarm: true },
            ...(props.renderInspector ? [{ key: "route", render: props.renderInspector }] : []),
          ],
        };

  const handleOpenConnectionEditor = () => {
    void navigation.navigate("Connections");
  };
  const handleStopThread = () => {
    if (
      !selectedThread ||
      !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope) ||
      composer.interruptibleRunId === null
    ) {
      return;
    }
    return interruptThreadTurn({
      environmentId: selectedThread.environmentId,
      input: {
        threadId: selectedThread.id,
        runId: composer.interruptibleRunId,
      },
    });
  };

  const handleResumeQueue = async () => {
    if (!selectedThread) return;
    const result = await resumeThread({
      thread: selectedThread,
      resumableRunId: composer.resumableRunId,
      queueHeld: composer.queueHeld,
      runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
      interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
      modelSelection: composer.modelSelection,
      messageId: MessageId.make(uuidv4()),
      createdAt: new Date().toISOString(),
      setRuntimeMode: setThreadRuntimeMode,
      setInteractionMode: setThreadInteractionMode,
      startTurn: continueThreadRun,
      resumeQueue: resumeThreadQueue,
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt("Could not resume thread"),
        errorDisplayMessage(error, m) ?? gt("Try again."),
      );
    }
  };

  const handleOpenTerminal = (nextTerminalId?: string | null) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      (!readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope) &&
        !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope))
    ) {
      return;
    }

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      ...(nextTerminalId ? { terminalId: nextTerminalId } : {}),
    });
  };

  const handleOpenNewTerminal = () => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    const nextId = nextOpenTerminalId({
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: nextId,
    });
  };

  const handleRunProjectScript = async (script: ProjectScript) => {
    if (
      !selectedThread ||
      !selectedThreadProject?.workspaceRoot ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }

    const targetTerminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readEnvironmentScope(selectedThread.environmentId, AuthTerminalReadScope)
        ? { uniqueSuffix: uuidv4() }
        : {}),
      hasRunningTerminal: terminalMenuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const preferredWorktreePath = resolvePreferredThreadWorktreePath({
      threadShellWorktreePath: selectedThread.worktreePath ?? null,
      threadDetailWorktreePath: selectedThreadDetailWorktreePath,
    });
    const cwd = projectScriptCwd({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    const env = projectScriptRuntimeEnv({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    stagePendingTerminalLaunch({
      target: {
        environmentId: selectedThread.environmentId,
        threadId: selectedThread.id,
        terminalId: targetTerminalId,
      },
      launch: {
        cwd,
        worktreePath: preferredWorktreePath,
        env,
        initialInput: projectScriptTerminalInput(script.command),
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: targetTerminalId,
    });
  };
  const handleEditFailedCreation = async () => {
    const creation = selectedThreadCreation?.message;
    if (!creation?.creation) {
      return;
    }
    // Open recovery by draft id or the sheet creates an empty draft and strands restored content.
    try {
      await recoverFailedThreadDraft(creation);
    } catch (error) {
      Dialog.alert(gt("Could not restore draft"), errorDisplayMessage(error, m) ?? String(error));
      return;
    }
    clearPendingThreadCreationOutcome(routeThreadIdentity);
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: {
          draftId: restoredNewTaskDraftKey(creation.messageId),
          environmentId: String(creation.environmentId),
          projectId: String(creation.creation.projectId),
          ...(selectedThreadProject ? { title: selectedThreadProject.title } : {}),
        },
      }),
    );
  };
  const setupTurnStartedAt = composer.selectedThreadActivityRun?.startedAt ?? null;
  const { visible: worktreeSetup } = useWorktreeSetup({
    environmentId: selectedThread?.environmentId ?? null,
    threadId: selectedThread?.id ?? null,
    preparing:
      composer.selectedThreadActivityRun?.status === "preparing" ||
      selectedThread?.runtime?.status === "preparing" ||
      selectedThread?.worktreePath != null ||
      (selectedThreadCreation?.message.creation?.workspaceMode === "worktree" &&
        selectedThreadCreation.outcome == null),
    runs: selectedThreadDetail?.runs ?? [],
    followUpSent:
      composer.selectedThreadFeed.filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      ).length +
        composer.selectedThreadQueueCount >
      1,
  });
  const awaitingBootstrapTurn =
    worktreeSetup !== null
      ? worktreeSetup.phase === "running" && !worktreeSetupAgentStarted(worktreeSetup)
      : (selectedThreadDetail?.runs.some((run) => run.status === "preparing") ?? false);
  const cancelWorktreeSetup = useAtomCommand(vcsEnvironment.cancelWorktreeSetup);
  const handleCancelWorktreeSetup = () => {
    if (!selectedThread) return;
    void cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
  };
  const startLocalThread = useAtomCommand(threadEnvironment.startTurn, "work locally");
  const localResendBusy = useRef(false);
  const setupMessage = selectedThreadDetail?.messages.find((message) => message.role === "user");
  const handleWorkLocally = async () => {
    if (!selectedThread || !selectedThreadProject || !setupMessage || localResendBusy.current)
      return;
    localResendBusy.current = true;
    const result = await cancelWorktreeSetup({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id },
    });
    if (result._tag !== "Success" || !result.value.cancelled) {
      localResendBusy.current = false;
      return;
    }
    // V2 accepts launch before setup; cancellation cannot reject that delivery, so reuse server-owned prompt and uploads.
    const metadata = makeTurnCommandMetadata();
    const launched = await startLocalThread({
      environmentId: selectedThread.environmentId,
      input: buildProjectThreadStartTurnInput({
        ...metadata,
        projectId: selectedThread.projectId,
        projectCwd: selectedThreadProject.workspaceRoot,
        text: setupMessage.text,
        titleText: selectedThread.title,
        ...(setupMessage.context ? { context: setupMessage.context } : {}),
        uploadedAttachments: setupMessage.attachments,
        modelSelection: selectedThread.modelSelection,
        runtimeMode: selectedThread.runtimeMode,
        interactionMode: selectedThread.interactionMode,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        startFromOrigin: false,
        worktreeBranchName: "",
      }),
    });
    localResendBusy.current = false;
    if (launched._tag !== "Success") return;
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(selectedThread.environmentId),
        threadId: metadata.threadId,
      }),
    );
  };
  const creationState = ((): ThreadDetailScreenProps["creationState"] => {
    if (selectedThreadCreation === null) {
      return awaitingBootstrapTurn
        ? { kind: "preparing", preparingWorktree: true, serverOwned: true }
        : null;
    }
    if (selectedThreadCreation.outcome?.kind === "failed") {
      return {
        kind: "failed",
        reason: selectedThreadCreation.outcome.reason,
        onEditTask: handleEditFailedCreation,
      };
    }
    return {
      kind: "preparing",
      preparingWorktree: selectedThreadCreation.message.creation?.workspaceMode === "worktree",
      serverOwned: false,
    };
  })();
  // Queued creation displays its prompt before server creation; temporary not-found is expected.
  const contentPresentation =
    creationState !== null
      ? { kind: "ready" as const }
      : projectThreadContentPresentation({
          hasDetail: selectedThreadDetail !== null,
          detailError: Option.getOrNull(selectedThreadDetailState.error),
          detailDeleted: selectedThreadDetailState.status === "deleted",
          connectionState: routeConnectionState,
          resolve: m,
        });
  const connectionRetrying =
    routeConnectionState === "connecting" || routeConnectionState === "reconnecting";
  // Connection failures survive retries and app suspension.
  const retryConnectionError = useDelayedStatus(
    `${environmentId}:${connectionRetrying && routeConnectionError !== null}`,
    connectionRetrying ? routeConnectionError : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  const connectionStatusLabel = connectionRetryLabel(
    {
      connectionError: retryConnectionError,
      connectionState: routeConnectionState,
      connectionAwaitingApproval: routeEnvironmentRuntime?.connectionAwaitingApproval === true,
    },
    m,
  );
  const environmentUnconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const syncError = Option.isSome(selectedThreadDetailState.error);
  // A thread this client is creating has nothing older to sync, and cached messages only sync on
  // a connected host. One that reads live can still be behind while its socket has not answered
  // since the app came back.
  const threadSyncLabel =
    creationState === null &&
    connectionStatusLabel === null &&
    !syncError &&
    (routeConnectionState === "connected" || contentPresentation.kind !== "ready")
      ? threadSyncStatusLabel(
          environmentUnconfirmed && selectedThreadDetailState.status === "live"
            ? "synchronizing"
            : selectedThreadDetailState.status,
          contentPresentation.kind,
          m,
        )
      : null;
  const selectedDraftSettings = useComposerDraftSettings(routeThreadIdentity);
  // Transient states go in the header subtitle so the composer's status slot doesn't jump.
  const delayedConnectionLabel = useDelayedStatus(routeThreadIdentity, connectionStatusLabel);
  const delayedSyncLabel = useDelayedStatus(
    routeThreadIdentity,
    threadSyncLabel,
    SYNCING_SHOW_DELAY_MS,
  );
  const threadStatusLabel = delayedConnectionLabel ?? delayedSyncLabel;
  const syncingMessages =
    delayedConnectionLabel === null &&
    delayedSyncLabel !== null &&
    contentPresentation.kind === "ready" &&
    !syncError;
  const serverConfig = routeEnvironmentRuntime?.serverConfig ?? null;
  const clubName = resolveClubThreadTitle(selectedThread, serverConfig?.settings.clubAgents);
  const inspectorHeader = props.inspectorPresentation ? (
    <ThreadInspectorHeader
      title={clubName}
      subtitle={threadStatusLabel ?? undefined}
      {...props.inspectorPresentation}
    />
  ) : null;
  const clubDm =
    Platform.OS === "ios" && selectedThread.club?.kind === "dm" ? selectedThread.club : null;
  const clubTask = isTopLevelClubTask(selectedThread) ? selectedThread.club : null;
  const iosClubTaskHeader = Platform.OS === "ios" && clubTask !== null;
  const clubTaskTab: "conversation" | "deliverables" =
    clubTask && clubTaskTabState.threadKey === routeThreadIdentity
      ? clubTaskTabState.tab
      : "conversation";
  const selectClubTaskTab = (tab: "conversation" | "deliverables") => {
    if (tab === "deliverables") {
      Keyboard.dismiss();
    }
    setClubTaskTabState({ threadKey: routeThreadIdentity, tab });
  };
  const clubTaskAccepted = selectedThread.settledOverride === "settled";
  const clubTaskArchived = selectedThread.archivedAt !== null;
  const clubTaskSnoozed = clubTask ? isClubTaskLaterSnoozed(selectedThread) : false;
  const clubTaskCanOperate =
    canOperateThread && routeConnectionState === "connected" && !clubTaskActionBusy;
  const clubTaskPrimaryAction = clubTask
    ? clubTaskArchived
      ? {
          id: "unarchive-task",
          title: m(CLUB_TASK_ACTION_LABELS.reopen),
          icon: "arrow.uturn.backward" as const,
          tintColor: undefined,
          kind: "unarchive" as const,
        }
      : {
          id: clubTaskAccepted ? "reopen-accepted-task" : "accept-task",
          title: m(
            clubTaskAccepted ? CLUB_TASK_ACTION_LABELS.reopen : CLUB_TASK_ACTION_LABELS.accept,
          ),
          icon: clubTaskAccepted
            ? ("arrow.uturn.backward" as const)
            : ("checkmark.circle" as const),
          tintColor: clubTaskAccepted ? undefined : clubPalette.statusDone,
          kind: clubTaskAccepted ? ("unsettle" as const) : ("settle" as const),
        }
    : null;
  const handleClubTaskPrimaryAction = () => {
    if (!clubTaskPrimaryAction) return;
    if (clubTaskPrimaryAction.kind === "unarchive") {
      runClubTaskAction(() => unarchiveThread(selectedThread));
      return;
    }
    if (clubTaskPrimaryAction.kind === "unsettle") {
      runClubTaskAction(() => unsettleThread(selectedThread));
      return;
    }
    runClubTaskAction(() => settleThread(selectedThread), { exitOnSuccess: true });
  };
  const confirmCloseClubTask = () => {
    if (!clubTaskCanOperate) return;
    Dialog.confirm({
      ...clubTaskAbandonConfirm(m),
      destructive: true,
      onConfirm: () =>
        runClubTaskAction(() => archiveThread(selectedThread), { exitOnSuccess: true }),
    });
  };
  const clubAgent = clubDm?.agentId ? serverConfig?.settings.clubAgents[clubDm.agentId] : undefined;
  const clubActivity = (() => {
    if (clubRouteConnectionLabel !== null) {
      return {
        label: clubRouteConnectionLabel,
        presence: null,
      };
    }
    if (selectedThread.hasPendingApprovals)
      return {
        label: gt("Awaiting approval", { $context: "agent presence" }),
        presence: "waiting" as const,
      };
    if (selectedThread.hasPendingUserInput)
      return {
        label: gt("Awaiting reply", { $context: "agent presence" }),
        presence: "waiting" as const,
      };
    switch (selectedThread.runtime?.status) {
      case "running":
        return {
          label: gt("Working", { $context: "agent presence" }),
          presence: "running" as const,
        };
      case "preparing":
      case "starting":
        return {
          label: gt("Preparing", { $context: "agent presence" }),
          presence: "waiting" as const,
        };
      case "waiting":
        return { label: gt("Waiting"), presence: "waiting" as const };
      case "queued":
        return { label: gt("Queued"), presence: "waiting" as const };
      case "failed":
        return {
          label: gt("Error", { $context: "agent presence" }),
          presence: "failed" as const,
        };
      default:
        return {
          label: gt("Idle", { $context: "agent presence" }),
          presence: "online" as const,
        };
    }
  })();
  const clubProvider =
    serverConfig?.providers.find(
      (provider) => provider.instanceId === selectedThread.modelSelection.instanceId,
    )?.driver ?? null;
  const canStartClubConversation =
    canOperateThread &&
    composer.queuedRunEdit === null &&
    requests.activePendingApproval === null &&
    requests.activePendingUserInput === null &&
    selectedThread.latestRun !== null &&
    serverConfig?.environment.capabilities.freshContext === true;
  const freshSessionPending =
    canStartClubConversation && selectedDraftSettings.freshContext === true;
  const clubVisiblePullRequests = visibleThreadPullRequests(selectedThread.pullRequests);
  const clubPrimaryPullRequest =
    clubVisiblePullRequests[0] ??
    selectedThread.linkedPullRequest ??
    selectedThread.branchPullRequest ??
    (gitStatus.data?.pr
      ? {
          number: gitStatus.data.pr.number,
          url: gitStatus.data.pr.url,
          state: gitStatus.data.pr.state,
        }
      : null);
  const clubPullRequestCount =
    clubVisiblePullRequests.length > 0
      ? clubVisiblePullRequests.length
      : clubPrimaryPullRequest
        ? 1
        : 0;
  const clubPullRequestState =
    clubVisiblePullRequests[0]?.snapshot?.state ??
    (clubPrimaryPullRequest && "state" in clubPrimaryPullRequest
      ? clubPrimaryPullRequest.state
      : null);
  const clubPullRequestTint =
    clubPullRequestState === "merged"
      ? clubPalette.statusDone
      : clubPullRequestState === "closed"
        ? clubPalette.statusFailed
        : clubPalette.statusRunning;
  const clubPullRequestLabel =
    clubPullRequestCount > 1
      ? `PR · ${clubPullRequestCount}`
      : clubPrimaryPullRequest
        ? `#${clubPrimaryPullRequest.number}`
        : null;
  const handleOpenClubPullRequest = () => {
    if (clubPullRequestCount > 1 || !clubPrimaryPullRequest?.url) {
      navigation.navigate("ThreadPullRequests", {
        environmentId: String(selectedThread.environmentId),
        threadId: String(selectedThread.id),
      });
      return;
    }
    void openPullRequest(clubPrimaryPullRequest.url);
  };
  const clubSessionMenuItems = canStartClubConversation
    ? [
        {
          id: "new-conversation",
          title: freshSessionPending
            ? gt("Cancel new session")
            : gt("New session", {
                $context: "button, starts a fresh agent session",
              }),
          subtitle: freshSessionPending
            ? gt("Keep the current context and continue")
            : gt("Start a new conversation with the next message"),
          icon: "plus.bubble" as const,
          onPress: () => setFreshSessionPending(routeThreadIdentity, !freshSessionPending),
        },
      ]
    : [];
  const customHeader =
    inspectorHeader ??
    (clubDm ? (
      <AppBar
        title={clubName}
        subtitle={clubActivity.presence === "online" ? undefined : clubActivity.label}
        surfaceColor={clubPalette.canvas}
        onBackToList={clubBackToList}
        iosTitleContent={
          <ClubDmHeaderTitle
            environmentId={selectedThread.environmentId}
            agentId={clubDm.agentId ?? selectedThread.id}
            name={clubName}
            status={clubActivity.label}
            presence={clubActivity.presence}
            provider={clubProvider}
            avatarUrl={clubAgent?.avatarUrl}
            onPress={
              clubDm.agentId
                ? () =>
                    navigation.dispatch(
                      StackActions.push("ClubAgentProfile", {
                        environmentId: selectedThread.environmentId,
                        agentId: clubDm.agentId!,
                        threadId: selectedThread.id,
                      }),
                    )
                : undefined
            }
          />
        }
        trailing={
          clubPullRequestLabel !== null ? (
            <ScreenHeaderButton
              accessibilityLabel={gt("View PR {label}", { label: clubPullRequestLabel })}
              label={clubPullRequestLabel}
              icon={PullRequestGlyph.pullRequest}
              tintColor={clubPullRequestTint}
              separateBackground
              onPress={handleOpenClubPullRequest}
            />
          ) : undefined
        }
        menus={[
          {
            title: gt("More"),
            icon: "ellipsis",
            items: [
              ...(clubDm.agentId
                ? [
                    {
                      id: "agent-profile",
                      title: gt("Agent profile"),
                      icon: "person.crop.circle",
                      onPress: () =>
                        navigation.dispatch(
                          StackActions.push("ClubAgentProfile", {
                            environmentId: selectedThread.environmentId,
                            agentId: clubDm.agentId!,
                            threadId: selectedThread.id,
                          }),
                        ),
                    },
                  ]
                : []),
              ...clubSessionMenuItems,
            ],
          },
        ]}
        backInSplitView={
          props.onReturnToThread
            ? {
                accessibilityLabel: gt("Back to thread"),
                icon: "chevron.left",
                onPress: props.onReturnToThread,
              }
            : undefined
        }
        hideBottomBorder
      />
    ) : iosClubTaskHeader && clubTaskPrimaryAction ? (
      <AppBar
        title={selectedThread.title}
        subtitle={clubRouteConnectionLabel ?? undefined}
        surfaceColor={clubPalette.canvas}
        onBackToList={clubBackToList}
        iosTitleContent={
          <ClubTaskRouteHeaderTitle
            thread={selectedThread}
            connectionLabel={clubRouteConnectionLabel}
          />
        }
        trailing={
          <ScreenHeaderButton
            accessibilityLabel={clubTaskPrimaryAction.title}
            label={clubTaskPrimaryAction.title}
            icon={clubTaskPrimaryAction.icon}
            tintColor={clubTaskPrimaryAction.tintColor}
            disabled={!clubTaskCanOperate}
            separateBackground
            onPress={handleClubTaskPrimaryAction}
          />
        }
        menus={[
          {
            title: gt("More"),
            icon: "ellipsis",
            items: [
              ...(!clubTaskArchived && !clubTaskAccepted
                ? [
                    {
                      id: "toggle-later",
                      title: m(
                        clubTaskSnoozed
                          ? CLUB_TASK_ACTION_LABELS.unsnooze
                          : CLUB_TASK_ACTION_LABELS.snooze,
                      ),
                      icon: clubTaskSnoozed ? "bell" : "clock",
                      disabled: !clubTaskCanOperate,
                      onPress: () =>
                        runClubTaskAction(() =>
                          clubTaskSnoozed
                            ? unsnoozeThread(selectedThread)
                            : snoozeThread(selectedThread, CLUB_LATER_SNOOZE_UNTIL),
                        ),
                    },
                    {
                      id: "close-task",
                      title: m(CLUB_TASK_ACTION_LABELS.abandon),
                      icon: "xmark.circle",
                      destructive: true,
                      disabled: !clubTaskCanOperate,
                      onPress: confirmCloseClubTask,
                    },
                  ]
                : []),
              ...(selectedThreadCwd !== null
                ? [
                    {
                      id: "task-deliverables",
                      title: gt("All workspace files"),
                      icon: "folder",
                      onPress: handleOpenFilesInspector,
                    },
                  ]
                : []),
              ...(selectedThreadProject?.workspaceRoot && (canReadTerminal || canOperateTerminal)
                ? [
                    {
                      id: "task-terminal",
                      title: gt("Terminal"),
                      icon: "terminal",
                      onPress: () => handleOpenTerminal(),
                    },
                  ]
                : []),
              ...clubSessionMenuItems,
            ],
          },
        ]}
        backInSplitView={
          props.onReturnToThread
            ? {
                accessibilityLabel: gt("Back to tasks"),
                icon: "chevron.left",
                onPress: props.onReturnToThread,
              }
            : undefined
        }
        hideBottomBorder
      />
    ) : null);

  const renderScreen = (header: ReactNode) => (
    <ThreadScreenBinding
      header={header}
      canOperateThread={canOperateThread}
      selectedThread={selectedThreadWithDraftSettings ?? selectedThread}
      selectedThreadDetailRef={selectedThreadDetailRef}
      contentPresentation={contentPresentation}
      syncing={syncingMessages}
      extraTopInset={
        !props.inspectorPresentation && (clubTask || mergedLocalGroupHubRoomId !== null)
          ? CLUB_TASK_SEGMENT_HEIGHT
          : 0
      }
      overlay={
        clubTask && !props.inspectorPresentation ? (
          <>
            {clubTaskTab === "deliverables" ? (
              <View
                testID="club-deliverables-pane"
                style={[StyleSheet.absoluteFill, { zIndex: 11, elevation: 11 }]}
              >
                <ClubDeliverablesView
                  thread={selectedThread.source}
                  threadShell={selectedThread}
                  project={selectedThreadProject}
                  runtime={routeEnvironmentRuntime}
                  environmentId={selectedThread.environmentId}
                  projection={selectedThreadDetail}
                  gitStatus={gitStatus.data ?? null}
                  cwd={selectedThreadCwd}
                  canOperate={clubTaskCanOperate}
                  topInset={segmentTopOffset + CLUB_TASK_SEGMENT_HEIGHT}
                  onOpenConversation={() => selectClubTaskTab("conversation")}
                  onOpenFilesInspector={
                    selectedThreadCwd !== null ? handleOpenFilesInspector : undefined
                  }
                  onSelectWorkspaceFile={handleSelectInspectorFile}
                />
              </View>
            ) : null}
            <ClubTaskSegmentBar
              activeTab={clubTaskTab}
              topOffset={segmentTopOffset}
              onSelectTab={selectClubTaskTab}
            />
          </>
        ) : mergedLocalGroupHubRoomId !== null && !props.inspectorPresentation ? (
          <View
            style={{
              position: "absolute",
              top: segmentTopOffset,
              left: 0,
              right: 0,
              height: CLUB_TASK_SEGMENT_HEIGHT,
              zIndex: 12,
              elevation: 12,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 16,
              backgroundColor: clubPalette.surface,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: clubPalette.hair,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ flex: 1, fontSize: 12, color: clubPalette.muted, marginRight: 8 }}
            >
              {gt("Viewing earlier local messages (read-only)")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                selectDetail({
                  name: "ClubHubRoom",
                  params: { roomId: mergedLocalGroupHubRoomId },
                })
              }
              style={{ paddingVertical: 4, paddingHorizontal: 8 }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: clubPalette.statusRunning,
                }}
              >
                {gt("Back to group chat")}
              </Text>
            </Pressable>
          </View>
        ) : undefined
      }
      screenTone={connectionTone(
        routeConnectionState,
        routeEnvironmentRuntime?.connectionAwaitingApproval === true,
        m,
      )}
      connectionError={routeConnectionError}
      environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
      feedbackSubmissions={composer.feedbackSubmissions}
      onDismissFeedback={composer.dismissFeedback}
      selectedThreadFeed={composer.selectedThreadFeed}
      pendingHandoff={composer.pendingHandoff}
      activityRun={composer.selectedThreadActivityRun}
      activeWorkStartedAt={
        creationState?.kind === "preparing" ||
        (worktreeSetup !== null && setupTurnStartedAt === null)
          ? null
          : composer.activeWorkStartedAt
      }
      isCompacting={composer.isCompacting}
      highContextUsage={composer.highContextUsage}
      onCompactContext={() => void composer.onSendCommand("/compact")}
      compactBeforeSend={composer.compactBeforeSend}
      runlessWorkActive={composer.runlessWorkActive}
      extensionStatuses={composer.extensionStatuses}
      providerSubagentStatus={composer.providerSubagentStatus}
      creationState={creationState}
      worktreeSetup={
        worktreeSetup
          ? {
              snapshot: worktreeSetup,
              turnStarted: setupTurnStartedAt !== null,
              onCancel: handleCancelWorktreeSetup,
              onWorkLocally: setupMessage && selectedThreadProject ? handleWorkLocally : null,
            }
          : null
      }
      activePendingApproval={requests.activePendingApproval}
      activePendingApprovals={requests.activePendingApprovals}
      respondingApprovalId={requests.respondingApprovalId}
      activePendingUserInput={requests.activePendingUserInput}
      activePendingUserInputThreadId={requests.activePendingUserInputThreadId}
      activePendingUserInputSourceLabel={requests.activePendingUserInputSourceLabel}
      activePendingUserInputIsParticipant={requests.activePendingUserInputIsParticipant}
      focusedParticipantId={focusedParticipantId}
      onFocusParticipant={(participantId) =>
        setFocusedParticipantState({ threadKey: routeThreadIdentity, participantId })
      }
      onClearFocusedParticipant={() => setFocusedParticipantState(null)}
      activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
      activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
      respondingUserInputId={requests.respondingUserInputId}
      connectionStateLabel={routeConnectionState}
      historyControls={historyControls}
      activeThreadBusy={composer.activeThreadBusy}
      canStopThread={awaitingBootstrapTurn || composer.interruptibleRunId !== null}
      queuedRunEdit={composer.queuedRunEdit}
      composerDraftKey={composer.composerDraftKey}
      followUpBehavior={composer.followUpBehavior}
      canSteerActiveTurn={composer.canSteerActiveTurn}
      isSavingQueuedEdit={composer.isSavingQueuedEdit}
      onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
      onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
      environmentId={selectedThread.environmentId}
      projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
      threadCwd={selectedThreadCwd}
      selectedThreadQueueCount={composer.selectedThreadQueueCount}
      queuedMessages={
        selectedThreadCreation && selectedThreadCreation.outcome?.kind !== "delivered"
          ? [selectedThreadCreation.message, ...composer.selectedThreadQueuedMessages]
          : composer.selectedThreadQueuedMessages
      }
      dispatchingMessageId={composer.dispatchingQueuedMessageId}
      pendingDeliveryLabel={pendingDeliveryLabel}
      layoutVariant={layout.variant}
      inspector={props.inspectorPresentation !== undefined}
      usesAutomaticContentInsets={usesNativeHeaderGlass}
      onOpenConnectionEditor={handleOpenConnectionEditor}
      promptSuggestion={composer.promptSuggestion}
      onChangeDraftMessage={composer.onChangeDraftMessage}
      onPickDraftMedia={composer.onPickDraftMedia}
      onPickDraftFiles={composer.onPickDraftFiles}
      onNativePasteImages={composer.onNativePasteImages}
      onNativePasteText={composer.onNativePasteText}
      onRemoveDraftImage={composer.onRemoveDraftImage}
      serverConfig={serverConfig}
      onStopThread={awaitingBootstrapTurn ? handleCancelWorktreeSetup : handleStopThread}
      onResumeQueue={composer.canResume ? handleResumeQueue : null}
      onSendMessage={composer.onSendMessage}
      offersSideChat={composer.sideChatUnavailableReason === null}
      onSendCommand={composer.onSendCommand}
      onReconnectEnvironment={handleReconnectEnvironment}
      canSwitchThreadProvider={composer.canSwitchThreadProvider}
      onRespondToApproval={requests.onRespondToApproval}
      onSelectUserInputOption={requests.onSelectUserInputOption}
      onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
      onSubmitUserInput={requests.onSubmitUserInput}
      onDismissUserInput={requests.onDismissUserInput}
    />
  );

  return (
    <>
      {!props.inspectorPresentation && inspectorContent ? (
        <Inspector
          // A route's own inspector (files) opens once per thread; going back keeps the user's choice.
          revealKey={
            props.renderInspector !== undefined && selectedThreadCwd !== null
              ? routeThreadIdentity
              : undefined
          }
          content={inspectorContent}
        />
      ) : null}
      <GitActionProgressOverlay
        progress={gitActionProgress}
        onDismiss={dismissGitActionResult}
        onOpenPullRequest={openPullRequest}
      />
      {customHeader ? (
        renderScreen(customHeader)
      ) : (
        <WorkspaceThreadScreenBinding
          renderScreen={renderScreen}
          title={clubName}
          statusLabel={threadStatusLabel}
          subtitleAccent={threadStatusLabel !== null && syncingMessages}
          thread={selectedThread}
          projectTitle={selectedThreadProject?.title ?? null}
          environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? null}
          gitControls={{
            environmentId,
            threadId,
            onOpenGitInspector: handleOpenGitInspector,
            onMergeBack:
              mergeBackTargetThreadId !== null && mergeBackRun !== null
                ? () => void handleMergeBack()
                : undefined,
            currentBranch: selectedThread?.branch ?? null,
            gitStatus: gitStatus.data,
            gitOperationLabel:
              gitActionProgress.phase === "running" ? gitActionProgress.label : null,
            canOpenTerminal:
              Boolean(selectedThreadProject?.workspaceRoot) &&
              (canReadTerminal || canOperateTerminal),
            canOperateTerminal,
            canOpenFiles: Boolean(selectedThreadProject?.workspaceRoot),
            projectScripts: selectedThreadProject
              ? resolveProjectScripts(
                  routeEnvironmentRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
                  selectedThreadProject,
                )
              : [],
            terminalSessions: terminalMenuSessions,
            onOpenTerminal: handleOpenTerminal,
            onOpenNewTerminal: handleOpenNewTerminal,
            onRunProjectScript: handleRunProjectScript,
            onPull: gitActions.onPullSelectedThreadBranch,
            onRunAction: gitActions.onRunSelectedThreadGitAction,
          }}
          hasThreadCwd={selectedThreadCwd !== null}
          inspectorMode={inspectorMode}
          onOpenFilesInspector={handleOpenFilesInspector}
          {...(props.onReturnToThread ? { onReturnToThread: props.onReturnToThread } : {})}
        />
      )}
    </>
  );
}

// Only the workspace header needs these menu subscriptions. The shared screen outlet
// renders its AppBar from the binding, so switching header types reuses that instance.
function WorkspaceThreadScreenBinding({
  renderScreen,
  thread,
  projectTitle,
  environmentLabel,
  statusLabel,
  ...headerProps
}: Omit<ThreadHeaderProps, "subtitle"> & {
  readonly renderScreen: (header: ReactNode) => ReactNode;
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
  readonly environmentLabel: string | null;
  readonly statusLabel: string | null;
}) {
  const gt = useGT();
  const delegatedFrom = thread.delegatedFrom ?? null;
  const delegatedFromRef =
    delegatedFrom === null
      ? null
      : scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId);
  // The title it had at delegation, until this client sees the parent itself.
  const delegatedFromThread = useThreadShell(delegatedFromRef);
  const headerSubtitle = [
    projectTitle,
    environmentLabel,
    // A linked environment's delegated task names its parent; other linked work its origin.
    delegatedFrom !== null
      ? gt("Subagent of {title}", { title: delegatedFromThread?.title ?? delegatedFrom.title })
      : thread.linkOrigin
        ? gt("From {origin}", { origin: thread.linkOrigin.label })
        : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const header = useThreadHeader({
    ...headerProps,
    subtitle: statusLabel ?? headerSubtitle,
  });
  return renderScreen(<AppBar {...header} />);
}

export function FullscreenThreadRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly threadId: string;
  }>,
) {
  const navigation = useNavigation();
  return (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={props.route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}

/** Reads the pane state itself, so a sidebar toggle doesn't re-render the whole thread screen. */
function ThreadInspectorPreviewWhileVisible(props: Parameters<typeof ThreadInspectorPreview>[0]) {
  const { panes } = useWorkspacePaneState();
  return panes.auxiliaryPaneVisible ? <ThreadInspectorPreview {...props} /> : null;
}
