// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- ws 底层心跳与活性时间戳在事件回调边界直接执行，绕过串行队列并由 server.close 清理。
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";
import * as NodeTimers from "node:timers";
import {
  HUB_CLIENT_FRAME_MAX_BYTES,
  HUB_FEATURE_ROOM_FOCUS,
  HUB_FOCUSED_ROOMS_MAX,
  HUB_NODE_FRAME_MAX_BYTES,
  HUB_RELAY_BODY_MAX_BYTES,
  HubClientFrame,
  type HubServerFrame,
  type HubRoomMember,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WebSocket, WebSocketServer } from "ws";

import type { HubBroker } from "./broker.ts";
import { bearerToken, notifySendPushes, transportError, type HubTransport } from "./http.ts";
import { makeNodeGateway } from "./nodeGateway.ts";
import { nodeRelayTarget, relayRequestHeaders } from "./nodeRelay.ts";
import { forwardPeerUpgrade, type HubPeerEndpoint } from "./peerRelay.ts";
import { parseHubRequestUrl } from "./requestPath.ts";
import { HubError, hubSessionTokenHash } from "./store.ts";

type MessageEvent = Extract<HubServerFrame, { type: "msg.new" }>;
type StreamFrame = Extract<HubServerFrame, { type: "stream.delta" }>;

const decodeFrameValue = Schema.decodeUnknownSync(HubClientFrame);
const decodeFrame = (raw: string): HubClientFrame => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HubError({ code: "invalid_request", message: "请求格式无效" });
  }
  // 兼容旧版桌面/网页端（如 0.2.49）未选中任务房时把 "" 放进 room.focus.roomIds，避免触发报错断连循环。
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    (parsed as { readonly type?: unknown }).type === "room.focus" &&
    Array.isArray((parsed as { readonly roomIds?: unknown }).roomIds)
  ) {
    const roomIds = (parsed as { readonly roomIds: ReadonlyArray<unknown> }).roomIds;
    if (roomIds.length <= HUB_FOCUSED_ROOMS_MAX && roomIds.includes("")) {
      return decodeFrameValue({
        ...parsed,
        roomIds: roomIds.filter((roomId) => roomId !== ""),
      });
    }
  }
  return decodeFrameValue(parsed);
};

// 旧客户端不认识 dm_agent，收到即解码失败断开同步；只发给声明 agentDm 的连接。
const isAgentDm = (frame: Extract<HubServerFrame, { type: "room.joined" | "room.updated" }>) =>
  frame.room.kind === "dm_agent";

export const HUB_WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  concurrencyLimit: 10,
} as const;

export const HUB_WS_HEARTBEAT_INTERVAL_MS = 20_000;
/** 保持 20s 发 ping 穿透网关空闲回收，连续 2 轮无 pong/入站帧才断开，避免弱网单次抖动误杀活连接。 */
export const HUB_WS_MAX_MISSED_HEARTBEATS = 2;

export function nextHeartbeatAction(
  missedHeartbeats: number,
  maxMissedHeartbeats = HUB_WS_MAX_MISSED_HEARTBEATS,
): { readonly action: "ping" | "terminate"; readonly missedHeartbeats: number } {
  if (missedHeartbeats >= maxMissedHeartbeats) {
    return { action: "terminate", missedHeartbeats };
  }
  return { action: "ping", missedHeartbeats: missedHeartbeats + 1 };
}

// 同一帧会发给房间内所有连接，只序列化一次。
const serializedFrames = new WeakMap<HubServerFrame, string>();
const serializeFrame = (frame: HubServerFrame) => {
  let text = serializedFrames.get(frame);
  if (text === undefined) {
    text = JSON.stringify(frame);
    serializedFrames.set(frame, text);
  }
  return text;
};

export const HUB_WS_SOFT_BUFFER_BYTES = 2 * 1024 * 1024;
export const HUB_WS_HARD_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * 弱网客户端的待发积压超过软上限时丢弃可丢的帧：在线状态，以及流式片段（同一轮后续片段一并跳过，
 * 只发结束帧，避免拼出残缺文本，最终消息照常经 msg.new 到达）。超过硬上限断开，由客户端重连后重新同步。
 */
