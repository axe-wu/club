import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import type {
  HubAgentApproval,
  HubLocalMessage,
  HubLocalRoomSummary,
  HubPushPreferences,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppState: { currentState: "background", addEventListener: () => ({ remove: () => {} }) },
  Linking: { sendIntent: vi.fn(), openSettings: vi.fn() },
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => null,
  requireNativeModule: vi.fn(),
}));

vi.mock("./clubAccountAuth", () => ({
  configuredClubHubUrl: () => "https://staging.example.test/club",
  ensureClubSessionLoaded: vi.fn(() => Promise.resolve(null)),
  getCurrentClubSession: vi.fn(() => null),
  subscribeClubAccountClear: vi.fn(() => () => {}),
  subscribeClubSession: vi.fn(() => () => {}),
}));

vi.mock("expo-application", () => ({
  applicationId: "dev.club.android",
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { android: { package: "dev.club.android" } } },
}));

vi.mock("expo-notifications", () => ({
  AndroidImportance: { HIGH: 4 },
  scheduleNotificationAsync: vi.fn(() => Promise.resolve("notif-1")),
  setNotificationChannelAsync: vi.fn(() => Promise.resolve(null)),
  getPermissionsAsync: vi.fn(() =>
    Promise.resolve({ granted: true, status: "granted", canAskAgain: true }),
  ),
  requestPermissionsAsync: vi.fn(),
  getDevicePushTokenAsync: vi.fn(),
  addPushTokenListener: vi.fn(() => ({ remove: () => {} })),
  setBadgeCountAsync: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve()),
}));

import {
  buildAndroidHubNotificationPayload,
  buildAndroidThreadTransitionPayloads,
  extractThreadNotificationState,
  shouldDeliverAndroidOnlineNotification,
} from "./clubAndroidOnlineNotifications";
import {
  CLUB_ANDROID_CHANNEL_APPROVALS,
  CLUB_ANDROID_CHANNEL_COMPLETIONS,
  CLUB_ANDROID_CHANNEL_MESSAGES,
} from "./clubPushNotifications";
import { makeHubMessage, makeHubRoom } from "./clubTestFixtures";

const allOn: HubPushPreferences = {
  notifyOnApproval: true,
  notifyOnCompletion: true,
  notifyOnMention: true,
};

