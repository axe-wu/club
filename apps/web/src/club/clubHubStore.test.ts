import type { HubClientEvent, HubLocalMessage, HubRoomSnapshot } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CLUB_HUB_OFFLINE_GRACE_MS,
  createClubHubRoomScopeGetter,
  discardClubHubMessage,
  enqueueClubHubAttachmentMessage,
  getClubHubActiveStreamRoomIdsForTest,
  getClubHubOfflineForTest,
  getClubHubRoomsLoadedForTest,
  getClubHubRoomSnapshotForTest,
  refreshClubHubRoomSnapshotForTest,
  getClubHubRoomStreamsForTest,
  loadOlderClubHubMessages,
  readClubHubAttachment,
  readClubHubRoomLastReadSeq,
  retryClubHubMessage,
  setClubHubBridgeForTest,
  subscribeClubHubActiveStreamRoomsForTest,
  subscribeClubHubGlobalForTest,
  subscribeClubHubRoomScopeForTest,
  subscribeClubHubRoomSnapshotForTest,
  subscribeClubHubRoomStreamsForTest,
} from "./clubHubStore";
import { roomImageCache, roomImageCacheKey } from "./clubRoomImageCache";
import type { ClubHubTransport } from "./webClubHubBridge";

function makeMessage(roomId: string, seq: number, text: string): HubLocalMessage {
  return {
    id: `${roomId}:msg:${seq}`,
    roomId,
    seq,
    clientMsgId: null,
    senderKind: "user",
    senderId: "user-1",
    msgType: "text",
    body: { text },
    replyToSeq: null,
    mentions: [],
    createdAt: `2026-11-27T00:00:${String(seq).padStart(2, "0")}.000Z`,
    state: "committed",
  };
}

function makeSnapshot(roomId: string, messages: readonly HubLocalMessage[]): HubRoomSnapshot {
  return {
    room: {
      id: roomId,
      kind: "group",
      visibility: "private",
      name: roomId,
      description: null,
      parentRoomId: null,
      sourceSeq: null,
      ownerUserId: "user-1",
      assigneeAgentId: null,
      taskNumber: null,
      taskStatus: null,
      lastSeq: messages.at(-1)?.seq ?? 0,
      createdAt: "2026-11-27T00:00:00.000Z",
      updatedAt: "2026-11-27T00:00:00.000Z",
    },
    members: [],
    messages: [...messages],
    reactions: [],
    approvals: [],
    hasMore: false,
  };
}

function createFakeBridge() {
  let listener: ((event: HubClientEvent) => void) | null = null;
  const getSnapshot = vi.fn(async ({ roomId }: { roomId: string; beforeSeq?: number }) =>
    makeSnapshot(roomId, []),
  );
  const bridge = {
    getClubHubState: vi.fn(async () => ({
      status: "connected" as const,
      url: "https://hub.example.test",
      userId: "user-1",
    })),
    listClubHubRooms: vi.fn(async () => []),
    listClubHubApprovals: vi.fn(async () => []),
    getClubHubRoomSnapshot: getSnapshot,
    onClubHubEvent: vi.fn((cb: (event: HubClientEvent) => void) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    }),
  } as unknown as ClubHubTransport;
  return {
    bridge,
    getSnapshot,
    emit: (event: HubClientEvent) => listener?.(event),
  };
}

afterEach(() => {
  setClubHubBridgeForTest(null);
});

