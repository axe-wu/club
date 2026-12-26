import { useOutreachTaskTitle } from "./useOutreachProfile";
import {
  clubHubTaskRelation,
  collectClubLocalRuntimePendingApprovals,
  collectOwnedClubAgentIds,
  extractClubHubTaskRoomId,
  formatClubHubRoomTaskCode,
  resolveClubHubTaskCardParticipants,
  resolveClubHubTaskStatus,
  resolveLocalClubHubTaskMeta,
  type ClubHubTaskStatusKey,
  type LocalClubHubTaskMeta,
} from "@t3tools/client-runtime/club-hub-tasks";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { resolveClubHubTaskOpenTarget } from "@t3tools/client-runtime/club-task-presentation";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type HubLocalRoomSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { use, useState } from "react";
import { formatClubDisplayTime } from "@t3tools/shared/clubDisplayTime";

import { animateSidebarLayoutChanges } from "../components/Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "../components/sidebar/SidebarThreadRow";

import {
  useQuietThreadShell,
  useQuietThreadShells,
  useServerConfigs,
  waitForThreadShell,
} from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { newThreadId } from "../lib/utils";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { threadRowStatusPresentation } from "../components/ThreadStatusIndicators";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { formatClubPlainMessagePreview, formatClubThreadPlainPreview } from "./clubSidebarMode";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../state/session";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { resolveClubHubTaskOpenAction, scopeClubTaskList } from "./clubWorkspaceLayout.logic";
import { ClubAccountContext } from "./ClubAccountContext";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { ClubTaskAvatarStack, ClubTaskMembersAvatars } from "./ClubCollaboration";
import {
  markClubHubRoomRead,
  setClubHubTaskStatus,
  useClubHubApprovals,
  useClubHubPendingApprovalCount,
  useClubHubRoomHasActiveStream,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubStore";
import { readLocalApi } from "../localApi";
import { toastManager } from "../components/ui/toast";
import { ClubHubTaskRelationText, ClubTaskBadge } from "./ClubTaskBadge";
import { ClubTaskCardBody, type ClubTaskCardStatus } from "./ClubTaskCard";
import { ClubWorkRecordIcon, clubTaskWorkRecordIcon } from "./ClubWorkRecordIcon";
import { ClubWorkTime } from "./ClubWorkTime";
import {
  buildClubTaskRows,
  clubTaskFeedbackAt,
  clubTaskFinishedAt,
  clubTaskParticipantKey,
  clubTaskSegment,
  clubTaskStatus,
  clubTaskStatusLabel,
  collectClubTaskParticipantsMap,
  isClubHubTaskUnread,
  isClubLocalTaskUnread,
  isTopLevelClubTask,
  resolveClubHubTaskActivityTimestamp,
  resolveClubTaskActiveStartedAt,
  resolveClubTaskAttentionParticipant,
  resolveClubTaskCardStatus,
  resolveClubTaskWaitingStartedAt,
} from "./clubTaskState";
import { useClubZoomMode } from "./clubZoomMode";
import { matchesZoomTaskScope, resolveZoomProject } from "./clubZoomMode.logic";
import { useZoomSelectableProjects } from "./ClubZoomProjectPicker";

const EMPTY_PARTICIPANTS: ReadonlyArray<EnvironmentThreadShell> = [];

function ClubCreateTaskButton({ sourceRef }: { sourceRef: ScopedThreadRef }) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const zoomMode = useClubZoomMode();
  const zoomSelectableProjects = useZoomSelectableProjects();
  const zoomProject = resolveZoomProject(zoomSelectableProjects, zoomMode);
  const source = useQuietThreadShell(sourceRef);
  const canOperate = useEnvironmentScope(sourceRef.environmentId, AuthOrchestrationOperateScope);
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: true });
  const [creating, setCreating] = useState(false);
  const createTask = () => {
    if (!source || !canOperate || creating) return;
    const targetProjectId =
      zoomMode.enabled && zoomProject?.environmentId === source.environmentId
        ? zoomProject.id
        : source.projectId;
    const switchedProject = targetProjectId !== source.projectId;
    const threadId = newThreadId();
    setCreating(true);
    void createThread({
      environmentId: source.environmentId,
      input: {
        threadId,
        projectId: targetProjectId,
        title: gt("New task", { $context: "default title of a new task thread" }),
        modelSelection: source.modelSelection,
        runtimeMode: source.runtimeMode,
        interactionMode: source.interactionMode,
        branch: switchedProject ? null : source.branch,
        worktreePath: switchedProject ? null : source.worktreePath,
        club: {
          kind: "task",
          ...(zoomMode.enabled && switchedProject ? { zoomProjectChoice: true as const } : {}),
          sourceThreadId: source.id,
          ...(source.club?.agentId === undefined ? {} : { agentId: source.club.agentId }),
        },
      },
    })
      .then(async (result) => {
        if (result._tag !== "Success") return;
        const threadRef = scopeThreadRef(source.environmentId, threadId);
        if (await waitForThreadShell(threadRef)) layout?.selectTask(threadRef);
      })
      .finally(() => setCreating(false));
  };
  return source &&
    canOperate &&
    (!zoomMode.enabled || zoomProject?.environmentId === source.environmentId) ? (
    <Button size="sm-pill" variant="surface" disabled={creating} onClick={createTask}>
      <PlusIcon className="size-3.5" />
      {gt("New task")}
    </Button>
  ) : null;
}

