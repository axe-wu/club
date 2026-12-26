import type {
  HubAgent,
  HubAgentApproval,
  HubClientEvent,
  HubRoom,
  HubRoomMember,
  HubServerFrame,
  HubUser,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  addClubHubMember,
  createClubHubRoom,
  getClubHubRoomSnapshotForTest,
  refreshClubHubRoomSnapshotForTest,
  subscribeClubHubGlobalForTest,
  subscribeClubHubRoomSnapshotForTest,
  searchClubHubAgents,
  searchClubHubUsers,
  sendClubHubMessage,
  setClubHubBridgeForTest,
  toggleClubHubReaction,
} from "./clubHubStore";
import { createWebClubHubBridge } from "./webClubHubBridge";
import { createAuthedWebClubAuth, FakeWebSocket } from "./webClubHubTestFixtures";

type SyncDeltaFrame = Extract<HubServerFrame, { type: "sync.delta" }>;
type SyncMessage = SyncDeltaFrame["messages"][number];
type HubRouteHandler = (
  url: URL,
  method: string,
  init?: RequestInit,
) => Response | Promise<Response> | undefined;

const ME: HubUser = {
  id: "user-me",
  memberId: "ME1234",
  name: "我",
  account: "me_example",
  avatarUrl: null,
  createdAt: "2026-11-27T00:00:00.000Z",
};

const PEER: HubUser = {
  id: "user-peer",
  memberId: "PE5678",
  name: "同事甲",
  account: "peer_example",
  avatarUrl: null,
  createdAt: "2026-11-27T00:00:00.000Z",
};

const MY_AGENT: HubAgent = {
  id: "agent-1",
  ownerUserId: ME.id,
  nodeId: "node-1",
  name: "助手一号",
  description: "负责排查问题",
  avatarUrl: null,
  mentionable: true,
  status: "online",
  updatedAt: "2026-11-27T00:00:00.000Z",
};

const GROUP_ROOM: HubRoom = {
  id: "room-1",
  kind: "group",
  visibility: "private",
  name: "产品研发群",
  description: "日常讨论",
  parentRoomId: null,
  sourceSeq: null,
  ownerUserId: ME.id,
  assigneeAgentId: null,
  taskNumber: null,
  taskStatus: null,
  lastSeq: 1,
  createdAt: "2026-11-27T01:00:00.000Z",
  updatedAt: "2026-11-27T01:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeMember(
  roomId: string,
  actorId: string,
  actorKind: "user" | "agent" = "user",
  overrides: Partial<HubRoomMember> = {},
): HubRoomMember {
  return {
    roomId,
    actorKind,
    actorId,
    lastReadSeq: 0,
    joinedAt: "2026-11-27T01:00:00.000Z",
    ...overrides,
  };
}

const ME_MEMBER = makeMember(GROUP_ROOM.id, ME.id);
const PEER_MEMBER = makeMember(GROUP_ROOM.id, PEER.id, "user", {
  joinedAt: "2026-11-27T01:05:00.000Z",
});

function makeTaskRoom(id: string, overrides: Partial<HubRoom> = {}): HubRoom {
  return {
    ...GROUP_ROOM,
    id,
    kind: "task",
    parentRoomId: GROUP_ROOM.id,
    ownerUserId: ME.id,
    taskStatus: "open",
    ...overrides,
  };
}

function makeMessage(
  roomId: string,
  seq: number,
  text: string,
  overrides: Partial<SyncMessage> = {},
): SyncMessage {
  return {
    id: `msg-${seq}`,
    roomId,
    seq,
    clientMsgId: null,
    senderKind: "user",
    senderId: ME.id,
    msgType: "text",
    body: { text },
    replyToSeq: null,
    mentions: [],
    createdAt: "2026-11-27T01:01:00.000Z",
    ...overrides,
  };
}

function makeSyncDelta(overrides: Partial<SyncDeltaFrame> = {}): SyncDeltaFrame {
  return {
    type: "sync.delta",
    metadataCursor: "1:1:1",
    rooms: [GROUP_ROOM],
    members: [ME_MEMBER],
    actors: { users: [ME], agents: [] },
    messages: [],
    hasMore: false,
    ...overrides,
  };
}

function createHubFetchMock(extraRoutes?: HubRouteHandler): typeof fetch {
  let ticketSeq = 0;
  return vi.fn(async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? "GET";
    const custom = await extraRoutes?.(url, method, init);
    if (custom) return custom;
    if (url.pathname === "/api/hub/me") return jsonResponse(ME);
    if (url.pathname === "/api/hub/ws-ticket" && method === "POST") {
      ticketSeq += 1;
      return jsonResponse({
        ticket: `ws-ticket-${ticketSeq}`,
        expiresAt: "2026-11-27T02:00:30.000Z",
      });
    }
    return jsonResponse({ message: "not found" }, 404);
  });
}

const activeDisposers: Array<() => void> = [];

function createAuthedFixture(
  fetchImpl: typeof fetch,
  options?: { readonly manualTimers?: boolean },
) {
  const { auth, localStorage } = createAuthedWebClubAuth({ user: ME, fetchImpl });
  const sockets: FakeWebSocket[] = [];
  const pendingTimers = new Map<number, () => void>();
  const scheduledDelays: number[] = [];
  let nextTimerId = 1;
  const bridge = createWebClubHubBridge({
    auth,
    fetchImpl,
    createWebSocket: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
    ...(options?.manualTimers
      ? {
          setTimeoutImpl: ((callback: () => void, delay?: number) => {
            const id = nextTimerId++;
            pendingTimers.set(id, callback);
            if (typeof delay === "number") scheduledDelays.push(delay);
            return id as unknown as ReturnType<typeof setTimeout>;
          }) as typeof setTimeout,
          clearTimeoutImpl: ((id: ReturnType<typeof setTimeout>) => {
            pendingTimers.delete(id as unknown as number);
          }) as typeof clearTimeout,
        }
      : {}),
    nowIso: () => "2026-11-27T02:00:00.000Z",
    localStorage,
  });
  activeDisposers.push(() => bridge.dispose());
  const flushTimers = () => {
    const callbacks = [...pendingTimers.values()];
    pendingTimers.clear();
    for (const callback of callbacks) callback();
  };
  return { auth, bridge, sockets, flushTimers, scheduledDelays, localStorage };
}