describe("clubHubStore fan-out isolation and batch merge", () => {
  it("routes stream.delta only to the target room stream subscribers without waking global or snapshot listeners", async () => {
    const fake = createFakeBridge();
    setClubHubBridgeForTest(fake.bridge);

    const globalListener = vi.fn();
    const roomASnapshot = vi.fn();
    const roomAStream = vi.fn();
    const roomAStream2 = vi.fn();
    const roomBStream = vi.fn();

    const unsubGlobal = subscribeClubHubGlobalForTest(globalListener);
    const unsubSnapA = subscribeClubHubRoomSnapshotForTest("room-a", roomASnapshot);
    const unsubStreamA = subscribeClubHubRoomStreamsForTest("room-a", roomAStream);
    const unsubStreamA2 = subscribeClubHubRoomStreamsForTest("room-a", roomAStream2);
    const unsubStreamB = subscribeClubHubRoomStreamsForTest("room-b", roomBStream);

    // Flush initial async bridge calls.
    await Promise.resolve();
    await Promise.resolve();
    globalListener.mockClear();
    roomASnapshot.mockClear();
    roomAStream.mockClear();
    roomAStream2.mockClear();
    roomBStream.mockClear();

    vi.useFakeTimers();
    try {
      for (let i = 0; i < 20; i += 1) {
        fake.emit({
          type: "stream.delta",
          roomId: "room-a",
          runId: "run-1",
          agentId: "agent-1",
          delta: "x",
        });
      }

      // Reading the published snapshot before the 48ms flush must not clear the dirty flag,
      // and deltas within one flush window coalesce into a single notification per subscriber.
      expect(getClubHubRoomStreamsForTest("room-a")).toEqual([]);
      expect(roomAStream).not.toHaveBeenCalled();
      expect(roomAStream2).not.toHaveBeenCalled();
      vi.advanceTimersByTime(50);
      expect(roomAStream).toHaveBeenCalledTimes(1);
      expect(roomAStream2).toHaveBeenCalledTimes(1);
      expect(roomBStream).not.toHaveBeenCalled();
      expect(roomASnapshot).not.toHaveBeenCalled();
      expect(globalListener).not.toHaveBeenCalled();
      expect(getClubHubRoomStreamsForTest("room-a")[0]?.text).toBe("x".repeat(20));

      // Stream completion flushes immediately without waiting for the throttle window.
      fake.emit({
        type: "stream.delta",
        roomId: "room-a",
        runId: "run-1",
        agentId: "agent-1",
        delta: "",
        done: true,
      });
      expect(roomAStream).toHaveBeenCalledTimes(2);
      expect(roomAStream2).toHaveBeenCalledTimes(2);
      expect(getClubHubRoomStreamsForTest("room-a")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }

    unsubGlobal();
    unsubSnapA();
    unsubStreamA();
    unsubStreamA2();
    unsubStreamB();
  });

  it("reports the rooms rendering streams to the Hub and replaces text with a focus snapshot", async () => {
    const fake = createFakeBridge();
    const focusClubHubRooms = vi.fn(
      async (_input: { readonly roomIds: ReadonlyArray<string> }) => {},
    );
    setClubHubBridgeForTest(Object.assign(fake.bridge, { focusClubHubRooms }));

    const unsubB = subscribeClubHubRoomStreamsForTest("room-b", vi.fn());
    const unsubA = subscribeClubHubRoomStreamsForTest("room-a", vi.fn());
    await Promise.resolve();
    expect(focusClubHubRooms.mock.calls.map(([input]) => input.roomIds)).toEqual([
      ["room-a", "room-b"],
    ]);

    // Unsubscribe and resubscribe within one commit does not re-report.
    unsubB();
    const unsubB2 = subscribeClubHubRoomStreamsForTest("room-b", vi.fn());
    await Promise.resolve();
    expect(focusClubHubRooms).toHaveBeenCalledTimes(1);

    const stream = {
      type: "stream.delta",
      roomId: "room-a",
      runId: "run",
      agentId: "agent",
    } as const;
    vi.useFakeTimers();
    try {
      fake.emit({ ...stream, delta: "stale" });
      fake.emit({ ...stream, delta: "full text", snapshot: true });
      fake.emit({ ...stream, delta: "!" });
      vi.advanceTimersByTime(50);
    } finally {
      vi.useRealTimers();
    }
    expect(getClubHubRoomStreamsForTest("room-a")[0]?.text).toBe("full text!");

    unsubA();
    unsubB2();
    await Promise.resolve();
    expect(focusClubHubRooms.mock.calls.at(-1)?.[0].roomIds).toEqual([]);

    // 空字符串 roomId（如未选中 Hub 任务时）不得进入 streamListenersByRoom 或触发 room.focus 上报。
    const callsBeforeEmpty = focusClubHubRooms.mock.calls.length;
    const unsubEmpty = subscribeClubHubRoomStreamsForTest("", vi.fn());
    await Promise.resolve();
    expect(focusClubHubRooms).toHaveBeenCalledTimes(callsBeforeEmpty);
    unsubEmpty();
    await Promise.resolve();
    expect(focusClubHubRooms).toHaveBeenCalledTimes(callsBeforeEmpty);
  });

  it("coalesces approval re-queries from a burst of sync and approval events into one query", async () => {
    const fake = createFakeBridge();
    setClubHubBridgeForTest(fake.bridge);
    const listApprovals = vi.mocked(fake.bridge.listClubHubApprovals!);
    vi.useFakeTimers();
    try {
      const unsub = subscribeClubHubGlobalForTest(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      listApprovals.mockClear();
      for (let i = 0; i < 5; i += 1) {
        fake.emit({ type: "sync", roomIds: [`room-${i}`] });
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(listApprovals).toHaveBeenCalledTimes(1);
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the full room list refresh when a sync is covered by the rooms delta just before it", async () => {
    const fake = createFakeBridge();
    setClubHubBridgeForTest(fake.bridge);
    const listRooms = vi.mocked(fake.bridge.listClubHubRooms!);
    vi.useFakeTimers();
    try {
      const unsub = subscribeClubHubGlobalForTest(vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      listRooms.mockClear();
      const summary = {
        ...makeSnapshot("room-a", []).room,
        lastReadSeq: 42,
        unreadCount: 0,
        memberCount: 1,
        members: [],
        lastMessage: null,
      };
      expect(readClubHubRoomLastReadSeq("room-a")).toBeNull();
      // 桥接层先推增量摘要再发 sync：覆盖的房间不再回源。
      fake.emit({ type: "rooms", rooms: [summary] });
      expect(readClubHubRoomLastReadSeq("room-a")).toBe(42);
      // 房间切片只含子任务与引用任务，不含当前房间本身；已读游标必须独立读取而非回退为 0。
      expect(createClubHubRoomScopeGetter("room-a", [])().rooms).toEqual([]);
      fake.emit({ type: "sync", roomIds: ["room-a"] });
      await vi.advanceTimersByTimeAsync(0);
      expect(listRooms).not.toHaveBeenCalled();

      // 被移除的房间不在增量里：回源刷新列表把它去掉。
      fake.emit({ type: "rooms", rooms: [] });
      fake.emit({ type: "sync", roomIds: ["room-a"] });
      await vi.advanceTimersByTimeAsync(0);
      expect(listRooms).toHaveBeenCalledTimes(1);

      // 没有紧邻的 rooms 增量（如中间隔了别的事件）时同样回源。
      fake.emit({ type: "rooms", rooms: [summary] });
      fake.emit({ type: "presence", actorKind: "agent", actorId: "agent-1", status: "online" });
      fake.emit({ type: "sync", roomIds: ["room-a"] });
      await vi.advanceTimersByTimeAsync(0);
      expect(listRooms).toHaveBeenCalledTimes(2);
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not merge or notify again for a message already in the snapshot", async () => {
    const fake = createFakeBridge();
    setClubHubBridgeForTest(fake.bridge);
    const listener = vi.fn();
    const unsub = subscribeClubHubRoomSnapshotForTest("room-a", listener);
    fake.emit({ type: "sync", roomIds: ["room-a"] });
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest("room-a")).not.toBeNull());
    listener.mockClear();
    const message = { ...makeMessage("room-a", 1, "hello"), clientMsgId: "client-1" };
    fake.emit({ type: "message", roomId: "room-a", message });
    expect(listener).toHaveBeenCalledTimes(1);
    fake.emit({ type: "message", roomId: "room-a", message: { ...message } });
    expect(listener).toHaveBeenCalledTimes(1);
    // 已提交的消息不会被迟到的待发版本覆盖。
    fake.emit({
      type: "message",
      roomId: "room-a",
      message: { ...message, id: "local", seq: null, state: "pending" },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getClubHubRoomSnapshotForTest("room-a")?.messages.map((item) => item.state)).toEqual([
      "committed",
    ]);
    unsub();
  });

  it("re-queries approvals when the referenced message arrives after approval.updated", async () => {
    const fake = createFakeBridge();
    const listApprovals = vi.mocked(fake.bridge.listClubHubApprovals!);
    const approval = {
      id: "approval-out-of-order",
      roomId: "room-a",
      requestSeq: 113,
      requesterUserId: "user-req",
      agentId: "agent-ledi",
      ownerUserId: "user-owner",
      status: "pending" as const,
      scope: "thread" as const,
      decisionSeq: null,
      taskRoomId: null,
      revokedAt: null,
      createdAt: "2026-12-01T08:57:00.000Z",
      decidedAt: null,
      roomName: "club开发群",
      requesterName: "吴桐",
      agentName: "Claude-乐迪",
      agentAvatarUrl: null,
      requestText: "",
      taskNumber: null,
    };
    listApprovals.mockResolvedValueOnce([approval]);
    setClubHubBridgeForTest(fake.bridge);
    vi.useFakeTimers();
    try {
      const unsub = subscribeClubHubGlobalForTest(vi.fn());
      await vi.advanceTimersByTimeAsync(200);
      listApprovals.mockClear();
      listApprovals.mockResolvedValueOnce([{ ...approval, requestText: "@Claude-乐迪 请查看" }]);

      fake.emit({
        type: "message",
        roomId: "room-a",
        message: makeMessage("room-a", 113, "@Claude-乐迪 请查看"),
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(listApprovals).toHaveBeenCalledTimes(1);
      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts oldest idle room snapshots beyond the LRU bound while retaining subscribed rooms", async () => {
    const fake = createFakeBridge();
    fake.getSnapshot.mockImplementation(async ({ roomId }) =>
      makeSnapshot(roomId, [makeMessage(roomId, 1, `msg-${roomId}`)]),
    );
    setClubHubBridgeForTest(fake.bridge);

    const activeUnsub = subscribeClubHubRoomSnapshotForTest("room-active", vi.fn());
    fake.emit({ type: "sync", roomIds: ["room-active"] });
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest("room-active")).not.toBeNull());

    for (let i = 0; i < 10; i += 1) {
      const roomId = `room-idle-${i}`;
      const unsub = subscribeClubHubRoomSnapshotForTest(roomId, vi.fn());
      fake.emit({ type: "sync", roomIds: [roomId] });
      await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest(roomId)).not.toBeNull());
      unsub();
    }

    expect(getClubHubRoomSnapshotForTest("room-active")).not.toBeNull();
    expect(getClubHubRoomSnapshotForTest("room-idle-0")).toBeNull();
    expect(getClubHubRoomSnapshotForTest("room-idle-1")).toBeNull();
    expect(getClubHubRoomSnapshotForTest("room-idle-9")).not.toBeNull();
    activeUnsub();
  });

  it("refreshes only actively subscribed rooms on sync and batch-merges older history in order", async () => {
    const fake = createFakeBridge();
    fake.getSnapshot.mockImplementation(async ({ roomId, beforeSeq }) => {
      if (beforeSeq !== undefined) {
        return {
          ...makeSnapshot(roomId, [
            makeMessage(roomId, 3, "three"),
            makeMessage(roomId, 1, "one"),
            makeMessage(roomId, 2, "two"),
          ]),
          hasMore: true,
        };
      }
      return makeSnapshot(roomId, [makeMessage(roomId, 4, "four"), makeMessage(roomId, 5, "five")]);
    });
    setClubHubBridgeForTest(fake.bridge);

    const unsubA = subscribeClubHubRoomSnapshotForTest("room-a", vi.fn());
    const unsubB = subscribeClubHubRoomSnapshotForTest("room-b", vi.fn());

    // Populate both rooms then unmount room-b.
    fake.emit({ type: "sync", roomIds: ["room-a", "room-b"] });
    await vi.waitFor(() => expect(fake.getSnapshot).toHaveBeenCalledTimes(2));
    unsubB();
    fake.getSnapshot.mockClear();

    // Subsequent sync should only fetch room-a (mounted), skipping unmounted room-b.
    fake.emit({ type: "sync", roomIds: ["room-a", "room-b"] });
    await vi.waitFor(() => expect(fake.getSnapshot).toHaveBeenCalledTimes(1));
    expect(fake.getSnapshot).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room-a" }));

    await loadOlderClubHubMessages("room-a", 4);
    expect(getClubHubRoomSnapshotForTest("room-a")?.messages.map((message) => message.seq)).toEqual(
      [1, 2, 3, 4, 5],
    );
    expect(getClubHubRoomSnapshotForTest("room-a")?.hasMore).toBe(true);
    fake.getSnapshot.mockResolvedValue({
      ...makeSnapshot("room-a", [makeMessage("room-a", 5, "five")]),
      members: [
        {
          roomId: "room-a",
          actorKind: "user",
          actorId: "user-1",
          lastReadSeq: 4,
          visibleFromSeq: 5,
          actor: null,
          joinedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
    });
    await refreshClubHubRoomSnapshotForTest("room-a");
    expect(getClubHubRoomSnapshotForTest("room-a")?.messages.map((m) => m.seq)).toEqual([5]);

    unsubA();
  });

  it("preserves >400 loaded messages on active room refresh and caps only after unmount", async () => {
    const fake = createFakeBridge();
    const allMessages = Array.from({ length: 420 }, (_, index) =>
      makeMessage("room-long", index + 1, `msg-${index + 1}`),
    );
    let callCount = 0;
    fake.getSnapshot.mockImplementation(async ({ roomId, beforeSeq }) => {
      callCount += 1;
      if (beforeSeq !== undefined) {
        return { ...makeSnapshot(roomId, allMessages.slice(0, 20)), hasMore: false };
      }
      if (callCount === 1) {
        return { ...makeSnapshot(roomId, allMessages.slice(20)), hasMore: true };
      }
      // Simulate reconnect refresh returning a bounded tail window plus one new message.
      return {
        ...makeSnapshot(roomId, [...allMessages.slice(20), makeMessage(roomId, 421, "msg-421")]),
        hasMore: true,
      };
    });
    setClubHubBridgeForTest(fake.bridge);

    const unsub = subscribeClubHubRoomSnapshotForTest("room-long", vi.fn());
    fake.emit({ type: "sync", roomIds: ["room-long"] });
    await vi.waitFor(() =>
      expect(getClubHubRoomSnapshotForTest("room-long")?.messages.length).toBe(400),
    );

    await loadOlderClubHubMessages("room-long", 21);
    expect(getClubHubRoomSnapshotForTest("room-long")?.messages.length).toBe(420);
    expect(getClubHubRoomSnapshotForTest("room-long")?.messages[0]?.seq).toBe(1);

    // Reconnect/sync while mounted preserves all already-loaded older messages.
    fake.emit({ type: "sync", roomIds: ["room-long"] });
    await vi.waitFor(() =>
      expect(getClubHubRoomSnapshotForTest("room-long")?.messages.length).toBe(421),
    );
    expect(getClubHubRoomSnapshotForTest("room-long")?.messages[0]?.seq).toBe(1);
    expect(getClubHubRoomSnapshotForTest("room-long")?.hasMore).toBe(false);

    // Leaving the room caps the idle cache back to 400.
    unsub();
    expect(getClubHubRoomSnapshotForTest("room-long")?.messages.length).toBe(400);
    expect(getClubHubRoomSnapshotForTest("room-long")?.messages[0]?.seq).toBe(22);
    expect(getClubHubRoomSnapshotForTest("room-long")?.hasMore).toBe(true);
  });

  it("上翻历史页与重连刷新快照时合并保留跨 Owner Agent actors，不退化为裸 ID", async () => {
    const fake = createFakeBridge();
    const olderAgent = {
      id: "agent-older",
      ownerUserId: "user-colleague",
      name: "老页协作者",
      description: "",
      avatarUrl: "/avatars/v1/clay/clay-02.svg",
      mentionable: true,
      status: "online" as const,
      nodeId: "node-2",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    const recentAgent = {
      id: "agent-recent",
      ownerUserId: "user-colleague",
      name: "新页协作者",
      description: "",
      avatarUrl: "/avatars/v1/clay/clay-03.svg",
      mentionable: true,
      status: "online" as const,
      nodeId: "node-2",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };
    let refreshCount = 0;
    fake.getSnapshot.mockImplementation(async ({ roomId, beforeSeq }) => {
      if (beforeSeq !== undefined) {
        return {
          ...makeSnapshot(roomId, [makeMessage(roomId, 1, "from older agent")]),
          actors: { users: [], agents: [olderAgent] },
          hasMore: false,
        };
      }
      refreshCount += 1;
      return {
        ...makeSnapshot(
          roomId,
          refreshCount === 1
            ? [makeMessage(roomId, 2, "from recent agent")]
            : [makeMessage(roomId, 2, "from recent agent"), makeMessage(roomId, 3, "newer")],
        ),
        actors: { users: [], agents: [recentAgent] },
        hasMore: true,
      };
    });
    setClubHubBridgeForTest(fake.bridge);

    const unsub = subscribeClubHubRoomSnapshotForTest("room-actors", vi.fn());
    fake.emit({ type: "sync", roomIds: ["room-actors"] });
    await vi.waitFor(() =>
      expect(getClubHubRoomSnapshotForTest("room-actors")?.actors?.agents.map((a) => a.id)).toEqual(
        ["agent-recent"],
      ),
    );

    await loadOlderClubHubMessages("room-actors", 2);
    expect(
      getClubHubRoomSnapshotForTest("room-actors")
        ?.actors?.agents.map((a) => a.id)
        .sort(),
    ).toEqual(["agent-older", "agent-recent"]);

    fake.emit({ type: "sync", roomIds: ["room-actors"] });
    await vi.waitFor(() =>
      expect(getClubHubRoomSnapshotForTest("room-actors")?.messages.length).toBe(3),
    );
    expect(
      getClubHubRoomSnapshotForTest("room-actors")
        ?.actors?.agents.map((a) => a.id)
        .sort(),
    ).toEqual(["agent-older", "agent-recent"]);

    unsub();
  });

  it("keeps a group's room scope stable while unrelated rooms, approvals and streams change", async () => {
    const fake = createFakeBridge();
    const room = (id: string, parentRoomId: string | null, lastSeq = 1) => ({
      ...makeSnapshot(id, []).room,
      kind: parentRoomId ? ("task" as const) : ("group" as const),
      parentRoomId,
      taskStatus: parentRoomId ? ("open" as const) : null,
      lastSeq,
      lastReadSeq: 0,
      unreadCount: 0,
      lastMessage: null,
      members: [],
      memberCount: 0,
    });
    setClubHubBridgeForTest(fake.bridge);
    const getScope = createClubHubRoomScopeGetter("group-a", []);
    let renders = 0;
    let rendered = getScope();
    const unsub = subscribeClubHubRoomScopeForTest(() => {
      const next = getScope();
      if (next !== rendered) renders += 1;
      rendered = next;
    });
    await vi.waitFor(() => expect(fake.bridge.listClubHubApprovals).toHaveBeenCalled());
    fake.emit({ type: "rooms", rooms: [room("task-a", "group-a"), room("task-x", "group-x")] });
    expect(rendered.rooms.map(({ id }) => id)).toEqual(["task-a"]);
    renders = 0;

    for (let seq = 2; seq <= 11; seq += 1) {
      fake.emit({ type: "rooms", rooms: [room("task-x", "group-x", seq)] });
      fake.emit({
        type: "stream.delta",
        roomId: "task-x",
        runId: `run-${seq}`,
        agentId: "agent-1",
        delta: "x",
      });
    }
    // 其他群的 10 次房间变化和流式开始，不会让本群重渲染。
    expect(renders).toBe(0);

    fake.emit({
      type: "stream.delta",
      roomId: "task-a",
      runId: "run-a",
      agentId: "agent-1",
      delta: "y",
    });
    fake.emit({ type: "rooms", rooms: [room("task-a", "group-a", 2)] });
    expect(renders).toBe(2);
    expect(rendered.activeStreamRoomIds.has("task-a")).toBe(true);
    expect(rendered.rooms[0]?.lastSeq).toBe(2);
    unsub();
  });

  it("tracks active stream rooms in isolation and prunes finished agents from activeAgentIds", async () => {
    const fake = createFakeBridge();
    const taskRoom = {
      ...makeSnapshot("task-1", []).room,
      kind: "task" as const,
      taskStatus: "open" as const,
      activeAgentIds: ["agent-1"],
      lastReadSeq: 0,
      unreadCount: 0,
      memberCount: 2,
      members: [],
      lastMessage: null,
    };
    fake.bridge.listClubHubRooms = vi.fn(async () => [taskRoom]);
    setClubHubBridgeForTest(fake.bridge);

    const globalListener = vi.fn();
    const activeRoomsListener = vi.fn();
    const unsubGlobal = subscribeClubHubGlobalForTest(() => {
      globalListener();
    });
    const unsubActiveRooms = subscribeClubHubActiveStreamRoomsForTest(activeRoomsListener);
    await vi.waitFor(() => expect(fake.bridge.listClubHubRooms).toHaveBeenCalledTimes(1));

    // Seed room list via rooms event.
    fake.emit({ type: "rooms", rooms: [taskRoom] });
    globalListener.mockClear();
    activeRoomsListener.mockClear();

    // Streaming tokens toggle activeStreamRoomIds only on enter/exit, never waking global listeners.
    fake.emit({
      type: "stream.delta",
      roomId: "task-1",
      runId: "run-1",
      agentId: "agent-1",
      delta: "",
      status: "运行中…",
    });
    fake.emit({
      type: "stream.delta",
      roomId: "task-1",
      runId: "run-1",
      agentId: "agent-1",
      delta: "",
      status: "运行中…",
    });
    expect([...getClubHubActiveStreamRoomIdsForTest()]).toEqual(["task-1"]);
    expect(activeRoomsListener).toHaveBeenCalledTimes(1);
    expect(globalListener).not.toHaveBeenCalled();

    // Completing the stream clears both activeStreamRoomIds and stale activeAgentIds.
    fake.emit({
      type: "stream.delta",
      roomId: "task-1",
      runId: "run-1",
      agentId: "agent-1",
      delta: "",
      done: true,
    });
    expect([...getClubHubActiveStreamRoomIdsForTest()]).toEqual([]);
    expect(activeRoomsListener).toHaveBeenCalledTimes(2);
    expect(globalListener).toHaveBeenCalledTimes(1);

    // Re-seed activeAgentIds and verify inbound committed agent message prunes it too.
    const unsubSnap = subscribeClubHubRoomSnapshotForTest("task-1", vi.fn());
    fake.getSnapshot.mockResolvedValue({
      ...makeSnapshot("task-1", []),
      room: { ...taskRoom, activeAgentIds: ["agent-1", "agent-2"] },
    });
    fake.emit({ type: "rooms", rooms: [{ ...taskRoom, activeAgentIds: ["agent-1", "agent-2"] }] });
    fake.emit({ type: "sync", roomIds: ["task-1"] });
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest("task-1")).not.toBeNull());
    fake.emit({
      type: "message",
      roomId: "task-1",
      message: {
        ...makeMessage("task-1", 2, "结论"),
        senderKind: "agent",
        senderId: "agent-1",
      },
    });
    expect(getClubHubRoomSnapshotForTest("task-1")?.room.activeAgentIds).toEqual(["agent-2"]);

    unsubSnap();
    unsubActiveRooms();
    unsubGlobal();
  });

  it("scopes clientMsgId deduplication by sender so different senders never overwrite each other", async () => {
    const fake = createFakeBridge();
    setClubHubBridgeForTest(fake.bridge);
    const unsubSnap = subscribeClubHubRoomSnapshotForTest("room-collide", vi.fn());
    fake.getSnapshot.mockResolvedValue(makeSnapshot("room-collide", []));
    fake.emit({ type: "sync", roomIds: ["room-collide"] });
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest("room-collide")).not.toBeNull());

    fake.emit({
      type: "message",
      roomId: "room-collide",
      message: {
        ...makeMessage("room-collide", 1, "from user A"),
        id: "msg-a",
        senderKind: "user",
        senderId: "user-a",
        clientMsgId: "shared-cid-1",
      },
    });
    fake.emit({
      type: "message",
      roomId: "room-collide",
      message: {
        ...makeMessage("room-collide", 2, "from user B"),
        id: "msg-b",
        senderKind: "user",
        senderId: "user-b",
        clientMsgId: "shared-cid-1",
      },
    });

    const messages = getClubHubRoomSnapshotForTest("room-collide")?.messages ?? [];
    expect(messages.map((m) => m.id)).toEqual(["msg-a", "msg-b"]);
    unsubSnap();
  });
});

describe("clubHubStore offline confirmation grace & hysteresis", () => {
  const SESSION = {
    url: "https://hub.example.test",
    userId: "user-1",
  } as const;

  it("suppresses transient blips, holds offline steadily across retry loops, and ignores signed-out sessions", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeBridge();
      setClubHubBridgeForTest(fake.bridge);
      const offlineTransitions: boolean[] = [];
      const unsub = subscribeClubHubGlobalForTest(() => {
        offlineTransitions.push(getClubHubOfflineForTest());
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(getClubHubOfflineForTest()).toBe(false);

      // 短暂断连（小于静默缓冲）后恢复，不应闪现离线状态。
      fake.emit({
        type: "state",
        state: { ...SESSION, status: "disconnected", error: "network blip" },
      });
      await vi.advanceTimersByTimeAsync(CLUB_HUB_OFFLINE_GRACE_MS - 100);
      expect(getClubHubOfflineForTest()).toBe(false);
      fake.emit({ type: "state", state: { ...SESSION, status: "connected" } });
      await vi.advanceTimersByTimeAsync(CLUB_HUB_OFFLINE_GRACE_MS + 500);
      expect(getClubHubOfflineForTest()).toBe(false);

      offlineTransitions.length = 0;
      // 首次建连中不显示离线。
      fake.emit({ type: "state", state: { ...SESSION, status: "connecting" } });
      await vi.advanceTimersByTimeAsync(CLUB_HUB_OFFLINE_GRACE_MS + 500);
      expect(getClubHubOfflineForTest()).toBe(false);

      // 持续断连超过静默缓冲后进入稳定离线态；重试期间即使收到 connecting 也不提前撤销。
      fake.emit({
        type: "state",
        state: { ...SESSION, status: "disconnected", error: "502 Bad Gateway" },
      });
      await vi.advanceTimersByTimeAsync(500);
      fake.emit({ type: "state", state: { ...SESSION, status: "connecting" } });
      await vi.advanceTimersByTimeAsync(500);
      fake.emit({
        type: "state",
        state: { ...SESSION, status: "disconnected", error: "502 Bad Gateway" },
      });
      await vi.advanceTimersByTimeAsync(CLUB_HUB_OFFLINE_GRACE_MS - 1_000);
      expect(getClubHubOfflineForTest()).toBe(true);

      // 确认离线后，即使再次收到 connecting（例如系统唤醒或旧桥接层重试）仍保持离线态不闪屏。
      fake.emit({ type: "state", state: { ...SESSION, status: "connecting" } });
      expect(getClubHubOfflineForTest()).toBe(true);
      fake.emit({
        type: "state",
        state: { ...SESSION, status: "disconnected", error: "502 Bad Gateway" },
      });
      expect(getClubHubOfflineForTest()).toBe(true);

      // 真正恢复 connected 后立刻收起离线态，且进入 true 后到 connected 前未出现 false 抖动。
      fake.emit({ type: "state", state: { ...SESSION, status: "connected" } });
      expect(getClubHubOfflineForTest()).toBe(false);
      const firstTrue = offlineTransitions.indexOf(true);
      const lastTrue = offlineTransitions.lastIndexOf(true);
      expect(firstTrue).toBeGreaterThanOrEqual(0);
      expect(offlineTransitions.slice(firstTrue, lastTrue + 1).every(Boolean)).toBe(true);
      expect(offlineTransitions.at(-1)).toBe(false);
      unsub();

      // 未登录会话不得标记为离线。
      setClubHubBridgeForTest(null);
      const signedOut = createFakeBridge();
      signedOut.bridge.getClubHubState = vi.fn(async () => ({
        status: "disconnected" as const,
        url: null,
        userId: null,
      }));
      setClubHubBridgeForTest(signedOut.bridge);
      const unsubSignedOut = subscribeClubHubGlobalForTest(vi.fn());
      await vi.advanceTimersByTimeAsync(CLUB_HUB_OFFLINE_GRACE_MS + 500);
      expect(getClubHubOfflineForTest()).toBe(false);
      unsubSignedOut();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps roomsLoaded false until the initial room list resolves or rejects", async () => {
    const fake = createFakeBridge();
    const deferredRooms = Promise.withResolvers<[]>();
    fake.bridge.listClubHubRooms = vi.fn(() => deferredRooms.promise);
    setClubHubBridgeForTest(fake.bridge);

    const unsub = subscribeClubHubGlobalForTest(vi.fn());
    expect(getClubHubRoomsLoadedForTest()).toBe(false);
    deferredRooms.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(getClubHubRoomsLoadedForTest()).toBe(true);
    unsub();

    setClubHubBridgeForTest(null);
    const rejecting = createFakeBridge();
    rejecting.bridge.listClubHubRooms = vi.fn(async () => {
      throw new Error("transient IPC failure");
    });
    setClubHubBridgeForTest(rejecting.bridge);
    const unsubReject = subscribeClubHubGlobalForTest(vi.fn());
    await Promise.resolve();
    await Promise.resolve();
    expect(getClubHubRoomsLoadedForTest()).toBe(true);
    unsubReject();
  });

  it("shows optimistic image uploads immediately, retries idempotently on failure, seeds committed cache, and discards cleanly", async () => {
    const fake = createFakeBridge();
    const sentInputs: Parameters<ClubHubTransport["sendClubHubAttachmentMessage"]>[0][] = [];
    let attempt = 0;
    const secondAttempt = Promise.withResolvers<HubLocalMessage>();
    fake.bridge.sendClubHubAttachmentMessage = vi.fn(async (input) => {
      sentInputs.push(input);
      attempt += 1;
      if (attempt === 1) throw new Error("network down");
      return secondAttempt.promise;
    });
    setClubHubBridgeForTest(fake.bridge);

    const unsubRoom = subscribeClubHubRoomSnapshotForTest("room-img", vi.fn());
    fake.emit({ type: "sync", roomIds: ["room-img"] });
    await vi.waitFor(() => {
      expect(getClubHubRoomSnapshotForTest("room-img")).not.toBeNull();
    });

    const pngBytes = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 4,
    ]);
    const file = new File([pngBytes], "photo.png", { type: "image/png" });

    const optimistic = await enqueueClubHubAttachmentMessage({
      roomId: "room-img",
      text: "check this",
      files: [{ name: file.name, mimeType: file.type, sizeBytes: file.size, file }],
    });

    // Immediately visible as pending with local preview cached before upload finishes.
    const pendingMsg = getClubHubRoomSnapshotForTest("room-img")?.messages.find(
      (msg) => msg.clientMsgId === optimistic.clientMsgId,
    );
    expect(pendingMsg?.state).toBe("pending");
    const localAttId = pendingMsg?.attachments?.[0]?.id;
    expect(localAttId).toBeTruthy();
    expect(
      roomImageCache.getUri(roomImageCacheKey("room-img", localAttId!, "original")),
    ).not.toBeNull();

    // First attempt fails: optimistic message stays in room as failed with local preview intact.
    await vi.waitFor(() => {
      const failed = getClubHubRoomSnapshotForTest("room-img")?.messages.find(
        (msg) => msg.clientMsgId === optimistic.clientMsgId,
      );
      expect(failed?.state).toBe("failed");
    });
    expect(
      roomImageCache.getUri(roomImageCacheKey("room-img", localAttId!, "original")),
    ).not.toBeNull();

    // Idempotent retry reuses the exact same clientMsgId and original bytes.
    await retryClubHubMessage("room-img", optimistic.clientMsgId!);
    await vi.waitFor(() => expect(sentInputs).toHaveLength(2));
    expect(sentInputs[0]?.clientMsgId).toBe(optimistic.clientMsgId);
    expect(sentInputs[1]?.clientMsgId).toBe(optimistic.clientMsgId);
    expect(Array.from(sentInputs[1]!.files[0]!.data)).toEqual(Array.from(pngBytes));

    // Commit seeds committed attachment cache so sender never re-downloads, and cleans local key.
    secondAttempt.resolve({
      id: "msg-committed-1",
      roomId: "room-img",
      seq: 1,
      clientMsgId: optimistic.clientMsgId,
      senderKind: "user",
      senderId: "user-1",
      msgType: "text",
      body: { text: "check this" },
      replyToSeq: null,
      mentions: [],
      attachments: [
        {
          id: "att-server-1",
          name: "photo.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.byteLength,
          width: 4,
          height: 4,
        },
      ],
      createdAt: "2026-12-22T00:00:01.000Z",
      state: "committed",
    });

    await vi.waitFor(() => {
      const committed = getClubHubRoomSnapshotForTest("room-img")?.messages.find(
        (msg) => msg.id === "msg-committed-1",
      );
      expect(committed?.state).toBe("committed");
    });
    expect(
      roomImageCache.getUri(roomImageCacheKey("room-img", "att-server-1", "original")),
    ).not.toBeNull();
    expect(
      roomImageCache.getUri(roomImageCacheKey("room-img", localAttId!, "original")),
    ).toBeNull();

    // Discarding a failed attachment upload removes message and revokes local preview cache.
    fake.bridge.sendClubHubAttachmentMessage = vi.fn(async () => {
      throw new Error("offline");
    });
    const failedOpt = await enqueueClubHubAttachmentMessage({
      roomId: "room-img",
      text: "drop me",
      files: [{ name: file.name, mimeType: file.type, sizeBytes: file.size, file }],
    });
    const failedLocalId = failedOpt.attachments![0]!.id;
    await vi.waitFor(() => {
      const target = getClubHubRoomSnapshotForTest("room-img")?.messages.find(
        (msg) => msg.id === failedOpt.id,
      );
      expect(target?.state).toBe("failed");
    });
    const other = {
      ...makeMessage("room-img", 12, "other"),
      senderId: "user-b",
      clientMsgId: failedOpt.clientMsgId,
    };
    fake.emit({ type: "message", roomId: "room-img", message: other });
    await discardClubHubMessage("room-img", failedOpt.clientMsgId!);
    expect(getClubHubRoomSnapshotForTest("room-img")?.messages).toContainEqual(other);
    expect(
      getClubHubRoomSnapshotForTest("room-img")?.messages.some((msg) => msg.id === failedOpt.id),
    ).toBe(false);
    expect(
      roomImageCache.getUri(roomImageCacheKey("room-img", failedLocalId, "original")),
    ).toBeNull();

    const preparing = enqueueClubHubAttachmentMessage({
      roomId: "room-img",
      text: "old account",
      files: [{ name: file.name, mimeType: file.type, sizeBytes: file.size, file }],
    });
    fake.emit({ type: "state", state: { ...SESSION, userId: "user-b", status: "connected" } });
    await expect(preparing).rejects.toThrow();
    unsubRoom();
  });

  it("forwards thumbnail variant and cancels in-flight attachment reads when AbortSignal aborts", async () => {
    const fake = createFakeBridge();
    const cancelSpy = vi.fn(async (_requestId: string) => {});
    const pendingRead = Promise.withResolvers<Uint8Array>();
    const readSpy = vi.fn(() => pendingRead.promise);
    setClubHubBridgeForTest(
      Object.assign(fake.bridge, {
        readClubHubAttachment: readSpy,
        cancelClubHubAttachmentRead: cancelSpy,
      }),
    );

    const controller = new AbortController();
    const promise = readClubHubAttachment(
      { roomId: "room-a", attachmentId: "att-1", variant: "thumbnail" },
      controller.signal,
    );
    expect(readSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        roomId: "room-a",
        attachmentId: "att-1",
        variant: "thumbnail",
        requestId: expect.any(String),
      }),
    );
    const requestId = (readSpy.mock.calls[0] as unknown as [{ requestId: string }])[0].requestId;
    controller.abort();
    expect(cancelSpy).toHaveBeenCalledWith(requestId);
    pendingRead.resolve(new Uint8Array([1, 2, 3]));
    await expect(promise).rejects.toThrow();
  });
});
