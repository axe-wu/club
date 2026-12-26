import {
  clubHubTaskRelation,
  extractClubHubTaskRoomId,
  type ClubHubTaskRelation,
  type ClubHubTaskThreadLike,
} from "@t3tools/shared/clubHubTask";
import type {
  HubAgentApproval,
  HubLocalRoomSummary,
  HubRoom,
  OrchestrationV2ClubThread,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatClubHubRoomTaskCode, formatClubTaskCode } from "./clubTaskCode.ts";
import { CLUB_TASK_STATUS_LABELS } from "./clubTaskLabels.ts";

export { formatClubHubRoomTaskCode, formatClubTaskCode };

export function hubRoomDisplayName(
  room: Pick<HubRoom, "kind" | "name" | "taskNumber"> &
    Partial<Pick<HubRoom, "taskKey" | "groupTaskSeq" | "parentRoomId">>,
  members: ReadonlyArray<{
    readonly actorKind: "user" | "agent";
    readonly actorId: string;
    readonly name: string | null;
  }>,
  currentUserId: string | null,
  resolve: MFunctionType,
  parentTaskKey?: string | null,
): string {
  if (room.kind === "dm_human") {
    const peer = members.find(
      (member) => member.actorKind === "user" && member.actorId !== currentUserId,
    );
    return peer?.name ?? resolve(msg("Direct message"));
  }
  if (room.kind === "dm_agent") {
    const agent = members.find((member) => member.actorKind === "agent");
    return agent?.name ?? resolve(msg("Direct message"));
  }
  if (room.kind === "task") {
    const code = formatClubHubRoomTaskCode(room, resolve, parentTaskKey);
    if (code) return `${code} ${room.name ?? resolve(msg("Task"))}`;
  }
  return room.name ?? resolve(msg("Group chat"));
}

export {
  clubHubTaskRelation,
  extractClubHubTaskRoomId,
  type ClubHubTaskRelation,
  type ClubHubTaskThreadLike,
};

/** `msg()` descriptors; resolve where they render so a language switch updates them. */
export const CLUB_HUB_TASK_RELATION_MESSAGES: Record<ClubHubTaskRelation, string> = {
  mine: msg("Started by me"),
  assist: msg("Assisting"),
};

export interface ClubTaskCardParticipant {
  readonly key: string;
  readonly kind: "user" | "agent";
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly role: "initiator" | "primary" | "collaborator";
  readonly ownerName?: string | null | undefined;
}

export interface ClubTaskCardLocalAgentInput {
  readonly agentId: string;
  readonly name: string;
  readonly avatarUrl: string | null | undefined;
  readonly ownerName?: string | null | undefined;
}

/**
 * 推导群任务卡片右下角的协同头像列表：
 * 首位放任务发起人（真人圆头像），其后放主责 Agent 与其他协同 Agent（圆角方形），按角色与 ID 去重。
 */
