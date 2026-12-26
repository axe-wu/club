import type {
  HubLocalMessage,
  HubLocalRoomSummary,
  HubMessageReaction,
  HubRoom,
  HubRoomSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeHubMentionQuery,
  activeTaskCollaboratorOwnerUserIds,
  buildClubHubTaskDispatchMessage,
  groupApprovalsByRequestSeq,
  groupReactionsByMessage,
  groupTaskCardFollowUps,
  groupTasksBySourceSeq,
  hubTaskPermissions,
  isClubHubTaskUnassigned,
  preferNewerHubRoom,
  listOwnGroupAgents,
  parseTaskCardBody,
  replaceHubMentionQuery,
  resolveClubHubOfflineQueueNotice,
  taskCardFollowUpKey,
} from "./clubHubCollab.ts";
import {
  makeHubApproval,
  makeHubLocalMessage,
  makeHubRoom,
  makeHubRoomSummary,
} from "./clubHubTestFixtures.ts";

const CREATED_AT = "2026-11-22T06:00:00.000Z";

const taskRoom = (overrides: Partial<HubRoom> = {}): HubRoom => makeHubRoom(overrides);

const taskSummary = (overrides: Partial<HubLocalRoomSummary>): HubLocalRoomSummary =>
  makeHubRoomSummary({
    parentRoomId: "room-1",
    name: "任务",
    assigneeAgentId: "agent-1",
    taskNumber: 1,
    taskStatus: "open",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  });

const message = (overrides: Partial<HubLocalMessage>): HubLocalMessage =>
  makeHubLocalMessage({
    roomId: "t1",
    senderKind: "agent",
    senderId: "agent-1",
    body: { text: "" },
    ...overrides,
  });

function makeAgentMember(input: {
  readonly roomId?: string;
  readonly agentId: string;
  readonly ownerUserId: string;
  readonly name?: string;
  readonly status?: "online" | "offline";
  readonly removedAt?: string;
}) {
  return {
    roomId: input.roomId ?? "t1",
    actorKind: "agent" as const,
    actorId: input.agentId,
    lastReadSeq: 0,
    joinedAt: CREATED_AT,
    actor: {
      id: input.agentId,
      ownerUserId: input.ownerUserId,
      nodeId: "n-1",
      name: input.name ?? input.agentId,
      description: "",
      avatarUrl: null,
      mentionable: true,
      status: input.status ?? ("online" as const),
      updatedAt: CREATED_AT,
      ...(input.removedAt ? { removedAt: input.removedAt } : {}),
    },
  };
}

describe("hubTaskPermissions", () => {
  const full = { compose: true, accept: true, close: true, reopen: false };
  const readOnly = { compose: false, accept: false, close: false, reopen: false };
  const finished = { compose: true, accept: false, close: false, reopen: true };
  const composeOnly = { compose: true, accept: false, close: false, reopen: false };

  it("enforces role, task status, assignment, collaborator, and group room permissions", () => {
    const open = taskRoom();
    const closed = taskRoom({ taskStatus: "closed" });
    const done = taskRoom({ taskStatus: "done" });
    const unassigned = taskRoom({ assigneeAgentId: null, taskStatus: "open" });
    expect(isClubHubTaskUnassigned(unassigned)).toBe(true);

    const cases: ReadonlyArray<
      readonly [
        HubRoom,
        string | null,
        string | null,
        ReadonlyArray<string> | undefined,
        typeof full,
      ]
    > = [
      [open, "u-owner", "u-req", undefined, full],
      [open, "u-owner", "u-owner", undefined, full],
      [open, "u-owner", "u-other", undefined, readOnly],
      [open, "u-owner", null, undefined, readOnly],
      [closed, "u-owner", "u-req", undefined, finished],
      [closed, "u-owner", "u-owner", undefined, finished],
      [
        unassigned,
        null,
        "u-req",
        undefined,
        { compose: true, accept: false, close: true, reopen: false },
      ],
      [unassigned, null, "u-other", undefined, readOnly],
      [open, "u-owner", "u-collab", ["u-collab"], composeOnly],
      [open, "u-owner", "u-other", ["u-collab"], readOnly],
      [done, "u-owner", "u-collab", ["u-collab"], readOnly],
    ];
    for (const [room, assigneeOwner, viewer, collaborators, expected] of cases) {
      expect(hubTaskPermissions(room, assigneeOwner, viewer, collaborators)).toEqual(expected);
    }
    expect(hubTaskPermissions({ ...open, kind: "group" }, null, "u-other").compose).toBe(true);
  });

  it("extracts collaborator owners only for active agents with unrevoked thread approvals", () => {
    const members: HubRoomSnapshot["members"] = [
      makeAgentMember({ agentId: "a-thread", ownerUserId: "u-thread" }),
      makeAgentMember({ agentId: "a-once", ownerUserId: "u-once" }),
      makeAgentMember({ agentId: "a-revoked", ownerUserId: "u-revoked" }),
      makeAgentMember({ agentId: "a-removed", ownerUserId: "u-removed", removedAt: CREATED_AT }),
    ];
    const approvals = [
      {
        taskRoomId: "t1",
        agentId: "a-thread",
        ownerUserId: "u-thread",
        status: "approved" as const,
        scope: "thread" as const,
        revokedAt: null,
      },
      {
        taskRoomId: "t1",
        agentId: "a-once",
        ownerUserId: "u-once",
        status: "approved" as const,
        scope: "once" as const,
        revokedAt: null,
      },
      {
        taskRoomId: "t1",
        agentId: "a-revoked",
        ownerUserId: "u-revoked",
        status: "approved" as const,
        scope: "thread" as const,
        revokedAt: CREATED_AT,
      },
      {
        taskRoomId: "t1",
        agentId: "a-removed",
        ownerUserId: "u-removed",
        status: "approved" as const,
        scope: "thread" as const,
        revokedAt: null,
      },
      {
        taskRoomId: "other-task",
        agentId: "a-once",
        ownerUserId: "u-once",
        status: "approved" as const,
        scope: "thread" as const,
        revokedAt: null,
      },
    ];
    expect(activeTaskCollaboratorOwnerUserIds("t1", members, approvals)).toEqual(["u-thread"]);
  });
});

