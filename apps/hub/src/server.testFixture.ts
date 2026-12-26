// @effect-diagnostics nodeBuiltinImport:off -- 测试用系统 PostgreSQL 命令管理隔离实例。
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  HubAddMemberResult,
  HubAddMembersResult,
  HubDecideAgentApprovalResult,
  HubDevSessionResult,
  HubNodeServerFrame,
  HubPushDeviceRegisterResult,
  HubRoomResult,
  HubSendMessageResult,
  HubServerFrame,
  type HubClientFrame,
  type HubNodeFrame,
  type HubPushDeviceRegisterInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import { WebSocket } from "ws";

import type { ApnsSender } from "./apns.ts";
import { startHubServer } from "./server.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const pgBin =
  process.env.HUB_TEST_PG_BIN ??
  (NodeFS.existsSync("/opt/homebrew/bin/initdb")
    ? "/opt/homebrew/bin"
    : (await exec("pg_config", ["--bindir"])).stdout.trim());
const pg = (command: string, args: string[]) => exec(NodePath.join(pgBin, command), args);
const decodeFrame = Schema.decodeSync(Schema.fromJsonString(HubServerFrame));

export function hubClient(origin: string, token?: string) {
  const send = async (method: string, path: string, body?: unknown) => {
    const headers = new Headers();
    if (token) headers.set("authorization", "Bearer " + token);
    if (body !== undefined) headers.set("content-type", "application/json");
    // @effect-diagnostics-next-line globalFetch:off -- 从真实 HTTP 入口验证请求。
    return fetch(origin + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  return {
    request: (path: string, body?: unknown) =>
      send(body === undefined ? "GET" : "POST", path, body),
    get: (path: string) => send("GET", path),
    post: (path: string, body?: unknown) => send("POST", path, body),
    put: (path: string, body?: unknown) => send("PUT", path, body),
    patch: (path: string, body?: unknown) => send("PATCH", path, body),
    del: (path: string) => send("DELETE", path),
    postForm: (path: string, form: FormData) => {
      const headers = new Headers();
      if (token) headers.set("authorization", "Bearer " + token);
      // @effect-diagnostics-next-line globalFetch:off -- 从真实 HTTP 入口验证请求。
      return fetch(origin + path, { method: "POST", headers, body: form });
    },
  };
}

export const defaultIosPushDevice = {
  deviceId: "test-iphone",
  platform: "ios",
  pushToken: "a".repeat(64),
  bundleId: "dev.club.ios",
  apsEnvironment: "development",
} satisfies HubPushDeviceRegisterInput;

export function withTimeout<T>(
  promise: Promise<T>,
  ms = 1500,
  message = "等待实时事件超时",
): Promise<T> {
  return Promise.race([
    promise,
    NodeEvents.EventEmitter.once(AbortSignal.timeout(ms), "abort").then(() => {
      throw new Error(message);
    }),
  ]);
}

/** 跨 Owner 协作默认关闭，测试里显式为 Agent 开启。 */
export async function enableCollaboration(origin: string, token: string, agentIds: string[]) {
  for (const agentId of agentIds) {
    const response = await hubClient(origin, token).request(
      `/api/hub/agents/${agentId}/collaboration`,
      { enabled: true },
    );
    expect(response.status).toBe(200);
  }
}

export async function expectJson<S extends Schema.Decoder<unknown>>(response: Response, schema: S) {
  expect(response.status).toBe(200);
  return Schema.decodeUnknownSync(schema)(await response.json());
}

export async function expectStatus(response: Response | Promise<Response>, status: number) {
  expect((await response).status).toBe(status);
}

type TestHubOptions = {
  readonly inviteCode?: string;
  readonly apnsSender?: ApnsSender;
  readonly peer?: { readonly host: string; readonly token: string };
  readonly wsHeartbeatIntervalMs?: number;
};

type MemberRef = { readonly actorKind: "user" | "agent"; readonly actorId: string };

type RegisterAgentInput = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly avatarUrl?: string | null;
  readonly mentionable?: boolean;
};

type RegisterNodeOptions = Omit<
  Extract<HubNodeFrame, { type: "node.register" }>,
  "type" | "name" | "agents"
> & {
  readonly name?: string;
  readonly agents?: ReadonlyArray<RegisterAgentInput>;
  readonly waitFor?: "registered" | "online" | "none";
  readonly port?: number;
};

export async function startTestHub(allowDevAuth: boolean, options?: TestHubOptions) {
  const directory = await NodeFSP.mkdtemp("/tmp/club-hub-pg-");
  const data = NodePath.join(directory, "data");
  const pgPort = NodeCrypto.randomInt(49152, 65536);
  let started = false;
  const cleanup = async () => {
    try {
      if (started) await pg("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  };
  try {
    await pg("initdb", [
      "-D",
      data,
      "--username=hub_test",
      "--auth=trust",
      "--no-locale",
      "--encoding=UTF8",
    ]);
    await pg("pg_ctl", [
      "-D",
      data,
      "-l",
      NodePath.join(directory, "postgres.log"),
      "-o",
      `-c listen_addresses= -k ${directory} -p ${pgPort}`,
      "-w",
      "start",
    ]);
    started = true;
    const databaseUrl = `postgresql://hub_test@localhost:${pgPort}/postgres?host=${encodeURIComponent(directory)}`;
    const hub = await startHubServer({
      databaseUrl,
      allowDevAuth,
      ...options,
    });
    const origin = `http://127.0.0.1:${hub.port}`;
    const guest = hubClient(origin);
    const socketClosers: Array<() => Promise<unknown>> = [];
    const peerClosers: Array<() => Promise<unknown>> = [];
    const trackSocket = <T extends { close(): Promise<unknown> }>(resource: T): T => {
      socketClosers.push(() => resource.close());
      return resource;
    };
    const openTrackedSocket = async (token: string, queryAuth = false, targetPort = hub.port) =>
      trackSocket(await openSocket(targetPort, token, queryAuth));
    const openTrackedNode = async (token: string, targetPort = hub.port) =>
      trackSocket(await openNode(targetPort, token));
    const session = (account: string, name = account) =>
      guest
        .request("/api/hub/auth/dev-session", { identityKey: account, account, name })
        .then((response) => expectJson(response, HubDevSessionResult));
    const query = async (statement: string) => {
      const { stdout } = await pg("psql", [
        databaseUrl,
        "-Atq",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        statement,
      ]);
      return stdout.trim();
    };
    const withAdvisoryLock = async (lockKey: string, exercise: () => Promise<void>) => {
      const child = NodeChildProcess.spawn(
        NodePath.join(pgBin, "psql"),
        [databaseUrl, "-Atq", "-v", "ON_ERROR_STOP=1"],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      try {
        await new Promise<void>((resolve, reject) => {
          let stdout = "";
          child.stdout.on("data", (chunk: Buffer) => {
            if ((stdout += chunk.toString()).includes("LOCKED")) resolve();
          });
          child.once("error", reject);
          child.once("exit", (code) => reject(new Error(`psql 持有咨询锁提前退出 (${code})`)));
          child.stdin.write(
            `SELECT pg_advisory_lock(hashtextextended('${lockKey.replaceAll("'", "''")}', 0));\nSELECT 'LOCKED';\n`,
          );
        });
        await exercise();
      } finally {
        child.stdin.end();
        await exited;
      }
    };
    const registerNode = async (
      user: string | { readonly token: string },
      nodeOptions: RegisterNodeOptions,
    ) => {
      const token = typeof user === "string" ? user : user.token;
      const {
        nodeId,
        name = nodeId,
        agents = [],
        waitFor,
        port: targetPort,
        ...rest
      } = nodeOptions;
      const node = await openTrackedNode(token, targetPort ?? hub.port);
      node.send({
        type: "node.register",
        nodeId,
        name,
        agents: agents.map((agent) => ({
          description: "",
          avatarUrl: null,
          mentionable: false,
          ...agent,
        })),
        ...rest,
      });
      const mode =
        waitFor ??
        (rest.relayCapabilities !== undefined || rest.memorySync ? "registered" : "online");
      if (mode === "registered") {
        await node.nextOf("node.registered");
      } else if (mode === "online") {
        await expect
          .poll(() => query(`SELECT status FROM hub_nodes WHERE id = '${nodeId}'`))
          .toBe("online");
      }
      return node;
    };
    const createUser = async (account: string, name = account) => {
      const auth = await session(account, name);
      const client = hubClient(origin, auth.token);
      const postJson = <S extends Schema.Decoder<unknown>>(
        path: string,
        body: unknown,
        schema: S,
      ) => client.post(path, body).then((response) => expectJson(response, schema));
      const postRoom = (path: string, body: unknown) =>
        postJson(path, body, HubRoomResult).then(({ room }) => room);
      return {
        ...auth,
        ...client,
        createGroup: (input: {
          readonly name: string;
          readonly visibility?: "private" | "public";
          readonly members?: ReadonlyArray<MemberRef>;
          readonly requestId?: string;
        }) => postRoom("/api/hub/rooms", { kind: "group", visibility: "private", ...input }),
        createDm: (peerUserId: string) =>
          postRoom("/api/hub/rooms", { kind: "dm_human", peerUserId }),
        createTask: (input: {
          readonly parentRoomId: string;
          readonly name: string;
          readonly assigneeAgentId: string;
          readonly body?: string;
          readonly sourceSeq?: number;
          readonly onBehalfOfSource?: boolean;
          readonly requestId?: string;
        }) => postRoom("/api/hub/rooms", { kind: "task", ...input }),
        joinRoom: (roomId: string) => postRoom(`/api/hub/rooms/${roomId}/join`, {}),
        addMember: (roomId: string, actorKind: "user" | "agent", actorId: string) =>
          postJson(
            `/api/hub/rooms/${roomId}/members`,
            { actorKind, actorId },
            HubAddMemberResult,
          ).then(({ member }) => member),
        addMembers: (roomId: string, members: ReadonlyArray<MemberRef>) =>
          postJson(`/api/hub/rooms/${roomId}/members/batch`, { members }, HubAddMembersResult).then(
            (result) => result.members,
          ),
        sendMessage: (
          roomId: string,
          input: {
            readonly clientMsgId: string;
            readonly body: unknown;
            readonly msgType?: string;
            readonly mentions?: ReadonlyArray<MemberRef>;
            readonly agentId?: string;
            readonly replyToSeq?: number;
          },
        ) => postJson(`/api/hub/rooms/${roomId}/messages`, input, HubSendMessageResult),
        decideApproval: (
          roomId: string,
          approvalId: string,
          decision: "approved" | "rejected",
          scope?: "once" | "thread",
        ) =>
          postJson(
            `/api/hub/rooms/${roomId}/approvals/${approvalId}`,
            { decision, ...(scope ? { scope } : {}) },
            HubDecideAgentApprovalResult,
          ),
        setTaskStatus: (roomId: string, taskStatus: "open" | "done" | "closed") =>
          postRoom(`/api/hub/rooms/${roomId}/status`, { taskStatus }),
        registerPushDevice: (input?: Partial<HubPushDeviceRegisterInput>) =>
          postJson(
            "/api/hub/push/devices",
            { ...defaultIosPushDevice, ...input },
            HubPushDeviceRegisterResult,
          ),
        enableCollaboration: (agentIds: string | ReadonlyArray<string>) =>
          enableCollaboration(
            origin,
            auth.token,
            typeof agentIds === "string" ? [agentIds] : [...agentIds],
          ),
        openSocket: (queryAuth = false) => openTrackedSocket(auth.token, queryAuth),
        openNode: () => openTrackedNode(auth.token),
        registerNode: (nodeOptions: RegisterNodeOptions) => registerNode(auth.token, nodeOptions),
      };
    };
    const startPeer = async (peerOptions?: TestHubOptions) => {
      const peer = await startHubServer({
        databaseUrl,
        ...(options?.peer ? { peer: options.peer } : {}),
        ...peerOptions,
      });
      let peerClosed = false;
      const closePeer = async (closeOptions?: { readonly drainMs?: number }) => {
        if (peerClosed) return;
        peerClosed = true;
        await peer.close(closeOptions);
      };
      peerClosers.push(() => closePeer());
      return {
        ...peer,
        origin: `http://127.0.0.1:${peer.port}`,
        openSocket: (token: string, queryAuth = false) =>
          openTrackedSocket(token, queryAuth, peer.port),
        openNode: (token: string) => openTrackedNode(token, peer.port),
        close: closePeer,
      };
    };
    return {
      ...hub,
      databaseUrl,
      origin,
      session,
      query,
      withAdvisoryLock,
      createUser,
      openSocket: (token: string, queryAuth = false) => openTrackedSocket(token, queryAuth),
      openNode: (token: string) => openTrackedNode(token),
      registerNode,
      startPeer,
      async close() {
        try {
          await Promise.allSettled(
            socketClosers
              .splice(0)
              .reverse()
              .map((fn) => fn()),
          );
          await Promise.allSettled(
            peerClosers
              .splice(0)
              .reverse()
              .map((fn) => fn()),
          );
        } finally {
          try {
            await hub.close();
          } finally {
            await cleanup();
          }
        }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export type TestHub = Awaited<ReturnType<typeof startTestHub>>;
export type UserHandle = Awaited<ReturnType<TestHub["createUser"]>>;
export type TestSocket = Awaited<ReturnType<typeof openSocket>>;
export type TestNode = Awaited<ReturnType<typeof openNode>>;

export async function withHub(
  allowDevAuth: boolean,
  exercise: (fixture: TestHub) => Promise<void>,
  options?: TestHubOptions,
) {
  const fixture = await startTestHub(allowDevAuth, options);
  try {
    await exercise(fixture);
  } finally {
    await fixture.close();
  }
}

type Frame<T extends HubServerFrame["type"]> = Extract<HubServerFrame, { type: T }>;
type NodeFrame<T extends HubNodeServerFrame["type"]> = Extract<HubNodeServerFrame, { type: T }>;

const decodeNodeFrame = Schema.decodeSync(Schema.fromJsonString(HubNodeServerFrame));

async function createFrameQueue<F extends { readonly type: string }>(
  socket: WebSocket,
  decode: (raw: string) => F,
  closedError: string,
) {
  const frames: F[] = [];
  let pending = Promise.withResolvers<void>();
  socket.on("message", (raw) => {
    frames.push(decode(String(raw)));
    pending.resolve();
  });
  const closed = new Promise<[number, Buffer]>((resolve) =>
    socket.once("close", (code, reason) => {
      pending.resolve();
      resolve([code, reason]);
    }),
  );
  await NodeEvents.EventEmitter.once(socket, "open");
  const take = async (predicate: (frame: F) => boolean): Promise<F> => {
    for (;;) {
      const index = frames.findIndex(predicate);
      if (index !== -1) return frames.splice(index, 1)[0]!;
      if (socket.readyState !== WebSocket.OPEN) throw new Error(closedError);
      pending = Promise.withResolvers<void>();
      await pending.promise;
    }
  };
  return {
    frames,
    closed,
    take,
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      if (socket.readyState !== WebSocket.CLOSING) socket.close();
      await closed;
    },
  };
}

export async function openSocket(port: number, token: string, queryAuth = false) {
  const url = `ws://127.0.0.1:${port}/ws/client`;
  const socket = queryAuth
    ? new WebSocket(url + "?token=" + token)
    : new WebSocket(url, { headers: { authorization: "Bearer " + token } });
  const queue = await createFrameQueue(socket, decodeFrame, "等待消息时连接已关闭");
  const send = (input: HubClientFrame) => socket.send(JSON.stringify(input));
  const next = <T extends HubServerFrame["type"]>(
    type: T,
    matches?: (frame: Frame<T>) => boolean,
  ) =>
    queue.take((frame) => frame.type === type && (matches?.(frame as Frame<T>) ?? true)) as Promise<
      Frame<T>
    >;
  return {
    frames: queue.frames,
    send,
    next,
    ping: () => {
      send({ type: "ping" });
      return next("pong");
    },
    closeCode: () => queue.closed.then(([code]) => code),
    async sync(
      roomCursors: Record<string, number | null> = {},
      metadataCursor: string | null = null,
      syncMode?: "full" | "directory",
      protocolVersion = 2,
      features?: Extract<HubClientFrame, { type: "sync.hello" }>["features"],
    ) {
      send({
        type: "sync.hello",
        roomCursors,
        metadataCursor,
        protocolVersion,
        ...(syncMode ? { syncMode } : {}),
        ...(features ? { features } : {}),
      });
      return next("sync.delta");
    },
    close: queue.close,
  };
}

export async function openNode(port: number, token: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/node?token=${token}`);
  const queue = await createFrameQueue(socket, decodeNodeFrame, "等待节点消息时连接已关闭");
  return {
    frames: queue.frames,
    send: (frame: HubNodeFrame) => socket.send(JSON.stringify(frame)),
    next: () => queue.take(() => true),
    nextOf: <T extends HubNodeServerFrame["type"]>(
      type: T,
      matches?: (frame: NodeFrame<T>) => boolean,
    ) =>
      queue.take(
        (frame) => frame.type === type && (matches?.(frame as NodeFrame<T>) ?? true),
      ) as Promise<NodeFrame<T>>,
    close: queue.close,
    closed: () => queue.closed,
  };
}
