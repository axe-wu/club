// @effect-diagnostics nodeBuiltinImport:off -- 端到端测试用临时 SQLite 文件验证持久化。
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HubRoomResult,
  type HubClientEvent,
  type HubClientFrame,
  type HubDevSessionResult,
  type HubNodeFrame,
  type HubRoom,
  type HubServerFrame,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Path from "effect/Path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClubAuth from "../app/DesktopClubAuth.ts";
import { ElectronSafeStorage } from "../electron/ElectronSafeStorage.ts";
import { ElectronWindow } from "../electron/ElectronWindow.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronPowerSaveBlocker from "../electron/ElectronPowerSaveBlocker.ts";
import * as Client from "./ClubHubClient.ts";
import { openClubLocalSyncStore } from "./ClubLocalSyncStore.ts";

const decodeRoom = Schema.decodeUnknownSync(HubRoomResult);
const HUB_FIXTURE_PATH = new URL("../../../hub/src/server.testFixture.ts", import.meta.url)
  .pathname;

type Ack = Extract<HubServerFrame, { type: "msg.ack" }>;
type HubFixture = {
  startTestHub: (allowDevAuth: boolean) => Promise<{
    origin: string;
    port: number;
    session: (account: string, name: string) => Promise<HubDevSessionResult>;
    query: (statement: string) => Promise<string>;
    close: () => Promise<void>;
  }>;
  hubClient: (
    origin: string,
    token: string,
  ) => {
    request: (path: string, input: unknown) => Promise<Response>;
  };
  openSocket: (
    port: number,
    token: string,
  ) => Promise<{
    send: (frame: HubClientFrame) => void;
    next: (type: "msg.ack") => Promise<Ack>;
    close: () => Promise<void>;
  }>;
  openNode: (
    port: number,
    token: string,
  ) => Promise<{
    send: (frame: HubNodeFrame) => void;
    next: () => Promise<{ type: string; code?: string }>;
    close: () => Promise<void>;
  }>;
};

type EventOf<T extends HubClientEvent["type"]> = Extract<HubClientEvent, { type: T }>;
type Service = Client.ClubHubClient["Service"];
type Next = <T extends HubClientEvent["type"]>(
  type: T,
  matches: (event: EventOf<T>) => boolean,
) => Promise<EventOf<T>>;
type FakeEventWebSocket = EventTarget & {
  readyState: number;
  closeCalled: number;
  sent: string[];
  send: (data: string) => void;
  close: () => void;
};

function acquireTempDir(prefix: string) {
  return Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
}

function acquireDesktopHub() {
  return Effect.gen(function* () {
    // Hub 的测试夹具由自己的 TS 项目检查，桌面只加载其运行时入口。
    const fixture: HubFixture = yield* Effect.promise(() => import(HUB_FIXTURE_PATH));
    const hub = yield* Effect.acquireRelease(
      Effect.promise(() => fixture.startTestHub(true)),
      (instance) => Effect.promise(() => instance.close()),
    );
    return { ...fixture, hub };
  });
}

function makeFakeEventWebSocket(options?: {
  readonly hangOnClose?: boolean;
  readonly onOpenSocket?: (socket: FakeEventWebSocket) => void;
}): WebSocket {
  const target = new EventTarget();
  const fake: FakeEventWebSocket = Object.assign(target, {
    readyState: WebSocket.OPEN as number,
    closeCalled: 0,
    sent: [] as string[],
    send(data: string) {
      fake.sent.push(data);
    },
    close() {
      fake.closeCalled += 1;
      // hangOnClose=true 时故意不更新状态也不派发 close，模拟半开 TCP 挂死。
      if (!options?.hangOnClose) {
        fake.readyState = WebSocket.CLOSED;
      }
    },
  });
  options?.onOpenSocket?.(fake);
  queueMicrotask(() => target.dispatchEvent(new Event("open")));
  return fake as unknown as WebSocket;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readDatabase(directory: string) {
  const file = (await NodeFSP.readdir(directory)).find((entry) => entry.endsWith(".sqlite"));
  if (!file) throw new Error("找不到本地缓存");
  return new NodeSqlite.DatabaseSync(NodePath.join(directory, file), { readOnly: true });
}

function withClient(
  directory: string,
  exercise: (client: Service, next: Next) => Effect.Effect<void>,
  layerOptions?: Parameters<typeof Client.layer>[2],
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const client = yield* Client.ClubHubClient;
      const waiters = new Set<(event: HubClientEvent) => void>();
      yield* client.subscribe((event) => waiters.forEach((notify) => notify(event)));
      const next: Next = (type, matches) =>
        new Promise((resolve) => {
          const notify = (event: HubClientEvent) => {
            if (event.type !== type || !matches(event as EventOf<typeof type>)) return;
            waiters.delete(notify);
            resolve(event as EventOf<typeof type>);
          };
          waiters.add(notify);
        });
      yield* exercise(client, next);
    }),
  ).pipe(Effect.provide(Client.layer(directory, undefined, layerOptions)));
}

async function connectClient(
  client: Service,
  next: Next,
  input: Parameters<Service["connect"]>[0],
) {
  const connected = next("state", ({ state }) => state.status === "connected");
  client.connect(input);
  return connected;
}

function sentClientFrames<T extends HubClientFrame["type"]>(
  spy: { mock: { calls: unknown[][] } },
  type: T,
): Array<Extract<HubClientFrame, { type: T }>>;
function sentClientFrames(spy: { mock: { calls: unknown[][] } }): HubClientFrame[];
function sentClientFrames(spy: { mock: { calls: unknown[][] } }, type?: string) {
  const frames = spy.mock.calls.map(([payload]) => JSON.parse(String(payload)) as HubClientFrame);
  return type ? frames.filter((frame) => frame.type === type) : frames;
}

async function createHubGroup(
  client: ReturnType<HubFixture["hubClient"]>,
  name: string,
  visibility: "public" | "private",
) {
  const response = await client.request("/api/hub/rooms", { kind: "group", name, visibility });
  return decodeRoom(await response.json()).room;
}

it.live("hubEndpointUrl 与桌面 Club 连接保留 UAT Hub 子路径与查询参数", () =>
  Effect.gen(function* () {
    expect(
      Client.hubEndpointUrl("https://staging.example.test/club", "api/hub/rooms?view=public").href,
    ).toBe("https://staging.example.test/club/api/hub/rooms?view=public");
    expect(Client.hubEndpointUrl("https://staging.example.test/club", "ws/client").href).toBe(
      "https://staging.example.test/club/ws/client",
    );
    expect(Client.hubEndpointUrl("http://127.0.0.1:18579", "api/hub/me").href).toBe(
      "http://127.0.0.1:18579/api/hub/me",
    );

    const directory = yield* acquireTempDir("club-hub-prefix-");
    const fetchRequest = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 403 }));
    yield* withClient(directory, (client) =>
      Effect.promise(async () => {
        const state = client.connectWithTokenProvider({
          url: "https://example.test/club/",
          credential: "account:prefix-test",
          getToken: async () => "test-only",
        });
        await vi.waitFor(() => expect(fetchRequest).toHaveBeenCalled());
        expect(state.url).toBe("https://example.test/club");
        expect(String(fetchRequest.mock.calls[0]?.[0])).toBe(
          "https://example.test/club/api/hub/me",
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => fetchRequest.mockRestore())));
  }).pipe(Effect.scoped),
);

