// @effect-diagnostics nodeBuiltinImport:off -- 每条电脑 WebSocket 使用独立的连接标识。
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import {
  decodeHubRelayBinaryFrame,
  HUB_MESSAGE_MAX_ATTACHMENT_BYTES,
  HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES,
  HubNodeBinaryHeader,
  HubNodeFrame,
  type ClubMemory,
  type HubNodeServerFrame,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WebSocket } from "ws";

import { describeInternalError, transportError, type HubTransport } from "./http.ts";
import { makeNodeRelay, NodeRelayError } from "./nodeRelay.ts";
import { readRelayPeerConnection, type HubPeerEndpoint } from "./peerRelay.ts";
import { HubError } from "./store.ts";

const sendFrame = (socket: WebSocket, frame: HubNodeServerFrame, done?: (error?: Error) => void) =>
  socket.send(JSON.stringify(frame), done);

const decodeFrame = Schema.decodeSync(Schema.fromJsonString(HubNodeFrame));

// 与用户发附件同一套上限（来自 contracts 常量）。
const decodeCommitFiles = Effect.fn("HubNodeGateway.decodeCommitFiles")(function* (
  files: NonNullable<Extract<HubNodeFrame, { type: "msg.commit" }>["files"]>,
) {
  const maxFileMb = Math.round(HUB_MESSAGE_MAX_ATTACHMENT_BYTES / (1024 * 1024));
  const maxTotalMb = Math.round(HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES / (1024 * 1024));
  let total = 0;
  const decoded = [];
  for (const { name, mimeType, dataBase64 } of files) {
    const data = new Uint8Array(Buffer.from(dataBase64, "base64"));
    total += data.byteLength;
    if (data.byteLength === 0) {
      return yield* new HubError({
        code: "invalid_request",
        message: "回复附件不能为空",
      });
    }
    if (data.byteLength > HUB_MESSAGE_MAX_ATTACHMENT_BYTES) {
      return yield* new HubError({
        code: "invalid_request",
        message: `单个回复附件不能超过 ${maxFileMb} MB`,
      });
    }
    if (total > HUB_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* new HubError({
        code: "invalid_request",
        message: `单条回复附件合计不能超过 ${maxTotalMb} MB`,
      });
    }
    decoded.push({ name, mimeType, data });
  }
  return decoded;
});

const PUSH_DEDUP_TTL_MS = 5 * 60 * 1000;
const PUSH_DEDUP_LIMIT = 8192;

interface NodeConnection {
  readonly id: string;
  readonly ownerUserId: string;
  memorySync: boolean;
  readonly notebooks: Set<string>;
  readonly socket: WebSocket;
  readonly relay: ReturnType<typeof makeNodeRelay>;
  /** 节点声明了 taskStatusSync 才下发 task.status，旧版节点不认识该帧。 */
  taskStatusSync: boolean;
}