/** 私聊工作记录只展示任务身份与状态。成员仍参与状态和计时计算。 */
export function ClubTaskWorkRecord({
  task,
  participants,
}: {
  task: EnvironmentThreadShell;
  participants: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const layout = useClubWorkspaceLayout();
  const title = useOutreachTaskTitle(task);
  const resolve = useMessages();
  const ref = scopeThreadRef(task.environmentId, task.id);
  const active =
    layout?.selectedTaskRef != null &&
    scopedThreadKey(layout.selectedTaskRef) === scopedThreadKey(ref);
  const state = clubTaskStatus(task, participants);
  const label = resolve(clubTaskStatusLabel[state]);
  const running = state === "working" || state === "preparing" || state === "waiting";
  const startedAt =
    state === "waiting"
      ? resolveClubTaskWaitingStartedAt(task, participants)
      : running
        ? resolveClubTaskActiveStartedAt(task, participants)
        : null;
  const hub = extractClubHubTaskRoomId(task) !== null;
  return (
    <button
      type="button"
      data-club-task-row={task.id}
      aria-current={active ? "true" : undefined}
      onClick={() => layout?.selectTask(ref)}
      className="club-profile-work-row club-profile-task-record"
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="img"
              aria-label={label}
              data-task-state={state}
              className="club-profile-record-icon club-work-record-status"
            />
          }
        >
          <ClubWorkRecordIcon name={clubTaskWorkRecordIcon[state]} />
        </TooltipTrigger>
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
      <span className="club-profile-work-copy">
        <span className="club-work-record-title">
          <Tooltip>
            <TooltipTrigger render={<strong className="font-medium" />}>{title}</TooltipTrigger>
            <TooltipPopup side="top">{title}</TooltipPopup>
          </Tooltip>
          <ClubTaskBadge
            size="sm"
            number={hub ? undefined : task.source.taskNumber}
            hub={hub}
            showKind
          />
        </span>
        {state !== "done" ? (
          <span
            aria-hidden="true"
            className="club-work-record-status text-xs"
            data-task-state={state}
          >
            {label}
          </span>
        ) : null}
      </span>
      <ClubWorkTime
        startedAt={startedAt ?? task.latestRun?.startedAt ?? null}
        completedAt={running ? null : (task.latestRun?.completedAt ?? null)}
        running={running}
        showElapsed
      />
    </button>
  );
}

/**
 * 所有「打开群任务」入口的唯一路由：主 Agent 的 Owner 且本机有主线程时进私聊线程，其余进群任务房。
 * 从群聊内部（分支行、任务卡、已转任务、任务页签）打开时传 `fromGroup`：群聊留在主区，
 * 群任务房直接在右侧任务区展开。
 */
