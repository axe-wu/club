import {
  HUB_FEATURE_ROOM_FOCUS,
  HUB_FOCUSED_ROOMS_MAX,
  type HubClientFrame,
  type HubRoom,
  type HubRoomMember,
  type HubRoomPrefs,
  type HubServerFrame,
} from "@t3tools/contracts";

// 协议 3 起省略已追平的已结束任务房，旧 Hub 会把省略的房间当新房间重发，结果仍正确。
// 协议 4 起 Hub 不再下发他人在任务房的继承成员行，由 withInheritedTaskMembers 补全。
// 协议 5 起 Hub 对本连接发送的消息启用 ownSends 去重。
export const CLUB_HUB_SYNC_PROTOCOL_VERSION = 5;

/** 连接稳定存活达到该时长后再断开，才将重连退避重置为初始值，避免“连上即断”退化成高频重连风暴。 */
export const CLUB_HUB_STABLE_CONNECTION_MS = 5_000;

const HUB_ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** 单个流式运行在客户端内存里保留的最大字符数（保留尾部）；网页与移动端共用。 */
export const CLUB_STREAM_TEXT_MAX_CHARS = 128_000;

export interface ClubHubAgentStream {
  readonly roomId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly text: string;
  readonly status?: string;
  readonly updatedSeq?: number;
}

let nextStreamUpdateSeq = 0;

export interface ClubHubStreamDeltaInput {
  readonly roomId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly delta: string;
  readonly done?: boolean | undefined;
  readonly status?: string | undefined;
  readonly snapshot?: boolean | undefined;
}

function capStreamTextTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // 不从 UTF-16 代理对中间截断。
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

/**
 * 将单条 `stream.delta` 合并到按房间组织的活跃流式映射中；网页与移动端共用。
 * - `done: true` 时移除该 run 并告知同一 Agent 在房间内是否还有其他活跃流。
 * - `snapshot: true` 时用服务端补发的整段正文替换本地累积，同时保留尾部上限与代理对安全。
 */
export function applyClubHubStreamDelta(
  streamsByRoom: Map<string, Map<string, ClubHubAgentStream>>,
  event: ClubHubStreamDeltaInput,
  maxChars = CLUB_STREAM_TEXT_MAX_CHARS,
):
  | { readonly kind: "done"; readonly deleted: boolean; readonly agentStillStreaming: boolean }
  | { readonly kind: "updated"; readonly isNew: boolean; readonly statusChanged: boolean } {
  const roomStreams = streamsByRoom.get(event.roomId);
  if (event.done === true) {
    const deleted = roomStreams?.delete(event.runId) ?? false;
    let agentStillStreaming = false;
    if (roomStreams) {
      for (const active of roomStreams.values()) {
        if (active.agentId === event.agentId) {
          agentStillStreaming = true;
          break;
        }
      }
    }
    return { kind: "done", deleted, agentStillStreaming };
  }
  const targetRoom = roomStreams ?? new Map<string, ClubHubAgentStream>();
  const previous = targetRoom.get(event.runId);
  const combinedText = event.snapshot === true ? event.delta : (previous?.text ?? "") + event.delta;
  const nextStatus =
    event.status !== undefined
      ? event.status
      : previous?.status !== undefined
        ? previous.status
        : undefined;
  targetRoom.set(event.runId, {
    roomId: event.roomId,
    runId: event.runId,
    agentId: event.agentId,
    text: capStreamTextTail(combinedText, maxChars),
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
    updatedSeq: ++nextStreamUpdateSeq,
  });
  if (!roomStreams) streamsByRoom.set(event.roomId, targetRoom);
  return {
    kind: "updated",
    isNew: previous === undefined,
    statusChanged: event.status !== undefined && event.status !== previous?.status,
  };
}

/**
 * Agent 正式消息落地时清除该 Agent 的常规流式条目；
 * `bg_` 后台等待态由桥接层通过 `done: true` 显式收口，避免阶段消息提前清掉等待提示。
 */
export function clearClubHubAgentStreamsOnMessage(
  streamsByRoom: Map<string, Map<string, ClubHubAgentStream>>,
  roomId: string,
  agentId: string,
): boolean {
  const roomStreams = streamsByRoom.get(roomId);
  if (!roomStreams) return false;
  let removed = false;
  for (const [runId, active] of roomStreams) {
    if (active.agentId === agentId && !runId.startsWith("bg_")) {
      roomStreams.delete(runId);
      removed = true;
    }
  }
  return removed;
}

/**
 * 同一房间内同一 Agent 若在竞态下短暂并存多条活跃流（如常规流与 `bg_` 后台流重叠），
 * 每位 Agent 仅展示一条主状态流：有正文的流优先于纯状态占位流，同类时按最近更新取最新一条，避免旧常规流遮挡新审批状态。
 */
