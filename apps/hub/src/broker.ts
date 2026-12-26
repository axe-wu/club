// @effect-diagnostics globalDate:off -- 流式正文缓存在同步扇出路径上按墙钟淘汰无结束帧的运行。
import type { HubServerFrame } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const HUB_REALTIME_CHANNEL = "hub_realtime";

export const HubRealtimeNotice = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("message"),
    roomId: Schema.String,
    seq: Schema.Number,
    // 任务房负责 Agent 所在电脑；null 表示无需转发，缺省为旧版触发器。
    taskNodeId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    // 已结束任务房默认不订阅，收到消息时唤醒在线成员的订阅。
    dormant: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("joined"), roomId: Schema.String, userId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("dispatch"), nodeId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("node.connected"), nodeId: Schema.String }),
  // 群任务状态变了，通知负责 Agent 所在节点同步本机任务线程。
  Schema.Struct({ type: Schema.Literal("task.status"), roomId: Schema.String }),
  // 外派变化，推给 Owner 本人的连接。
  Schema.Struct({
    type: Schema.Literal("outreach"),
    userId: Schema.String,
    outreachId: Schema.String,
  }),
  // 托管值守开关与实时状态变化，推给 Owner 本人的连接。
  Schema.Struct({
    type: Schema.Literal("custody"),
    userId: Schema.String,
  }),
  // 跨 Owner 审批单变化（含无群外派/单轮审批），推给目标 Agent Owner 的所有连接。
  Schema.Struct({
    type: Schema.Literal("approval"),
    userId: Schema.String,
    approvalId: Schema.String,
  }),
  // 某人某会话的偏好变了，推给他的所有设备。
  Schema.Struct({ type: Schema.Literal("prefs"), roomId: Schema.String, userId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("room.membershipRemoved"),
    roomId: Schema.String,
    actorKind: Schema.NullOr(Schema.Literals(["user", "agent"])),
    actorId: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("memory"),
    scope: Schema.Literals(["owner", "room"]),
    scopeId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("memory.request"),
    roomId: Schema.String,
    sourceRoomId: Schema.String,
    requestId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("fanout"),
    id: Schema.optionalKey(Schema.String),
    index: Schema.Number,
    last: Schema.Boolean,
    payload: Schema.String,
  }),
  // 单实例非流式房间帧经 PG 通知排队，确保与同房间 joined / message 保持同一严格顺序且不泄露业务内容。
  Schema.Struct({
    type: Schema.Literal("local.frame"),
    id: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("presence"),
    actorKind: Schema.Literals(["user", "agent"]),
    actorId: Schema.String,
    status: Schema.Literals(["online", "offline"]),
  }),
]);
export type HubRealtimeNotice = typeof HubRealtimeNotice.Type;

type RoomFrame = Extract<
  HubServerFrame,
  {
    type:
      | "msg.new"
      | "room.updated"
      | "stream.delta"
      | "reaction.updated"
      | "approval.updated"
      | "room.left"
      | "room.memberRemoved"
      | "memory.updated"
      | "memory.request.updated";
  }
>;
type UserFrame = Extract<
  HubServerFrame,
  {
    type:
      | "room.joined"
      | "room.left"
      | "memory.updated"
      | "room.prefs.updated"
      | "outreach.updated"
      | "custody.updated"
      | "approval.updated";
  }
>;
type PresenceFrame = Extract<HubServerFrame, { type: "presence.update" }>;
type StreamFrame = Extract<HubServerFrame, { type: "stream.delta" }>;
type Listener = (frame: HubServerFrame) => void;

/** 与客户端一致的单轮流式正文上限，超出保留末尾。 */
export const HUB_STREAM_TEXT_MAX_CHARS = 128_000;
/** 节点断开等原因没发结束帧的运行，超过该时长没有新片段即丢弃。 */
export const HUB_STREAM_IDLE_MS = 15 * 60_000;

export interface ActiveStream {
  readonly triggerSeq?: number;
  readonly roomId: string;
  readonly runId: string;
  readonly agentId: string;
  text: string;
  status: string | undefined;
  touchedAt: number;
}