export function openClubHubTask(options: {
  readonly layout: ReturnType<typeof useClubWorkspaceLayout>;
  readonly room: Pick<HubLocalRoomSummary, "id" | "kind" | "assigneeAgentId"> &
    Partial<Pick<HubLocalRoomSummary, "assigneeOwnerUserId" | "unreadCount" | "lastSeq">>;
  readonly localThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly viewerUserId: string | null;
  readonly fromGroup?: boolean;
}): void {
  const { layout, room, localThreads, viewerUserId } = options;
  if (!layout) return;
  const action = resolveClubHubTaskOpenAction({
    target: resolveClubHubTaskOpenTarget({ room, localThreads, viewerUserId }),
    navigationMode: layout.navigationMode,
    fromGroup: options.fromGroup === true,
  });
  switch (action.kind) {
    case "local-thread":
      if ((room.unreadCount ?? 0) > 0 && (room.lastSeq ?? 0) > 0) {
        void markClubHubRoomRead(room.id, room.lastSeq!);
      }
      layout.selectTask(scopeThreadRef(action.thread.environmentId, action.thread.id));
      return;
    case "side-panel":
      layout.selectHubTask(room.id);
      return;
    case "main":
      layout.openGroup(room.id);
      return;
  }
}

interface ClubHubTaskCardProps {
  task: HubLocalRoomSummary;
  currentUserId: string | null;
  ownedAgentIds?: ReadonlySet<string> | undefined;
  groupName?: string | null | undefined;
  active?: boolean;
  onOpen?: () => void;
  pendingApprovalsCount?: number;
  hasActiveStreams?: boolean;
  primaryThread?: EnvironmentThreadShell | null;
}

const HUB_PARTICIPANT_ROLE_LABEL = {
  initiator: msg("Initiator"),
  primary: msg("Owner", { $context: "task role: the Agent primarily responsible" }),
  collaborator: msg("Collaborator"),
} as const;