it.live("从真实 Hub 同步、掉线自动提交发送与已读，并在 Hub 关闭后冷读 SQLite", () =>
  Effect.gen(function* () {
    const directory = yield* acquireTempDir("club-desktop-hub-");
    const roomId = yield* Effect.scoped(
      Effect.gen(function* () {
        const { hub, hubClient, openSocket, openNode } = yield* acquireDesktopHub();
        const { alice, bob, roomId } = yield* Effect.promise(async () => {
          const [alice, bob] = await Promise.all([
            hub.session("alice", "Alice"),
            hub.session("bob", "Bob"),
          ]);
          const response = await hubClient(hub.origin, alice.token).request("/api/hub/rooms", {
            kind: "dm_human",
            peerUserId: bob.user.id,
          });
          expect(response.status).toBe(200);
          const result = await response.json();
          const legacy = structuredClone(result);
          delete legacy.room.sourceSeq;
          expect(decodeRoom(legacy).room.sourceSeq).toBeNull();
          return { alice, bob, roomId: decodeRoom(result).room.id };
        });
        const peer = yield* Effect.acquireRelease(
          Effect.promise(() => openSocket(hub.port, bob.token)),
          (instance) => Effect.promise(() => instance.close()),
        );
        const node = yield* Effect.acquireRelease(
          Effect.promise(() => openNode(hub.port, alice.token)),
          (instance) => Effect.promise(() => instance.close()),
        );
        yield* withClient(directory, (client, next) =>
          Effect.promise(async () => {
            const input = { url: hub.origin, token: alice.token, userId: alice.user.id };
            const send = (clientMsgId: string, text: string) =>
              ({
                type: "msg.send",
                roomId,
                clientMsgId,
                msgType: "text",
                body: { text },
              }) as const;
            const snapshotOf = (id = roomId) => client.getRoomSnapshot({ roomId: id });
            const connected = () => next("state", ({ state }) => state.status === "connected");

            peer.send({
              ...send("seed", "历史消息"),
              mentions: [{ actorKind: "user", actorId: alice.user.id }],
            });
            const seed = await peer.next("msg.ack");
            const earlyReaction = {
              roomId,
              messageSeq: seed.seq,
              actorKind: "user",
              actorId: bob.user.id,
              emoji: "👀",
              active: true,
              createdAt: seed.createdAt,
            } as const;
            const earlyApproval = {
              id: "early-approval",
              roomId,
              requestSeq: seed.seq,
              requesterUserId: bob.user.id,
              agentId: "early-agent",
              ownerUserId: alice.user.id,
              status: "pending",
              decisionSeq: null,
              taskRoomId: null,
              scope: null,
              revokedAt: null,
              createdAt: seed.createdAt,
            } as const;
            const sendFrame = WebSocket.prototype.send;
            let socket: WebSocket | undefined;
            const deliver = (frame: HubServerFrame) =>
              socket!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
            using sends = vi.spyOn(WebSocket.prototype, "send").mockImplementationOnce(function (
              this: WebSocket,
              data,
            ) {
              socket = this;
              deliver({ type: "reaction.updated", reaction: earlyReaction });
              deliver({ type: "approval.updated", approval: earlyApproval });
              deliver({
                type: "reaction.updated",
                reaction: { ...earlyReaction, active: false, createdAt: null },
              });
              sendFrame.call(this, data);
            });
            const synced = connected();
            const openedEye = next(
              "reaction.updated",
              ({ reaction }) => reaction.emoji === "👀" && reaction.active,
            );
            const closedEye = next(
              "reaction.updated",
              ({ reaction }) => reaction.emoji === "👀" && !reaction.active,
            );
            let activeToken = alice.token;
            const getToken = vi.fn(async (forceRefresh?: boolean) =>
              forceRefresh || getToken.mock.calls.length > 1 ? activeToken : "expired-token",
            );
            client.connectWithTokenProvider({
              url: input.url,
              credential: "account:fixture-hub",
              getToken,
            });
            const { state } = await synced;
            expect(state.account).toBe(alice.user.account);
            expect(state.memberId).toBe(alice.user.memberId);
            expect(JSON.parse(String(sends.mock.calls[0]?.[0]))).toMatchObject({
              type: "sync.hello",
              protocolVersion: 5,
            });
            expect(await snapshotOf()).toMatchObject({
              approvals: [earlyApproval],
              reactions: [],
            });
            expect(client.listApprovals()).toMatchObject([
              {
                id: earlyApproval.id,
                roomId,
                requestSeq: seed.seq,
                agentId: "early-agent",
                ownerUserId: alice.user.id,
                status: "pending",
                requesterName: "Bob",
                requestText: "历史消息",
                taskNumber: null,
              },
            ]);
            await openedEye;
            await closedEye;
            deliver({
              type: "reaction.updated",
              reaction: { ...earlyReaction, roomId: "not-synced" },
            });
            deliver({
              type: "approval.updated",
              approval: { ...earlyApproval, roomId: "not-synced" },
            });
            expect(socket?.readyState).toBe(WebSocket.OPEN);
            expect(getToken.mock.calls.slice(0, 3)).toEqual([[undefined], [true], []]);
            expect(
              await NodeFSP.readFile(NodePath.join(directory, "active.json"), "utf8"),
            ).not.toContain(alice.token);
            expect(client.listRoomSummaries()).toMatchObject([
              {
                id: roomId,
                unreadCount: 1,
                lastReadSeq: 0,
                hasUnreadMention: true,
                lastMessage: { text: "历史消息", senderName: "Bob" },
              },
            ]);
            const initialSnap = await snapshotOf();
            expect(initialSnap).toMatchObject({
              members: [expect.anything(), expect.anything()],
              messages: [{ id: seed.messageId, state: "committed" }],
            });
            expect(initialSnap?.members.map(({ actor }) => actor?.name).toSorted()).toEqual([
              "Alice",
              "Bob",
            ]);

            const reaction = { roomId, messageSeq: seed.seq, emoji: "👌" };
            const changed = next("reaction.updated", ({ reaction }) => reaction.active);
            await client.toggleReaction({ ...reaction, active: true });
            await changed;
            expect((await snapshotOf())?.reactions).toMatchObject([
              { ...reaction, actorId: alice.user.id },
            ]);

            activeToken = (await hub.session("alice", "Alice")).token;
            expect(activeToken).not.toBe(alice.token);
            const lost = next("state", ({ state }) => state.status === "disconnected");
            (sends.mock.contexts[0] as WebSocket).close();
            await lost;
            const removed = await hubClient(hub.origin, activeToken).request(
              `/api/hub/rooms/${roomId}/reactions`,
              { messageSeq: seed.seq, emoji: "👌", active: false },
            );
            expect(removed.status).toBe(200);
            const { type: _type, ...offline } = send("offline", "离线消息");
            const pending = client.sendMessage(offline);
            expect(pending).toMatchObject({ state: "pending", seq: null });
            expect((await snapshotOf())?.messages.at(-1)).toEqual(pending);
            client.markRead({ roomId, lastReadSeq: 1 });
            expect(client.listRoomSummaries()[0]).toMatchObject({
              lastReadSeq: 1,
              unreadCount: 0,
              hasUnreadMention: false,
            });

            const committed = next(
              "message",
              ({ message }) => message.clientMsgId === "offline" && message.state === "committed",
            );
            using db = await readDatabase(directory);
            const outboxCount = db.prepare("SELECT count(*) AS count FROM local_outbox");
            const readAck = next("rooms", () => outboxCount.get()?.count === 0);
            const tokenCallsBeforeReconnect = getToken.mock.calls.length;
            const reconnected = connected();
            const { message } = await committed;
            await reconnected;
            expect((await snapshotOf())?.reactions).toEqual([]);
            expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
            expect(getToken.mock.calls.length).toBeGreaterThanOrEqual(
              tokenCallsBeforeReconnect + 2,
            );
            expect(await getToken.mock.results[tokenCallsBeforeReconnect + 1]?.value).toBe(
              activeToken,
            );
            await readAck;
            expect(message).toMatchObject({ seq: 2, state: "committed" });
            expect(message.id).not.toBe(pending.id);
            expect(
              await hub.query("SELECT count(*) FROM hub_messages WHERE client_msg_id = 'offline'"),
            ).toBe("1");
            expect(
              await hub.query(
                `SELECT last_read_seq FROM hub_effective_room_members WHERE room_id = '${roomId}' AND actor_id = '${alice.user.id}'`,
              ),
            ).toBe("1");
            expect(outboxCount.get()?.count).toBe(0);
            expect(
              db
                .prepare(
                  "SELECT count(*) AS count FROM local_messages WHERE client_msg_id = 'offline'",
                )
                .get()?.count,
            ).toBe(1);

            const live = next(
              "message",
              ({ message }) =>
                message.clientMsgId === "offline" && message.senderId === bob.user.id,
            );
            // 另一发送者复用同一幂等键时仍是独立消息。
            peer.send(send("offline", "实时消息"));
            const { message: incoming } = await live;
            expect((await snapshotOf())?.messages.at(-1)).toEqual(incoming);
            expect(await client.getRoomSnapshot({ roomId, limit: 1 })).toMatchObject({
              hasMore: true,
              messages: [{ seq: 3 }],
            });
            expect(await client.getRoomSnapshot({ roomId, beforeSeq: 3, limit: 1 })).toMatchObject({
              hasMore: true,
              messages: [{ seq: 2 }],
            });

            node.send({
              type: "node.register",
              nodeId: "test-node",
              name: "测试节点",
              agents: [
                {
                  id: "test-agent",
                  name: "测试 Agent",
                  description: "",
                  avatarUrl: null,
                  mentionable: true,
                },
              ],
            });
            node.send({
              type: "stream.delta",
              roomId,
              runId: "ready",
              agentId: "test-agent",
              delta: "",
            });
            expect(await node.next()).toMatchObject({ type: "error", code: "forbidden" });
            // 跨 Owner 协作默认关闭，这里需要审批流程，先为该 Agent 开启。
            expect(
              (
                await hubClient(hub.origin, alice.token).request(
                  "/api/hub/agents/test-agent/collaboration",
                  { enabled: true },
                )
              ).status,
            ).toBe(200);
            await hub.query(`
              INSERT INTO hub_nodes (id, owner_user_id, name)
              SELECT 'bob-node', id, 'Bob Node' FROM hub_users WHERE account = 'bob';
              INSERT INTO hub_agents (id, owner_user_id, node_id, name)
              SELECT 'bob-agent', owner_user_id, id, 'A 测试 Agent'
                FROM hub_nodes WHERE id = 'bob-node';
            `);
            expect(await client.searchAgents({ q: "测试", limit: 1 })).toMatchObject({
              agents: [{ id: "bob-agent" }],
            });
            expect(await client.searchAgents({ q: "测试", limit: 1, owner: "me" })).toMatchObject({
              agents: [{ id: "test-agent" }],
            });
            await client.createRoom({ kind: "group", name: "公开群", visibility: "public" });
            const {
              rooms: [group],
            } = await client.listPublicRooms({ q: "公开群", limit: 1 });
            expect(group?.name).toBe("公开群");
            await client.joinRoom(group!.id);
            const added = next("rooms", ({ rooms }) =>
              rooms.some(({ members }) =>
                members.some(({ actorId, name }) => actorId === "test-agent" && name !== null),
              ),
            );
            await client.addMember({
              roomId: group!.id,
              actorKind: "agent",
              actorId: "test-agent",
            });
            await added;
            expect(await client.searchUsers({ q: "Bob" })).toMatchObject({
              users: [{ id: bob.user.id }],
            });

            const count = db.prepare("SELECT count(*) AS count FROM local_messages");
            const before = count.get()?.count;
            const stream = next("stream.delta", ({ runId }) => runId === "live-run");
            node.send({
              type: "stream.delta",
              roomId: group!.id,
              runId: "live-run",
              agentId: "test-agent",
              delta: "流式片段",
            });
            // 同步后客户端已报告查看中的房间（渲染进程尚未报告任何房间），未查看的房间只收状态帧。
            expect(await stream).toMatchObject({ runId: "live-run", delta: "" });
            expect(count.get()?.count).toBe(before);

            await client.addMember({ roomId: group!.id, actorKind: "user", actorId: bob.user.id });
            const requested = next(
              "approval.updated",
              ({ approval }) => approval.roomId === group!.id && approval.status === "pending",
            );
            peer.send({
              ...send("approval-request", "请 Agent 看一下"),
              roomId: group!.id,
              mentions: [{ actorKind: "agent", actorId: "test-agent" }],
            });
            const { approval } = await requested;
            const rejectedApproval = next(
              "approval.updated",
              (event) => event.approval.id === approval.id && event.approval.status === "rejected",
            );
            expect(
              await client.decideApproval({
                roomId: group!.id,
                approvalId: approval.id,
                decision: "rejected",
              }),
            ).toMatchObject({ approval: { status: "rejected" }, taskRoom: null });
            await rejectedApproval;
            expect((await snapshotOf(group!.id))?.approvals).toMatchObject([
              { id: approval.id, status: "rejected" },
            ]);
            expect(
              db
                .prepare("SELECT count(*) AS count FROM local_approvals WHERE room_id = ?")
                .get(group!.id)?.count,
            ).toBe(1);

            const { room: task } = await client.createTask({
              name: "桌面任务",
              parentRoomId: group!.id,
              assigneeAgentId: "test-agent",
              body: "验收桌面入口",
            });
            expect(task).toMatchObject({
              kind: "task",
              assigneeAgentId: "test-agent",
              taskStatus: "open",
            });
            const taskUpdated = next("rooms", ({ rooms }) =>
              rooms.some(({ id, taskStatus }) => id === task.id && taskStatus === "done"),
            );
            // 回告卡由 Hub 在完成时自动发回群里。
            const recapEvent = next(
              "message",
              ({ roomId, message }) => roomId === group!.id && message.msgType === "task_card",
            );
            const { room: completed } = await client.setTaskStatus({
              roomId: task.id,
              taskStatus: "done",
            });
            expect(completed.taskStatus).toBe("done");
            await taskUpdated;
            expect(client.listRoomSummaries()).toContainEqual(
              expect.objectContaining({ id: task.id, taskStatus: "done" }),
            );

            const { message: recapMessage } = await recapEvent;
            expect(recapMessage).toMatchObject({ roomId: group!.id, msgType: "task_card" });
            expect((await snapshotOf(group!.id))?.messages.at(-1)).toMatchObject({
              id: recapMessage.id,
              state: "committed",
            });

            const rejected = next(
              "message",
              ({ message }) => message.clientMsgId === "oversized" && message.state === "failed",
            );
            client.sendMessage({
              roomId: group!.id,
              clientMsgId: "oversized",
              msgType: "text",
              body: "x".repeat(256 * 1024),
            });
            await rejected;
            expect(outboxCount.get()?.count).toBe(0);

            const bobConnected = connected();
            client.connect({ url: hub.origin, token: bob.token });
            expect(client.listRoomSummaries()).toEqual([]);
            expect(await bobConnected).toMatchObject({ state: { userId: bob.user.id } });
            expect(await snapshotOf(group!.id)).toMatchObject({
              approvals: [{ id: approval.id, status: "rejected" }],
            });

            await connectClient(client, next, input);
            client.disconnect();
          }),
        );
        return roomId;
      }),
    );
    yield* withClient(directory, (client) =>
      Effect.promise(async () => {
        expect(client.getState().status).toBe("disconnected");
        expect(client.listRoomSummaries()).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: roomId, lastReadSeq: 1 })]),
        );
        const snap = await client.getRoomSnapshot({ roomId });
        expect(snap?.members).toHaveLength(2);
        expect(snap?.messages.map(({ seq }) => seq)).toEqual([1, 2, 3]);
      }),
    );
    yield* Effect.promise(async () => {
      const legacyFile = NodePath.join(directory, "legacy-v1.db");
      using cached = await readDatabase(directory);
      await NodeSqlite.backup(cached, legacyFile);
      const userId = cached
        .prepare(
          "SELECT actor_id FROM local_room_members WHERE room_id = ? AND actor_kind = 'user' ORDER BY actor_id LIMIT 1",
        )
        .get(roomId)?.actor_id;
      expect(typeof userId).toBe("string");
      {
        using legacy = new NodeSqlite.DatabaseSync(legacyFile);
        legacy.exec(`
          DROP TABLE local_reactions;
          DROP TABLE local_approvals;
          UPDATE local_rooms SET data = json_remove(data, '$.sourceSeq');
          PRAGMA user_version = 1;
        `);
      }
      const migrated = openClubLocalSyncStore(legacyFile, String(userId));
      try {
        expect(migrated.getSyncHello().metadataCursor).toBeNull();
        expect(migrated.getRoomSnapshot({ roomId })).toMatchObject({
          room: { sourceSeq: null },
          messages: [{ seq: 1 }, { seq: 2 }, { seq: 3 }],
          reactions: [],
          approvals: [],
        });
      } finally {
        migrated.close();
      }
      {
        using upgraded = new NodeSqlite.DatabaseSync(legacyFile);
        expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(6);
        expect(
          upgraded
            .prepare(
              "EXPLAIN QUERY PLAN SELECT id FROM local_approvals WHERE json_extract(data, '$.ownerUserId') = ?",
            )
            .all("owner")
            .map(({ detail }) => detail),
        ).toEqual([expect.stringContaining("USING INDEX local_approvals_owner")]);
      }
    });
  }),
);

