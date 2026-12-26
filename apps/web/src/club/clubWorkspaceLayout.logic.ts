import {
  filterPersonalClubHubTasks,
  type ClubHubTaskApprovalLike,
  type ClubHubTaskParticipationRoom,
} from "@t3tools/client-runtime/club-hub-tasks";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { isSidebarUtilityPage } from "../components/sidebar/mainAppLocation";
import type { ClubNavigationMode } from "./ClubWorkspaceLayout";

export interface ClubTaskNavigationState {
  readonly selectedTaskRef: ScopedThreadRef | null;
  readonly returnStack: ReadonlyArray<ScopedThreadRef>;
}

export const EMPTY_CLUB_TASK_NAVIGATION: ClubTaskNavigationState = {
  selectedTaskRef: null,
  returnStack: [],
};

export type ClubTaskBackResolution =
  | { readonly kind: "select-task"; readonly nextState: ClubTaskNavigationState }
  | { readonly kind: "open-dm"; readonly targetRef: ScopedThreadRef }
  | { readonly kind: "clear-task" }
  | { readonly kind: "none" };

export type ClubTaskFinishExitAction =
  | { readonly kind: "clear-task"; readonly openMobileList: boolean }
  | { readonly kind: "close-side-panel" }
  | { readonly kind: "open-group"; readonly groupId: string };

export function resolveClubTaskFinishExit(input: {
  readonly navigationMode: ClubNavigationMode;
  readonly sidePanel: boolean;
  readonly isMobile: boolean;
  readonly parentGroupId?: string | null | undefined;
}): ClubTaskFinishExitAction {
  if (input.sidePanel) {
    return { kind: "close-side-panel" };
  }
  if (input.navigationMode === "tasks") {
    return { kind: "clear-task", openMobileList: input.isMobile };
  }
  if (input.parentGroupId) {
    return { kind: "open-group", groupId: input.parentGroupId };
  }
  return { kind: "clear-task", openMobileList: input.isMobile };
}

export function selectClubTask(
  state: ClubTaskNavigationState,
  nextRef: ScopedThreadRef,
): ClubTaskNavigationState {
  if (
    state.selectedTaskRef !== null &&
    scopedThreadKey(state.selectedTaskRef) === scopedThreadKey(nextRef)
  ) {
    return state;
  }
  return {
    selectedTaskRef: nextRef,
    returnStack: [],
  };
}

export function pushClubTask(
  state: ClubTaskNavigationState,
  nextRef: ScopedThreadRef,
): ClubTaskNavigationState {
  if (state.selectedTaskRef === null) {
    return {
      selectedTaskRef: nextRef,
      returnStack: [],
    };
  }
  const nextKey = scopedThreadKey(nextRef);
  if (scopedThreadKey(state.selectedTaskRef) === nextKey) {
    return state;
  }
  const existingIndex = state.returnStack.findIndex((entry) => scopedThreadKey(entry) === nextKey);
  if (existingIndex >= 0) {
    return {
      selectedTaskRef: state.returnStack[existingIndex]!,
      returnStack: state.returnStack.slice(0, existingIndex),
    };
  }
  return {
    selectedTaskRef: nextRef,
    returnStack: [...state.returnStack, state.selectedTaskRef],
  };
}

export function resolveSubagentParentRef(
  thread: {
    readonly environmentId: EnvironmentId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
    readonly delegatedFrom?:
      | {
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
        }
      | null
      | undefined;
  } | null,
  hasDelegatedEnvironment: boolean,
): ScopedThreadRef | null {
  if (thread === null) return null;
  if (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.parentThreadId !== null
  ) {
    return scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId);
  }
  if (thread.delegatedFrom != null && hasDelegatedEnvironment) {
    return scopeThreadRef(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId);
  }
  return null;
}

function resolveParentFallback(input: {
  readonly parentRef: ScopedThreadRef;
  readonly parentIsDm: boolean;
  readonly profileRef: ScopedThreadRef | null;
  readonly sidePanel: boolean;
}): ClubTaskBackResolution {
  if (input.parentIsDm) {
    if (
      input.sidePanel &&
      input.profileRef !== null &&
      scopedThreadKey(input.profileRef) === scopedThreadKey(input.parentRef)
    ) {
      return { kind: "clear-task" };
    }
    return { kind: "open-dm", targetRef: input.parentRef };
  }
  return {
    kind: "select-task",
    nextState: {
      selectedTaskRef: input.parentRef,
      returnStack: [],
    },
  };
}

