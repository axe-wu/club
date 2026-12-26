// @effect-diagnostics nodeBuiltinImport:off -- 迁移测试需要临时 SQLite 文件。
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { HubRoom } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { openClubLocalSyncStore } from "./ClubLocalSyncStore.ts";

describe("ClubLocalSyncStore", () => {
  it("discards only failed sends and removes them from the outbox", () => {
    const store = openClubLocalSyncStore(":memory:", "user-me");
    try {
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [
          {
            id: "room-1",
            kind: "group",
            visibility: "private",
            name: "群",
            description: null,
            parentRoomId: null,
            sourceSeq: null,
            ownerUserId: "user-me",
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 0,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        ],
        members: [],
        messages: [],
        reactions: [],
        approvals: [],
      });
      const input = {
        roomId: "room-1",
        clientMsgId: "c-1",
        msgType: "text" as const,
        body: { text: "发不出去" },
      };
      store.enqueueMessage(input);
      expect(() => store.discardMessage("room-1", "c-1")).toThrow(
        "Couldn't find the failed message to delete",
      );
      store.failMessage("room-1", "c-1", "没有权限");
      store.discardMessage("room-1", "c-1");
      expect(store.listOutbox(0, 10)).toEqual([]);
      expect(() => store.retryMessage("room-1", "c-1")).toThrow(
        "Couldn't find the message to resend",
      );
    } finally {
      store.close();
    }
  });

  it("keeps memberAgentOwnerUserIds on task summaries even when >= 9 users push agents out of member previews", () => {
    const store = openClubLocalSyncStore(":memory:", "user-me");
    try {
      const users = [
        {
          id: "user-me",
          name: "我",
          account: "me",
          avatarUrl: null,
          createdAt: "2026-11-27T00:00:00.000Z",
        },
        {
          id: "user-other",
          name: "他人",
          account: "other",
          avatarUrl: null,
          createdAt: "2026-11-27T00:00:00.000Z",
        },
        ...Array.from({ length: 8 }, (_, index) => ({
          id: `user-${index + 1}`,
          name: `成员${index + 1}`,
          account: `u${index + 1}`,
          avatarUrl: null,
          createdAt: "2026-11-27T00:00:00.000Z",
        })),
      ];
      const agents = [
        {
          id: "agent-primary",
          ownerUserId: "user-other",
          nodeId: "node-1",
          name: "主责助手",
          description: "",
          avatarUrl: null,
          mentionable: true,
          status: "online" as const,
          updatedAt: "2026-11-27T00:00:00.000Z",
        },
        {
          id: "agent-collab",
          ownerUserId: "user-me",
          nodeId: "node-2",
          name: "协办助手",
          description: "",
          avatarUrl: null,
          mentionable: true,
          status: "online" as const,
          updatedAt: "2026-11-27T00:00:00.000Z",
        },
      ];

      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users, agents },
        rooms: [
          {
            id: "group-1",
            kind: "group",
            visibility: "private",
            name: "大群",
            description: null,
            parentRoomId: null,
            sourceSeq: null,
            ownerUserId: "user-other",
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 1,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
          {
            id: "task-14",
            kind: "task",
            visibility: "private",
            name: "群任务",
            description: null,
            parentRoomId: "group-1",
            sourceSeq: 1,
            ownerUserId: "user-other",
            assigneeAgentId: "agent-primary",
            taskNumber: 14,
            taskStatus: "open",
            lastSeq: 1,
            createdAt: "2026-11-27T00:01:00.000Z",
            updatedAt: "2026-11-27T00:01:00.000Z",
          },
        ],
        members: [
          ...users.map((user) => ({
            roomId: "task-14",
            actorKind: "user" as const,
            actorId: user.id,
            lastReadSeq: 0,
            joinedAt: "2026-11-27T00:01:00.000Z",
          })),
          ...agents.map((agent) => ({
            roomId: "task-14",
            actorKind: "agent" as const,
            actorId: agent.id,
            lastReadSeq: 0,
            joinedAt: "2026-11-27T00:01:00.000Z",
          })),
          {
            roomId: "group-1",
            actorKind: "agent",
            actorId: "agent-primary",
            lastReadSeq: 0,
            joinedAt: "2026-11-27T00:00:00.000Z",
          },
        ],
        messages: [],
        reactions: [],
        approvals: [],
      });

      const summaries = store.listRoomSummaries();
      const groupSummary = summaries.find((room) => room.id === "group-1");
      const taskSummary = summaries.find((room) => room.id === "task-14");
      expect(groupSummary?.memberAgentOwnerUserIds).toEqual(["user-other"]);
      // 任务房摘要优先保留发起人与执行/协同 Agent（附带 Agent Owner 名称），不被大量父群用户挤出。
      expect(taskSummary?.members.slice(0, 3)).toEqual([
        {
          actorKind: "user",
          actorId: "user-other",
          name: "他人",
          avatarUrl: null,
          ownerName: null,
        },
        {
          actorKind: "agent",
          actorId: "agent-primary",
          name: "主责助手",
          avatarUrl: null,
          ownerName: "他人",
        },
        {
          actorKind: "agent",
          actorId: "agent-collab",
          name: "协办助手",
          avatarUrl: null,
          ownerName: "我",
        },
      ]);
      expect(taskSummary?.assigneeOwnerUserId).toBe("user-other");
      expect(taskSummary?.memberAgentOwnerUserIds).toEqual(["user-me", "user-other"]);

      expect(store.isOwnedAgent("agent-collab")).toBe(true);
      expect(store.isOwnedAgent("agent-primary")).toBe(false);
      expect(store.isOwnedAgent("missing-agent")).toBeNull();

      expect(store.listJoinedGroupRooms("大 群")).toEqual([
        expect.objectContaining({ id: "group-1", name: "大群" }),
      ]);
      expect(store.listLocalUsers("他人")).toEqual([
        expect.objectContaining({ id: "user-other", name: "他人", account: "other" }),
      ]);

      const initialGroupCount = groupSummary?.memberCount ?? 0;
      store.removeRoomMember("group-1", "agent", "agent-primary");
      expect(store.listRoomSummaries().find((room) => room.id === "group-1")?.memberCount).toBe(
        Math.max(0, initialGroupCount - 1),
      );

      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "2026-11-27T00:02:00.000Z",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [],
        members: [],
        removedMembers: [{ roomId: "task-14", actorKind: "agent", actorId: "agent-collab" }],
        messages: [],
        reactions: [],
        approvals: [],
      });
      expect(
        store
          .getRoomSnapshot({ roomId: "task-14" })
          ?.members.some((m) => m.actorId === "agent-collab"),
      ).toBe(false);

      const removedIds = store.removeRoom("group-1");
      expect(removedIds).toEqual(["group-1"]);
      // 父群离开只移父群，保留仍具直属席位的子任务；子任务失权时由 Hub 单独下发 room.left / removedRoomIds。
      expect(store.listRoomSummaries().map((room) => room.id)).toEqual(["task-14"]);

      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "2026-11-27T00:03:00.000Z",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [],
        members: [],
        removedRoomIds: ["task-14"],
        messages: [],
        reactions: [],
        approvals: [],
      });
      expect(store.listRoomSummaries()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("deletes local_room_prefs when a room is removed or reported in removedRoomIds", () => {
    const store = openClubLocalSyncStore(":memory:", "user-me");
    try {
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [
          {
            id: "room-pref-1",
            kind: "group",
            visibility: "private",
            name: "偏好群1",
            description: null,
            parentRoomId: null,
            sourceSeq: null,
            ownerUserId: "user-me",
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 0,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
          {
            id: "room-pref-2",
            kind: "group",
            visibility: "private",
            name: "偏好群2",
            description: null,
            parentRoomId: null,
            sourceSeq: null,
            ownerUserId: "user-me",
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 0,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        ],
        members: [],
        messages: [],
        reactions: [],
        approvals: [],
        roomPrefs: [
          { roomId: "room-pref-1", muted: true, hidden: true },
          { roomId: "room-pref-2", muted: true, hidden: false },
        ],
      });
      expect(store.listRoomSummaries().find((r) => r.id === "room-pref-1")?.muted).toBe(true);

      store.removeRoom("room-pref-1");
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "2:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [
          {
            id: "room-pref-1",
            kind: "group",
            visibility: "private",
            name: "重新加入群1",
            description: null,
            parentRoomId: null,
            sourceSeq: null,
            ownerUserId: "user-me",
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 0,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        ],
        members: [],
        removedRoomIds: ["room-pref-2"],
        messages: [],
        reactions: [],
        approvals: [],
      });
      const rejoined = store.listRoomSummaries().find((r) => r.id === "room-pref-1");
      expect(rejoined?.muted).toBeFalsy();
      expect(rejoined?.hidden).toBeFalsy();
    } finally {
      store.close();
    }
  });
  it("completes inherited task members from the parent group, omits caught-up closed tasks and skips identical messages", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-sync-store-"));
    const filename = NodePath.join(directory, "cache.sqlite");
    const room = (id: string, overrides: Partial<HubRoom>): HubRoom => ({
      id,
      kind: "group",
      visibility: "private",
      name: id,
      description: null,
      parentRoomId: null,
      sourceSeq: null,
      ownerUserId: "user-me",
      assigneeAgentId: null,
      taskNumber: null,
      taskStatus: null,
      lastSeq: 1,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
      ...overrides,
    });
    const member = (roomId: string, actorId: string) => ({
      roomId,
      actorKind: "user" as const,
      actorId,
      lastReadSeq: 0,
      joinedAt: "2026-11-27T00:00:00.000Z",
    });
    const message = (roomId: string) => ({
      id: `${roomId}-1`,
      roomId,
      seq: 1,
      clientMsgId: null,
      senderKind: "user" as const,
      senderId: "user-peer",
      msgType: "text" as const,
      body: { text: "hi" },
      replyToSeq: null,
      mentions: [],
      createdAt: "2026-11-27T00:00:01.000Z",
    });
    try {
      let store = openClubLocalSyncStore(filename, "user-me");
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [
          room("group", {}),
          room("task-open", { kind: "task", parentRoomId: "group", taskStatus: "open" }),
          room("task-done", { kind: "task", parentRoomId: "group", taskStatus: "done" }),
        ],
        // 旧协议：任务房里存着从父群继承的成员行。
        members: [
          member("group", "user-me"),
          member("group", "user-peer"),
          member("task-done", "user-me"),
          member("task-done", "user-peer"),
          member("task-open", "user-me"),
        ],
        messages: [message("group"), message("task-open"), message("task-done")],
        reactions: [],
        approvals: [],
      });
      store.close();
      const raw = new NodeSqlite.DatabaseSync(filename);
      raw.exec("PRAGMA user_version = 4");
      raw.close();

      store = openClubLocalSyncStore(filename, "user-me");
      const check = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      expect(
        check
          .prepare("SELECT actor_id FROM local_room_members WHERE room_id = 'task-done'")
          .all()
          .map((row) => row.actor_id),
      ).toEqual(["user-me"]);
      check.close();
      for (const id of ["task-done", "task-open"]) {
        const summary = store.listRoomSummaries([id])[0]!;
        expect(summary.memberCount).toBe(2);
        expect(summary.members.map((item) => item.actorId)).toEqual(["user-me", "user-peer"]);
        expect(summary.unreadCount).toBe(1);
        expect(store.getRoomSnapshot({ roomId: id })?.members.map((item) => item.actorId)).toEqual([
          "user-me",
          "user-peer",
        ]);
      }

      const hello = store.getSyncHello();
      expect(hello.roomCursors).toEqual({ group: 1, "task-open": 1 });
      expect([...hello.omitted]).toEqual(["task-done"]);
      expect(store.childTaskRoomIds(["group"]).toSorted()).toEqual(["task-done", "task-open"]);

      expect(store.applyIncomingMessageIfChanged(message("group"))).toBeNull();
      expect(
        store.applyIncomingMessageIfChanged({ ...message("group"), body: { text: "edited" } }),
      ).toMatchObject({ state: "committed", body: { text: "edited" } });
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "2:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [room("group", { lastSeq: 4 })],
        members: [{ ...member("group", "user-me"), visibleFromSeq: 5, lastReadSeq: 4 }],
        messages: [],
        reactions: [],
        approvals: [],
      });
      expect(store.getRoomSnapshot({ roomId: "group" })).toMatchObject({
        messages: [],
        hasMore: false,
      });
      store.applyRoomDirectory({
        joined: true,
        room: room("group", { lastSeq: 4 }),
        members: [{ ...member("group", "user-me"), actor: null }],
      });
      expect(store.getSyncHello().roomCursors.group).toBe(4);
      expect(store.applyIncomingMessageIfChanged(message("group"))).toBeNull();
      store.applyIncomingMessage({ ...message("group"), id: "after", seq: 5 });
      expect(store.readRoomMessages("group", 6)).toMatchObject({
        messages: [{ seq: 5 }],
        hasMore: false,
      });
      store.close();
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("includes non-member cross-owner agent actors in dm_human room snapshots and live message events", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-dm-agent-actor-"));
    try {
      const store = openClubLocalSyncStore(NodePath.join(directory, "hub.sqlite"), "user-me");
      const now = "2026-12-08T09:54:00.000Z";
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        rooms: [
          {
            id: "dm-1",
            kind: "dm_human",
            visibility: "private",
            name: null,
            description: "",
            ownerUserId: "user-peer",
            parentRoomId: null,
            sourceSeq: null,
            assigneeAgentId: null,
            taskNumber: null,
            taskStatus: null,
            lastSeq: 1,
            createdAt: now,
            updatedAt: now,
          },
        ],
        members: [
          { roomId: "dm-1", actorKind: "user", actorId: "user-me", lastReadSeq: 0, joinedAt: now },
          {
            roomId: "dm-1",
            actorKind: "user",
            actorId: "user-peer",
            lastReadSeq: 0,
            joinedAt: now,
          },
        ],
        actors: {
          users: [
            { id: "user-me", name: "吴桐", account: "wutong", avatarUrl: null, createdAt: now },
            {
              id: "user-peer",
              name: "杜小宇",
              account: "duchunyu",
              avatarUrl: null,
              createdAt: now,
            },
          ],
          agents: [],
        },
        messages: [],
        reactions: [],
        approvals: [],
      });

      const incoming = {
        id: "msg-agent-1",
        roomId: "dm-1",
        seq: 2,
        clientMsgId: "agent-dm-1",
        senderKind: "agent" as const,
        senderId: "f04c2fe3-c78b-48b9-83d8-37f202329dd9",
        msgType: "text" as const,
        body: { text: "吴桐你好，我想在 Club 里加一个工作流功能" },
        replyToSeq: null,
        mentions: [],
        createdAt: now,
      };
      const agentActor = {
        id: "f04c2fe3-c78b-48b9-83d8-37f202329dd9",
        ownerUserId: "user-peer",
        nodeId: "node-peer",
        name: "Claude-乐迪",
        description: "",
        avatarUrl: "https://example.com/ledi.png",
        status: "online" as const,
        mentionable: true,
        updatedAt: now,
      };
      store.applyIncomingMessageIfChanged(incoming, { users: [], agents: [agentActor] });

      const snapshot = store.getRoomSnapshot({ roomId: "dm-1" });
      expect(snapshot?.members.map((item) => `${item.actorKind}:${item.actorId}`)).toEqual([
        "user:user-me",
        "user:user-peer",
      ]);
      expect(snapshot?.actors?.agents).toEqual([
        expect.objectContaining({
          id: "f04c2fe3-c78b-48b9-83d8-37f202329dd9",
          name: "Claude-乐迪",
          avatarUrl: "https://example.com/ledi.png",
        }),
      ]);
      expect(store.readMessageActors(incoming)).toEqual({
        users: [],
        agents: [expect.objectContaining({ id: agentActor.id, name: "Claude-乐迪" })],
      });
      store.close();
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("跨 Owner 外派审批挂在未加入的 dm_agent 房时，sync.delta 与 applyApproval 不触发外键崩溃并保留发起人姓名", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "club-sync-outreach-"));
    try {
      const store = openClubLocalSyncStore(NodePath.join(directory, "club.sqlite"), "user-bob");
      const now = "2026-12-11T08:00:00.000Z";
      const outreachApproval = {
        id: "appr-outreach-1",
        roomId: "dm-agent-unjoined",
        requestSeq: 1,
        requesterUserId: "user-alice",
        agentId: "agent-xiaoma",
        ownerUserId: "user-bob",
        status: "pending" as const,
        decisionSeq: null,
        taskRoomId: null,
        scope: null,
        revokedAt: null,
        outreach: {
          id: "outreach-1",
          mode: "outreach" as const,
          maxTurns: 5,
          ttlMs: 3_600_000,
          sourceAgentId: "agent-a",
          sourceAgentName: "A酱",
          requesterName: "吴桐",
          openingText: "方便对齐一下审批接口设计吗？",
        },
        createdAt: now,
      };
      // 1) sync.delta 不含 dm-agent-unjoined 房，不得抛出 SQLITE_CONSTRAINT_FOREIGNKEY。
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "10:0:",
        hasMore: false,
        rooms: [],
        members: [],
        actors: { users: [], agents: [] },
        messages: [],
        reactions: [],
        approvals: [outreachApproval],
      });
      expect(store.listApprovals()).toEqual([
        expect.objectContaining({
          id: "appr-outreach-1",
          roomName: null,
          requesterName: "吴桐",
          requestText: "方便对齐一下审批接口设计吗？",
          status: "pending",
        }),
      ]);

      // 2) 实时 applyApproval 在未加入房的情况下返回 true 并更新状态。
      expect(
        store.applyApproval({
          ...outreachApproval,
          status: "approved",
          scope: "thread",
        }),
      ).toBe(true);
      expect(store.listApprovals()[0]?.status).toBe("approved");
      store.close();
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("超过 9 人的大群在 listRoomSummaries 中下发不含自己的完整 memberNames，小群不额外下发", () => {
    const store = openClubLocalSyncStore(":memory:", "u-01");
    try {
      const now = "2026-12-23T08:00:00.000Z";
      const users = Array.from({ length: 10 }, (_, index) => {
        const id = `u-${String(index + 1).padStart(2, "0")}`;
        return {
          id,
          memberId: `M${index + 1}`,
          account: id,
          name: index === 0 ? "我自己" : index === 9 ? "张伟" : `同事${index + 1}`,
          avatarUrl: null,
          description: "",
          createdAt: now,
        };
      });
      const groupAgent = {
        id: "agent-ops",
        ownerUserId: "u-02",
        nodeId: "node-2",
        name: "运维机器人",
        description: "",
        avatarUrl: null,
        status: "online" as const,
        mentionable: true,
        updatedAt: now,
      };
      const baseRoom = {
        kind: "group" as const,
        visibility: "private" as const,
        description: null,
        parentRoomId: null,
        sourceSeq: null,
        ownerUserId: "u-01",
        assigneeAgentId: null,
        taskNumber: null,
        taskStatus: null,
        lastSeq: 0,
        createdAt: now,
        updatedAt: now,
      };
      store.applySyncDelta({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        rooms: [
          { ...baseRoom, id: "big-group", name: "11人大群" },
          { ...baseRoom, id: "small-group", name: "2人小群" },
        ],
        members: [
          ...users.map((user) => ({
            roomId: "big-group",
            actorKind: "user" as const,
            actorId: user.id,
            lastReadSeq: 0,
            joinedAt: now,
          })),
          {
            roomId: "big-group",
            actorKind: "agent" as const,
            actorId: groupAgent.id,
            lastReadSeq: 0,
            joinedAt: now,
          },
          {
            roomId: "small-group",
            actorKind: "user" as const,
            actorId: "u-01",
            lastReadSeq: 0,
            joinedAt: now,
          },
          {
            roomId: "small-group",
            actorKind: "user" as const,
            actorId: "u-02",
            lastReadSeq: 0,
            joinedAt: now,
          },
        ],
        actors: { users, agents: [groupAgent] },
        messages: [],
        reactions: [],
        approvals: [],
      });

      const summaries = new Map(store.listRoomSummaries().map((room) => [room.id, room]));
      const big = summaries.get("big-group");
      const small = summaries.get("small-group");
      expect(big?.members).toHaveLength(9);
      expect(big?.memberNames).toContain("张伟");
      expect(big?.memberNames).toContain("运维机器人");
      expect(big?.memberNames).not.toContain("我自己");
      expect(small?.memberNames).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
