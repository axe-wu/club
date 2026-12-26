import {
  collectClubLocalRuntimePendingApprovals,
  extractClubHubTaskRoomId,
  hasPendingClubLocalRuntimeApproval,
} from "@t3tools/client-runtime/club-hub-tasks";
import { computeClubNotificationBadges } from "@t3tools/client-runtime/club-notification-badge";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthSettingsWriteScope,
  type ClubAgent,
  type EnvironmentId,
  type HubLocalRoomSummary,
} from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { CalendarClockIcon, ListChecks, MessageSquare, Plus, Users } from "lucide-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "../components/ui/button";
import {
  Tooltip,
  TooltipPopup,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "../components/ui/tooltip";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { useQuietThreadShell, useQuietThreadShells, useServerConfigs } from "../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentProviders } from "../state/environments";
import { useEnvironmentsWithScope } from "../state/session";
import { ClubAddAgentDialog } from "./ClubConversationDialogs";
import { ClubAvatar } from "./ClubAvatar";
import { useOwnedClubRuntimeFilter } from "./useOwnedClubRuntimeFilter";
import { clubAgentHasWorkspace } from "./clubAgentWorkspace";
import {
  useClubHubApprovals,
  useClubHubCustody,
  useClubHubHasSession,
  useClubHubRooms,
  useClubHubState,
} from "./clubHubStore";
import { openClubHubTask } from "./ClubTaskList";
import { useClubZoomMode } from "./clubZoomMode";
import {
  isZoomAllowedHubRoom,
  resolveZoomProject,
  shouldAllowThreadNotificationInZoom,
} from "./clubZoomMode.logic";
import { useZoomSelectableProjects } from "./ClubZoomProjectPicker";
import { type ClubNavigationMode, useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { useSidebar } from "../components/ui/sidebar";
import { isClubThreadHidden, useUiStateStore } from "../uiStateStore";
import { ClubAccountMenu } from "./ClubAccountMenu";
import { ClubGlobalServersButton } from "./ClubServersControl";
import { useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { useOpenClubAgentDm } from "./useOpenClubAgentDm";

export function ClubNavigationRail() {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const { isMobile, open, setOpen } = useSidebar();
  const zoomMode = useClubZoomMode();
  const hasHubSession = useClubHubHasSession();
  const hubApprovals = useClubHubApprovals();
  const hubRooms = useClubHubRooms();
  const hubUserId = useClubHubState().userId;
  const threads = useQuietThreadShells();
  const ownedRuntimeFilter = useOwnedClubRuntimeFilter();
  const hiddenClubThreads = useUiStateStore((state) => state.hiddenClubThreads);
  const selectableZoomProjects = useZoomSelectableProjects();
  const activeZoomProject = zoomMode.enabled
    ? resolveZoomProject(selectableZoomProjects, zoomMode)
    : null;
  const visibleThreads = (() => {
    if (!zoomMode.enabled) return threads;
    const threadsByKey = new Map(
      threads.map((thread) => [
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    return threads.filter((thread) => {
      if (thread.deletedAt !== null) return false;
      const parent =
        thread.club?.kind === "participant"
          ? (threadsByKey.get(
              scopedThreadKey({
                environmentId: thread.environmentId,
                threadId: thread.club.sourceThreadId,
              }),
            ) ?? null)
          : null;
      return shouldAllowThreadNotificationInZoom({
        zoomEnabled: true,
        environmentId: thread.environmentId,
        zoomEnvironmentId: activeZoomProject?.environmentId ?? null,
        zoomProjectId: activeZoomProject?.id ?? null,
        threadId: thread.id,
        projectId: thread.projectId,
        club: thread.club,
        parent,
      });
    });
  })();
  const visibleHubRooms = zoomMode.enabled
    ? hubRooms.filter((room) => isZoomAllowedHubRoom(room, hubUserId))
    : hubRooms;
  const localRuntimeApprovals = collectClubLocalRuntimePendingApprovals(
    visibleThreads,
    visibleHubRooms,
    ownedRuntimeFilter,
  );
  const pendingHubApprovalAgentIds = zoomMode.enabled
    ? new Set<string>()
    : new Set(
        hubApprovals.flatMap((approval) =>
          approval.status === "pending" ? [approval.agentId] : [],
        ),
      );
  const pendingApprovalAgentIds = new Set([
    ...pendingHubApprovalAgentIds,
    ...localRuntimeApprovals.pendingAgentIds,
  ]);
  const hasPendingApprovals = pendingApprovalAgentIds.size > 0;
  const hasPendingTaskApprovals =
    (!zoomMode.enabled &&
      hubApprovals.some(
        (approval) => approval.status === "pending" && approval.taskRoomId !== null,
      )) ||
    localRuntimeApprovals.hasPendingTaskApproval;
  const isThreadHidden = (thread: EnvironmentThreadShell) => {
    const message = thread.source.latestVisibleMessage;
    return isClubThreadHidden(
      hiddenClubThreads?.[
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id })
      ],
      message
        ? {
            messageId: message.id,
            createdAt: DateTime.formatIso(message.createdAt ?? message.updatedAt),
          }
        : undefined,
    );
  };
  const notificationBadges = computeClubNotificationBadges({
    threads: visibleThreads,
    hubRooms: visibleHubRooms,
    hubPendingApprovals: zoomMode.enabled ? [] : hubApprovals,
    isThreadHidden,
    currentUserId: hubUserId,
    ownedEnvironmentIds: ownedRuntimeFilter.ownedEnvironmentIds,
    ownedAgentIds: ownedRuntimeFilter.ownedAgentIds,
  });
  const hasUnreadMessages = notificationBadges.inboxBadgeCount > 0;
  const hasUnreadTasks = notificationBadges.tasksBadgeCount > 0;
  const scheduledTasksOpen = useLocation({
    select: (location) => location.pathname === "/settings/scheduled-tasks",
  });
  const settingsOpen = useLocation({
    select: (location) =>
      location.pathname.startsWith("/settings") || location.pathname === "/usage",
  });

  const selectNavigationMode = (mode: ClubNavigationMode) => {
    if (mode === "tasks") {
      if (layout?.navigationMode !== "tasks") layout?.clearSelectedTask();
    } else if (layout?.navigationMode === "tasks") {
      layout.clearSelectedTask();
    }
    layout?.setNavigationMode(mode);
    if (!isMobile && !open) setOpen(true);
    if (settingsOpen) void navigateToMainApp();
  };

  return (
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    <nav className="club-navigation-rail" aria-label="Club">
      <div className="club-rail-titlebar drag-region" aria-hidden="true" />
      <Button
        variant="ghost"
        size="icon-lg"
        data-club-rail-action
        data-club-has-pending-approval={hasPendingApprovals ? "" : undefined}
        data-club-has-unread={hasUnreadMessages ? "" : undefined}
        type="button"
        aria-label={
          hasPendingApprovals
            ? gt("Messages (approval pending)")
            : hasUnreadMessages
              ? gt("Messages (unread)")
              : gt("Messages")
        }
        aria-current={!settingsOpen && layout?.navigationMode === "messages" ? "page" : undefined}
        data-pressed={!settingsOpen && layout?.navigationMode === "messages" ? "" : undefined}
        onClick={() => selectNavigationMode("messages")}
      >
        <MessageSquare className="size-(--club-icon-size)" />
      </Button>
      <Button
        variant="ghost"
        size="icon-lg"
        data-club-rail-action
        data-club-has-pending-approval={hasPendingTaskApprovals ? "" : undefined}
        data-club-has-unread={hasUnreadTasks ? "" : undefined}
        type="button"
        aria-label={
          hasPendingTaskApprovals
            ? gt("Tasks (approval pending)")
            : hasUnreadTasks
              ? gt("Tasks (unread)")
              : gt("Tasks")
        }
        aria-current={!settingsOpen && layout?.navigationMode === "tasks" ? "page" : undefined}
        data-pressed={!settingsOpen && layout?.navigationMode === "tasks" ? "" : undefined}
        onClick={() => selectNavigationMode("tasks")}
      >
        <ListChecks className="size-(--club-icon-size)" />
      </Button>
      {zoomMode.enabled || !hasHubSession ? null : (
        <Button
          variant="ghost"
          size="icon-lg"
          data-club-rail-action
          type="button"
          aria-label={gt("Members")}
          aria-current={!settingsOpen && layout?.navigationMode === "members" ? "page" : undefined}
          data-pressed={!settingsOpen && layout?.navigationMode === "members" ? "" : undefined}
          onClick={() => selectNavigationMode("members")}
        >
          <Users className="size-(--club-icon-size)" />
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              data-club-rail-action="scheduled-tasks"
              aria-label={gt("Scheduled tasks")}
              aria-current={scheduledTasksOpen ? "page" : undefined}
              data-pressed={scheduledTasksOpen ? "" : undefined}
              onClick={() => {
                if (scheduledTasksOpen) {
                  void navigateToMainApp();
                  return;
                }
                void navigate({ to: "/settings/scheduled-tasks" });
              }}
            />
          }
        >
          <CalendarClockIcon className="size-(--club-icon-size)" />
        </TooltipTrigger>
        <TooltipPopup side="right">{gt("Scheduled tasks")}</TooltipPopup>
      </Tooltip>
      <div className="club-rail-spacer" />
      {isMobile ? null : (
        <>
          <ClubAgentRail
            settingsOpen={settingsOpen}
            pendingApprovalAgentIds={pendingApprovalAgentIds}
            pendingHubApprovalAgentIds={pendingHubApprovalAgentIds}
            pendingLocalHubRoomIdsByAgentId={localRuntimeApprovals.pendingHubRoomIdsByAgentId}
            hubRooms={hubRooms}
            hubUserId={hubUserId}
          />
          <ClubGlobalServersButton />
          <ClubAccountMenu />
        </>
      )}
    </nav>
  );
}

function ClubAgentRail({
  settingsOpen,
  pendingApprovalAgentIds,
  pendingHubApprovalAgentIds,
  pendingLocalHubRoomIdsByAgentId,
  hubRooms,
  hubUserId,
}: {
  settingsOpen: boolean;
  pendingApprovalAgentIds: ReadonlySet<string>;
  pendingHubApprovalAgentIds: ReadonlySet<string>;
  pendingLocalHubRoomIdsByAgentId: ReadonlyMap<string, ReadonlyArray<string>>;
  hubRooms: ReadonlyArray<HubLocalRoomSummary>;
  hubUserId: string | null;
}) {
  const gt = useGT();
  const layout = useClubWorkspaceLayout();
  const zoomMode = useClubZoomMode();
  const configs = useServerConfigs();
  const threads = useQuietThreadShells();
  const routeRef = useThreadRouteRef();
  const activeThread = useQuietThreadShell(routeRef);
  const providers = useEnvironmentProviders();
  const connected = useConnectedEnvironmentIds();
  const owned = useEnvironmentsWithScope(
    [...configs.keys()].map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );
  const openAgentDm = useOpenClubAgentDm();
  const navigateToMainApp = useNavigateToMainApp();
  const [adding, setAdding] = useState(false);
  const opening = useRef(false);
  const [openingAgent, setOpeningAgent] = useState<string | null>(null);
  const showingMessages =
    !settingsOpen && layout?.navigationMode === "messages" && !layout.activeGroupId;
  const workingAgents = new Set(
    threads.flatMap((thread) =>
      thread.club?.agentId && !thread.deletedAt && threadRuntimeIsActive(thread.runtime)
        ? [`${thread.environmentId}:${thread.club.agentId}`]
        : [],
    ),
  );

  const custody = useClubHubCustody();
  const custodyAgentId = custody?.active ? custody.agentId : null;
  const openAgent = (environmentId: EnvironmentId, agentId: string, agent: ClubAgent) => {
    // 若该 Agent 仅在群聊/群任务里卡在本机运行时权限审批（私聊本身无待审批），点击亮灯头像直达目标群/任务，避免落入空私聊。
    const hasPendingDmApproval =
      pendingHubApprovalAgentIds.has(agentId) ||
      threads.some(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.club?.kind === "dm" &&
          thread.club.agentId === agentId &&
          hasPendingClubLocalRuntimeApproval(thread),
      );
    const pendingRoomId =
      !zoomMode.enabled && !hasPendingDmApproval
        ? pendingLocalHubRoomIdsByAgentId.get(agentId)?.[0]
        : undefined;
    if (pendingRoomId && layout) {
      const targetRoom = hubRooms.find((room) => room.id === pendingRoomId);
      const activeLocalTaskThread = layout.selectedTaskRef
        ? threads.find(
            (thread) =>
              thread.environmentId === layout.selectedTaskRef?.environmentId &&
              thread.id === layout.selectedTaskRef?.threadId,
          )
        : undefined;
      const activeLocalTaskRoomId = activeLocalTaskThread
        ? extractClubHubTaskRoomId(activeLocalTaskThread)
        : null;
      if (targetRoom?.kind === "task") {
        if (
          settingsOpen ||
          (layout.selectedHubTaskId !== targetRoom.id &&
            layout.activeGroupId !== targetRoom.id &&
            activeLocalTaskRoomId !== targetRoom.id)
        ) {
          openClubHubTask({
            layout,
            room: targetRoom,
            localThreads: threads,
            viewerUserId: hubUserId,
          });
          if (settingsOpen) void navigateToMainApp();
          return;
        }
      } else if (settingsOpen || layout.activeGroupId !== pendingRoomId) {
        layout.setNavigationMode("messages");
        layout.openGroup(pendingRoomId);
        if (settingsOpen) void navigateToMainApp();
        return;
      }
    }
    if (opening.current) return;
    opening.current = true;
    setOpeningAgent(`${environmentId}:${agentId}`);
    void openAgentDm(environmentId, agentId, agent, {
      resumeSetup: true,
      onOpen: () => {
        layout?.closeGroup();
        layout?.setNavigationMode("messages");
        layout?.clearSelectedTask();
        layout?.setTaskSourceRef(null);
        layout?.setTaskMaximized(false);
      },
    }).finally(() => {
      opening.current = false;
      setOpeningAgent(null);
    });
  };

  return (
    <div
      className="club-rail-agents"
      role="group"
      aria-label={gt("My Agents")}
      data-club-owned-agents=""
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-lg"
              data-club-rail-action="add-agent"
              aria-label={gt("New Agent")}
              aria-haspopup="dialog"
              onClick={() => setAdding(true)}
            />
          }
        >
          <Plus className="size-(--club-icon-size)" />
        </TooltipTrigger>
        <TooltipPopup side="right">{gt("New Agent")}</TooltipPopup>
      </Tooltip>
      <TooltipScrollDismissArea data-club-rail-agent-list="">
        {[...configs].flatMap(([environmentId, config]) => {
          if (!owned.has(environmentId)) return [];
          const environmentConnected = connected.includes(environmentId);
          return Object.entries(config.settings.clubAgents).map(([agentId, agent]) => {
            const key = `${environmentId}:${agentId}`;
            const selected =
              showingMessages &&
              routeRef?.environmentId === environmentId &&
              (activeThread
                ? activeThread.linkOrigin === null &&
                  activeThread.club?.kind === "dm" &&
                  activeThread.club.agentId === agentId
                : routeRef.threadId === agentId);
            const provider = providers
              .get(environmentId)
              ?.find((candidate) => candidate.instanceId === agent.modelSelection?.instanceId);
            const ready =
              agent.modelSelection !== null &&
              clubAgentHasWorkspace(agent, Boolean(config.scratchWorkspaceRoot)) &&
              provider?.status === "ready" &&
              provider.enabled &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.availability !== "unavailable";
            const hasPendingApproval = pendingApprovalAgentIds.has(agentId);
            const isCustodyOnDuty = !zoomMode.enabled && custodyAgentId === agentId;
            const status = hasPendingApproval
              ? "waiting"
              : environmentConnected
                ? workingAgents.has(key)
                  ? "working"
                  : ready
                    ? "ready"
                    : undefined
                : undefined;
            return (
              <Tooltip key={key}>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-lg"
                      data-club-rail-action="agent"
                      data-club-custody-active={isCustodyOnDuty ? "" : undefined}
                      aria-label={
                        isCustodyOnDuty
                          ? gt("{name} (on duty)", { name: agent.name })
                          : hasPendingApproval
                            ? gt("{name} (approval pending)", { name: agent.name })
                            : agent.name
                      }
                      aria-current={selected ? "page" : undefined}
                      aria-busy={openingAgent === key || undefined}
                      data-pressed={selected ? "" : undefined}
                      onClick={() => void openAgent(environmentId, agentId, agent)}
                    />
                  }
                >
                  <span
                    className={
                      isCustodyOnDuty
                        ? "club-rail-agent-avatar relative rounded-full ring-2 ring-warning ring-offset-2 ring-offset-background"
                        : "club-rail-agent-avatar"
                    }
                    data-agent-status={status}
                  >
                    <ClubAvatar
                      avatarId={agentId}
                      name={agent.name}
                      avatarUrl={agent.avatarUrl}
                      size={28}
                    />
                    {isCustodyOnDuty ? (
                      <span
                        aria-hidden="true"
                        className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-background bg-warning"
                      />
                    ) : null}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="right">
                  {isCustodyOnDuty
                    ? gt("{name} · On duty", { name: agent.name })
                    : status === "waiting"
                      ? gt("{name} · Approval pending", { name: agent.name })
                      : status === "working"
                        ? gt("{name} · Running", { name: agent.name })
                        : status === "ready"
                          ? gt("{name} · Available", { name: agent.name })
                          : agent.name}
                </TooltipPopup>
              </Tooltip>
            );
          });
        })}
      </TooltipScrollDismissArea>
      {adding ? <ClubAddAgentDialog onClose={() => setAdding(false)} /> : null}
    </div>
  );
}