describe("resolveClubHubOfflineQueueNotice", () => {
  const offlineAgentMember = makeAgentMember({
    roomId: "r-1",
    agentId: "agent-1",
    ownerUserId: "u-owner",
    name: "小码",
    status: "offline",
  });

  it("marks messages queued in an open task when the assignee host is offline", () => {
    expect(
      resolveClubHubOfflineQueueNotice({
        room: taskRoom(),
        members: [offlineAgentMember],
        messages: [
          { seq: 1, senderKind: "user", senderId: "u-req", mentions: [], state: "committed" },
        ],
      }),
    ).toEqual({ agentNames: ["小码"], queued: true });

    expect(
      resolveClubHubOfflineQueueNotice({
        room: taskRoom(),
        members: [offlineAgentMember],
        messages: [
          { seq: 1, senderKind: "user", senderId: "u-req", mentions: [], state: "committed" },
          { seq: 2, senderKind: "agent", senderId: "agent-1", mentions: [], state: "committed" },
        ],
      }),
    ).toEqual({ agentNames: ["小码"], queued: false });

    expect(
      resolveClubHubOfflineQueueNotice({
        room: taskRoom(),
        members: [
          {
            ...offlineAgentMember,
            actor: { ...offlineAgentMember.actor, removedAt: "2026-12-02T00:00:00.000Z" },
          },
        ],
        messages: [
          { seq: 1, senderKind: "user", senderId: "u-req", mentions: [], state: "committed" },
        ],
      }),
    ).toBeNull();
  });

  it("shows queued notice in group chats when the latest user message mentions an offline agent", () => {
    const groupRoom = {
      ...taskRoom(),
      kind: "group" as const,
      assigneeAgentId: null,
      taskStatus: null,
    };
    expect(
      resolveClubHubOfflineQueueNotice({
        room: groupRoom,
        members: [offlineAgentMember],
        messages: [
          {
            seq: 10,
            senderKind: "user",
            senderId: "u-req",
            mentions: [{ actorKind: "agent", actorId: "agent-1" }],
            state: "committed",
          },
        ],
      }),
    ).toEqual({ agentNames: ["小码"], queued: true });

    // 对应审批已被拒绝时不再误报“消息已排队”。
    expect(
      resolveClubHubOfflineQueueNotice({
        room: groupRoom,
        members: [offlineAgentMember],
        messages: [
          {
            seq: 10,
            senderKind: "user",
            senderId: "u-req",
            mentions: [{ actorKind: "agent", actorId: "agent-1" }],
            state: "committed",
          },
        ],
        approvals: [{ requestSeq: 10, agentId: "agent-1", status: "rejected" }],
      }),
    ).toBeNull();

    expect(
      resolveClubHubOfflineQueueNotice({
        room: groupRoom,
        members: [offlineAgentMember],
        messages: [
          { seq: 10, senderKind: "user", senderId: "u-req", mentions: [], state: "committed" },
        ],
      }),
    ).toBeNull();

    expect(
      resolveClubHubOfflineQueueNotice({
        room: groupRoom,
        members: [offlineAgentMember],
        messages: [
          { seq: 10, senderKind: "user", senderId: "u-req", mentions: [], state: "committed" },
        ],
        draftMentionAgentIds: ["agent-1"],
      }),
    ).toEqual({ agentNames: ["小码"], queued: false });
  });
});

