import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-constants",()=>({ default:{expoConfig:{extra:{}}} }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn().mockResolvedValue(undefined),
  deleteItemAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: vi.fn(),
}));
const appStateState = vi.hoisted(() => ({
  currentState: "active",
  listeners: new Set<(nextState: string) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appStateState.currentState;
    },
    addEventListener: vi.fn((_event: string, listener: (nextState: string) => void) => {
      appStateState.listeners.add(listener);
      return {
        remove: () => {
          appStateState.listeners.delete(listener);
        },
      };
    }),
  },
}));

const expireClubSessionMock = vi.fn().mockResolvedValue(true);

// 统计房间摘要重算次数（每个房间摘要调用一次 summarizeRoomMembers）。
const summaryCounter = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@t3tools/client-runtime/club-hub-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/club-hub-sync")>();
  return {
    ...actual,
    summarizeRoomMembers: (...args: Parameters<typeof actual.summarizeRoomMembers>) => {
      summaryCounter.calls += 1;
      return actual.summarizeRoomMembers(...args);
    },
  };
});

vi.mock("./clubAccountAuth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./clubAccountAuth")>();
  return {
    ...actual,
    expireClubSession: (...args: Parameters<typeof actual.expireClubSession>) =>
      expireClubSessionMock(...args),
  };
});

import type { ClubAccountSession } from "./clubAccountAuth";
import {
  applyClubHubSessionForTest,
  cancelQueuedClubHubMessage,
  clubHubOutreaches,
  createClubHubRoom,
  discardClubHubMessage,
  emitMobileNetworkStateForTest,
  flushClubHubOutboxMutationsForTest,
  getClubHubHealthForTest,
  readClubHubAttachment,
  getClubHubOutreachForTest,
  getClubHubActiveStreamRoomIdsForTest,
  getClubHubRoomLoadErrorForTest,
  getClubHubRoomSnapshotForTest,
  getClubHubRoomsSnapshotForTest,
  getClubHubRoomIndicatorsForTest,
  getClubHubRoomStreamsForTest,
  getClubHubStateForTest,
  getClubHubKnownUser,
  searchClubHubUsers,
  HUB_INACTIVE_ROOM_MESSAGE_LIMIT,
  HUB_STREAM_TEXT_MAX_CHARS,
  installClubHubSync,
  markClubHubRoomRead,
  refreshClubHubRoom,
  resetClubHubClientForTest,
  retryClubHubMessage,
  sendClubHubMessage,
  setClubHubOutboxStorageForTest,
  subscribeActiveClubHubRoomForTest,
  subscribeActiveStreamRoomsForTest,
  subscribeClubHubRoomStreamsForTest,
} from "./clubHubClient";
import type { ClubHubOutboxStorage, HubOutboxEntry } from "./clubHubOutbox";
import {
  FakeWebSocket,
  makeClubAccountSession,
  makeHubMessage,
  makeHubRoom,
} from "./clubTestFixtures";

const sessionA = makeClubAccountSession({
  token: "token-a",
  user: { id: "user-a", name: "账号A", account: "user_a" },
});

const sessionB = makeClubAccountSession({
  token: "token-b",
  user: { id: "user-b", name: "账号B", account: "user_b" },
});

const makeRoom = (id: string, name: string, lastSeq = 0) =>
  makeHubRoom({ id, name, ownerUserId: "user-a", lastSeq });

const makeMessage = (
  roomId: string,
  seq: number,
  text: string,
  clientMsgId: string | null = null,
) =>
  makeHubMessage({
    roomId,
    seq,
    clientMsgId,
    senderId: "user-a",
    body: { text },
    createdAt: `2026-11-23T00:00:0${seq}.000Z`,
  });

