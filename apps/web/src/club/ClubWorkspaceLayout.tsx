import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import type {
  DevicePlatform,
  EnvironmentId,
  HubUser,
  MessageId,
  PullRequestRef,
  ScopedThreadRef,
} from "@t3tools/contracts";

import {
  usePreviewPanelInlineSize,
  type PreviewPanelInlineSize,
} from "../hooks/usePreviewPanelInlineSize";
import { observeResize } from "../lib/observeResize";
import { isTopLevelClubTask } from "./clubTaskState";
import { useQuietThreadShells } from "../state/entities";
import type { ClubConfirmedAnswer } from "./ClubConfirmationCard";
import type { ClubTaskSegment } from "./clubTaskState";
import {
  EMPTY_CLUB_TASK_NAVIGATION,
  pushClubTask,
  resolveClubFilePreviewTarget,
  resolveClubTaskFinishExit,
  selectClubTask,
  shouldOpenClubProfile,
  type ClubTaskBackResolution,
  type ClubTaskNavigationState,
} from "./clubWorkspaceLayout.logic";
import {
  isNarrowClubViewport,
  readClubWorkspaceViewSnapshot,
  registerClubFilePreviewController,
  type ClubActiveFile,
  type ClubActiveFileInput,
  type ClubFilePreviewController,
} from "./clubFilePreviewController";

export type { ClubActiveFile, ClubActiveFileInput } from "./clubFilePreviewController";

export type ClubNavigationMode = "messages" | "tasks" | "members";

export type ClubSelectedMember =
  | { readonly kind: "agent"; readonly environmentId: EnvironmentId; readonly agentId: string }
  | { readonly kind: "person"; readonly user: HubUser };

export interface ClubActivePullRequest {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly revealUrl?: string | undefined;
}

export type ClubExpandedPreview =
  | { readonly kind: "browser"; readonly threadRef: ScopedThreadRef; readonly tabId: string }
  | {
      readonly kind: "device";
      readonly threadRef: ScopedThreadRef;
      readonly hostId: string;
      readonly deviceId: string;
      readonly platform: DevicePlatform;
      readonly name: string;
    };

interface ClubWorkspaceLayout {
  setupAnswers: Record<string, ClubConfirmedAnswer[]>;
  setSetupAnswers: Dispatch<SetStateAction<Record<string, ClubConfirmedAnswer[]>>>;
  navigationMode: ClubNavigationMode;
  setNavigationMode: Dispatch<SetStateAction<ClubNavigationMode>>;
  selectedMember: ClubSelectedMember | null;
  selectMember: (member: ClubSelectedMember | null) => void;
  taskSegment: ClubTaskSegment;
  setTaskSegment: Dispatch<SetStateAction<ClubTaskSegment>>;
  taskSourceRef: ScopedThreadRef | null;
  setTaskSourceRef: Dispatch<SetStateAction<ScopedThreadRef | null>>;
  activeGroupId: string | null;
  groupFocusTarget: {
    readonly groupId: string;
    readonly seq: number;
    readonly requestId: number;
  } | null;
  openGroup: (groupId: string, options?: { readonly focusSeq?: number }) => void;
  clearGroupFocusTarget: (requestId: number) => void;
  closeGroup: () => void;
  selectedTaskRef: ScopedThreadRef | null;
  selectedHubTaskId: string | null;
  taskReturnStack: ReadonlyArray<ScopedThreadRef>;
  selectTask: (threadRef: ScopedThreadRef) => void;
  selectHubTask: (roomId: string) => void;
  pushTask: (threadRef: ScopedThreadRef) => void;
  restoreTaskNavigation: (nextState: ClubTaskNavigationState) => void;
  profileRef: ScopedThreadRef | null;
  openProfile: (threadRef: ScopedThreadRef) => void;
  clearSelectedTask: () => void;
  clearProfile: () => void;
  activePullRequest: ClubActivePullRequest | null;
  openPullRequest: (target: ClubActivePullRequest) => void;
  closePullRequest: () => void;
  activeDiffThreadRef: ScopedThreadRef | null;
  openDiff: (threadRef: ScopedThreadRef) => void;
  closeDiff: () => void;
  activeFile: ClubActiveFile | null;
  openFile: (file: ClubActiveFileInput) => void;
  closeFile: () => void;
  profileMessageTarget: {
    threadRef: ScopedThreadRef;
    messageId: MessageId;
    requestId: number;
  } | null;
  revealProfileMessage: (threadRef: ScopedThreadRef, messageId: MessageId) => void;
  finishProfileMessageReveal: (requestId: number) => void;
  taskOpen: boolean;
  setTaskOpen: Dispatch<SetStateAction<boolean>>;
  taskMaximized: boolean;
  setTaskMaximized: Dispatch<SetStateAction<boolean>>;
  expandedPreview: ClubExpandedPreview | null;
  setExpandedPreview: Dispatch<SetStateAction<ClubExpandedPreview | null>>;
  conversationTitleHost: HTMLDivElement | null;
  setConversationTitleHost: Dispatch<SetStateAction<HTMLDivElement | null>>;
}