/** 群任务卡片共用的数据：状态、关系、协同成员与打开入口；外观完全复用个人任务 3 行卡片。 */
function useClubHubTaskPresentation({
  task,
  currentUserId,
  ownedAgentIds,
  groupName,
  onOpen,
  pendingApprovalsCount: pendingApprovalsOverride,
  hasActiveStreams: hasActiveStreamsOverride,
  primaryThread: primaryThreadOverride,
}: ClubHubTaskCardProps) {
  const gt = useGT();
  const messages = useMessages();
  const layout = useClubWorkspaceLayout();
  const account = use(ClubAccountContext);
  const allThreads = useQuietThreadShells();
  const pendingApprovals = useClubHubPendingApprovalCount(task.id);
  const hasActiveStreams = useClubHubRoomHasActiveStream(task.id);
  const pendingApprovalsCount = pendingApprovalsOverride ?? pendingApprovals;
  const resolveMessage = useMessages();
  const resolvedStatus = resolveClubHubTaskStatus({
    room: task,
    pendingApprovalsCount,
    hasActiveStreams: hasActiveStreamsOverride ?? hasActiveStreams,
  });
  const status = { ...resolvedStatus, label: resolveMessage(resolvedStatus.label) };
  const relation = clubHubTaskRelation(task, currentUserId, ownedAgentIds);
  const participants = resolveClubHubTaskCardParticipants({
    room: task,
    fallbackOwner:
      currentUserId && account
        ? {
            id: currentUserId,
            name: account.name,
            avatarUrl: account.avatarUrl,
          }
        : null,
    resolve: resolveMessage,
  });
  const open = () => {
    if (onOpen) {
      onOpen();
      return;
    }
    openClubHubTask({
      layout,
      room: task,
      localThreads:
        primaryThreadOverride !== undefined
          ? primaryThreadOverride
            ? [primaryThreadOverride]
            : []
          : allThreads,
      viewerUserId: currentUserId,
    });
  };
  const taskCode = formatClubHubRoomTaskCode(task, messages);
  const canManageStatus =
    currentUserId !== null &&
    (task.ownerUserId === currentUserId ||
      task.assigneeOwnerUserId === currentUserId ||
      (task.assigneeAgentId != null && ownedAgentIds?.has(task.assigneeAgentId) === true));
  const openContextMenu = (position: { x: number; y: number }) => {
    void (async () => {
      const api = readLocalApi();
      if (!api) return;
      const isFinished = task.taskStatus === "done" || task.taskStatus === "closed";
      const copyText = (
        text: string,
        labels: { readonly copied: string; readonly failed: string },
      ) => {
        void navigator.clipboard.writeText(text).then(
          () => {
            toastManager.add({
              type: "success",
              title: labels.copied,
              description: text,
            });
          },
          () => {
            toastManager.add({
              type: "error",
              title: labels.failed,
            });
          },
        );
      };
      const fallbackTitle = gt("Task", { $context: "fallback title of an untitled task" });
      const items = [
        ...(taskCode
          ? [
              {
                id: "copy-code",
                label: gt("Copy task code ({code})", { code: taskCode }),
                icon: "hash",
              },
            ]
          : []),
        { id: "copy-id", label: gt("Copy task ID"), icon: "copy" },
        { id: "copy-title", label: gt("Copy task title"), icon: "message-square" },
        ...(canManageStatus
          ? isFinished
            ? [{ id: "reopen", label: gt("Reopen"), separatorBefore: true }]
            : [
                { id: "done", label: gt("Accept as done"), separatorBefore: true },
                { id: "close", label: gt("Discard task"), destructive: true },
              ]
          : []),
      ];
      const selected = await settlePromise(() => api.contextMenu.show(items, position));
      if (selected._tag === "Failure" || selected.value === null) return;
      switch (selected.value) {
        case "copy-code":
          if (taskCode) {
            copyText(taskCode, {
              copied: gt("Copied task code"),
              failed: gt("Couldn't copy task code"),
            });
          }
          return;
        case "copy-id":
          copyText(task.id, {
            copied: gt("Copied task ID"),
            failed: gt("Couldn't copy task ID"),
          });
          return;
        case "copy-title":
          copyText(
            taskCode ? `${taskCode} ${task.name ?? fallbackTitle}` : (task.name ?? fallbackTitle),
            { copied: gt("Copied task title"), failed: gt("Couldn't copy task title") },
          );
          return;
        case "done":
        case "close":
        case "reopen": {
          const nextStatus =
            selected.value === "done" ? "done" : selected.value === "close" ? "closed" : "open";
          if (
            nextStatus === "closed" &&
            !(await api.dialogs.confirm(
              gt("Discard group task “{name}”?", { name: task.name ?? fallbackTitle }),
            ))
          ) {
            return;
          }
          await setClubHubTaskStatus({ roomId: task.id, taskStatus: nextStatus }).catch(
            (reason: unknown) => {
              toastManager.add({
                type: "error",
                title: gt("Couldn't update the task status"),
                description:
                  reason instanceof Error ? reason.message : gt("Please try again later"),
              });
            },
          );
          return;
        }
      }
    })();
  };
  return {
    status,
    pendingApprovalsCount,
    participants,
    taskCode,
    openContextMenu,
    members:
      participants.length > 0 ? (
        <ClubTaskAvatarStack
          size={20}
          showTooltip
          members={participants.map((participant) => ({
            key: participant.key,
            kind: participant.kind,
            name: participant.name,
            avatarUrl: participant.avatarUrl,
            role: messages(HUB_PARTICIPANT_ROLE_LABEL[participant.role]),
            ownerName: participant.ownerName,
          }))}
        />
      ) : null,
    open,
    title: task.name ?? gt("Task", { $context: "fallback title of an untitled task" }),
    groupLabel: groupName ?? null,
    preview: formatClubPlainMessagePreview(task.lastMessage?.text),
    badge: (
      <ClubTaskBadge
        number={task.taskNumber ?? undefined}
        code={taskCode}
        showKind={taskCode === null && task.taskNumber === null}
        hub
      />
    ),
    relationBadge:
      relation === "assist" ? (
        <Badge variant="warning" size="sm">
          <ClubHubTaskRelationText relation="assist" />
        </Badge>
      ) : null,
  };
}

/** 与个人任务卡片同口径：已回复按完成色显示「待回复」，废弃用叉号。 */
const HUB_TASK_CARD_STATUS = {
  done: { stateAttr: "done", icon: "done" },
  replied: { stateAttr: "done", icon: "done" },
  closed: { stateAttr: "closed", icon: "closed" },
  unassigned: { stateAttr: "approval", icon: "approval" },
  waiting: { stateAttr: "approval", icon: "approval" },
  running: { stateAttr: "working", icon: "working" },
} as const satisfies Record<ClubHubTaskStatusKey, Pick<ClubTaskCardStatus, "stateAttr" | "icon">>;

