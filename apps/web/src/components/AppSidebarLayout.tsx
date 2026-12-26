import { useOutreachTaskTitle } from "../club/useOutreachProfile";
import { usePendingClubAgentAtRoute } from "../club/ClubAgentSetup";
import { collectClubLocalRuntimePendingApprovals } from "@t3tools/client-runtime/club-hub-tasks";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react";
import * as Schema from "effect/Schema";
import {
  lazy,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useLocation, useRouter, type AnyRouter } from "@tanstack/react-router";
import {
  Maximize2Icon,
  Minimize2Icon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
} from "lucide-react";

import { moveWorkspaceFocus, workspaceAreaProps } from "../lib/workspaceFocus";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { isElectron } from "../env";
import { useOwnedClubRuntimeFilter } from "../club/useOwnedClubRuntimeFilter";
import { ClubNavigationRail } from "../club/ClubNavigationRail";
import { ClubMembersWorkspace, ClubMessagesEmptyWorkspace } from "../club/ClubMembersList";
import { ClubSessionPanel, ClubTaskWorkspace } from "../club/ClubSessionPanel";
import { useClubTaskShell } from "../club/useClubArchivedTasks";
import {
  ClubModalOnlyRouteContext,
  ClubWorkspaceLayoutProvider,
  useClubTaskInlineSize,
  useClubWorkspaceLayout,
} from "../club/ClubWorkspaceLayout";
import { resolveClubWorkspaceView } from "../club/clubWorkspaceLayout.logic";
import {
  clubActiveFileTitle,
  updateClubWorkspaceViewSnapshot,
} from "../club/clubFilePreviewController";
import { ClubGroupConversation } from "../club/ClubGroupConversation";
import { ClubForwardHost } from "../club/ClubForwardHost";
import { ClubNotificationBridge } from "../club/ClubNotificationBridge";
import { ClubCustodyTopbarPill } from "../club/ClubOutreach";
import { ClubZoomCoordinator } from "../club/ClubZoomCoordinator";
import { ClubZoomRippleTransition } from "../club/ClubZoomRippleTransition";
import { ClubZoomToggleButton } from "../club/ClubZoomToggleButton";
import { useClubZoomMode } from "../club/clubZoomMode";
import {
  useClubHubApprovals,
  useClubHubRooms,
  useClubHubRoomHasActiveStreams,
  useClubHubState,
} from "../club/clubHubStore";
import {
  ClubTaskTitleContent,
  resolveHubClubTaskHeaderPresentation,
  resolveLocalClubTaskHeaderPresentation,
} from "../club/clubTaskHeader";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useNowMinute } from "../hooks/useNowMinute";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { useQuietThreadShell, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import {
  releaseThreadUndoShortcut,
  threadUndoClaimsShortcut,
  undoLatestThreadAction,
} from "../hooks/showThreadUndoNotice";
import { getLocalStorageItem, removeLocalStorageItem } from "../hooks/useLocalStorage";
import {
  isRichTextBoldShortcut,
  isSidebarToggleShortcut,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../keybindings";
import { isEditableFocused } from "../lib/editableFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectActiveRightPanel, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { cn, isMacPlatform } from "../lib/utils";
import { primaryServerKeybindingsAtom } from "../state/server";
import {
  PanelAnimationSuppressionProvider,
  usePanelAnimationSettings,
  usePanelNavigationSuppression,
} from "../panelAnimations";
import { BackgroundThreadContext, HiddenThreadContext } from "./chat/backgroundThread";
import { BackgroundThreadAnnouncer } from "./BackgroundThreadAnnouncer";
import { HistorySwipeNavigation } from "./HistorySwipeNavigation";
import ThreadSidebar from "./Sidebar";
import { isAppModalPage } from "./sidebar/mainAppLocation";
import type { SidebarRouteReveal } from "./sidebar/routeReveal";
import {
  clampThreadSidebarWidth,
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_MAIN_CONTENT_MIN_WIDTH,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "./threadSidebarWidth";
import {
  Sidebar,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useMobileSidebarSheetMounted,
  useSidebar,
} from "./ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { Button } from "./ui/button";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { registerCommands, registerMenuAction } from "../shortcuts/dispatcher";
import { resolveThreadRouteRef } from "../threadRoutes";

const ClubExpandedPreviewModal = lazy(() =>
  import("./preview/ClubExpandedPreviewModal").then((module) => ({
    default: module.ClubExpandedPreviewModal,
  })),
);

const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = "var(--desktop-window-controls-inset, 90px)";

function subscribeToViewportWidth(onChange: () => void): () => void {
  let frame = 0;
  const onResize = () => {
    if (frame !== 0) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      onChange();
    });
  };
  window.addEventListener("resize", onResize);
  return () => {
    window.removeEventListener("resize", onResize);
    if (frame !== 0) window.cancelAnimationFrame(frame);
  };
}

function readViewportWidth(): number {
  return window.innerWidth;
}

// Cache the synchronous fullscreen IPC read until subscription.
let windowFullscreenSnapshot: boolean | null = null;

function macosDesktopBridge() {
  if (!isElectron || !isMacPlatform(navigator.platform)) return null;
  return window.desktopBridge ?? null;
}

function subscribeToWindowFullscreen(onChange: () => void): () => void {
  const bridge = macosDesktopBridge();
  if (
    typeof bridge?.getWindowFullscreenState !== "function" ||
    typeof bridge.onWindowFullscreenStateChange !== "function"
  ) {
    return () => {};
  }
  const unsubscribe = bridge.onWindowFullscreenStateChange((fullscreen) => {
    windowFullscreenSnapshot = fullscreen;
    onChange();
  });
  // The window may have changed state between the first render and this subscription.
  windowFullscreenSnapshot = bridge.getWindowFullscreenState();
  return () => {
    unsubscribe();
    windowFullscreenSnapshot = null;
  };
}

function readWindowFullscreen(): boolean {
  if (windowFullscreenSnapshot === null) {
    const getWindowFullscreenState = macosDesktopBridge()?.getWindowFullscreenState;
    windowFullscreenSnapshot =
      typeof getWindowFullscreenState === "function" ? getWindowFullscreenState() : false;
  }
  return windowFullscreenSnapshot;
}

let cachedClubFrameWidth: number | null = null;

function readClubFrameWidth(): number {
  if (cachedClubFrameWidth !== null) return cachedClubFrameWidth;
  const style = getComputedStyle(document.documentElement);
  const width =
    parseFloat(style.getPropertyValue("--club-rail-width")) +
    parseFloat(style.getPropertyValue("--club-frame-inset"));
  if (Number.isFinite(width)) cachedClubFrameWidth = width;
  return width;
}

function resolveClubThreadSidebarWidth(storedWidth: number, viewportWidth: number): number {
  return clampThreadSidebarWidth(
    resolveInitialThreadSidebarWidth(storedWidth),
    resolveThreadSidebarMinimumWidth(0),
    resolveThreadSidebarMaximumWidth(viewportWidth - readClubFrameWidth()),
  );
}

function readInitialThreadSidebarWidth(): number {
  try {
    return resolveClubThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite) ?? 300,
      window.innerWidth,
    );
  } catch (error) {
    console.error("Could not read persisted thread sidebar width.", error);
    return resolveClubThreadSidebarWidth(300, window.innerWidth);
  }
}