describe("preferNewerHubRoom", () => {
  it("keeps a live update over an older HTTP reply but takes the larger message cursor", () => {
    const live = {
      ...taskRoom({ taskStatus: "done" }),
      updatedAt: "2026-12-03T10:00:02.000Z",
      lastSeq: 5,
    };
    const stale = {
      ...taskRoom({ taskStatus: "open" }),
      updatedAt: "2026-12-03T10:00:01.000Z",
      lastSeq: 7,
    };
    expect(preferNewerHubRoom(live, stale)).toMatchObject({ taskStatus: "done", lastSeq: 7 });
    expect(preferNewerHubRoom(stale, live)).toMatchObject({ taskStatus: "done", lastSeq: 7 });
    expect(preferNewerHubRoom(undefined, stale)).toBe(stale);
  });
});

describe("activeHubMentionQuery", () => {
  it("tracks caret-local @ and ＠ triggers with word-boundary guards and replaces only the active token", () => {
    const text = "请 @Cla 看下，然后发群里";
    const caret = text.indexOf(" 看");
    expect(activeHubMentionQuery(text, caret)).toEqual({ start: 2, end: caret, query: "Cla" });
    expect(activeHubMentionQuery(text, text.length)).toBeNull();
    expect(activeHubMentionQuery("好的，＠乐", 5)).toEqual({ start: 3, end: 5, query: "乐" });
    expect(activeHubMentionQuery("(@", 2)).toEqual({ start: 1, end: 2, query: "" });
    expect(activeHubMentionQuery("mail@host", 9)).toBeNull();

    const draft = "先 @Cl 再说";
    const token = activeHubMentionQuery(draft, 5)!;
    expect(replaceHubMentionQuery(draft, token, "Claude-乐迪")).toEqual({
      text: "先 @Claude-乐迪 再说",
      cursor: "先 @Claude-乐迪 ".length,
    });
  });
});

describe("listOwnGroupAgents", () => {
  it("returns only the group agents owned by the current user", () => {
    const members: HubRoomSnapshot["members"] = [
      {
        roomId: "room-1",
        actorKind: "user",
        actorId: "user-1",
        lastReadSeq: 0,
        joinedAt: CREATED_AT,
        actor: { id: "user-1", name: "我", account: "me", avatarUrl: null, createdAt: CREATED_AT },
      },
      makeAgentMember({
        roomId: "room-1",
        agentId: "agent-own",
        ownerUserId: "user-1",
        name: "我的助手",
      }),
      makeAgentMember({
        roomId: "room-1",
        agentId: "agent-other",
        ownerUserId: "user-2",
        name: "同事助手",
      }),
    ];

    expect(listOwnGroupAgents(members, "user-1")).toEqual([
      { id: "agent-own", name: "我的助手", avatarUrl: null, online: true },
    ]);
    expect(listOwnGroupAgents(members, null)).toEqual([]);
  });
});

describe("groupReactionsByMessage", () => {
  it("aggregates count, reactedByMe and actors per message and emoji", () => {
    const reaction = (actorKind: "user" | "agent", actorId: string, emoji: string) =>
      ({
        roomId: "room-1",
        messageSeq: 2,
        actorKind,
        actorId,
        emoji,
        createdAt: CREATED_AT,
      }) satisfies HubMessageReaction;
    const grouped = groupReactionsByMessage(
      [
        reaction("user", "user-1", "👀"),
        reaction("agent", "agent-1", "👀"),
        reaction("agent", "agent-1", "👌"),
      ],
      "user-1",
      (kind, id) =>
        kind === "agent"
          ? { name: "发布助手", avatarUrl: "https://example.com/bot.png" }
          : id === "user-1"
            ? "我"
            : id,
    );
    const bot = {
      actorKind: "agent",
      actorId: "agent-1",
      name: "发布助手",
      avatarUrl: "https://example.com/bot.png",
    };

    expect(grouped.get(2)).toEqual([
      {
        emoji: "👀",
        count: 2,
        reactedByMe: true,
        actorNames: ["我", "发布助手"],
        actors: [{ actorKind: "user", actorId: "user-1", name: "我", avatarUrl: null }, bot],
      },
      { emoji: "👌", count: 1, reactedByMe: false, actorNames: ["发布助手"], actors: [bot] },
    ]);
  });
});