const ClubWorkspaceLayoutContext = createContext<ClubWorkspaceLayout | null>(null);
const ClubTaskInlineSizeContext = createContext<PreviewPanelInlineSize | null>(null);

/** True when AppSidebarLayout keeps a non-route Club workspace mounted and only needs the modal Outlet. */
export const ClubModalOnlyRouteContext = createContext(false);

function readObservedHostWidth(
  entries: readonly ResizeObserverEntry[] | undefined,
  host: HTMLElement,
): number {
  const entry = entries?.[0];
  const borderBoxWidth = entry?.borderBoxSize?.[0]?.inlineSize;
  if (typeof borderBoxWidth === "number") return borderBoxWidth;
  if (entry) return entry.contentRect.width;
  return host.getBoundingClientRect().width;
}

function ClubTaskInlineSizeProvider({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const taskInlineSize = usePreviewPanelInlineSize({
    enabled,
    widthStorageKey: "club:task-panel-width",
    defaultWidth: 400,
  });
  const baseObserveRow = taskInlineSize.observeRow;
  const observeTaskRow = (host: HTMLElement) => {
    const stopObservingRow = baseObserveRow(host);
    const wrapper = host.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
    // Only .club-native-topbar reads --club-task-column-width; writing it on the root
    // sidebar-wrapper would invalidate inherited custom properties across the entire app.
    const resolveTopbar = () => wrapper?.querySelector<HTMLElement>(".club-native-topbar") ?? null;
    let target: HTMLElement | null = resolveTopbar();
    let lastWidthPx = "";
    const updateTaskWidth = (entries?: readonly ResizeObserverEntry[]) => {
      const nextWidthPx = `${readObservedHostWidth(entries, host)}px`;
      if (nextWidthPx === lastWidthPx && target?.isConnected) return;
      if (!target || !target.isConnected) target = resolveTopbar();
      lastWidthPx = nextWidthPx;
      target?.style.setProperty("--club-task-column-width", nextWidthPx);
    };
    updateTaskWidth();
    const stopObservingPanel = observeResize(host, updateTaskWidth);
    return () => {
      stopObservingRow();
      stopObservingPanel();
      target?.style.removeProperty("--club-task-column-width");
    };
  };
  const value: PreviewPanelInlineSize = {
    width: taskInlineSize.width,
    handlers: taskInlineSize.handlers,
    observeRow: observeTaskRow,
  };
  return <ClubTaskInlineSizeContext value={value}>{children}</ClubTaskInlineSizeContext>;
}

export function ClubWorkspaceLayoutProvider({
  children,
  windowFullscreen = false,
}: {
  children: ReactNode;
  windowFullscreen?: boolean;
}) {
  const [setupAnswers, setSetupAnswers] = useState<Record<string, ClubConfirmedAnswer[]>>({});
  const [navigationMode, setNavigationMode] = useState<ClubNavigationMode>("messages");
  const [selectedMember, setSelectedMember] = useState<ClubSelectedMember | null>(null);
  const [taskSegment, setTaskSegment] = useState<ClubTaskSegment>("following");
  const [taskSourceRef, setTaskSourceRef] = useState<ScopedThreadRef | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [groupFocusTarget, setGroupFocusTarget] =
    useState<ClubWorkspaceLayout["groupFocusTarget"]>(null);
  const groupFocusRequestId = useRef(0);
  const [taskNavigation, setTaskNavigation] = useState<ClubTaskNavigationState>(
    EMPTY_CLUB_TASK_NAVIGATION,
  );
  const [selectedHubTaskId, setSelectedHubTaskId] = useState<string | null>(null);
  const selectedTaskRef = taskNavigation.selectedTaskRef;
  const taskReturnStack = taskNavigation.returnStack;
  const [profileRef, setProfileRef] = useState<ScopedThreadRef | null>(null);
  const [activePullRequest, setActivePullRequest] = useState<ClubActivePullRequest | null>(null);
  const [activeDiffThreadRef, setActiveDiffThreadRef] = useState<ScopedThreadRef | null>(null);
  const openedPanelForDiffRef = useRef(false);
  const [activeFile, setActiveFile] = useState<ClubActiveFile | null>(null);
  const fileRevealRequestId = useRef(0);
  const openedPanelForFileRef = useRef(false);
  const [profileMessageTarget, setProfileMessageTarget] =
    useState<ClubWorkspaceLayout["profileMessageTarget"]>(null);
  const messageRequestId = useRef(0);
  const [expandedPreview, setExpandedPreview] = useState<ClubExpandedPreview | null>(null);
  const [conversationTitleHost, setConversationTitleHost] = useState<HTMLDivElement | null>(null);
  const [taskOpen, setTaskOpen] = useState(false);
  const [taskMaximized, setTaskMaximized] = useState(false);
  // Agent 私聊的右侧资料默认收起，窗口进入全屏时才自动展开。
  const [seenWindowFullscreen, setSeenWindowFullscreen] = useState(windowFullscreen);
  if (seenWindowFullscreen !== windowFullscreen) {
    setSeenWindowFullscreen(windowFullscreen);
    if (windowFullscreen && profileRef !== null) setTaskOpen(true);
  }

  const clearActiveFileState = (options?: { readonly restorePanel?: boolean }) => {
    setActiveFile(null);
    const shouldClosePanel =
      options?.restorePanel === true &&
      (openedPanelForFileRef.current || navigationMode === "tasks");
    openedPanelForFileRef.current = false;
    if (shouldClosePanel) {
      setTaskOpen(false);
      setTaskMaximized(false);
    }
  };

  const openFile = (input: ClubActiveFileInput) => {
    const nextFile: ClubActiveFile =
      input.kind === "workspace-file"
        ? { ...input, revealRequestId: ++fileRevealRequestId.current }
        : input;
    if (activeFile === null && (!taskOpen || navigationMode === "tasks")) {
      openedPanelForFileRef.current = true;
    }
    setActiveFile(nextFile);
    setTaskOpen(true);
  };

  const clearActiveDiffState = (options?: { readonly restorePanel?: boolean }) => {
    setActiveDiffThreadRef(null);
    const shouldClosePanel = options?.restorePanel === true && openedPanelForDiffRef.current;
    openedPanelForDiffRef.current = false;
    if (shouldClosePanel) {
      setTaskOpen(false);
      setTaskMaximized(false);
    }
  };

  const openDiff = (threadRef: ScopedThreadRef) => {
    if (activeDiffThreadRef === null && !taskOpen) {
      openedPanelForDiffRef.current = true;
    }
    setActiveDiffThreadRef(threadRef);
    setActivePullRequest(null);
    clearActiveFileState();
    setTaskOpen(true);
  };

  const closeDiff = () => {
    clearActiveDiffState({ restorePanel: true });
  };

  const closeFile = () => {
    clearActiveFileState({ restorePanel: true });
  };

  const setNavigationModeWithCleanup: Dispatch<SetStateAction<ClubNavigationMode>> = (next) => {
    const resolved = typeof next === "function" ? next(navigationMode) : next;
    if (resolved !== navigationMode) {
      setActiveFile(null);
      clearActiveDiffState();
      if (openedPanelForFileRef.current || navigationMode === "tasks") {
        openedPanelForFileRef.current = false;
        setTaskOpen(false);
        setTaskMaximized(false);
      }
    }
    setNavigationMode(resolved);
  };

  const fileControllerRef = useRef<ClubFilePreviewController>({
    resolveTarget: () => "dialog",
    canOpenInSidePanel: () => false,
    openFile: () => {},
    closeFile: () => {},
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步最新的 Club 布局状态到非 React 文件预览控制器引用。
  useEffect(() => {
    fileControllerRef.current = {
      resolveTarget: (options) => {
        const view = readClubWorkspaceViewSnapshot();
        return resolveClubFilePreviewTarget({
          main: view.main,
          modalOpen: view.modalOpen,
          pendingAgent: view.pendingAgent,
          navigationMode,
          taskOpen,
          selectedTaskRef,
          selectedHubTaskId,
          activePullRequestOpen: activePullRequest !== null,
          activeDiffOpen: activeDiffThreadRef !== null,
          activeFileOpen: activeFile !== null,
          inSidePanel: options?.inSidePanel === true,
          isNarrowViewport: isNarrowClubViewport(),
        });
      },
      canOpenInSidePanel: () => {
        const view = readClubWorkspaceViewSnapshot();
        return (
          resolveClubFilePreviewTarget({
            main: view.main,
            modalOpen: view.modalOpen,
            pendingAgent: view.pendingAgent,
            navigationMode,
            taskOpen,
            selectedTaskRef,
            selectedHubTaskId,
            activePullRequestOpen: activePullRequest !== null,
            activeDiffOpen: activeDiffThreadRef !== null,
            activeFileOpen: activeFile !== null,
            inSidePanel: false,
            isNarrowViewport: isNarrowClubViewport(),
          }) === "club-panel"
        );
      },
      openFile,
      closeFile,
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 发布 Club 文件预览控制器供非 React 入口函数查询当前右侧槽占用状态。
  useEffect(() => {
    const controller: ClubFilePreviewController = {
      resolveTarget: (options) => fileControllerRef.current.resolveTarget(options),
      canOpenInSidePanel: () => fileControllerRef.current.canOpenInSidePanel(),
      openFile: (file) => fileControllerRef.current.openFile(file),
      closeFile: () => fileControllerRef.current.closeFile(),
    };
    registerClubFilePreviewController(controller);
    return () => registerClubFilePreviewController(null);
  }, []);

  return (
    <ClubWorkspaceLayoutContext
      value={{
        setupAnswers,
        setSetupAnswers,
        navigationMode,
        setNavigationMode: setNavigationModeWithCleanup,
        selectedMember,
        selectMember: setSelectedMember,
        taskSegment,
        setTaskSegment,
        taskSourceRef,
        setTaskSourceRef,
        activeGroupId,
        groupFocusTarget,
        openGroup: (groupId, options) => {
          setActiveGroupId(groupId);
          setGroupFocusTarget(
            options?.focusSeq !== undefined
              ? {
                  groupId,
                  seq: options.focusSeq,
                  requestId: ++groupFocusRequestId.current,
                }
              : null,
          );
          setNavigationMode("messages");
          setTaskSourceRef(null);
          setTaskNavigation(EMPTY_CLUB_TASK_NAVIGATION);
          setSelectedHubTaskId(null);
          setProfileRef(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState();
          setTaskOpen(false);
          setTaskMaximized(false);
        },
        clearGroupFocusTarget: (requestId) =>
          setGroupFocusTarget((current) => (current?.requestId === requestId ? null : current)),
        closeGroup: () => {
          setActiveGroupId(null);
          setGroupFocusTarget(null);
        },
        selectedTaskRef,
        selectedHubTaskId,
        taskReturnStack,
        profileRef,
        openProfile: (threadRef) => {
          if (
            !shouldOpenClubProfile({
              navigationMode,
              activeGroupId,
              currentProfileRef: profileRef,
              nextProfileRef: threadRef,
            })
          ) {
            return;
          }
          setProfileRef(threadRef);
          setTaskNavigation(EMPTY_CLUB_TASK_NAVIGATION);
          setSelectedHubTaskId(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState();
          setTaskOpen(windowFullscreen);
        },
        clearSelectedTask: () => {
          setTaskNavigation(EMPTY_CLUB_TASK_NAVIGATION);
          setSelectedHubTaskId(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState({ restorePanel: navigationMode === "tasks" });
        },
        clearProfile: () => setProfileRef(null),
        activePullRequest,
        openPullRequest: (target) => {
          setActivePullRequest(target);
          clearActiveDiffState();
          clearActiveFileState();
          if (navigationMode !== "tasks") setTaskOpen(true);
        },
        closePullRequest: () => setActivePullRequest(null),
        activeDiffThreadRef,
        openDiff,
        closeDiff,
        activeFile,
        openFile,
        closeFile,
        profileMessageTarget,
        revealProfileMessage: (threadRef, messageId) => {
          setTaskSourceRef(null);
          setProfileMessageTarget({
            threadRef,
            messageId,
            requestId: ++messageRequestId.current,
          });
        },
        finishProfileMessageReveal: (requestId) =>
          setProfileMessageTarget((current) => (current?.requestId === requestId ? null : current)),
        selectTask: (threadRef) => {
          setTaskNavigation((current) => selectClubTask(current, threadRef));
          setSelectedHubTaskId(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState({ restorePanel: navigationMode === "tasks" });
          if (navigationMode !== "tasks") setTaskOpen(true);
        },
        selectHubTask: (roomId) => {
          setSelectedHubTaskId(roomId);
          setTaskNavigation(EMPTY_CLUB_TASK_NAVIGATION);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState({ restorePanel: navigationMode === "tasks" });
          if (navigationMode !== "tasks") setTaskOpen(true);
        },
        pushTask: (threadRef) => {
          setTaskNavigation((current) => pushClubTask(current, threadRef));
          setSelectedHubTaskId(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState({ restorePanel: navigationMode === "tasks" });
          if (navigationMode !== "tasks") setTaskOpen(true);
        },
        restoreTaskNavigation: (nextState) => {
          setTaskNavigation(nextState);
          setSelectedHubTaskId(null);
          setActivePullRequest(null);
          clearActiveDiffState();
          clearActiveFileState({ restorePanel: navigationMode === "tasks" });
          if (navigationMode !== "tasks" && nextState.selectedTaskRef !== null) {
            setTaskOpen(true);
          }
        },
        taskOpen,
        setTaskOpen,
        taskMaximized,
        setTaskMaximized,
        expandedPreview,
        setExpandedPreview,
        conversationTitleHost,
        setConversationTitleHost,
      }}
    >
      <ClubTaskInlineSizeProvider enabled={taskOpen && !taskMaximized}>
        {children}
      </ClubTaskInlineSizeProvider>
    </ClubWorkspaceLayoutContext>
  );
}

export function applyClubTaskBackResolution(
  layout: Pick<
    ClubWorkspaceLayout,
    "restoreTaskNavigation" | "clearSelectedTask" | "closeGroup" | "setNavigationMode"
  >,
  resolution: ClubTaskBackResolution,
  openDmRoute: (targetRef: ScopedThreadRef) => void,
): void {
  switch (resolution.kind) {
    case "select-task":
      layout.restoreTaskNavigation(resolution.nextState);
      return;
    case "clear-task":
      layout.clearSelectedTask();
      return;
    case "open-dm":
      layout.clearSelectedTask();
      layout.closeGroup();
      layout.setNavigationMode("messages");
      openDmRoute(resolution.targetRef);
      return;
    case "none":
      return;
  }
}

export function applyClubTaskFinishExit(
  layout: Pick<
    ClubWorkspaceLayout,
    "navigationMode" | "clearSelectedTask" | "setTaskOpen" | "openGroup"
  >,
  input: {
    readonly sidePanel: boolean;
    readonly isMobile: boolean;
    readonly openMobileSidebar?: () => void;
    readonly parentGroupId?: string | null | undefined;
  },
): void {
  const action = resolveClubTaskFinishExit({
    navigationMode: layout.navigationMode,
    sidePanel: input.sidePanel,
    isMobile: input.isMobile,
    parentGroupId: input.parentGroupId,
  });
  switch (action.kind) {
    case "close-side-panel":
      layout.clearSelectedTask();
      layout.setTaskOpen(false);
      return;
    case "open-group":
      layout.openGroup(action.groupId);
      return;
    case "clear-task":
      layout.clearSelectedTask();
      if (action.openMobileList) {
        input.openMobileSidebar?.();
      }
      return;
  }
}

export function useClubWorkspaceLayout() {
  return useContext(ClubWorkspaceLayoutContext);
}

export function useClubTaskInlineSize() {
  return useContext(ClubTaskInlineSizeContext);
}

/** Agent 私聊里出现第一个任务时自动展开右侧任务区，之后由用户自己开关。 */
export function ClubDmFirstTaskReveal({ dmRef }: { readonly dmRef: ScopedThreadRef }) {
  const layout = useClubWorkspaceLayout();
  const [mountedAt] = useState(() => new Date().toISOString());
  let firstTaskAt: string | null = null;
  for (const thread of useQuietThreadShells()) {
    if (
      thread.environmentId === dmRef.environmentId &&
      isTopLevelClubTask(thread) &&
      thread.club?.sourceThreadId === dmRef.threadId &&
      (firstTaskAt === null || thread.createdAt < firstTaskAt)
    ) {
      firstTaskAt = thread.createdAt;
    }
  }
  // 只认打开私聊之后才建的首个任务；重连后晚到的旧任务不算。
  const firstTaskIsNew = firstTaskAt !== null && firstTaskAt >= mountedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 任务线程由服务端推送创建，首个任务出现时打开共享布局里的任务区。
  useEffect(() => {
    if (firstTaskIsNew) layout?.setTaskOpen(true);
  }, [firstTaskIsNew, layout]);
  return null;
}