it.live("Hub 工具校验 Agent 归属，取消确认时不添加成员", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub } = yield* acquireDesktopHub();
      const directory = yield* acquireTempDir("club-desktop-hub-");
      const owner = yield* Effect.promise(() => hub.session("owner", "Owner"));
      const peer = yield* Effect.promise(() => hub.session("peer", "Peer"));
      yield* Effect.promise(() =>
        hub.query(`
          INSERT INTO hub_nodes (id, owner_user_id, name)
          SELECT 'owner-node', id, name FROM hub_users WHERE account = 'owner';
          INSERT INTO hub_agents (id, owner_user_id, node_id, name)
          SELECT 'owner-agent', owner_user_id, id, 'Owner Agent' FROM hub_nodes WHERE id = 'owner-node';
          INSERT INTO hub_nodes (id, owner_user_id, name)
          SELECT 'peer-node', id, name FROM hub_users WHERE account = 'peer';
          INSERT INTO hub_agents (id, owner_user_id, node_id, name, mentionable)
          SELECT 'peer-agent', owner_user_id, id, 'Peer Agent', true FROM hub_nodes WHERE id = 'peer-node';
        `),
      );
      yield* withClient(directory, (client, next) =>
        Effect.gen(function* () {
          const wsSends = vi.spyOn(WebSocket.prototype, "send");
          try {
            yield* Effect.promise(() =>
              connectClient(client, next, { url: hub.origin, token: owner.token }),
            );
            const { room } = yield* Effect.promise(() =>
              client.createRoom({ kind: "group", name: "测试群", visibility: "private" }),
            );
            const runHubTool = (
              request: Parameters<Service["runToolAction"]>[0]["request"],
              agentId = "owner-agent",
            ) => client.runToolAction({ kind: "hub", agentId, request });

            const addPeerRequest = {
              operation: "add_members" as const,
              roomId: room.id,
              members: [{ actorKind: "user" as const, actorId: peer.user.id }],
            };
            expect(yield* runHubTool(addPeerRequest, "unregistered")).toEqual({
              status: "hub_error",
              httpStatus: 403,
              message: "只能使用自己拥有的 Agent",
            });
            const read = runHubTool({ operation: "room", roomId: room.id });
            expect(yield* read).toMatchObject({
              status: "hub_result",
              data: { members: [{ actorId: owner.user.id }] },
            });
            expect(yield* runHubTool(addPeerRequest)).toMatchObject({
              status: "hub_result",
              data: { members: [{ actorId: peer.user.id }] },
            });
            expect(yield* read).toMatchObject({
              status: "hub_result",
              data: {
                members: expect.arrayContaining([
                  expect.objectContaining({ actorId: peer.user.id }),
                ]),
              },
            });
            yield* Effect.promise(() =>
              client.addMember({ roomId: room.id, actorKind: "agent", actorId: "owner-agent" }),
            );
            yield* Effect.promise(() =>
              hub.query(
                `INSERT INTO hub_room_members (room_id, actor_kind, actor_id) VALUES ('${room.id}', 'agent', 'peer-agent') ON CONFLICT DO NOTHING`,
              ),
            );
            const searchJoinedRooms = {
              operation: "rooms" as const,
              input: { q: "测试", view: "joined" as const, limit: 10, includeMembers: true },
            };
            expect(yield* runHubTool(searchJoinedRooms)).toMatchObject({
              status: "hub_result",
              data: {
                rooms: [
                  expect.objectContaining({
                    id: room.id,
                    name: "测试群",
                    members: expect.arrayContaining([
                      expect.objectContaining({ actorKind: "agent", actorId: "owner-agent" }),
                    ]),
                  }),
                ],
              },
            });
            // 本机缓存命中（agent 已在 local_actors 且房间目录已同步）时，查已加入群+成员与本机同事均零 Hub HTTP 请求。
            const fetchSpy = vi.spyOn(globalThis, "fetch");
            try {
              expect(yield* runHubTool(searchJoinedRooms)).toMatchObject({
                status: "hub_result",
                data: { rooms: [expect.objectContaining({ id: room.id })] },
              });
              expect(
                yield* runHubTool({
                  operation: "users",
                  input: { q: "Peer", source: "cache_first", limit: 10 },
                }),
              ).toMatchObject({
                status: "hub_result",
                data: { users: [expect.objectContaining({ id: peer.user.id })] },
              });
              expect(yield* runHubTool({ operation: "task_index" })).toMatchObject({
                status: "hub_result",
                data: {
                  currentUserId: owner.user.id,
                  rooms: expect.arrayContaining([expect.objectContaining({ id: room.id })]),
                },
              });
              expect(fetchSpy).not.toHaveBeenCalled();
            } finally {
              fetchSpy.mockRestore();
            }
            const directoryLookup = runHubTool({
              operation: "users",
              input: { q: "peer", source: "directory" },
            });
            expect(yield* directoryLookup).toMatchObject({
              status: "hub_result",
              data: { users: [{ id: peer.user.id, name: "Peer" }] },
            });
            yield* Effect.promise(() =>
              hub.query("UPDATE hub_users SET name = 'Renamed Peer' WHERE account = 'peer'"),
            );
            expect.soft(yield* directoryLookup).toMatchObject({
              status: "hub_result",
              data: { users: [{ id: peer.user.id, name: "Renamed Peer" }] },
            });
            expect(
              yield* runHubTool({
                operation: "send_message",
                roomId: room.id,
                input: {
                  clientMsgId: "desktop-tool-send-1",
                  msgType: "text",
                  body: { text: "@Peer Agent 你好" },
                  mentions: [
                    { actorKind: "user", actorId: peer.user.id },
                    { actorKind: "agent", actorId: "peer-agent" },
                  ],
                },
              }),
            ).toMatchObject({
              status: "hub_result",
              data: {
                message: {
                  roomId: room.id,
                  senderKind: "agent",
                  senderId: "owner-agent",
                  clientMsgId: "desktop-tool-send-1",
                  mentions: [
                    { actorKind: "user", actorId: peer.user.id },
                    { actorKind: "agent", actorId: "peer-agent" },
                  ],
                },
                tasks: [],
                approvals: [
                  expect.objectContaining({
                    roomId: room.id,
                    agentId: "peer-agent",
                    ownerUserId: peer.user.id,
                    status: "pending",
                  }),
                ],
              },
            });
            const snapshotAfterSend = yield* Effect.promise(() =>
              client.getRoomSnapshot({ roomId: room.id }),
            );
            expect(snapshotAfterSend?.approvals).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  roomId: room.id,
                  agentId: "peer-agent",
                  status: "pending",
                }),
              ]),
            );
            // 附件超限先 stat 拦截不读进内存，且缺失/TOCTOU/超限均返回明确 hub_error 而非 unavailable
            const oversizedPath = NodePath.join(directory, "oversized.bin");
            const emptyAfterStatPath = NodePath.join(directory, "toctou.png");
            yield* Effect.promise(async () => {
              const handle = await NodeFSP.open(oversizedPath, "w");
              try {
                await handle.truncate(HUB_MESSAGE_MAX_ATTACHMENT_BYTES + 1);
              } finally {
                await handle.close();
              }
              await NodeFSP.writeFile(emptyAfterStatPath, Buffer.from([1, 2, 3, 4]));
            });
            const readFileSpy = vi.spyOn(NodeFS.promises, "readFile");
            try {
              const oversizedRes = yield* runHubTool({
                operation: "send_message",
                roomId: room.id,
                input: {
                  clientMsgId: "desktop-tool-att-oversized",
                  msgType: "text",
                  body: { text: "超大文件" },
                },
                attachments: [
                  {
                    path: oversizedPath,
                    name: "oversized.bin",
                    mimeType: "application/pdf",
                  },
                ],
              });
              expect(oversizedRes).toMatchObject({
                status: "hub_error",
                httpStatus: 400,
                message: expect.stringContaining("50"),
              });
              expect(readFileSpy).not.toHaveBeenCalled();

              const missingRes = yield* runHubTool({
                operation: "send_message",
                roomId: room.id,
                input: {
                  clientMsgId: "desktop-tool-att-missing",
                  msgType: "text",
                  body: { text: "缺失文件" },
                },
                attachments: [
                  {
                    path: NodePath.join(directory, "missing.png"),
                    name: "missing.png",
                    mimeType: "image/png",
                  },
                ],
              });
              expect(missingRes).toMatchObject({
                status: "hub_error",
                httpStatus: 400,
                message: expect.stringContaining("missing.png"),
              });

              // 模拟 TOCTOU：stat 时非空，实际 readFile 读到空缓冲，复核拦截并透传 hub_error
              readFileSpy.mockResolvedValueOnce(Buffer.alloc(0));
              const toctouRes = yield* runHubTool({
                operation: "send_message",
                roomId: room.id,
                input: {
                  clientMsgId: "desktop-tool-att-toctou",
                  msgType: "text",
                  body: { text: "TOCTOU" },
                },
                attachments: [
                  {
                    path: emptyAfterStatPath,
                    name: "toctou.png",
                    mimeType: "image/png",
                  },
                ],
              });
              expect(toctouRes).toMatchObject({
                status: "hub_error",
                httpStatus: 400,
                message: expect.any(String),
              });
            } finally {
              readFileSpy.mockRestore();
            }
            yield* Effect.promise(() =>
              hub.query(`
              INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
              VALUES ('${room.id}', 2, 'unseen-message', 'user', '${owner.user.id}', 'text', '{"text":"未同步消息"}');
              UPDATE hub_rooms SET last_seq = 2 WHERE id = '${room.id}';
            `),
            );
            const readMessages = (before?: number) =>
              runHubTool({
                operation: "messages",
                roomId: room.id,
                ...(before === undefined ? {} : { before }),
                limit: 30,
              });
            const readMessagesSpy = vi.spyOn(globalThis, "fetch");
            try {
              const oldPage = {
                status: "hub_result",
                data: {
                  hasMore: false,
                  messages: [{ seq: 1, clientMsgId: "desktop-tool-send-1" }],
                },
              };
              expect.soft(yield* readMessages(2)).toMatchObject(oldPage);
              expect.soft(readMessagesSpy).toHaveBeenCalledTimes(1);
              readMessagesSpy.mockClear();
              expect.soft(yield* readMessages()).toMatchObject({
                status: "hub_result",
                data: { hasMore: false, messages: [{ seq: 1 }, { seq: 2, id: "unseen-message" }] },
              });
              expect.soft(readMessagesSpy).toHaveBeenCalledTimes(1);
              readMessagesSpy.mockClear();
              expect(yield* readMessages(2)).toMatchObject(oldPage);
              expect(readMessagesSpy).not.toHaveBeenCalled();

              expect.soft(yield* readMessages(4)).toMatchObject({
                status: "hub_result",
                data: { messages: [{ seq: 1 }, { seq: 2 }] },
              });
              expect.soft(readMessagesSpy).toHaveBeenCalledTimes(1);
            } finally {
              readMessagesSpy.mockRestore();
            }
            const { room: activeRoom } = yield* Effect.promise(() =>
              client.createRoom({ kind: "group", name: "仍在群内", visibility: "private" }),
            );
            const { room: childTaskRoom } = yield* Effect.promise(() =>
              client.createTask({
                parentRoomId: room.id,
                name: "撤权父群下的子任务",
                body: "子任务内容",
                assigneeAgentId: "owner-agent",
              }),
            );
            yield* Effect.promise(() =>
              hub.query(`
              DELETE FROM hub_room_members
              WHERE room_id = '${room.id}' AND actor_kind = 'user' AND actor_id = '${owner.user.id}';
            `),
            );
            const denied = { status: "hub_error", httpStatus: 404, message: "找不到房间" };
            expect.soft(yield* readMessages()).toEqual(denied);
            expect(yield* readMessages(2)).toEqual(denied);

            // 已被 Hub 拒绝访问的群（404）及其子任务在连接中与 WS 断线后均须从本地缓存排除；正常群在 WS 断线期间仍零网络返回。
            const liveSocket = wsSends.mock.contexts[0] as WebSocket | undefined;
            expect(liveSocket).toBeDefined();
            const lost = next("state", ({ state }) => state.status === "disconnected");
            liveSocket!.close();
            yield* Effect.promise(() => lost);
            expect(client.getState().status).toBe("disconnected");
            const offlineFetchSpy = vi.spyOn(globalThis, "fetch");
            try {
              const offlineIndex = yield* runHubTool({ operation: "task_index" });
              expect(offlineIndex).toMatchObject({
                status: "hub_result",
                data: {
                  currentUserId: owner.user.id,
                  rooms: expect.arrayContaining([expect.objectContaining({ id: activeRoom.id })]),
                },
              });
              const offlineRooms =
                offlineIndex.status === "hub_result"
                  ? (
                      offlineIndex.data as {
                        readonly rooms: ReadonlyArray<{ readonly id: string }>;
                      }
                    ).rooms
                  : [];
              expect(offlineRooms.some((entry) => entry.id === room.id)).toBe(false);
              expect(offlineRooms.some((entry) => entry.id === childTaskRoom.id)).toBe(false);
              expect(offlineFetchSpy).not.toHaveBeenCalled();
            } finally {
              offlineFetchSpy.mockRestore();
            }
          } finally {
            wsSends.mockRestore();
          }
        }),
      );
    }),
  ),
);