describe("anchor grouping", () => {
  it("groups tasks by sourceSeq within the parent room and approvals by requestSeq", () => {
    const rooms = [
      taskSummary({ id: "task-2", sourceSeq: 5, taskNumber: 12 }),
      taskSummary({ id: "task-1", sourceSeq: 5, taskNumber: 11, taskStatus: "done" }),
      taskSummary({ id: "task-3", sourceSeq: 5, parentRoomId: "room-2" }),
      taskSummary({ id: "task-4", sourceSeq: null }),
    ];
    const approvals = [
      makeHubApproval({
        id: "appr-1",
        roomId: "room-1",
        requestSeq: 4,
        requesterUserId: "user-2",
        ownerUserId: "user-1",
        createdAt: CREATED_AT,
      }),
    ];

    const tasks = groupTasksBySourceSeq(rooms, "room-1");
    expect(tasks.get(5)?.map((room) => room.id)).toEqual(["task-1", "task-2"]);
    expect(tasks.size).toBe(1);
    expect(
      groupApprovalsByRequestSeq(approvals)
        .get(4)
        ?.map((item) => item.id),
    ).toEqual(["appr-1"]);
  });
});

describe("task recap", () => {
  it("parses recap task cards and rejects malformed ones", () => {
    expect(
      parseTaskCardBody({
        text: "done",
        taskRoomId: "t1",
        taskNumber: 12,
        recap: { title: "导出", result: "完成", remaining: ["补文案", "补文案", 3] },
      }),
    ).toEqual({
      taskRoomId: "t1",
      taskNumber: 12,
      taskKey: null,
      groupTaskSeq: null,
      recap: {
        title: "导出",
        result: "完成",
        verification: [],
        delivery: [],
        remaining: ["补文案"],
      },
    });
    expect(
      parseTaskCardBody({
        text: "done",
        taskRoomId: "t2",
        taskNumber: 16,
        taskKey: "CLUB",
        groupTaskSeq: 4,
        recap: { title: "租借", result: "完成" },
      }),
    ).toMatchObject({
      taskRoomId: "t2",
      taskNumber: 16,
      taskKey: "CLUB",
      groupTaskSeq: 4,
    });
    expect(parseTaskCardBody({ taskRoomId: "t1", title: "旧格式" })).toBeNull();
  });

  it("tracks task-card follow-ups from real tasks only, ignoring spoofed follow-up bodies", () => {
    const followUps = groupTaskCardFollowUps(
      [
        message({
          id: "msg-follow",
          roomId: "room-1",
          seq: 9,
          senderKind: "user",
          senderId: "user-1",
          body: { text: "跟进待处理：补充 UAT 烟测 @我的助手", followUp: { cardSeq: 8, index: 0 } },
          replyToSeq: 8,
          mentions: [{ actorKind: "agent", actorId: "agent-1" }],
        }),
        message({
          id: "msg-spoof-follow",
          roomId: "room-1",
          seq: 10,
          senderKind: "user",
          senderId: "user-2",
          body: { text: "普通消息冒充跟进", followUp: { cardSeq: 8, index: 1 } },
          replyToSeq: 8,
        }),
      ],
      new Map([[9, [taskSummary({ id: "task-follow-1", sourceSeq: 9, taskNumber: 19 })]]]),
      "user-1",
    );
    expect(followUps.get(taskCardFollowUpKey(8, 0))?.tasks.map((t) => t.taskNumber)).toEqual([19]);
    expect(followUps.has(taskCardFollowUpKey(8, 1))).toBe(false);
  });
});

describe("buildClubHubTaskDispatchMessage", () => {
  it("attaches taskRequest or followUp protocol anchors, replyToSeq, and agent mentions without mixing them", () => {
    const agent = { id: "agent-1", name: "我的助手" };

    const fromMessage = buildClubHubTaskDispatchMessage({
      agent,
      target: { kind: "message", seq: 12 },
    });
    expect(fromMessage).toMatchObject({
      replyToSeq: 12,
      mentions: [{ actorKind: "agent", actorId: "agent-1" }],
      body: { taskRequest: { sourceSeq: 12 } },
    });
    expect(fromMessage.body.text).toContain("@我的助手");
    expect("followUp" in fromMessage.body).toBe(false);

    const fromFollowUp = buildClubHubTaskDispatchMessage({
      agent,
      target: { kind: "follow-up", cardSeq: 8, index: 1, text: "补充 UAT 烟测" },
    });
    expect(fromFollowUp).toMatchObject({
      replyToSeq: 8,
      mentions: [{ actorKind: "agent", actorId: "agent-1" }],
      body: { followUp: { cardSeq: 8, index: 1 } },
    });
    expect(fromFollowUp.body.text).toContain("@我的助手");
    expect(fromFollowUp.body.text).toContain("补充 UAT 烟测");
    expect("taskRequest" in fromFollowUp.body).toBe(false);
  });
});
