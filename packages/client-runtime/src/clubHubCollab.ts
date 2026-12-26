import type {
  HubAgentApproval,
  HubLocalMessage,
  HubLocalRoomSummary,
  HubMessageReaction,
  HubRoom,
  HubRoomSnapshot,
  HubTaskRecap,
} from "@t3tools/contracts";

/** 群聊协作的纯逻辑（权限、@ 识别、表情/审批/任务归组、任务回告卡），桌面端与移动端共用。 */

export interface HubTaskPermissions {
  /** 在任务房内发言、追问或 @ Agent。 */
  readonly compose: boolean;
  /** 验收完成（done）。 */
  readonly accept: boolean;
  /** 废弃（closed）。 */
  readonly close: boolean;
  /** 重新打开（open）。 */
  readonly reopen: boolean;
}

const READ_ONLY_TASK: HubTaskPermissions = {
  compose: false,
  accept: false,
  close: false,
  reopen: false,
};

/**
 * 提取在当前群任务房持有有效未撤回 `thread` 级协办授权的活跃 Agent 的 Owner 列表，
 * 与 Hub `isTaskCollaboratorOwner` 保持严格一致（`once` 或已撤权不授予发言权）。
 */
export function activeTaskCollaboratorOwnerUserIds(
  roomId: string,
  members: HubRoomSnapshot["members"],
  approvals: ReadonlyArray<
    Pick<
      HubAgentApproval,
      "taskRoomId" | "agentId" | "ownerUserId" | "status" | "scope" | "revokedAt"
    >
  >,
): readonly string[] {
  const activeAgentIds = new Set<string>();
  for (const member of members) {
    if (member.actorKind === "agent" && !isRemovedHubAgentMember(member)) {
      activeAgentIds.add(member.actorId);
    }
  }
  const owners = new Set<string>();
  for (const approval of approvals) {
    if (
      approval.taskRoomId === roomId &&
      approval.status === "approved" &&
      approval.scope === "thread" &&
      approval.revokedAt === null &&
      activeAgentIds.has(approval.agentId)
    ) {
      owners.add(approval.ownerUserId);
    }
  }
  return [...owners];
}

/** 群任务处于无主待接管状态：进行中且当前无负责 Agent。 */
export function isClubHubTaskUnassigned(
  room: Pick<HubRoom, "kind" | "taskStatus" | "assigneeAgentId"> | null | undefined,
): boolean {
  return (
    room != null &&
    room.kind === "task" &&
    room.taskStatus === "open" &&
    room.assigneeAgentId === null
  );
}

export interface ClubHubOfflineQueueNotice {
  readonly agentNames: readonly string[];
  /** true 表示已有最新消息正在排队等待该离线 Agent 处理；false 表示提前提示新消息将排队。 */
  readonly queued: boolean;
}

/**
 * 复用现有 Agent 在线状态，识别群聊/群任务中目标 Agent 所在主机离线且消息排队的情况：
 * - 群任务房：进行中且负责 Agent 未删除但 status === "offline"；若最新一条有效消息是用户发出且该 Agent 尚未回复，标记 queued = true。
 * - 群聊房：最新一条用户消息 @ 了未删除的离线 Agent 且该 Agent 尚未在之后回复（queued = true），或输入框当前已选中离线 Agent（queued = false）。
 */