export function backpressure(
  frame: HubServerFrame,
  bufferedBytes: number,
  droppedStreams: Set<string>,
): "send" | "drop" | "close" {
  if (bufferedBytes > HUB_WS_HARD_BUFFER_BYTES) return "close";
  if (frame.type === "presence.update") {
    return bufferedBytes > HUB_WS_SOFT_BUFFER_BYTES ? "drop" : "send";
  }
  if (frame.type !== "stream.delta") return "send";
  const key = `${frame.roomId}:${frame.agentId}:${frame.runId}`;
  if (frame.done) {
    droppedStreams.delete(key);
    return "send";
  }
  if (droppedStreams.has(key)) return "drop";
  if (bufferedBytes > HUB_WS_SOFT_BUFFER_BYTES) {
    droppedStreams.add(key);
    return "drop";
  }
  return "send";
}
const HUB_DRAIN_BATCHES = 10;

// 同一帧对所有未查看该房间的连接去掉正文，只生成一次，序列化缓存随之共用。
const statusOnlyFrames = new WeakMap<StreamFrame, StreamFrame>();
const statusOnly = (frame: StreamFrame): StreamFrame => {
  if (frame.delta === "") return frame;
  let stripped = statusOnlyFrames.get(frame);
  if (!stripped) {
    stripped = { ...frame, delta: "" };
    statusOnlyFrames.set(frame, stripped);
  }
  return stripped;
};
const HUB_UNFOCUSED_RUNS_MAX = 512;

/**
 * 发过 room.focus 的连接：查看中的房间照常收正文；其余房间每轮只收首帧、状态变化和结束帧（正文置空），
 * 足够驱动列表的进行中标记，最终内容仍由 msg.new 到达。返回 undefined 表示这一帧不发。
 */
export function gateStreamFrame(
  frame: StreamFrame,
  focused: boolean,
  unfocusedRuns: Map<string, string | undefined>,
): StreamFrame | undefined {
  const key = `${frame.roomId}:${frame.agentId}:${frame.runId}`;
  if (focused) {
    unfocusedRuns.delete(key);
    return frame;
  }
  if (frame.done) {
    unfocusedRuns.delete(key);
    return statusOnly(frame);
  }
  if (unfocusedRuns.has(key)) {
    const last = unfocusedRuns.get(key);
    if (frame.status === undefined || frame.status === last) return undefined;
  } else if (unfocusedRuns.size >= HUB_UNFOCUSED_RUNS_MAX) {
    unfocusedRuns.delete(unfocusedRuns.keys().next().value!);
  }
  unfocusedRuns.set(key, frame.status ?? unfocusedRuns.get(key));
  return statusOnly(frame);
}