export function resolveClubTaskBack(
  state: ClubTaskNavigationState,
  input: {
    readonly parentRef: ScopedThreadRef | null;
    readonly parentIsDm: boolean;
    readonly profileRef: ScopedThreadRef | null;
    readonly sidePanel: boolean;
  },
): ClubTaskBackResolution {
  if (state.returnStack.length > 0) {
    const previousRef = state.returnStack.at(-1)!;
    return {
      kind: "select-task",
      nextState: {
        selectedTaskRef: previousRef,
        returnStack: state.returnStack.slice(0, -1),
      },
    };
  }
  if (input.parentRef !== null) {
    return resolveParentFallback({
      parentRef: input.parentRef,
      parentIsDm: input.parentIsDm,
      profileRef: input.profileRef,
      sidePanel: input.sidePanel,
    });
  }
  if (!input.sidePanel || input.profileRef !== null) {
    return { kind: "clear-task" };
  }
  return { kind: "none" };
}

export function resolveClubParentOpen(
  state: ClubTaskNavigationState,
  input: {
    readonly parentRef: ScopedThreadRef;
    readonly parentIsDm: boolean;
    readonly profileRef: ScopedThreadRef | null;
    readonly sidePanel: boolean;
  },
): ClubTaskBackResolution {
  const parentKey = scopedThreadKey(input.parentRef);
  const existingIndex = state.returnStack.findIndex(
    (entry) => scopedThreadKey(entry) === parentKey,
  );
  if (existingIndex >= 0) {
    return {
      kind: "select-task",
      nextState: {
        selectedTaskRef: state.returnStack[existingIndex]!,
        returnStack: state.returnStack.slice(0, existingIndex),
      },
    };
  }
  return resolveParentFallback(input);
}

export type ClubMainContentKind =
  | "utility"
  | "tasks"
  | "members"
  | "group"
  | "messages-empty"
  | "route";

export interface ClubWorkspaceViewInput {
  readonly pathname: string;
  readonly modalOpen: boolean;
  readonly pendingAgent: boolean;
  readonly navigationMode: ClubNavigationMode | null;
  readonly activeGroupId: string | null;
  readonly activeClubConversation: boolean;
  readonly hasActiveFile?: boolean | undefined;
}

export interface ClubWorkspaceView {
  readonly main: ClubMainContentKind;
  readonly showTaskPanel: boolean;
  readonly mountModalOnlyRoute: boolean;
}

export function resolveClubWorkspaceView(input: ClubWorkspaceViewInput): ClubWorkspaceView {
  if (isSidebarUtilityPage(input.pathname)) {
    return { main: "utility", showTaskPanel: false, mountModalOnlyRoute: false };
  }
  if (input.navigationMode === "tasks") {
    return {
      main: "tasks",
      showTaskPanel: Boolean(input.hasActiveFile) && !input.pendingAgent,
      mountModalOnlyRoute: input.modalOpen,
    };
  }
  if (input.navigationMode === "members") {
    return { main: "members", showTaskPanel: false, mountModalOnlyRoute: input.modalOpen };
  }
  if (input.navigationMode === "messages" && input.activeGroupId !== null) {
    return {
      main: "group",
      showTaskPanel: !input.pendingAgent,
      mountModalOnlyRoute: input.modalOpen,
    };
  }
  if (
    input.navigationMode === "messages" &&
    input.activeGroupId === null &&
    !input.activeClubConversation
  ) {
    return { main: "messages-empty", showTaskPanel: false, mountModalOnlyRoute: input.modalOpen };
  }
  return {
    main: "route",
    showTaskPanel: input.navigationMode !== null && !input.pendingAgent,
    mountModalOnlyRoute: false,
  };
}

export interface ClubFilePreviewTargetInput {
  readonly main: ClubMainContentKind;
  readonly modalOpen: boolean;
  readonly pendingAgent: boolean;
  readonly navigationMode: ClubNavigationMode;
  readonly taskOpen: boolean;
  readonly selectedTaskRef: ScopedThreadRef | null;
  readonly selectedHubTaskId: string | null;
  readonly activePullRequestOpen: boolean;
  readonly activeDiffOpen?: boolean | undefined;
  readonly activeFileOpen?: boolean | undefined;
  readonly inSidePanel: boolean;
  readonly isNarrowViewport: boolean;
}

/**
 * Club 统一文件阅读路由规则：
 * - 窄屏、点击发生在右侧栏内、存在模态页/PR 详情、或主栏非会话/任务时 -> 居中弹窗阅读器。
 * - 「任务」Tab 主栏看任务 -> Club 右侧栏并排打开。
 * - 私聊 / 群聊且右侧槽未被任务占用（或当前右侧槽已在展示文件）-> Club 右侧栏并排打开；已被任务占用 -> 居中弹窗阅读器。
 */