/** 群任务 3 行卡片（群聊「任务」页签、右侧任务列表与侧栏任务列表共用）。 */
export function ClubHubTaskCard(props: ClubHubTaskCardProps) {
  const { task, active = false } = props;
  const gt = useGT();
  const hub = useClubHubTaskPresentation(props);
  const nowMs = useNowMinuteMs();
  const finished = task.taskStatus === "done" || task.taskStatus === "closed";
  const unread = isClubHubTaskUnread(task, {
    currentUserId: props.currentUserId,
    pendingApprovalsCount: hub.pendingApprovalsCount,
  });
  return (
    <button
      type="button"
      data-club-hub-task-row={task.id}
      data-club-task-card=""
      data-unread={unread ? "" : undefined}
      aria-current={active ? "page" : undefined}
      aria-label={[hub.taskCode, hub.title, hub.groupLabel, hub.status.label]
        .filter(Boolean)
        .join("，")}
      onClick={hub.open}
      onContextMenu={(event) => {
        event.preventDefault();
        hub.openContextMenu({ x: event.clientX, y: event.clientY });
      }}
      className="club-task-card w-full"
    >
      <ClubTaskCardBody
        badge={hub.badge}
        tags={hub.relationBadge}
        sourceLabel={hub.groupLabel}
        unreadLabel={unread && task.unreadCount > 0 ? gt("Has unread results") : null}
        title={hub.title}
        preview={hub.preview}
        status={{ ...HUB_TASK_CARD_STATUS[hub.status.key], label: hub.status.label }}
        members={hub.members}
        date={formatClubDisplayTime(
          resolveClubHubTaskActivityTimestamp(task),
          nowMs,
          finished ? "day" : "stamp",
        )}
      />
    </button>
  );
}

/** 侧栏任务列表里的群任务卡片：与个人任务卡片同一结构，状态色沿用个人任务的 `data-task-state`。 */
export function SortableClubHubTaskCard({
  sortableId,
  ...props
}: ClubHubTaskCardProps & { readonly sortableId: string }) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sortableId,
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        visibility: transform?.scaleY === 0 ? ("hidden" as const) : undefined,
      }}
      data-club-hub-task-row={props.task.id}
      className="club-task-card-row select-none"
    >
      <ClubHubTaskCard {...props} />
    </li>
  );
}