async function connectWebBridge(options?: {
  readonly fetchImpl?: typeof fetch;
  readonly extraRoutes?: HubRouteHandler;
  readonly manualTimers?: boolean;
  readonly initialDelta?: Partial<SyncDeltaFrame> | false;
  readonly registerStore?: boolean;
}) {
  const fetchImpl = options?.fetchImpl ?? createHubFetchMock(options?.extraRoutes);
  const fixture = createAuthedFixture(
    fetchImpl,
    options?.manualTimers !== undefined ? { manualTimers: options.manualTimers } : undefined,
  );
  const session = await fixture.auth.getClubAuthSession();
  if (options?.registerStore) setClubHubBridgeForTest(fixture.bridge);
  const events: HubClientEvent[] = [];
  const unsub = fixture.bridge.onClubHubEvent((event) => events.push(event));
  activeDisposers.push(unsub);
  await vi.waitFor(() => expect(fixture.sockets).toHaveLength(1));
  const ws = fixture.sockets[0]!;
  ws.open();
  if (options?.initialDelta !== false) {
    ws.receive(makeSyncDelta(options?.initialDelta));
  }
  const dispose = () => {
    unsub();
    fixture.bridge.dispose();
  };
  return { ...fixture, fetchImpl, session, events, ws, unsub, dispose };
}

afterEach(() => {
  while (activeDisposers.length > 0) activeDisposers.pop()?.();
  setClubHubBridgeForTest(null);
  vi.useRealTimers();
});

