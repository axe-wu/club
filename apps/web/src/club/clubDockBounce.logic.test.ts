import { DEFAULT_CLUB_PUSH_PREFERENCES as allOn } from "@t3tools/client-runtime/club-push-preferences";
import { describe, expect, it } from "vite-plus/test";

import {
  createRecentKeys,
  hubApprovalBounceKind,
  hubMessageBounceKind,
  hubRoomCompletedBounceKind,
  hubTaskCardCompletionRoomId,
  hubTaskCompletionKey,
  shouldBounceDock,
  shouldShowHubDesktopNotification,
  shouldShowHubInAppToast,
  threadNotificationBounceKind,
} from "./clubDockBounce.logic";

const me = "user-me";
const message = (
  overrides: Partial<Parameters<typeof hubMessageBounceKind>[0]> = {},
): Parameters<typeof hubMessageBounceKind>[0] => ({
  state: "committed",
  senderKind: "user",
  senderId: "user-other",
  mentions: [],
  ...overrides,
});

describe("club dock bounce", () => {
  it("bounces for the Hub messages the phone is pushed", () => {
    expect(hubMessageBounceKind(message(), "dm_human", me)).toBe("message");
    expect(hubMessageBounceKind(message(), "dm_human", me, { muted: true })).toBeNull();
    expect(
      hubMessageBounceKind(
        message({ mentions: [{ actorKind: "user", actorId: me }] }),
        "dm_human",
        me,
        { muted: true },
      ),
    ).toBe("message");
    expect(
      hubMessageBounceKind(message({ senderKind: "agent", senderId: "agent-1" }), "dm_agent", me),
    ).toBe("message");
    expect(
      hubMessageBounceKind(message({ senderKind: "agent", senderId: "agent-1" }), "dm_agent", me, {
        muted: true,
      }),
    ).toBeNull();
    expect(hubMessageBounceKind(message({ senderId: me }), "dm_human", me)).toBeNull();
    expect(
      hubMessageBounceKind(
        message({ senderKind: "agent", senderId: "agent-colleague" }),
        "dm_human",
        me,
        { senderOwnerUserId: "user-other" },
      ),
    ).toBe("message");
    expect(
      hubMessageBounceKind(
        message({ senderKind: "agent", senderId: "agent-mine" }),
        "dm_human",
        me,
        { senderOwnerUserId: me },
      ),
    ).toBeNull();
    expect(
      hubMessageBounceKind(
        message({ senderKind: "agent", senderId: "agent-mine" }),
        "dm_agent",
        me,
        { senderOwnerUserId: me },
      ),
    ).toBeNull();
    expect(hubMessageBounceKind(message({ state: "pending" }), "dm_human", me)).toBeNull();
    expect(hubMessageBounceKind(message({ senderKind: "system" }), "dm_human", me)).toBeNull();
    expect(hubMessageBounceKind(message(), "group", me)).toBeNull();
    const mentioned = message({
      senderKind: "agent",
      senderId: "agent-1",
      mentions: [{ actorKind: "user", actorId: me }],
    });
    expect(hubMessageBounceKind(mentioned, "group", me)).toBe("mention");
    expect(hubMessageBounceKind(mentioned, "task", me)).toBe("mention");
    expect(
      hubMessageBounceKind(
        message({ senderId: me, mentions: [{ actorKind: "user", actorId: me }] }),
        "group",
        me,
      ),
    ).toBeNull();
    expect(
      hubMessageBounceKind(
        message({ mentions: [{ actorKind: "agent", actorId: me }] }),
        "group",
        me,
      ),
    ).toBeNull();
    expect(hubMessageBounceKind(mentioned, undefined, me)).toBeNull();
  });

  it("bounces for pending approvals someone else asks of me", () => {
    const approval = { status: "pending", ownerUserId: me, requesterUserId: "user-other" } as const;
    expect(hubApprovalBounceKind(approval, me)).toBe("approval");
    expect(hubApprovalBounceKind({ ...approval, status: "approved" }, me)).toBeNull();
    expect(hubApprovalBounceKind({ ...approval, ownerUserId: "user-other" }, me)).toBeNull();
    expect(hubApprovalBounceKind({ ...approval, requesterUserId: me }, me)).toBeNull();
  });

  it("maps local thread alerts like the push relay", () => {
    const dm = { kind: "dm" } as const;
    const localGroup = {
      kind: "group",
      agentId: "kobe",
      memberAgentIds: ["kobe", "achan"],
    } as const;
    const task = { kind: "task" } as const;
    const room = { kind: "room", agentId: "a", hubRoomId: "r" } as const;
    const participant = {
      kind: "participant",
      agentId: "kobe",
      sourceThreadId: "task-1" as never,
    } as const;
    expect(threadNotificationBounceKind(dm, "completion", "ready")).toBe("message");
    expect(threadNotificationBounceKind(localGroup, "completion", "ready")).toBe("message");
    expect(threadNotificationBounceKind(localGroup, "input", "approval")).toBe("approval");
    expect(threadNotificationBounceKind(task, "completion", "ready")).toBe("completed");
    expect(threadNotificationBounceKind(dm, "input", "failed")).toBe("completed");
    expect(threadNotificationBounceKind(task, "input", "interrupted")).toBe("completed");
    expect(threadNotificationBounceKind(task, "input", "approval")).toBe("approval");
    expect(threadNotificationBounceKind(dm, "input", "input")).toBe("approval");
    expect(threadNotificationBounceKind(room, "input", "approval")).toBe("approval");
    expect(threadNotificationBounceKind(room, "completion", "ready")).toBeNull();
    expect(threadNotificationBounceKind(participant, "input", "approval")).toBe("approval");
    expect(threadNotificationBounceKind(participant, "input", "input")).toBe("approval");
    expect(threadNotificationBounceKind(participant, "input", "auth_refresh")).toBe("approval");
    expect(threadNotificationBounceKind(task, "input", "auth_refresh")).toBe("approval");
    expect(threadNotificationBounceKind(room, "input", "auth_refresh")).toBe("approval");
    expect(threadNotificationBounceKind(participant, "completion", "ready")).toBeNull();
    expect(threadNotificationBounceKind(undefined, "completion", "ready")).toBeNull();
    expect(
      threadNotificationBounceKind(
        { kind: "watch", agentId: "a", scheduledTaskId: "s" as never },
        "completion",
        "ready",
      ),
    ).toBeNull();
  });

  it("honors account switches, toggles, focus, and zoom-mute across dock/desktop/toast gates", () => {
    const dockBase = {
      kind: "message" as "message" | "completed" | "approval" | null,
      dockBounceEnabled: true,
      windowFocused: false,
      preferences: allOn,
    };
    expect(shouldBounceDock(dockBase)).toBe(true);
    expect(
      shouldBounceDock({
        ...dockBase,
        kind: "completed",
        preferences: { ...allOn, notifyOnMention: false },
      }),
    ).toBe(true);
    for (const denied of [
      { kind: null },
      { windowFocused: true },
      { dockBounceEnabled: false },
      { zoomMuted: true },
      { preferences: { ...allOn, notifyOnMention: false } },
      { kind: "approval" as const, preferences: { ...allOn, notifyOnApproval: false } },
    ]) {
      expect(shouldBounceDock({ ...dockBase, ...denied })).toBe(false);
    }

    const desktopBase = {
      kind: "mention" as const,
      desktopNotificationsEnabled: true,
      windowVisibleAndFocused: false,
      preferences: allOn,
    };
    expect(shouldShowHubDesktopNotification(desktopBase)).toBe(true);
    for (const denied of [
      { windowVisibleAndFocused: true },
      { desktopNotificationsEnabled: false },
      { zoomMuted: true },
      { preferences: { ...allOn, notifyOnMention: false } },
    ]) {
      expect(shouldShowHubDesktopNotification({ ...desktopBase, ...denied })).toBe(false);
    }

    const toastBase = {
      kind: "message" as const,
      inAppNotificationsEnabled: true,
      windowVisibleAndFocused: true,
      roomVisibleOnScreen: false,
      preferences: allOn,
    };
    expect(shouldShowHubInAppToast(toastBase)).toBe(true);
    for (const denied of [
      { zoomMuted: true },
      { roomVisibleOnScreen: true },
      { windowVisibleAndFocused: false },
      { inAppNotificationsEnabled: false },
      { preferences: { ...allOn, notifyOnMention: false } },
    ]) {
      expect(shouldShowHubInAppToast({ ...toastBase, ...denied })).toBe(false);
    }
  });

  it("deduplicates recent event keys and unifies group task completion alerts between room done and recap card", () => {
    const keys = createRecentKeys(2);
    expect(keys.add("a")).toBe(true);
    expect(keys.add("a")).toBe(false);
    keys.add("b");
    keys.add("c");
    expect(keys.add("a")).toBe(true);

    expect(hubRoomCompletedBounceKind("open", { kind: "task", taskStatus: "done" })).toBe(
      "completed",
    );
    expect(hubRoomCompletedBounceKind("done", { kind: "task", taskStatus: "done" })).toBeNull();
    expect(hubRoomCompletedBounceKind(undefined, { kind: "task", taskStatus: "done" })).toBeNull();
    expect(hubRoomCompletedBounceKind("open", { kind: "group", taskStatus: "done" })).toBeNull();

    const card = {
      state: "committed",
      senderKind: "agent",
      senderId: "agent-1",
      msgType: "task_card",
      mentions: [{ actorKind: "user", actorId: me }],
      body: { text: "done", taskRoomId: "task-1" },
    } as const;
    expect(hubTaskCardCompletionRoomId(card, me)).toBe("task-1");
    expect(hubTaskCardCompletionRoomId({ ...card, mentions: [] }, me)).toBeNull();
    expect(hubTaskCardCompletionRoomId({ ...card, msgType: "text" }, me)).toBeNull();
    expect(
      hubTaskCardCompletionRoomId({ ...card, senderKind: "user", senderId: me }, me),
    ).toBeNull();

    const taskKeys = createRecentKeys(10);
    expect(taskKeys.add(hubTaskCompletionKey("task-1"))).toBe(true);
    expect(taskKeys.add(hubTaskCompletionKey(hubTaskCardCompletionRoomId(card, me)!))).toBe(false);
  });
});