export function resolveClubFilePreviewTarget(
  input: ClubFilePreviewTargetInput,
): "club-panel" | "dialog" {
  if (input.isNarrowViewport || input.inSidePanel) return "dialog";
  if (
    input.activePullRequestOpen ||
    input.activeDiffOpen ||
    input.modalOpen ||
    input.pendingAgent
  ) {
    return "dialog";
  }

  if (input.main === "tasks" && input.navigationMode === "tasks") {
    return input.selectedTaskRef !== null || input.selectedHubTaskId !== null
      ? "club-panel"
      : "dialog";
  }

  if (input.navigationMode === "messages" && (input.main === "route" || input.main === "group")) {
    const taskSelected = input.selectedTaskRef !== null || input.selectedHubTaskId !== null;
    if (input.taskOpen && taskSelected && !input.activeFileOpen) return "dialog";
    return "club-panel";
  }

  return "dialog";
}

export function canSyncClubProfile(input: {
  readonly embedded: boolean;
  readonly backgroundThread: boolean;
  readonly navigationMode: ClubNavigationMode | null;
  readonly activeGroupId: string | null;
}): boolean {
  return (
    !input.embedded &&
    !input.backgroundThread &&
    input.navigationMode === "messages" &&
    input.activeGroupId === null
  );
}

export function shouldOpenClubProfile(input: {
  readonly navigationMode: ClubNavigationMode;
  readonly activeGroupId: string | null;
  readonly currentProfileRef: ScopedThreadRef | null;
  readonly nextProfileRef: ScopedThreadRef;
}): boolean {
  if (input.navigationMode !== "messages" || input.activeGroupId !== null) return false;
  return (
    input.currentProfileRef === null ||
    scopedThreadKey(input.currentProfileRef) !== scopedThreadKey(input.nextProfileRef)
  );
}

export type ClubHubTaskOpenAction<T> =
  | { readonly kind: "local-thread"; readonly thread: T }
  | { readonly kind: "side-panel" }
  | { readonly kind: "main" };

/**
 * 群任务打开位置：任务页与群聊内部打开都进右侧任务区（群聊保持在主区）；
 * 本机主线程仅在任务列表等群外入口直接打开，群聊内部始终展示群任务房。
 */
export function resolveClubHubTaskOpenAction<T>(input: {
  readonly target:
    | { readonly kind: "local-thread"; readonly thread: T }
    | { readonly kind: "hub"; readonly primaryThreadMissing: boolean };
  readonly navigationMode: ClubNavigationMode;
  readonly fromGroup: boolean;
}): ClubHubTaskOpenAction<T> {
  if (input.fromGroup && input.navigationMode === "messages") return { kind: "side-panel" };
  if (input.target.kind === "local-thread") {
    return { kind: "local-thread", thread: input.target.thread };
  }
  if (input.navigationMode === "tasks") return { kind: "side-panel" };
  return { kind: "main" };
}

/**
 * 右侧任务列表的范围：群聊里只看本群的全部群任务（含本机已接管成主线程的本群群任务），
 * 群外的全局面板列出全部本地任务，并仅列出与当前用户相关且尚无本机主线程覆盖的群任务。
 */
export function scopeClubTaskList<L, R extends ClubHubTaskParticipationRoom>(input: {
  readonly groupId: string | null;
  readonly localTasks: ReadonlyArray<L>;
  readonly hubRooms: ReadonlyArray<R>;
  readonly includeHubTasks: boolean;
  readonly localHubRoomId: (task: L) => string | null;
  readonly currentUserId?: string | null | undefined;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  readonly pendingApprovals?: ReadonlyArray<ClubHubTaskApprovalLike> | undefined;
}): { readonly localTasks: ReadonlyArray<L>; readonly hubTasks: ReadonlyArray<R> } {
  const groupTaskRooms =
    input.groupId === null
      ? []
      : input.hubRooms.filter(
          (room) => room.kind === "task" && room.parentRoomId === input.groupId,
        );
  const groupTaskIds = new Set(groupTaskRooms.map((room) => room.id));
  const localTasks =
    input.groupId === null
      ? input.localTasks
      : input.localTasks.filter((task) => {
          const roomId = input.localHubRoomId(task);
          return roomId !== null && groupTaskIds.has(roomId);
        });
  if (!input.includeHubTasks) return { localTasks, hubTasks: [] };
  const coveredRoomIds = new Set(localTasks.flatMap((task) => input.localHubRoomId(task) ?? []));
  if (input.groupId !== null) {
    return {
      localTasks,
      hubTasks: groupTaskRooms.filter((room) => !coveredRoomIds.has(room.id)),
    };
  }
  return {
    localTasks,
    hubTasks: filterPersonalClubHubTasks({
      hubRooms: input.hubRooms,
      currentUserId: input.currentUserId ?? null,
      ownedAgentIds: input.ownedAgentIds,
      pendingApprovals: input.pendingApprovals,
      coveredRoomIds,
    }),
  };
}