export function makeNodeGateway({ store, run, push }: HubTransport, peer?: HubPeerEndpoint) {
  const pushEvents = new Map<string, number>();
  const nodes = new Map<string, NodeConnection>();
  const resolveRelay = async (nodeId: string, headers: NodeHttp.IncomingHttpHeaders) => {
    const forwardedConnection = readRelayPeerConnection(headers, peer?.token);
    const route = peer ? await run(store.readNodeRelayRoute(nodeId)) : undefined;
    if ((peer && !route) || (forwardedConnection && forwardedConnection !== route?.connectionId)) {
      throw new NodeRelayError(503);
    }
    const connection = nodes.get(nodeId);
    if (
      connection?.socket.readyState === WebSocket.OPEN &&
      (!route || route.connectionId === connection.id)
    ) {
      return { kind: "local", relay: connection.relay } as const;
    }
    if (!peer || forwardedConnection || !route?.peerOrigin || route.peerOrigin === peer.origin()) {
      throw new NodeRelayError(503);
    }
    return {
      kind: "peer",
      origin: route.peerOrigin,
      connectionId: route.connectionId,
      token: peer.token,
    } as const;
  };
  const writes = Effect.runSync(KeyedLock.make<string>());
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    void work.then(() => pending.delete(work));
  };

  const deliver = Effect.fn("HubNodeGateway.deliver")(function* (
    nodeId: string,
    { id, socket, memorySync, notebooks }: NodeConnection,
    replay: boolean,
  ) {
    if (socket.readyState !== WebSocket.OPEN) return;
    for (const dispatch of yield* store.claimDispatches(nodeId, id, replay, memorySync)) {
      if (socket.readyState !== WebSocket.OPEN) break;
      const { roomMemory, ownerTriggered, ...base } = dispatch;
      if (memorySync && roomMemory) notebooks.add(roomMemory.roomId);
      const frame = memorySync
        ? {
            ...base,
            ...(roomMemory ? { roomMemory } : {}),
            ...(ownerTriggered ? { ownerTriggered } : {}),
          }
        : base;
      yield* Effect.callback<void, Error>((resume) => {
        sendFrame(socket, frame, (error) => {
          resume(error ? Effect.fail(error) : Effect.void);
        });
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Hub 派发连接写入失败", {
            dispatchId: dispatch.dispatchId,
            error,
          }).pipe(Effect.tap(() => Effect.sync(() => socket.terminate()))),
        ),
      );
    }
  });

  const notify = (nodeId: string) => {
    const connection = nodes.get(nodeId);
    if (connection) {
      track(
        run(
          writes.withLock(
            nodeId,
            Effect.suspend(() =>
              nodes.get(nodeId) === connection ? deliver(nodeId, connection, false) : Effect.void,
            ),
          ),
        ).catch((error: unknown) => {
          Effect.runSync(Effect.logError("Hub 派发失败", { nodeId, error }));
          connection.socket.terminate();
        }),
      );
    }
  };

  const notifyRoomMessage = (roomId: string, seq: number, taskNodeId?: string | null) => {
    // 通知已带出负责电脑时，只有该电脑连在本实例才回查任务消息。
    if (taskNodeId === null || (taskNodeId !== undefined && !nodes.has(taskNodeId))) return;
    track(
      run(
        Effect.gen(function* () {
          const forward = yield* store.readTaskPrimaryForward(roomId, seq);
          if (!forward) return;
          const connection = nodes.get(forward.nodeId);
          if (!connection || connection.socket.readyState !== WebSocket.OPEN) return;
          yield* writes.withLock(
            forward.nodeId,
            Effect.callback<void, Error>((resume) => {
              const current = nodes.get(forward.nodeId);
              if (
                !current ||
                current.id !== connection.id ||
                current.socket.readyState !== WebSocket.OPEN
              ) {
                resume(Effect.void);
                return;
              }
              sendFrame(current.socket, forward.frame, (error) => {
                resume(error ? Effect.fail(error) : Effect.void);
              });
            }),
          );
        }),
      ).catch((error: unknown) => {
        Effect.runSync(Effect.logWarning("转发任务室消息到 Node 失败", { roomId, seq, error }));
      }),
    );
  };

  const sendTaskStatusFrames = Effect.fn("HubNodeGateway.sendTaskStatusFrames")(function* (
    nodeId: string,
    connection: NodeConnection,
    frames: ReadonlyArray<Extract<HubNodeServerFrame, { type: "task.status" }>>,
  ) {
    for (const frame of frames) {
      yield* Effect.callback<void, Error>((resume) => {
        if (
          nodes.get(nodeId) !== connection ||
          !connection.taskStatusSync ||
          connection.socket.readyState !== WebSocket.OPEN
        ) {
          resume(Effect.void);
          return;
        }
        sendFrame(connection.socket, frame, (error) => {
          resume(error ? Effect.fail(error) : Effect.void);
        });
      });
    }
  });

  /** 群任务状态以 Hub 为准，变更后发给负责 Agent 所在节点同步本机任务线程。 */
  const notifyTaskStatus = (roomId: string) => {
    track(
      run(
        Effect.gen(function* () {
          for (const { nodeId, frame } of yield* store.readTaskStatusFrames({ roomId })) {
            const connection = nodes.get(nodeId);
            if (!connection?.taskStatusSync) continue;
            yield* writes.withLock(nodeId, sendTaskStatusFrames(nodeId, connection, [frame]));
          }
        }),
      ).catch((error: unknown) => {
        Effect.runSync(Effect.logWarning("同步群任务状态到 Node 失败", { roomId, error }));
      }),
    );
  };

  const disconnectSuperseded = Effect.fn("HubNodeGateway.disconnectSuperseded")(function* (
    nodeId: string,
  ) {
    const connection = nodes.get(nodeId);
    if (
      connection &&
      !(yield* store.isNodeConnectionCurrent(nodeId, connection.id)) &&
      nodes.get(nodeId) === connection
    ) {
      connection.relay.disconnect();
      connection.socket.close(1000, "Node 已重新连接");
    }
  });

  const notifyOwnerOutreach = Effect.fn("HubNodeGateway.notifyOwnerOutreach")(function* (
    ownerUserId: string,
    outreachId: string,
  ) {
    for (const [nodeId, connection] of nodes) {
      if (
        connection.ownerUserId === ownerUserId &&
        connection.socket.readyState === WebSocket.OPEN &&
        (yield* store.isNodeConnectionCurrent(nodeId, connection.id)) &&
        nodes.get(nodeId) === connection
      ) {
        sendFrame(connection.socket, { type: "outreach.changed", outreachId });
      }
    }
  });

  const notifyOwnerMemory = Effect.fn("HubNodeGateway.notifyOwnerMemory")(function* (
    ownerUserId: string,
    memory: ClubMemory,
  ) {
    for (const [nodeId, connection] of nodes) {
      if (
        connection.ownerUserId === ownerUserId &&
        connection.memorySync &&
        connection.socket.readyState === WebSocket.OPEN &&
        (yield* store.isNodeConnectionCurrent(nodeId, connection.id)) &&
        nodes.get(nodeId) === connection
      ) {
        sendFrame(connection.socket, { type: "owner-memory.sync", ownerUserId, memory });
      }
    }
  });

  const notifyRoomMemory = Effect.fn("HubNodeGateway.notifyRoomMemory")(function* (
    roomId: string,
    memory: ClubMemory,
  ) {
    if (![...nodes.values()].some((node) => node.memorySync)) return;
    for (const { nodeId } of yield* store.roomMemoryNodes(roomId)) {
      const connection = nodes.get(nodeId);
      if (
        connection?.memorySync &&
        connection.socket.readyState === WebSocket.OPEN &&
        (yield* store.isNodeConnectionCurrent(nodeId, connection.id)) &&
        nodes.get(nodeId) === connection
      ) {
        connection.notebooks.add(roomId);
        sendFrame(connection.socket, { type: "room-memory.sync", roomId, memory });
      }
    }
  });

  const revokeRoomMemory = Effect.fn("HubNodeGateway.revokeRoomMemory")(function* (roomId: string) {
    const candidates = [...nodes.entries()].filter(([, connection]) =>
      connection.notebooks.has(roomId),
    );
    if (candidates.length === 0) return;
    const eligible = new Set((yield* store.roomMemoryNodes(roomId)).map(({ nodeId }) => nodeId));
    for (const [nodeId, connection] of candidates) {
      if (eligible.has(nodeId)) continue;
      yield* writes.withLock(
        nodeId,
        Effect.gen(function* () {
          if (nodes.get(nodeId) !== connection) return;
          const stillEligible = (yield* store.roomMemoryNodes(roomId)).some(
            (row) => row.nodeId === nodeId,
          );
          if (stillEligible || !connection.notebooks.delete(roomId)) return;
          if (connection.socket.readyState === WebSocket.OPEN) {
            sendFrame(connection.socket, { type: "room-memory.revoke", roomId });
          }
        }),
      );
    }
  });

  const connect = (socket: WebSocket, ownerUserId: string) => {
    const relay = makeNodeRelay(socket);
    const connection: NodeConnection = {
      id: NodeCrypto.randomUUID(),
      ownerUserId,
      memorySync: false,
      notebooks: new Set(),
      socket,
      relay,
      taskStatusSync: false,
    };
    let nodeId: string | undefined;
    let agents = new Set<string>();
    const send = (frame: HubNodeServerFrame) => {
      if (socket.readyState === WebSocket.OPEN) sendFrame(socket, frame);
    };

    const handle = Effect.fn("HubNodeGateway.handle")(function* (frame: HubNodeFrame) {
      if (frame.type === "node.register") {
        if (nodeId !== undefined && nodeId !== frame.nodeId) {
          return yield* new HubError({ code: "forbidden", message: "连接已绑定其他 Node" });
        }
        yield* writes.withLock(
          frame.nodeId,
          Effect.gen(function* () {
            if (socket.readyState !== WebSocket.OPEN) return;
            const { acceptedAgentIds, rejectedAgentIds } = yield* store.registerNode(
              ownerUserId,
              frame,
              connection.id,
              peer?.origin(),
              nodes.get(frame.nodeId) === connection,
            );
            nodeId = frame.nodeId;
            const previousAgents = agents;
            agents = new Set(acceptedAgentIds);
            if (rejectedAgentIds.length > 0) {
              send({
                type: "error",
                code: "forbidden",
                message: `该 Agent 属于其他 Node：${rejectedAgentIds.join("、")}`,
              });
            }
            const binaryRelay = frame.relayCapabilities?.binary === true;
            relay.setBinaryMode(binaryRelay);
            const previous = nodes.get(nodeId);
            // 节点定期续发配对链接、Agent 或能力变化时在同一连接上重新注册：只更新注册信息，
            // 不再重放已发派发、Owner 记忆、租约和任务室消息；这些只在新连接上补齐。
            const refresh = previous === connection;
            nodes.set(nodeId, connection);
            if (previous && previous !== connection) {
              previous.relay.disconnect();
              previous.socket.close(1000, "Node 已重新连接");
            }
            const memorySyncBefore = refresh && connection.memorySync;
            connection.memorySync = frame.memorySync === true;
            if (frame.relayCapabilities !== undefined || connection.memorySync) {
              send({
                type: "node.registered",
                relayCapabilities: { binary: binaryRelay },
                commitAck: true,
                publicToolReplies: true,
                ownerMessageCommit: true,
                absorbedDispatches: true,
                reactionClear: true,
                ...(connection.memorySync && !memorySyncBefore
                  ? { ownerMemory: { ownerUserId, ...(yield* store.readOwnerMemory(ownerUserId)) } }
                  : {}),
              });
            }
            // 新连接或刚声明能力时补发最近的任务状态，节点离线期间的验收、废弃和重开随之对齐。
            const taskStatusSyncBefore = refresh && connection.taskStatusSync;
            connection.taskStatusSync = frame.taskStatusSync === true;
            if (connection.taskStatusSync && !taskStatusSyncBefore) {
              const registeredNodeId = frame.nodeId;
              yield* store.readTaskStatusFrames({ nodeId: registeredNodeId }).pipe(
                Effect.flatMap((rows) =>
                  sendTaskStatusFrames(
                    registeredNodeId,
                    connection,
                    rows.map(({ frame }) => frame),
                  ),
                ),
                Effect.catch((error) =>
                  Effect.logWarning("补发群任务状态到 Node 失败", { nodeId, error }),
                ),
              );
            }
            // 重新注册可能新开放外派、租借或 Agent，排队中的派发照常下发；已发出的只在新连接上重放。
            yield* deliver(nodeId, connection, !refresh).pipe(
              Effect.tapError(() => Effect.sync(() => socket.terminate())),
            );
            if (refresh && acceptedAgentIds.every((agentId) => previousAgents.has(agentId))) return;
            for (const roomMsg of yield* store.listRecentPrimaryTaskMessages(nodeId)) {
              if (socket.readyState !== WebSocket.OPEN) break;
              yield* Effect.callback<void, Error>((resume) => {
                sendFrame(socket, roomMsg, (error) => {
                  resume(error ? Effect.fail(error) : Effect.void);
                });
              }).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("重放任务室同步消息失败", { nodeId, error }),
                ),
              );
            }
          }),
        );
        return;
      }
      if (nodeId === undefined || nodes.get(nodeId) !== connection) {
        return yield* new HubError({ code: "forbidden", message: "请先注册 Node" });
      }
      if (
        frame.type === "relay.http.response" ||
        frame.type === "relay.http.head" ||
        frame.type === "relay.http.chunk" ||
        frame.type === "relay.http.end" ||
        frame.type === "relay.ws.opened" ||
        frame.type === "relay.ws.data" ||
        frame.type === "relay.ws.close"
      ) {
        relay.receive(frame);
        return;
      }
      const id = nodeId;
      if (
        "agentId" in frame &&
        frame.agentId !== undefined &&
        frame.type !== "dispatch.failed" &&
        frame.type !== "push.notify" &&
        !agents.has(frame.agentId)
      ) {
        return yield* new HubError({
          code: "forbidden",
          message: "该 Agent 不属于当前 Node 注册",
        });
      }
      if (frame.type === "stream.delta") {
        yield* writes.withLock(id, store.streamDelta(id, frame, connection.id));
        return;
      }
      const committed = yield* writes.withLock(
        id,
        Effect.gen(function* () {
          if (nodes.get(id) !== connection) return false;
          switch (frame.type) {
            case "input.ack":
              yield* store.ackDispatch(id, connection.id, frame.dispatchId);
              return false;
            case "push.notify": {
              if (frame.environmentId !== id) {
                return yield* new HubError({
                  code: "forbidden",
                  message: "推送来源与注册 Node 不符",
                });
              }
              if (!push.configured) return false;
              const now = yield* Clock.currentTimeMillis;
              const key = `${id}:${frame.eventId}`;
              const expires = pushEvents.get(key);
              if (expires !== undefined && expires > now) return false;
              // 先在事务内校验当前连接有效并读取房间成员 / Agent 推送信息，事务提交后再去重并发送推送。
              // 本机运行时审批/输入卡片只存在于本机线程，直达本机线程；其余映射到 Hub 房间的通知直达房间（仅信任 Owner 所在房间）。
              const { roomId, storedAgent } = yield* store.resolveNodePushContext({
                nodeId: id,
                connectionId: connection.id,
                ownerUserId,
                ...(frame.kind !== "approval" && frame.roomId !== undefined
                  ? { roomId: frame.roomId }
                  : {}),
                ...(frame.threadKind === "dm" &&
                frame.agentId &&
                (!frame.senderAvatarUrl || !frame.senderName)
                  ? { agentId: frame.agentId }
                  : {}),
              });
              pushEvents.delete(key);
              for (const [oldest, deadline] of pushEvents) {
                if (deadline > now && pushEvents.size < PUSH_DEDUP_LIMIT) break;
                pushEvents.delete(oldest);
              }
              pushEvents.set(key, now + PUSH_DEDUP_TTL_MS);
              let sender:
                | { readonly id: string; readonly name: string; readonly avatarUrl?: string }
                | undefined;
              if (frame.threadKind === "dm") {
                const name = frame.senderName ?? storedAgent?.name ?? frame.title;
                const avatarUrl = frame.senderAvatarUrl ?? storedAgent?.avatarUrl ?? undefined;
                sender = {
                  id: frame.agentId ? `agent:${frame.agentId}` : `thread:${frame.threadId}`,
                  name,
                  ...(avatarUrl ? { avatarUrl } : {}),
                };
              }
              push.notify([ownerUserId], {
                kind: frame.kind,
                title: frame.title,
                ...(frame.subtitle ? { subtitle: frame.subtitle } : {}),
                body: frame.body,
                ...(sender ? { sender } : {}),
                ...(roomId !== undefined
                  ? { roomId }
                  : { environmentId: id, threadId: frame.threadId }),
              });
              return false;
            }
            case "reaction.toggle":
              yield* store.toggleReaction(
                frame,
                { actorKind: "agent", actorId: frame.agentId },
                id,
                frame.clear,
                connection.id,
              );
              return false;
            case "msg.commit": {
              const { files, ...commit } = frame;
              const decodedFiles = files ? yield* decodeCommitFiles(files) : undefined;
              const { pushes } = yield* store.commitNodeMessage({
                nodeId: id,
                connectionId: connection.id,
                ownerUserId,
                commit: {
                  ...commit,
                  ...(decodedFiles ? { files: decodedFiles } : {}),
                },
                ...(frame.finishTask !== undefined ? { finishTask: frame.finishTask } : {}),
              });
              // commitNodeMessage 已完成数据库事务提交（含可选 finishTask），此时发推送不会产生未提交幽灵推送。
              for (const { userIds, notice } of pushes) {
                push.notify(userIds, notice);
              }
              return true;
            }
            case "owner.msg.commit": {
              const { files, ...commit } = frame;
              const result = yield* store.commitOwnerMessage({
                nodeId: id,
                connectionId: connection.id,
                ownerUserId,
                commit: { ...commit, ...(files ? { files: yield* decodeCommitFiles(files) } : {}) },
              });
              for (const { userId, notice } of [
                ...(result.approvalPushes ?? []),
                ...result.mentionPushes,
              ]) {
                push.notify([userId], notice);
              }
              return true;
            }
            case "dispatch.failed": {
              const failed = yield* store.failDispatch(id, connection.id, frame);
              if (failed.length > 0) {
                yield* Effect.logWarning("Hub 执行派发失败", {
                  dispatchId: frame.dispatchId,
                  message: frame.message,
                });
              }
              return false;
            }
          }
        }),
      );
      if (
        committed &&
        (frame.type === "owner.msg.commit" || (frame.type === "msg.commit" && frame.requestAck))
      ) {
        send({
          type: "msg.ack",
          roomId: frame.roomId,
          agentId: frame.agentId,
          clientMsgId: frame.clientMsgId,
        });
      }
    });

    socket.on("error", (error) => {
      Effect.runSync(Effect.logError("Hub Node 连接错误", error));
    });
    const isRelayNodeFrame = (
      frame: HubNodeFrame,
    ): frame is Extract<HubNodeFrame, { type: `relay.${string}` }> =>
      frame.type === "relay.http.response" ||
      frame.type === "relay.http.head" ||
      frame.type === "relay.http.chunk" ||
      frame.type === "relay.http.end" ||
      frame.type === "relay.ws.opened" ||
      frame.type === "relay.ws.data" ||
      frame.type === "relay.ws.close";
    const isConnectionFatalFrame = (frame: HubNodeFrame) => frame.type === "node.register";
    const frameErrorContext = (frame?: HubNodeFrame) => ({
      ...(frame ? { frameType: frame.type } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(frame && "roomId" in frame && frame.roomId !== undefined ? { roomId: frame.roomId } : {}),
      ...(frame && "agentId" in frame && frame.agentId !== undefined
        ? { agentId: frame.agentId }
        : {}),
      ...(frame && "dispatchId" in frame && frame.dispatchId !== undefined
        ? { dispatchId: frame.dispatchId }
        : {}),
    });
    const buildFrameError = (error: unknown, frame?: HubNodeFrame) => {
      const { status, code, message } = transportError(error, frameErrorContext(frame));
      const payload: HubNodeServerFrame = {
        type: "error",
        code,
        message,
        ...(frame && "roomId" in frame && frame.roomId !== undefined
          ? { roomId: frame.roomId }
          : {}),
        ...(frame && "agentId" in frame && frame.agentId !== undefined
          ? { agentId: frame.agentId }
          : {}),
        ...(frame?.type === "owner.msg.commit" || (frame?.type === "msg.commit" && frame.requestAck)
          ? { requestId: frame.clientMsgId }
          : {}),
      };
      return { status, payload };
    };
    const sendFrameError = (error: unknown, frame?: HubNodeFrame) => {
      const { status, payload } = buildFrameError(error, frame);
      send(payload);
      return status;
    };
    const handleAsyncFrameError = async (error: unknown, frame: HubNodeFrame) => {
      const { status, payload } = buildFrameError(error, frame);
      if (status !== 500) {
        send(payload);
        return;
      }
      if (
        isConnectionFatalFrame(frame) ||
        nodeId === undefined ||
        nodes.get(nodeId) !== connection
      ) {
        send(payload);
        socket.terminate();
        return;
      }
      // 本次写库事务已回滚；先在独立事务持久化记录派发失败次数与熔断状态，再回传 error 帧，
      // 不再因单条业务帧 500 踢断整条 Node WebSocket，避免单个房间故障连坐同机其他房间与中继隧道。
      if (frame.type === "msg.commit" && frame.dispatchId !== undefined) {
        try {
          const recorded = await run(
            store.recordDispatchCommitError(nodeId, {
              dispatchId: frame.dispatchId,
              agentId: frame.agentId,
              roomId: frame.roomId,
            }),
          );
          if (recorded?.tripped) {
            Effect.runSync(
              Effect.logError("Hub 派发 msg.commit 连续 500 已熔断", {
                nodeId,
                roomId: frame.roomId,
                agentId: frame.agentId,
                dispatchId: frame.dispatchId,
                commitErrorCount: recorded.commitErrorCount,
              }),
            );
          }
        } catch (recordError) {
          Effect.runSync(
            Effect.logWarning("Hub 记录派发提交失败次数失败", {
              nodeId,
              roomId: frame.roomId,
              agentId: frame.agentId,
              dispatchId: frame.dispatchId,
              ...describeInternalError(recordError),
            }),
          );
        }
      }
      send(payload);
    };
    let work = Promise.resolve();
    socket.on("message", (data, isBinary) => {
      // 中继数据帧纯内存转发，直接同步执行以绕过写库业务串行队列，消除队头阻塞。
      if (isBinary) {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          if (nodeId === undefined || nodes.get(nodeId) !== connection) {
            throw new HubError({ code: "forbidden", message: "请先注册 Node" });
          }
          const raw = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data);
          const decoded = decodeHubRelayBinaryFrame(raw, HubNodeBinaryHeader);
          if (!decoded) {
            throw new HubError({ code: "invalid_request", message: "中继二进制帧无效" });
          }
          relay.receiveBinary(
            decoded.header,
            Buffer.from(
              decoded.payload.buffer,
              decoded.payload.byteOffset,
              decoded.payload.byteLength,
            ),
          );
        } catch (error) {
          if (sendFrameError(error) === 500) socket.terminate();
        }
        return;
      }
      let decodedFrame: HubNodeFrame;
      try {
        decodedFrame = decodeFrame(data.toString());
      } catch (error) {
        if (sendFrameError(error) === 500) socket.terminate();
        return;
      }
      if (isRelayNodeFrame(decodedFrame)) {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          if (nodeId === undefined || nodes.get(nodeId) !== connection) {
            throw new HubError({ code: "forbidden", message: "请先注册 Node" });
          }
          relay.receive(decodedFrame);
        } catch (error) {
          if (sendFrameError(error, decodedFrame) === 500) socket.terminate();
        }
        return;
      }
      work = work.then(async () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        try {
          await run(handle(decodedFrame));
        } catch (error) {
          await handleAsyncFrameError(error, decodedFrame);
        }
      });
      track(work);
    });
    socket.once("close", () => {
      relay.disconnect();
      track(
        work
          .then(async () => {
            if (nodeId === undefined) return;
            const id = nodeId;
            await run(
              writes.withLock(
                id,
                Effect.gen(function* () {
                  if (nodes.get(id) !== connection) return;
                  nodes.delete(id);
                  yield* store.disconnectNode(id, connection.id);
                }),
              ),
            );
          })
          .catch((error: unknown) => {
            Effect.runSync(Effect.logError("Hub Node 离线更新失败", { nodeId, error }));
          }),
      );
    });
  };

  return {
    connect,
    notify,
    notifyRoomMessage,
    notifyTaskStatus,
    notifyOwnerOutreach,
    notifyOwnerMemory,
    notifyRoomMemory,
    revokeRoomMemory,
    resolveRelay,
    disconnectSuperseded,
    awaitIdle: () => Promise.all(pending),
  };
}
