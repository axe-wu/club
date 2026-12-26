import type {
  HubAgentApproval,
  HubLocalMessage,
  HubMessage,
  HubMessageReaction,
  HubToggleReactionResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

// Hub 消息在客户端内存里的合并规则、快捷表情与已读上报合并，网页、桌面渲染层与手机共用。

export const CLUB_QUICK_REACTIONS = ["👀", "👌", "👍", "✅", "🎉", "🙏"] as const;

/** 已提交消息按 seq 升序，未提交（待发、失败）排在末尾，按创建时间与 ID 稳定排序。 */
function compareClubHubLocalMessages(a: HubLocalMessage, b: HubLocalMessage): number {
  if (a.seq !== null && b.seq !== null) return a.seq - b.seq;
  if (a.seq !== null) return -1;
  if (b.seq !== null) return 1;
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function clientMsgKey(message: HubLocalMessage): string | null {
  return message.clientMsgId === null
    ? null
    : `${message.senderKind}:${message.senderId}:${message.clientMsgId}`;
}

function sameMessage(item: HubLocalMessage, incoming: HubLocalMessage, incomingKey: string | null) {
  return (
    item.id === incoming.id ||
    (incomingKey !== null && clientMsgKey(item) === incomingKey) ||
    (incoming.seq !== null && item.seq === incoming.seq)
  );
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!jsonEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  // 值为 undefined 的键等同于缺省，避免 `{ error: undefined }` 与无该键被判为不同。
  let leftCount = 0;
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key) || left[key] === undefined) continue;
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(right, key) || !jsonEqual(left[key], right[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in right) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || right[key] === undefined) continue;
    rightCount += 1;
  }
  return leftCount === rightCount;
}

/** 两条本地消息内容完全一致（忽略键顺序与值为 undefined 的键）。 */
export function clubHubLocalMessagesEqual(a: HubLocalMessage, b: HubLocalMessage): boolean {
  return a === b || jsonEqual(a, b);
}

/** 合并时是否保留已有消息：已提交的不被待发/失败覆盖，内容一致的不重复替换。 */
function keepExisting(item: HubLocalMessage, incoming: HubLocalMessage): boolean {
  if (item.state === "committed" && incoming.state !== "committed") return true;
  return clubHubLocalMessagesEqual(item, incoming);
}

/**
 * 合并一条消息：按 ID、同一发送者的 clientMsgId 或 seq 认定为同一条。
 * 已提交消息不会被待发/失败版本覆盖；与已有消息完全一致时返回原数组（引用不变），
 * 调用方据此跳过重复通知（例如发送方先收到 msg.ack、再收到同一条 msg.new）。
 */
export function mergeClubHubMessage(
  existing: readonly HubLocalMessage[],
  incoming: HubLocalMessage,
): readonly HubLocalMessage[] {
  const last = existing.at(-1);
  // 常见实时追加：已提交消息 seq 严格递增、无 clientMsgId，直接追加免排序。
  if (
    last !== undefined &&
    last.seq !== null &&
    incoming.seq !== null &&
    incoming.seq > last.seq &&
    incoming.clientMsgId === null
  ) {
    return [...existing, incoming];
  }
  const incomingKey = clientMsgKey(incoming);
  const index = existing.findIndex((item) => sameMessage(item, incoming, incomingKey));
  if (index === -1) {
    if (last !== undefined && last.seq !== null && incoming.seq !== null && incoming.seq > last.seq)
      return [...existing, incoming];
    return [...existing, incoming].sort(compareClubHubLocalMessages);
  }
  if (keepExisting(existing[index]!, incoming)) return existing;
  const next = existing.slice();
  next[index] = incoming;
  return next.sort(compareClubHubLocalMessages);
}