export function resolveClubHubOfflineQueueNotice(input: {
  readonly room: Pick<HubRoom, "kind" | "taskStatus" | "assigneeAgentId"> | null;
  readonly members: HubRoomSnapshot["members"];
  readonly messages: ReadonlyArray<
    Pick<HubLocalMessage, "seq" | "senderKind" | "senderId" | "mentions" | "state">
  >;
  readonly approvals?: ReadonlyArray<Pick<HubAgentApproval, "requestSeq" | "agentId" | "status">>;
  readonly hasActiveStreams?: boolean;
  readonly draftMentionAgentIds?: ReadonlyArray<string>;
}): ClubHubOfflineQueueNotice | null {
  const {
    room,
    members,
    messages,
    approvals = [],
    hasActiveStreams = false,
    draftMentionAgentIds = [],
  } = input;
  if (!room || (room.kind !== "group" && room.kind !== "task")) return null;
  if (room.kind === "task" && room.taskStatus !== "open") return null;

  const offlineAgentsById = new Map<string, string>();
  for (const member of members) {
    if (
      member.actorKind !== "agent" ||
      !member.actor ||
      !("status" in member.actor) ||
      isRemovedHubAgentMember(member)
    ) {
      continue;
    }
    if (member.actor.status === "offline") {
      offlineAgentsById.set(member.actorId, member.actor.name);
    }
  }
  if (offlineAgentsById.size === 0) return null;

  // 找最近一条未失败的用户消息，检查其后目标 Agent 是否已回复或对应审批已被拒。
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i]!;
    if (candidate.state !== "failed" && candidate.senderKind === "user") {
      lastUserIndex = i;
      break;
    }
  }
  const repliedAgentIdsAfterLastUser = new Set<string>();
  if (lastUserIndex >= 0) {
    for (let i = lastUserIndex + 1; i < messages.length; i += 1) {
      const candidate = messages[i]!;
      if (candidate.state !== "failed" && candidate.senderKind === "agent") {
        repliedAgentIdsAfterLastUser.add(candidate.senderId);
      }
    }
  }
  const lastUserMessage = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
  const rejectedAgentIdsForLastUser = new Set<string>();
  if (lastUserMessage?.seq != null) {
    for (const approval of approvals) {
      if (approval.requestSeq === lastUserMessage.seq && approval.status === "rejected") {
        rejectedAgentIdsForLastUser.add(approval.agentId);
      }
    }
  }

  if (room.kind === "task") {
    const names: string[] = [];
    const seen = new Set<string>();
    const pushIfOffline = (agentId: string) => {
      const name = offlineAgentsById.get(agentId);
      if (name && !seen.has(agentId)) {
        seen.add(agentId);
        names.push(name);
      }
    };
    let queued = false;
    if (lastUserMessage && !hasActiveStreams) {
      const mentionedAgents = lastUserMessage.mentions
        .filter(({ actorKind }) => actorKind === "agent")
        .map(({ actorId }) => actorId);
      const targets =
        mentionedAgents.length > 0
          ? mentionedAgents
          : room.assigneeAgentId !== null
            ? [room.assigneeAgentId]
            : [];
      for (const targetId of targets) {
        if (
          offlineAgentsById.has(targetId) &&
          !repliedAgentIdsAfterLastUser.has(targetId) &&
          !rejectedAgentIdsForLastUser.has(targetId)
        ) {
          pushIfOffline(targetId);
          queued = true;
        }
      }
    }
    if (!queued && room.assigneeAgentId !== null) {
      pushIfOffline(room.assigneeAgentId);
    }
    for (const draftId of draftMentionAgentIds) {
      pushIfOffline(draftId);
    }
    return names.length > 0 ? { agentNames: names, queued } : null;
  }

  // 群聊房：先看最近一条用户消息是否 @ 了离线 Agent 且未收到其回复或被拒；否则看输入框是否选中了离线 Agent。
  const queuedNames: string[] = [];
  const seenQueued = new Set<string>();
  if (lastUserMessage && !hasActiveStreams) {
    for (const mention of lastUserMessage.mentions) {
      if (mention.actorKind !== "agent") continue;
      const name = offlineAgentsById.get(mention.actorId);
      if (
        name &&
        !repliedAgentIdsAfterLastUser.has(mention.actorId) &&
        !rejectedAgentIdsForLastUser.has(mention.actorId) &&
        !seenQueued.has(mention.actorId)
      ) {
        seenQueued.add(mention.actorId);
        queuedNames.push(name);
      }
    }
  }
  if (queuedNames.length > 0) {
    return { agentNames: queuedNames, queued: true };
  }

  const draftNames: string[] = [];
  const seenDraft = new Set<string>();
  for (const draftId of draftMentionAgentIds) {
    const name = offlineAgentsById.get(draftId);
    if (name && !seenDraft.has(draftId)) {
      seenDraft.add(draftId);
      draftNames.push(name);
    }
  }
  return draftNames.length > 0 ? { agentNames: draftNames, queued: false } : null;
}