export function attachWebSockets(
  server: NodeHttp.Server,
  transport: HubTransport,
  broker: HubBroker,
  peer?: HubPeerEndpoint,
  options?: { readonly heartbeatIntervalMs?: number },
) {
  const { store, run, push } = transport;
  const nodes = makeNodeGateway(transport, peer);
  const peerSockets = new Set<NodeStream.Duplex>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: HUB_CLIENT_FRAME_MAX_BYTES,
    perMessageDeflate: HUB_WS_PER_MESSAGE_DEFLATE,
  });

  const nodeWss = new WebSocketServer({
    noServer: true,
    maxPayload: HUB_NODE_FRAME_MAX_BYTES,
    perMessageDeflate: HUB_WS_PER_MESSAGE_DEFLATE,
  });
  const sessionHashes = new WeakMap<WebSocket, string>();
  const authorizing = new Set<{ tokenHash: string; revoked: boolean }>();
  let sessionNotificationsReady = false;
  const authenticatedSockets = [wss, nodeWss];
  const setSessionNotificationsReady = (ready: boolean) => {
    sessionNotificationsReady = ready;
    if (!ready) {
      for (const guard of authorizing) guard.revoked = true;
      for (const sockets of authenticatedSockets) {
        for (const socket of sockets.clients) socket.terminate();
      }
    }
  };
  const disconnectSession = (tokenHash: string) => {
    for (const guard of authorizing) {
      if (guard.tokenHash === tokenHash) guard.revoked = true;
    }
    for (const sockets of authenticatedSockets) {
      for (const socket of sockets.clients) {
        if (sessionHashes.get(socket) === tokenHash) socket.close(1008, "登录会话已退出");
      }
    }
  };
  const selectedProtocols = new WeakMap<NodeHttp.IncomingMessage, string>();
  const relayWss = new WebSocketServer({
    noServer: true,
    maxPayload: HUB_RELAY_BODY_MAX_BYTES,
    perMessageDeflate: HUB_WS_PER_MESSAGE_DEFLATE,
    handleProtocols: (_protocols, request) => selectedProtocols.get(request) || false,
  });

  const socketActivity = new WeakMap<
    WebSocket,
    { missedHeartbeats: number; lastFrameAt: number; lastPongAt: number; readonly kind: string }
  >();
  const trackHeartbeat = (ws: WebSocket, kind: "client" | "node" | "relay") => {
    const now = Date.now();
    const state = { missedHeartbeats: 0, lastFrameAt: now, lastPongAt: now, kind };
    socketActivity.set(ws, state);
    // 直接在底层事件回调刷新活性，绕过串行业务队列，避免高负载下误杀活连接。
    ws.on("pong", () => {
      const ts = Date.now();
      state.missedHeartbeats = 0;
      state.lastPongAt = ts;
      state.lastFrameAt = ts;
    });
    ws.on("message", () => {
      state.missedHeartbeats = 0;
      state.lastFrameAt = Date.now();
    });
  };
  const allSocketServers = [wss, nodeWss, relayWss];
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? HUB_WS_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? NodeTimers.setInterval(() => {
          const now = Date.now();
          for (const socketServer of allSocketServers) {
            for (const ws of socketServer.clients) {
              if (ws.readyState !== WebSocket.OPEN) continue;
              const activity = socketActivity.get(ws);
              if (activity) {
                const next = nextHeartbeatAction(activity.missedHeartbeats);
                if (next.action === "terminate") {
                  Effect.runSync(
                    Effect.logWarning("Hub WebSocket 心跳超时，主动断开死链", {
                      closeCause: "heartbeat_timeout",
                      socketKind: activity.kind,
                      missedHeartbeats: activity.missedHeartbeats,
                      lastFrameAgoMs: now - activity.lastFrameAt,
                      lastPongAgoMs: now - activity.lastPongAt,
                    }),
                  );
                  ws.terminate();
                  continue;
                }
                activity.missedHeartbeats = next.missedHeartbeats;
              }
              try {
                ws.ping();
              } catch {
                ws.terminate();
              }
            }
          }
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref?.();
  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) NodeTimers.clearInterval(heartbeatTimer);
  };
  server.once("close", stopHeartbeat);

  // 发版时分批断开，客户端带抖动重连到其他实例，避免同一瞬间的重连和全量同步洪峰。
  let draining = false;
  const drain = async (windowMs: number) => {
    draining = true;
    const targets = [...wss.clients, ...nodeWss.clients];
    const batches = Math.min(HUB_DRAIN_BATCHES, targets.length);
    if (batches === 0) return;
    const size = Math.ceil(targets.length / batches);
    for (let start = 0; start < targets.length; start += size) {
      const remaining = targets.slice(start).filter((ws) => ws.readyState === WebSocket.OPEN);
      if (remaining.length === 0) return;
      if (start > 0 && windowMs > 0) {
        // 剩余连接都已自行断开时不必等满窗口。
        let timer: ReturnType<typeof NodeTimers.setTimeout> | undefined;
        await Promise.race([
          new Promise((resolve) => {
            timer = NodeTimers.setTimeout(resolve, windowMs / batches);
          }),
          Promise.all(remaining.map((ws) => new Promise((resolve) => ws.once("close", resolve)))),
        ]);
        NodeTimers.clearTimeout(timer);
      }
      for (const ws of targets.slice(start, start + size)) {
        if (ws.readyState === WebSocket.OPEN) ws.close(1012, "Hub 正在重启");
      }
    }
  };

  const connect = (socket: WebSocket, userId: string) => {
    const subscriptions = new Map<string, () => void>();
    const revokedRooms = new Set<string>();
    const floors = new Map<string, number>();
    const rememberMembership = (members: readonly HubRoomMember[]) => {
      for (const m of members)
        if (m.actorKind === "user" && m.actorId === userId && m.visibleFromSeq)
          floors.set(m.roomId, Math.max(floors.get(m.roomId) ?? 0, m.visibleFromSeq));
    };
    const delivered = new Map<string, number>();
    // 协议 5 的客户端收到 ack 就落定自己的消息；记下本连接发出的 clientMsgId，
    // 同一条消息的 msg.new 无论先于还是晚于 ack 到达都不再推回本连接。
    const ownSends = new Set<string>();
    let pendingFrames: HubServerFrame[] | undefined;
    let pagingAfterRoomId = "";
    let protocolVersion = 1;
    let features: ReadonlySet<string> = new Set();
    const droppedStreams = new Set<string>();
    // 连接发过 room.focus 后才按查看中的房间裁剪流式正文，旧客户端照旧全收。
    let focusGated = false;
    const focusedRooms = new Set<string>();
    const unfocusedRuns = new Map<string, string | undefined>();
    const send = (input: HubServerFrame) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (input.type === "msg.new" && input.message.seq < (floors.get(input.message.roomId) ?? 0))
        return;
      if (
        input.type === "reaction.updated" &&
        input.reaction.messageSeq < (floors.get(input.reaction.roomId) ?? 0)
      )
        return;
      if (
        input.type === "approval.updated" &&
        input.approval.ownerUserId !== userId &&
        input.approval.requestSeq < (floors.get(input.approval.roomId) ?? 0)
      )
        return;
      // 只有带触发消息的帧才按入群下限过滤；续跑和根线程状态帧没有 triggerSeq，晚入群成员照常收到入群后的实时输出。
      if (
        input.type === "stream.delta" &&
        input.triggerSeq !== undefined &&
        input.triggerSeq < (floors.get(input.roomId) ?? 0)
      )
        return;
      let frame = input;
      if (input.type === "stream.delta" && input.triggerSeq !== undefined) {
        const { triggerSeq: _trigger, ...clientFrame } = input;
        frame = clientFrame;
      }
      if (frame.type === "stream.delta" && focusGated) {
        const gated = gateStreamFrame(frame, focusedRooms.has(frame.roomId), unfocusedRuns);
        if (!gated) return;
        frame = gated;
      }
      const decision = backpressure(frame, socket.bufferedAmount, droppedStreams);
      if (decision === "close") {
        Effect.runSync(
          Effect.logWarning("Hub 客户端接收过慢，断开后由客户端重新同步", {
            bufferedBytes: socket.bufferedAmount,
          }),
        );
        socket.close(1013, "接收过慢，请重新同步");
        return;
      }
      if (decision === "drop") return;
      if (frame.type === "room.prefs.updated" && !features.has("roomPrefs")) return;
      if (!features.has("agentDm")) {
        if (frame.type === "outreach.updated" || frame.type === "custody.updated") return;
        if ((frame.type === "room.joined" || frame.type === "room.updated") && isAgentDm(frame))
          return;
      }
      if (protocolVersion < 2) {
        if (frame.type === "reaction.updated" || frame.type === "approval.updated") return;
        if (frame.type === "sync.delta" || frame.type === "room.joined") {
          const { reactions: _reactions, approvals: _approvals, ...legacy } = frame;
          socket.send(JSON.stringify(legacy));
          return;
        }
      }
      socket.send(serializeFrame(frame));
    };
    const deliver = (frame: MessageEvent) => {
      const { roomId, seq, senderKind, senderId, clientMsgId } = frame.message;
      if (seq <= (delivered.get(roomId) ?? 0)) return;
      delivered.set(roomId, seq);
      if (senderKind === "user" && senderId === userId && clientMsgId !== null) {
        const key = `${roomId}:${clientMsgId}`;
        if (ownSends.delete(key)) return;
      }
      send(frame);
    };
    const publish = (frame: HubServerFrame) => {
      if (frame.type === "msg.new") {
        if (!pagingAfterRoomId) deliver(frame);
      } else {
        if (frame.type === "room.joined") {
          delivered.set(
            frame.room.id,
            Math.max(delivered.get(frame.room.id) ?? 0, frame.room.lastSeq),
          );
        }
        send(frame);
      }
    };
    const receive = (frame: HubServerFrame) => {
      if (frame.type === "room.left") {
        revokedRooms.add(frame.roomId);
        subscriptions.get(frame.roomId)?.();
        subscriptions.delete(frame.roomId);
        delivered.delete(frame.roomId);
      }
      if (pendingFrames) pendingFrames.push(frame);
      else publish(frame);
    };
    const subscribe = (roomId: string) => {
      if (
        revokedRooms.has(roomId) ||
        subscriptions.has(roomId) ||
        socket.readyState !== WebSocket.OPEN
      )
        return;
      subscriptions.set(roomId, broker.subscribe(roomId, receive));
    };

    const leaveUser = broker.subscribeUser(userId, (frame) => {
      if (frame.type === "room.joined" && isAgentDm(frame) && !features.has("agentDm")) return;
      if (frame.type === "room.joined") {
        rememberMembership(frame.members);
        revokedRooms.delete(frame.room.id);
        if (frame.room.kind !== "task" || frame.room.taskStatus === "open") {
          subscribe(frame.room.id);
        }
      }
      receive(frame);
    });
    const leaveWake = broker.onWake(userId, subscribe);
    const disconnectUser = broker.connectUser(userId, (status) => {
      void run(store.setUserPresence(userId, status)).catch((error: unknown) => {
        Effect.runSync(Effect.logError("无法发布 Club 在线状态", error));
      });
    });
    socket.on("error", (error) => {
      Effect.runSync(Effect.logError("Hub WebSocket 连接错误", error));
    });
    socket.once("close", () => {
      leaveUser();
      leaveWake();
      for (const leaveRoom of subscriptions.values()) leaveRoom();
      disconnectUser();
    });

    const handle = async (input: Exclude<HubClientFrame, { type: "ping" }>) => {
      let requestId: string | undefined;
      let roomId: string | undefined;
      try {
        switch (input.type) {
          case "sync.hello": {
            protocolVersion = input.protocolVersion ?? 1;
            features = new Set(input.features ?? []);
            // 同步查询期间的实时帧在快照之后应用。
            pendingFrames = [];
            try {
              const delta = await run(store.sync(userId, input, pagingAfterRoomId));
              rememberMembership(delta.members);
              // 已结束任务房默认不订阅，有动静时由 Hub 唤醒。
              for (const room of delta.rooms) {
                if (room.kind !== "task" || room.taskStatus === "open") subscribe(room.id);
              }
              if (features.has("agentDm")) {
                const dmRoomIds = await run(store.joinedAgentDmRoomIds(userId));
                for (const dmRoomId of dmRoomIds) subscribe(dmRoomId);
              }
              delivered.clear();
              for (const [id, cursor] of Object.entries(input.roomCursors))
                delivered.set(id, cursor ?? 0);
              if (input.syncMode === "directory") {
                for (const room of delta.rooms) {
                  delivered.set(room.id, Math.max(delivered.get(room.id) ?? 0, room.lastSeq));
                }
                pagingAfterRoomId = "";
              } else {
                for (const message of delta.messages) delivered.set(message.roomId, message.seq);
                pagingAfterRoomId = delta.hasMore ? delta.messages.at(-1)!.roomId : "";
              }
              send({ ...delta, hubFeatures: [HUB_FEATURE_ROOM_FOCUS] });
            } finally {
              const frames = pendingFrames;
              pendingFrames = undefined;
              for (const frame of frames) publish(frame);
            }
            break;
          }
          case "msg.send": {
            requestId = input.clientMsgId;
            roomId = input.roomId;
            const ownKey = `${input.roomId}:${input.clientMsgId}`;
            if (protocolVersion >= 5) {
              // 上限兜底：Hub 未能推送的条目不会无限累积。
              if (ownSends.size >= 512) ownSends.delete(ownSends.values().next().value!);
              ownSends.add(ownKey);
            }
            const sent = await run(store.writeMessage({ ...input, senderId: userId })).catch(
              (error: unknown) => {
                ownSends.delete(ownKey);
                throw error;
              },
            );
            const { message } = sent;
            notifySendPushes(push, sent);
            send({
              type: "msg.ack",
              clientMsgId: input.clientMsgId,
              roomId: message.roomId,
              messageId: message.id,
              seq: message.seq,
              createdAt: message.createdAt,
            });
            break;
          }
          case "room.focus": {
            focusGated = true;
            const added = input.roomIds.filter((id) => !focusedRooms.has(id));
            focusedRooms.clear();
            for (const id of input.roomIds) focusedRooms.add(id);
            // 刚切到的房间补发进行中运行已输出的正文，客户端整段替换。
            for (const id of added) {
              if (!subscriptions.has(id)) continue;
              for (const stream of broker.activeStreams(id)) {
                send({
                  type: "stream.delta",
                  roomId: stream.roomId,
                  runId: stream.runId,
                  agentId: stream.agentId,
                  ...(stream.triggerSeq === undefined ? {} : { triggerSeq: stream.triggerSeq }),
                  delta: stream.text,
                  ...(stream.status === undefined ? {} : { status: stream.status }),
                  snapshot: true,
                });
              }
            }
            break;
          }
          case "room.read": {
            roomId = input.roomId;
            const lastReadSeq = await run(store.markRead(userId, input.roomId, input.lastReadSeq));
            send({ type: "room.read.ack", roomId: input.roomId, lastReadSeq });
            break;
          }
        }
      } catch (error) {
        const { code, message } = transportError(error);
        send({
          type: "error",
          code,
          message,
          ...(requestId ? { requestId } : {}),
          ...(roomId ? { roomId } : {}),
        });
      }
    };

    let work = run(store.joinedSubscriptions(userId)).then(
      (rooms) => {
        for (const { roomId, visibleFromSeq } of rooms) {
          if (visibleFromSeq)
            floors.set(roomId, Math.max(floors.get(roomId) ?? 0, Number(visibleFromSeq)));
          subscribe(roomId);
        }
      },
      (error: unknown) => {
        const { code, message } = transportError(error);
        send({ type: "error", code, message });
        socket.close(1011, "无法加载房间");
      },
    );
    const enqueue = (task: () => void | Promise<void>) => {
      work = work.then(() => {
        if (socket.readyState === WebSocket.OPEN) return task();
      });
    };
    socket.on("message", (data, isBinary) => {
      try {
        if (isBinary) throw new HubError({ code: "invalid_request", message: "需要 JSON 文本帧" });
        const input = decodeFrame(data.toString());
        if (input.type === "ping") {
          send({ type: "pong" });
          return;
        }
        enqueue(() => handle(input));
      } catch (error) {
        const { code, message } = transportError(error);
        enqueue(() => send({ type: "error", code, message }));
      }
    });
  };

  server.on("upgrade", (request, socket, head) => {
    const onSocketError = (error: Error) => {
      Effect.runSync(Effect.logError("Hub WebSocket 握手失败", error));
      socket.destroy();
    };
    socket.once("error", onSocketError);
    const reject = (status: number) => {
      socket.end(
        `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    const authorize = async () => {
      if (draining) return reject(503);
      const target = nodeRelayTarget(request.url ?? "");
      if (target) {
        if (request.method !== "GET" || request.headers.upgrade?.toLowerCase() !== "websocket") {
          return reject(400);
        }
        const selection = await nodes.resolveRelay(target.nodeId, request.headers);
        if (socket.destroyed) return;
        if (draining) return reject(503);
        if (selection.kind === "peer") {
          peerSockets.add(socket);
          socket.once("close", () => peerSockets.delete(socket));
          forwardPeerUpgrade(selection, request, socket, head, reject);
          return;
        }
        const controller = new AbortController();
        socket.once("close", () => controller.abort());
        selection.relay.upgrade(
          {
            path: target.path,
            headers: relayRequestHeaders(request.headers),
            protocols:
              request.headers["sec-websocket-protocol"]?.split(",").map((value) => value.trim()) ??
              [],
          },
          controller.signal,
          (protocol, attach) => {
            if (socket.destroyed) return;
            if (draining) return reject(503);
            selectedProtocols.set(request, protocol);
            socket.off("error", onSocketError);
            relayWss.handleUpgrade(request, socket, head, (ws) => {
              trackHeartbeat(ws, "relay");
              attach(ws);
            });
          },
          reject,
        );
        return;
      }
      const url = parseHubRequestUrl(request.url ?? "");
      if (!url) return reject(404);
      const { pathname, searchParams } = url;
      if (pathname !== "/ws/client" && pathname !== "/ws/node") return reject(404);
      if (!sessionNotificationsReady || draining) return reject(503);
      const isNode = pathname === "/ws/node";
      const ticket = searchParams.get("ticket");
      if (ticket !== null) {
        if (isNode || request.headers.authorization !== undefined || searchParams.has("token")) {
          throw new HubError({ code: "invalid_request", message: "WebSocket 票据参数无效" });
        }
        if (!ticket) throw new HubError({ code: "unauthorized", message: "需要登录会话" });
        const consumed = await run(store.consumeWsTicket(ticket));
        const guard = { tokenHash: consumed.tokenHash, revoked: false };
        authorizing.add(guard);
        try {
          const active = await run(store.hasActiveSessionHash(consumed.tokenHash));
          if (!active || guard.revoked || !sessionNotificationsReady) return reject(401);
          if (draining) return reject(503);
          if (!socket.destroyed) {
            socket.off("error", onSocketError);
            wss.handleUpgrade(request, socket, head, (ws) => {
              trackHeartbeat(ws, "client");
              sessionHashes.set(ws, guard.tokenHash);
              connect(ws, consumed.userId);
            });
          }
        } finally {
          authorizing.delete(guard);
        }
        return;
      }
      const token =
        request.headers.authorization === undefined
          ? searchParams.get("token")
          : bearerToken(request.headers.authorization);
      if (!token) throw new HubError({ code: "unauthorized", message: "需要登录会话" });
      const guard = { tokenHash: hubSessionTokenHash(token), revoked: false };
      authorizing.add(guard);
      try {
        const userId = await transport.authenticateToken(token, { allowNodeScope: isNode });
        // 登出通知可能在数据库鉴权完成与 WebSocket 注册之间到达。
        if (guard.revoked || !sessionNotificationsReady) return reject(401);
        if (draining) return reject(503);
        if (!socket.destroyed) {
          socket.off("error", onSocketError);
          (isNode ? nodeWss : wss).handleUpgrade(request, socket, head, (ws) => {
            trackHeartbeat(ws, isNode ? "node" : "client");
            sessionHashes.set(ws, guard.tokenHash);
            if (isNode) nodes.connect(ws, userId);
            else connect(ws, userId);
          });
        }
      } finally {
        authorizing.delete(guard);
      }
    };
    void authorize().catch((error: unknown) => reject(transportError(error).status));
  });

  return {
    sockets: [wss, nodeWss, relayWss],
    nodes,
    drain,
    disconnectSession,
    setSessionNotificationsReady,
    stopHeartbeat,
    closePeerRelays: () => {
      draining = true;
      for (const socket of peerSockets) socket.destroy();
    },
    getWsStats: () => ({
      clients: wss.clients.size,
      nodes: nodeWss.clients.size,
      relays: relayWss.clients.size + peerSockets.size,
    }),
  };
}
