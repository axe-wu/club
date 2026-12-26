import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  dispatchClubNotificationNavigation,
  isClubRoomVisibleOnScreen,
  isClubThreadVisibleOnScreen,
  registerClubNotificationNavigator,
  resetClubNotificationBridgeForTest,
  resolveClubHubNotificationAction,
  resolveClubThreadNotificationAction,
} from "./clubNotificationNavigation";

const envId = EnvironmentId.make("env-1");
const dmId = ThreadId.make("dm-1");
const taskId = ThreadId.make("task-1");
const roomThreadId = ThreadId.make("club-hub:group-1:agent-1");

afterEach(() => {
  resetClubNotificationBridgeForTest();
});

describe("resolveClubThreadNotificationAction", () => {
  it("将本地任务通知路由到任务工作区并匹配对应分段", () => {
    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: taskId,
        club: { kind: "task", agentId: "agent-1", sourceThreadId: dmId },
        taskSegment: "following",
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, taskId),
      segment: "following",
    });

    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: taskId,
        club: { kind: "task", agentId: "agent-1", sourceThreadId: dmId },
        taskSegment: "completed",
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, taskId),
      segment: "completed",
    });

    const participantId = ThreadId.make("club-participant:task-1:kobe");
    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: participantId,
        club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
        taskSegment: "following",
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, taskId),
      segment: "following",
    });

    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: participantId,
        forceLocalThread: true,
        club: { kind: "participant", agentId: "kobe", sourceThreadId: taskId },
        taskSegment: "following",
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, participantId),
      segment: "following",
    });
  });

  it("将 DM 通知路由到私聊，将群聊线程运行时审批直达本地线程", () => {
    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: dmId,
        club: { kind: "dm", agentId: "agent-1" },
      }),
    ).toEqual({
      kind: "open-dm",
      threadRef: scopeThreadRef(envId, dmId),
    });

    const localGroupId = ThreadId.make("club-local-group:g1");
    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: localGroupId,
        club: { kind: "group", agentId: "kobe", memberAgentIds: ["kobe", "achan"] },
      }),
    ).toEqual({
      kind: "open-dm",
      threadRef: scopeThreadRef(envId, localGroupId),
    });
    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: ThreadId.make("club-participant:club-local-group%3Ag1:achan"),
        club: { kind: "participant", agentId: "achan", sourceThreadId: localGroupId },
        parentClub: { kind: "group", agentId: "kobe", memberAgentIds: ["kobe", "achan"] },
      }),
    ).toEqual({
      kind: "open-dm",
      threadRef: scopeThreadRef(envId, localGroupId),
    });

    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: roomThreadId,
        forceLocalThread: true,
        club: { kind: "room", agentId: "agent-1", hubRoomId: "group-1" },
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, roomThreadId),
      segment: "following",
    });

    expect(
      resolveClubThreadNotificationAction({
        environmentId: envId,
        threadId: roomThreadId,
        club: { kind: "room", agentId: "agent-1", hubRoomId: "group-1" },
      }),
    ).toEqual({
      kind: "open-group",
      roomId: "group-1",
    });
  });
});

describe("resolveClubHubNotificationAction", () => {
  it("将群聊路由到房间并携带 focusSeq，群任务优先本机主线程否则打开 Hub 群任务详情", () => {
    expect(
      resolveClubHubNotificationAction({
        roomId: "group-1",
        room: {
          id: "group-1",
          kind: "group",
          taskStatus: null,
          assigneeAgentId: null,
          ownerUserId: "user-1",
        },
        focusSeq: 42,
        localThreads: [],
        viewerUserId: "user-1",
      }),
    ).toEqual({
      kind: "open-group",
      roomId: "group-1",
      focusSeq: 42,
    });

    const localPrimary = {
      environmentId: envId,
      id: taskId,
      deletedAt: null,
      club: { kind: "task" as const, agentId: "agent-1", hubRoomId: "task-room-1" },
    };
    expect(
      resolveClubHubNotificationAction({
        roomId: "task-room-1",
        room: {
          id: "task-room-1",
          kind: "task",
          taskStatus: "done",
          assigneeAgentId: "agent-1",
          ownerUserId: "user-1",
        },
        localThreads: [localPrimary],
        viewerUserId: "user-1",
      }),
    ).toEqual({
      kind: "open-task",
      threadRef: scopeThreadRef(envId, taskId),
      segment: "completed",
    });

    expect(
      resolveClubHubNotificationAction({
        roomId: "task-room-1",
        room: {
          id: "task-room-1",
          kind: "task",
          taskStatus: "open",
          assigneeAgentId: "agent-2",
          ownerUserId: "user-2",
        },
        localThreads: [],
        viewerUserId: "user-1",
      }),
    ).toEqual({
      kind: "open-hub-task",
      roomId: "task-room-1",
      segment: "following",
    });
  });
});

describe("Club visible surface & pending dispatch", () => {
  it("按 Club 当前真实可见面板判断是否抑制通知", () => {
    const taskKey = `${envId}:${taskId}`;
    // 路由停在 dm-1，但实际处于任务页看 task-1：dm-1 不算可见，task-1 才算可见
    const surface = {
      navigationMode: "tasks" as const,
      activeGroupId: null,
      selectedTaskKey: taskKey,
      selectedHubTaskId: null,
      taskOpen: false,
    };
    expect(
      isClubThreadVisibleOnScreen({
        surface,
        routeParams: { environmentId: envId, threadId: dmId },
        environmentId: envId,
        threadId: dmId,
      }),
    ).toBe(false);
    expect(
      isClubThreadVisibleOnScreen({
        surface,
        routeParams: { environmentId: envId, threadId: dmId },
        environmentId: envId,
        threadId: taskId,
      }),
    ).toBe(true);
    expect(
      isClubRoomVisibleOnScreen(
        {
          navigationMode: "messages",
          activeGroupId: "group-1",
          selectedTaskKey: null,
          selectedHubTaskId: null,
          taskOpen: false,
        },
        "group-1",
      ),
    ).toBe(true);
  });

  it("在 Club 工作区挂载前先排队挂起 Hub 通知跳转，挂载后立即执行", () => {
    dispatchClubNotificationNavigation({ kind: "hub-room", roomId: "group-9", focusSeq: 7 });
    const handler = vi.fn();
    const dispose = registerClubNotificationNavigator(handler);
    expect(handler).toHaveBeenCalledWith({ kind: "hub-room", roomId: "group-9", focusSeq: 7 });
    dispose();
  });
});
