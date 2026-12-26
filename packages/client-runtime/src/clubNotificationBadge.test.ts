import { EnvironmentId, type HubLocalRoomSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  makeClubThreadShell,
  makeHubApproval,
  makeHubRoomSummary,
  type ClubThreadShellOverrides,
} from "./clubHubTestFixtures.ts";
import { computeClubNotificationBadges } from "./clubNotificationBadge.ts";

function makeThread(overrides: Partial<ClubThreadShellOverrides> & { readonly id: string }) {
  return makeClubThreadShell({
    environmentId: EnvironmentId.make("env-1"),
    club: { kind: "dm", agentId: "agent-1" },
    ...overrides,
  });
}

function makeRoom(overrides: Partial<HubLocalRoomSummary>): HubLocalRoomSummary {
  return makeHubRoomSummary({
    lastSeq: 5,
    ownerUserId: "user-1",
    ...overrides,
  });
}

describe("computeClubNotificationBadges", () => {
  it("counts unread inbox conversations once per conversation while keeping task badges strict", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      threads: [
        makeThread({
          id: "dm-unread",
          club: { kind: "dm", agentId: "agent-1" },
          unreadMessageCount: 3,
          latestRunStatus: "running",
        }),
        makeThread({
          id: "club-local-group:active",
          club: { kind: "group", agentId: "agent-1", memberAgentIds: ["agent-1", "agent-2"] },
          unreadMessageCount: 2,
        }),
        makeThread({
          id: "club-local-group:merged",
          club: {
            kind: "group",
            agentId: "agent-1",
            memberAgentIds: ["agent-1", "agent-2"],
            hubRoomId: "group-1",
          },
          unreadMessageCount: 5,
        }),
        makeThread({
          id: "task-streaming",
          club: { kind: "task", agentId: "agent-1" },
          unreadMessageCount: 2,
          latestRunStatus: "running",
        }),
      ],
      hubRooms: [
        makeRoom({ id: "group-1", kind: "group", unreadCount: 12 }),
        makeRoom({ id: "dm-human-1", kind: "dm_human", unreadCount: 4 }),
        makeRoom({ id: "hub-task-open", kind: "task", taskStatus: "open", unreadCount: 5 }),
      ],
      hubPendingApprovals: [],
    });

    expect(result).toEqual({
      inboxBadgeCount: 4, // dm-unread + active local group + group-1 + dm-human-1（已转 Hub 的旧本地群不重复计）
      tasksBadgeCount: 0, // 进行中任务普通未读不计入任务角标
      totalBadgeCount: 4,
    });
  });

  it("counts approvals, mentions, and unread completed tasks without double-counting a room", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      threads: [
        makeThread({
          id: "dm-done",
          club: { kind: "dm", agentId: "agent-1" },
          unreadMessageCount: 1,
          latestRunStatus: "completed",
        }),
        makeThread({
          id: "dm-approval",
          club: { kind: "dm", agentId: "agent-2" },
          unreadMessageCount: 0,
          hasPendingApprovals: true,
        }),
        makeThread({
          id: "task-done",
          club: { kind: "task", agentId: "agent-1" },
          unreadMessageCount: 1,
          latestRunStatus: "completed",
        }),
        makeThread({
          id: "task-approval",
          club: { kind: "task", agentId: "agent-2" },
          unreadMessageCount: 0,
          pendingSubagentRequest: "approval",
        }),
        makeThread({
          id: "task-done-read",
          club: { kind: "task", agentId: "agent-3" },
          unreadMessageCount: 0,
          latestRunStatus: "completed",
        }),
        makeThread({
          id: "task-peer-approval",
          club: { kind: "task", agentId: "agent-1" },
          unreadMessageCount: 0,
          latestRunStatus: "completed",
        }),
        makeThread({
          id: "club-participant:task-peer-approval:kobe",
          club: {
            kind: "participant",
            agentId: "kobe",
            sourceThreadId: "task-peer-approval" as never,
          },
          unreadMessageCount: 0,
          hasPendingApprovals: true,
        }),
      ],
      hubRooms: [
        makeRoom({ id: "group-1", kind: "group", unreadCount: 8 }),
        makeRoom({ id: "group-mentioned", kind: "group", unreadCount: 0 }),
        makeRoom({ id: "hub-task-done", kind: "task", taskStatus: "done", unreadCount: 1 }),
      ],
      hubPendingApprovals: [
        makeHubApproval({
          id: "a-mine",
          roomId: "group-1",
          ownerUserId: "user-1",
          status: "pending",
        }),
        makeHubApproval({
          id: "a-other",
          roomId: "group-1",
          ownerUserId: "user-2",
          status: "pending",
        }),
      ],
      hubRoomIndicators: new Map([
        ["group-mentioned", { hasUnreadMention: true, hasPendingApproval: false }],
      ]),
    });

    expect(result).toEqual({
      inboxBadgeCount: 4, // dm-done + dm-approval + group-1（去重）+ group-mentioned
      tasksBadgeCount: 4, // task-done + task-approval + task-peer-approval + 我发起的 hub-task-done
      totalBadgeCount: 8,
    });
  });

  it("strictly excludes muted-only unread rooms while honoring mentions, approvals, hidden rooms, and hidden threads", () => {
    const hiddenRoom = makeRoom({ id: "group-hidden", kind: "group", lastSeq: 5, unreadCount: 2 });
    expect(
      computeClubNotificationBadges({
        currentUserId: "user-1",
        threads: [],
        hubRooms: [hiddenRoom],
        hubPendingApprovals: [],
        hiddenHubRoomSeqs: { "group-hidden": 5 },
      }),
    ).toEqual({ inboxBadgeCount: 0, tasksBadgeCount: 0, totalBadgeCount: 0 });

    expect(
      computeClubNotificationBadges({
        currentUserId: "user-1",
        threads: [],
        hubRooms: [{ ...hiddenRoom, lastSeq: 6, unreadCount: 3 }],
        hubPendingApprovals: [],
        hiddenHubRoomSeqs: { "group-hidden": 5 },
      }),
    ).toEqual({ inboxBadgeCount: 1, tasksBadgeCount: 0, totalBadgeCount: 1 });

    const count = (room: HubLocalRoomSummary, indicatorMention = false) =>
      computeClubNotificationBadges({
        currentUserId: "user-1",
        threads: [],
        hubRooms: [room],
        hubPendingApprovals: [],
        ...(indicatorMention
          ? {
              hubRoomIndicators: new Map([
                [room.id, { hasUnreadMention: true, hasPendingApproval: false }],
              ]),
            }
          : {}),
      }).inboxBadgeCount;

    const group = makeRoom({ id: "group-prefs", kind: "group", lastSeq: 5, unreadCount: 2 });
    const mutedDm = makeRoom({
      id: "dm-muted",
      kind: "dm_human",
      lastSeq: 5,
      unreadCount: 4,
      muted: true,
    });
    expect(count({ ...group, hidden: true })).toBe(0);
    // 仅有被 Mute 的群聊或私聊有未读时，绝不亮起角标
    expect(count({ ...group, muted: true })).toBe(0);
    expect(count(mutedDm)).toBe(0);
    // 移动端通过 indicator、桌面端通过 room.hasUnreadMention，@ 本人均照常亮起
    expect(count({ ...group, muted: true }, true)).toBe(1);
    expect(count({ ...group, muted: true, hasUnreadMention: true })).toBe(1);

    const hiddenDm = makeThread({
      id: "dm-hidden",
      club: { kind: "dm", agentId: "agent-1" },
      unreadMessageCount: 2,
    });
    const hiddenDmPendingReply = makeThread({
      id: "dm-hidden-reply",
      club: { kind: "dm", agentId: "agent-2" },
      unreadMessageCount: 1,
      hasPendingUserInput: true,
    });
    const hiddenDmWithApproval = makeThread({
      id: "dm-hidden-approval",
      club: { kind: "dm", agentId: "agent-3" },
      unreadMessageCount: 0,
      hasPendingApprovals: true,
    });
    const hiddenCompletedUnreadTask = makeThread({
      id: "task-unfollowed-done",
      club: { kind: "task", agentId: "agent-1" },
      unreadMessageCount: 1,
      latestRunStatus: "completed",
    });
    const hiddenApprovalTask = makeThread({
      id: "task-unfollowed-approval",
      club: { kind: "task", agentId: "agent-2" },
      unreadMessageCount: 0,
      hasPendingApprovals: true,
    });
    expect(
      computeClubNotificationBadges({
        currentUserId: "user-1",
        threads: [
          hiddenDm,
          hiddenDmPendingReply,
          hiddenDmWithApproval,
          hiddenCompletedUnreadTask,
          hiddenApprovalTask,
        ],
        hubRooms: [],
        hubPendingApprovals: [],
        isThreadHidden: () => true,
      }),
    ).toEqual({ inboxBadgeCount: 1, tasksBadgeCount: 1, totalBadgeCount: 2 });
  });

  it("counts initiated completed unread group tasks and open approvals while ignoring bystander/closed tasks", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      threads: [],
      hubRooms: [
        makeRoom({
          id: "task-unrelated",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-2",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          taskStatus: "done",
          unreadCount: 3,
          members: [{ actorKind: "user", actorId: "user-1", name: "我", avatarUrl: null }],
        }),
        makeRoom({
          id: "task-collab-done",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-2",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          memberAgentOwnerUserIds: ["user-1"],
          taskStatus: "done",
          unreadCount: 1,
        }),
        makeRoom({
          id: "task-mine-done-unread",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          taskStatus: "done",
          unreadCount: 2,
        }),
        makeRoom({
          id: "task-mine-done-read",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          taskStatus: "done",
          unreadCount: 0,
        }),
        makeRoom({
          id: "task-mine-closed-unread",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          taskStatus: "closed",
          unreadCount: 2,
        }),
        makeRoom({
          id: "task-collab-chatter",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          taskStatus: "open",
          unreadCount: 4,
        }),
        makeRoom({
          id: "task-approval-done",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          taskStatus: "done",
          unreadCount: 0,
        }),
        makeRoom({
          id: "task-approval-open",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-2",
          assigneeAgentId: "agent-1",
          taskStatus: "open",
          unreadCount: 0,
        }),
      ],
      hubPendingApprovals: [
        makeHubApproval({
          id: "a-task",
          roomId: "group-1",
          taskRoomId: "task-approval-open",
          ownerUserId: "user-1",
          status: "pending",
        }),
        makeHubApproval({
          id: "a-task-done",
          roomId: "task-approval-done",
          ownerUserId: "user-1",
          status: "pending",
        }),
      ],
    });

    expect(result).toEqual({
      inboxBadgeCount: 0,
      tasksBadgeCount: 2,
      totalBadgeCount: 2,
    });
  });

  it("counts covered local settled thread for an initiated completed unread group task and clears once read or disabled", () => {
    const baseInput = {
      currentUserId: "user-1",
      threads: [
        makeThread({
          id: "club-hub:hub-room-1:agent-1",
          club: { kind: "task", agentId: "agent-1", hubRoomId: "hub-room-1" },
          settledOverride: "settled",
          unreadMessageCount: 0,
          latestRunStatus: "completed",
        }),
      ],
      hubRooms: [
        makeRoom({
          id: "hub-room-1",
          kind: "task",
          parentRoomId: "group-1",
          ownerUserId: "user-1",
          assigneeAgentId: "agent-1",
          assigneeOwnerUserId: "user-1",
          taskStatus: "done",
          unreadCount: 1,
        }),
      ],
      hubPendingApprovals: [],
    };

    expect(computeClubNotificationBadges(baseInput)).toEqual({
      inboxBadgeCount: 0,
      tasksBadgeCount: 1,
      totalBadgeCount: 1,
    });

    expect(
      computeClubNotificationBadges({
        ...baseInput,
        hubRooms: [{ ...baseInput.hubRooms[0]!, unreadCount: 0 }],
      }),
    ).toEqual({
      inboxBadgeCount: 0,
      tasksBadgeCount: 0,
      totalBadgeCount: 0,
    });

    expect(
      computeClubNotificationBadges({
        ...baseInput,
        notifyOnCompletion: false,
      }),
    ).toEqual({
      inboxBadgeCount: 0,
      tasksBadgeCount: 0,
      totalBadgeCount: 0,
    });
  });

  it("includes local runtime pending approvals on club room threads for groups and collaborating tasks", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      ownedAgentIds: new Set(["agent-1"]),
      threads: [
        makeThread({
          id: "club-hub:group-muted:agent-1",
          club: { kind: "room", agentId: "agent-1", hubRoomId: "group-muted" },
          hasPendingApprovals: true,
        }),
        makeThread({
          id: "club-hub:group-both:agent-1",
          club: { kind: "room", agentId: "agent-1", hubRoomId: "group-both" },
          hasPendingApprovals: true,
        }),
        makeThread({
          id: "club-hub:task-collab:agent-1",
          club: { kind: "room", agentId: "agent-1", hubRoomId: "task-collab" },
          hasPendingApprovals: true,
        }),
      ],
      hubRooms: [
        makeRoom({ id: "group-muted", kind: "group", muted: true, unreadCount: 0 }),
        makeRoom({ id: "group-both", kind: "group", unreadCount: 0 }),
        makeRoom({
          id: "task-collab",
          kind: "task",
          parentRoomId: "group-both",
          ownerUserId: "user-2",
          assigneeAgentId: "agent-2",
          assigneeOwnerUserId: "user-2",
          taskStatus: "open",
          unreadCount: 0,
        }),
      ],
      hubPendingApprovals: [
        makeHubApproval({
          id: "a-both",
          roomId: "group-both",
          ownerUserId: "user-1",
          status: "pending",
        }),
      ],
    });

    expect(result).toEqual({
      inboxBadgeCount: 2,
      tasksBadgeCount: 1,
      totalBadgeCount: 3,
    });
  });

  it("counts group invite approval once on the group room and direct_dm approval on the owner's agent DM", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      threads: [
        makeThread({
          id: "dm-agent-1",
          club: { kind: "dm", agentId: "agent-1" },
          unreadMessageCount: 0,
        }),
        makeThread({
          id: "dm-agent-2",
          club: { kind: "dm", agentId: "agent-2" },
          unreadMessageCount: 0,
        }),
      ],
      hubRooms: [makeRoom({ id: "group-invite", kind: "group", unreadCount: 0 })],
      hubPendingApprovals: [
        makeHubApproval({
          id: "a-invite",
          roomId: "group-invite",
          agentId: "agent-1",
          ownerUserId: "user-1",
          kind: "invite",
          status: "pending",
        }),
        makeHubApproval({
          id: "a-direct-dm",
          roomId: "dm-agent-room-99",
          agentId: "agent-2",
          ownerUserId: "user-1",
          kind: "direct_dm",
          status: "pending",
        }),
      ],
    });

    expect(result).toEqual({
      inboxBadgeCount: 2,
      tasksBadgeCount: 0,
      totalBadgeCount: 2,
    });
  });

  it("rolls up a group task's local runtime approval to its parent group and ignores non-owned environments", () => {
    const result = computeClubNotificationBadges({
      currentUserId: "user-1",
      threads: [
        makeThread({
          id: "club-hub:task-21:agent-1",
          club: { kind: "task", agentId: "agent-1", hubRoomId: "task-21" },
          hasPendingApprovals: true,
        }),
      ],
      hubRooms: [
        makeRoom({ id: "group-1", kind: "group", unreadCount: 0 }),
        makeRoom({ id: "task-21", kind: "task", parentRoomId: "group-1", unreadCount: 0 }),
      ],
      hubPendingApprovals: [],
    });

    expect(result).toEqual({
      inboxBadgeCount: 1,
      tasksBadgeCount: 1,
      totalBadgeCount: 2,
    });

    const nonOwnedResult = computeClubNotificationBadges({
      currentUserId: "user-1",
      ownedEnvironmentIds: new Set(["env-owned"]),
      ownedAgentIds: new Set(["agent-1"]),
      threads: [
        makeThread({
          id: "club-hub:task-21:agent-1",
          environmentId: EnvironmentId.make("env-readonly"),
          club: { kind: "task", agentId: "agent-1", hubRoomId: "task-21" },
          hasPendingApprovals: true,
        }),
      ],
      hubRooms: [
        makeRoom({ id: "group-1", kind: "group", unreadCount: 0 }),
        makeRoom({ id: "task-21", kind: "task", parentRoomId: "group-1", unreadCount: 0 }),
      ],
      hubPendingApprovals: [],
    });
    expect(nonOwnedResult).toEqual({
      inboxBadgeCount: 0,
      tasksBadgeCount: 0,
      totalBadgeCount: 0,
    });
  });
});