/** 批量合并（同步补齐、翻页），规则同 mergeClubHubMessage；无任何变化时返回原数组。 */
export function mergeClubHubMessages(
  existing: readonly HubLocalMessage[],
  incomingList: readonly HubLocalMessage[],
): readonly HubLocalMessage[] {
  if (incomingList.length === 0) return existing;
  if (incomingList.length === 1) return mergeClubHubMessage(existing, incomingList[0]!);
  const next = existing.slice();
  const byId = new Map<string, number>();
  const byKey = new Map<string, number>();
  const bySeq = new Map<number, number>();
  const index = (item: HubLocalMessage, position: number) => {
    byId.set(item.id, position);
    const key = clientMsgKey(item);
    if (key !== null) byKey.set(key, position);
    if (item.seq !== null) bySeq.set(item.seq, position);
  };
  for (let position = 0; position < next.length; position += 1) index(next[position]!, position);
  let changed = false;
  for (const incoming of incomingList) {
    const key = clientMsgKey(incoming);
    const position =
      byId.get(incoming.id) ??
      (key !== null ? byKey.get(key) : undefined) ??
      (incoming.seq !== null ? bySeq.get(incoming.seq) : undefined);
    if (position === undefined) {
      next.push(incoming);
      index(incoming, next.length - 1);
      changed = true;
      continue;
    }
    if (keepExisting(next[position]!, incoming)) continue;
    next[position] = incoming;
    index(incoming, position);
    changed = true;
  }
  return changed ? next.sort(compareClubHubLocalMessages) : existing;
}

/**
 * 房间已读上报合并：进度不前进不发；每个房间最多一帧在途，在途期间只记最新进度，
 * 收到回执后若仍有更新的进度再补发一帧（最新者胜）。待确认进度在回执追平前保留，用于本地未读计算。
 */
export interface ClubHubReadCoalescer {
  /** 记录想要上报的进度；不超过已确认、待发或在途进度时返回 false。 */
  readonly request: (roomId: string, seq: number, confirmedSeq?: number) => boolean;
  /** 该房间无在途帧且有待发进度时返回要发送的 seq 并标为在途，否则返回 null。 */
  readonly take: (roomId: string) => number | null;
  /** 依次取出所有可发送的房间进度（重连同步完成后补发）。 */
  readonly takeAll: () => ReadonlyArray<readonly [roomId: string, seq: number]>;
  /** 收到回执：清除在途；回执追平待发进度时一并清除。返回是否仍有待发进度。 */
  readonly ack: (roomId: string, ackedSeq: number) => boolean;
  /** 服务端已确认的进度（例如同步下发的本人成员行）追平待发进度时清除待发。 */
  readonly confirm: (roomId: string, confirmedSeq: number) => void;
  readonly pending: (roomId: string) => number | undefined;
  /** 所有尚未被确认的房间进度。 */
  readonly pendingEntries: () => ReadonlyArray<readonly [roomId: string, seq: number]>;
  readonly isInFlight: (roomId: string) => boolean;
  /** 放弃该房间的待发与在途（上报失败或离开房间）。 */
  readonly forget: (roomId: string) => void;
  /** 连接断开：在途帧作废，待发进度保留到下次连接补发。 */
  readonly resetInFlight: () => void;
  readonly clear: () => void;
}

export function createClubHubReadCoalescer(): ClubHubReadCoalescer {
  const pending = new Map<string, number>();
  const inFlight = new Map<string, number>();
  const take = (roomId: string): number | null => {
    if (inFlight.has(roomId)) return null;
    const seq = pending.get(roomId);
    if (seq === undefined || seq <= 0) return null;
    inFlight.set(roomId, seq);
    return seq;
  };
  return {
    request(roomId, seq, confirmedSeq = 0) {
      const current = Math.max(confirmedSeq, pending.get(roomId) ?? 0, inFlight.get(roomId) ?? 0);
      if (seq <= current) return false;
      pending.set(roomId, seq);
      return true;
    },
    take,
    takeAll() {
      const sent: Array<readonly [string, number]> = [];
      for (const roomId of pending.keys()) {
        const seq = take(roomId);
        if (seq !== null) sent.push([roomId, seq]);
      }
      return sent;
    },
    ack(roomId, ackedSeq) {
      inFlight.delete(roomId);
      const seq = pending.get(roomId);
      if (seq === undefined) return false;
      if (ackedSeq >= seq) {
        pending.delete(roomId);
        return false;
      }
      return true;
    },
    confirm(roomId, confirmedSeq) {
      const seq = pending.get(roomId);
      if (seq !== undefined && confirmedSeq >= seq) pending.delete(roomId);
    },
    pending: (roomId) => pending.get(roomId),
    pendingEntries: () => [...pending],
    isInFlight: (roomId) => inFlight.has(roomId),
    forget(roomId) {
      pending.delete(roomId);
      inFlight.delete(roomId);
    },
    resetInFlight() {
      inFlight.clear();
    },
    clear() {
      pending.clear();
      inFlight.clear();
    },
  };
}