function makeMember(
  roomId: string,
  actorId: string,
  actorKind: "user" | "agent" = "user",
  overrides: { lastReadSeq?: number; joinedAt?: string; actor?: unknown } = {},
) {
  return {
    roomId,
    actorKind,
    actorId,
    lastReadSeq: 0,
    joinedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

function makeAgent(
  id: string,
  ownerUserId: string,
  overrides: {
    nodeId?: string;
    name?: string;
    description?: string;
    avatarUrl?: string | null;
    status?: "online" | "offline" | "idle";
    mentionable?: boolean;
    updatedAt?: string;
  } = {},
) {
  return {
    id,
    ownerUserId,
    nodeId: `node-${ownerUserId.replace(/^user-/, "")}`,
    name: id,
    description: "",
    avatarUrl: null,
    status: "online" as const,
    mentionable: true,
    updatedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

type SyncDeltaOverrides = {
  metadataCursor?: string;
  hasMore?: boolean;
  actors?: { users: unknown[]; agents: unknown[] };
  rooms?: unknown[];
  members?: unknown[];
  messages?: unknown[];
  reactions?: unknown[];
  approvals?: unknown[];
};

function makeSyncDelta(overrides: SyncDeltaOverrides = {}) {
  return {
    type: "sync.delta" as const,
    metadataCursor: "1:0:",
    hasMore: false,
    actors: { users: [sessionA.user], agents: [] },
    rooms: [],
    members: [],
    messages: [],
    reactions: [],
    approvals: [],
    ...overrides,
  };
}

function openSyncedClient(delta?: SyncDeltaOverrides, session: ClubAccountSession = sessionA) {
  applyClubHubSessionForTest(session);
  const ws = FakeWebSocket.instances.at(-1)!;
  ws.open();
  if (delta) ws.receive(makeSyncDelta(delta));
  return ws;
}

function sentFrames<T extends { type: string } = Record<string, unknown> & { type: string }>(
  ws: FakeWebSocket,
  type?: string,
): T[] {
  const frames = ws.sent.map((raw) => JSON.parse(raw) as T);
  return type ? frames.filter((frame) => frame.type === type) : frames;
}

function emitAppState(nextState: string) {
  appStateState.currentState = nextState;
  for (const listener of appStateState.listeners) listener(nextState);
}

// directory 同步后未打开房间的最新一条预览补拉（limit=1）。
const EMPTY_PREVIEW_TAIL = { messages: [], hasMore: false };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMemoryOutboxStorage(initial: ReadonlyArray<HubOutboxEntry> = []) {
  const store = new Map<string, HubOutboxEntry>(
    initial.map((entry) => [`${entry.hubUrl}::${entry.userId}::${entry.clientMsgId}`, entry]),
  );
  const storage: ClubHubOutboxStorage = {
    load: async ({ hubUrl, userId }) =>
      [...store.values()]
        .filter((entry) => entry.hubUrl === hubUrl && entry.userId === userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    write: async (entry) => {
      store.set(`${entry.hubUrl}::${entry.userId}::${entry.clientMsgId}`, entry);
    },
    remove: async ({ hubUrl, userId, clientMsgId }) => {
      store.delete(`${hubUrl}::${userId}::${clientMsgId}`);
    },
  };
  return { store, storage };
}

async function flushMicrotaskTicks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function flushMicrotasks(turns = 4) {
  await flushClubHubOutboxMutationsForTest();
  await flushMicrotaskTicks(turns);
  await flushClubHubOutboxMutationsForTest();
  await Promise.resolve();
}

describe("clubHubClient", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    expireClubSessionMock.mockClear();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    resetClubHubClientForTest();
    setClubHubOutboxStorageForTest(createMemoryOutboxStorage().storage);
  });

  afterEach(() => {
    resetClubHubClientForTest();
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("keeps exact ID matches available for task search only in the resolving session", async () => {
    const user = { ...sessionB.user, id: "e0000000-0000-4000-8000-000000000001", name: "测试甲" };
    globalThis.fetch = vi.fn(async () => jsonResponse({ users: [user] })) as typeof fetch;
    applyClubHubSessionForTest(sessionA);
    await searchClubHubUsers({ q: user.name });
    expect(getClubHubKnownUser(user.id)).toBeNull();
    await searchClubHubUsers({ q: user.id, limit: 1 });
    expect(getClubHubKnownUser(user.id)?.name).toBe(user.name);
    const pending = searchClubHubUsers({ q: user.id, limit: 1 });
    applyClubHubSessionForTest(sessionB);
    await pending;
    expect(getClubHubKnownUser(user.id)).toBeNull();
  });

  it("P0-1: 旧账号的 HTTP 房间响应晚于切号返回时不会污染新账号缓存，旧 401 也不清除新会话", async () => {
    let resolveRoomDirectory!: (res: Response) => void;
    let resolveStale401!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-a")) {
        return new Promise<Response>((resolve) => {
          resolveRoomDirectory = resolve;
        });
      }
      if (url.endsWith("/api/hub/rooms")) {
        return new Promise<Response>((resolve) => {
          resolveStale401 = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    applyClubHubSessionForTest(sessionA);
    const refreshPromise = refreshClubHubRoom("room-a");
    const createPromise = createClubHubRoom({
      kind: "group",
      name: "旧账号群",
      visibility: "private",
      members: [],
    });

    // 在旧账号 HTTP 响应返回前切换到账号 B
    applyClubHubSessionForTest(sessionB);

    resolveRoomDirectory(
      jsonResponse({
        room: makeRoom("room-a", "账号A私密群", 0),
        members: [],
        joined: true,
      }),
    );
    resolveStale401(jsonResponse({ message: "unauthorized" }, 401));

    await refreshPromise;
    await expect(createPromise).rejects.toThrow("Your Club sign-in has expired");

    expect(getClubHubRoomsSnapshotForTest()).toEqual([]);
    expect(getClubHubRoomSnapshotForTest("room-a")).toBeNull();
    expect(expireClubSessionMock).not.toHaveBeenCalled();
  });

  it("P1-2: 首屏历史请求期间到达的实时 msg.new 不会被历史响应覆盖", async () => {
    let resolveHistory!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-1")) {
        return Promise.resolve(
          jsonResponse({
            room: makeRoom("room-1", "研发群", 2),
            joined: true,
            members: [makeMember("room-1", "user-a", "user", { actor: sessionA.user })],
          }),
        );
      }
      if (url.includes("/api/hub/rooms/room-1/messages")) {
        return new Promise<Response>((resolve) => {
          resolveHistory = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const ws = openSyncedClient();

    const refreshPromise = refreshClubHubRoom("room-1");
    await vi.waitFor(() => expect(resolveHistory).toBeDefined());

    // 历史接口返回前，WS 推送了一条更新的实时消息 seq=3
    ws.receive({ type: "msg.new", message: makeMessage("room-1", 3, "实时新消息") });

    resolveHistory(
      jsonResponse({
        messages: [makeMessage("room-1", 1, "历史1"), makeMessage("room-1", 2, "历史2")],
        hasMore: false,
      }),
    );
    await refreshPromise;

    const snapshot = getClubHubRoomSnapshotForTest("room-1");
    expect(snapshot?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(snapshot?.room.lastSeq).toBe(3);
  });

  it("P1-3: 发送后断线保持 pending 排队，重连同步完成后按原 clientMsgId 自动幂等补发并确认提交", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    const ws1 = openSyncedClient({
      rooms: [makeRoom("room-1", "研发群", 0)],
      members: [makeMember("room-1", "user-a")],
    });
    await flushMicrotasks();

    await sendClubHubMessage({
      clientMsgId: "client-1",
      roomId: "room-1",
      msgType: "text",
      body: { text: "你好" },
    });
    await flushMicrotasks();
    expect(getClubHubRoomSnapshotForTest("room-1")?.messages[0]?.state).toBe("pending");

    // 服务端尚未 ack 时连接断开：不误判失败，且因曾发出过不可假取消。
    ws1.close();
    const afterDisconnect = getClubHubRoomSnapshotForTest("room-1")?.messages[0];
    expect(afterDisconnect?.state).toBe("pending");
    expect(afterDisconnect?.clientMsgId).toBe("client-1");
    expect(await cancelQueuedClubHubMessage("room-1", "client-1")).toBeNull();

    // 触发重连并完成首轮 sync.delta 后自动补发，无需手动点重试。
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.receive(
      makeSyncDelta({
        rooms: [makeRoom("room-1", "研发群", 0)],
        members: [makeMember("room-1", "user-a")],
      }),
    );
    await flushMicrotasks();

    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws2, "msg.send").some(
        (f) => f.clientMsgId === "client-1",
      ),
    ).toBe(true);

    ws2.receive({
      type: "msg.ack",
      roomId: "room-1",
      clientMsgId: "client-1",
      messageId: "server-msg-1",
      seq: 1,
      createdAt: "2026-11-23T00:01:00.000Z",
    });

    const committed = getClubHubRoomSnapshotForTest("room-1")?.messages[0];
    expect(committed?.state).toBe("committed");
    expect(committed?.seq).toBe(1);
    expect(getClubHubHealthForTest().outboxMeta.size).toBe(0);
  });

  it("P1-4: 断线期间的已读标记在重连后自动补发；WS 握手失败探测 401 后立即过期会话停止重连", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(jsonResponse({ message: "expired" }, 401)) as typeof fetch;

    const ws1 = openSyncedClient({
      rooms: [makeRoom("room-1", "研发群", 5)],
      members: [makeMember("room-1", "user-a")],
    });

    // 断线后在本地标记已读
    ws1.close();
    markClubHubRoomRead("room-1", 5);
    expect(getClubHubRoomsSnapshotForTest()[0]?.unreadCount).toBe(0);

    // 重连成功，应自动补发 room.read
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(sentFrames(ws2, "room.read")).toEqual([
      { type: "room.read", roomId: "room-1", lastReadSeq: 5 },
    ]);

    // 再次断开，并且新连接在握手阶段直接关闭 -> 触发 HTTP 401 探测 -> 立即过期会话并不再重连
    ws2.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const ws3 = FakeWebSocket.instances[2]!;
    // 不调用 open()，模拟握手认证失败直接关闭
    ws3.close();
    await vi.waitFor(() => expect(expireClubSessionMock).toHaveBeenCalledWith(sessionA));

    const instanceCountAfterExpire = FakeWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWebSocket.instances.length).toBe(instanceCountAfterExpire);
  });

  it("P1-2(复审): 鉴权探测 HTTP 请求挂起时 5 秒超时放弃并恢复自动重连，不会永久卡死", async () => {
    vi.useFakeTimers();
    // 模拟网络黑洞：鉴权探测 fetch 永远不返回
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as typeof fetch;

    applyClubHubSessionForTest(sessionA);
    const ws1 = FakeWebSocket.instances[0]!;
    // 握手前即关闭，触发鉴权探测
    ws1.close();

    expect(FakeWebSocket.instances.length).toBe(1);
    // 5 秒超时放弃探测 + 500ms 退避重连
    await vi.advanceTimersByTimeAsync(5_600);
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(expireClubSessionMock).not.toHaveBeenCalled();
  });

  it("前台恢复时探测假 OPEN 僵尸连接：收到 pong 复用原连接，超时则立即重连", async () => {
    vi.useFakeTimers();
    appStateState.currentState = "active";
    appStateState.listeners.clear();
    const dispose = installClubHubSync();
    try {
      const ws1 = openSyncedClient();
      ws1.sent.length = 0;

      // 切后台再切回前台：立即发 ping + sync.hello；收到 pong 后不重连。
      emitAppState("background");
      emitAppState("active");
      expect(sentFrames(ws1).map((f) => f.type)).toEqual(["ping", "sync.hello"]);

      ws1.receive({ type: "pong" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(FakeWebSocket.instances.length).toBe(1);

      // 再次切后台回前台且 socket 无响应（僵尸连接）：先发送一条 pending 消息，5 秒超时强制重连时保持 pending 等待补发。
      ws1.receive(makeSyncDelta({ rooms: [makeRoom("room-z", "僵尸连接群", 0)] }));
      await sendClubHubMessage({
        clientMsgId: "zombie-msg-1",
        roomId: "room-z",
        msgType: "text",
        body: { text: "待确认" },
      });
      await flushMicrotasks();
      expect(getClubHubRoomSnapshotForTest("room-z")?.messages[0]?.state).toBe("pending");

      ws1.sent.length = 0;
      emitAppState("background");
      emitAppState("active");
      expect(sentFrames(ws1).map((f) => f.type)).toEqual(["ping", "sync.hello"]);

      // 后台残留缓冲的旧非 pong 帧不应取消本次前台探测。
      ws1.receive({
        type: "presence.update",
        actorKind: "agent",
        actorId: "agent-stale",
        status: "idle",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeWebSocket.instances.length).toBe(2);
      // 僵尸重连期间保留 pending 排队等待新连接同步后补发，不误判为 failed。
      expect(getClubHubRoomSnapshotForTest("room-z")?.messages[0]?.state).toBe("pending");
    } finally {
      dispose();
    }
  });

  it("已知房间首次进入时若目录序号前进超过预取页，丢弃旧预取页避免留下永久缺口", async () => {
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-gap")) {
        return Promise.resolve(
          jsonResponse({ room: makeRoom("room-gap", "活跃群", 180), joined: true, members: [] }),
        );
      }
      if (url.includes("before=101")) {
        return Promise.resolve(
          jsonResponse({
            messages: [makeMessage("room-gap", 99, "旧99"), makeMessage("room-gap", 100, "旧100")],
            hasMore: true,
          }),
        );
      }
      if (url.includes("before=181")) {
        return Promise.resolve(
          jsonResponse({
            messages: [
              makeMessage("room-gap", 179, "新179"),
              makeMessage("room-gap", 180, "新180"),
            ],
            hasMore: true,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    openSyncedClient({ rooms: [makeRoom("room-gap", "活跃群", 100)] });

    await refreshClubHubRoom("room-gap");
    const snapshot = getClubHubRoomSnapshotForTest("room-gap");
    // 旧预取页 [99, 100] 必须被丢弃，仅保留最新连续页 [179, 180]，以便向上翻页补齐 101..178。
    expect(snapshot?.messages.map((m) => m.seq)).toEqual([179, 180]);
    expect(snapshot?.hasMore).toBe(true);
  });

  it("已读上报合并：进度不前进不发，在途时只记最新进度，回执后补发一帧", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(EMPTY_PREVIEW_TAIL)) as typeof fetch;
    const ws = openSyncedClient({
      rooms: [makeRoom("room-1", "研发群", 9)],
      members: [makeMember("room-1", "user-a")],
    });
    const reads = () =>
      sentFrames<{ type: string; lastReadSeq?: number }>(ws, "room.read").map(
        (frame) => frame.lastReadSeq,
      );
    markClubHubRoomRead("room-1", 3);
    markClubHubRoomRead("room-1", 3);
    markClubHubRoomRead("room-1", 2);
    expect(reads()).toEqual([3]);
    markClubHubRoomRead("room-1", 5);
    markClubHubRoomRead("room-1", 7);
    expect(reads()).toEqual([3]);
    expect(getClubHubRoomsSnapshotForTest()[0]?.unreadCount).toBe(2);
    ws.receive({ type: "room.read.ack", roomId: "room-1", lastReadSeq: 3 });
    expect(reads()).toEqual([3, 7]);
    ws.receive({ type: "room.read.ack", roomId: "room-1", lastReadSeq: 7 });
    markClubHubRoomRead("room-1", 7);
    expect(reads()).toEqual([3, 7]);
  });

  it("目录已同步的房间再次进入不重复请求目录，只在历史落后时补拉最新页", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("limit=1")) return jsonResponse(EMPTY_PREVIEW_TAIL);
      requestedUrls.push(url);
      if (url.endsWith("/api/hub/rooms/room-1")) {
        return jsonResponse({ room: makeRoom("room-1", "研发群", 1), joined: true, members: [] });
      }
      if (url.includes("/api/hub/rooms/room-1/messages")) {
        return jsonResponse({ messages: [makeMessage("room-1", 1, "消息1")], hasMore: false });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const ws = openSyncedClient({ rooms: [makeRoom("room-1", "研发群", 1)] });
    let leave = subscribeActiveClubHubRoomForTest("room-1");
    await vi.waitFor(() =>
      expect(getClubHubRoomSnapshotForTest("room-1")?.messages.map((m) => m.seq)).toEqual([1]),
    );
    leave();
    const firstEntry = requestedUrls.length;
    expect(requestedUrls.filter((url) => url.endsWith("/api/hub/rooms/room-1"))).toHaveLength(1);
    leave = subscribeActiveClubHubRoomForTest("room-1");
    for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    expect(requestedUrls).toHaveLength(firstEntry);
    leave();
    // 离开期间有新消息但本地未收到（如被裁剪），再进入只补拉历史页。
    ws.receive({
      type: "room.updated",
      room: makeRoom("room-1", "研发群", 2),
      members: [],
      actors: { users: [], agents: [] },
    });
    leave = subscribeActiveClubHubRoomForTest("room-1");
    await vi.waitFor(() => expect(requestedUrls.length).toBe(firstEntry + 1));
    expect(requestedUrls.at(-1)).toContain("/api/hub/rooms/room-1/messages?before=3");
    leave();
  });

  it("发送方 ack 后收到同一条 msg.new 不再重建列表摘要", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(EMPTY_PREVIEW_TAIL)) as typeof fetch;
    const ws = openSyncedClient({ rooms: [makeRoom("room-1", "研发群", 0)] });
    await flushMicrotasks();
    await sendClubHubMessage({
      roomId: "room-1",
      clientMsgId: "client-1",
      msgType: "text",
      body: { text: "hi" },
    });
    await flushMicrotasks();
    ws.receive({
      type: "msg.ack",
      roomId: "room-1",
      clientMsgId: "client-1",
      messageId: "msg-1",
      seq: 1,
      createdAt: "2026-11-23T00:00:01.000Z",
    });
    const before = summaryCounter.calls;
    const snapshotBefore = getClubHubRoomSnapshotForTest("room-1");
    ws.receive({
      type: "msg.new",
      message: {
        ...makeMessage("room-1", 1, "hi", "client-1"),
        createdAt: "2026-11-23T00:00:01.000Z",
      },
    });
    expect(summaryCounter.calls).toBe(before);
    expect(getClubHubRoomSnapshotForTest("room-1")).toBe(snapshotBefore);
    expect(getClubHubRoomSnapshotForTest("room-1")?.messages).toMatchObject([
      { id: "msg-1", seq: 1, state: "committed" },
    ]);
  });

  it("已知房间首次进入时并行拉取房间目录与首屏历史消息", async () => {
    const requestedUrls: string[] = [];
    let resolveDirectory!: (res: Response) => void;
    let resolveHistory!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("limit=1")) return Promise.resolve(jsonResponse(EMPTY_PREVIEW_TAIL));
      requestedUrls.push(url);
      if (url.endsWith("/api/hub/rooms/room-fast")) {
        return new Promise<Response>((resolve) => {
          resolveDirectory = resolve;
        });
      }
      if (url.includes("/api/hub/rooms/room-fast/messages")) {
        return new Promise<Response>((resolve) => {
          resolveHistory = resolve;
        });
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    openSyncedClient({ rooms: [makeRoom("room-fast", "快进群", 2)] });

    const refreshPromise = refreshClubHubRoom("room-fast");
    expect(requestedUrls).toEqual([
      "https://hub.example.test/api/hub/rooms/room-fast",
      "https://hub.example.test/api/hub/rooms/room-fast/messages?before=3&limit=50",
    ]);

    resolveDirectory(
      jsonResponse({ room: makeRoom("room-fast", "快进群", 2), joined: true, members: [] }),
    );
    resolveHistory(
      jsonResponse({
        messages: [makeMessage("room-fast", 1, "消息1"), makeMessage("room-fast", 2, "消息2")],
        hasMore: false,
      }),
    );
    await refreshPromise;

    expect(getClubHubRoomSnapshotForTest("room-fast")?.messages.map((m) => m.seq)).toEqual([1, 2]);
  });

  it("房间快照加载失败时记录错误供重试入口展示，重试成功后清除", async () => {
    let failing = true;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (failing && url.includes("/api/hub/rooms/room-err")) {
        return Promise.resolve(jsonResponse({ error: "boom" }, 500));
      }
      if (url.endsWith("/api/hub/rooms/room-err")) {
        return Promise.resolve(
          jsonResponse({ room: makeRoom("room-err", "失败群", 0), joined: true, members: [] }),
        );
      }
      if (url.includes("/api/hub/rooms/room-err/messages")) {
        return Promise.resolve(jsonResponse({ messages: [], hasMore: false }));
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    openSyncedClient();

    await expect(refreshClubHubRoom("room-err")).rejects.toThrow();
    expect(getClubHubRoomLoadErrorForTest("room-err")).not.toBeNull();

    failing = false;
    await refreshClubHubRoom("room-err");
    expect(getClubHubRoomLoadErrorForTest("room-err")).toBeNull();
  });

  it("移动端首连声明 directory 同步模式，实时 msg.new 不阻止打开房间时按需拉取历史页", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/hub/rooms/room-dir")) {
        return Promise.resolve(
          jsonResponse({ room: makeRoom("room-dir", "目录优先群", 11), joined: true, members: [] }),
        );
      }
      if (url.includes("/api/hub/rooms/room-dir/messages")) {
        return Promise.resolve(
          jsonResponse({
            messages: [
              makeMessage("room-dir", 10, "历史10"),
              makeMessage("room-dir", 11, "实时11"),
            ],
            hasMore: true,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const ws = openSyncedClient();
    expect(sentFrames(ws)[0]).toMatchObject({ type: "sync.hello", syncMode: "directory" });

    ws.receive(makeSyncDelta({ rooms: [makeRoom("room-dir", "目录优先群", 10)] }));
    // 尚未打开房间前先收到一条实时消息，不应标记该房间历史已加载。
    ws.receive({ type: "msg.new", message: makeMessage("room-dir", 11, "实时11") });

    await refreshClubHubRoom("room-dir");
    expect(requestedUrls.some((url) => url.includes("/api/hub/rooms/room-dir/messages"))).toBe(
      true,
    );
    expect(getClubHubRoomSnapshotForTest("room-dir")?.messages.map((m) => m.seq)).toEqual([10, 11]);
  });

  it("directory 同步后未打开房间的最新消息补拉进列表摘要，群聊预览显示最新一条", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/api/hub/rooms/room-stale/messages")) {
        const latest = url.includes("before=9") ? 8 : 7;
        return Promise.resolve(
          jsonResponse({
            messages: [makeMessage("room-stale", latest, `离线期间最新${latest}`)],
            hasMore: true,
          }),
        );
      }
      if (url.includes("/api/hub/rooms/room-tail-gone/messages")) {
        return Promise.resolve(jsonResponse(EMPTY_PREVIEW_TAIL));
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const ws = openSyncedClient({
      rooms: [
        makeRoom("room-stale", "离线群", 7),
        makeRoom("room-fresh", "空群", 0),
        makeRoom("room-tail-gone", "最新一条已删除", 5),
      ],
    });

    await vi.waitFor(() =>
      expect(
        getClubHubRoomsSnapshotForTest().find((room) => room.id === "room-stale")?.lastMessage
          ?.text,
      ).toBe("离线期间最新7"),
    );
    const tailRequest = requestedUrls.find((url) => url.includes("room-stale/messages"));
    expect(tailRequest).toContain("before=8");
    expect(tailRequest).toContain("limit=1");
    expect(requestedUrls.some((url) => url.includes("room-fresh"))).toBe(false);

    // 再次同步：有新消息的房间重拉，最新一条拉不到且 lastSeq 未变的房间不再重拉。
    ws.receive(
      makeSyncDelta({
        metadataCursor: "2:0:",
        rooms: [
          makeRoom("room-stale", "离线群", 8),
          makeRoom("room-tail-gone", "最新一条已删除", 5),
        ],
      }),
    );
    await vi.waitFor(() =>
      expect(
        getClubHubRoomsSnapshotForTest().find((room) => room.id === "room-stale")?.lastMessage
          ?.text,
      ).toBe("离线期间最新8"),
    );
    expect(requestedUrls.filter((url) => url.includes("room-tail-gone/messages"))).toHaveLength(1);
    ws.receive(
      makeSyncDelta({
        rooms: [],
        members: [{ ...makeMember("room-stale", "user-a"), visibleFromSeq: 9, lastReadSeq: 8 }],
      }),
    );
    expect(
      getClubHubRoomsSnapshotForTest().find((r) => r.id === "room-stale")?.lastMessage,
    ).toBeNull();
  });

  it("移动端长连接定时发 ping 保活，收到 pong 保持连接，无 pong 超时后主动重建", async () => {
    vi.useFakeTimers();
    const ws1 = openSyncedClient();
    ws1.sent.length = 0;

    // 20 秒后发出定时 ping；回复 pong 后保持同一连接。
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sentFrames(ws1).map((f) => f.type)).toEqual(["ping"]);
    ws1.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(FakeWebSocket.instances.length).toBe(1);

    // 下一周期 ping 发出后不回复 pong：10 秒看门狗触发强制关闭并重建连接。
    ws1.sent.length = 0;
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sentFrames(ws1).map((f) => f.type)).toEqual(["ping"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(FakeWebSocket.instances.length).toBe(2);
  });

  it("移动端定时心跳不覆盖更短的 5 秒前台探测看门狗", async () => {
    vi.useFakeTimers();
    const uninstall = installClubHubSync();
    try {
      openSyncedClient();
      // 距离下一次 20 秒心跳只剩 2 秒时切回前台触发 5 秒探测。
      await vi.advanceTimersByTimeAsync(18_000);
      emitAppState("background");
      emitAppState("active");

      // 2 秒后定时 20 秒心跳触发，不得把剩余 3 秒的前台看门狗拉长回 10 秒。
      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeWebSocket.instances.length).toBe(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(FakeWebSocket.instances.length).toBe(2);
    } finally {
      uninstall();
    }
  });

  it("快速离开并切回同一房间不复用已中止的在途拉取请求", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let historyCalls = 0;
    globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("limit=1")) return Promise.resolve(jsonResponse(EMPTY_PREVIEW_TAIL));
      if (url.endsWith("/api/hub/rooms/room-switch")) {
        return Promise.resolve(
          jsonResponse({ room: makeRoom("room-switch", "快切群", 2), joined: true, members: [] }),
        );
      }
      if (url.includes("/api/hub/rooms/room-switch/messages")) {
        historyCalls += 1;
        signals.push(init?.signal ?? undefined);
        if (historyCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(
          jsonResponse({
            messages: [
              makeMessage("room-switch", 1, "消息1"),
              makeMessage("room-switch", 2, "消息2"),
            ],
            hasMore: false,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    openSyncedClient({ rooms: [makeRoom("room-switch", "快切群", 2)] });

    const leaveFirst = subscribeActiveClubHubRoomForTest("room-switch");
    // 离开房间立即中止第一次拉取，并在其 finally 微任务执行前立刻切回。
    leaveFirst();
    const leaveSecond = subscribeActiveClubHubRoomForTest("room-switch");
    try {
      await vi.waitFor(() => {
        expect(getClubHubRoomSnapshotForTest("room-switch")?.messages.map((m) => m.seq)).toEqual([
          1, 2,
        ]);
      });
      expect(historyCalls).toBe(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
    } finally {
      leaveSecond();
    }
  });

  it("重连经 sync.hello 自动补拉普通消息与跨页断层，连续替换旧缓存并保留待发消息", async () => {
    let phase: "initial" | "single" | "gap" = "initial";
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-reconcile")) {
        const lastSeq = phase === "initial" ? 2 : phase === "single" ? 3 : 110;
        return Promise.resolve(
          jsonResponse({
            room: makeRoom("room-reconcile", "断层恢复群", lastSeq),
            joined: true,
            members: [],
          }),
        );
      }
      if (url.includes("/api/hub/rooms/room-reconcile/messages")) {
        if (phase === "initial") {
          return Promise.resolve(
            jsonResponse({
              messages: [
                makeMessage("room-reconcile", 1, "旧1"),
                makeMessage("room-reconcile", 2, "旧2"),
              ],
              hasMore: false,
            }),
          );
        }
        if (phase === "single") {
          return Promise.resolve(
            jsonResponse({
              messages: [
                makeMessage("room-reconcile", 1, "旧1"),
                makeMessage("room-reconcile", 2, "旧2"),
                makeMessage("room-reconcile", 3, "离线普通3"),
              ],
              hasMore: false,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            messages: Array.from({ length: 50 }, (_, index) =>
              makeMessage("room-reconcile", 61 + index, `新${61 + index}`),
            ),
            hasMore: true,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const ws1 = openSyncedClient({ rooms: [makeRoom("room-reconcile", "断层恢复群", 2)] });

    const unsubscribeRoom = subscribeActiveClubHubRoomForTest("room-reconcile");
    try {
      await vi.waitFor(() => {
        expect(getClubHubRoomSnapshotForTest("room-reconcile")?.messages.map((m) => m.seq)).toEqual(
          [1, 2],
        );
      });

      // 场景 1：离线期间房间仅新增 1 条普通消息（seq=3），重连 sync.hello 携带连续游标 2，收到目录增量后自动补拉。
      phase = "single";
      ws1.receive(
        makeSyncDelta({
          metadataCursor: "2:0:",
          actors: { users: [], agents: [] },
          rooms: [makeRoom("room-reconcile", "断层恢复群", 3)],
        }),
      );
      await vi.waitFor(() => {
        expect(getClubHubRoomSnapshotForTest("room-reconcile")?.messages.map((m) => m.seq)).toEqual(
          [1, 2, 3],
        );
      });

      // 场景 2：断线产生本地待发消息，实时 msg.new(111) 先到达，随后重连 sync.hello 仍上报连续游标 3，自动补拉连续尾页 [61..110]。
      await sendClubHubMessage({
        clientMsgId: "local-unsent-1",
        roomId: "room-reconcile",
        msgType: "text",
        body: { text: "离线未发" },
      });
      await flushMicrotasks();
      ws1.receive({ type: "msg.new", message: makeMessage("room-reconcile", 111, "实时111") });

      phase = "gap";
      ws1.close();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(2));
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.open();
      expect(sentFrames(ws2)[0]).toMatchObject({
        type: "sync.hello",
        syncMode: "directory",
        roomCursors: { "room-reconcile": 3 },
      });
      ws2.receive(
        makeSyncDelta({
          metadataCursor: "3:0:",
          actors: { users: [], agents: [] },
          rooms: [makeRoom("room-reconcile", "断层恢复群", 111)],
        }),
      );

      await vi.waitFor(() => {
        const snapshot = getClubHubRoomSnapshotForTest("room-reconcile");
        const committedSeqs = snapshot?.messages.filter((m) => m.seq !== null).map((m) => m.seq);
        expect(committedSeqs).toEqual(Array.from({ length: 51 }, (_, index) => 61 + index));
        expect(snapshot?.messages.some((m) => m.clientMsgId === "local-unsent-1")).toBe(true);
        expect(snapshot?.hasMore).toBe(true);
      });
    } finally {
      unsubscribeRoom();
    }
  });

  it("兼容旧 Hub 忽略 directory 返回超 200 条全量分页：游标单调推进、未打开房间不跳过且分页正常结束", async () => {
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-opened")) {
        return Promise.resolve(
          jsonResponse({ room: makeRoom("room-opened", "已打开群", 2), joined: true, members: [] }),
        );
      }
      if (url.includes("/api/hub/rooms/room-opened/messages")) {
        return Promise.resolve(
          jsonResponse({
            messages: [makeMessage("room-opened", 1, "旧1"), makeMessage("room-opened", 2, "旧2")],
            hasMore: false,
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    }) as typeof fetch;

    const ws1 = openSyncedClient({ rooms: [makeRoom("room-opened", "已打开群", 2)] });
    await refreshClubHubRoom("room-opened");
    expect(getClubHubRoomSnapshotForTest("room-opened")?.messages.map((m) => m.seq)).toEqual([
      1, 2,
    ]);

    // 模拟重连到忽略 syncMode="directory" 的旧 Hub：已打开房间待补 250 条（3..252），另有一个未打开新房间待补 3 条（1..3）。
    ws1.close();
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(2));
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    expect(sentFrames(ws2)[0]?.roomCursors).toEqual({ "room-opened": 2 });

    // 第 1 页：旧 Hub 返回 room-opened 的前 200 条（3..202）以及 room-unopened 目录（其消息延后到第 2 页）。
    ws2.receive(
      makeSyncDelta({
        metadataCursor: "2:0:",
        hasMore: true,
        actors: { users: [], agents: [] },
        rooms: [makeRoom("room-opened", "已打开群", 252), makeRoom("room-unopened", "未打开群", 3)],
        messages: Array.from({ length: 200 }, (_, index) =>
          makeMessage("room-opened", 3 + index, `补${3 + index}`),
        ),
      }),
    );

    // 续页 sync.hello 必须将 room-opened 游标推进到 202，且未打开的 room-unopened 保持 null（不跳到 lastSeq=3）。
    expect(ws2.sent.length).toBe(2);
    expect(sentFrames(ws2)[1]?.roomCursors).toEqual({ "room-opened": 202, "room-unopened": null });

    // 第 2 页：旧 Hub 返回剩余 50 条（203..252）以及未打开房间的 1..3，hasMore=false 正常结束。
    ws2.receive(
      makeSyncDelta({
        metadataCursor: "2:0:",
        actors: { users: [], agents: [] },
        messages: [
          ...Array.from({ length: 50 }, (_, index) =>
            makeMessage("room-opened", 203 + index, `补${203 + index}`),
          ),
          makeMessage("room-unopened", 1, "未开1"),
          makeMessage("room-unopened", 2, "未开2"),
          makeMessage("room-unopened", 3, "未开3"),
        ],
      }),
    );

    // 分页终止不再发送额外 sync.hello，且两房间消息完整无缺口。
    expect(ws2.sent.length).toBe(2);
    expect(getClubHubRoomSnapshotForTest("room-opened")?.messages.map((m) => m.seq)).toEqual(
      Array.from({ length: 252 }, (_, index) => index + 1),
    );
    expect(getClubHubRoomSnapshotForTest("room-unopened")?.messages.map((m) => m.seq)).toEqual([
      1, 2, 3,
    ]);
  });

  it("tracks active stream room IDs and prunes finished agents from activeAgentIds", async () => {
    const dispose = installClubHubSync();
    const activeRoomsListener = vi.fn();
    const unsub = subscribeActiveStreamRoomsForTest(activeRoomsListener);
    try {
      const ws = openSyncedClient({
        actors: { users: [], agents: [makeAgent("agent-1", "user-b", { name: "Agent 1" })] },
        rooms: [
          {
            ...makeRoom("task-1", "协作任务", 1),
            kind: "task",
            taskStatus: "open",
            activeAgentIds: ["agent-1"],
          },
        ],
      });

      ws.receive({
        type: "stream.delta",
        roomId: "task-1",
        runId: "run-1",
        agentId: "agent-1",
        delta: "",
        status: "运行中…",
      });
      expect([...getClubHubActiveStreamRoomIdsForTest()]).toEqual(["task-1"]);
      expect(activeRoomsListener).toHaveBeenCalledTimes(1);

      // 连续正文增量按 100ms 合并为一次通知；单个运行只保留最近 64KB 尾部。
      vi.useFakeTimers();
      const streamListener = vi.fn();
      const unsubStream = subscribeClubHubRoomStreamsForTest("task-1", streamListener);
      const chunk = "x".repeat(HUB_STREAM_TEXT_MAX_CHARS / 4);
      for (let i = 0; i < 5; i += 1) {
        ws.receive({
          type: "stream.delta",
          roomId: "task-1",
          runId: "run-1",
          agentId: "agent-1",
          delta: i === 4 ? `${chunk}END` : chunk,
        });
      }
      expect(streamListener).not.toHaveBeenCalled();
      expect(getClubHubRoomStreamsForTest("task-1")[0]?.text).toBe("");
      await vi.advanceTimersByTimeAsync(100);
      expect(streamListener).toHaveBeenCalledTimes(1);
      const streamed = getClubHubRoomStreamsForTest("task-1")[0]!;
      expect(streamed.text.length).toBe(HUB_STREAM_TEXT_MAX_CHARS);
      expect(streamed.text.endsWith("END")).toBe(true);
      expect(streamed.status).toBe("运行中…");
      unsubStream();
      vi.useRealTimers();

      ws.receive({
        type: "stream.delta",
        roomId: "task-1",
        runId: "run-1",
        agentId: "agent-1",
        delta: "",
        done: true,
      });
      expect([...getClubHubActiveStreamRoomIdsForTest()]).toEqual([]);
      expect(getClubHubRoomsSnapshotForTest()[0]?.activeAgentIds).toEqual([]);

      // Re-seed activeAgentIds via room.updated and verify committed msg.new prunes it too.
      ws.receive({
        type: "room.updated",
        room: {
          ...makeRoom("task-1", "协作任务", 1),
          kind: "task",
          taskStatus: "open",
          activeAgentIds: ["agent-1"],
        },
        actors: { users: [], agents: [] },
        members: [],
      });
      expect(getClubHubRoomsSnapshotForTest()[0]?.activeAgentIds).toEqual(["agent-1"]);

      ws.receive({
        type: "msg.new",
        roomId: "task-1",
        message: {
          ...makeMessage("task-1", 2, "结论"),
          senderKind: "agent",
          senderId: "agent-1",
        },
      });
      expect(getClubHubRoomsSnapshotForTest()[0]?.activeAgentIds).toEqual([]);
    } finally {
      unsub();
      dispose();
    }
  });

  it("实时消息只重算所在房间的列表摘要，排序与全量重建一致", () => {
    const rooms = Array.from({ length: 2000 }, (_, i) =>
      makeRoom(`room-${String(i).padStart(4, "0")}`, `群${i}`, 1),
    );
    const ws = openSyncedClient({
      rooms,
      members: rooms.map((room) => makeMember(room.id, "user-a")),
    });
    expect(getClubHubRoomsSnapshotForTest()).toHaveLength(2000);

    summaryCounter.calls = 0;
    ws.receive({
      type: "msg.new",
      message: {
        ...makeMessage("room-1234", 2, "新消息"),
        createdAt: "2026-11-24T00:00:00.000Z",
      },
    });
    expect(summaryCounter.calls).toBe(1);
    const list = getClubHubRoomsSnapshotForTest();
    expect(list).toHaveLength(2000);
    expect(list[0]).toMatchObject({
      id: "room-1234",
      unreadCount: 2,
      lastMessage: { text: "新消息", senderName: "账号A" },
    });
    expect(list.slice(1).map((room) => room.id)).toEqual(
      rooms.map((room) => room.id).filter((id) => id !== "room-1234"),
    );

    // 中间位置的房间因更新时间变新而移到最前，其余顺序不变。
    summaryCounter.calls = 0;
    ws.receive({
      type: "msg.ack",
      roomId: "room-0500",
      clientMsgId: "never-sent",
      messageId: "msg-ack-0500",
      seq: 2,
      createdAt: "2026-11-25T00:00:00.000Z",
    });
    expect(summaryCounter.calls).toBe(1);
    expect(
      getClubHubRoomsSnapshotForTest()
        .map((room) => room.id)
        .slice(0, 3),
    ).toEqual(["room-0500", "room-1234", "room-0000"]);

    summaryCounter.calls = 0;
    markClubHubRoomRead("room-1234", 2);
    ws.receive({ type: "room.read.ack", roomId: "room-1234", lastReadSeq: 2 });
    expect(summaryCounter.calls).toBeLessThanOrEqual(2);
    expect(getClubHubRoomsSnapshotForTest()[1]).toMatchObject({ id: "room-1234", unreadCount: 0 });

    // 增量结果必须与全量重建逐字段一致：新 actor 触发全量重建后对比。
    const incremental = JSON.stringify(getClubHubRoomsSnapshotForTest());
    summaryCounter.calls = 0;
    ws.receive(
      makeSyncDelta({
        metadataCursor: "1:1:",
        actors: {
          users: [{ ...sessionA.user, id: "user-x", name: "新人", account: "user_x" }],
          agents: [],
        },
      }),
    );
    expect(summaryCounter.calls).toBe(2000);
    expect(JSON.stringify(getClubHubRoomsSnapshotForTest())).toBe(incremental);
  });

  it("未打开房间只在内存保留最新一段消息，打开中的房间离开后再裁剪且可翻页补回", () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    const ws = openSyncedClient();
    const total = HUB_INACTIVE_ROOM_MESSAGE_LIMIT + 50;
    const history = (roomId: string) =>
      Array.from({ length: total }, (_, i) => ({
        ...makeMessage(roomId, i + 1, `m${i + 1}`),
        id: `${roomId}-msg-${i + 1}`,
        createdAt: new Date(Date.UTC(2026, 10, 23, 0, 0, i)).toISOString(),
      }));
    const unsubscribe = subscribeActiveClubHubRoomForTest("room-open");
    ws.receive(
      makeSyncDelta({
        rooms: [makeRoom("room-closed", "未打开", total), makeRoom("room-open", "打开中", total)],
        messages: [...history("room-closed"), ...history("room-open")],
      }),
    );

    const closed = getClubHubRoomSnapshotForTest("room-closed")!;
    expect(closed.messages).toHaveLength(HUB_INACTIVE_ROOM_MESSAGE_LIMIT);
    expect(closed.messages[0]?.seq).toBe(51);
    expect(closed.messages.at(-1)?.seq).toBe(total);
    expect(closed.hasMore).toBe(true);
    expect(getClubHubRoomSnapshotForTest("room-open")?.messages).toHaveLength(total);

    unsubscribe();
    const left = getClubHubRoomSnapshotForTest("room-open")!;
    expect(left.messages).toHaveLength(HUB_INACTIVE_ROOM_MESSAGE_LIMIT);
    expect(left.messages[0]?.seq).toBe(51);
    expect(left.hasMore).toBe(true);
  });

  it("未读 @ 消息被裁出内存后标记仍保留，读到后清除", () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    // 已结束房间：@ 当前用户之后又来了超过上限条数的新消息。
    const total = HUB_INACTIVE_ROOM_MESSAGE_LIMIT + 50;
    const messages = Array.from({ length: total }, (_, i) => ({
      ...makeMessage("room-ended", i + 1, `m${i + 1}`),
      id: `room-ended-msg-${i + 1}`,
      senderId: "user-b",
      mentions: i === 0 ? [{ actorKind: "user" as const, actorId: "user-a" }] : [],
      createdAt: new Date(Date.UTC(2026, 10, 23, 0, 0, i)).toISOString(),
    }));
    const ws = openSyncedClient({
      actors: { users: [sessionA.user, sessionB.user], agents: [] },
      rooms: [makeRoom("room-ended", "已结束", total)],
      members: [makeMember("room-ended", "user-a")],
      messages,
    });

    const snapshot = getClubHubRoomSnapshotForTest("room-ended")!;
    expect(snapshot.messages).toHaveLength(HUB_INACTIVE_ROOM_MESSAGE_LIMIT);
    expect(snapshot.messages.some((message) => message.mentions.length > 0)).toBe(false);
    expect(getClubHubRoomIndicatorsForTest().get("room-ended")?.hasUnreadMention).toBe(true);

    // 后续新消息再次触发裁剪，标记不受影响。
    ws.receive({
      type: "msg.new",
      message: {
        ...makeMessage("room-ended", total + 1, "later"),
        id: "room-ended-msg-later",
        senderId: "user-b",
        createdAt: "2026-11-24T00:00:00.000Z",
      },
    });
    expect(getClubHubRoomIndicatorsForTest().get("room-ended")?.hasUnreadMention).toBe(true);

    // 读到 @ 之前的位置不清除，读过 @ 所在序号后清除。
    ws.receive({ type: "room.read.ack", roomId: "room-ended", lastReadSeq: 0 });
    expect(getClubHubRoomIndicatorsForTest().get("room-ended")?.hasUnreadMention).toBe(true);
    ws.receive({ type: "room.read.ack", roomId: "room-ended", lastReadSeq: total + 1 });
    expect(getClubHubRoomIndicatorsForTest().get("room-ended")?.hasUnreadMention).not.toBe(true);
  });

  it("populates memberAgentOwnerUserIds on task room summaries from direct agent members", async () => {
    const dispose = installClubHubSync();
    try {
      const ws = openSyncedClient({
        metadataCursor: "2:0:",
        actors: {
          users: [],
          agents: [
            makeAgent("agent-primary", "user-b", { name: "Primary" }),
            makeAgent("agent-collab", "user-a", { name: "Collab" }),
          ],
        },
        rooms: [
          makeRoom("group-1", "研发群", 1),
          {
            ...makeRoom("task-1", "协作任务", 1),
            kind: "task",
            parentRoomId: "group-1",
            ownerUserId: "user-c",
            assigneeAgentId: "agent-primary",
            taskNumber: 14,
            taskStatus: "open",
          },
        ],
        members: [
          makeMember("group-1", "user-a"),
          makeMember("task-1", "agent-primary", "agent"),
          makeMember("task-1", "agent-collab", "agent"),
        ],
      });

      const rooms = getClubHubRoomsSnapshotForTest();
      const groupSummary = rooms.find((room) => room.id === "group-1");
      const taskSummary = rooms.find((room) => room.id === "task-1");
      expect(groupSummary?.memberAgentOwnerUserIds).toBeUndefined();
      expect(taskSummary?.assigneeOwnerUserId).toBe("user-b");
      expect(taskSummary?.memberAgentOwnerUserIds).toEqual(["user-a", "user-b"]);

      // 父群离开只移除父群本身，保留仍有直属席位的子任务；随后刷新公开群返回 joined=false 不得写回缓存。
      ws.receive({ type: "room.left", roomId: "group-1" });
      expect(getClubHubRoomsSnapshotForTest().map((room) => room.id)).toEqual(["task-1"]);

      globalThis.fetch = vi.fn((input: string | URL) => {
        if (String(input).endsWith("/api/hub/rooms/group-1")) {
          return Promise.resolve(
            jsonResponse({
              room: { ...makeRoom("group-1", "研发群", 1), visibility: "public" },
              joined: false,
              members: [],
            }),
          );
        }
        return Promise.resolve(jsonResponse({}));
      }) as typeof fetch;
      await refreshClubHubRoom("group-1");
      expect(getClubHubRoomSnapshotForTest("group-1")).toBeNull();
      expect(getClubHubRoomsSnapshotForTest().map((room) => room.id)).toEqual(["task-1"]);
    } finally {
      dispose();
    }
  });

  it("declares agentDm, caches outreach updates and sends outreach requests to the Hub", async () => {
    const outreach = {
      id: "o-1",
      roomId: "r-1",
      ownerUserId: "user-a",
      agentId: "a-1",
      targetUserId: "user-b",
      state: "active",
      endReason: null,
      goal: "约周五评审",
      openingText: "你好",
      maxTurns: 15,
      usedTurns: 2,
      expiresAt: "2099-01-01T00:00:00.000Z",
      modelSelection: null,
      summary: null,
      flagged: null,
      startSeq: 1,
      createdAt: "2026-12-04T10:00:00.000Z",
      endedAt: null,
      updatedAt: "2026-12-04T10:05:00.000Z",
    };
    const requests: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/outreach-block")) {
        return Promise.resolve(
          jsonResponse({ agentId: "a-1", blocked: init?.method !== "DELETE" }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          outreach: { ...outreach, state: "closing", updatedAt: "2026-12-04T10:06:00.000Z" },
        }),
      );
    }) as typeof fetch;

    const ws = openSyncedClient();
    expect(sentFrames(ws)[0]).toMatchObject({ features: ["roomPrefs", "agentDm"] });

    ws.receive({ type: "outreach.updated", outreach });
    expect(getClubHubOutreachForTest("o-1")?.usedTurns).toBe(2);

    await clubHubOutreaches.terminate("o-1");
    expect(getClubHubOutreachForTest("o-1")?.state).toBe("closing");
    // 晚到的旧帧不能把已更新的状态改回去。
    ws.receive({ type: "outreach.updated", outreach });
    expect(getClubHubOutreachForTest("o-1")?.state).toBe("closing");

    await clubHubOutreaches.block("a-1");
    await clubHubOutreaches.unblock("a-1");
    expect(requests.map(({ url, method }) => `${method} ${new URL(url).pathname}`)).toEqual([
      "POST /api/hub/outreaches/o-1/terminate",
      "POST /api/hub/agents/a-1/outreach-block",
      "DELETE /api/hub/agents/a-1/outreach-block",
    ]);
  });

  it("populates snapshot.actors for non-member cross-owner agent messages in dm_human rooms", () => {
    const now = "2026-12-08T09:54:00.000Z";
    const ws = openSyncedClient({
      metadataCursor: "3:0:",
      actors: {
        users: [
          { ...sessionA.user, name: "吴桐", account: "wutong" },
          { ...sessionB.user, name: "杜小宇", account: "duchunyu" },
        ],
        agents: [],
      },
      rooms: [{ ...makeRoom("dm-peer", "杜小宇", 1), kind: "dm_human", name: null }],
      members: [
        makeMember("dm-peer", "user-a", "user", { lastReadSeq: 1, joinedAt: now }),
        makeMember("dm-peer", "user-b", "user", { lastReadSeq: 1, joinedAt: now }),
      ],
    });

    const crossAgent = makeAgent("f04c2fe3-c78b-48b9-83d8-37f202329dd9", "user-b", {
      name: "Claude-乐迪",
      avatarUrl: "https://example.com/ledi.png",
      updatedAt: now,
    });
    ws.receive({
      type: "msg.new",
      message: {
        ...makeMessage("dm-peer", 2, "吴桐你好，想问下你是否同意"),
        id: "dm-peer-agent-msg",
        senderKind: "agent",
        senderId: crossAgent.id,
        createdAt: now,
      },
      actors: { users: [], agents: [crossAgent] },
    });

    const snapshot = getClubHubRoomSnapshotForTest("dm-peer");
    expect(snapshot?.members.map((member) => `${member.actorKind}:${member.actorId}`)).toEqual([
      "user:user-a",
      "user:user-b",
    ]);
    expect(snapshot?.actors?.agents).toEqual([
      expect.objectContaining({
        id: crossAgent.id,
        name: "Claude-乐迪",
        avatarUrl: "https://example.com/ledi.png",
      }),
    ]);

    // 后续 sync.delta 仅更新该 Agent 头像/名称（无新消息、无 rooms 变更）时，已缓存房间快照同步刷新
    ws.receive({
      type: "sync.delta",
      metadataCursor: "2:0:",
      hasMore: false,
      actors: {
        users: [],
        agents: [
          {
            ...crossAgent,
            name: "Claude-乐迪改名",
            avatarUrl:
              "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
          },
        ],
      },
      rooms: [],
      members: [],
      messages: [],
      reactions: [],
      approvals: [],
    });
    const refreshed = getClubHubRoomSnapshotForTest("dm-peer");
    expect(refreshed?.actors?.agents).toEqual([
      expect.objectContaining({
        id: crossAgent.id,
        name: "Claude-乐迪改名",
        avatarUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      }),
    ]);
  });

  it("keeps status disconnected across backoff reconnect retries and clears error once connected", async () => {
    vi.useFakeTimers();
    try {
      applyClubHubSessionForTest(sessionA);
      expect(getClubHubStateForTest().status).toBe("connecting");
      const firstWs = FakeWebSocket.instances[0]!;
      firstWs.open();
      firstWs.receive({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [],
        members: [],
        messages: [],
        reactions: [],
        approvals: [],
      });
      expect(getClubHubStateForTest().status).toBe("connected");

      // 断连后自动退避重连：未真正恢复前保持 disconnected，不反复切回 connecting。
      firstWs.close();
      expect(getClubHubStateForTest().status).toBe("disconnected");
      expect(getClubHubStateForTest().error).toBeTruthy();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
      const retryWs = FakeWebSocket.instances.at(-1)!;
      expect(getClubHubStateForTest().status).toBe("disconnected");

      // 重连同步完成后切回 connected 并清空 error。
      retryWs.open();
      retryWs.receive({
        type: "sync.delta",
        metadataCursor: "1:0:",
        hasMore: false,
        actors: { users: [], agents: [] },
        rooms: [],
        members: [],
        messages: [],
        reactions: [],
        approvals: [],
      });
      expect(getClubHubStateForTest().status).toBe("connected");
      expect(getClubHubStateForTest().error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps exponential backoff when socket drops immediately after sync.delta, and resets only after a stable connection", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    const delta = {
      type: "sync.delta",
      metadataCursor: "1:0:",
      hasMore: false,
      actors: { users: [], agents: [] },
      rooms: [],
      members: [],
      messages: [],
      reactions: [],
      approvals: [],
    } as const;
    try {
      applyClubHubSessionForTest(sessionA);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.open();
      ws1.receive(delta);
      expect(getClubHubStateForTest().status).toBe("connected");

      // 连上仅 50ms 就断开：首次退避 500ms。
      await vi.advanceTimersByTimeAsync(50);
      ws1.close();
      await vi.advanceTimersByTimeAsync(499);
      expect(FakeWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(2);

      // 第二次连上后 50ms 再次断开：退避翻倍至 1000ms，而非重置回 500ms。
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.open();
      ws2.receive(delta);
      await vi.advanceTimersByTimeAsync(50);
      ws2.close();
      await vi.advanceTimersByTimeAsync(999);
      expect(FakeWebSocket.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(3);

      // 第三次稳定存活 >= 5s 后再断开：退避重置回 500ms。
      const ws3 = FakeWebSocket.instances[2]!;
      ws3.open();
      ws3.receive(delta);
      await vi.advanceTimersByTimeAsync(6_000);
      ws3.close();
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(4);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("弱网/断网持久化队列：强杀重启恢复同房 FIFO 补发，未提交可取消，账号切换严格隔离", async () => {
    const { store, storage: memoryStorage } = createMemoryOutboxStorage();
    setClubHubOutboxStorageForTest(memoryStorage);
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    applyClubHubSessionForTest(sessionA);
    await flushMicrotasks();
    emitMobileNetworkStateForTest({ isConnected: false });
    expect(getClubHubHealthForTest().networkOffline).toBe(true);

    // 断网连发 3 条，并取消第 2 条（尚未发出允许取消）
    await sendClubHubMessage({
      clientMsgId: "q-1",
      roomId: "room-fifo",
      msgType: "text",
      body: { text: "第一条" },
    });
    await sendClubHubMessage({
      clientMsgId: "q-2",
      roomId: "room-fifo",
      msgType: "text",
      body: { text: "要撤回的第二条" },
    });
    await sendClubHubMessage({
      clientMsgId: "q-3",
      roomId: "room-fifo",
      msgType: "text",
      body: { text: "第三条" },
    });
    expect((await cancelQueuedClubHubMessage("room-fifo", "q-2"))?.clientMsgId).toBe("q-2");

    // 模拟强杀重启：清空客户端内存，挂回同一存储并用另一账号登录不串队列
    resetClubHubClientForTest();
    setClubHubOutboxStorageForTest(memoryStorage);
    applyClubHubSessionForTest(sessionB);
    await flushMicrotasks();
    expect(getClubHubHealthForTest().outboxMeta.size).toBe(0);

    // 切回 sessionA，恢复网络，按顺序逐条发送（同房最多 1 条 in_flight）
    applyClubHubSessionForTest(sessionA);
    await flushMicrotasks();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.open();
    ws.receive(makeSyncDelta({ rooms: [makeRoom("room-fifo", "队列群", 0)] }));
    await flushMicrotasks();

    const firstBatch = sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send");
    expect(firstBatch.map((f) => f.clientMsgId)).toEqual(["q-1"]);

    ws.receive({
      type: "msg.ack",
      roomId: "room-fifo",
      clientMsgId: "q-1",
      messageId: "srv-1",
      seq: 1,
      createdAt: "2026-11-23T00:01:00.000Z",
    });
    await flushMicrotasks();

    const secondBatch = sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send");
    expect(secondBatch.map((f) => f.clientMsgId)).toEqual(["q-1", "q-3"]);

    ws.receive({
      type: "msg.ack",
      roomId: "room-fifo",
      clientMsgId: "q-3",
      messageId: "srv-2",
      seq: 2,
      createdAt: "2026-11-23T00:01:01.000Z",
    });
    await flushMicrotasks();
    expect(getClubHubHealthForTest().outboxMeta.size).toBe(0);
    expect(store.size).toBe(0);
  });

  it("发消息 2s 无回执触发单飞探活与 probingSlow，服务端已落库核销不重复发，永久拒收不阻塞后续", async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    const ws1 = openSyncedClient({
      rooms: [makeRoom("room-s", "慢网群", 0)],
      members: [makeMember("room-s", "user-a")],
    });
    await flushMicrotasks();

    await sendClubHubMessage({
      clientMsgId: "slow-1",
      roomId: "room-s",
      msgType: "text",
      body: { text: "首条慢消息" },
    });
    await sendClubHubMessage({
      clientMsgId: "slow-2",
      roomId: "room-s",
      msgType: "text",
      body: { text: "排队第二条" },
    });
    await flushMicrotasks();

    // 2s 未回执触发单飞 ping 且对外报 probingSlow
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getClubHubHealthForTest().probingSlow).toBe(true);
    expect(sentFrames(ws1, "ping").length).toBe(1);

    // 收到 pong 立即清零 probingSlow
    ws1.receive({ type: "pong" });
    expect(getClubHubHealthForTest().probingSlow).toBe(false);

    // 服务端永久拒收 slow-1，必须标 failed 且自动推进发送 slow-2
    ws1.receive({
      type: "error",
      roomId: "room-s",
      requestId: "slow-1",
      code: "forbidden",
      message: "任务已结束",
    });
    await flushMicrotasks();
    const afterReject = getClubHubRoomSnapshotForTest("room-s")?.messages ?? [];
    expect(afterReject.find((m) => m.clientMsgId === "slow-1")?.state).toBe("failed");
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws1, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["slow-1", "slow-2"]);

    // slow-2 断线前其实已落库但丢了 ack：重连 sync.delta 带回已提交消息后直接核销，不重复发
    ws1.close();
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.receive(
      makeSyncDelta({
        rooms: [makeRoom("room-s", "慢网群", 1)],
        messages: [
          {
            id: "srv-slow-2",
            roomId: "room-s",
            seq: 1,
            clientMsgId: "slow-2",
            senderKind: "user",
            senderId: "user-a",
            msgType: "text",
            body: { text: "排队第二条" },
            replyToSeq: null,
            mentions: [],
            createdAt: "2026-11-23T00:02:00.000Z",
          },
        ],
      }),
    );
    await flushMicrotasks();
    expect(sentFrames(ws2, "msg.send").length).toBe(0);
    expect(getClubHubHealthForTest().outboxMeta.size).toBe(0);
  });

  it("审计回归 P1-3: 磁盘恢复慢于新消息发送时，严格等待恢复完成并按 [old, new] 顺序发出", async () => {
    const oldEntry: HubOutboxEntry = {
      hubUrl: sessionA.hubUrl,
      userId: sessionA.user.id,
      roomId: "room-order",
      clientMsgId: "old-1",
      msgType: "text",
      body: { text: "磁盘旧消息" },
      replyToSeq: null,
      mentions: [],
      createdAt: "2026-11-23T00:00:01.000Z",
      everSent: false,
    };
    const { store, storage: baseStorage } = createMemoryOutboxStorage([oldEntry]);
    let resolveLoad!: (entries: ReadonlyArray<HubOutboxEntry>) => void;
    const slowLoadStorage: ClubHubOutboxStorage = {
      ...baseStorage,
      load: () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    };
    setClubHubOutboxStorageForTest(slowLoadStorage);
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    const ws = openSyncedClient({ rooms: [makeRoom("room-order", "顺序群", 0)] });
    // 磁盘尚未读完时，用户立即发送一条新消息
    await sendClubHubMessage({
      clientMsgId: "new-1",
      roomId: "room-order",
      msgType: "text",
      body: { text: "刚发的新消息" },
    });
    await flushMicrotasks();
    // 恢复完成前绝不抢发 new-1
    expect(sentFrames(ws, "msg.send").length).toBe(0);

    // 磁盘恢复完成：必须先发 old-1，确认后再发 new-1
    resolveLoad([oldEntry]);
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["old-1"]);

    ws.receive({
      type: "msg.ack",
      roomId: "room-order",
      clientMsgId: "old-1",
      messageId: "srv-old",
      seq: 1,
      createdAt: "2026-11-23T00:01:00.000Z",
    });
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["old-1", "new-1"]);
    expect(store.size).toBe(1);
  });

  it("审计回归 P1-2: 取消消息磁盘删除失败时抛出错误并保留队列，避免重启后幽灵复活", async () => {
    const { store, storage: baseStorage } = createMemoryOutboxStorage();
    setClubHubOutboxStorageForTest({
      ...baseStorage,
      remove: async () => {
        throw new Error("disk remove failed");
      },
    });
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;
    openSyncedClient({ rooms: [makeRoom("room-c", "取消群", 0)] });
    await flushMicrotasks();
    emitMobileNetworkStateForTest({ isConnected: false });

    await sendClubHubMessage({
      clientMsgId: "cancel-fail-1",
      roomId: "room-c",
      msgType: "text",
      body: { text: "删盘失败测试" },
    });

    await expect(cancelQueuedClubHubMessage("room-c", "cancel-fail-1")).rejects.toThrow(
      "disk remove failed",
    );
    expect(getClubHubRoomSnapshotForTest("room-c")?.messages[0]?.clientMsgId).toBe("cancel-fail-1");
    expect(getClubHubHealthForTest().outboxMeta.has("cancel-fail-1")).toBe(true);
    expect(store.size).toBe(1);
  });

  it("审计回归 P1-4 与临时错误: 已同步房间 15s 无回执仍直连服务端核实且保留磁盘待手动重试，重启不丢消息；internal 自动重试一次", async () => {
    vi.useFakeTimers();
    const { store, storage: memoryStorage } = createMemoryOutboxStorage();
    setClubHubOutboxStorageForTest(memoryStorage);
    let verifyFetchCount = 0;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/hub/rooms/room-ack")) {
        return Promise.resolve(
          jsonResponse({
            room: makeRoom("room-ack", "确认群", 0),
            joined: true,
            members: [],
          }),
        );
      }
      if (url.includes("/api/hub/rooms/room-ack/messages")) {
        verifyFetchCount += 1;
        return Promise.resolve(jsonResponse({ messages: [], hasMore: false }));
      }
      return Promise.resolve(jsonResponse({ rooms: [] }));
    }) as typeof fetch;

    const ws = openSyncedClient({ rooms: [makeRoom("room-ack", "确认群", 0)] });
    await flushMicrotasks();
    // 先把房间标记为本地历史已同步，确保 15s 核对绝不被本地缓存短路。
    await refreshClubHubRoom("room-ack");
    const fetchCountBeforeSend = verifyFetchCount;

    await sendClubHubMessage({
      clientMsgId: "stuck-1",
      roomId: "room-ack",
      msgType: "text",
      body: { text: "业务卡死消息" },
    });
    await sendClubHubMessage({
      clientMsgId: "next-2",
      roomId: "room-ack",
      msgType: "text",
      body: { text: "后续正常消息" },
    });
    await flushMicrotasks();

    // 期间收到 pong 证明连接本身健康，但不应取消 stuck-1 的 15s 独立确认看门狗
    await vi.advanceTimersByTimeAsync(2_000);
    ws.receive({ type: "pong" });
    expect(getClubHubHealthForTest().probingSlow).toBe(false);

    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks(10);
    await flushClubHubOutboxMutationsForTest();

    // 必须真正访问服务端核对历史，且未确认时保留磁盘记录（needsManualRetry=true），同时解阻塞发送 next-2
    expect(verifyFetchCount).toBe(fetchCountBeforeSend + 1);
    const msgs = getClubHubRoomSnapshotForTest("room-ack")?.messages ?? [];
    expect(msgs.find((m) => m.clientMsgId === "stuck-1")?.state).toBe("failed");
    const persistedStuck = [...store.values()].find((entry) => entry.clientMsgId === "stuck-1");
    expect(persistedStuck?.needsManualRetry).toBe(true);
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["stuck-1", "next-2"]);

    // 服务端对 next-2 返回临时错误 internal -> 保留持久化并 2s 后自动重试一次
    ws.receive({
      type: "error",
      roomId: "room-ack",
      requestId: "next-2",
      code: "internal",
      message: "服务暂时繁忙",
    });
    expect(
      getClubHubRoomSnapshotForTest("room-ack")?.messages.find((m) => m.clientMsgId === "next-2")
        ?.state,
    ).toBe("pending");

    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send").filter(
        (f) => f.clientMsgId === "next-2",
      ).length,
    ).toBe(2);

    // 确认 next-2 后模拟重启：未确认的 stuck-1 必须从磁盘恢复为 failed 且不自动重发，用户显式删除后才删盘
    ws.receive({
      type: "msg.ack",
      roomId: "room-ack",
      clientMsgId: "next-2",
      messageId: "srv-next-2",
      seq: 1,
      createdAt: "2026-11-23T00:02:00.000Z",
    });
    await flushMicrotasks();
    await flushClubHubOutboxMutationsForTest();

    resetClubHubClientForTest();
    setClubHubOutboxStorageForTest(memoryStorage);
    const wsAfterRestart = openSyncedClient({ rooms: [makeRoom("room-ack", "确认群", 1)] });
    await flushMicrotasks();
    expect(
      getClubHubRoomSnapshotForTest("room-ack")?.messages.find((m) => m.clientMsgId === "stuck-1")
        ?.state,
    ).toBe("failed");
    expect(sentFrames(wsAfterRestart, "msg.send").length).toBe(0);

    // 用户手动重试仍使用原 clientMsgId，或显式删除后确认删盘
    await retryClubHubMessage("room-ack", "stuck-1");
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(wsAfterRestart, "msg.send").map(
        (f) => f.clientMsgId,
      ),
    ).toEqual(["stuck-1"]);
    wsAfterRestart.receive({
      type: "error",
      roomId: "room-ack",
      requestId: "stuck-1",
      code: "internal",
      message: "再次繁忙",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    wsAfterRestart.receive({
      type: "error",
      roomId: "room-ack",
      requestId: "stuck-1",
      code: "internal",
      message: "再次繁忙",
    });
    await flushClubHubOutboxMutationsForTest();
    expect(store.size).toBe(1);

    await discardClubHubMessage("room-ack", "stuck-1");
    expect(store.size).toBe(0);
    expect(
      getClubHubRoomSnapshotForTest("room-ack")?.messages.some((m) => m.clientMsgId === "stuck-1"),
    ).toBe(false);
  });

  it("复审回归 P1-1: 旧连接 15s 核对请求在新连接重发之后才返回，不得误伤新连接的在途消息", async () => {
    vi.useFakeTimers();
    const { store, storage: memoryStorage } = createMemoryOutboxStorage();
    setClubHubOutboxStorageForTest(memoryStorage);
    let resolveStaleVerify!: (response: Response) => void;
    globalThis.fetch = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes("/api/hub/rooms/room-race/messages")) {
        return new Promise<Response>((resolve) => {
          resolveStaleVerify = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ rooms: [] }));
    }) as typeof fetch;

    const ws1 = openSyncedClient({ rooms: [makeRoom("room-race", "竞态群", 0)] });
    await flushMicrotasks();

    await sendClubHubMessage({
      clientMsgId: "race-1",
      roomId: "room-race",
      msgType: "text",
      body: { text: "旧核对竞态" },
    });
    await flushMicrotasks();

    // 连接本身持续响应 pong（不触发心跳断连），但 15s 后仍未收到 msg.ack -> 发出核对请求
    await vi.advanceTimersByTimeAsync(2_000);
    ws1.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks();
    expect(resolveStaleVerify).toBeDefined();

    // 此时旧连接断线，新连接重连并启动新一轮 attempt 重发 race-1
    ws1.close();
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.receive(makeSyncDelta({ rooms: [makeRoom("room-race", "竞态群", 0)] }));
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws2, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["race-1"]);

    // 旧连接的空核对结果姗姗来迟：不得把 ws2 上的在途消息标失败或删盘
    resolveStaleVerify(jsonResponse({ messages: [], hasMore: false }));
    await flushMicrotasks(10);
    expect(
      getClubHubRoomSnapshotForTest("room-race")?.messages.find((m) => m.clientMsgId === "race-1")
        ?.state,
    ).toBe("pending");
    expect(store.size).toBe(1);

    // ws2 正常回执后核销落库
    ws2.receive({
      type: "msg.ack",
      roomId: "room-race",
      clientMsgId: "race-1",
      messageId: "srv-race-1",
      seq: 1,
      createdAt: "2026-11-23T00:03:00.000Z",
    });
    await flushMicrotasks();
    await flushClubHubOutboxMutationsForTest();
    expect(store.size).toBe(0);
  });

  it("复审回归 P1-2: 首次发送写盘 everSent=true 期间断线重连不得绕过写盘保护", async () => {
    vi.useFakeTimers();
    const { store, storage: baseStorage } = createMemoryOutboxStorage();
    let resolveWalWrite: (() => void) | null = null;
    let rejectWalWrite: ((reason: Error) => void) | null = null;
    let walWriteCount = 0;
    setClubHubOutboxStorageForTest({
      ...baseStorage,
      write: async (entry) => {
        if (entry.everSent) {
          walWriteCount += 1;
          if (walWriteCount === 1) {
            return new Promise<void>((resolve, reject) => {
              resolveWalWrite = () => {
                void baseStorage.write(entry).then(resolve, reject);
              };
              rejectWalWrite = reject;
            });
          }
        }
        return baseStorage.write(entry);
      },
    });
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    const ws1 = openSyncedClient({ rooms: [makeRoom("room-wal", "写盘保护群", 0)] });
    await flushMicrotasks();

    await sendClubHubMessage({
      clientMsgId: "wal-1",
      roomId: "room-wal",
      msgType: "text",
      body: { text: "首次发送保护" },
    });
    await flushMicrotaskTicks();

    // 写盘尚未完成：ws1 未发出 msg.send，且处于 preparing 阶段
    expect(sentFrames(ws1, "msg.send").length).toBe(0);
    expect(getClubHubHealthForTest().outboxMeta.get("wal-1")?.phase).toBe("preparing");
    expect(getClubHubHealthForTest().outboxMeta.get("wal-1")?.everSent).toBe(false);

    // 写盘期间断线并迅速重连 ws2：新连接不得绕过写盘直接发送
    ws1.close();
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.receive(makeSyncDelta({ rooms: [makeRoom("room-wal", "写盘保护群", 0)] }));
    await flushMicrotaskTicks();
    expect(sentFrames(ws2, "msg.send").length).toBe(0);

    // 若首次写盘最终失败：消息从未发出，everSent 保持 false（磁盘与内存一致）
    rejectWalWrite!(new Error("disk full"));
    await flushMicrotasks(10);
    expect(sentFrames(ws1, "msg.send").length).toBe(0);
    expect(sentFrames(ws2, "msg.send").length).toBe(0);
    expect(getClubHubHealthForTest().outboxMeta.get("wal-1")?.everSent).toBe(false);
    expect([...store.values()][0]?.everSent).toBe(false);

    // 后续重连恢复后写盘成功，才写入 everSent=true 并通过 ws3 发出一次
    ws2.close();
    await vi.advanceTimersByTimeAsync(1_200);
    const ws3 = FakeWebSocket.instances[2]!;
    ws3.open();
    ws3.receive(makeSyncDelta({ rooms: [makeRoom("room-wal", "写盘保护群", 0)] }));
    await flushMicrotasks();
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws3, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["wal-1"]);
    expect([...store.values()][0]?.everSent).toBe(true);
    expect(resolveWalWrite).not.toBeNull();
  });

  it("复审回归 P1-3: 取消队首消息 A 与网络恢复并发时，B 不得抢发乱序；A 删盘失败仍优先发 A", async () => {
    vi.useFakeTimers();
    const { storage: baseStorage } = createMemoryOutboxStorage();
    let rejectRemove!: (error: Error) => void;
    setClubHubOutboxStorageForTest({
      ...baseStorage,
      remove: () =>
        new Promise<void>((_resolve, reject) => {
          rejectRemove = reject;
        }),
    });
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ rooms: [] })) as typeof fetch;

    const ws1 = openSyncedClient({ rooms: [makeRoom("room-cancel", "取消保序群", 0)] });
    await flushMicrotasks();
    emitMobileNetworkStateForTest({ isConnected: false });
    ws1.close();

    await sendClubHubMessage({
      clientMsgId: "msg-a",
      roomId: "room-cancel",
      msgType: "text",
      body: { text: "消息A" },
    });
    await sendClubHubMessage({
      clientMsgId: "msg-b",
      roomId: "room-cancel",
      msgType: "text",
      body: { text: "消息B" },
    });

    // 用户开始取消队首 A，磁盘删除尚在途中
    const cancelPromise = cancelQueuedClubHubMessage("room-cancel", "msg-a");
    await flushMicrotaskTicks();
    expect(getClubHubHealthForTest().outboxMeta.get("msg-a")?.phase).toBe("canceling");

    // 恰好此时网络恢复并重连同步完成：B 必须等待 A 取消落定，绝不抢发
    emitMobileNetworkStateForTest({ isConnected: true });
    await vi.advanceTimersByTimeAsync(600);
    const ws2 = FakeWebSocket.instances.at(-1)!;
    ws2.open();
    ws2.receive(makeSyncDelta({ rooms: [makeRoom("room-cancel", "取消保序群", 0)] }));
    await flushMicrotaskTicks();
    expect(sentFrames(ws2, "msg.send").length).toBe(0);

    // 磁盘删除失败：取消报错，A 留在队首并严格先于 B 发出
    rejectRemove(new Error("remove failed"));
    await expect(cancelPromise).rejects.toThrow("remove failed");
    await flushMicrotasks(10);
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws2, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["msg-a"]);
  });

  it("终审回归 P1-1: 失败消息删除与重试并发互斥，绝不出现界面已删而重启复活", async () => {
    vi.useFakeTimers();
    const { store, storage: baseStorage } = createMemoryOutboxStorage();
    let resolveRemove: (() => void) | null = null;
    let resolveRetryWrite: (() => void) | null = null;
    let holdRemove = false;
    let holdRetryWrite = false;
    setClubHubOutboxStorageForTest({
      ...baseStorage,
      write: async (entry) => {
        if (holdRetryWrite && !entry.needsManualRetry && entry.everSent) {
          return new Promise<void>((resolve, reject) => {
            resolveRetryWrite = () => {
              void baseStorage.write(entry).then(resolve, reject);
            };
          });
        }
        return baseStorage.write(entry);
      },
      remove: async (scope) => {
        if (holdRemove) {
          return new Promise<void>((resolve, reject) => {
            resolveRemove = () => {
              void baseStorage.remove(scope).then(resolve, reject);
            };
          });
        }
        return baseStorage.remove(scope);
      },
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(jsonResponse({ messages: [], hasMore: false })) as typeof fetch;

    // 方向 A：先触发删除，并发重试必须被槽位拒绝且不得回写磁盘
    const ws = openSyncedClient({ rooms: [makeRoom("room-mutex", "互斥群", 0)] });
    await flushMicrotasks();
    await sendClubHubMessage({
      clientMsgId: "m-del-first",
      roomId: "room-mutex",
      msgType: "text",
      body: { text: "先删后重试" },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2_000);
    ws.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks(10);
    expect(
      getClubHubRoomSnapshotForTest("room-mutex")?.messages.find(
        (m) => m.clientMsgId === "m-del-first",
      )?.state,
    ).toBe("failed");

    holdRemove = true;
    const discardPromise = discardClubHubMessage("room-mutex", "m-del-first");
    await flushMicrotaskTicks();
    await expect(retryClubHubMessage("room-mutex", "m-del-first")).rejects.toThrow();
    resolveRemove!();
    await discardPromise;
    await flushMicrotasks();
    expect(store.size).toBe(0);
    expect(getClubHubRoomSnapshotForTest("room-mutex")?.messages).toHaveLength(0);

    // 重启后不得复活发送
    holdRemove = false;
    resetClubHubClientForTest();
    setClubHubOutboxStorageForTest(baseStorage);
    const wsAfterRestart = openSyncedClient({ rooms: [makeRoom("room-mutex", "互斥群", 0)] });
    await flushMicrotasks();
    expect(sentFrames(wsAfterRestart, "msg.send").length).toBe(0);

    // 方向 B：先触发重试（写盘中），并发删除必须被槽位拒绝且保留消息继续发送
    await sendClubHubMessage({
      clientMsgId: "m-retry-first",
      roomId: "room-mutex",
      msgType: "text",
      body: { text: "先重试后删" },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2_000);
    wsAfterRestart.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks(10);
    expect(
      getClubHubRoomSnapshotForTest("room-mutex")?.messages.find(
        (m) => m.clientMsgId === "m-retry-first",
      )?.state,
    ).toBe("failed");

    setClubHubOutboxStorageForTest({
      ...baseStorage,
      write: async (entry) => {
        if (holdRetryWrite && !entry.needsManualRetry && entry.everSent) {
          return new Promise<void>((resolve, reject) => {
            resolveRetryWrite = () => {
              void baseStorage.write(entry).then(resolve, reject);
            };
          });
        }
        return baseStorage.write(entry);
      },
    });
    holdRetryWrite = true;
    const retryPromise = retryClubHubMessage("room-mutex", "m-retry-first");
    await flushMicrotaskTicks();
    await expect(discardClubHubMessage("room-mutex", "m-retry-first")).rejects.toThrow();
    resolveRetryWrite!();
    await retryPromise;
    await flushMicrotasks();
    expect(
      getClubHubRoomSnapshotForTest("room-mutex")?.messages.find(
        (m) => m.clientMsgId === "m-retry-first",
      )?.state,
    ).toBe("pending");
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(wsAfterRestart, "msg.send").filter(
        (f) => f.clientMsgId === "m-retry-first",
      ).length,
    ).toBe(2);
  });

  it("终审回归 P1-2: 手动重试状态落盘失败时不误标 failed，保持与磁盘一致并给出明确反馈", async () => {
    vi.useFakeTimers();
    const { store, storage: baseStorage } = createMemoryOutboxStorage();
    setClubHubOutboxStorageForTest({
      ...baseStorage,
      write: async (entry) => {
        if (entry.needsManualRetry) {
          throw new Error("disk write failed");
        }
        return baseStorage.write(entry);
      },
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(jsonResponse({ messages: [], hasMore: false })) as typeof fetch;

    const ws = openSyncedClient({ rooms: [makeRoom("room-park", "落盘失败群", 0)] });
    await flushMicrotasks();
    await sendClubHubMessage({
      clientMsgId: "park-fail-1",
      roomId: "room-park",
      msgType: "text",
      body: { text: "落盘失败消息" },
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(2_000);
    ws.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks(10);

    // 磁盘仍为 needsManualRetry=false，界面必须保持 pending（不误承诺手动重试）并带明确错误提示
    const msgState = getClubHubRoomSnapshotForTest("room-park")?.messages.find(
      (m) => m.clientMsgId === "park-fail-1",
    );
    expect(msgState?.state).toBe("pending");
    expect(msgState?.error).toBeTruthy();
    const persisted = [...store.values()].find((entry) => entry.clientMsgId === "park-fail-1");
    expect(persisted?.needsManualRetry).toBeUndefined();
  });

  it("终审回归 P2: 15s 回执核对 HTTP 持续无响应时在有限超时后中止并解阻塞同房后续消息", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/hub/rooms/room-hang/messages")) {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(jsonResponse({ rooms: [] }));
    }) as typeof fetch;

    const ws = openSyncedClient({ rooms: [makeRoom("room-hang", "核对挂起群", 0)] });
    await flushMicrotasks();

    await sendClubHubMessage({
      clientMsgId: "hang-1",
      roomId: "room-hang",
      msgType: "text",
      body: { text: "核对挂起消息" },
    });
    await sendClubHubMessage({
      clientMsgId: "hang-2",
      roomId: "room-hang",
      msgType: "text",
      body: { text: "后续消息" },
    });
    await flushMicrotasks();

    // 15s 触发核对请求，但 HTTP 黑洞永不返回
    await vi.advanceTimersByTimeAsync(2_000);
    ws.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(13_000);
    await flushMicrotasks();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // 5s 核对超时后自动 abort，hang-1 转手动重试，hang-2 立即发出不被永久阻塞
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks(10);
    expect(capturedSignal?.aborted).toBe(true);
    expect(
      getClubHubRoomSnapshotForTest("room-hang")?.messages.find((m) => m.clientMsgId === "hang-1")
        ?.state,
    ).toBe("failed");
    expect(
      sentFrames<{ type: string; clientMsgId?: string }>(ws, "msg.send").map((f) => f.clientMsgId),
    ).toEqual(["hang-1", "hang-2"]);
  });

  it("requests the thumbnail separately from the original and forwards cancellation", async () => {
    const fetchCalls: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init });
      if (url.includes("/attachments/")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200 });
      }
      return jsonResponse({ rooms: [] });
    }) as typeof fetch;

    openSyncedClient({ rooms: [makeRoom("room-1", "图片群", 1)] });
    await flushMicrotasks();

    const controller = new AbortController();
    const bytes = await readClubHubAttachment(
      { roomId: "room-1", attachmentId: "att-1", variant: "thumbnail" },
      controller.signal,
    );
    expect(Array.from(bytes)).toEqual([0xff, 0xd8, 0xff]);
    const thumbFetch = fetchCalls.find((call) => call.url.includes("/attachments/att-1"));
    expect(thumbFetch?.url).toContain("/rooms/room-1/attachments/att-1?variant=thumbnail");
    expect(thumbFetch?.init?.signal).toBe(controller.signal);

    // Original read omits ?variant=thumbnail.
    await readClubHubAttachment(
      { roomId: "room-1", attachmentId: "att-1" },
      new AbortController().signal,
    );
    const origFetch = fetchCalls.filter((call) => call.url.includes("/attachments/att-1")).at(-1);
    expect(origFetch?.url.endsWith("/rooms/room-1/attachments/att-1")).toBe(true);
  });
});