it.live("大群摘要局部更新，冷历史按需补页，离线已读合并并流水发送", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, hubClient } = yield* acquireDesktopHub();
      const directory = yield* acquireTempDir("club-desktop-hub-");
      yield* withClient(directory, (client, next) =>
        Effect.promise(async () => {
          const owner = await hub.session("owner", "群主");
          const guest = await hub.session("guest", "新成员");
          const ownerHttp = hubClient(hub.origin, owner.token);
          const room = await createHubGroup(ownerHttp, "大群", "public");
          const other = await createHubGroup(ownerHttp, "其他群", "public");
          await hub.query(`
            INSERT INTO hub_users (id, identity_key, name, account)
            SELECT 'member-' || n, 'member-' || n, '成员 ' || n, 'member-' || n
            FROM generate_series(1, 1000) n;
            INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
            SELECT '${room.id}', 'user', id FROM hub_users WHERE account LIKE 'member-%';
            INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
            SELECT '${room.id}', n, 'seed-' || n, 'user', '${owner.user.id}', 'text', '"历史"'
            FROM generate_series(1, 103) n;
            UPDATE hub_rooms SET last_seq = 103 WHERE id = '${room.id}';
          `);
          using sends = vi.spyOn(WebSocket.prototype, "send");
          const input = { url: hub.origin, token: owner.token };
          await connectClient(client, next, input);
          using db = await readDatabase(directory);
          const messageCount = db.prepare(
            "SELECT count(*) AS count FROM local_messages WHERE room_id = ?",
          );
          expect(messageCount.get(room.id)?.count).toBe(50);
          const latest = await client.getRoomSnapshot({ roomId: room.id });
          expect(latest?.hasMore).toBe(true);
          expect(latest?.messages.map(({ seq }) => seq)).toEqual(
            Array.from({ length: 50 }, (_, i) => i + 54),
          );
          const older = await client.getRoomSnapshot({ roomId: room.id, beforeSeq: 54 });
          expect(older?.messages.map(({ seq }) => seq)).toEqual(
            Array.from({ length: 50 }, (_, i) => i + 4),
          );
          expect(older?.hasMore).toBe(true);
          const first = await client.getRoomSnapshot({ roomId: room.id, beforeSeq: 4 });
          expect(first?.messages.map(({ seq }) => seq)).toEqual([1, 2, 3]);
          expect(first?.hasMore).toBe(false);
          expect(messageCount.get(room.id)?.count).toBe(103);
          expect(
            db.prepare("SELECT earliest_seq FROM local_rooms WHERE id = ?").get(room.id)
              ?.earliest_seq,
          ).toBe(1);

          const changed = next("rooms", ({ rooms }) =>
            rooms.some(({ memberCount }) => memberCount === 1002),
          );
          expect(
            (await hubClient(hub.origin, guest.token).request(`/api/hub/rooms/${room.id}/join`, {}))
              .ok,
          ).toBe(true);
          const { rooms } = await changed;
          expect(rooms.map(({ id, memberCount }) => ({ id, memberCount }))).toEqual([
            { id: room.id, memberCount: 1002 },
          ]);
          expect(rooms[0]?.members).toHaveLength(9);
          expect(client.listRoomSummaries().map(({ id }) => id)).toContain(other.id);
          expect(sentClientFrames(sends, "sync.hello")).toHaveLength(1);

          const outbox = db.prepare("SELECT count(*) AS count FROM local_outbox");
          const deliveredReads = next("rooms", () => outbox.get()?.count === 0);
          client.markRead({ roomId: room.id, lastReadSeq: 1 });
          await Promise.resolve();
          expect(sentClientFrames(sends, "room.read")).toHaveLength(1);
          client.markRead({ roomId: room.id, lastReadSeq: 2 });
          client.markRead({ roomId: room.id, lastReadSeq: 3 });
          expect(
            db
              .prepare(
                "SELECT json_extract(data, '$.lastReadSeq') AS seq FROM local_outbox ORDER BY id",
              )
              .all()
              .map(({ seq }) => seq),
          ).toEqual([1, 3]);
          await deliveredReads;
          expect(
            sentClientFrames(sends, "room.read").map(({ lastReadSeq }) => lastReadSeq),
          ).toEqual([1, 3]);
          sends.mockClear();

          client.disconnect();
          for (let seq = 1; seq <= 103; seq++)
            client.markRead({ roomId: room.id, lastReadSeq: seq });
          expect(outbox.get()?.count).toBe(1);
          expect(
            db.prepare("SELECT json_extract(data, '$.lastReadSeq') AS seq FROM local_outbox").get()
              ?.seq,
          ).toBe(103);

          for (let index = 0; index < 40; index++) {
            client.sendMessage({
              roomId: room.id,
              clientMsgId: `queued-${index}`,
              msgType: "text",
              body: "积压消息",
              ...(index === 5 ? { replyToSeq: 999 } : {}),
            });
          }
          const initiallySent = next(
            "message",
            ({ message }) => message.clientMsgId === "queued-0" && message.state === "committed",
          ).then(() => sentClientFrames(sends, "msg.send").length);
          const rejected = next(
            "message",
            ({ message }) => message.clientMsgId === "queued-5" && message.state === "failed",
          );
          const drained = next("rooms", () => outbox.get()?.count === 0);
          await connectClient(client, next, input);
          expect(await initiallySent).toBeGreaterThanOrEqual(31);
          await rejected;
          await drained;
          expect(sentClientFrames(sends, "msg.send")).toHaveLength(40);
          expect(sentClientFrames(sends, "room.read")).toHaveLength(1);
          expect(
            await hub.query(`
              SELECT string_agg(client_msg_id, ',' ORDER BY seq) FROM hub_messages WHERE client_msg_id LIKE 'queued-%'
            `),
          ).toBe(
            Array.from({ length: 40 }, (_, i) => i)
              .filter((i) => i !== 5)
              .map((i) => `queued-${i}`)
              .join(","),
          );
        }),
      );
    }),
  ),
);