/**
 * 任务房权限，与 Hub store.ts（isTaskParty / isTaskCollaboratorOwner / setTaskStatus）同一规则：
 * - 发起方（任务 Owner）与负责 Agent 的 Owner 拥有完整管理权（发言、验收、废弃、重开）；无主任务尚无负责 Agent 与最终结果，不可直接验收完成（accept = false）。
 * - 非租赁、进行中的任务房内，已获批进入协办（未撤回 thread 授权）的 Agent 的 Owner 自动获得任务内协同发言权，但无验收/废弃/重开权限。
 * - 其他群成员只读；非任务房不受限。
 */
export function hubTaskPermissions(
  room: Pick<HubRoom, "kind" | "ownerUserId" | "assigneeAgentId" | "taskStatus"> | null,
  assigneeOwnerUserId: string | null | undefined,
  currentUserId: string | null,
  collaboratorOwnerUserIds?: ReadonlyArray<string> | null,
): HubTaskPermissions {
  if (room === null || room.kind !== "task") {
    return { compose: true, accept: false, close: false, reopen: false };
  }
  if (currentUserId === null) return READ_ONLY_TASK;
  const open = room.taskStatus === "open";
  const party =
    room.ownerUserId === currentUserId ||
    (room.assigneeAgentId !== null && assigneeOwnerUserId === currentUserId);
  if (party) {
    return {
      compose: true,
      accept: open && room.assigneeAgentId !== null,
      close: open,
      reopen: !open,
    };
  }
  if (open && collaboratorOwnerUserIds?.includes(currentUserId) === true) {
    return { compose: true, accept: false, close: false, reopen: false };
  }
  return READ_ONLY_TASK;
}

export interface HubMentionQuery {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

/** 光标前的 @ 片段：@ 需位于开头、空白或标点之后，支持全角 ＠。 */
export function activeHubMentionQuery(text: string, cursor: number): HubMentionQuery | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const match = /(?:^|[\s\p{P}])[@＠]([^\s@＠]{0,32})$/u.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  return { start: safeCursor - query.length - 1, end: safeCursor, query };
}

/** 用选中的成员名替换光标处的 @ 片段，返回新文本与插入后的光标位置。 */
export function replaceHubMentionQuery(
  text: string,
  token: HubMentionQuery,
  name: string,
): { readonly text: string; readonly cursor: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const inserted = `@${name} `;
  const rest = after.startsWith(" ") ? after.slice(1) : after;
  return { text: `${before}${inserted}${rest}`, cursor: before.length + inserted.length };
}

export interface OwnGroupAgent {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly online: boolean;
}

/** Owner 已删除的 Agent（不是离线）：仍是历史成员，但不出现在 @ 候选与成员列表。 */
export function isRemovedHubAgentMember(member: {
  readonly actorKind: string;
  readonly actor?: unknown;
}): boolean {
  const actor = member.actor;
  return (
    member.actorKind === "agent" &&
    typeof actor === "object" &&
    actor !== null &&
    "removedAt" in actor &&
    Boolean(actor.removedAt)
  );
}

/**
 * 接口回包可能比已经收到的实时更新旧（比如请求途中任务被对方结束）：保留更新时间较新的房间，
 * 消息游标取两者较大值。Hub 每次改房间都会让 updated_at 严格递增。
 */