function capStreamText(text: string) {
  if (text.length <= HUB_STREAM_TEXT_MAX_CHARS) return text;
  let start = text.length - HUB_STREAM_TEXT_MAX_CHARS;
  // 不从代理对中间截断。
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

export class HubBroker {
  private readonly channels = new Map<string, Set<Listener>>();
  private readonly userConnections = new Map<string, number>();
  private readonly wakers = new Map<string, Set<(roomId: string) => void>>();
  // 本实例看到的进行中运行（每个实例都收到全部房间帧），客户端切到该房间时补发已输出的正文。
  private readonly streams = new Map<string, Map<string, ActiveStream>>();
  private lastStreamSweep = 0;

  private listen(channel: string, listener: Listener) {
    const listeners = this.channels.get(channel) ?? new Set<Listener>();
    listeners.add(listener);
    this.channels.set(channel, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.channels.delete(channel);
    };
  }

  private send(channel: string, frame: HubServerFrame) {
    this.channels.get(channel)?.forEach((listener) => listener(frame));
  }

  publish(roomId: string, frame: RoomFrame) {
    if (frame.type === "stream.delta") this.trackStream(frame);
    this.send("room:" + roomId, frame);
  }

  private trackStream(frame: StreamFrame) {
    const now = Date.now();
    if (now - this.lastStreamSweep > 60_000) {
      this.lastStreamSweep = now;
      for (const [roomId, runs] of this.streams) {
        for (const [key, run] of runs)
          if (now - run.touchedAt > HUB_STREAM_IDLE_MS) runs.delete(key);
        if (runs.size === 0) this.streams.delete(roomId);
      }
    }
    const key = frame.agentId + "\n" + frame.runId;
    const runs = this.streams.get(frame.roomId);
    if (frame.done) {
      runs?.delete(key);
      if (runs?.size === 0) this.streams.delete(frame.roomId);
      return;
    }
    const current = runs?.get(key);
    if (current) {
      if (frame.snapshot) current.text = capStreamText(frame.delta);
      else if (frame.delta) current.text = capStreamText(current.text + frame.delta);
      if (frame.status !== undefined) current.status = frame.status;
      current.touchedAt = now;
      return;
    }
    const next = runs ?? new Map<string, ActiveStream>();
    next.set(key, {
      roomId: frame.roomId,
      runId: frame.runId,
      agentId: frame.agentId,
      ...(frame.triggerSeq === undefined ? {} : { triggerSeq: frame.triggerSeq }),
      text: capStreamText(frame.delta),
      status: frame.status,
      touchedAt: now,
    });
    this.streams.set(frame.roomId, next);
  }

  /** 房间内进行中的运行及其已输出正文。 */
  activeStreams(roomId: string): ReadonlyArray<ActiveStream> {
    const runs = this.streams.get(roomId);
    return runs ? [...runs.values()] : [];
  }

  activeStreamsForAgents(agentIds: ReadonlySet<string>): ReadonlyArray<ActiveStream> {
    if (agentIds.size === 0) return [];
    const matched: ActiveStream[] = [];
    for (const runs of this.streams.values()) {
      for (const stream of runs.values()) {
        if (agentIds.has(stream.agentId)) matched.push({ ...stream });
      }
    }
    return matched;
  }

  subscribe(roomId: string, listener: Listener) {
    return this.listen("room:" + roomId, listener);
  }

  hasRoomSubscriber(roomId: string) {
    return this.channels.has("room:" + roomId);
  }

  publishUser(userId: string, frame: UserFrame) {
    this.send("user:" + userId, frame);
  }

  hasUserSubscriber(userId: string) {
    return this.channels.has("user:" + userId);
  }

  subscribeUser(userId: string, listener: Listener) {
    return this.listen("user:" + userId, listener);
  }

  /** 本实例是否有任何客户端连接，没有时跳过回查。 */
  hasSubscribers() {
    return this.channels.size > 0;
  }

  isUserConnected(userId: string) {
    return this.userConnections.has(userId);
  }

  /** 让该用户在本实例上的连接订阅房间（不下发帧），用于唤醒默认不订阅的已结束任务房。 */
  wakeRoom(userId: string, roomId: string) {
    this.wakers.get(userId)?.forEach((wake) => wake(roomId));
  }

  onWake(userId: string, wake: (roomId: string) => void) {
    const listeners = this.wakers.get(userId) ?? new Set();
    listeners.add(wake);
    this.wakers.set(userId, listeners);
    return () => {
      listeners.delete(wake);
      if (listeners.size === 0) this.wakers.delete(userId);
    };
  }

  // 在线状态由数据库跨实例汇总后经通知下发，这里只负责本实例内扇出。
  publishPresence(rooms: ReadonlyArray<{ roomId: string }>, frame: PresenceFrame) {
    const audience = new Set<Listener>();
    for (const { roomId } of rooms) {
      this.channels.get("room:" + roomId)?.forEach((listener) => audience.add(listener));
    }
    for (const listener of audience) listener(frame);
  }

  connectUser(userId: string, publish: (status: "online" | "offline") => void) {
    const count = this.userConnections.get(userId) ?? 0;
    this.userConnections.set(userId, count + 1);
    if (count === 0) publish("online");
    return () => {
      const remaining = this.userConnections.get(userId)! - 1;
      if (remaining === 0) {
        this.userConnections.delete(userId);
        publish("offline");
      } else {
        this.userConnections.set(userId, remaining);
      }
    };
  }
}
