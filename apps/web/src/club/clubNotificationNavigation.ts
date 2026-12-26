import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveClubHubTaskOpenTarget } from "@t3tools/client-runtime/club-task-presentation";
import type {
  EnvironmentId,
  HubLocalRoomSummary,
  OrchestrationV2ClubThread,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";

import type { ClubNavigationMode } from "./ClubWorkspaceLayout";
import type { ClubTaskSegment } from "./clubTaskState";

export type ClubNotificationTarget =
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      /** 群聊线程的运行时审批/输入需直达本地线程以展示审批卡片。 */
      readonly forceLocalThread?: boolean | undefined;
    }
  | {
      readonly kind: "hub-room";
      readonly roomId: string;
      readonly focusSeq?: number | undefined;
    };

export type ClubNotificationResolvedAction =
  | { readonly kind: "open-dm"; readonly threadRef: ScopedThreadRef }
  | {
      readonly kind: "open-task";
      readonly threadRef: ScopedThreadRef;
      readonly segment: ClubTaskSegment;
    }
  | {
      readonly kind: "open-hub-task";
      readonly roomId: string;
      readonly segment: ClubTaskSegment;
    }
  | {
      readonly kind: "open-group";
      readonly roomId: string;
      readonly focusSeq?: number | undefined;
    };

export interface ClubVisibleSurfaceSnapshot {
  readonly navigationMode: ClubNavigationMode;
  readonly activeGroupId: string | null;
  readonly selectedTaskKey: string | null;
  readonly selectedHubTaskId: string | null;
  readonly taskOpen: boolean;
}

type LocalTaskMatchThread = Parameters<
  typeof resolveClubHubTaskOpenTarget
>[0]["localThreads"][number] & {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
};

export function resolveClubThreadNotificationAction(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly club?: OrchestrationV2ClubThread | undefined;
  readonly parentClub?: OrchestrationV2ClubThread | undefined;
  readonly taskSegment?: ClubTaskSegment | undefined;
  readonly forceLocalThread?: boolean | undefined;
}): ClubNotificationResolvedAction {
  const threadRef = scopeThreadRef(input.environmentId, input.threadId);
  const club = input.club;
  if (club?.kind === "task") {
    return {
      kind: "open-task",
      threadRef,
      segment: input.taskSegment ?? "following",
    };
  }
  if (club?.kind === "participant") {
    if (input.parentClub?.kind === "group" && !input.forceLocalThread) {
      return {
        kind: "open-dm",
        threadRef: scopeThreadRef(input.environmentId, club.sourceThreadId),
      };
    }
    return {
      kind: "open-task",
      threadRef: input.forceLocalThread
        ? threadRef
        : scopeThreadRef(input.environmentId, club.sourceThreadId),
      segment: input.taskSegment ?? "following",
    };
  }
  if (club?.kind === "room" && club.hubRoomId) {
    if (input.forceLocalThread) {
      return {
        kind: "open-task",
        threadRef,
        segment: "following",
      };
    }
    return { kind: "open-group", roomId: club.hubRoomId };
  }
  return { kind: "open-dm", threadRef };
}

export function resolveClubHubNotificationAction<T extends LocalTaskMatchThread>(input: {
  readonly roomId: string;
  readonly room:
    | Pick<HubLocalRoomSummary, "id" | "kind" | "taskStatus" | "assigneeAgentId" | "ownerUserId">
    | null
    | undefined;
  readonly focusSeq?: number | undefined;
  readonly localThreads: ReadonlyArray<T>;
  readonly viewerUserId: string | null;
}): ClubNotificationResolvedAction {
  const { room } = input;
  if (room?.kind === "task") {
    const segment: ClubTaskSegment = room.taskStatus === "open" ? "following" : "completed";
    const openTarget = resolveClubHubTaskOpenTarget({
      room,
      localThreads: input.localThreads,
      viewerUserId: input.viewerUserId,
    });
    if (openTarget.kind === "local-thread") {
      return {
        kind: "open-task",
        threadRef: scopeThreadRef(openTarget.thread.environmentId, openTarget.thread.id),
        segment,
      };
    }
    return { kind: "open-hub-task", roomId: room.id, segment };
  }
  return {
    kind: "open-group",
    roomId: input.roomId,
    ...(input.focusSeq !== undefined ? { focusSeq: input.focusSeq } : {}),
  };
}