function ClubLocalTaskListCard({
  task,
  participants,
  hubTask,
  hubRoom,
  currentUserId,
  agentName,
  attentionAgentName,
  showGroupName,
}: {
  task: EnvironmentThreadShell;
  participants: ReadonlyArray<EnvironmentThreadShell>;
  hubTask: LocalClubHubTaskMeta | null;
  hubRoom: HubLocalRoomSummary | null;
  currentUserId: string | null;
  agentName: string | undefined;
  attentionAgentName?: string | undefined;
  showGroupName: boolean;
}) {
  const title = useOutreachTaskTitle(task);
  const resolveMessage = useMessages();
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const nowMs = useNowMinuteMs();
  const ref = scopeThreadRef(task.environmentId, task.id);
  const active =
    layout?.selectedTaskRef != null &&
    scopedThreadKey(layout.selectedTaskRef) === scopedThreadKey(ref);
  const isHubTask = hubTask != null || extractClubHubTaskRoomId(task) !== null;
  const segment = clubTaskSegment(task, { participants });
  const cardStatus = resolveClubTaskCardStatus(task, { segment, participants });
  const statusIcon =
    cardStatus.status === "done" || cardStatus.replied
      ? threadRowStatusPresentation("ready", { done: true })?.icon
      : cardStatus.status === "auth-refresh"
        ? threadRowStatusPresentation("failed", {})?.icon
        : cardStatus.status === "closed"
          ? ("closed" as const)
          : cardStatus.status === "idle" || cardStatus.status === "ready"
            ? null
            : (threadRowStatusPresentation(cardStatus.status, {
                goalActive: task.goal?.status === "active",
              })?.icon ?? null);
  const sourceLabel = isHubTask
    ? showGroupName
      ? attentionAgentName && hubTask?.groupName
        ? `${attentionAgentName} · ${hubTask.groupName}`
        : (attentionAgentName ?? hubTask?.groupName ?? null)
      : (attentionAgentName ?? null)
    : (attentionAgentName ?? agentName ?? null);
  const badgeNumber = isHubTask ? hubTask?.taskNumber : task.source.taskNumber;
  const relationBadge =
    hubTask?.relation === "assist" ? (
      <Badge variant="warning" size="sm">
        <ClubHubTaskRelationText relation="assist" />
      </Badge>
    ) : null;
  const unread = isClubLocalTaskUnread(task, participants, { hubRoom, currentUserId });
  return (
    <button
      type="button"
      data-club-task-row={task.id}
      data-club-task-card=""
      data-unread={unread ? "" : undefined}
      aria-current={active ? "page" : undefined}
      onClick={() => layout?.selectTask(ref)}
      className="club-task-card w-full"
    >
      <ClubTaskCardBody
        badge={
          <ClubTaskBadge
            number={badgeNumber}
            code={isHubTask ? hubTask?.taskCode : undefined}
            hub={isHubTask}
            showKind={badgeNumber === undefined && !hubTask?.taskCode}
          />
        }
        tags={relationBadge}
        sourceLabel={sourceLabel}
        unreadLabel={
          unread && ((task.unreadMessageCount ?? 0) > 0 || (hubRoom?.unreadCount ?? 0) > 0)
            ? gt("Has unread results")
            : null
        }
        title={title}
        preview={formatClubThreadPlainPreview(task.source.latestVisibleMessage)}
        status={
          cardStatus.visible && cardStatus.label
            ? {
                stateAttr: cardStatus.stateAttr,
                label: resolveMessage(cardStatus.label),
                icon: statusIcon ?? null,
              }
            : null
        }
        members={
          <ClubTaskMembersAvatars
            task={task}
            participants={participants}
            hubRoom={hubRoom}
            showSingle
            size={20}
            showTooltip
          />
        }
        date={formatClubDisplayTime(
          segment === "completed" ? clubTaskFinishedAt(task) : clubTaskFeedbackAt(task, hubRoom),
          nowMs,
          segment === "completed" ? "day" : "stamp",
        )}
      />
    </button>
  );
}