it.live("协议 5：已结束任务房省略游标、继承成员按父群补全，发送不重复写库与通知", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, hubClient } = yield* acquireDesktopHub();
      const directory = yield* acquireTempDir("club-desktop-v5-");
      yield* withClient(directory, (client, next) =>
        Effect.promise(async () => {
          const owner = await hub.session("owner", "群主");
          const group = await createHubGroup(
            hubClient(hub.origin, owner.token),
            "研发群",
            "private",
          );
          const TASKS = 100;
          await hub.query(`
            INSERT INTO hub_users (id, identity_key, name, account)
            SELECT 'peer-' || n, 'peer-' || n, '同事 ' || n, 'peer-' || n FROM generate_series(1, 20) n;
            INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
            SELECT '${group.id}', 'user', id FROM hub_users WHERE account LIKE 'peer-%';
            INSERT INTO hub_rooms (id, kind, visibility, name, parent_room_id, owner_user_id,
              task_number, task_status, last_seq)
            SELECT 'task-' || n, 'task', 'private', '任务 ' || n, '${group.id}', '${owner.user.id}',
              900000 + n, CASE WHEN n <= 2 THEN 'open' ELSE 'done' END, 1
            FROM generate_series(1, ${TASKS}) n;
            INSERT INTO hub_room_members (room_id, actor_kind, actor_id)
            SELECT 'task-' || n, 'user', '${owner.user.id}' FROM generate_series(1, ${TASKS}) n;
            INSERT INTO hub_messages (room_id, seq, id, sender_kind, sender_id, msg_type, body)
            SELECT 'task-' || n, 1, 'task-msg-' || n, 'user', 'peer-1', 'text', '"任务说明"'
            FROM generate_series(1, ${TASKS}) n;
          `);
          using sends = vi.spyOn(WebSocket.prototype, "send");
          const frames: HubServerFrame[] = [];
          const receive = (event: MessageEvent) => {
            frames.push(JSON.parse(String(event.data)) as HubServerFrame);
          };
          const originalAdd = WebSocket.prototype.addEventListener;
          using _listen = vi
            .spyOn(WebSocket.prototype, "addEventListener")
            .mockImplementation(function (
              this: WebSocket,
              type: string,
              listener: EventListenerOrEventListenerObject,
            ) {
              if (type === "message") originalAdd.call(this, "message", receive as EventListener);
              return originalAdd.call(this, type, listener);
            });
          const input = { url: hub.origin, token: owner.token };
          await connectClient(client, next, input);
          const initialMembers = frames
            .filter((frame) => frame.type === "sync.delta")
            .reduce((total, frame) => total + frame.members.length, 0);
          frames.length = 0;
          client.disconnect();
          await connectClient(client, next, input);
          const reconnectHello = sentClientFrames(sends, "sync.hello").at(-1)!;

          const task = client.listRoomSummaries().find(({ id }) => id === "task-3")!;
          const snapshot = await client.getRoomSnapshot({ roomId: "task-3" });

          const committed = next(
            "message",
            ({ message }) => message.clientMsgId === "measure-1" && message.state === "committed",
          );
          client.sendMessage({
            roomId: group.id,
            clientMsgId: "measure-1",
            msgType: "text",
            body: { text: "测一下" },
          });
          await committed;
          // 协议 5 的发送连接只收 ack，Hub 不再把同一条消息以 msg.new 推回（Hub 侧有严格用例）。
          await vi.waitFor(() =>
            expect(
              frames.some((frame) => frame.type === "msg.ack" && frame.clientMsgId === "measure-1"),
            ).toBe(true),
          );
          await Promise.resolve();
          expect(
            frames.some(
              (frame) => frame.type === "msg.new" && frame.message.clientMsgId === "measure-1",
            ),
          ).toBe(false);

          expect({
            reconnectCursors: Object.keys(reconnectHello.roomCursors).length,
            protocolVersion: reconnectHello.protocolVersion,
            taskMemberCount: task.memberCount,
            taskPreview: task.members.length,
            taskUnread: task.unreadCount,
            snapshotMembers: snapshot?.members.length,
          }).toEqual({
            protocolVersion: 5,
            // 群 + 2 个进行中任务；98 个已追平的已结束任务房不再上报游标。
            reconnectCursors: 3,
            taskMemberCount: 21,
            taskPreview: 9,
            taskUnread: 1,
            snapshotMembers: 21,
          });
          // 任务房只下发直属成员（群主本人），不再为每个任务复制 20 位继承成员。
          expect(initialMembers).toBeLessThan(21 + TASKS * 2);
          expect(task.members[0]).toMatchObject({ actorKind: "user", actorId: owner.user.id });
        }),
      );
    }),
  ),
);