describe("webClubHubBridge", () => {
  it("syncs rooms, approvals, live messages, streams, reactions, and mutations through same-origin HTTP/WS", async () => {
    let addedPeer = false;
    const { session, bridge, events, ws } = await connectWebBridge({
      initialDelta: false,
      extraRoutes: (url, method) => {
        if (url.pathname === "/api/hub/users") return jsonResponse({ users: [ME, PEER] });
        if (url.pathname === "/api/hub/agents") return jsonResponse({ agents: [MY_AGENT] });
        if (url.pathname === "/api/hub/rooms" && method === "POST") {
          return jsonResponse({ room: GROUP_ROOM });
        }
        if (url.pathname === `/api/hub/rooms/${GROUP_ROOM.id}` && method === "GET") {
          return jsonResponse({
            room: GROUP_ROOM,
            joined: true,
            members: [
              { ...ME_MEMBER, actor: ME },
              ...(addedPeer ? [{ ...PEER_MEMBER, actor: PEER }] : []),
            ],
          });
        }
        if (url.pathname === `/api/hub/rooms/${GROUP_ROOM.id}/members` && method === "POST") {
          addedPeer = true;
          return jsonResponse({ member: PEER_MEMBER });
        }
        if (url.pathname === `/api/hub/rooms/${GROUP_ROOM.id}/reactions` && method === "POST") {
          return jsonResponse({
            roomId: GROUP_ROOM.id,
            messageSeq: 1,
            actorKind: "user",
            actorId: ME.id,
            emoji: "👍",
            createdAt: "2026-11-27T02:01:00.000Z",
            active: true,
          });
        }
        return undefined;
      },
    });

    expect(session).toEqual({
      status: "authenticated",
      user: { name: ME.name, avatarUrl: null },
    });
    expect(ws.url).toBe("ws://localhost:5733/ws/client?ticket=ws-ticket-1");
    expect(ws.url).not.toContain("web-token-123");
    expect(ws.url).not.toContain("token=");
    expect(ws.sentFrames()[0]).toEqual({
      type: "sync.hello",
      protocolVersion: 5,
      features: ["roomPrefs", "agentDm"],
      metadataCursor: null,
      roomCursors: {},
    });

    const pendingApproval: HubAgentApproval = {
      id: "approval-1",
      roomId: GROUP_ROOM.id,
      requestSeq: 1,
      requesterUserId: PEER.id,
      agentId: MY_AGENT.id,
      ownerUserId: ME.id,
      status: "pending",
      decisionSeq: null,
      taskRoomId: null,
      scope: null,
      revokedAt: null,
      createdAt: "2026-11-27T01:02:00.000Z",
    };

    ws.receive(
      makeSyncDelta({
        actors: { users: [ME, PEER], agents: [MY_AGENT] },
        messages: [
          makeMessage(GROUP_ROOM.id, 1, "请助手一号看下构建", {
            senderId: PEER.id,
            mentions: [{ actorKind: "agent", actorId: MY_AGENT.id }],
          }),
        ],
        reactions: [],
        approvals: [pendingApproval],
      }),
    );

    expect(await bridge.getClubHubState()).toEqual({
      status: "connected",
      url: "https://staging.example.test/club",
      userId: ME.id,
      account: ME.account,
      memberId: ME.memberId,
    });
    expect(await bridge.listClubHubRooms()).toHaveLength(1);
    expect(await bridge.listClubHubApprovals!()).toEqual([
      expect.objectContaining({
        id: "approval-1",
        roomName: GROUP_ROOM.name,
        requesterName: PEER.name,
        agentName: MY_AGENT.name,
        requestText: "请助手一号看下构建",
      }),
    ]);

    // Wire into clubHubStore and test create room / add member / search / send message / reaction
    setClubHubBridgeForTest(bridge);
    const created = await createClubHubRoom({
      kind: "group",
      name: "产品研发群",
      visibility: "private",
    });
    expect(created.id).toBe(GROUP_ROOM.id);

    expect((await searchClubHubUsers({ q: "同事" })).map((u) => u.id)).toEqual([ME.id, PEER.id]);
    expect((await searchClubHubAgents({ q: "助手", owner: "me" })).map((a) => a.id)).toEqual([
      MY_AGENT.id,
    ]);

    await addClubHubMember({ roomId: GROUP_ROOM.id, actorKind: "user", actorId: PEER.id });
    const snapshot = await bridge.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id });
    expect(snapshot?.members.map((m) => m.actorId)).toEqual([ME.id, PEER.id]);

    const pending = await sendClubHubMessage({
      clientMsgId: "client-msg-1",
      roomId: GROUP_ROOM.id,
      msgType: "text",
      body: { text: "收到，马上处理" },
    });
    expect(pending.state).toBe("pending");
    expect(ws.sentFrames().at(-1)).toMatchObject({
      type: "msg.send",
      clientMsgId: "client-msg-1",
      roomId: GROUP_ROOM.id,
    });

    ws.receive({
      type: "msg.ack",
      clientMsgId: "client-msg-1",
      roomId: GROUP_ROOM.id,
      messageId: "msg-2",
      seq: 2,
      createdAt: "2026-11-27T02:02:00.000Z",
    });
    const afterAck = await bridge.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id });
    expect(afterAck?.messages.at(-1)).toMatchObject({
      id: "msg-2",
      seq: 2,
      state: "committed",
    });

    // Stream delta forwarding
    ws.receive({
      type: "stream.delta",
      roomId: GROUP_ROOM.id,
      runId: "run-1",
      agentId: MY_AGENT.id,
      delta: "正在分析日志…",
    });
    expect(events.some((event) => event.type === "stream.delta" && event.runId === "run-1")).toBe(
      true,
    );

    const reaction = await toggleClubHubReaction({
      roomId: GROUP_ROOM.id,
      messageSeq: 1,
      emoji: "👍",
    });
    expect(reaction.active).toBe(true);
  });

  it("expires browser auth session when /api/hub/ws-ticket returns 401", async () => {
    const fetchImpl = createHubFetchMock((url, method) => {
      if (url.pathname === "/api/hub/ws-ticket" && method === "POST") {
        return jsonResponse({ message: "unauthorized" }, 401);
      }
      return undefined;
    });

    const { auth, bridge, sockets } = createAuthedFixture(fetchImpl);
    await auth.getClubAuthSession();

    const authStates: string[] = [];
    const unsubAuth = auth.onClubAuthChanged((next) => authStates.push(next.status));
    const unsubHub = bridge.onClubHubEvent(() => undefined);
    activeDisposers.push(unsubAuth, unsubHub);

    await vi.waitFor(() => expect(authStates).toEqual(["signed-out"]));
    expect(sockets).toHaveLength(0);
    expect(auth.getCurrentHubSession()).toBeNull();
  });

  it("resends uncommitted messages and pending reads after disconnect without duplicating Hub-committed ones", async () => {
    const {
      bridge,
      sockets,
      flushTimers,
      ws: ws1,
    } = await connectWebBridge({
      manualTimers: true,
      initialDelta: {
        metadataCursor: "10:10:10",
        rooms: [{ ...GROUP_ROOM, lastSeq: 3 }],
        members: [{ ...ME_MEMBER, lastReadSeq: 1 }],
        messages: [makeMessage(GROUP_ROOM.id, 1, "初始消息")],
      },
    });

    // 发送两条消息：msg-uncommitted 断线前服务端未落库；msg-committed 服务端已落库但客户端未收到 msg.ack
    await bridge.sendClubHubMessage({
      clientMsgId: "msg-uncommitted",
      roomId: GROUP_ROOM.id,
      msgType: "text",
      body: { text: "未落库消息" },
    });
    await bridge.sendClubHubMessage({
      clientMsgId: "msg-committed",
      roomId: GROUP_ROOM.id,
      msgType: "text",
      body: { text: "已落库但丢确认" },
    });
    // 同时发一条已读更新并在 ack 前断线
    await bridge.markClubHubRoomRead({ roomId: GROUP_ROOM.id, lastReadSeq: 3 });

    expect(ws1.sentFrames().map((frame) => frame.type)).toEqual([
      "sync.hello",
      "msg.send",
      "msg.send",
      "room.read",
    ]);

    // 断线后触发重连
    ws1.close();
    flushTimers();

    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const ws2 = sockets[1]!;
    expect(ws2.url).toBe("ws://localhost:5733/ws/client?ticket=ws-ticket-2");
    ws2.open();

    // 重连 sync.delta：包含服务端已落库的 msg-committed (seq=4)，但不包含 msg-uncommitted，且服务端已读仍为 1
    ws2.receive(
      makeSyncDelta({
        metadataCursor: "11:11:11",
        rooms: [{ ...GROUP_ROOM, lastSeq: 4 }],
        members: [{ ...ME_MEMBER, lastReadSeq: 1 }],
        messages: [
          makeMessage(GROUP_ROOM.id, 4, "已落库但丢确认", {
            id: "server-msg-4",
            clientMsgId: "msg-committed",
            createdAt: "2026-11-27T02:01:00.000Z",
          }),
        ],
      }),
    );

    // 重连后：只重发未落库的 msg-uncommitted（保持原 clientMsgId）与未确认的 room.read，不重发已落库的 msg-committed
    expect(ws2.sentFrames()).toEqual([
      {
        type: "sync.hello",
        protocolVersion: 5,
        features: ["roomPrefs", "agentDm"],
        metadataCursor: "10:10:10",
        roomCursors: { [GROUP_ROOM.id]: 1 },
      },
      {
        type: "msg.send",
        clientMsgId: "msg-uncommitted",
        roomId: GROUP_ROOM.id,
        msgType: "text",
        body: { text: "未落库消息" },
      },
      {
        type: "room.read",
        roomId: GROUP_ROOM.id,
        lastReadSeq: 3,
      },
    ]);

    // 收到重发消息的 msg.ack 与已读确认后，两条消息均变为 committed 且已读结算
    ws2.receive({
      type: "msg.ack",
      clientMsgId: "msg-uncommitted",
      roomId: GROUP_ROOM.id,
      messageId: "server-msg-5",
      seq: 5,
      createdAt: "2026-11-27T02:02:00.000Z",
    });
    ws2.receive({ type: "room.read.ack", roomId: GROUP_ROOM.id, lastReadSeq: 3 });

    const snapshot = await bridge.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id });
    expect(
      snapshot?.messages.map((item) => ({
        clientMsgId: item.clientMsgId,
        seq: item.seq,
        state: item.state,
      })),
    ).toEqual([
      { clientMsgId: null, seq: 1, state: "committed" },
      { clientMsgId: "msg-committed", seq: 4, state: "committed" },
      { clientMsgId: "msg-uncommitted", seq: 5, state: "committed" },
    ]);

    const original = {
      roomId: GROUP_ROOM.id,
      clientMsgId: "manual-retry",
      msgType: "text" as const,
      body: { text: "@验收 Agent 重试" },
      replyToSeq: 1,
      mentions: [{ actorKind: "agent" as const, actorId: "agent-retry" }],
    };
    await bridge.sendClubHubMessage(original);
    ws2.receive({
      type: "error",
      roomId: GROUP_ROOM.id,
      requestId: original.clientMsgId,
      code: "forbidden",
      message: "暂时无法发送",
    });
    const retried = await bridge.retryClubHubMessage(original);
    expect(retried).toMatchObject({ ...original, state: "pending" });
    expect(ws2.sentFrames().at(-1)).toEqual({ type: "msg.send", ...original });
    ws2.receive({
      type: "msg.ack",
      roomId: GROUP_ROOM.id,
      clientMsgId: original.clientMsgId,
      messageId: "server-msg-6",
      seq: 6,
      createdAt: "2026-11-27T02:03:00.000Z",
    });
    const refreshed = await bridge.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id });
    expect(
      refreshed?.messages.filter((item) => item.clientMsgId === original.clientMsgId),
    ).toMatchObject([{ ...original, state: "committed" }]);
  });

  it("keeps unsent messages across a page reload and resends them once reconnected", async () => {
    const {
      auth,
      bridge,
      fetchImpl,
      sockets,
      localStorage,
      ws: ws1,
      dispose,
    } = await connectWebBridge({
      manualTimers: true,
      initialDelta: { metadataCursor: "10:10:10", rooms: [{ ...GROUP_ROOM, lastSeq: 0 }] },
    });

    // 连接已断但浏览器还没察觉时发出的消息，随后用户刷新了页面。
    ws1.readyState = 3;
    await bridge.sendClubHubMessage({
      clientMsgId: "offline-msg",
      roomId: GROUP_ROOM.id,
      msgType: "text",
      body: { text: "离线时发的" },
    });
    dispose();

    const reloaded = createWebClubHubBridge({
      auth,
      fetchImpl,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      nowIso: () => "2026-11-27T02:00:00.000Z",
      localStorage,
    });
    const unsubReloaded = reloaded.onClubHubEvent(() => undefined);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const ws2 = sockets[1]!;
    ws2.open();
    ws2.receive(
      makeSyncDelta({ metadataCursor: "11:11:11", rooms: [{ ...GROUP_ROOM, lastSeq: 0 }] }),
    );
    await vi.waitFor(() =>
      expect(ws2.sentFrames("msg.send")).toMatchObject([
        { clientMsgId: "offline-msg", body: { text: "离线时发的" } },
      ]),
    );
    expect(
      (await reloaded.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id }))?.messages,
    ).toMatchObject([{ clientMsgId: "offline-msg", state: "pending" }]);
    unsubReloaded();
    reloaded.dispose();
  });

  it("omits caught-up closed task rooms from reconnect cursors and resyncs one that woke up", async () => {
    const task = makeTaskRoom("task-done", { taskStatus: "done", lastSeq: 1 });
    const taskMsg = (roomId: string, seq: number) =>
      makeMessage(roomId, seq, "历史", { id: `${roomId}-${seq}` });

    const {
      sockets,
      flushTimers,
      events,
      ws: ws1,
    } = await connectWebBridge({
      manualTimers: true,
      initialDelta: {
        metadataCursor: "10:10:10",
        rooms: [{ ...GROUP_ROOM, lastSeq: 1 }, task],
        messages: [taskMsg(GROUP_ROOM.id, 1), taskMsg(task.id, 1)],
      },
    });

    ws1.close();
    flushTimers();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    const ws2 = sockets[1]!;
    events.length = 0;
    ws2.open();
    expect(ws2.sentFrames()[0]).toEqual({
      type: "sync.hello",
      protocolVersion: 5,
      features: ["roomPrefs", "agentDm"],
      metadataCursor: "10:10:10",
      roomCursors: { [GROUP_ROOM.id]: 1 },
    });
    // Hub 只回省略房间的房间行，客户端带上本地游标补取消息。
    ws2.receive(
      makeSyncDelta({
        metadataCursor: "11:11:11",
        rooms: [{ ...task, lastSeq: 2 }],
        members: [],
        actors: { users: [], agents: [] },
      }),
    );
    expect(ws2.sentFrames()[1]).toEqual({
      type: "sync.hello",
      protocolVersion: 5,
      features: ["roomPrefs", "agentDm"],
      metadataCursor: "11:11:11",
      roomCursors: { [GROUP_ROOM.id]: 1, [task.id]: 1 },
    });
    ws2.receive(
      makeSyncDelta({
        metadataCursor: "11:11:11",
        rooms: [],
        members: [],
        actors: { users: [], agents: [] },
        messages: [taskMsg(task.id, 2)],
      }),
    );
    // 两页补齐只通知一次，覆盖本轮触及的房间。
    const notified = events.filter(({ type }) => type === "rooms" || type === "sync");
    expect(notified).toEqual([
      { type: "rooms", rooms: [expect.objectContaining({ id: task.id })] },
      { type: "sync", roomIds: [task.id] },
    ]);
  });

  it("retries and reconnects after a /api/hub/ws-ticket request times out", async () => {
    let ticketAttempts = 0;
    const fetchImpl = createHubFetchMock((url, method, init) => {
      if (url.pathname === "/api/hub/ws-ticket" && method === "POST") {
        ticketAttempts += 1;
        if (ticketAttempts === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return jsonResponse({
          ticket: "ws-ticket-recovered",
          expiresAt: "2026-11-27T02:00:30.000Z",
        });
      }
      return undefined;
    });

    const { auth, bridge, sockets, flushTimers } = createAuthedFixture(fetchImpl, {
      manualTimers: true,
    });
    await auth.getClubAuthSession();

    const states: string[] = [];
    activeDisposers.push(
      bridge.onClubHubEvent((event) => {
        if (event.type === "state") states.push(event.state.status);
      }),
    );

    expect(ticketAttempts).toBe(1);
    expect(sockets).toHaveLength(0);

    // 触发首次取票超时（10s 定时器）
    flushTimers();
    await vi.waitFor(() => expect(states).toContain("disconnected"));

    // 触发退避重连定时器，二次取票成功并自动建连
    flushTimers();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(ticketAttempts).toBe(2);
    expect(sockets[0]!.url).toBe("ws://localhost:5733/ws/client?ticket=ws-ticket-recovered");

    sockets[0]!.open();
    sockets[0]!.receive(makeSyncDelta({ metadataCursor: "12:12:12" }));
    expect((await bridge.getClubHubState()).status).toBe("connected");
  });

  it("keeps status disconnected without oscillating to connecting across repeated reconnect failures", async () => {
    let ticketAttempts = 0;
    const fetchImpl = createHubFetchMock((url, method) => {
      if (url.pathname === "/api/hub/ws-ticket" && method === "POST") {
        ticketAttempts += 1;
        if (ticketAttempts <= 3) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return jsonResponse({
          ticket: "ws-ticket-back",
          expiresAt: "2026-11-27T02:00:30.000Z",
        });
      }
      return undefined;
    });

    const { auth, bridge, sockets, flushTimers } = createAuthedFixture(fetchImpl, {
      manualTimers: true,
    });
    await auth.getClubAuthSession();

    const statuses: string[] = [];
    activeDisposers.push(
      bridge.onClubHubEvent((event) => {
        if (event.type === "state") statuses.push(event.state.status);
      }),
    );

    // 首次建连先进入 connecting，第 1 次失败进入 disconnected。
    await vi.waitFor(() => expect(ticketAttempts).toBe(1));
    await vi.waitFor(() => expect(statuses).toEqual(["connecting", "disconnected"]));

    // 第 2、3 次退避重试仍失败：状态保持 disconnected，不反复切回 connecting。
    const flushReconnect = async (expectedAttempt: number) => {
      await vi.waitFor(() => {
        flushTimers();
        expect(ticketAttempts).toBe(expectedAttempt);
      });
    };
    await flushReconnect(2);
    await flushReconnect(3);
    expect(statuses).toEqual(["connecting", "disconnected"]);

    // 第 4 次重试取票成功并完成 sync.delta，一次性切回 connected 且清空 error。
    await vi.waitFor(() => {
      flushTimers();
      expect(sockets).toHaveLength(1);
    });
    expect(statuses).toEqual(["connecting", "disconnected"]);
    sockets[0]!.open();
    sockets[0]!.receive(makeSyncDelta({ metadataCursor: "12:12:12" }));
    expect(statuses).toEqual(["connecting", "disconnected", "connected"]);
    expect(await bridge.getClubHubState()).toMatchObject({ status: "connected" });
    expect((await bridge.getClubHubState()).error).toBeUndefined();
  });

  it("drops room.read on internal error without closing socket and preserves backoff across short-lived connects", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    let nowMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const { bridge, sockets, flushTimers, scheduledDelays } = await connectWebBridge({
        manualTimers: true,
        initialDelta: {
          rooms: [{ ...GROUP_ROOM, lastSeq: 6 }],
          members: [makeMember(GROUP_ROOM.id, ME.id, "user", { lastReadSeq: 1 })],
        },
      });
      const ws1 = sockets[0]!;
      await bridge.markClubHubRoomRead({ roomId: GROUP_ROOM.id, lastReadSeq: 6 });
      expect(ws1.sentFrames().at(-1)).toEqual({
        type: "room.read",
        roomId: GROUP_ROOM.id,
        lastReadSeq: 6,
      });

      // room.read 触发 internal 错误不得关闭连接，也不得留在队列反复重发。
      ws1.receive({
        type: "error",
        code: "internal",
        message: "服务处理请求失败",
        roomId: GROUP_ROOM.id,
      });
      expect(ws1.readyState).toBe(1);
      expect((await bridge.getClubHubState()).status).toBe("connected");

      // 连上仅 50ms 就断开：退避不重置，依次增长 250 -> 500 -> 1000。
      scheduledDelays.length = 0;
      nowMs += 50;
      ws1.close();
      expect(scheduledDelays.at(-1)).toBe(250);

      flushTimers();
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      sockets[1]!.open();
      sockets[1]!.receive(makeSyncDelta({ metadataCursor: "2:2:2" }));
      // 已丢弃的毒丸 room.read 不会在重连后重发。
      expect(sockets[1]!.sentFrames().filter((frame) => frame.type === "room.read")).toEqual([]);

      nowMs += 50;
      sockets[1]!.close();
      expect(scheduledDelays.at(-1)).toBe(500);

      // 稳定连接 >= 5s 后再断开：退避重置回 250。
      flushTimers();
      await vi.waitFor(() => expect(sockets).toHaveLength(3));
      sockets[2]!.open();
      sockets[2]!.receive(makeSyncDelta({ metadataCursor: "3:3:3" }));
      nowMs += 6_000;
      sockets[2]!.close();
      expect(scheduledDelays.at(-1)).toBe(250);
    } finally {
      randomSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it("keeps group ownership and prunes cached history after an offline rejoin", async () => {
    const roomId = GROUP_ROOM.id;
    const { bridge, ws } = await connectWebBridge({
      initialDelta: {
        members: [ME_MEMBER, makeMember(roomId, MY_AGENT.id, "agent")],
        actors: { users: [ME], agents: [MY_AGENT] },
        messages: [makeMessage(roomId, 1, "旧消息")],
      },
    });
    expect((await bridge.listClubHubRooms())[0]?.memberAgentOwnerUserIds).toEqual([ME.id]);
    expect((await bridge.getClubHubRoomSnapshot({ roomId }))?.messages).toHaveLength(1);
    ws.receive(makeSyncDelta({ members: [{ ...ME_MEMBER, visibleFromSeq: 2, lastReadSeq: 1 }] }));
    expect((await bridge.getClubHubRoomSnapshot({ roomId }))?.messages).toEqual([]);
  });
  it("populates memberAgentOwnerUserIds on task room summaries from direct agent members", async () => {
    const collabUser: HubUser = { ...PEER, id: "user-collab", name: "协作同事" };
    const collabAgent: HubAgent = {
      ...MY_AGENT,
      id: "agent-collab",
      ownerUserId: collabUser.id,
      name: "协作助手",
    };
    const peerAgent: HubAgent = {
      ...MY_AGENT,
      id: "agent-peer",
      ownerUserId: PEER.id,
      name: "他人助手",
    };
    const taskRoom = makeTaskRoom("task-owners", { assigneeAgentId: peerAgent.id, taskNumber: 14 });

    const { bridge } = await connectWebBridge({
      initialDelta: {
        metadataCursor: "20:20:20",
        rooms: [GROUP_ROOM, taskRoom],
        members: [
          ME_MEMBER,
          PEER_MEMBER,
          makeMember(taskRoom.id, peerAgent.id, "agent", { joinedAt: "2026-11-27T01:10:00.000Z" }),
          makeMember(taskRoom.id, collabAgent.id, "agent", {
            joinedAt: "2026-11-27T01:11:00.000Z",
          }),
        ],
        actors: { users: [ME, PEER, collabUser], agents: [peerAgent, collabAgent] },
      },
    });

    const summaries = await bridge.listClubHubRooms();
    const groupSummary = summaries.find((room) => room.id === GROUP_ROOM.id);
    const taskSummary = summaries.find((room) => room.id === taskRoom.id);
    expect(groupSummary?.memberAgentOwnerUserIds).toBeUndefined();
    expect(taskSummary?.assigneeOwnerUserId).toBe(PEER.id);
    expect(taskSummary?.memberAgentOwnerUserIds).toEqual([PEER.id, collabUser.id].toSorted());
  });

  it("preserves HTTP 409 conflict memory payload and evicts rooms on room.left / memory.updated", async () => {
    const serverLatest = {
      content: "最新版本内容",
      version: 3,
      updatedAt: "2026-11-27T02:05:00.000Z",
      updatedBy: ME.id,
    };
    const childTask = makeTaskRoom("task-direct-member", {
      assigneeAgentId: MY_AGENT.id,
      taskNumber: 21,
    });

    const { bridge, events, ws } = await connectWebBridge({
      extraRoutes: (url, method) => {
        if (url.pathname === "/api/hub/owner-memory" && method === "PUT") {
          return jsonResponse({ code: "conflict", message: "版本冲突", memory: serverLatest }, 409);
        }
        if (url.pathname === `/api/hub/rooms/${GROUP_ROOM.id}` && method === "GET") {
          return jsonResponse({
            room: { ...GROUP_ROOM, visibility: "public" },
            joined: false,
            members: [],
          });
        }
        return undefined;
      },
      initialDelta: {
        metadataCursor: "20:20:20",
        rooms: [GROUP_ROOM, childTask],
        members: [
          ME_MEMBER,
          makeMember(childTask.id, ME.id, "user", { joinedAt: "2026-11-27T01:10:00.000Z" }),
        ],
        actors: { users: [ME], agents: [MY_AGENT] },
      },
    });
    expect(await bridge.listClubHubRooms()).toHaveLength(2);

    const conflict = await bridge.putClubHubOwnerMemory!({
      content: "本地草稿",
      expectedVersion: 2,
    });
    expect(conflict).toEqual({
      code: "conflict",
      message: "版本冲突",
      memory: serverLatest,
    });

    ws.receive({
      type: "memory.updated",
      scope: "owner",
      scopeId: ME.id,
      version: 3,
    });
    expect(events).toContainEqual({
      type: "memory.updated",
      scope: "owner",
      scopeId: ME.id,
      version: 3,
    });

    ws.receive({ type: "room.left", roomId: GROUP_ROOM.id });
    expect((await bridge.listClubHubRooms()).map((room) => room.id)).toEqual([childTask.id]);
    // 公开群退出后刷新目录返回 joined=false 时不能写回已加入缓存。
    expect(await bridge.getClubHubRoomSnapshot({ roomId: GROUP_ROOM.id })).toBeNull();
    expect((await bridge.listClubHubRooms()).map((room) => room.id)).toEqual([childTask.id]);

    ws.receive({ type: "room.left", roomId: childTask.id });
    expect(await bridge.listClubHubRooms()).toEqual([]);
  });

  it("shows a colleague's agent DM with the owner's name, forwards outreach updates and unblocks with DELETE", async () => {
    const calls: Array<{ path: string; method: string }> = [];
    const peerAgent: HubAgent = {
      ...MY_AGENT,
      id: "agent-peer",
      ownerUserId: PEER.id,
      name: "小甲",
    };
    const agentDm: HubRoom = {
      ...GROUP_ROOM,
      id: "dm-agent-1",
      kind: "dm_agent",
      name: null,
      description: null,
      ownerUserId: PEER.id,
      outreach: {
        id: "o-1",
        ownerUserId: PEER.id,
        agentId: peerAgent.id,
        open: true,
        maxTurns: 15,
        usedTurns: 4,
        expiresAt: "2026-11-28T00:00:00.000Z",
      },
    };

    const { bridge, events, ws } = await connectWebBridge({
      extraRoutes: (url, method) => {
        calls.push({ path: url.pathname, method });
        if (url.pathname === "/api/hub/agents/agent-peer/outreach-block") {
          return jsonResponse({ agentId: "agent-peer", blocked: false });
        }
        return undefined;
      },
      initialDelta: {
        metadataCursor: "30:30:30",
        rooms: [agentDm],
        members: [makeMember(agentDm.id, ME.id), makeMember(agentDm.id, peerAgent.id, "agent")],
        // Hub 额外带上 Owner 的资料（Owner 不是成员）。
        actors: { users: [ME, PEER], agents: [peerAgent] },
      },
    });

    const [summary] = await bridge.listClubHubRooms();
    expect(summary?.kind).toBe("dm_agent");
    expect(summary?.members.find((member) => member.actorKind === "agent")).toMatchObject({
      name: "小甲",
      ownerName: PEER.name,
    });

    const outreach = {
      id: "o-2",
      roomId: "dm-agent-2",
      ownerUserId: ME.id,
      agentId: MY_AGENT.id,
      targetUserId: PEER.id,
      state: "done",
      endReason: "goal",
      goal: "约周五评审",
      openingText: "你好",
      maxTurns: 15,
      usedTurns: 3,
      expiresAt: "2026-11-28T00:00:00.000Z",
      modelSelection: null,
      summary: "周五可以",
      flagged: null,
      startSeq: 1,
      createdAt: "2026-11-27T00:00:00.000Z",
      endedAt: "2026-11-27T01:00:00.000Z",
      updatedAt: "2026-11-27T01:00:00.000Z",
    } as const;
    ws.receive({ type: "outreach.updated", outreach });
    expect(events).toContainEqual({ type: "outreach", outreach });

    expect(await bridge.requestClubHubOutreach!({ op: "unblock", agentId: "agent-peer" })).toEqual({
      agentId: "agent-peer",
      blocked: false,
    });
    expect(calls).toContainEqual({
      path: "/api/hub/agents/agent-peer/outreach-block",
      method: "DELETE",
    });
  });

  it("sending one message wakes the room twice: optimistic insert and ack, not the echoed msg.new", async () => {
    vi.useFakeTimers();
    const { events, ws } = await connectWebBridge({
      registerStore: true,
      extraRoutes: (url) => {
        if (url.pathname === `/api/hub/rooms/${GROUP_ROOM.id}`) {
          return jsonResponse({
            room: GROUP_ROOM,
            joined: true,
            members: [{ ...ME_MEMBER, actor: ME }],
          });
        }
        return undefined;
      },
    });
    const roomListener = vi.fn();
    const globalListener = vi.fn();
    const unsubscribeGlobal = subscribeClubHubGlobalForTest(globalListener);
    const unsubscribeRoom = subscribeClubHubRoomSnapshotForTest(GROUP_ROOM.id, roomListener);
    await refreshClubHubRoomSnapshotForTest(GROUP_ROOM.id);
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest(GROUP_ROOM.id)).not.toBeNull());
    await vi.advanceTimersByTimeAsync(200);
    roomListener.mockClear();
    globalListener.mockClear();
    events.length = 0;

    await sendClubHubMessage({
      roomId: GROUP_ROOM.id,
      clientMsgId: "client-1",
      msgType: "text",
      body: { text: "hi" },
      mentions: [],
    });
    ws.receive({
      type: "msg.ack",
      roomId: GROUP_ROOM.id,
      clientMsgId: "client-1",
      messageId: "msg-2",
      seq: 2,
      createdAt: "2026-11-27T02:00:01.000Z",
    });
    // Hub 会把同一条消息再以 msg.new 推回给发送方。
    ws.receive({
      type: "msg.new",
      message: makeMessage(GROUP_ROOM.id, 2, "hi", {
        clientMsgId: "client-1",
        createdAt: "2026-11-27T02:00:01.000Z",
      }),
    });
    await vi.advanceTimersByTimeAsync(200);

    expect({
      bridgeEvents: events.length,
      roomSnapshotNotifications: roomListener.mock.calls.length,
      globalNotifications: globalListener.mock.calls.length,
    }).toEqual({
      bridgeEvents: 4,
      roomSnapshotNotifications: 2,
      globalNotifications: 2,
    });
    expect(getClubHubRoomSnapshotForTest(GROUP_ROOM.id)?.messages).toMatchObject([
      { id: "msg-2", seq: 2, state: "committed" },
    ]);
    unsubscribeRoom();
    unsubscribeGlobal();
  });

  it("carries non-member cross-owner agent actors from msg.new into live dm_human snapshots", async () => {
    const dmRoom: HubRoom = {
      ...GROUP_ROOM,
      id: "dm-peer",
      kind: "dm_human",
      name: null,
      lastSeq: 1,
    };
    const dmMembers = [
      makeMember(dmRoom.id, ME.id, "user", { lastReadSeq: 1 }),
      makeMember(dmRoom.id, PEER.id, "user", { lastReadSeq: 1 }),
    ];

    const { bridge, ws } = await connectWebBridge({
      registerStore: true,
      extraRoutes: (url) => {
        if (url.pathname === `/api/hub/rooms/${dmRoom.id}`) {
          return jsonResponse({
            room: dmRoom,
            joined: true,
            members: [
              { ...dmMembers[0]!, actor: ME },
              { ...dmMembers[1]!, actor: PEER },
            ],
          });
        }
        if (url.pathname === `/api/hub/rooms/${dmRoom.id}/messages`) {
          return jsonResponse({ messages: [], hasMore: false });
        }
        return undefined;
      },
      initialDelta: {
        rooms: [dmRoom],
        members: dmMembers,
        actors: { users: [ME, PEER], agents: [] },
      },
    });
    await refreshClubHubRoomSnapshotForTest(dmRoom.id);
    await vi.waitFor(() => expect(getClubHubRoomSnapshotForTest(dmRoom.id)).not.toBeNull());

    const peerAgent: HubAgent = {
      ...MY_AGENT,
      id: "f04c2fe3-c78b-48b9-83d8-37f202329dd9",
      ownerUserId: PEER.id,
      nodeId: "node-peer",
      name: "Claude-乐迪",
      description: "",
      avatarUrl: "https://example.com/ledi.png",
      updatedAt: "2026-12-08T09:54:00.000Z",
    };
    ws.receive({
      type: "msg.new",
      message: makeMessage(dmRoom.id, 2, "吴桐你好，想问下你是否同意", {
        id: "msg-cross-agent-1",
        clientMsgId: "cross-agent-1",
        senderKind: "agent",
        senderId: peerAgent.id,
        createdAt: "2026-12-08T09:54:00.000Z",
      }),
      actors: { users: [], agents: [peerAgent] },
    });

    const expectedAgent = [
      expect.objectContaining({
        id: peerAgent.id,
        name: "Claude-乐迪",
        avatarUrl: "https://example.com/ledi.png",
      }),
    ];
    expect(getClubHubRoomSnapshotForTest(dmRoom.id)?.actors?.agents).toEqual(expectedAgent);
    const refreshed = await bridge.getClubHubRoomSnapshot({ roomId: dmRoom.id });
    expect(refreshed?.actors?.agents).toEqual(expectedAgent);
  });

  it("跨 Owner 无群外派审批：实时 approval.updated 落入缓存，审批后不再复活为 pending", async () => {
    const outreachApproval = {
      id: "appr-outreach-web-1",
      roomId: "dm-agent-unjoined",
      requestSeq: 1,
      requesterUserId: "user-alice",
      agentId: "agent-xiaoma",
      ownerUserId: ME.id,
      status: "pending" as const,
      decisionSeq: null,
      taskRoomId: null,
      scope: null,
      revokedAt: null,
      outreach: {
        id: "outreach-web-1",
        mode: "outreach" as const,
        maxTurns: 5,
        ttlMs: 3_600_000,
        sourceAgentId: "agent-a",
        sourceAgentName: "A酱",
        requesterName: "吴桐",
        openingText: "想对齐一下审批接口",
      },
      createdAt: "2026-12-11T08:00:00.000Z",
    };
    const { bridge, ws, events } = await connectWebBridge({
      registerStore: true,
      initialDelta: {
        metadataCursor: "1:0:",
        rooms: [],
        members: [],
        actors: { users: [], agents: [] },
        messages: [],
      },
      extraRoutes: (url) => {
        if (
          url.pathname ===
          `/api/hub/rooms/${outreachApproval.roomId}/approvals/${outreachApproval.id}`
        ) {
          return jsonResponse({
            approval: { ...outreachApproval, status: "approved", scope: "thread" },
            taskRoom: null,
          });
        }
        return undefined;
      },
    });
    // 实时下发无群外派审批，应直接进入缓存并发出事件。
    ws.receive({ type: "approval.updated", approval: outreachApproval });
    expect(await bridge.listClubHubApprovals!()).toEqual([
      expect.objectContaining({
        id: outreachApproval.id,
        requesterName: "吴桐",
        requestText: "想对齐一下审批接口",
        status: "pending",
      }),
    ]);

    // 批准后缓存应同步更新为 approved，不会在下次 listClubHubApprovals 复活为 pending。
    await bridge.decideClubHubApproval!({
      roomId: outreachApproval.roomId,
      approvalId: outreachApproval.id,
      decision: "approved",
      scope: "thread",
    });
    expect(await bridge.listClubHubApprovals!()).toEqual([
      expect.objectContaining({
        id: outreachApproval.id,
        status: "approved",
        scope: "thread",
      }),
    ]);
    expect(events).toContainEqual({
      type: "approval.updated",
      approval: expect.objectContaining({ id: outreachApproval.id, status: "approved" }),
    });
  });

  it("appends ?variant=thumbnail and aborts in-flight reads via cancelClubHubAttachmentRead", async () => {
    const seenUrls: string[] = [];
    let abortedSignal: AbortSignal | undefined;
    const fetchImpl = createHubFetchMock((url, _method, init) => {
      if (!url.pathname.includes("/attachments/")) return undefined;
      seenUrls.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/att-cancel")) {
        abortedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 });
    });
    const { auth, bridge } = createAuthedFixture(fetchImpl);
    await auth.getClubAuthSession();

    const bytes = await bridge.readClubHubAttachment({
      roomId: "room-1",
      attachmentId: "att-thumb",
      variant: "thumbnail",
    });
    expect(Array.from(bytes)).toEqual([0xff, 0xd8, 0xff]);
    expect(seenUrls).toContain("/api/hub/rooms/room-1/attachments/att-thumb?variant=thumbnail");

    const inflight = bridge.readClubHubAttachment({
      roomId: "room-1",
      attachmentId: "att-cancel",
      requestId: "req-cancel-1",
    });
    await vi.waitFor(() => expect(abortedSignal).toBeDefined());
    await bridge.cancelClubHubAttachmentRead!("req-cancel-1");
    expect(abortedSignal?.aborted).toBe(true);
    await expect(inflight).rejects.toThrow();
    bridge.dispose();
  });
});
