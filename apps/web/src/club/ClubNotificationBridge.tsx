import { useClubZoomMode, zoomAllowsThread } from "~/club/clubZoomMode";
import { isZoomAllowedHubRoom } from "./clubZoomMode.logic";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { isSidebarUtilityPage } from "../components/sidebar/mainAppLocation";
import { useSidebar } from "../components/ui/sidebar";
import { useThreadRouteRef } from "../hooks/useThreadRouteTarget";
import { useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams, isThreadRoutePathname } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { useClubHubRooms, useClubHubState } from "./clubHubStore";
import {
  registerClubNotificationNavigator,
  resolveClubHubNotificationAction,
  resolveClubThreadNotificationAction,
  updateClubVisibleSurface,
  type ClubNotificationTarget,
  type ClubNotificationResolvedAction,
} from "./clubNotificationNavigation";
import { useClubWorkspaceLayout } from "./ClubWorkspaceLayout";
import { clubTaskSegment, isTopLevelClubTask } from "./clubTaskState";

export function ClubNotificationBridge() {
  const layout = useClubWorkspaceLayout();
  const { setOpenMobile } = useSidebar();
  const navigate = useNavigate();
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const threads = useQuietThreadShells();
  const hubRooms = useClubHubRooms();
  const hubState = useClubHubState();

  const selectedTaskKey = layout?.selectedTaskRef ? scopedThreadKey(layout.selectedTaskRef) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 同步当前可见的 Club 会话/任务表面给通知协调器，用于准确抑制与自动关闭当前页提示。
  useEffect(() => {
    if (!layout) {
      updateClubVisibleSurface(null);
      return;
    }
    updateClubVisibleSurface({
      navigationMode: layout.navigationMode,
      activeGroupId: layout.activeGroupId,
      selectedTaskKey,
      selectedHubTaskId: layout.selectedHubTaskId,
      taskOpen: layout.taskOpen,
    });
    return () => {
      updateClubVisibleSurface(null);
    };
  }, [layout, selectedTaskKey]);

  const findThread = (environmentId: EnvironmentId, id: ThreadId) =>
    threads.find((thread) => thread.environmentId === environmentId && thread.id === id);

  const resolveTarget = (target: ClubNotificationTarget) => {
    if (target.kind === "thread") {
      const thread = findThread(target.environmentId, target.threadId);
      const segmentThread =
        thread?.club?.kind === "participant"
          ? findThread(target.environmentId, thread.club.sourceThreadId)
          : thread;
      return resolveClubThreadNotificationAction({
        environmentId: target.environmentId,
        threadId: target.threadId,
        club: thread?.club,
        parentClub: segmentThread?.club,
        taskSegment: segmentThread ? clubTaskSegment(segmentThread) : "following",
        forceLocalThread: target.forceLocalThread,
      });
    }
    const room = hubRooms.find((candidate) => candidate.id === target.roomId);
    return resolveClubHubNotificationAction({
      roomId: target.roomId,
      room,
      focusSeq: target.focusSeq,
      localThreads: threads,
      viewerUserId: hubState.userId,
    });
  };

  const openAction = (action: ClubNotificationResolvedAction) => {
    if (!layout) return;
    const leavingUtility = isSidebarUtilityPage(pathname);
    layout.setExpandedPreview(null);
    layout.setTaskMaximized(false);
    layout.closePullRequest();
    setOpenMobile(false);

    switch (action.kind) {
      case "open-task":
      case "open-hub-task":
        layout.closeGroup();
        layout.setNavigationMode("tasks");
        layout.setTaskSegment(action.segment);
        if (action.kind === "open-task") {
          useUiStateStore.getState().restoreClubThread(scopedThreadKey(action.threadRef));
          layout.selectTask(action.threadRef);
        } else {
          layout.selectHubTask(action.roomId);
        }
        break;
      case "open-group":
        layout.openGroup(
          action.roomId,
          action.focusSeq !== undefined ? { focusSeq: action.focusSeq } : undefined,
        );
        break;
      case "open-dm":
        useUiStateStore.getState().restoreClubThread(scopedThreadKey(action.threadRef));
        layout.closeGroup();
        layout.clearSelectedTask();
        layout.setNavigationMode("messages");
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(action.threadRef),
        });
        return;
    }
    if (leavingUtility) void navigate({ to: "/" });
  };

  const zoom = useClubZoomMode();
  const handleTarget = useEffectEvent((target: ClubNotificationTarget) => {
    if (zoom.enabled) {
      if (target.kind === "thread") {
        if (!zoomAllowsThread(zoom, { environmentId: target.environmentId, id: target.threadId })) {
          return;
        }
      } else {
        const room = hubRooms.find((candidate) => candidate.id === target.roomId);
        if (!room || !isZoomAllowedHubRoom(room, hubState.userId)) {
          return;
        }
      }
    }
    openAction(resolveTarget(target));
  });

  const routeRef = useThreadRouteRef();
  const thread = routeRef && findThread(routeRef.environmentId, routeRef.threadId);
  const routeKey =
    routeRef &&
    isThreadRoutePathname(pathname, routeRef) &&
    thread &&
    isTopLevelClubTask(thread) &&
    !thread.club.outreach &&
    zoomAllowsThread(zoom, thread)
      ? scopedThreadKey(routeRef)
      : null;
  const openRoute = useEffectEvent(() => {
    if (routeRef && thread)
      openAction({ kind: "open-task", threadRef: routeRef, segment: clubTaskSegment(thread) });
  });
  const selectedRoute = useRef<string | null>(null);
  const activeTaskKey = layout?.navigationMode === "tasks" ? selectedTaskKey : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 搜索和直接链接按任务打开，保留地址供刷新和引用定位，离开任务时移除旧地址。
  useLayoutEffect(() => {
    if (routeKey && routeKey === selectedRoute.current && activeTaskKey !== routeKey) {
      // 切到私聊时已有目标地址，不能用首页覆盖正在进行的跳转。
      if (router.latestLocation.pathname === pathname) void navigate({ to: "/", replace: true });
    } else if (routeKey && routeKey !== activeTaskKey) {
      openRoute();
    }
    selectedRoute.current = routeKey === activeTaskKey ? routeKey : null;
  }, [routeKey, activeTaskKey, navigate, pathname, router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 向通知模块注册当前 Club 工作区的跳转回调，并在挂载时消费挂起目标。
  useEffect(() => registerClubNotificationNavigator(handleTarget), []);

  return null;
}