export function preferNewerHubRoom(existing: HubRoom | undefined, incoming: HubRoom): HubRoom {
  if (!existing) return incoming;
  const newer =
    Date.parse(existing.updatedAt) > Date.parse(incoming.updatedAt) ? existing : incoming;
  const lastSeq = Math.max(existing.lastSeq, incoming.lastSeq);
  return newer.lastSeq === lastSeq ? newer : { ...newer, lastSeq };
}

export function listOwnGroupAgents(
  members: HubRoomSnapshot["members"],
  currentUserId: string | null,
): readonly OwnGroupAgent[] {
  if (!currentUserId) return [];
  return members.flatMap((member) => {
    if (
      member.actorKind !== "agent" ||
      !member.actor ||
      !("ownerUserId" in member.actor) ||
      isRemovedHubAgentMember(member)
    ) {
      return [];
    }
    if (member.actor.ownerUserId !== currentUserId) return [];
    return [
      {
        id: member.actor.id,
        name: member.actor.name,
        avatarUrl: member.actor.avatarUrl,
        online: member.actor.status === "online",
      },
    ];
  });
}

export interface ReactionActorInfo {
  readonly actorKind: "user" | "agent";
  readonly actorId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
}

export interface GroupedMessageReaction {
  readonly emoji: string;
  readonly count: number;
  readonly reactedByMe: boolean;
  readonly actorNames: ReadonlyArray<string>;
  readonly actors: ReadonlyArray<ReactionActorInfo>;
}

export function groupReactionsByMessage(
  reactions: ReadonlyArray<HubMessageReaction>,
  currentUserId: string | null,
  resolveActor: (
    actorKind: "user" | "agent",
    actorId: string,
  ) => string | { readonly name: string; readonly avatarUrl: string | null },
): ReadonlyMap<number, readonly GroupedMessageReaction[]> {
  const bySeq = new Map<
    number,
    Map<
      string,
      {
        count: number;
        reactedByMe: boolean;
        actorNames: string[];
        actors: ReactionActorInfo[];
      }
    >
  >();
  for (const reaction of reactions) {
    let byEmoji = bySeq.get(reaction.messageSeq);
    if (!byEmoji) {
      byEmoji = new Map();
      bySeq.set(reaction.messageSeq, byEmoji);
    }
    const existing = byEmoji.get(reaction.emoji) ?? {
      count: 0,
      reactedByMe: false,
      actorNames: [],
      actors: [],
    };
    existing.count += 1;
    if (
      reaction.actorKind === "user" &&
      currentUserId !== null &&
      reaction.actorId === currentUserId
    ) {
      existing.reactedByMe = true;
    }
    const resolved = resolveActor(reaction.actorKind, reaction.actorId);
    const info =
      typeof resolved === "string"
        ? { name: resolved, avatarUrl: null }
        : { name: resolved.name, avatarUrl: resolved.avatarUrl };
    existing.actorNames.push(info.name);
    existing.actors.push({
      actorKind: reaction.actorKind,
      actorId: reaction.actorId,
      name: info.name,
      avatarUrl: info.avatarUrl,
    });
    byEmoji.set(reaction.emoji, existing);
  }
  const result = new Map<number, readonly GroupedMessageReaction[]>();
  for (const [seq, byEmoji] of bySeq) {
    result.set(
      seq,
      [...byEmoji.entries()].map(([emoji, value]) => ({
        emoji,
        count: value.count,
        reactedByMe: value.reactedByMe,
        actorNames: value.actorNames,
        actors: value.actors,
      })),
    );
  }
  return result;
}

export function groupApprovalsByRequestSeq(
  approvals: ReadonlyArray<HubAgentApproval>,
): ReadonlyMap<number, readonly HubAgentApproval[]> {
  const bySeq = new Map<number, HubAgentApproval[]>();
  for (const approval of approvals) {
    const list = bySeq.get(approval.requestSeq) ?? [];
    list.push(approval);
    bySeq.set(approval.requestSeq, list);
  }
  return bySeq;
}