export function selectClubHubDisplayStreams<
  T extends Pick<ClubHubAgentStream, "agentId"> & {
    readonly text?: string | undefined;
    readonly updatedSeq?: number | undefined;
  },
>(streams: ReadonlyArray<T>): readonly T[] {
  if (streams.length <= 1) return streams;
  const seen = new Set<string>();
  let hasDuplicate = false;
  for (const stream of streams) {
    if (seen.has(stream.agentId)) {
      hasDuplicate = true;
      break;
    }
    seen.add(stream.agentId);
  }
  if (!hasDuplicate) return streams;

  const winners = new Map<string, T>();
  const rank = (stream: T) => (stream.text !== undefined && stream.text.trim().length > 0 ? 1 : 0);
  for (const stream of streams) {
    const current = winners.get(stream.agentId);
    if (!current) {
      winners.set(stream.agentId, stream);
      continue;
    }
    const streamRank = rank(stream);
    const currentRank = rank(current);
    const newerOnTie =
      streamRank === currentRank &&
      (stream.updatedSeq === undefined ||
        current.updatedSeq === undefined ||
        stream.updatedSeq >= current.updatedSeq);
    if (streamRank > currentRank || newerOnTie) {
      winners.set(stream.agentId, stream);
    }
  }
  return [...winners.values()];
}