it.effect("expires a source session even when idle and accepts another sign-in", () =>
  Effect.gen(function* () {
    const stateDir = yield* acquireTempDir("club-login-");
    const hubUrl = "https://chat.example.org";
    const path = yield* Path.Path;
    const auth = yield* DesktopClubAuth.make.pipe(
      Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
        path,
        stateDir,
        isPackaged: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ElectronSafeStorage)({}),
          Layer.mock(ElectronWindow)({ currentMainOrFirst: Effect.succeedNone }),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { CLUB_HUB_URL: hubUrl } })),
        ),
      ),
    );
    const credentials = { username: "river", password: "test-only" };
    const clock = yield* Clock.Clock;
    const states: string[] = [];
    yield* auth.subscribe(({ status }) => states.push(status));
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const now = clock.currentTimeMillisUnsafe();
      return jsonResponse({
        token: "test-session",
        user: {
          id: "user",
          name: "River",
          account: "river",
          avatarUrl: null,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        },
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
      });
    });
    try {
      expect((yield* auth.beginLogin(credentials)).status).toBe("authenticated");
      yield* TestClock.adjust(60_001);
      expect(states).toEqual(["signed-out", "authenticated", "signed-out"]);
      expect((yield* auth.getSession).status).toBe("signed-out");
      expect((yield* auth.beginLogin(credentials)).status).toBe("authenticated");
      expect(request).toHaveBeenCalledTimes(2);
      const refresh = auth.exchangeHubToken!({ resource: hubUrl + "/api/hub", forceRefresh: true });
      request.mockRejectedValueOnce(new TypeError("offline"));
      expect(yield* refresh).toBe("test-session");
      request.mockResolvedValueOnce(jsonResponse({}, 401));
      expect(yield* Effect.isFailure(refresh)).toBe(true);
      expect((yield* auth.getSession).status).toBe("signed-out");
    } finally {
      request.mockRestore();
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("layerDesktop 在 Hub 会话活跃期持有 prevent-app-suspension 并在断开或唤醒时正确响应", () =>
  Effect.gen(function* () {
    const directory = yield* acquireTempDir("club-hub-power-");
    const blockerCalls: Array<
      { action: "start"; type: string; id: number } | { action: "stop"; id: number }
    > = [];
    let nextBlockerId = 1;
    const powerEvents = new Map<string, Set<() => void>>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));

    const desktopEnvLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      stateDir: directory,
      path: {
        join: (...segments: ReadonlyArray<string>) => NodePath.join(...segments),
      },
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);
    const powerMonitorLayer = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({
      onSimpleEvent: (event, listener) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const set = powerEvents.get(event) ?? new Set<() => void>();
            set.add(listener);
            powerEvents.set(event, set);
          }),
          () => Effect.sync(() => void powerEvents.get(event)?.delete(listener)),
        ),
    });
    const powerSaveBlockerLayer = Layer.mock(ElectronPowerSaveBlocker.ElectronPowerSaveBlocker)({
      start: (type) =>
        Effect.sync(() => {
          const id = nextBlockerId++;
          blockerCalls.push({ action: "start", type, id });
          return id;
        }),
      stop: (id) => Effect.sync(() => void blockerCalls.push({ action: "stop", id })),
      isStarted: () => Effect.succeed(false),
    });
    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromEnv({
        env: {
          CLUB_HUB_URL: "http://127.0.0.1:19999",
          CLUB_HUB_TOKEN: "power-test-token",
        },
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* Client.ClubHubClient;
        const firePowerEvent = (name: string) => {
          for (const listener of powerEvents.get(name) ?? []) listener();
        };
        // 即使网络暂时不可达进入重连退避，只要会话仍活跃就继续持有 prevent-app-suspension。
        yield* Effect.promise(() => vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1)));
        expect(blockerCalls).toEqual([{ action: "start", type: "prevent-app-suspension", id: 1 }]);
        expect(powerEvents.has("resume")).toBe(true);
        expect(powerEvents.has("unlock-screen")).toBe(true);

        // 触发系统唤醒事件，立即跳过退避发起下一次拨号。
        firePowerEvent("resume");
        yield* Effect.promise(() => vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2)));

        // 在 /api/hub/me 请求尚未返回期间再次触发唤醒，不应并发重复拨号。
        let resolveSlowMe!: (res: Response) => void;
        fetchSpy.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              resolveSlowMe = resolve;
            }),
        );
        firePowerEvent("resume");
        yield* Effect.promise(() => vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3)));
        firePowerEvent("unlock-screen");
        expect(fetchSpy).toHaveBeenCalledTimes(3);

        // 主动断开会话后，立即释放防挂起锁。
        client.disconnect();
        resolveSlowMe(new Response(null, { status: 500 }));
        expect(blockerCalls).toEqual([
          { action: "start", type: "prevent-app-suspension", id: 1 },
          { action: "stop", id: 1 },
        ]);

        // 半开死链：唤醒探测超时后即使底层 ws.close() 从不触发 close 事件，也应立刻放弃旧连接并进入重连。
        const openedSockets: FakeEventWebSocket[] = [];
        fetchSpy.mockImplementation(() =>
          Promise.resolve(
            jsonResponse({
              id: "u1",
              name: "测试用户",
              account: "u1",
              avatarUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const hangingSocketClient = yield* Client.ClubHubClient;
          hangingSocketClient.connect({ url: "http://127.0.0.1:19998", token: "tok" });
          yield* Effect.promise(() => vi.waitFor(() => expect(openedSockets.length).toBe(1)));
          hangingSocketClient.notifyWake();
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(openedSockets.length).toBeGreaterThanOrEqual(2)),
          );
          expect(openedSockets[0]?.closeCalled).toBe(1);
        }).pipe(
          Effect.provide(
            Client.layer(NodePath.join(directory, "hanging-wake"), undefined, {
              wakeProbeTimeoutMs: 50,
              openSocket: () =>
                makeFakeEventWebSocket({
                  hangOnClose: true,
                  onOpenSocket: (socket) => openedSockets.push(socket),
                }),
            }),
          ),
        );
      }).pipe(
        Effect.provide(
          Client.layerDesktop.pipe(
            Layer.provide(
              Layer.mergeAll(
                desktopEnvLayer,
                powerMonitorLayer,
                powerSaveBlockerLayer,
                configLayer,
              ),
            ),
          ),
        ),
      ),
    ).pipe(Effect.ensuring(Effect.sync(() => fetchSpy.mockRestore())));
  }).pipe(Effect.scoped),
);