export function ClubTaskList({
  sourceRef = null,
  groupId = null,
}: {
  sourceRef?: ScopedThreadRef | null;
  /** 群聊右侧任务区：只列本群的群任务。 */
  groupId?: string | null;
}) {
  const gt = useGT();
  const resolveTaskCode = useMessages();
  const layout = useClubWorkspaceLayout();
  const zoomMode = useClubZoomMode();
  const zoomSelectableProjects = useZoomSelectableProjects();
  const zoomProject = resolveZoomProject(zoomSelectableProjects, zoomMode);
  const source = useQuietThreadShell(sourceRef);
  const agentId = source?.club?.kind === "dm" ? source.club.agentId : undefined;
  const allThreads = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const ownedEnvironmentIds = useEnvironmentsWithScope(
    [...serverConfigs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );
  const ownedAgentIds = collectOwnedClubAgentIds(serverConfigs, ownedEnvironmentIds);
  const hubRooms = useClubHubRooms();
  const hubApprovals = useClubHubApprovals();
  const hubUserId = useClubHubState().userId;
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const localRuntimePendingByRoomId = collectClubLocalRuntimePendingApprovals(
    allThreads,
    undefined,
    ownedRuntimeFilter,
  ).pendingCountByRoomId;
  const hubPendingApprovalsByTaskRoomId = new Map<string, number>();
  for (const approval of hubApprovals) {
    if (approval.status === "pending" && approval.taskRoomId) {
      hubPendingApprovalsByTaskRoomId.set(
        approval.taskRoomId,
        (hubPendingApprovalsByTaskRoomId.get(approval.taskRoomId) ?? 0) + 1,
      );
    }
  }
  const participantsByTask = collectClubTaskParticipantsMap(allThreads);
  // 全局任务面板同时列出与当前用户相关的群任务（跳过已有本地主责会话覆盖的条目）；单个会话下的任务列表只看该会话自己的本地任务；
  // 群聊里只看本群的全部群任务。
  const { localTasks, hubTasks } = scopeClubTaskList({
    groupId,
    localTasks: allThreads.filter(
      (thread) =>
        isTopLevelClubTask(thread) &&
        (!zoomMode.enabled || matchesZoomTaskScope(thread, zoomProject)) &&
        (sourceRef === null ||
          thread.club?.sourceThreadId === sourceRef.threadId ||
          (thread.club?.sourceThreadId !== undefined &&
            agentId !== undefined &&
            thread.club.agentId === agentId)),
    ),
    hubRooms,
    includeHubTasks: sourceRef === null && !zoomMode.enabled,
    localHubRoomId: extractClubHubTaskRoomId,
    currentUserId: hubUserId,
    ownedAgentIds,
    pendingApprovals: hubApprovals,
  });
  const hubRoomsById = new Map(hubRooms.map((room) => [room.id, room]));
  const roomNames = new Map(hubRooms.map((room) => [room.id, room.name]));
  const rows = buildClubTaskRows({
    localTasks,
    localRow: (task) => {
      const hubRoomId = extractClubHubTaskRoomId(task);
      const hubRoom = hubRoomId ? (hubRoomsById.get(hubRoomId) ?? null) : null;
      return {
        kind: "local" as const,
        key: scopedThreadKey(scopeThreadRef(task.environmentId, task.id)),
        task,
        timestamp: clubTaskFeedbackAt(task, hubRoom),
      };
    },
    hubTasks,
    hubRow: (task) => ({
      kind: "hub" as const,
      key: `hub:${task.id}`,
      task,
      timestamp: resolveClubHubTaskActivityTimestamp(task),
    }),
  });

  return (
    <div data-club-task-list="" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
      {sourceRef ? (
        <div className="mb-2">
          <ClubCreateTaskButton sourceRef={sourceRef} />
        </div>
      ) : null}
      {rows.length === 0 ? (
        <p className="club-task-empty" role="status">
          {gt("No tasks yet")}
        </p>
      ) : null}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {rows.map((row) => {
          if (row.kind === "hub") {
            return (
              <li key={`hub:${row.task.id}`}>
                <ClubHubTaskCard
                  task={row.task}
                  currentUserId={hubUserId}
                  ownedAgentIds={ownedAgentIds}
                  pendingApprovalsCount={
                    (hubPendingApprovalsByTaskRoomId.get(row.task.id) ?? 0) +
                    (localRuntimePendingByRoomId.get(row.task.id) ?? 0)
                  }
                  active={layout?.selectedHubTaskId === row.task.id}
                  groupName={
                    groupId === null && row.task.parentRoomId
                      ? roomNames.get(row.task.parentRoomId)
                      : null
                  }
                  {...(groupId === null
                    ? {}
                    : {
                        onOpen: () =>
                          openClubHubTask({
                            layout,
                            room: row.task,
                            localThreads: allThreads,
                            viewerUserId: hubUserId,
                            fromGroup: true,
                          }),
                      })}
                />
              </li>
            );
          }
          const task = row.task;
          const hubTask = resolveLocalClubHubTaskMeta({
            thread: task,
            hubRoomsById,
            currentUserId: hubUserId,
            ownedAgentIds,
            resolve: resolveTaskCode,
          });
          const taskParticipants =
            participantsByTask.get(clubTaskParticipantKey(task.environmentId, task.id)) ??
            EMPTY_PARTICIPANTS;
          const clubAgents = serverConfigs.get(task.environmentId)?.settings.clubAgents;
          const attentionParticipant = resolveClubTaskAttentionParticipant(task, taskParticipants);
          const attentionAgentName = attentionParticipant
            ? ((attentionParticipant.club?.agentId
                ? clubAgents?.[attentionParticipant.club.agentId]?.name
                : undefined) ?? attentionParticipant.title)
            : undefined;
          const agentName = task.club?.agentId ? clubAgents?.[task.club.agentId]?.name : undefined;
          return (
            <li key={scopedThreadKey(scopeThreadRef(task.environmentId, task.id))}>
              <ClubLocalTaskListCard
                task={task}
                participants={taskParticipants}
                hubTask={hubTask}
                hubRoom={hubTask ? (hubRoomsById.get(hubTask.hubRoomId) ?? null) : null}
                currentUserId={hubUserId}
                agentName={agentName}
                attentionAgentName={attentionAgentName}
                showGroupName={groupId === null}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