export function groupTasksBySourceSeq(
  rooms: ReadonlyArray<HubLocalRoomSummary>,
  parentRoomId: string,
): ReadonlyMap<number, readonly HubLocalRoomSummary[]> {
  const bySeq = new Map<number, HubLocalRoomSummary[]>();
  for (const room of rooms) {
    if (room.kind !== "task" || room.parentRoomId !== parentRoomId || room.sourceSeq === null) {
      continue;
    }
    const list = bySeq.get(room.sourceSeq) ?? [];
    list.push(room);
    bySeq.set(room.sourceSeq, list);
  }
  for (const list of bySeq.values()) {
    list.sort((a, b) => (a.taskNumber ?? 0) - (b.taskNumber ?? 0) || a.id.localeCompare(b.id));
  }
  return bySeq;
}

export interface ParsedTaskCardBody {
  readonly taskRoomId: string | null;
  readonly taskNumber: number | null;
  readonly taskKey: string | null;
  readonly groupTaskSeq: number | null;
  readonly recap: HubTaskRecap;
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

/** 解析 msgType === "task_card" 的结构化消息体；格式不合法时返回 null 以回退普通文本展示。 */
export function parseTaskCardBody(body: HubLocalMessage["body"]): ParsedTaskCardBody | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const rawRecap = record.recap;
  if (!rawRecap || typeof rawRecap !== "object" || Array.isArray(rawRecap)) return null;
  const recapRecord = rawRecap as Record<string, unknown>;
  const title = typeof recapRecord.title === "string" ? recapRecord.title.trim() : "";
  const result = typeof recapRecord.result === "string" ? recapRecord.result.trim() : "";
  if (!title || !result) return null;
  const taskRoomId =
    typeof record.taskRoomId === "string" && record.taskRoomId.trim()
      ? record.taskRoomId.trim()
      : null;
  const taskNumber =
    typeof record.taskNumber === "number" &&
    Number.isInteger(record.taskNumber) &&
    record.taskNumber > 0
      ? record.taskNumber
      : null;
  const taskKey =
    typeof record.taskKey === "string" && record.taskKey.trim() ? record.taskKey.trim() : null;
  const groupTaskSeq =
    typeof record.groupTaskSeq === "number" &&
    Number.isInteger(record.groupTaskSeq) &&
    record.groupTaskSeq > 0
      ? record.groupTaskSeq
      : null;
  return {
    taskRoomId,
    taskNumber,
    taskKey,
    groupTaskSeq,
    recap: {
      title,
      result,
      verification: normalizeStringList(recapRecord.verification),
      delivery: normalizeStringList(recapRecord.delivery),
      remaining: normalizeStringList(recapRecord.remaining),
    },
  };
}

export interface TaskCardFollowUp {
  readonly tasks: readonly HubLocalRoomSummary[];
  readonly pending: boolean;
}

export function taskCardFollowUpKey(cardSeq: number, index: number): string {
  return `${cardSeq}:${index}`;
}

const TASK_DISPATCH_EXCERPT_LIMIT = 80;

/** 「转为任务」的目标：选中的群消息，或某张任务总结卡上的一条待处理项。 */
export type ClubHubTaskDispatchTarget =
  | { readonly kind: "message"; readonly seq: number }
  | {
      readonly kind: "follow-up";
      readonly cardSeq: number;
      readonly index: number;
      readonly text: string;
    };

export interface ClubHubTaskDispatchMessage {
  readonly body: {
    readonly text: string;
    readonly taskRequest?: { readonly sourceSeq: number };
    readonly followUp?: { readonly cardSeq: number; readonly index: number };
  };
  readonly replyToSeq: number;
  readonly mentions: ReadonlyArray<{ readonly actorKind: "agent"; readonly actorId: string }>;
}