it.live("重连退避与系统唤醒期间保留已有账号、memberId 与 employeeCode", () =>
  Effect.gen(function* () {
    const directory = yield* acquireTempDir("club-hub-identity-");
    const sockets: FakeEventWebSocket[] = [];
    const observedStates: Array<{
      status: string;
      userId: string | null;
      account?: string;
      memberId?: string | null;
      employeeCode?: string | null;
    }> = [];
    let meCalls = 0;
    let resolveThirdMe: ((response: Response) => void) | null = null;
    const meUser = {
      id: "u-identity",
      name: "吴同学",
      account: "test-wt",
      memberId: "A10086",
      employeeCode: "E9527",
      avatarUrl: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      meCalls += 1;
      if (meCalls === 3) {
        return new Promise<Response>((resolve) => {
          resolveThirdMe = resolve;
        });
      }
      return Promise.resolve(jsonResponse(meUser));
    });

    yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* Client.ClubHubClient;
        yield* client.subscribe((event) => {
          if (event.type === "state") observedStates.push(event.state);
        });
        client.connect({ url: "http://127.0.0.1:19997", token: "identity-token" });
        yield* Effect.promise(() => vi.waitFor(() => expect(sockets.length).toBe(1)));
        expect(client.getState()).toMatchObject({
          userId: "u-identity",
          account: "test-wt",
          memberId: "A10086",
          employeeCode: "E9527",
        });

        // 首次断线后由 retry() 退避切回 connecting，账号字段不得被清空。
        sockets[0]!.readyState = WebSocket.CLOSED;
        sockets[0]!.dispatchEvent(new Event("close"));
        yield* Effect.promise(() => vi.waitFor(() => expect(sockets.length).toBe(2)));

        // 第二次断线后立刻触发系统唤醒（取消退避并进入 connecting），在 /me 返回前账号字段仍保持完整。
        sockets[1]!.readyState = WebSocket.CLOSED;
        sockets[1]!.dispatchEvent(new Event("close"));
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(client.getState().status).toBe("disconnected")),
        );
        client.notifyWake();
        expect(client.getState()).toMatchObject({
          status: "connecting",
          userId: "u-identity",
          account: "test-wt",
          memberId: "A10086",
          employeeCode: "E9527",
        });
        yield* Effect.promise(() => vi.waitFor(() => expect(resolveThirdMe).not.toBeNull()));
        resolveThirdMe!(jsonResponse(meUser));
        yield* Effect.promise(() => vi.waitFor(() => expect(sockets.length).toBe(3)));

        const statesAfterFirstMe = observedStates.filter((s) => s.userId === "u-identity");
        expect(statesAfterFirstMe.length).toBeGreaterThanOrEqual(4);
        for (const snapshot of statesAfterFirstMe) {
          expect(snapshot.account).toBe("test-wt");
          expect(snapshot.memberId).toBe("A10086");
          expect(snapshot.employeeCode).toBe("E9527");
        }
      }),
    ).pipe(
      Effect.provide(
        Client.layer(directory, undefined, {
          openSocket: () =>
            makeFakeEventWebSocket({ onOpenSocket: (socket) => sockets.push(socket) }),
        }),
      ),
      Effect.ensuring(Effect.sync(() => fetchSpy.mockRestore())),
    );
  }).pipe(Effect.scoped),
);