export function resolveClubHubTaskCardParticipants(input: {
  readonly room: Pick<HubLocalRoomSummary, "ownerUserId" | "assigneeAgentId" | "members">;
  readonly localAgents?: ReadonlyArray<ClubTaskCardLocalAgentInput> | undefined;
  readonly fallbackOwner?:
    | {
        readonly id: string;
        readonly name: string | null;
        readonly avatarUrl: string | null;
      }
    | null
    | undefined;
  readonly resolve?: MFunctionType | undefined;
}): ClubTaskCardParticipant[] {
  const { room, localAgents, fallbackOwner } = input;
  const resolve = input.resolve ?? mFallback;
  const result: ClubTaskCardParticipant[] = [];
  const seen = new Set<string>();

  const initiator = room.members.find(
    (member) => member.actorKind === "user" && member.actorId === room.ownerUserId,
  );
  const fallbackInitiator =
    !initiator && fallbackOwner && fallbackOwner.id === room.ownerUserId ? fallbackOwner : null;
  if (initiator) {
    seen.add(`user:${initiator.actorId}`);
    result.push({
      key: `user:${initiator.actorId}`,
      kind: "user",
      id: initiator.actorId,
      name: initiator.name ?? resolve(msg("Member")),
      avatarUrl: initiator.avatarUrl,
      role: "initiator",
    });
  } else if (fallbackInitiator?.name) {
    seen.add(`user:${fallbackInitiator.id}`);
    result.push({
      key: `user:${fallbackInitiator.id}`,
      kind: "user",
      id: fallbackInitiator.id,
      name: fallbackInitiator.name,
      avatarUrl: fallbackInitiator.avatarUrl,
      role: "initiator",
    });
  }

  const localById = new Map(localAgents?.map((agent) => [agent.agentId, agent] as const) ?? []);
  const hubAgents = room.members
    .filter((member) => member.actorKind === "agent")
    .sort(
      (left, right) =>
        Number(right.actorId === room.assigneeAgentId) -
        Number(left.actorId === room.assigneeAgentId),
    );

  const pushAgent = (agent: {
    readonly id: string;
    readonly name: string;
    readonly avatarUrl: string | null;
    readonly ownerName?: string | null | undefined;
  }) => {
    const key = `agent:${agent.id}`;
    if (!agent.id || seen.has(key)) return;
    seen.add(key);
    result.push({
      key,
      kind: "agent",
      id: agent.id,
      name: agent.name,
      avatarUrl: agent.avatarUrl,
      role: agent.id === room.assigneeAgentId ? "primary" : "collaborator",
      ...(agent.ownerName !== undefined ? { ownerName: agent.ownerName } : {}),
    });
  };

  for (const member of hubAgents) {
    const local = localById.get(member.actorId);
    pushAgent({
      id: member.actorId,
      name: member.name ?? local?.name ?? member.actorId,
      avatarUrl: member.avatarUrl ?? local?.avatarUrl ?? null,
      ownerName: member.ownerName ?? local?.ownerName,
    });
  }

  if (localAgents) {
    const orderedLocal = [...localAgents].sort(
      (left, right) =>
        Number(right.agentId === room.assigneeAgentId) -
        Number(left.agentId === room.assigneeAgentId),
    );
    for (const agent of orderedLocal) {
      pushAgent({
        id: agent.agentId,
        name: agent.name,
        avatarUrl: agent.avatarUrl ?? null,
        ownerName: agent.ownerName,
      });
    }
  }

  return result;
}

/**
 * 收集任务卡片在双端搜索中应命中的参与人姓名（发起人、群成员、主责/协作 Agent 及其归属人），去重并保留顺序。
 */
export function collectClubTaskSearchParticipantNames(input: {
  readonly cardParticipants?:
    | ReadonlyArray<Pick<ClubTaskCardParticipant, "name" | "ownerName">>
    | undefined;
  readonly hubRoom?: Pick<HubLocalRoomSummary, "ownerUserId" | "members"> | null | undefined;
  readonly localAgentNames?: ReadonlyArray<string | null | undefined> | undefined;
  readonly fallbackOwner?:
    | {
        readonly id: string;
        readonly name: string | null;
      }
    | null
    | undefined;
}): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    names.push(trimmed);
  };

  for (const participant of input.cardParticipants ?? []) {
    push(participant.name);
    push(participant.ownerName);
  }
  if (input.hubRoom) {
    for (const member of input.hubRoom.members) {
      push(member.name);
      push(member.ownerName);
    }
    if (input.fallbackOwner && input.fallbackOwner.id === input.hubRoom.ownerUserId) {
      push(input.fallbackOwner.name);
    }
  }
  for (const name of input.localAgentNames ?? []) {
    push(name);
  }
  return names;
}