function taskDispatchExcerpt(text: string | null | undefined): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > TASK_DISPATCH_EXCERPT_LIMIT
    ? `${flat.slice(0, TASK_DISPATCH_EXCERPT_LIMIT)}…`
    : flat;
}

/**
 * 「转为任务」：回复选中消息（或任务总结卡）并 @ 所选 Agent。Hub 收到带 `taskRequest`／`followUp` 的请求后
 * 直接建任务（他人 Agent 先经 Owner 审批，同意后由 Hub 建），不在群会话跑一轮；任务以选中消息或待处理项
 * 原文作正文，所以选中消息的请求不再附摘录。待处理项保留摘录，便于群里看清转的是哪一项。
 */
export function buildClubHubTaskDispatchMessage(input: {
  readonly agent: { readonly id: string; readonly name: string };
  readonly target: ClubHubTaskDispatchTarget;
}): ClubHubTaskDispatchMessage {
  const { agent, target } = input;
  const mentions = [{ actorKind: "agent" as const, actorId: agent.id }];
  if (target.kind === "follow-up") {
    const item = taskDispatchExcerpt(target.text);
    return {
      body: {
        // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the agent as the message body.
        text: `@${agent.name} 请把这条待处理项创建为任务${item ? `：${item}` : ""}`,
        followUp: { cardSeq: target.cardSeq, index: target.index },
      },
      replyToSeq: target.cardSeq,
      mentions,
    };
  }
  return {
    body: {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the group as the request body.
      text: `@${agent.name} 请基于这条消息创建任务`,
      taskRequest: { sourceSeq: target.seq },
    },
    replyToSeq: target.seq,
    mentions,
  };
}

/** 聚合主群内对某张总结卡待处理项的「转为任务」跟进状态：仅采信真实任务或当前用户的待发跟进消息。 */
export function groupTaskCardFollowUps(
  messages: ReadonlyArray<HubLocalMessage>,
  tasksBySourceSeq: ReadonlyMap<number, readonly HubLocalRoomSummary[]>,
  currentUserId: string | null = null,
): ReadonlyMap<string, TaskCardFollowUp> {
  const result = new Map<string, { tasks: HubLocalRoomSummary[]; pending: boolean }>();
  for (const message of messages) {
    if (message.state === "failed" || message.replyToSeq === null) continue;
    if (!message.body || typeof message.body !== "object" || Array.isArray(message.body)) continue;
    const followUp = (message.body as Record<string, unknown>).followUp;
    if (!followUp || typeof followUp !== "object" || Array.isArray(followUp)) continue;
    const cardSeq = (followUp as Record<string, unknown>).cardSeq;
    const index = (followUp as Record<string, unknown>).index;
    if (
      typeof cardSeq !== "number" ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      cardSeq !== message.replyToSeq
    ) {
      continue;
    }
    const createdTasks = message.seq !== null ? (tasksBySourceSeq.get(message.seq) ?? []) : [];
    const isOwnPendingClaim =
      message.state === "pending" &&
      message.senderKind === "user" &&
      currentUserId !== null &&
      message.senderId === currentUserId &&
      message.mentions.some((mention) => mention.actorKind === "agent");
    if (createdTasks.length === 0 && !isOwnPendingClaim) continue;
    const key = taskCardFollowUpKey(cardSeq, index);
    const entry = result.get(key) ?? { tasks: [], pending: false };
    for (const task of createdTasks) {
      if (!entry.tasks.some((existing) => existing.id === task.id)) {
        entry.tasks.push(task);
      }
    }
    if (isOwnPendingClaim) entry.pending = true;
    result.set(key, entry);
  }
  for (const entry of result.values()) {
    entry.tasks.sort(
      (a, b) => (a.taskNumber ?? 0) - (b.taskNumber ?? 0) || a.id.localeCompare(b.id),
    );
  }
  return result;
}