function makeRoom(overrides: Partial<HubLocalRoomSummary> = {}): HubLocalRoomSummary {
  return {
    ...makeHubRoom({
      name: "研发群",
      ownerUserId: "user-2",
      lastSeq: 10,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }),
    lastReadSeq: 0,
    unreadCount: 1,
    memberCount: 2,
    members: [],
    lastMessage: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<HubLocalMessage> = {}): HubLocalMessage {
  return {
    ...makeHubMessage({
      id: "msg-1",
      seq: 10,
      senderId: "user-2",
      body: { text: "你好，请看一下进度" },
      createdAt: "2026-12-01T00:00:00.000Z",
    }),
    state: "committed",
    ...overrides,
  };
}

describe("clubAndroidOnlineNotifications", () => {
  it("builds clickable local notification payload for Hub DM and ignores non-@ group chatter", () => {
    const dmPayload = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({ roomId: "dm-1", seq: 42 }),
      room: makeRoom({ id: "dm-1", kind: "dm_human", name: "Alice" }),
      senderName: "Alice",
      taskCardRoom: null,
      taskCardParentTaskKey: null,
    });
    expect(dmPayload).not.toBeNull();
    expect(dmPayload?.kind).toBe("message");
    expect(dmPayload?.channelId).toBe(CLUB_ANDROID_CHANNEL_MESSAGES);
    expect(dmPayload?.deepLink).toBe("/club/rooms/dm-1?focusSeq=42");
    expect(dmPayload?.data).toEqual({
      deepLink: "/club/rooms/dm-1?focusSeq=42",
      roomId: "dm-1",
      focusSeq: 42,
    });

    const plainGroup = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({ roomId: "group-1", mentions: [] }),
      room: makeRoom({ id: "group-1", kind: "group", name: "群聊" }),
      senderName: "Alice",
      taskCardRoom: null,
      taskCardParentTaskKey: null,
    });
    expect(plainGroup).toBeNull();

    const mentionGroup = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({
        roomId: "group-1",
        seq: 11,
        mentions: [{ actorKind: "user", actorId: "me" }],
      }),
      room: makeRoom({ id: "group-1", kind: "group", name: "研发群" }),
      senderName: "Alice",
      taskCardRoom: null,
      taskCardParentTaskKey: null,
    });
    expect(mentionGroup?.kind).toBe("mention");
    expect(mentionGroup?.deepLink).toBe("/club/rooms/group-1?focusSeq=11");

    const colleagueAgentDm = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({
        roomId: "dm-1",
        seq: 43,
        senderKind: "agent",
        senderId: "agent-colleague",
      }),
      room: makeRoom({ id: "dm-1", kind: "dm_human", name: "Alice" }),
      senderName: "Alice's Agent",
      senderOwnerUserId: "user-2",
      taskCardRoom: null,
      taskCardParentTaskKey: null,
    });
    expect(colleagueAgentDm?.kind).toBe("message");
    expect(colleagueAgentDm?.title).toBe("Alice's Agent");

    const ownAgentDm = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({
        roomId: "dm-1",
        seq: 44,
        senderKind: "agent",
        senderId: "agent-mine",
      }),
      room: makeRoom({ id: "dm-1", kind: "dm_human", name: "Alice" }),
      senderName: "My Agent",
      senderOwnerUserId: "me",
      taskCardRoom: null,
      taskCardParentTaskKey: null,
    });
    expect(ownAgentDm).toBeNull();
  });

  it("shares dedupeKey between Hub room-done and task_card recap completion notifications", () => {
    const taskRoom = makeRoom({
      id: "task-room-9",
      kind: "task",
      name: "移动端修复",
      taskStatus: "done",
      taskNumber: 9,
    });
    const fromRoomDone = buildAndroidHubNotificationPayload({
      type: "room-done",
      userId: "me",
      room: taskRoom,
      parentTaskKey: null,
    });
    const fromTaskCard = buildAndroidHubNotificationPayload({
      type: "message",
      userId: "me",
      message: makeMessage({
        msgType: "task_card",
        body: { taskRoomId: "task-room-9", text: "任务已完成" },
        mentions: [{ actorKind: "user", actorId: "me" }],
      }),
      room: makeRoom({ id: "group-1", kind: "group" }),
      senderName: "Agent",
      taskCardRoom: taskRoom,
      taskCardParentTaskKey: null,
    });

    expect(fromRoomDone?.dedupeKey).toBe("room-done:task-room-9:done");
    expect(fromTaskCard?.dedupeKey).toBe("room-done:task-room-9:done");
    expect(fromRoomDone?.channelId).toBe(CLUB_ANDROID_CHANNEL_COMPLETIONS);
    expect(fromRoomDone?.deepLink).toBe("/club/rooms/task-room-9");
  });

  it("builds approval payload only for pending approvals owned by current user", () => {
    const approval: HubAgentApproval = {
      id: "appr-1",
      roomId: "group-1",
      taskRoomId: "task-room-2",
      requestSeq: 5,
      agentId: "agent-1",
      ownerUserId: "me",
      requesterUserId: "colleague",
      status: "pending",
      createdAt: "2026-12-01T00:00:00.000Z",
    } as HubAgentApproval;

    const payload = buildAndroidHubNotificationPayload({
      type: "approval",
      userId: "me",
      approval,
      room: makeRoom({ id: "task-room-2", kind: "task", name: "排查问题" }),
    });
    expect(payload?.kind).toBe("approval");
    expect(payload?.channelId).toBe(CLUB_ANDROID_CHANNEL_APPROVALS);
    expect(payload?.deepLink).toBe("/club/rooms/task-room-2");
  });

  it("emits notifications only on new local thread approval or terminal run transitions", () => {
    const runningThread = {
      environmentId: "env-1",
      id: "thread-1",
      title: "修复通知",
      deletedAt: null,
      archivedAt: null,
      club: { kind: "task", agentId: "agent-1" },
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      source: { pendingRuntimeRequest: null },
      latestRun: { runId: "run-1", status: "running" },
    } as unknown as EnvironmentThreadShell;

    const previous = extractThreadNotificationState(runningThread);
    expect(buildAndroidThreadTransitionPayloads({ previous, thread: runningThread })).toEqual([]);

    const approvalThread = {
      ...runningThread,
      hasPendingApprovals: true,
    } as EnvironmentThreadShell;
    const approvalPayloads = buildAndroidThreadTransitionPayloads({
      previous,
      thread: approvalThread,
    });
    expect(approvalPayloads).toHaveLength(1);
    expect(approvalPayloads[0]?.kind).toBe("approval");
    expect(approvalPayloads[0]?.deepLink).toBe("/threads/env-1/thread-1");

    const confirmThread = {
      ...runningThread,
      hasPendingUserInput: true,
      source: {
        pendingRuntimeRequest: {
          id: "club-confirm:c-1:primary",
          kind: "user_input",
          createdAt: DateTime.makeUnsafe("2026-12-17T11:55:07.000Z"),
          confirmId: "c-1",
          title: "批量验收 10 个任务？",
          runId: "run-1",
        },
      },
    } as unknown as EnvironmentThreadShell;
    const confirmPayloads = buildAndroidThreadTransitionPayloads({
      previous,
      thread: confirmThread,
    });
    expect(confirmPayloads).toHaveLength(1);
    expect(confirmPayloads[0]?.kind).toBe("approval");
    expect(confirmPayloads[0]?.body).toBe("批量验收 10 个任务？");

    // Same-run completion within 30s while confirm card is still pending merges into the confirm alert.
    const afterConfirmState = extractThreadNotificationState(confirmThread, previous);
    const fastCompletedWithPendingConfirm = {
      ...confirmThread,
      latestRun: {
        runId: "run-1",
        status: "completed",
        completedAt: "2026-12-17T11:55:12.000Z",
      },
    } as unknown as EnvironmentThreadShell;
    expect(
      buildAndroidThreadTransitionPayloads({
        previous: afterConfirmState,
        thread: fastCompletedWithPendingConfirm,
      }),
    ).toEqual([]);

    const completedThread = {
      ...runningThread,
      latestRun: { runId: "run-1", status: "completed" },
    } as EnvironmentThreadShell;
    const completedPayloads = buildAndroidThreadTransitionPayloads({
      previous,
      thread: completedThread,
    });
    expect(completedPayloads).toHaveLength(1);
    expect(completedPayloads[0]?.kind).toBe("completed");
    expect(completedPayloads[0]?.channelId).toBe(CLUB_ANDROID_CHANNEL_COMPLETIONS);

    const dmRunning = {
      ...runningThread,
      id: "dm-thread-1",
      title: "NewBot1",
      club: { kind: "dm", agentId: "agent-1" },
    } as unknown as EnvironmentThreadShell;
    const dmCompleted = {
      ...dmRunning,
      latestRun: { runId: "run-2", status: "completed" },
    } as EnvironmentThreadShell;
    const dmPayloads = buildAndroidThreadTransitionPayloads({
      previous: extractThreadNotificationState(dmRunning),
      thread: dmCompleted,
      clubAgents: { "agent-1": { name: "Agent-Sky" } },
    });
    expect(dmPayloads).toHaveLength(1);
    expect(dmPayloads[0]?.kind).toBe("message");
    expect(dmPayloads[0]?.title).toBe("Agent-Sky");
    expect(dmPayloads[0]?.channelId).toBe(CLUB_ANDROID_CHANNEL_MESSAGES);
    expect(dmPayloads[0]?.deepLink).toBe("/threads/env-1/dm-thread-1");
  });

  it("suppresses active foreground notifications for the same open screen and obeys user switches", () => {
    expect(
      shouldDeliverAndroidOnlineNotification({
        kind: "message",
        permissionGranted: true,
        preferences: allOn,
        appState: "active",
        deepLinkOnScreen: "/club/rooms/dm-1",
        targetDeepLink: "/club/rooms/dm-1?focusSeq=9",
      }),
    ).toBe(false);

    expect(
      shouldDeliverAndroidOnlineNotification({
        kind: "message",
        permissionGranted: true,
        preferences: allOn,
        appState: "background",
        deepLinkOnScreen: "/club/rooms/dm-1",
        targetDeepLink: "/club/rooms/dm-1?focusSeq=9",
      }),
    ).toBe(true);

    expect(
      shouldDeliverAndroidOnlineNotification({
        kind: "completed",
        permissionGranted: true,
        preferences: { ...allOn, notifyOnCompletion: false },
        appState: "background",
        deepLinkOnScreen: null,
        targetDeepLink: "/threads/env-1/thread-1",
      }),
    ).toBe(false);
  });
});