/** 当前用户作为 Agent Owner 需要处理的群审批，按请求消息先后排序。 */
export function listPendingOwnerApprovals(
  approvals: ReadonlyArray<HubAgentApproval>,
  currentUserId: string | null,
): HubAgentApproval[] {
  if (currentUserId === null) return [];
  return approvals
    .filter((approval) => approval.status === "pending" && approval.ownerUserId === currentUserId)
    .sort(
      (a, b) =>
        a.requestSeq - b.requestSeq ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
}

/** 审批生成的任务房 id：入口统一挂在发起人原消息下，「已同意」确认消息下不重复挂。 */
export function approvalTaskRoomIds(approvals: ReadonlyArray<HubAgentApproval>): Set<string> {
  const ids = new Set<string>();
  for (const approval of approvals) {
    if (approval.taskRoomId !== null) ids.add(approval.taskRoomId);
  }
  return ids;
}

/** 任务线程当前是否存在未撤回的整条线程授权（来源审批可能在群里，也可能是线程内补充审批）。 */
export function hasActiveThreadGrant(
  approvals: ReadonlyArray<HubAgentApproval>,
  taskRoomId: string,
): boolean {
  return approvals.some(
    (approval) =>
      approval.taskRoomId === taskRoomId &&
      approval.status === "approved" &&
      approval.scope === "thread" &&
      approval.revokedAt === null,
  );
}

const MAX_LOCATE_OLDER_PAGES = 10;

/** 定位早于当前已加载消息页的序号时，按页向上补载直到找到目标、无更早页或达到页数上限。 */
export async function loadOlderMessagesUntilSeq(options: {
  readonly targetSeq: number;
  readonly oldestLoadedSeq: number | null;
  readonly hasMore: boolean;
  readonly maxPages?: number;
  readonly isCancelled?: () => boolean;
  readonly loadPage: (beforeSeq: number) => Promise<{
    readonly hasMore: boolean;
    readonly messages: ReadonlyArray<{ readonly seq: number | null }>;
  }>;
}): Promise<boolean> {
  const maxPages = options.maxPages ?? MAX_LOCATE_OLDER_PAGES;
  let cursor = options.oldestLoadedSeq;
  let more = options.hasMore;
  for (
    let page = 0;
    page < maxPages && more && cursor !== null && cursor > options.targetSeq;
    page += 1
  ) {
    const result = await options.loadPage(cursor);
    if (options.isCancelled?.()) return false;
    if (result.messages.some((message) => message.seq === options.targetSeq)) {
      return true;
    }
    let nextOldest: number | null = null;
    for (const message of result.messages) {
      if (message.seq !== null && (nextOldest === null || message.seq < nextOldest)) {
        nextOldest = message.seq;
      }
    }
    if (nextOldest === null || nextOldest >= cursor) return false;
    cursor = nextOldest;
    more = result.hasMore;
  }
  return false;
}

export interface LocalClubHubTaskMeta {
  readonly hubRoomId: string;
  readonly taskNumber: number | undefined;
  readonly taskKey: string | null;
  readonly groupTaskSeq: number | undefined;
  readonly taskCode: string | null;
  readonly groupName: string | null;
  readonly relation: ClubHubTaskRelation | null;
}

/** 为本机已接管的群任务线程解析群任务元信息（编码、编号、所属群名、本人关系）；个人任务返回 null。 */
export function resolveLocalClubHubTaskMeta(input: {
  readonly thread: ClubHubTaskThreadLike;
  readonly hubRoomsById: ReadonlyMap<
    string,
    Pick<
      HubLocalRoomSummary,
      | "id"
      | "kind"
      | "name"
      | "taskNumber"
      | "parentRoomId"
      | "ownerUserId"
      | "assigneeOwnerUserId"
      | "memberAgentOwnerUserIds"
    > &
      Partial<Pick<HubLocalRoomSummary, "assigneeAgentId" | "members" | "taskKey" | "groupTaskSeq">>
  >;
  readonly currentUserId: string | null;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  /** 解析「群任务 #N」编号文案；渲染中传 useMessages()。 */
  readonly resolve?: MFunctionType | undefined;
}): LocalClubHubTaskMeta | null {
  const hubRoomId = extractClubHubTaskRoomId(input.thread);
  if (hubRoomId === null) return null;
  const room = input.hubRoomsById.get(hubRoomId);
  const parentRoom =
    room?.parentRoomId != null ? (input.hubRoomsById.get(room.parentRoomId) ?? null) : null;
  const groupName = parentRoom?.name ?? null;
  const parentTaskKey = parentRoom?.taskKey ?? null;
  const taskKey = room?.taskKey ?? parentTaskKey;
  const groupTaskSeq = room?.groupTaskSeq ?? undefined;
  const taskCode = room ? formatClubHubRoomTaskCode(room, input.resolve, parentTaskKey) : null;
  return {
    hubRoomId,
    taskNumber: room?.taskNumber ?? undefined,
    taskKey,
    groupTaskSeq,
    taskCode,
    groupName,
    relation: room ? clubHubTaskRelation(room, input.currentUserId, input.ownedAgentIds) : null,
  };
}

/** 「群任务 #N 标题」；`code` 为已格式化的编号（如 LocalClubHubTaskMeta.taskCode），优先于 taskNumber。 */
export function formatClubHubTaskTitle(
  title: string,
  resolve: MFunctionType,
  taskNumber?: number,
  code?: string | null,
): string {
  const label = code ?? formatClubTaskCode("group", taskNumber, resolve);
  return label === null ? resolve(msg("Group task {title}", { title })) : `${label} ${title}`;
}

export function resolveClubHubPrimaryThread<T extends ClubHubTaskThreadLike>(
  room: Pick<HubRoom, "id" | "kind" | "assigneeAgentId">,
  localThreads: ReadonlyArray<T>,
): T | null {
  if (room.kind !== "task") return null;
  for (const thread of localThreads) {
    if (thread.deletedAt != null) continue;
    if (extractClubHubTaskRoomId(thread) !== room.id) continue;
    if (room.assigneeAgentId !== null && thread.club?.agentId !== room.assigneeAgentId) {
      continue;
    }
    return thread;
  }
  return null;
}

export function resolveClubHubAgentThread<T extends ClubHubTaskThreadLike>(
  roomId: string,
  agentId: string,
  localThreads: ReadonlyArray<T>,
): T | null {
  const expectedThreadId = `club-hub:${roomId}:${agentId}`;
  for (const thread of localThreads) {
    if (thread.deletedAt != null) continue;
    if (thread.club?.agentId !== agentId) continue;
    if (thread.club.hubRoomId === roomId || thread.id === expectedThreadId) {
      return thread;
    }
  }
  return null;
}

export type ClubHubTaskStatusKey =
  | "done"
  | "closed"
  | "unassigned"
  | "waiting"
  | "running"
  | "replied";

export interface ClubHubTaskStatus {
  readonly key: ClubHubTaskStatusKey;
  readonly label: string;
}

export function resolveClubHubTaskStatus(input: {
  readonly room: Pick<HubRoom, "id" | "taskStatus" | "activeAgentIds"> &
    Partial<Pick<HubRoom, "assigneeAgentId">>;
  readonly pendingApprovalsCount: number;
  readonly hasActiveStreams: boolean;
}): ClubHubTaskStatus {
  if (input.room.taskStatus === "done") return { key: "done", label: CLUB_TASK_STATUS_LABELS.done };
  if (input.room.taskStatus === "closed") {
    return { key: "closed", label: CLUB_TASK_STATUS_LABELS.closed };
  }
  if (input.room.assigneeAgentId === null) {
    return { key: "unassigned", label: CLUB_TASK_STATUS_LABELS.unassigned };
  }
  if (input.pendingApprovalsCount > 0) {
    return { key: "waiting", label: CLUB_TASK_STATUS_LABELS.approval };
  }
  if (input.hasActiveStreams || (input.room.activeAgentIds?.length ?? 0) > 0) {
    return { key: "running", label: CLUB_TASK_STATUS_LABELS.working };
  }
  return { key: "replied", label: CLUB_TASK_STATUS_LABELS.replied };
}

export interface ClubHubTaskParticipationRoom {
  readonly id: string;
  readonly kind: string;
  readonly ownerUserId: string;
  readonly parentRoomId?: string | null | undefined;
  readonly assigneeAgentId?: string | null | undefined;
  readonly assigneeOwnerUserId?: string | null | undefined;
  readonly memberAgentOwnerUserIds?: ReadonlyArray<string> | undefined;
  readonly members?:
    | ReadonlyArray<{
        readonly actorKind: "user" | "agent";
        readonly actorId: string;
      }>
    | undefined;
}

export interface ClubHubTaskApprovalLike {
  readonly status: string;
  readonly ownerUserId: string;
  readonly roomId: string;
  readonly taskRoomId: string | null;
}

/** 收集当前用户拥有管理权限的本机 Agent ID，供个人任务列表在缺少 Hub Owner 元数据时回退识别。 */
export function collectOwnedClubAgentIds<E extends string>(
  configs: ReadonlyMap<
    E,
    { readonly settings: { readonly clubAgents: Readonly<Record<string, unknown>> } }
  >,
  ownedEnvironmentIds: ReadonlySet<E>,
): Set<string> {
  const ids = new Set<string>();
  for (const [environmentId, config] of configs) {
    if (!ownedEnvironmentIds.has(environmentId)) continue;
    for (const agentId of Object.keys(config.settings.clubAgents)) {
      ids.add(agentId);
    }
  }
  return ids;
}

/** 收集待当前用户审批的任务房 ID（含直接在任务房内发起或已关联 taskRoomId 的待审批）。 */
export function collectPendingOwnerApprovalTaskRoomIds(
  approvals: ReadonlyArray<ClubHubTaskApprovalLike>,
  currentUserId: string | null,
): Set<string> {
  const ids = new Set<string>();
  if (currentUserId === null) return ids;
  for (const approval of approvals) {
    if (approval.status !== "pending" || approval.ownerUserId !== currentUserId) continue;
    ids.add(approval.roomId);
    if (approval.taskRoomId !== null) ids.add(approval.taskRoomId);
  }
  return ids;
}

/**
 * 个人全局任务列表的群任务归属判断：
 * 仅展示「我发起 / 我名下 Agent 协办 / 待我审批 / 直属成员包含我或我名下 Agent」的群任务；
 * 父群继承进来的普通用户成员行（parentRoomId != null 时的 actorKind === "user"）不计为直属参与。
 */
export function isClubHubTaskRelevantToUser(input: {
  readonly room: ClubHubTaskParticipationRoom;
  readonly currentUserId: string | null;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  readonly pendingApprovalTaskRoomIds?: ReadonlySet<string> | undefined;
}): boolean {
  const { room, currentUserId, ownedAgentIds, pendingApprovalTaskRoomIds } = input;
  if (room.kind !== "task" || currentUserId === null) return false;
  if (room.ownerUserId === currentUserId) return true;
  if (
    room.assigneeOwnerUserId === currentUserId ||
    (room.assigneeAgentId != null && ownedAgentIds?.has(room.assigneeAgentId) === true)
  ) {
    return true;
  }
  if (pendingApprovalTaskRoomIds?.has(room.id) === true) return true;
  if (room.memberAgentOwnerUserIds?.includes(currentUserId) === true) return true;
  if (room.members) {
    const isStandaloneTask = room.parentRoomId == null;
    for (const member of room.members) {
      if (member.actorKind === "agent" && ownedAgentIds?.has(member.actorId) === true) {
        return true;
      }
      if (isStandaloneTask && member.actorKind === "user" && member.actorId === currentUserId) {
        return true;
      }
    }
  }
  return false;
}

/** 过滤个人全局任务列表可见的群任务，并剔除已被未删除本地任务线程覆盖的房间。 */
export function filterPersonalClubHubTasks<
  R extends ClubHubTaskParticipationRoom,
  T extends ClubHubTaskThreadLike = ClubHubTaskThreadLike,
>(input: {
  readonly hubRooms: ReadonlyArray<R>;
  readonly currentUserId: string | null;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  readonly pendingApprovals?: ReadonlyArray<ClubHubTaskApprovalLike> | undefined;
  readonly localThreads?: ReadonlyArray<T> | undefined;
  readonly coveredRoomIds?: ReadonlySet<string> | undefined;
}): R[] {
  if (input.currentUserId === null) return [];
  const pendingApprovalTaskRoomIds = input.pendingApprovals
    ? collectPendingOwnerApprovalTaskRoomIds(input.pendingApprovals, input.currentUserId)
    : undefined;
  const covered = new Set<string>(input.coveredRoomIds);
  if (input.localThreads) {
    for (const thread of input.localThreads) {
      if (thread.deletedAt != null) continue;
      const roomId = extractClubHubTaskRoomId(thread);
      if (roomId !== null) covered.add(roomId);
    }
  }
  return input.hubRooms.filter(
    (room) =>
      room.kind === "task" &&
      !covered.has(room.id) &&
      isClubHubTaskRelevantToUser({
        room,
        currentUserId: input.currentUserId,
        ownedAgentIds: input.ownedAgentIds,
        pendingApprovalTaskRoomIds,
      }),
  );
}

export type ClubTaskStatusAction = "settle" | "unsettle" | "archive" | "unarchive";
export type HubTaskStatusValue = NonNullable<HubRoom["taskStatus"]>;

/** 本地任务操作对应的群任务状态；恢复归档时按是否已验收回到「已完成」或「进行中」。 */
export function clubHubTaskStatusForAction(
  action: ClubTaskStatusAction,
  settled: boolean,
): HubTaskStatusValue {
  switch (action) {
    case "settle":
      return "done";
    case "archive":
      return "closed";
    case "unsettle":
      return "open";
    case "unarchive":
      return settled ? "done" : "open";
  }
}

/**
 * 任务验收、废弃、重开的唯一入口（桌面详情页、侧栏菜单、移动端列表共用）：关联群任务时先写 Hub，
 * Hub 失败则不动本地；Hub 成功后再写本地线程。负责 Agent 所在节点也会按 Hub 的 task.status
 * 同步本机线程，所以 Agent 自己收尾或确认卡办理时本地同样跟上。
 */
export async function changeClubTaskStatus<T>(input: {
  readonly hubRoomId: string | null;
  readonly action: ClubTaskStatusAction;
  readonly settled: boolean;
  readonly writeHub: (input: {
    readonly roomId: string;
    readonly taskStatus: HubTaskStatusValue;
  }) => Promise<unknown>;
  readonly writeLocal: () => Promise<T>;
}): Promise<
  | { readonly kind: "hub-failed"; readonly error: unknown }
  | { readonly kind: "done"; readonly local: T }
> {
  if (input.hubRoomId !== null) {
    try {
      await input.writeHub({
        roomId: input.hubRoomId,
        taskStatus: clubHubTaskStatusForAction(input.action, input.settled),
      });
    } catch (error) {
      return { kind: "hub-failed", error };
    }
  }
  return { kind: "done", local: await input.writeLocal() };
}

/**
 * 已发出回告卡且仍为已完成的群任务：来源消息下不再重复挂分支行，入口由回告卡承担。
 * 任务重开后卡片仍在，但分支行恢复显示。
 */
export function recappedTaskRoomIds(
  cards: ReadonlyArray<{ readonly taskRoomId: string | null }>,
  rooms: ReadonlyArray<Pick<HubLocalRoomSummary, "id" | "taskStatus">>,
): Set<string> {
  const carded = new Set(cards.flatMap(({ taskRoomId }) => (taskRoomId ? [taskRoomId] : [])));
  const ids = new Set<string>();
  for (const room of rooms) {
    if (room.taskStatus === "done" && carded.has(room.id)) ids.add(room.id);
  }
  return ids;
}

export interface ClubLocalRuntimeApprovalThreadLike {
  readonly id?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly deletedAt: string | null;
  readonly archivedAt: string | null;
  readonly hasPendingApprovals: boolean;
  readonly pendingSubagentRequest?: "approval" | "user_input" | null | undefined;
  readonly club?: OrchestrationV2ClubThread | null | undefined;
  readonly lineage?:
    | {
        readonly relationshipToParent: string | null;
        readonly rootThreadId: string | null;
      }
    | null
    | undefined;
  readonly source?: {
    readonly pendingRuntimeRequest?: { readonly kind: string } | null | undefined;
  } | null;
}

/** 判断本机线程是否存在阻塞型的运行时权限/重登审批请求（不含普通 user_input）。 */
export function hasPendingClubLocalRuntimeApproval(
  thread: ClubLocalRuntimeApprovalThreadLike,
): boolean {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return false;
  const pendingKind = thread.source?.pendingRuntimeRequest?.kind;
  return (
    thread.hasPendingApprovals ||
    (pendingKind !== undefined && pendingKind !== "user_input") ||
    thread.pendingSubagentRequest === "approval"
  );
}

function threadLookupKey(thread: Pick<ClubLocalRuntimeApprovalThreadLike, "id" | "environmentId">) {
  if (!thread.id) return null;
  return thread.environmentId ? `${thread.environmentId}:${thread.id}` : thread.id;
}

function buildClubThreadByKey(
  threads: ReadonlyArray<ClubLocalRuntimeApprovalThreadLike>,
): ReadonlyMap<string, ClubLocalRuntimeApprovalThreadLike> {
  const map = new Map<string, ClubLocalRuntimeApprovalThreadLike>();
  for (const thread of threads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    const key = threadLookupKey(thread);
    if (key) map.set(key, thread);
  }
  return map;
}

function lookupClubThread(
  threadByKey: ReadonlyMap<string, ClubLocalRuntimeApprovalThreadLike>,
  environmentId: string | undefined,
  threadId: string,
): ClubLocalRuntimeApprovalThreadLike | undefined {
  return threadByKey.get(environmentId ? `${environmentId}:${threadId}` : threadId);
}

/**
 * 解析本机阻塞审批线程归属的 Hub 房间与 Agent：
 * - 普通群聊/群任务与协作者直接按自身或 sourceThread 映射；
 * - 子代理常规审批已汇总在父线程 `pendingSubagentRequest === "approval"` 上不重复计入，
 *   但 `threadShell` 会跳过子代理 `auth_refresh`，因此此处专门将子代理 `auth_refresh` 归属回其根线程所在房间。
 */
function resolvePendingThreadOwnership(
  thread: ClubLocalRuntimeApprovalThreadLike,
  threadByKey: ReadonlyMap<string, ClubLocalRuntimeApprovalThreadLike>,
): {
  readonly hubRoomId: string | null;
  readonly agentId: string | null;
  readonly isTask: boolean;
} | null {
  let owner: ClubLocalRuntimeApprovalThreadLike = thread;
  if (thread.lineage?.relationshipToParent === "subagent") {
    if (
      thread.source?.pendingRuntimeRequest?.kind !== "auth_refresh" ||
      !thread.lineage.rootThreadId
    ) {
      return null;
    }
    const root = lookupClubThread(threadByKey, thread.environmentId, thread.lineage.rootThreadId);
    if (!root) return null;
    owner = root;
  }
  const club = owner.club;
  if (!club) return null;
  const agentId =
    "agentId" in club && typeof club.agentId === "string" && club.agentId.length > 0
      ? club.agentId
      : null;
  const isTask = club.kind === "task" || club.kind === "participant";
  if ((club.kind === "room" || club.kind === "task") && club.hubRoomId) {
    return { hubRoomId: club.hubRoomId, agentId, isTask };
  }
  if (club.kind === "participant" && club.sourceThreadId) {
    const source = lookupClubThread(threadByKey, owner.environmentId, club.sourceThreadId);
    const sourceClub = source?.club;
    const hubRoomId =
      sourceClub &&
      (sourceClub.kind === "room" || sourceClub.kind === "task") &&
      sourceClub.hubRoomId
        ? sourceClub.hubRoomId
        : null;
    return { hubRoomId, agentId, isTask };
  }
  return { hubRoomId: null, agentId, isTask };
}

export interface ClubLocalRuntimeApprovalOwnershipFilter {
  /** 仅统计/展示当前用户拥有管理权限的环境下的本机线程，防止向只读成员泄露 Owner 本地权限详情。 */
  readonly ownedEnvironmentIds?: ReadonlySet<string> | undefined;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
}

function matchesOwnedClubRuntimeFilter(
  thread: Pick<ClubLocalRuntimeApprovalThreadLike, "environmentId">,
  agentId: string | null,
  filter?: ClubLocalRuntimeApprovalOwnershipFilter,
): boolean {
  if (!filter) return true;
  if (
    filter.ownedEnvironmentIds !== undefined &&
    (thread.environmentId === undefined || !filter.ownedEnvironmentIds.has(thread.environmentId))
  ) {
    return false;
  }
  if (
    filter.ownedAgentIds !== undefined &&
    (agentId === null || !filter.ownedAgentIds.has(agentId))
  ) {
    return false;
  }
  return true;
}

export interface ClubLocalRuntimeApprovalIndex {
  /** 按 Hub 房间 ID 统计存在本机阻塞型审批的线程数（含群聊 room、群任务 task、任务协作者 participant、子代理重登，以及传入 rooms 时归集到父群）。 */
  readonly pendingCountByRoomId: ReadonlyMap<string, number>;
  /** 存在本机阻塞型审批的自有 Agent ID 集合（含 dm / room / task / participant / 子代理重登）。 */
  readonly pendingAgentIds: ReadonlySet<string>;
  readonly pendingHubRoomIdsByAgentId: ReadonlyMap<string, ReadonlyArray<string>>;
  /** 是否存在任意本机个人任务/群任务/协作者（含其子代理重登）的待审批请求。 */
  readonly hasPendingTaskApproval: boolean;
}

/** 汇总本机所有阻塞型运行时审批线程对应的 Hub 房间与 Agent，供桌面侧栏/导航栏与移动端角标统一消费。 */
export function collectClubLocalRuntimePendingApprovals(
  threads: ReadonlyArray<ClubLocalRuntimeApprovalThreadLike>,
  rooms?: ReadonlyArray<Pick<HubLocalRoomSummary, "id" | "parentRoomId">>,
  ownershipFilter?: ClubLocalRuntimeApprovalOwnershipFilter,
): ClubLocalRuntimeApprovalIndex {
  const pendingCountByRoomId = new Map<string, number>();
  const pendingAgentIds = new Set<string>();
  const pendingHubRoomIdsByAgentId = new Map<string, string[]>();
  let hasPendingTaskApproval = false;
  const threadByKey = buildClubThreadByKey(threads);
  const parentRoomIdById = rooms
    ? new Map(
        rooms.flatMap((room) => (room.parentRoomId ? [[room.id, room.parentRoomId] as const] : [])),
      )
    : null;

  for (const thread of threads) {
    if (!hasPendingClubLocalRuntimeApproval(thread)) continue;
    const ownership = resolvePendingThreadOwnership(thread, threadByKey);
    if (!ownership) continue;
    const { hubRoomId, agentId, isTask } = ownership;
    if (!matchesOwnedClubRuntimeFilter(thread, agentId, ownershipFilter)) continue;
    if (isTask) hasPendingTaskApproval = true;
    if (agentId) {
      pendingAgentIds.add(agentId);
    }
    if (!hubRoomId) continue;
    pendingCountByRoomId.set(hubRoomId, (pendingCountByRoomId.get(hubRoomId) ?? 0) + 1);
    const parentRoomId = parentRoomIdById?.get(hubRoomId);
    if (parentRoomId && parentRoomId !== hubRoomId) {
      pendingCountByRoomId.set(parentRoomId, (pendingCountByRoomId.get(parentRoomId) ?? 0) + 1);
    }
    if (agentId) {
      const existing = pendingHubRoomIdsByAgentId.get(agentId);
      if (existing) {
        if (!existing.includes(hubRoomId)) existing.push(hubRoomId);
      } else {
        pendingHubRoomIdsByAgentId.set(agentId, [hubRoomId]);
      }
    }
  }
  return {
    pendingCountByRoomId,
    pendingAgentIds,
    pendingHubRoomIdsByAgentId,
    hasPendingTaskApproval,
  };
}

export interface ClubRoomPendingLocalRuntimeEntry<T extends ClubLocalRuntimeApprovalThreadLike> {
  readonly thread: T;
  readonly hubRoomId: string;
  readonly agentId: string | null;
}

/** 选出当前 Hub 房间（及可选的子任务房）下需要 Owner 本机处理的运行时审批线程（含协作者与子代理重登）。 */
export function selectClubRoomPendingLocalRuntimeThreads<
  T extends ClubLocalRuntimeApprovalThreadLike,
>(
  input: {
    readonly roomId: string;
    readonly localThreads: ReadonlyArray<T>;
    readonly childTaskRoomIds?: ReadonlySet<string> | undefined;
  } & ClubLocalRuntimeApprovalOwnershipFilter,
): ClubRoomPendingLocalRuntimeEntry<T>[] {
  const threadByKey = buildClubThreadByKey(input.localThreads);
  const entries: ClubRoomPendingLocalRuntimeEntry<T>[] = [];
  for (const thread of input.localThreads) {
    if (!hasPendingClubLocalRuntimeApproval(thread)) continue;
    const ownership = resolvePendingThreadOwnership(thread, threadByKey);
    if (!ownership?.hubRoomId) continue;
    if (!matchesOwnedClubRuntimeFilter(thread, ownership.agentId, input)) continue;
    if (ownership.hubRoomId !== input.roomId && !input.childTaskRoomIds?.has(ownership.hubRoomId)) {
      continue;
    }
    entries.push({ thread, hubRoomId: ownership.hubRoomId, agentId: ownership.agentId });
  }
  return entries;
}
