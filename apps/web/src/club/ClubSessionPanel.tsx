import {
  changeClubTaskStatus,
  type ClubTaskStatusAction,
  extractClubHubTaskRoomId,
} from "@t3tools/client-runtime/club-hub-tasks";
import {
  CLUB_TASK_ACTION_LABELS,
  clubTaskAbandonPrompt,
} from "@t3tools/client-runtime/club-task-labels";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  isDelegatedAppThread,
  type RunId,
  type ScopedThreadRef,
  type HubLocalRoomSummary,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  ArrowLeftIcon,
  CheckIcon,
  ClockIcon,
  EllipsisIcon,
  ListChecksIcon,
  ListIcon,
  MessageSquareIcon,
  PackageCheckIcon,
  RotateCcwIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, use, useEffect, useRef, useState } from "react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";

import { ComposerHandleContext } from "../composerHandleContext";
import { useDiffPanelStore } from "../diffPanelStore";
import ChatView from "../components/ChatView";
import { BackgroundThreadContext, HiddenThreadContext } from "../components/chat/backgroundThread";
import { PreviewPanelShell } from "../components/preview/PreviewPanelShell";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { AttachmentFilePreview } from "../components/files/AttachmentFilePreview";
import { openClubActiveFileInDialog } from "../components/files/AttachmentPreviewDialog";
import { workspaceFileMediaResource } from "../components/files/documentPreviewTarget";
import { PullRequestDetailPanel } from "../components/pullRequest/PullRequestDetailPanel";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../components/ui/menu";
import { useSidebar } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { isElectron } from "../env";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePanelAnimationSettings } from "../panelAnimations";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { isEditableFocused } from "../lib/editableFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { readLocalApi } from "../localApi";
import { useNowMinute } from "../hooks/useNowMinute";
import { useEnvironmentSettings } from "../hooks/useSettings";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../state/entities";
import { useEnvironment } from "../state/environments";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { type ClubTaskTab, useClubTaskTab, useClubTaskTabStore } from "./clubTaskTabStore";
import { ClubDeliverablesPanel, ClubDeliverablesSubViewHeader } from "./ClubDeliverablesPanel";
import { clubAgentDmPeer, clubAgentDmOwnerLabel } from "@t3tools/client-runtime/club-hub-outreach";
import { ClubMemberIdentifierText } from "./ClubMembersList";
import { Switch } from "../components/ui/switch";
import { ClubAvatar } from "./ClubAvatar";
import { ClubGroupConversation } from "./ClubGroupConversation";
import { ClubGroupProfile } from "./ClubGroupProfile";
import { ClubLocalGroupProfile } from "./ClubLocalGroupProfile";
import { ClubTaskList } from "./ClubTaskList";
import {
  markClubHubRoomRead,
  setClubHubTaskStatus,
  setClubHubRoomPrefs,
  useClubHubRoomSnapshot,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubStore";
import { ClubAgentProfile } from "./ClubAgentProfile";
import { ClubTaskTitleContent, resolveLocalClubTaskHeaderPresentation } from "./clubTaskHeader";
import { ClubThreadContextActions } from "./ClubServersControl";
import { ClubTaskWatchersPopover } from "./ClubTaskWatchersPopover";
import {
  applyClubTaskBackResolution,
  applyClubTaskFinishExit,
  useClubTaskInlineSize,
  useClubWorkspaceLayout,
  type ClubActiveFile,
  type ClubActivePullRequest,
} from "./ClubWorkspaceLayout";
import { clubActiveFileTitle, ClubSidePanelContext } from "./clubFilePreviewController";
import { ClubRoomAttachmentPreview } from "./ClubRoomAttachmentPreview";
import { CLUB_LATER_SNOOZE_UNTIL, isClubTaskAccepted, isClubTaskUnstarted } from "./clubTaskState";
import { resolveClubTaskBack, resolveSubagentParentRef } from "./clubWorkspaceLayout.logic";
import { useClubTaskShell } from "./useClubArchivedTasks";

const DiffPanel = lazy(() => import("../components/DiffPanel"));

function clubPullRequestShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    editableFocus: isEditableFocused(document.activeElement),
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

function ClubPullRequestDetailView({
  activePullRequest,
  onBack,
  onSelectPullRequest,
}: {
  activePullRequest: ClubActivePullRequest;
  onBack: () => void;
  onSelectPullRequest: (next: ClubActivePullRequest) => void;
}) {
  const background = use(BackgroundThreadContext);
  return (
    <PullRequestDetailPanel
      environmentId={activePullRequest.environmentId}
      threadRef={activePullRequest.threadRef ?? null}
      reference={activePullRequest.reference}
      revealUrl={activePullRequest.revealUrl}
      context={activePullRequest.threadRef ? "thread" : "page"}
      {...(activePullRequest.threadRef ? { composerDraftTarget: activePullRequest.threadRef } : {})}
      shortcutsEnabled={!background}
      getShortcutContext={clubPullRequestShortcutContext}
      onBack={onBack}
      onSelectPullRequest={(reference) =>
        onSelectPullRequest({
          ...activePullRequest,
          reference,
          revealUrl: undefined,
        })
      }
    />
  );
}

function TaskContent({
  threadRef,
  sidePanel = false,
}: {
  threadRef: ScopedThreadRef;
  sidePanel?: boolean;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const { isMobile, setOpenMobile } = useSidebar();
  const nowMinute = `${useNowMinute()}:00Z`;
  const navigate = useNavigate();
  const parentBackground = use(BackgroundThreadContext);
  const task = useClubTaskShell(threadRef);
  const detailThread = useQuietThreadProjection(threadRef)?.projection.thread ?? null;
  const currentThread =
    task ??
    (detailThread
      ? {
          environmentId: threadRef.environmentId,
          lineage: detailThread.lineage,
          delegatedFrom: detailThread.delegatedFrom,
        }
      : null);
  const delegatedEnvironment = useEnvironment(currentThread?.delegatedFrom?.environmentId ?? null);
  const club = task?.club ?? detailThread?.club;
  const isCollaboratorSession = club?.kind === "participant" || club?.kind === "room";
  const isSubagentSession =
    currentThread !== null &&
    isDelegatedAppThread({
      lineage: currentThread.lineage,
      ...(currentThread.delegatedFrom ? { delegatedFrom: currentThread.delegatedFrom } : {}),
    });
  const isChildSession = isCollaboratorSession || isSubagentSession;
  const clubAgentName = useEnvironmentSettings(threadRef.environmentId, (settings) =>
    club?.agentId && Object.hasOwn(settings.clubAgents, club.agentId)
      ? settings.clubAgents[club.agentId]?.name
      : undefined,
  );
  const parentRef =
    resolveSubagentParentRef(currentThread, delegatedEnvironment !== null) ??
    (club?.kind === "participant"
      ? scopeThreadRef(threadRef.environmentId, club.sourceThreadId)
      : null);
  const parentShell = useQuietThreadShell(parentRef);
  const backResolution = layout
    ? resolveClubTaskBack(
        {
          selectedTaskRef: layout.selectedTaskRef,
          returnStack: layout.taskReturnStack,
        },
        {
          parentRef,
          parentIsDm: parentShell?.club?.kind === "dm" || parentShell?.club?.kind === "group",
          profileRef: layout.profileRef,
          sidePanel,
        },
      )
    : ({ kind: "none" } as const);
  const handleBack =
    layout && backResolution.kind !== "none"
      ? () =>
          applyClubTaskBackResolution(layout, backResolution, (targetRef) => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(targetRef),
            });
          })
      : undefined;
  const backLabel =
    backResolution.kind === "select-task" || backResolution.kind === "open-dm"
      ? gt("Back to the parent thread")
      : sidePanel
        ? layout?.profileRef
          ? gt("Back to Agent profile")
          : gt("Back to group profile")
        : gt("Back to task list");
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const settle = useOrchestrationCommand(threadEnvironment.settle, { reportFailure: true });
  const unsettle = useOrchestrationCommand(threadEnvironment.unsettle, { reportFailure: true });
  const archive = useOrchestrationCommand(threadEnvironment.archive, { reportFailure: true });
  const unarchive = useOrchestrationCommand(threadEnvironment.unarchive, { reportFailure: true });
  const snooze = useOrchestrationCommand(threadEnvironment.snooze, { reportFailure: true });
  const unsnooze = useOrchestrationCommand(threadEnvironment.unsnooze, { reportFailure: true });
  const [moving, setMoving] = useState(false);
  const archivePending = useRef(false);
  const tab = useClubTaskTab(threadRef);
  const setTab = (next: ClubTaskTab) => useClubTaskTabStore.getState().setTab(threadRef, next);
  const isOutreachTask = !isChildSession && club?.kind === "task" && club.outreach !== undefined;
  const handleOpenTurnDiff =
    !isChildSession && !isOutreachTask
      ? (runId: RunId, filePath?: string) => {
          useDiffPanelStore.getState().selectTurn(threadRef, runId, filePath);
          useClubTaskTabStore.getState().openDeliverable(threadRef, { type: "diff" });
        }
      : undefined;
  const accepted = task !== null && isClubTaskAccepted(task);
  const archived = task?.archivedAt != null;
  const hubRoomId = task !== null ? extractClubHubTaskRoomId(task) : null;
  const hiddenBehindModal = use(HiddenThreadContext);
  const hubRooms = useClubHubRooms();
  const hubState = useClubHubState();
  const allThreads = useQuietThreadShells();
  const linkedHubRoom = hubRoomId ? (hubRooms.find((room) => room.id === hubRoomId) ?? null) : null;
  const linkedHubUnread = (linkedHubRoom?.unreadCount ?? 0) > 0;
  const linkedHubLastSeq = linkedHubRoom?.lastSeq ?? 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 主责 Agent Owner 直接在本地任务线程中阅读群任务时，同步推进关联 Hub 任务房已读序号。
  useEffect(() => {
    if (
      hiddenBehindModal ||
      parentBackground ||
      hubRoomId === null ||
      !linkedHubUnread ||
      linkedHubLastSeq <= 0
    ) {
      return;
    }
    const report = () => {
      if (document.visibilityState === "visible") {
        void markClubHubRoomRead(hubRoomId, linkedHubLastSeq);
      }
    };
    report();
    document.addEventListener("visibilitychange", report);
    return () => document.removeEventListener("visibilitychange", report);
  }, [hiddenBehindModal, parentBackground, hubRoomId, linkedHubUnread, linkedHubLastSeq]);
  const changeTaskStatus = async <T,>(
    action: ClubTaskStatusAction,
    writeLocal: () => Promise<T>,
  ) => {
    const result = await changeClubTaskStatus({
      hubRoomId,
      action,
      settled: accepted,
      writeHub: setClubHubTaskStatus,
      writeLocal,
    });
    if (result.kind === "done") return result.local;
    toastManager.add({
      type: "error",
      title: gt("Couldn't update the group task status"),
      description:
        result.error instanceof Error ? result.error.message : gt("Please try again later."),
    });
    return undefined;
  };
  const exitFinishedTask = () => {
    if (!layout) return;
    applyClubTaskFinishExit(layout, {
      sidePanel,
      isMobile,
      openMobileSidebar: () => setOpenMobile(true),
    });
  };
  const handleSettle = () => {
    if (!canOperate || moving || task === null) return;
    void settlePromise(async () => {
      const result = await changeTaskStatus("settle", () =>
        settle({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
      );
      if (result?._tag === "Success") exitFinishedTask();
    });
  };
  const handleUnsettle = () => {
    if (!canOperate || moving || task === null) return;
    void settlePromise(async () => {
      await changeTaskStatus("unsettle", () =>
        unsettle({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, reason: "user" },
        }),
      );
    });
  };
  const changeArchive = (closing: boolean) => {
    if (archivePending.current || task === null) return;
    archivePending.current = true;
    setMoving(true);
    void settlePromise(async () => {
      if (
        closing &&
        !(await readLocalApi()?.dialogs.confirm(clubTaskAbandonPrompt(task.title, resolveMessage)))
      )
        return;
      const result = await changeTaskStatus(closing ? "archive" : "unarchive", () =>
        (closing ? archive : unarchive)({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
      );
      if (result?._tag === "Success") {
        refreshArchivedThreadsForEnvironment(threadRef.environmentId);
        if (closing) exitFinishedTask();
      }
    }).finally(() => {
      archivePending.current = false;
      setMoving(false);
    });
  };

  const canToggleLater =
    task !== null &&
    !archived &&
    !accepted &&
    !isClubTaskUnstarted(task) &&
    (effectiveSnoozed(task, { now: nowMinute }) || canSnooze(task, { now: nowMinute }));
  const isLater = task !== null && canToggleLater && effectiveSnoozed(task, { now: nowMinute });

  const handleToggleLater = () => {
    if (!canOperate || moving || task === null) return;
    setMoving(true);
    const req = isLater
      ? unsnooze({
          environmentId: task.environmentId,
          input: { threadId: task.id, reason: "user" },
        })
      : snooze({
          environmentId: task.environmentId,
          input: { threadId: task.id, snoozedUntil: CLUB_LATER_SNOOZE_UNTIL },
        });
    void req.finally(() => setMoving(false));
  };

  const mobileTaskHeader =
    isMobile && task !== null && !isChildSession && !isOutreachTask
      ? resolveLocalClubTaskHeaderPresentation({
          task,
          allThreads,
          hubRoomsById: new Map(hubRooms.map((room) => [room.id, room])),
          currentUserId: hubState.userId,
          resolve: resolveMessage,
          nowMinute,
          isChildSession,
        })
      : null;

  return (
    <>
      {mobileTaskHeader ? (
        <div
          data-club-mobile-task-title=""
          className="flex shrink-0 items-center gap-2 py-1 text-sm font-semibold text-foreground"
        >
          <ClubTaskTitleContent {...mobileTaskHeader} />
        </div>
      ) : null}
      {!isOutreachTask || handleBack ? (
        <div
          data-club-content-toolbar=""
          data-club-top-toolbar=""
          className="flex shrink-0 flex-wrap items-center gap-1 py-1"
        >
          {handleBack ? (
            <Button size="icon-sm" variant="ghost" aria-label={backLabel} onClick={handleBack}>
              <ArrowLeftIcon className="size-4" />
            </Button>
          ) : null}
          {isOutreachTask ? null : isChildSession ? (
            <span
              data-club-collaborator-session-title={isCollaboratorSession ? "" : undefined}
              data-club-subagent-session-title={isSubagentSession ? "" : undefined}
              className="min-w-0 truncate px-1 text-sm font-medium text-foreground"
            >
              {isSubagentSession
                ? gt("Subagent")
                : clubAgentName
                  ? gt("{name} · Run log", { name: clubAgentName })
                  : gt("Run log")}
            </span>
          ) : (
            <ToggleGroup
              size="workspace"
              variant="workspace"
              value={[tab]}
              role="tablist"
              aria-label={gt("Task content")}
            >
              <Toggle
                value="conversation"
                role="tab"
                aria-selected={tab === "conversation"}
                onClick={() => setTab("conversation")}
              >
                <MessageSquareIcon className="size-3.5" />
                {gt("Conversation")}
              </Toggle>
              <Toggle
                value="deliverables"
                role="tab"
                aria-selected={tab === "deliverables"}
                onClick={() => setTab("deliverables")}
              >
                <PackageCheckIcon className="size-3.5" />
                {gt("Deliverables")}
              </Toggle>
            </ToggleGroup>
          )}
          {isChildSession || isOutreachTask ? null : (
            <div className="ms-auto flex flex-wrap items-center justify-end gap-1.5">
              <ClubTaskWatchersPopover
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                task={task}
              />
              <ClubThreadContextActions
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
              />
              {archived ? (
                <Button
                  size="sm-pill"
                  variant="surface"
                  disabled={!canOperate || moving}
                  onClick={() => void changeArchive(false)}
                >
                  <RotateCcwIcon className="size-3.5" />
                  {resolveMessage(CLUB_TASK_ACTION_LABELS.reopen)}
                </Button>
              ) : (
                <Button
                  size="sm-pill"
                  variant="surface"
                  disabled={!canOperate || moving || task === null}
                  onClick={() => void (accepted ? handleUnsettle() : handleSettle())}
                >
                  {accepted ? (
                    <Undo2Icon className="size-3.5" />
                  ) : (
                    <CheckIcon className="club-tone-done size-3.5" />
                  )}
                  {resolveMessage(
                    accepted ? CLUB_TASK_ACTION_LABELS.reopen : CLUB_TASK_ACTION_LABELS.accept,
                  )}
                </Button>
              )}
              {/* 稍后与废弃收进「更多」（对齐移动端），废弃放最后、标红，点击后仍有二次确认。 */}
              {task !== null && !archived && !accepted ? (
                <Menu>
                  <MenuTrigger
                    disabled={!canOperate || moving}
                    render={
                      <Button size="icon-sm" variant="ghost" aria-label={gt("More task actions")} />
                    }
                  >
                    <EllipsisIcon />
                  </MenuTrigger>
                  <MenuPopup align="end" width="content">
                    {canToggleLater ? (
                      <>
                        <MenuItem
                          data-club-task-later={isLater ? undefined : ""}
                          data-club-task-resume={isLater ? "" : undefined}
                          onClick={handleToggleLater}
                        >
                          {isLater ? <Undo2Icon /> : <ClockIcon />}
                          {resolveMessage(
                            isLater
                              ? CLUB_TASK_ACTION_LABELS.unsnooze
                              : CLUB_TASK_ACTION_LABELS.snooze,
                          )}
                        </MenuItem>
                        <MenuSeparator />
                      </>
                    ) : null}
                    <MenuItem variant="destructive" onClick={() => changeArchive(true)}>
                      <XIcon />
                      {resolveMessage(CLUB_TASK_ACTION_LABELS.abandon)}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
      {isChildSession || isOutreachTask || tab === "conversation" ? (
        <div data-side-chat-pane className="flex min-h-0 flex-1">
          <BackgroundThreadContext value={parentBackground || sidePanel}>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                routeKind="server"
                readOnly={archived}
                embedded
                {...(handleOpenTurnDiff ? { onOpenTurnDiff: handleOpenTurnDiff } : {})}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      ) : (
        <ClubDeliverablesPanel
          threadRef={threadRef}
          onOpenConversation={() => setTab("conversation")}
        />
      )}
    </>
  );
}

export function ClubTaskWorkspace() {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const { isMobile, setOpenMobile } = useSidebar();
  const parentHidden = use(HiddenThreadContext);
  if (!layout) return null;
  const threadRef = layout.selectedTaskRef;
  const selectedHubTaskId = layout.selectedHubTaskId;
  const activePullRequest = layout.activePullRequest;
  const taskHidden = parentHidden || activePullRequest !== null;
  return (
    <section
      aria-label={gt("Tasks")}
      data-club-task-workspace=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {activePullRequest ? (
        <div className="flex min-h-0 flex-1 flex-col" data-club-pr-detail="">
          <ClubPullRequestDetailView
            activePullRequest={activePullRequest}
            onBack={layout.closePullRequest}
            onSelectPullRequest={layout.openPullRequest}
          />
        </div>
      ) : null}
      {threadRef ? (
        <div
          className={activePullRequest ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}
          aria-hidden={activePullRequest !== null}
        >
          <HiddenThreadContext value={taskHidden}>
            <TaskContent key={scopedThreadKey(threadRef)} threadRef={threadRef} />
          </HiddenThreadContext>
        </div>
      ) : selectedHubTaskId ? (
        <div
          className={activePullRequest ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}
          aria-hidden={activePullRequest !== null}
        >
          <HiddenThreadContext value={taskHidden}>
            <ClubGroupConversation key={selectedHubTaskId} groupId={selectedHubTaskId} />
          </HiddenThreadContext>
        </div>
      ) : activePullRequest ? null : layout.taskSegment === "insights" ? null : (
        <div className="club-workspace-empty">
          <div className="club-workspace-empty-inner">
            <div className="club-workspace-empty-icon">
              <ListChecksIcon className="size-6" />
            </div>
            <h2 className="club-workspace-empty-title">{gt("Select a task")}</h2>
            {isMobile ? (
              <div className="club-workspace-empty-actions">
                <Button type="button" onClick={() => setOpenMobile(true)}>
                  <ListIcon className="size-4" />
                  {gt("Open task list")}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

function ClubActiveFileView({
  activeFile,
  backLabel,
  onBack,
  onOpenInDialog,
}: {
  readonly activeFile: ClubActiveFile;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onOpenInDialog: () => void;
}) {
  const gt = useGT();
  if (activeFile.kind === "workspace-file") {
    const { name, resolvedPath, resource } = workspaceFileMediaResource({
      threadId: activeFile.threadRef.threadId,
      path: activeFile.path,
      cwd: activeFile.cwd,
    });
    return (
      <AttachmentFilePreview
        key={`workspace:${activeFile.threadRef.environmentId}:${activeFile.threadRef.threadId}:${resolvedPath}`}
        name={name}
        mimeType="application/octet-stream"
        sizeBytes={0}
        asset={{ environmentId: activeFile.threadRef.environmentId, resource }}
        filePath={resolvedPath}
        cwd={activeFile.cwd}
        revealLine={activeFile.line ?? null}
        revealRequestId={activeFile.revealRequestId}
        threadRef={activeFile.threadRef}
        origin={
          activeFile.origin ??
          gt("File", { $context: "label for a file opened from the workspace" })
        }
        onBack={onBack}
        backLabel={backLabel}
        onOpenInDialog={onOpenInDialog}
      />
    );
  }
  if (activeFile.kind === "attachment") {
    return (
      <AttachmentFilePreview
        key={`attachment:${activeFile.threadRef.environmentId}:${activeFile.attachment.id}`}
        name={activeFile.attachment.name}
        mimeType={activeFile.attachment.mimeType}
        sizeBytes={activeFile.attachment.sizeBytes}
        asset={{
          environmentId: activeFile.threadRef.environmentId,
          attachmentId: activeFile.attachment.id,
        }}
        htmlRender={activeFile.attachment.htmlRender === true}
        threadRef={activeFile.threadRef}
        onBack={onBack}
        backLabel={backLabel}
        onOpenInDialog={onOpenInDialog}
      />
    );
  }
  return (
    <ClubRoomAttachmentPreview
      key={`room-attachment:${activeFile.roomId}:${activeFile.attachment.id}`}
      roomId={activeFile.roomId}
      attachment={activeFile.attachment}
      onBack={onBack}
      backLabel={backLabel}
      onOpenInDialog={onOpenInDialog}
    />
  );
}

function ClubDmProfile({ room }: { room: HubLocalRoomSummary }) {
  const gt = useGT();
  const resolve = useMessages();
  const { userId } = useClubHubState();
  const snapshot = useClubHubRoomSnapshot(room.id);
  const [busy, setBusy] = useState(false);
  const members = snapshot?.members ?? [];
  const peer =
    room.kind === "dm_agent"
      ? clubAgentDmPeer(room, members)
      : members.find((member) => member.actorKind === "user" && member.actorId !== userId);
  const preview = room.members.find((member) =>
    room.kind === "dm_agent"
      ? member.actorKind === "agent"
      : member.actorKind === "user" && member.actorId !== userId,
  );
  const actor = peer?.actor;
  const name = actor?.name ?? preview?.name;
  if (!userId || !name)
    return (
      <p className="club-task-empty" role="status">
        {gt("Loading…")}
      </p>
    );
  const setMuted = async (muted: boolean) => {
    setBusy(true);
    try {
      await setClubHubRoomPrefs({ roomId: room.id, muted });
    } catch {
      toastManager.add({ type: "error", title: gt("Couldn't change notification setting") });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="club-agent-profile flex flex-col items-center p-5">
      <div className="club-member-profile-card">
        <div className="club-member-profile-avatar">
          <ClubAvatar
            avatarId={actor?.id ?? preview?.actorId ?? room.id}
            name={name}
            avatarUrl={actor?.avatarUrl ?? preview?.avatarUrl ?? null}
            size={64}
          />
        </div>
        <h2 className="club-member-profile-name">{name}</h2>
        {actor && "account" in actor ? (
          <ClubMemberIdentifierText user={actor} className="club-member-profile-detail" as="p" />
        ) : null}
        {room.kind === "dm_agent" && preview?.ownerName ? (
          <p className="club-member-profile-detail">
            {clubAgentDmOwnerLabel(preview.ownerName, resolve)}
          </p>
        ) : null}
        {actor && "status" in actor ? (
          <p className="club-member-profile-detail">
            {actor.status === "online"
              ? gt("Online", { $context: "presence status" })
              : gt("Offline", { $context: "presence status" })}
          </p>
        ) : null}
        <label className="mt-5 flex w-full items-center justify-between gap-3 border-t border-border/60 py-3 text-sm">
          {gt("Mute notifications")}
          <Switch
            checked={room.muted === true}
            disabled={busy}
            onCheckedChange={setMuted}
            aria-label={gt("Mute notifications")}
          />
        </label>
      </div>
    </div>
  );
}

export function ClubSessionPanel() {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const taskInlineSize = useClubTaskInlineSize();
  const hubRooms = useClubHubRooms();
  const parentHidden = use(HiddenThreadContext);
  const profileThread = useQuietThreadShell(layout?.profileRef ?? null);
  const prefersSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const panelAnimation = usePanelAnimationSettings();
  if (!layout || !taskInlineSize) return null;
  const isLocalGroupProfile = profileThread?.club?.kind === "group";
  const isTasksMode = layout.navigationMode === "tasks";
  const activeFile = layout.activeFile;
  const activePullRequest = isTasksMode ? null : layout.activePullRequest;
  const activeDiffThreadRef = isTasksMode ? null : layout.activeDiffThreadRef;
  // 群聊内打开的群任务在右侧任务区展开；本机线程任务优先，其次群任务房，二者都盖过 Agent/群聊资料。
  const selectedHubTaskId = isTasksMode || layout.selectedTaskRef ? null : layout.selectedHubTaskId;
  const taskSelected =
    !isTasksMode && (layout.selectedTaskRef !== null || selectedHubTaskId !== null);
  const profileRoom =
    layout.navigationMode === "messages" && layout.activeGroupId !== null
      ? hubRooms.find((room) => room.id === layout.activeGroupId && room.kind !== "task")
      : undefined;
  const keepRoomProfileMounted = !isTasksMode && !layout.profileRef && profileRoom !== undefined;
  const showRoomProfile =
    keepRoomProfileMounted &&
    !taskSelected &&
    !activePullRequest &&
    !activeDiffThreadRef &&
    !activeFile;
  const fileBackLabel = isTasksMode
    ? gt("Close file preview")
    : layout.profileRef
      ? isLocalGroupProfile
        ? gt("Back to group profile")
        : gt("Back to Agent profile")
      : keepRoomProfileMounted && profileRoom?.kind === "group"
        ? gt("Back to group profile")
        : gt("Back");
  const panelLabel = activeFile
    ? clubActiveFileTitle(activeFile)
    : activePullRequest
      ? gt("PR #{number}", { number: activePullRequest.reference.number })
      : activeDiffThreadRef
        ? gt("Workspace changes")
        : taskSelected
          ? gt("Tasks")
          : layout.profileRef
            ? isLocalGroupProfile
              ? gt("Group profile")
              : gt("Agent profile")
            : showRoomProfile
              ? profileRoom?.kind === "group"
                ? gt("Group profile")
                : gt("Member details")
              : gt("Tasks");
  const closeSheet = () => {
    if (layout.activeFile !== null) layout.closeFile();
    if (layout.activeDiffThreadRef !== null) layout.closeDiff();
    layout.setTaskOpen(false);
    layout.setTaskMaximized(false);
  };
  const panelContent = (
    <PreviewPanelShell
      mode={prefersSheet ? "sheet" : "inline"}
      open={layout.taskOpen}
      maximized={prefersSheet ? false : layout.taskMaximized}
      inlineSize={taskInlineSize}
      workspaceArea
      workspaceFocusKey="club-task-panel"
      workspaceLabel={panelLabel}
    >
      <div
        data-club-task-panel=""
        data-club-task-id={isTasksMode ? undefined : layout.selectedTaskRef?.threadId}
        className="flex h-full min-h-0 flex-col"
      >
        {prefersSheet ? (
          <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
            <span className="min-w-0 truncate text-sm font-semibold text-foreground">
              {panelLabel}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt("Collapse task panel")}
              onClick={closeSheet}
            >
              <XIcon className="size-4" />
            </Button>
          </div>
        ) : null}
        {activeFile ? (
          <div className="flex h-full min-h-0 flex-1 flex-col" data-club-file-preview="">
            <ClubActiveFileView
              activeFile={activeFile}
              backLabel={fileBackLabel}
              onBack={layout.closeFile}
              onOpenInDialog={() => openClubActiveFileInDialog(activeFile)}
            />
          </div>
        ) : null}
        {!isTasksMode ? (
          <ClubSidePanelContext value={true}>
            {activePullRequest ? (
              <div
                className={activeFile ? "hidden" : "flex h-full min-h-0 flex-1 flex-col"}
                aria-hidden={activeFile !== null}
                data-club-pr-detail=""
              >
                <ClubPullRequestDetailView
                  activePullRequest={activePullRequest}
                  onBack={layout.closePullRequest}
                  onSelectPullRequest={layout.openPullRequest}
                />
              </div>
            ) : null}
            {activeDiffThreadRef ? (
              <div
                className={
                  activePullRequest || activeFile ? "hidden" : "flex h-full min-h-0 flex-1 flex-col"
                }
                aria-hidden={activePullRequest !== null || activeFile !== null}
                data-club-diff-panel=""
              >
                <ClubDeliverablesSubViewHeader
                  title={gt("Workspace changes")}
                  backLabel={fileBackLabel}
                  onBack={layout.closeDiff}
                />
                <div className="flex min-h-0 flex-1 flex-col">
                  <Suspense
                    fallback={
                      <div className="p-4 text-xs text-muted-foreground">
                        <T>Loading changes…</T>
                      </div>
                    }
                  >
                    <DiffPanel
                      key={scopedThreadKey(activeDiffThreadRef)}
                      mode="embedded"
                      threadRef={activeDiffThreadRef}
                      composerDraftTarget={activeDiffThreadRef}
                      workspaceMutationId={null}
                      visible={layout.taskOpen && !activePullRequest && !activeFile}
                    />
                  </Suspense>
                </div>
              </div>
            ) : null}
            {layout.profileRef ? (
              <div
                className={
                  taskSelected || activePullRequest || activeDiffThreadRef || activeFile
                    ? "hidden"
                    : "flex h-full min-h-0 flex-1 flex-col"
                }
                aria-hidden={
                  taskSelected ||
                  activePullRequest !== null ||
                  activeDiffThreadRef !== null ||
                  activeFile !== null
                }
              >
                {isLocalGroupProfile ? (
                  <ClubLocalGroupProfile
                    key={scopedThreadKey(layout.profileRef)}
                    threadRef={layout.profileRef}
                  />
                ) : (
                  <ClubAgentProfile
                    key={scopedThreadKey(layout.profileRef)}
                    threadRef={layout.profileRef}
                    onRevealMessage={(messageId) =>
                      layout.revealProfileMessage(layout.profileRef!, messageId)
                    }
                  />
                )}
              </div>
            ) : null}
            {keepRoomProfileMounted && profileRoom ? (
              <div
                className={
                  taskSelected || activePullRequest || activeDiffThreadRef || activeFile
                    ? "hidden"
                    : "flex h-full min-h-0 flex-1 flex-col"
                }
                aria-hidden={
                  taskSelected ||
                  activePullRequest !== null ||
                  activeDiffThreadRef !== null ||
                  activeFile !== null
                }
              >
                {profileRoom.kind === "group" ? (
                  <ClubGroupProfile key={profileRoom.id} groupId={profileRoom.id} />
                ) : (
                  <ClubDmProfile key={profileRoom.id} room={profileRoom} />
                )}
              </div>
            ) : null}
            {layout.selectedTaskRef ? (
              <div
                className={
                  activePullRequest || activeDiffThreadRef || activeFile
                    ? "hidden"
                    : "flex h-full min-h-0 flex-1 flex-col"
                }
                aria-hidden={
                  activePullRequest !== null || activeDiffThreadRef !== null || activeFile !== null
                }
              >
                <HiddenThreadContext
                  value={
                    parentHidden ||
                    !layout.taskOpen ||
                    activePullRequest !== null ||
                    activeDiffThreadRef !== null ||
                    activeFile !== null
                  }
                >
                  <TaskContent
                    key={scopedThreadKey(layout.selectedTaskRef)}
                    threadRef={layout.selectedTaskRef}
                    sidePanel
                  />
                </HiddenThreadContext>
              </div>
            ) : selectedHubTaskId ? (
              <div
                data-club-hub-task-panel={selectedHubTaskId}
                className={
                  activePullRequest || activeDiffThreadRef || activeFile
                    ? "hidden"
                    : "flex h-full min-h-0 flex-1 flex-col"
                }
                aria-hidden={
                  activePullRequest !== null || activeDiffThreadRef !== null || activeFile !== null
                }
              >
                <HiddenThreadContext
                  value={
                    parentHidden ||
                    !layout.taskOpen ||
                    activePullRequest !== null ||
                    activeDiffThreadRef !== null ||
                    activeFile !== null
                  }
                >
                  <ClubGroupConversation
                    key={selectedHubTaskId}
                    groupId={selectedHubTaskId}
                    inSidePanel
                  />
                </HiddenThreadContext>
              </div>
            ) : !keepRoomProfileMounted &&
              !layout.profileRef &&
              !activePullRequest &&
              !activeDiffThreadRef &&
              !activeFile ? (
              <ClubTaskList
                groupId={layout.navigationMode === "messages" ? layout.activeGroupId : null}
              />
            ) : null}
          </ClubSidePanelContext>
        ) : null}
      </div>
    </PreviewPanelShell>
  );
  if (prefersSheet) {
    return (
      <RightPanelSheet
        animationDurationMs={panelAnimation.active ? panelAnimation.durationMs : 0}
        open={layout.taskOpen}
        onClose={closeSheet}
      >
        {panelContent}
      </RightPanelSheet>
    );
  }
  return panelContent;
}