/** 提取 Hub 消息正文纯文本（兼容 string、带 text 字段的对象与其他 JSON 载荷）。 */
export function clubHubMessageText(body: HubMessage["body"]): string {
  if (typeof body === "string") return body;
  if (
    body !== null &&
    typeof body === "object" &&
    "text" in body &&
    typeof body.text === "string"
  ) {
    return body.text;
  }
  return JSON.stringify(body);
}

function clubHubReactionKey(reaction: {
  readonly messageSeq: number;
  readonly actorKind: string;
  readonly actorId: string;
  readonly emoji: string;
}): string {
  return `${reaction.messageSeq}:${reaction.actorKind}:${reaction.actorId}:${reaction.emoji}`;
}

export function mergeClubHubReaction(
  existing: readonly HubMessageReaction[],
  incoming: HubToggleReactionResult,
  nowIso: () => string = () => DateTime.formatIso(DateTime.nowUnsafe()),
): readonly HubMessageReaction[] {
  const matches = (item: HubMessageReaction) =>
    item.messageSeq === incoming.messageSeq &&
    item.actorKind === incoming.actorKind &&
    item.actorId === incoming.actorId &&
    item.emoji === incoming.emoji;
  if (!incoming.active) {
    return existing.some(matches) ? existing.filter((item) => !matches(item)) : [...existing];
  }
  const nextItem: HubMessageReaction = {
    roomId: incoming.roomId,
    messageSeq: incoming.messageSeq,
    actorKind: incoming.actorKind,
    actorId: incoming.actorId,
    emoji: incoming.emoji,
    createdAt: incoming.createdAt ?? nowIso(),
  };
  const index = existing.findIndex(matches);
  if (index === -1) return [...existing, nextItem];
  const current = existing[index]!;
  if (
    current.roomId === nextItem.roomId &&
    current.messageSeq === nextItem.messageSeq &&
    current.actorKind === nextItem.actorKind &&
    current.actorId === nextItem.actorId &&
    current.emoji === nextItem.emoji &&
    current.createdAt === nextItem.createdAt
  ) {
    return existing;
  }
  return existing.map((item, position) => (position === index ? nextItem : item));
}

export function mergeClubHubReactionsBatch(
  existing: readonly HubMessageReaction[],
  incomingBatch: readonly HubMessageReaction[],
): readonly HubMessageReaction[] {
  if (incomingBatch.length === 0) return existing;
  const byKey = new Map<string, HubMessageReaction>();
  for (const item of existing) byKey.set(clubHubReactionKey(item), item);
  for (const item of incomingBatch) byKey.set(clubHubReactionKey(item), item);
  return [...byKey.values()];
}

function compareClubHubApprovals(a: HubAgentApproval, b: HubAgentApproval): number {
  return (
    a.requestSeq - b.requestSeq ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

export function mergeClubHubApproval(
  existing: readonly HubAgentApproval[],
  incoming: HubAgentApproval,
): HubAgentApproval[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  const next =
    index === -1
      ? [...existing, incoming]
      : existing.map((item, position) => (position === index ? incoming : item));
  return next.sort(compareClubHubApprovals);
}

export function mergeClubHubApprovalsBatch(
  existing: readonly HubAgentApproval[],
  incomingBatch: readonly HubAgentApproval[],
): HubAgentApproval[] {
  if (incomingBatch.length === 0) return [...existing];
  const byId = new Map<string, HubAgentApproval>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incomingBatch) byId.set(item.id, item);
  return [...byId.values()].sort(compareClubHubApprovals);
}