export function isClubThreadVisibleOnScreen(input: {
  readonly surface: ClubVisibleSurfaceSnapshot | null;
  readonly routeParams: {
    readonly environmentId?: EnvironmentId;
    readonly threadId?: ThreadId;
  };
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): boolean {
  const targetKey = scopedThreadKey(scopeThreadRef(input.environmentId, input.threadId));
  const { surface } = input;
  if (surface === null) {
    return (
      input.routeParams.environmentId === input.environmentId &&
      input.routeParams.threadId === input.threadId
    );
  }
  if (surface.navigationMode === "tasks") {
    return surface.selectedTaskKey === targetKey;
  }
  if (surface.navigationMode === "members") {
    return false;
  }
  if (surface.taskOpen && surface.selectedTaskKey === targetKey) {
    return true;
  }
  return (
    surface.activeGroupId === null &&
    input.routeParams.environmentId === input.environmentId &&
    input.routeParams.threadId === input.threadId
  );
}

export function isClubRoomVisibleOnScreen(
  surface: ClubVisibleSurfaceSnapshot | null,
  roomId: string,
): boolean {
  if (surface === null) return false;
  if (surface.navigationMode === "tasks") {
    return surface.selectedHubTaskId === roomId;
  }
  if (surface.navigationMode === "messages") {
    return (
      surface.activeGroupId === roomId || (surface.taskOpen && surface.selectedHubTaskId === roomId)
    );
  }
  return false;
}

type NavigatorHandler = (target: ClubNotificationTarget) => void;
type SurfaceListener = () => void;

let registeredNavigator: NavigatorHandler | null = null;
let pendingTarget: ClubNotificationTarget | null = null;
let currentVisibleSurface: ClubVisibleSurfaceSnapshot | null = null;
const surfaceListeners = new Set<SurfaceListener>();

export function registerClubNotificationNavigator(handler: NavigatorHandler): () => void {
  registeredNavigator = handler;
  if (pendingTarget !== null) {
    const queued = pendingTarget;
    pendingTarget = null;
    handler(queued);
  }
  return () => {
    if (registeredNavigator === handler) {
      registeredNavigator = null;
    }
  };
}

export function dispatchClubNotificationNavigation(
  target: ClubNotificationTarget,
  fallback?: () => void,
): void {
  if (registeredNavigator !== null) {
    registeredNavigator(target);
    return;
  }
  if (target.kind === "hub-room") {
    pendingTarget = target;
    return;
  }
  if (fallback) {
    fallback();
    return;
  }
  pendingTarget = target;
}

export function updateClubVisibleSurface(next: ClubVisibleSurfaceSnapshot | null): void {
  if (
    currentVisibleSurface?.navigationMode === next?.navigationMode &&
    currentVisibleSurface?.activeGroupId === next?.activeGroupId &&
    currentVisibleSurface?.selectedTaskKey === next?.selectedTaskKey &&
    currentVisibleSurface?.selectedHubTaskId === next?.selectedHubTaskId &&
    currentVisibleSurface?.taskOpen === next?.taskOpen
  ) {
    return;
  }
  currentVisibleSurface = next;
  for (const listener of surfaceListeners) {
    listener();
  }
}

export function getClubVisibleSurface(): ClubVisibleSurfaceSnapshot | null {
  return currentVisibleSurface;
}

export function subscribeClubVisibleSurface(listener: SurfaceListener): () => void {
  surfaceListeners.add(listener);
  return () => {
    surfaceListeners.delete(listener);
  };
}

export function resetClubNotificationBridgeForTest(): void {
  registeredNavigator = null;
  pendingTarget = null;
  currentVisibleSurface = null;
  surfaceListeners.clear();
}