it.live("lists online Hub computers over the authenticated desktop session", () =>
  Effect.gen(function* () {
    const directory = yield* acquireTempDir("club-hub-computers-");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hub/me")) {
        return jsonResponse({
          id: "u-comp",
          name: "测试用户",
          account: "comp_user",
          memberId: "C10001",
          avatarUrl: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        });
      }
      if (url.endsWith("/api/hub/computers")) {
        return jsonResponse({
          computers: [
            {
              id: "env-linux-vps",
              name: "Linux VPS",
              status: "online",
              lastSeenAt: "2026-12-01T01:00:00.000Z",
              endpoints: ["https://hub.example/api/hub/relay/env-linux-vps/"],
              pairingUrl: "https://hub.example/api/hub/relay/env-linux-vps/pair#token=tok-1",
            },
          ],
        });
      }
      return jsonResponse({ ticket: "ticket-1" });
    });

    yield* withClient(
      directory,
      (client, next) =>
        Effect.promise(async () => {
          const ready = next("state", ({ state }) => state.userId === "u-comp");
          client.connect({ url: "https://hub.example", token: "dev-token" });
          await ready;
          const result = await client.listComputers();
          expect(result.computers).toHaveLength(1);
          expect(result.computers[0]?.id).toBe("env-linux-vps");
        }),
      { openSocket: () => makeFakeEventWebSocket() },
    ).pipe(Effect.ensuring(Effect.sync(() => fetchSpy.mockRestore())));
  }).pipe(Effect.scoped),
);

it.live(
  "keeps status disconnected across backoff retries without oscillating to connecting until sync succeeds",
  () =>
    Effect.gen(function* () {
      const directory = yield* acquireTempDir("club-hub-retry-stable-");
      let meCalls = 0;
      const sockets: FakeEventWebSocket[] = [];
      const observedStatuses: Array<{
        readonly status: string;
        readonly error?: string | undefined;
      }> = [];
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        meCalls += 1;
        if (meCalls <= 2) {
          return Promise.resolve(new Response("Bad Gateway", { status: 502 }));
        }
        return Promise.resolve(
          jsonResponse({
            id: "u-retry",
            name: "重试用户",
            account: "retry_user",
            avatarUrl: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          }),
        );
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* Client.ClubHubClient;
          yield* client.subscribe((event) => {
            if (event.type === "state") {
              observedStatuses.push({
                status: event.state.status,
                error: event.state.error,
              });
            }
          });
          client.connect({ url: "http://127.0.0.1:19996", token: "retry-token" });

          // 前 2 次 /me 失败后自动退避重试到第 3 次成功建连。
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(sockets.length).toBe(1), { timeout: 5_000 }),
          );
          expect(meCalls).toBe(3);

          // 首次失败进入 disconnected 后，直到 sync.delta 完成前，不应切回 connecting。
          const firstDisconnected = observedStatuses.findIndex((s) => s.status === "disconnected");
          expect(firstDisconnected).toBeGreaterThanOrEqual(0);
          expect(
            observedStatuses.slice(firstDisconnected).every((s) => s.status === "disconnected"),
          ).toBe(true);

          // 完成 sync.delta 后恢复 connected 并清空 error。
          const ws = sockets[0]!;
          ws.readyState = WebSocket.OPEN;
          ws.dispatchEvent(new Event("open"));
          ws.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "sync.delta",
                metadataCursor: "1:0:",
                hasMore: false,
                actors: { users: [], agents: [] },
                rooms: [],
                members: [],
                messages: [],
                reactions: [],
                approvals: [],
              }),
            }),
          );
          expect(client.getState().status).toBe("connected");
          expect(client.getState().error).toBeUndefined();
        }),
      ).pipe(
        Effect.provide(
          Client.layer(directory, undefined, {
            openSocket: () =>
              makeFakeEventWebSocket({ onOpenSocket: (socket) => sockets.push(socket) }),
          }),
        ),
        Effect.ensuring(Effect.sync(() => fetchSpy.mockRestore())),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "room.read 返回 internal 错误不断开连接且移除毒丸；sync.delta 已追平的已读自动清理；连上即断保留退避并在稳定存活后重置",
  () =>
    Effect.gen(function* () {
      const directory = yield* acquireTempDir("club-desktop-read-poison-");
      const sockets: FakeEventWebSocket[] = [];
      const room: HubRoom = {
        id: "room-poison",
        kind: "dm_human",
        visibility: "private",
        name: null,
        description: null,
        parentRoomId: null,
        sourceSeq: null,
        ownerUserId: "user-poison",
        assigneeAgentId: null,
        taskNumber: null,
        taskStatus: null,
        lastSeq: 6,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        Response.json({
          id: "user-poison",
          name: "测试用户",
          account: "poison_user",
          avatarUrl: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        }),
      );
      const flushAsync = Effect.promise(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      const waitForSockets = (count: number) =>
        Effect.promise(() => vi.waitFor(() => expect(sockets).toHaveLength(count)));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* Client.ClubHubClient;
          client.connect({ url: "http://127.0.0.1:19995", token: "poison-token" });
          yield* waitForSockets(1);
          yield* flushAsync;

          const ws1 = sockets[0]!;
          ws1.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "sync.delta",
                metadataCursor: "1:0:",
                hasMore: false,
                actors: { users: [], agents: [] },
                rooms: [room],
                members: [
                  {
                    roomId: room.id,
                    actorKind: "user",
                    actorId: "user-poison",
                    lastReadSeq: 1,
                    joinedAt: "2026-12-14T00:00:00.000Z",
                  },
                ],
                messages: [],
                reactions: [],
                approvals: [],
              }),
            }),
          );
          expect(client.getState().status).toBe("connected");

          // 1. room.read 触发服务端 internal 错误（无 requestId、带 roomId）：不断开 WS，且清除本地 outbox 毒丸。
          client.markRead({ roomId: room.id, lastReadSeq: 4 });
          yield* flushAsync;
          expect(
            ws1.sent.some((raw) => {
              const parsed = JSON.parse(raw) as { type?: string; lastReadSeq?: number };
              return parsed.type === "room.read" && parsed.lastReadSeq === 4;
            }),
          ).toBe(true);

          ws1.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "error",
                code: "internal",
                message: "服务处理请求失败",
                roomId: room.id,
              }),
            }),
          );
          expect(ws1.closeCalled).toBe(0);
          expect(client.getState().status).toBe("connected");

          // 2. 连上 50ms 断开：首次退避 250ms；离线期间排队已读 6，由 sync.delta 确认已追平后自动清理且保留房间缓存。
          yield* TestClock.adjust(50);
          ws1.dispatchEvent(new Event("close"));
          client.markRead({ roomId: room.id, lastReadSeq: 6 });

          yield* TestClock.adjust(249);
          yield* flushAsync;
          expect(sockets).toHaveLength(1);
          yield* TestClock.adjust(1);
          yield* waitForSockets(2);
          yield* flushAsync;

          const ws2 = sockets[1]!;
          ws2.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "sync.delta",
                metadataCursor: "2:0:",
                hasMore: false,
                actors: { users: [], agents: [] },
                rooms: [],
                members: [
                  {
                    roomId: room.id,
                    actorKind: "user",
                    actorId: "user-poison",
                    lastReadSeq: 6,
                    joinedAt: "2026-12-14T00:00:00.000Z",
                  },
                ],
                messages: [],
                reactions: [],
                approvals: [],
              }),
            }),
          );
          expect(
            ws2.sent.filter((raw) => (JSON.parse(raw) as { type?: string }).type === "room.read"),
          ).toEqual([]);
          expect(client.listRoomSummaries().map(({ id }) => id)).toEqual([room.id]);

          // 3. 再次连上即断（存活 < 5s）：退避不重置回 250ms，翻倍到 500ms。
          yield* TestClock.adjust(50);
          ws2.dispatchEvent(new Event("close"));
          yield* TestClock.adjust(499);
          yield* flushAsync;
          expect(sockets).toHaveLength(2);
          yield* TestClock.adjust(1);
          yield* waitForSockets(3);
          yield* flushAsync;

          // 4. 稳定连接 >= 5s 后再断开：退避重置回 250ms。
          const ws3 = sockets[2]!;
          ws3.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "sync.delta",
                metadataCursor: "3:0:",
                hasMore: false,
                actors: { users: [], agents: [] },
                rooms: [],
                members: [],
                messages: [],
                reactions: [],
                approvals: [],
              }),
            }),
          );
          yield* TestClock.adjust(6_000);
          ws3.dispatchEvent(new Event("close"));
          yield* TestClock.adjust(250);
          yield* waitForSockets(4);
        }),
      ).pipe(
        Effect.provide(
          Client.layer(directory, undefined, {
            openSocket: () =>
              makeFakeEventWebSocket({ onOpenSocket: (socket) => sockets.push(socket) }),
          }),
        ),
        Effect.ensuring(Effect.sync(() => fetchSpy.mockRestore())),
      );
    }).pipe(Effect.scoped),
);