function readUsagePageOpen(router: AnyRouter) {
  return router.state.location.pathname === "/usage";
}

function isKeybindingCaptureTarget(event: KeyboardEvent) {
  return event.target instanceof HTMLElement && event.target.closest("[data-keybinding-capture]");
}

function readRoutePanelsOpen(router: AnyRouter) {
  const routeThreadRef = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (!routeThreadRef) return { terminalOpen: false, previewOpen: false };
  return {
    terminalOpen: selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      routeThreadRef,
    ).terminalOpen,
    previewOpen:
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, routeThreadRef) ===
      "preview",
  };
}

function registerNavigationHistoryCommands(router: AnyRouter): () => void {
  return registerCommands(
    {
      "navigation.back": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.back();
      },
      "navigation.forward": (event) => {
        event.preventDefault();
        event.stopPropagation();
        window.history.forward();
      },
    },
    {
      when: (event) => !isKeybindingCaptureTarget(event),
      context: () => ({
        ...readRoutePanelsOpen(router),
        usagePageOpen: readUsagePageOpen(router),
      }),
    },
  );
}

// Capture phase, so F6 also leaves widgets that swallow keys, such as the terminal.
function registerWorkspaceFocusCommands(router: AnyRouter): () => void {
  const move = (direction: 1 | -1) => (event: KeyboardEvent) => {
    if (event.isComposing) return false;
    // Inside a dialog the move is refused, but the key is still consumed.
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceFocus(direction);
  };
  const disposers = [
    registerCommands(
      { "workspace.focusNext": move(1), "workspace.focusPrevious": move(-1) },
      {
        capture: true,
        when: (event) => !isKeybindingCaptureTarget(event),
        context: () => readRoutePanelsOpen(router),
      },
    ),
    // A focused desktop browser forwards the keys; its renderer focus is stale.
    registerMenuAction("workspace.focusNext", () => moveWorkspaceFocus(1, "panel")),
    registerMenuAction("workspace.focusPrevious", () => moveWorkspaceFocus(-1, "panel")),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

// Escape leaves the pull requests page when no scope (a selection, a dialog,
// a drag) claimed it, so it observes after every other scope.
function registerPullRequestsEscapeCommand(router: AnyRouter): () => void {
  return registerCommands(
    {},
    {
      observe: (event, consumed) => {
        if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
        if (router.state.location.pathname !== "/pull-requests") return;
        event.preventDefault();
        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) activeElement.blur();
        if (router.state.location.state.__TSR_index !== 0) {
          window.history.back();
          return;
        }
        void router.navigate({ to: "/" });
      },
    },
  );
}

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

// A held key undoes once. Module state: undoing an archive navigates, and the
// hold must survive whatever that re-renders.
let heldUndoKey: string | null = null;

// Undoes the thread actions in the sidebar's notice. Settings and Usage own
// mod+z while open. Captured so mod+z reaches it before the composer's own
// undo handler consumes the key.
function registerThreadUndoCommands(
  router: AnyRouter,
  readSidebarVisible: () => boolean,
): () => void {
  const threadSidebarShown = () => !isAppModalPage(router.state.location.pathname);
  const unregister = registerCommands(
    {},
    {
      capture: true,
      when: threadSidebarShown,
      onKeyDown: (event) => {
        // Cancel a held key's repeats so they cannot fall through to the
        // editor's own undo, even after the last notice is gone.
        if (event.repeat) {
          if (event.code !== heldUndoKey) return false;
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        // A modifier tapped mid-hold leaves the held key repeating.
        if (!MODIFIER_KEYS.has(event.key)) heldUndoKey = null;
        const command = resolveShortcutCommand(
          event,
          appAtomRegistry.get(primaryServerKeybindingsAtom),
          {
            matchCommand: (candidate) => candidate === "thread.undo",
            readContext: () => ({
              terminalFocus: isTerminalFocused(),
              previewFocus: isPreviewFocused(),
              ...readRoutePanelsOpen(router),
              // A collapsed sidebar hides the notice, so text fields keep their own undo.
              editableFocus:
                isEditableFocused(event.target) &&
                !(readSidebarVisible() && threadUndoClaimsShortcut()),
              modelPickerOpen: isModelPickerOpen(),
            }),
          },
        );
        if (command !== "thread.undo") {
          if (!MODIFIER_KEYS.has(event.key)) releaseThreadUndoShortcut();
          return false;
        }
        if (isCommandPaletteOpen() || isModelPickerOpen()) return false;
        if (!undoLatestThreadAction()) return false;
        heldUndoKey = event.code;
        event.preventDefault();
        event.stopPropagation();
        return true;
      },
    },
  );
  // Pastes from a menu, dictation and drops edit text without a keypress.
  const onInput = () => {
    if (threadSidebarShown()) releaseThreadUndoShortcut();
  };
  window.addEventListener("input", onInput, true);
  return () => {
    unregister();
    window.removeEventListener("input", onInput, true);
  };
}

/** Keyboard and menu commands that live as long as the app shell. */
function registerAppShellCommands(router: AnyRouter, shellElement: Element): () => void {
  // The provider mirrors the visibility it renders onto its wrapper, so the
  // committed state is readable when a key arrives.
  const readSidebarVisible = () =>
    shellElement.closest('[data-slot="sidebar-wrapper"]')?.getAttribute("data-sidebar-state") ===
    "expanded";
  const disposers = [
    registerThreadUndoCommands(router, readSidebarVisible),
    registerNavigationHistoryCommands(router),
    registerWorkspaceFocusCommands(router),
    registerPullRequestsEscapeCommand(router),
    registerMenuAction("open-settings", () => {
      if (!/^\/settings(\/|$)/.test(router.state.location.pathname))
        void router.navigate({ to: "/settings" });
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

function SidebarControl({ showSidebar }: { readonly showSidebar: boolean }) {
  const gt = useGT();
  const router = useRouter();
  const usagePageOpen = useLocation({ select: (location) => location.pathname === "/usage" });
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { toggleSidebar } = useSidebar();
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  const shortcutLabel = shortcutLabelForCommand(keybindings, "sidebar.toggle", {
    context: { usagePageOpen },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener that toggles the sidebar on its shortcut
  useEffect(() => {
    // A hidden sidebar would still save the toggle, so the shortcut does nothing without one.
    if (!showSidebar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      if (
        isRichTextBoldShortcut(event, window.getSelection()) &&
        event.target instanceof HTMLElement &&
        event.target.closest('[data-composer-rich-text="true"]')
      ) {
        // The rich-text composer claims Mod+B only to bold selected text;
        // the toggle stays available everywhere else.
        return;
      }
      if (
        !isSidebarToggleShortcut(event, keybindings, {
          readContext: () => ({
            terminalFocus: isTerminalFocused(),
            previewFocus: isPreviewFocused(),
            ...readRoutePanelsOpen(router),
            usagePageOpen,
          }),
        })
      )
        return;

      event.preventDefault();
      event.stopPropagation();
      toggleSidebar();
    };

    window.addEventListener("keydown", onKeyDown, true);
    const unsubscribe = window.desktopBridge?.onMenuAction((action) => {
      if (action === "sidebar.toggle") toggleSidebar();
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unsubscribe?.();
    };
  }, [keybindings, router, showSidebar, toggleSidebar, usagePageOpen]);

  // The control lives as long as the shell, so it carries the shell's commands. Created
  // once so re-renders never re-register them.
  const [appShellCommandsRef] = useState(
    () => (node: HTMLDivElement | null) =>
      node === null ? undefined : registerAppShellCommands(router, node),
  );

  return (
    <div
      ref={appShellCommandsRef}
      className={cn(
        "pointer-events-none fixed left-[var(--workspace-controls-left)] top-[var(--workspace-controls-top)] z-50 ml-px flex h-[var(--workspace-topbar-height)] items-center",
        mobileSidebarSheetMounted && "hidden",
      )}
      data-sidebar-control=""
    >
      {showSidebar ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarTrigger
                variant="ghost"
                className="pointer-events-auto"
                aria-label={gt("Toggle main sidebar")}
              />
            }
          />
          <TooltipPopup side="bottom">
            {shortcutLabel
              ? gt("Toggle main sidebar ({shortcut})", { shortcut: shortcutLabel })
              : gt("Toggle main sidebar")}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

function useClubWorkspaceView() {
  const pendingAgent = usePendingClubAgentAtRoute();
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const threadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const thread = useQuietThreadShell(threadRef);
  const configs = useServerConfigs();
  const pathname = useLocation({ select: (location) => location.pathname });
  const layout = useClubWorkspaceLayout();
  const activeClubConversation = pendingAgent
    ? true
    : threadRef === null
      ? false
      : thread !== null
        ? thread.club?.kind === "dm" ||
          thread.club?.kind === "group" ||
          thread.club?.kind === "task" ||
          thread.club?.kind === "participant" ||
          thread.club?.kind === "room"
        : Boolean(configs.get(threadRef.environmentId)?.settings.clubAgents[threadRef.threadId]);
  const view = resolveClubWorkspaceView({
    pathname,
    modalOpen,
    pendingAgent,
    navigationMode: layout?.navigationMode ?? null,
    activeGroupId: layout?.activeGroupId ?? null,
    activeClubConversation,
    hasActiveFile: Boolean(layout?.activeFile),
  });
  return { layout, modalOpen, pendingAgent, threadRef, view };
}

function ClubNativeTopbar() {
  const { layout, view } = useClubWorkspaceView();
  const zoomMode = useClubZoomMode();
  const taskInlineSize = useClubTaskInlineSize();
  const task = useClubTaskShell(layout?.selectedTaskRef ?? null);
  const allThreads = useQuietThreadShells();
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const hubRooms = useClubHubRooms();
  const hubState = useClubHubState();
  const ownedApprovals = useClubHubApprovals();
  const selectedHubTaskId = task === null ? (layout?.selectedHubTaskId ?? null) : null;
  const hasActiveStreams = useClubHubRoomHasActiveStreams(selectedHubTaskId);
  const resolveTaskText = useMessages();
  const nowMinute = `${useNowMinute()}:00Z`;
  const { isMobile, state } = useSidebar();
  const prefersRightPanelSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const taskTitle = useOutreachTaskTitle(task);
  if (!layout || !taskInlineSize || isMobile) return null;
  const hubRoomsById = new Map(hubRooms.map((room) => [room.id, room]));
  const selectedHubTask =
    selectedHubTaskId !== null ? (hubRoomsById.get(selectedHubTaskId) ?? null) : null;

  const taskHeader =
    task !== null
      ? resolveLocalClubTaskHeaderPresentation({
          task: { ...task, title: taskTitle },
          allThreads,
          hubRoomsById,
          currentUserId: hubState.userId,
          resolve: resolveTaskText,
          nowMinute,
        })
      : selectedHubTask !== null && selectedHubTask.kind === "task"
        ? resolveHubClubTaskHeaderPresentation({
            room: selectedHubTask,
            hubRoomsById,
            pendingApprovalsCount:
              ownedApprovals.filter(
                (item) => item.taskRoomId === selectedHubTask.id && item.status === "pending",
              ).length +
              (collectClubLocalRuntimePendingApprovals(
                allThreads,
                undefined,
                ownedRuntimeFilter,
              ).pendingCountByRoomId.get(selectedHubTask.id) ?? 0),
            hasActiveStreams,
            resolve: resolveTaskText,
          })
        : null;

  const renderTaskTitleRow = () => (taskHeader ? <ClubTaskTitleContent {...taskHeader} /> : null);

  const { setTaskOpen, taskMaximized, setTaskMaximized, setConversationTitleHost } = layout;
  const taskWorkspace = view.main === "tasks";
  const hideConversationTitle =
    view.main === "tasks" || view.main === "members" || view.main === "messages-empty";
  const hideTaskDrawer = !view.showTaskPanel;
  const taskOpen = layout.taskOpen && !hideTaskDrawer;
  const inlineTaskOpen = taskOpen && !prefersRightPanelSheet;
  const inboxWidth =
    state === "expanded"
      ? "calc(var(--club-rail-width) + var(--sidebar-width))"
      : "var(--club-rail-width)";
  const columns = hideTaskDrawer
    ? `${inboxWidth} minmax(0, 1fr) 0px`
    : inlineTaskOpen && taskMaximized
      ? `${inboxWidth} 0px minmax(0, 1fr)`
      : `${inboxWidth} minmax(0, 1fr) ${inlineTaskOpen ? `var(--club-task-column-width, ${taskInlineSize.width}px)` : "auto"}`;

  return (
    <div className="club-native-topbar drag-region" style={{ gridTemplateColumns: columns }}>
      <div className="club-native-inbox-controls">
        <div className="club-native-history">
          <ClubZoomToggleButton />
        </div>
      </div>
      <div
        ref={hideConversationTitle ? undefined : setConversationTitleHost}
        className="club-native-conversation-title club-native-column-title"
        inert={inlineTaskOpen && taskMaximized}
        aria-hidden={inlineTaskOpen && taskMaximized}
      >
        {taskWorkspace ? renderTaskTitleRow() : null}
      </div>
      <div className="club-native-task-header" data-task-open={inlineTaskOpen}>
        {inlineTaskOpen ? (
          <span className="club-native-column-title">
            {layout.activeFile ? (
              <span className="min-w-0 truncate">{clubActiveFileTitle(layout.activeFile)}</span>
            ) : layout.activePullRequest ? (
              <span className="min-w-0 truncate">
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- pull request reference, not prose */}
                {`PR #${layout.activePullRequest.reference.number}`}
              </span>
            ) : layout.activeDiffThreadRef ? (
              <span className="min-w-0 truncate">{resolveTaskText(msg("Workspace changes"))}</span>
            ) : taskHeader ? (
              renderTaskTitleRow()
            ) : (
              <span className="min-w-0 truncate">
                {(layout.profileRef || layout.activeGroupId) && !layout.selectedHubTaskId
                  ? resolveTaskText(
                      msg("Profile", {
                        $context: "right panel header for member or group profile",
                      }),
                    )
                  : resolveTaskText(msg("Task"))}
              </span>
            )}
          </span>
        ) : null}
        <div className="club-native-task-controls">
          {zoomMode.enabled ? null : <ClubCustodyTopbarPill />}
          {!hideTaskDrawer && inlineTaskOpen ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={
                taskMaximized
                  ? resolveTaskText(msg("Restore task panel"))
                  : resolveTaskText(msg("Maximize task panel"))
              }
              aria-pressed={taskMaximized}
              onClick={() => setTaskMaximized((value) => !value)}
            >
              {taskMaximized ? (
                <Minimize2Icon className="size-4" />
              ) : (
                <Maximize2Icon className="size-4" />
              )}
            </Button>
          ) : null}
          {!hideTaskDrawer ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={
                taskOpen
                  ? resolveTaskText(msg("Collapse task panel"))
                  : resolveTaskText(msg("Expand task panel"))
              }
              aria-expanded={taskOpen}
              onClick={() => {
                if (taskOpen && layout.activeFile !== null) {
                  layout.closeFile();
                  setTaskOpen(false);
                  setTaskMaximized(false);
                  return;
                }
                if (taskOpen && layout.activeDiffThreadRef !== null) {
                  layout.closeDiff();
                  setTaskOpen(false);
                  setTaskMaximized(false);
                  return;
                }
                setTaskOpen((value) => !value);
              }}
            >
              {taskOpen ? (
                <PanelRightCloseIcon className="size-4" />
              ) : (
                <PanelRightOpenIcon className="size-4" />
              )}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ClubTaskPanelHost() {
  const { modalOpen, view } = useClubWorkspaceView();
  if (!view.showTaskPanel) return null;
  return (
    <BackgroundThreadContext value={modalOpen}>
      <HiddenThreadContext value={modalOpen}>
        <ClubSessionPanel />
      </HiddenThreadContext>
    </BackgroundThreadContext>
  );
}

function ClubMainContent({ children }: { children: ReactNode }) {
  const { layout, modalOpen, pendingAgent, threadRef, view } = useClubWorkspaceView();
  const prefersRightPanelSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步当前主视图与模态状态给文件预览路由器。
  useEffect(() => {
    updateClubWorkspaceViewSnapshot({
      main: view.main,
      modalOpen,
      pendingAgent,
    });
  }, [view.main, modalOpen, pendingAgent]);
  const routeVisible = view.main === "route" || view.main === "utility";
  const routeMounted = routeVisible || view.mountModalOnlyRoute;
  const maximized =
    !prefersRightPanelSheet &&
    (view.main === "group" ||
      view.main === "route" ||
      (view.main === "tasks" && view.showTaskPanel)) &&
    Boolean(layout?.taskOpen && layout.taskMaximized);
  const groupId = view.main === "group" ? layout?.activeGroupId : null;

  let workspace: ReactNode = null;
  if (view.main === "tasks") {
    workspace = (
      <div
        className={cn("min-h-0 min-w-0 flex-1", maximized ? "hidden" : "flex")}
        inert={maximized}
      >
        <BackgroundThreadContext value={modalOpen}>
          <HiddenThreadContext value={modalOpen || maximized}>
            <ClubTaskWorkspace />
          </HiddenThreadContext>
        </BackgroundThreadContext>
      </div>
    );
  } else if (view.main === "members") {
    workspace = <ClubMembersWorkspace />;
  } else if (groupId) {
    workspace = (
      <div
        className={cn(
          "min-h-0 min-w-0 flex-1 [&>[data-slot=sidebar-inset]]:h-full",
          maximized ? "hidden" : "flex",
        )}
        inert={maximized}
      >
        <BackgroundThreadContext value={modalOpen}>
          <HiddenThreadContext value={modalOpen || maximized}>
            <ClubGroupConversation key={groupId} groupId={groupId} />
          </HiddenThreadContext>
        </BackgroundThreadContext>
      </div>
    );
  } else if (view.main === "messages-empty") {
    workspace = (
      <div className="flex min-h-0 min-w-0 flex-1 [&>[data-slot=sidebar-inset]]:h-full">
        <ClubMessagesEmptyWorkspace />
      </div>
    );
  }

  const expandedPreview = layout?.expandedPreview ?? null;
  const expandedPreviewKey = expandedPreview ? scopedThreadKey(expandedPreview.threadRef) : null;
  const expandedPreviewThread = useQuietThreadShell(expandedPreview?.threadRef ?? null);
  const expandedPreviewAgentActive = threadRuntimeIsActive(expandedPreviewThread?.runtime);
  const taskRef = layout?.activePullRequest ? null : layout?.selectedTaskRef;
  const expandedPreviewVisible =
    !modalOpen &&
    !maximized &&
    expandedPreviewKey !== null &&
    ((view.main === "route" && threadRef && scopedThreadKey(threadRef) === expandedPreviewKey) ||
      (taskRef &&
        (view.main === "tasks" || (view.showTaskPanel && layout?.taskOpen)) &&
        scopedThreadKey(taskRef) === expandedPreviewKey));

  return (
    <div className={maximized ? "contents" : "relative flex min-h-0 min-w-0 flex-1"}>
      {workspace}
      {routeMounted ? (
        <div
          className={
            routeVisible
              ? cn(
                  "min-h-0 min-w-0 flex-1 [&>[data-slot=sidebar-inset]]:h-full",
                  maximized ? "hidden" : "flex",
                )
              : "contents"
          }
          inert={routeVisible ? maximized : undefined}
        >
          <ClubModalOnlyRouteContext value={view.mountModalOnlyRoute}>
            {children}
          </ClubModalOnlyRouteContext>
        </div>
      ) : null}
      {expandedPreview && expandedPreviewVisible ? (
        <Suspense fallback={null}>
          <ClubExpandedPreviewModal
            key={`${expandedPreviewKey}:${expandedPreview.kind === "browser" ? expandedPreview.tabId : `${expandedPreview.hostId}:${expandedPreview.deviceId}`}`}
            preview={expandedPreview}
            agentActive={expandedPreviewAgentActive}
            onSelectBrowserTab={(tabId) =>
              layout?.setExpandedPreview((current) =>
                current === expandedPreview && current.kind === "browser"
                  ? { ...current, tabId }
                  : current,
              )
            }
            onDismiss={() =>
              layout?.setExpandedPreview((current) =>
                current === expandedPreview ? null : current,
              )
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function ClubWorkspaceFrame({
  rail,
  sidebar,
  rightPanel,
  children,
  showSidebar = true,
}: {
  rail: ReactNode;
  sidebar: ReactNode;
  rightPanel: ReactNode;
  children: ReactNode;
  showSidebar?: boolean;
}) {
  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1", showSidebar && "club-workspace-row")}>
      <div className="relative flex min-h-0 min-w-0 flex-1" data-club-workspace="">
        {showSidebar ? <div className="club-page-surface" aria-hidden="true" /> : null}
        {showSidebar ? (
          <div className="club-left-panel">
            {rail}
            <div className="club-inbox-surface">{sidebar}</div>
          </div>
        ) : null}
        <div className={cn("flex min-h-0 min-w-0 flex-1", showSidebar && "club-main-surface")}>
          <div className="club-workspace-body">
            {children}
            {rightPanel}
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppSidebarLayout({
  children,
  showSidebar = true,
}: {
  children: ReactNode;
  showSidebar?: boolean;
}) {
  const gt = useGT();
  const sidebarArea = workspaceAreaProps("sidebar", 0, gt("Threads"));
  const [sidebarRouteReveal] = useState<SidebarRouteReveal>(() => ({
    observedKey: null,
    pendingKey: null,
  }));
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const pathname = useLocation({ select: (location) => location.pathname });
  const panelAnimationsSuppressed = usePanelNavigationSuppression(pathname);
  const routePanelAnimationsActive = panelAnimationsActive && !panelAnimationsSuppressed;
  const isMacosDesktop = isElectron && isMacPlatform(navigator.platform);
  const [sidebarWidth, setSidebarWidth] = useState(readInitialThreadSidebarWidth);
  // A clamped drag may not change width, so viewport changes need a separate subscription.
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const sidebarMinimumWidth = resolveThreadSidebarMinimumWidth(0);
  const sidebarMaximumWidth = resolveThreadSidebarMaximumWidth(
    viewportWidth - readClubFrameWidth(),
    sidebarMinimumWidth,
  );
  const resetSidebarWidth = () => {
    try {
      removeLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    } catch (error) {
      console.error("Could not clear persisted thread sidebar width.", error);
    }
    setSidebarWidth(resolveClubThreadSidebarWidth(300, viewportWidth));
  };
  const isWindowFullscreen = useSyncExternalStore(
    subscribeToWindowFullscreen,
    readWindowFullscreen,
  );
  const windowControlsInsetStyle = (
    isMacosDesktop && !isWindowFullscreen
      ? { "--workspace-controls-left": MACOS_TRAFFIC_LIGHTS_LEFT_INSET }
      : {}
  ) as CSSProperties;
  const sidebarProviderStyle = {
    "--sidebar-width": `${clampThreadSidebarWidth(sidebarWidth, sidebarMinimumWidth, sidebarMaximumWidth)}px`,
    "--panel-animation-duration": `${panelAnimationDurationMs}ms`,
    ...windowControlsInsetStyle,
  } as CSSProperties;

  return (
    <PanelAnimationSuppressionProvider value={panelAnimationsSuppressed}>
      <div className={cn("min-w-0 w-full", showSidebar && "club-shell")}>
        <SidebarProvider
          className="h-dvh! min-h-0!"
          data-panel-animations={routePanelAnimationsActive ? "true" : "false"}
          storageKey="chat_thread_sidebar_open"
          style={sidebarProviderStyle}
        >
          <ClubWorkspaceLayoutProvider windowFullscreen={isWindowFullscreen}>
            {showSidebar ? <ClubNativeTopbar /> : null}
            <ClubWorkspaceFrame
              showSidebar={showSidebar}
              rail={showSidebar ? <ClubNavigationRail /> : null}
              sidebar={
                showSidebar ? (
                  <Sidebar
                    side="left"
                    collapsible="offcanvas"
                    data-app-sidebar=""
                    {...sidebarArea}
                    role="navigation"
                    aria-label={gt("Threads")}
                    resizable={{
                      maxWidth: sidebarMaximumWidth,
                      minWidth: sidebarMinimumWidth,
                      shouldAcceptWidth: ({ currentWidth, nextWidth, wrapper, wrapperWidth }) =>
                        nextWidth <= currentWidth ||
                        (wrapperWidth ?? wrapper.clientWidth) - nextWidth >=
                          THREAD_MAIN_CONTENT_MIN_WIDTH,
                      storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
                      onResize: setSidebarWidth,
                    }}
                    style={
                      {
                        "--workspace-controls-left": "12px",
                      } as CSSProperties
                    }
                  >
                    <ThreadSidebar routeReveal={sidebarRouteReveal} />
                    <SidebarRail onDoubleClick={resetSidebarWidth} />
                  </Sidebar>
                ) : null
              }
              rightPanel={showSidebar ? <ClubTaskPanelHost /> : null}
            >
              <ClubMainContent>{children}</ClubMainContent>
            </ClubWorkspaceFrame>
            <BackgroundThreadAnnouncer />
            {showSidebar ? <ClubNotificationBridge /> : null}
            {showSidebar ? <ClubZoomCoordinator /> : null}
            {showSidebar ? <ClubZoomRippleTransition /> : null}
            <ClubForwardHost />
            <SidebarControl showSidebar={showSidebar} />
            {isElectron ? <HistorySwipeNavigation /> : null}
          </ClubWorkspaceLayoutProvider>
        </SidebarProvider>
      </div>
    </PanelAnimationSuppressionProvider>
  );
}