/** 比较并生成新的活跃流式房间集合；无变化时返回 null 以保持订阅引用稳定。 */
export function syncClubHubActiveStreamRoomIds(
  current: ReadonlySet<string>,
  streamsByRoom: ReadonlyMap<string, unknown>,
  empty: ReadonlySet<string>,
): ReadonlySet<string> | null {
  let changed = current.size !== streamsByRoom.size;
  if (!changed) {
    for (const roomId of streamsByRoom.keys()) {
      if (!current.has(roomId)) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return null;
  return streamsByRoom.size === 0 ? empty : new Set(streamsByRoom.keys());
}

/**
 * 构造 sync.hello 的房间游标：已结束且本地已追平的任务房省略不报。
 * 大群累积成千上万个任务房后，全量游标会超出 Hub 的帧上限并拖慢每次重连。
 * 返回被省略的房间，收到增量后若其中有房间 lastSeq 超过本地进度，应带上游标再同步一次。
 */
export function buildClubHubRoomCursors(
  rooms: Iterable<HubRoom>,
  localTip: (room: HubRoom) => number,
): { readonly cursors: Record<string, number | null>; readonly omitted: ReadonlySet<string> } {
  const cursors: Record<string, number | null> = {};
  const omitted = new Set<string>();
  for (const room of rooms) {
    const tip = localTip(room);
    if (room.kind === "task" && room.taskStatus !== "open" && tip >= room.lastSeq) {
      omitted.add(room.id);
      continue;
    }
    cursors[room.id] = tip > 0 ? tip : null;
  }
  return { cursors, omitted };
}

/** Hub sends metadata only for omitted rooms; ask again with the local tip when one advanced. */
export function clubHubDeltaNeedsFollowUp(
  frame: Pick<Extract<HubServerFrame, { type: "sync.delta" }>, "hasMore" | "rooms">,
  omittedCursors: ReadonlySet<string>,
  localTip: (roomId: string) => number,
): boolean {
  return (
    frame.hasMore ||
    frame.rooms.some((room) => omittedCursors.has(room.id) && localTip(room.id) < room.lastSeq)
  );
}

/** Preferences in a sync delta are a full replacement, including an empty list. */
export function applyClubHubRoomPrefsSnapshot(
  stored: Map<string, HubRoomPrefs>,
  snapshot: readonly HubRoomPrefs[] | undefined,
  touched: Set<string>,
): void {
  if (!snapshot) return;
  const nextById = new Map<string, HubRoomPrefs>();
  for (const prefs of snapshot) nextById.set(prefs.roomId, prefs);
  for (const roomId of stored.keys()) {
    if (!nextById.has(roomId)) {
      stored.delete(roomId);
      touched.add(roomId);
    }
  }
  for (const [roomId, prefs] of nextById) {
    const prev = stored.get(roomId);
    if (prev && prev.muted === prefs.muted && prev.hidden === prefs.hidden) {
      stored.set(roomId, prefs);
      continue;
    }
    stored.set(roomId, prefs);
    touched.add(roomId);
  }
}

/** 在指数退避基础上取 [delay/2, delay) 的随机值，避免实例重启后所有客户端同一时刻重连。 */
export function jitterClubHubReconnectDelay(delayMs: number, random: () => number = Math.random) {
  return Math.round(delayMs / 2 + random() * (delayMs / 2));
}

/**
 * 任务房成员 = 父群用户成员 + 任务直属成员。补上同步里省略的继承成员；
 * 他人的已读进度客户端不使用，补出的行记为 0。
 */
function inheritsTask(room: HubRoom, parent: HubRoomMember) {
  return (
    parent.actorKind === "user" &&
    (!parent.visibleFromSeq ||
      (room.createdAt >= parent.joinedAt &&
        (room.sourceSeq == null || room.sourceSeq >= parent.visibleFromSeq)))
  );
}

export function withInheritedTaskMembers(
  room: HubRoom,
  members: ReadonlyArray<HubRoomMember>,
  parentMembers: Iterable<HubRoomMember> | undefined,
): ReadonlyArray<HubRoomMember> {
  if (room.kind !== "task" || !parentMembers) return members;
  const present = new Set(members.map((member) => `${member.actorKind}:${member.actorId}`));
  const inherited: HubRoomMember[] = [];
  for (const parent of parentMembers) {
    if (!inheritsTask(room, parent) || present.has(`user:${parent.actorId}`)) continue;
    inherited.push({
      roomId: room.id,
      actorKind: "user",
      actorId: parent.actorId,
      lastReadSeq: 0,
      joinedAt: room.createdAt > parent.joinedAt ? room.createdAt : parent.joinedAt,
    });
  }
  return inherited.length === 0 ? members : [...members, ...inherited];
}

function taskPreviewPriority(room: HubRoom, member: HubRoomMember): number {
  if (member.actorKind === "user" && member.actorId === room.ownerUserId) return 0;
  if (member.actorKind === "agent" && member.actorId === room.assigneeAgentId) return 1;
  if (member.actorKind === "agent") return 2;
  return 3;
}

/** 房间列表只需成员数和前几位头像，按需补全继承成员，不为每个任务房展开整份父群成员。 */
export function summarizeRoomMembers(
  room: HubRoom,
  own: ReadonlyArray<HubRoomMember>,
  parentMembers: Iterable<HubRoomMember> | undefined,
  previewLimit: number,
): { readonly count: number; readonly preview: ReadonlyArray<HubRoomMember> } {
  if (room.kind !== "task") {
    return { count: own.length, preview: own.slice(0, previewLimit) };
  }
  const present = new Set(own.map((member) => `${member.actorKind}:${member.actorId}`));
  const combined: HubRoomMember[] = [...own];
  let count = own.length;
  if (parentMembers) {
    for (const parent of parentMembers) {
      if (!inheritsTask(room, parent) || present.has(`user:${parent.actorId}`)) continue;
      count += 1;
      // 只需要保留任务发起人以及填满预览槽位的继承用户，避免大群全量复制。
      if (parent.actorId === room.ownerUserId || combined.length < previewLimit + 1) {
        combined.push({ ...parent, roomId: room.id, lastReadSeq: 0 });
      }
    }
  }
  combined.sort(
    (left, right) => taskPreviewPriority(room, left) - taskPreviewPriority(room, right),
  );
  return { count, preview: combined.slice(0, previewLimit) };
}

type RoomFocusFrame = Extract<HubClientFrame, { type: "room.focus" }>;

/**
 * 向 Hub 报告查看中的房间。只有 Hub 在 sync.delta 中声明 roomFocus 后才发（旧版 Hub 不认识该帧会断开同步），
 * 首次同步后立即报告一次表明本连接按查看状态接收流式正文；之后集合变化才重发。
 * send 返回 false 表示连接不可写，下次变化或同步时重试。
 */
export function makeClubHubRoomFocus(send: (frame: RoomFocusFrame) => boolean) {
  let roomIds: ReadonlyArray<string> = [];
  let supported = false;
  let sentKey: string | undefined;
  const flush = () => {
    if (!supported) return;
    const key = roomIds.join("\n");
    if (key === sentKey) return;
    if (send({ type: "room.focus", roomIds: [...roomIds] })) sentKey = key;
  };
  return {
    setRooms(next: Iterable<string>) {
      roomIds = [...new Set(next)]
        .filter((roomId) => HUB_ROOM_ID_PATTERN.test(roomId))
        .sort()
        .slice(0, HUB_FOCUSED_ROOMS_MAX);
      flush();
    },
    syncReceived(frame: { readonly hubFeatures?: ReadonlyArray<string> | undefined }) {
      supported = frame.hubFeatures?.includes(HUB_FEATURE_ROOM_FOCUS) ?? false;
      flush();
    },
    /** 连接断开：新连接在 Hub 声明支持后重新报告。 */
    reset() {
      supported = false;
      sentKey = undefined;
    },
  };
}
