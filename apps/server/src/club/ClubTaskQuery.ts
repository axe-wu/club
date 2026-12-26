import { clubHubTaskRelation } from "@t3tools/shared/clubHubTask";
import type {
  ClubAgent,
  ProjectId,
  OrchestrationProjectShell,
  HubLocalRoomSummary,
  HubRoomWithMembers,
  OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatClubHubTaskCode,
  formatClubHubTaskShortCode,
  formatClubTaskDisplayCode,
  normalizeClubTaskKey,
  parseClubTaskCodeQuery,
  type ParsedClubTaskCodeQuery,
} from "@t3tools/shared/clubTaskCode";
import { normalizeClubTargetText } from "@t3tools/shared/clubPinyin";
import * as DateTime from "effect/DateTime";

export type ClubQueryTaskSegment = "following" | "later" | "completed";
export type ClubQueryTaskRelation = "mine" | "assist" | "pending_approval" | "group";

type TaskProject = Pick<OrchestrationProjectShell, "id" | "title" | "workspaceRoot">;
export interface ClubQueryTaskItem {
  readonly projectId?: ProjectId;
  readonly project?: TaskProject;
  readonly relatedProjects?: readonly TaskProject[];
  readonly kind: "dm" | "group";
  /** 与界面一致的展示编号：个人任务「任务 #N」，群任务每群唯一编号「CLUB-16」（缺短码时回退「群任务 #N」）。 */
  readonly taskCode?: string;
  /** 群短码 + 群内序号（如 CLUB-16），与群任务 taskCode 保持兼容。 */
  readonly shortCode?: string;
  readonly threadId?: ThreadId;
  readonly roomId?: string;
  readonly taskNumber?: number;
  readonly groupTaskSeq?: number;
  readonly taskKey?: string;
  readonly previousTaskKeys?: ReadonlyArray<string>;
  readonly parentGroupId?: string;
  readonly parentGroupName?: string;
  readonly title: string;
  readonly status: string;
  readonly segment: ClubQueryTaskSegment;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly relation?: ClubQueryTaskRelation;
  readonly pendingApproval?: boolean;
  readonly tags: ReadonlyArray<string>;
  readonly customTags?: ReadonlyArray<string>;
  readonly canFollowUp: boolean;
  readonly canJoin: boolean;
  readonly updatedAt: string;
  readonly updatedAtMs: number;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly latestRunId?: RunId | null;
  readonly link?: string;
  readonly snippet?: string;
  readonly searchText: string;
}

const SEGMENT_LABELS: Record<ClubQueryTaskSegment, string> = {
  following: "关注中",
  later: "稍后",
  completed: "已完成",
};

const RELATION_LABELS: Partial<Record<ClubQueryTaskRelation, string>> = {
  mine: "我发起",
  assist: "协办",
  pending_approval: "待审批",
};

function deriveLocalTaskSegment(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "settledOverride"
    | "archivedAt"
    | "latestRunId"
    | "latestUserMessageAt"
    | "activeRunId"
    | "snoozedUntil"
    | "latestVisibleMessage"
  >,
  nowMs: number,
): ClubQueryTaskSegment {
  if (thread.settledOverride === "settled" || thread.archivedAt !== null) {
    return "completed";
  }
  const unstarted =
    thread.latestRunId === null &&
    thread.latestUserMessageAt === null &&
    thread.activeRunId === null &&
    (thread.latestVisibleMessage === null || thread.latestVisibleMessage.role === "user");
  if (unstarted) return "later";
  if (thread.snoozedUntil != null) {
    const snoozeMs = DateTime.isDateTime(thread.snoozedUntil)
      ? DateTime.toEpochMillis(thread.snoozedUntil)
      : Date.parse(String(thread.snoozedUntil));
    if (Number.isFinite(snoozeMs) && snoozeMs > nowMs) {
      return "later";
    }
  }
  return "following";
}

function deriveHubTaskSegment(room: Pick<HubLocalRoomSummary, "taskStatus">): ClubQueryTaskSegment {
  if (room.taskStatus === "done" || room.taskStatus === "closed") {
    return "completed";
  }
  return "following";
}

function deriveHubTaskStatus(
  room: Pick<HubLocalRoomSummary, "taskStatus" | "activeAgentIds">,
  pendingApproval: boolean,
): string {
  if (room.taskStatus === "done") return "done";
  if (room.taskStatus === "closed") return "closed";
  if (pendingApproval) return "waiting_approval";
  if ((room.activeAgentIds?.length ?? 0) > 0) return "running";
  return "open";
}

function dedupeStrings(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function buildLocalDmTaskItem(input: {
  readonly projects: ReadonlyMap<ProjectId, TaskProject>;
  readonly thread: OrchestrationV2ThreadShell;
  readonly nowMs: number;
  readonly canFollowUp: boolean;
  readonly canJoin: boolean;
  readonly isPeer: boolean;
  readonly agentId: string;
  readonly clubAgents: Readonly<Record<string, ClubAgent>>;
  readonly link: string;
  readonly snippet?: string;
}): ClubQueryTaskItem {
  const { thread, nowMs, canFollowUp, canJoin, isPeer, agentId, clubAgents, link, snippet } = input;
  const project = input.projects.get(thread.projectId);
  const relatedProjects =
    thread.club?.kind === "task"
      ? (thread.club.relatedProjectIds ?? []).flatMap((id) => input.projects.get(id) ?? [])
      : [];
  const resolvedAgentId = thread.club?.agentId ?? agentId;
  const agentName = clubAgents[resolvedAgentId]?.name;
  const segment = deriveLocalTaskSegment(thread, nowMs);
  const archived = thread.archivedAt !== null;
  const customTags = thread.tags && thread.tags.length > 0 ? dedupeStrings(thread.tags) : undefined;
  const taskCode = formatClubTaskDisplayCode("local", thread.taskNumber) ?? undefined;
  const tags = dedupeStrings([
    ...(customTags ?? []),
    "个人任务",
    SEGMENT_LABELS[segment],
    archived ? "已废弃" : undefined,
  ]);
  const updatedAtMs = DateTime.toEpochMillis(thread.updatedAt);
  const searchText = [
    thread.id,
    thread.title,
    taskCode,
    thread.taskNumber === undefined ? undefined : `#${thread.taskNumber}`,
    thread.taskNumber === undefined ? undefined : `MY-${thread.taskNumber}`,
    resolvedAgentId,
    agentName,
    ...(customTags ?? []),
    ...tags,
    thread.latestVisibleMessage?.text,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    kind: "dm",
    projectId: thread.projectId,
    ...(project ? { project } : {}),
    ...(relatedProjects.length ? { relatedProjects } : {}),
    ...(taskCode === undefined ? {} : { taskCode }),
    threadId: thread.id,
    ...(thread.taskNumber === undefined ? {} : { taskNumber: thread.taskNumber }),
    title: thread.title,
    status: thread.activityRunStatus ?? thread.status,
    segment,
    settled: thread.settledOverride === "settled",
    archived,
    tags,
    ...(customTags === undefined ? {} : { customTags }),
    canFollowUp,
    canJoin,
    updatedAt: DateTime.formatIso(thread.updatedAt),
    updatedAtMs,
    agentId: resolvedAgentId,
    ...(agentName === undefined ? {} : { agentName }),
    latestRunId: isPeer ? null : thread.latestRunId,
    link,
    ...(snippet === undefined ? {} : { snippet }),
    searchText,
  };
}

export function buildHubTaskItem(input: {
  readonly room: HubLocalRoomSummary;
  readonly parentGroup?: HubLocalRoomSummary | undefined;
  readonly localThread?: OrchestrationV2ThreadShell | undefined;
  readonly currentUserId: string;
  readonly ownedAgentIds: ReadonlySet<string>;
  readonly pendingApprovalRoomIds: ReadonlySet<string>;
  readonly clubAgents: Readonly<Record<string, ClubAgent>>;
  readonly link?: string;
}): ClubQueryTaskItem {
  const {
    room,
    parentGroup,
    localThread,
    currentUserId,
    ownedAgentIds,
    pendingApprovalRoomIds,
    clubAgents,
    link,
  } = input;
  const taskKey = room.taskKey ?? parentGroup?.taskKey ?? undefined;
  const previousTaskKeys = dedupeStrings([
    ...(room.previousTaskKeys ?? []),
    ...(parentGroup?.previousTaskKeys ?? []),
  ]);
  const groupTaskSeq = room.groupTaskSeq ?? undefined;
  const legacyTaskCode = formatClubHubTaskCode(room, parentGroup?.taskKey ?? null) ?? undefined;
  const shortCode = formatClubHubTaskShortCode(room, parentGroup?.taskKey ?? null) ?? undefined;
  const taskCode =
    shortCode ?? formatClubTaskDisplayCode("group", room.taskNumber) ?? legacyTaskCode;
  const segment = deriveHubTaskSegment(room);
  const pendingApproval = pendingApprovalRoomIds.has(room.id);
  const relation =
    clubHubTaskRelation(room, currentUserId, ownedAgentIds) ??
    (pendingApproval ? "pending_approval" : "group");
  const settled = room.taskStatus === "done";
  const archived = room.taskStatus === "closed";
  const customTags =
    localThread?.tags && localThread.tags.length > 0 ? dedupeStrings(localThread.tags) : undefined;
  const parentGroupName = parentGroup?.name ?? undefined;
  const tags = dedupeStrings([
    ...(customTags ?? []),
    "群任务",
    SEGMENT_LABELS[segment],
    archived ? "已废弃" : undefined,
    RELATION_LABELS[relation],
    pendingApproval ? "待审批" : undefined,
    taskKey,
    parentGroupName,
  ]);
  const resolvedAgentId = room.assigneeAgentId ?? localThread?.club?.agentId ?? undefined;
  const agentName = resolvedAgentId
    ? (clubAgents[resolvedAgentId]?.name ??
      room.members.find((m) => m.actorKind === "agent" && m.actorId === resolvedAgentId)?.name ??
      undefined)
    : undefined;
  const roomTs = Date.parse(room.lastMessage?.createdAt ?? room.updatedAt);
  const localTs = localThread ? DateTime.toEpochMillis(localThread.updatedAt) : 0;
  const updatedAtMs = Math.max(Number.isFinite(roomTs) ? roomTs : 0, localTs);
  const updatedAt =
    localThread && localTs > (Number.isFinite(roomTs) ? roomTs : 0)
      ? DateTime.formatIso(localThread.updatedAt)
      : (room.lastMessage?.createdAt ?? room.updatedAt);
  const memberNames = room.members.flatMap((member) => [member.name, member.ownerName]);
  const prevCodeTerms =
    groupTaskSeq !== undefined
      ? previousTaskKeys.map((key) => `${key}-${groupTaskSeq}`)
      : previousTaskKeys;
  const searchText = [
    room.id,
    localThread?.id,
    room.name,
    room.description,
    taskCode,
    legacyTaskCode,
    taskKey,
    ...prevCodeTerms,
    room.taskNumber === null ? undefined : `#${room.taskNumber}`,
    room.taskNumber === null ? undefined : `群#${room.taskNumber}`,
    room.taskNumber === null ? undefined : `群${room.taskNumber}`,
    parentGroupName,
    resolvedAgentId,
    agentName,
    ...memberNames,
    ...(customTags ?? []),
    ...tags,
    room.lastMessage?.text,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    kind: "group",
    ...(taskCode === undefined ? {} : { taskCode }),
    ...(shortCode === undefined ? {} : { shortCode }),
    ...(localThread === undefined ? {} : { threadId: localThread.id }),
    roomId: room.id,
    ...(room.taskNumber === null ? {} : { taskNumber: room.taskNumber }),
    ...(groupTaskSeq === undefined ? {} : { groupTaskSeq }),
    ...(taskKey === undefined ? {} : { taskKey }),
    ...(previousTaskKeys.length === 0 ? {} : { previousTaskKeys }),
    ...(room.parentRoomId === null ? {} : { parentGroupId: room.parentRoomId }),
    ...(parentGroupName === undefined ? {} : { parentGroupName }),
    title: room.name ?? localThread?.title ?? taskCode ?? "群任务",
    status: deriveHubTaskStatus(room, pendingApproval),
    segment,
    settled,
    archived,
    relation,
    pendingApproval,
    tags,
    ...(customTags === undefined ? {} : { customTags }),
    canFollowUp: false,
    canJoin: false,
    updatedAt,
    updatedAtMs,
    ...(resolvedAgentId === undefined ? {} : { agentId: resolvedAgentId }),
    ...(agentName === undefined ? {} : { agentName }),
    ...(localThread === undefined ? {} : { latestRunId: localThread.latestRunId }),
    ...(link === undefined ? {} : { link }),
    ...(room.lastMessage?.text ? { snippet: room.lastMessage.text.slice(0, 200) } : {}),
    searchText,
  };
}

export function buildOrphanLocalHubTaskItem(input: {
  readonly thread: OrchestrationV2ThreadShell;
  readonly roomId: string;
  readonly nowMs: number;
  readonly agentId: string;
  readonly clubAgents: Readonly<Record<string, ClubAgent>>;
  readonly link: string;
  readonly snippet?: string;
}): ClubQueryTaskItem {
  const { thread, roomId, nowMs, agentId, clubAgents, link, snippet } = input;
  const resolvedAgentId = thread.club?.agentId ?? agentId;
  const agentName = clubAgents[resolvedAgentId]?.name;
  const segment = deriveLocalTaskSegment(thread, nowMs);
  const archived = thread.archivedAt !== null;
  const customTags = thread.tags && thread.tags.length > 0 ? dedupeStrings(thread.tags) : undefined;
  const tags = dedupeStrings([
    ...(customTags ?? []),
    "群任务",
    SEGMENT_LABELS[segment],
    archived ? "已废弃" : undefined,
  ]);
  const updatedAtMs = DateTime.toEpochMillis(thread.updatedAt);
  return {
    kind: "group",
    threadId: thread.id,
    roomId,
    title: thread.title,
    status: thread.activityRunStatus ?? thread.status,
    segment,
    settled: thread.settledOverride === "settled",
    archived,
    relation: "assist",
    tags,
    ...(customTags === undefined ? {} : { customTags }),
    canFollowUp: false,
    canJoin: false,
    updatedAt: DateTime.formatIso(thread.updatedAt),
    updatedAtMs,
    agentId: resolvedAgentId,
    ...(agentName === undefined ? {} : { agentName }),
    latestRunId: thread.latestRunId,
    link,
    ...(snippet === undefined ? {} : { snippet }),
    searchText: [thread.id, roomId, thread.title, resolvedAgentId, agentName, ...tags]
      .filter(Boolean)
      .join(" "),
  };
}

const TAG_ALIAS_MATCHERS: Readonly<Record<string, (task: ClubQueryTaskItem) => boolean>> = {
  dm: (task) => task.kind === "dm",
  personal: (task) => task.kind === "dm",
  私聊: (task) => task.kind === "dm",
  私聊任务: (task) => task.kind === "dm",
  个人: (task) => task.kind === "dm",
  个人任务: (task) => task.kind === "dm",
  group: (task) => task.kind === "group",
  hub: (task) => task.kind === "group",
  群: (task) => task.kind === "group",
  群任务: (task) => task.kind === "group",
  following: (task) => task.segment === "following",
  active: (task) => task.segment === "following",
  关注: (task) => task.segment === "following",
  关注中: (task) => task.segment === "following",
  进行中: (task) => task.segment === "following",
  later: (task) => task.segment === "later",
  snoozed: (task) => task.segment === "later",
  稍后: (task) => task.segment === "later",
  待办: (task) => task.segment === "later",
  completed: (task) => task.segment === "completed",
  done: (task) => task.segment === "completed",
  settled: (task) => task.settled,
  完成: (task) => task.segment === "completed",
  已完成: (task) => task.segment === "completed",
  archived: (task) => task.archived,
  closed: (task) => task.archived,
  废弃: (task) => task.archived,
  已废弃: (task) => task.archived,
  归档: (task) => task.archived,
  已归档: (task) => task.archived,
  mine: (task) => task.relation === "mine",
  我发起: (task) => task.relation === "mine",
  我创建的: (task) => task.relation === "mine",
  assist: (task) => task.relation === "assist",
  协办: (task) => task.relation === "assist",
  我协办: (task) => task.relation === "assist",
  pending: (task) => task.pendingApproval === true || task.relation === "pending_approval",
  approval: (task) => task.pendingApproval === true || task.relation === "pending_approval",
  pending_approval: (task) => task.pendingApproval === true || task.relation === "pending_approval",
  待审批: (task) => task.pendingApproval === true || task.relation === "pending_approval",
  待我批: (task) => task.pendingApproval === true || task.relation === "pending_approval",
};

interface PreparedTaskIndex {
  readonly rawSearchText: string;
  readonly haystack: string;
  readonly compact: string;
  readonly tagSet: ReadonlySet<string>;
  readonly parentGroupNorm: string | null;
}

const taskIndexCache = new WeakMap<ClubQueryTaskItem, PreparedTaskIndex>();

function getPreparedTaskIndex(task: ClubQueryTaskItem): PreparedTaskIndex {
  const cached = taskIndexCache.get(task);
  if (cached !== undefined && cached.rawSearchText === task.searchText) return cached;
  const haystack = task.searchText.normalize("NFKC").toLowerCase();
  const compact = haystack.replace(/\s+/gu, "");
  const tagSet = new Set<string>();
  for (const tag of task.tags) tagSet.add(normalizeClubTargetText(tag));
  if (task.previousTaskKeys) {
    for (const key of task.previousTaskKeys) tagSet.add(normalizeClubTargetText(key));
  }
  if (task.agentId) tagSet.add(normalizeClubTargetText(task.agentId));
  if (task.agentName) tagSet.add(normalizeClubTargetText(task.agentName));
  const entry: PreparedTaskIndex = {
    rawSearchText: task.searchText,
    haystack,
    compact,
    tagSet,
    parentGroupNorm: task.parentGroupName ? normalizeClubTargetText(task.parentGroupName) : null,
  };
  taskIndexCache.set(task, entry);
  return entry;
}

function matchesNormalizedClubTaskTag(task: ClubQueryTaskItem, norm: string): boolean {
  if (!norm) return true;
  const aliasMatcher = TAG_ALIAS_MATCHERS[norm];
  if (aliasMatcher) return aliasMatcher(task);
  return getPreparedTaskIndex(task).tagSet.has(norm);
}

export interface PreparedClubTaskFilter {
  readonly segment?: ClubQueryTaskItem["segment"];
  readonly groupTrimmed?: string;
  readonly groupKey?: string;
  readonly groupNorm?: string;
  readonly normalizedTags: ReadonlyArray<string>;
  readonly keywordWords: ReadonlyArray<string>;
}

/** 预编译任务筛选条件，避免在大任务列表过滤循环内重复执行 NFKC 规范化与正则分词。 */
export function prepareClubTaskFilter(input: {
  readonly segment?: ClubQueryTaskItem["segment"];
  readonly groupFilter?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly query?: string;
}): PreparedClubTaskFilter {
  const groupTrimmed = input.groupFilter?.trim() || undefined;
  const groupKey = groupTrimmed ? (normalizeClubTaskKey(groupTrimmed) ?? undefined) : undefined;
  const groupNorm = groupTrimmed ? normalizeClubTargetText(groupTrimmed) : undefined;
  const normalizedTags = (input.tags ?? [])
    .map((tag) => normalizeClubTargetText(tag))
    .filter((tag) => tag.length > 0);
  const keywordWords = input.query
    ? input.query.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean)
    : [];
  return {
    ...(input.segment === undefined ? {} : { segment: input.segment }),
    ...(groupTrimmed === undefined ? {} : { groupTrimmed }),
    ...(groupKey === undefined ? {} : { groupKey }),
    ...(groupNorm === undefined ? {} : { groupNorm }),
    normalizedTags,
    keywordWords,
  };
}

export function matchesPreparedClubTaskFilter(
  task: ClubQueryTaskItem,
  filter: PreparedClubTaskFilter,
): boolean {
  if (filter.segment !== undefined && task.segment !== filter.segment) return false;
  if (filter.groupTrimmed !== undefined) {
    if (task.kind !== "group") return false;
    const matchedGroup =
      task.parentGroupId === filter.groupTrimmed ||
      task.roomId === filter.groupTrimmed ||
      (filter.groupKey !== undefined &&
        (task.taskKey === filter.groupKey ||
          task.previousTaskKeys?.includes(filter.groupKey) === true)) ||
      (filter.groupNorm !== undefined &&
        getPreparedTaskIndex(task).parentGroupNorm?.includes(filter.groupNorm) === true);
    if (!matchedGroup) return false;
  }
  for (let i = 0; i < filter.normalizedTags.length; i++) {
    if (!matchesNormalizedClubTaskTag(task, filter.normalizedTags[i]!)) return false;
  }
  if (filter.keywordWords.length > 0) {
    const { haystack, compact } = getPreparedTaskIndex(task);
    for (let i = 0; i < filter.keywordWords.length; i++) {
      const word = filter.keywordWords[i]!;
      if (!haystack.includes(word) && !compact.includes(word)) return false;
    }
  }
  return true;
}

/** 返回匹配优先级分数（0 表示未命中，数值越大越精确），确保同号场景不互相遮蔽且精确命中排前。 */
export function scoreClubTaskCodeMatch(
  task: ClubQueryTaskItem,
  parsed: ParsedClubTaskCodeQuery,
): number {
  switch (parsed.kind) {
    case "dm":
      return task.kind === "dm" && task.taskNumber === parsed.taskNumber ? 100 : 0;
    case "group_key":
      if (task.kind !== "group" || task.groupTaskSeq !== parsed.groupTaskSeq) return 0;
      if (task.taskKey === parsed.taskKey) return 100;
      if (task.previousTaskKeys?.includes(parsed.taskKey)) return 90;
      return 0;
    case "hub_legacy":
      if (task.kind !== "group") return 0;
      if (task.taskNumber === parsed.taskNumber) return 100;
      if (task.groupTaskSeq === parsed.taskNumber) return 80;
      return 0;
    case "ambiguous_number":
      if (task.kind === "dm" && task.taskNumber === parsed.taskNumber) return 100;
      if (task.kind === "group" && task.taskNumber === parsed.taskNumber) return 95;
      if (task.kind === "group" && task.groupTaskSeq === parsed.taskNumber) return 85;
      return 0;
  }
}

export function matchesClubTaskKeyword(task: ClubQueryTaskItem, query: string): boolean {
  const words = query.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const { haystack, compact } = getPreparedTaskIndex(task);
  return words.every((word) => haystack.includes(word) || compact.includes(word));
}

export type HubTaskRoomResolveResult =
  | { readonly ok: true; readonly room: HubRoomWithMembers }
  | {
      readonly ok: false;
      readonly reason: "task_not_found" | "task_ambiguous";
      readonly candidates: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly taskCode?: string;
        readonly shortCode?: string;
      }>;
    };

/** 按任务编码（群任务 #16 / CLUB-16 / 群#16 / LEASE-1）或任务名称从已加入群任务房中解析唯一目标。 */
export function resolveJoinedHubTaskRoom(
  query: string,
  rooms: ReadonlyArray<HubRoomWithMembers>,
  options?: {
    readonly allowSubstring?: boolean;
    readonly requireParentGroup?: boolean;
  },
): HubTaskRoomResolveResult {
  const allowSubstring = options?.allowSubstring ?? true;
  const requireParentGroup = options?.requireParentGroup ?? false;
  const groupKeyById = new Map(
    rooms.filter((room) => room.kind === "group").map((room) => [room.id, room] as const),
  );
  const taskRooms = rooms.filter(
    (room) => room.kind === "task" && (!requireParentGroup || room.parentRoomId !== null),
  );
  const formatCandidate = (room: HubRoomWithMembers) => {
    const parent = room.parentRoomId ? groupKeyById.get(room.parentRoomId) : undefined;
    const parentTaskKey = parent?.taskKey ?? null;
    const shortCode = formatClubHubTaskShortCode(room, parentTaskKey) ?? undefined;
    const taskCode =
      shortCode ??
      formatClubTaskDisplayCode("group", room.taskNumber) ??
      formatClubHubTaskCode(room, parentTaskKey) ??
      undefined;
    return {
      id: room.id,
      name: room.name ?? taskCode ?? room.id,
      ...(taskCode === undefined ? {} : { taskCode }),
      ...(shortCode === undefined ? {} : { shortCode }),
    };
  };

  const trimmed = query.trim();
  const parsed = parseClubTaskCodeQuery(trimmed);
  if (parsed && (parsed.kind === "group_key" || parsed.kind === "hub_legacy")) {
    const scored = taskRooms
      .map((room) => {
        const parent = room.parentRoomId ? groupKeyById.get(room.parentRoomId) : undefined;
        const taskKey = room.taskKey ?? parent?.taskKey ?? undefined;
        const effectiveSeq = room.groupTaskSeq ?? undefined;
        const previousTaskKeys = dedupeStrings([
          ...(room.previousTaskKeys ?? []),
          ...(parent?.previousTaskKeys ?? []),
        ]);
        let score = 0;
        if (parsed.kind === "group_key" && effectiveSeq === parsed.groupTaskSeq) {
          if (taskKey === parsed.taskKey) score = 100;
          else if (previousTaskKeys.includes(parsed.taskKey)) score = 90;
        } else if (parsed.kind === "hub_legacy") {
          if (room.taskNumber === parsed.taskNumber) score = 100;
          else if (room.groupTaskSeq === parsed.taskNumber) score = 80;
        }
        return score > 0 ? { room, score } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .toSorted((left, right) => right.score - left.score);

    if (scored.length === 1) return { ok: true, room: scored[0]!.room };
    if (scored.length > 1) {
      const topScore = scored[0]!.score;
      const topMatches = scored.filter((item) => item.score === topScore);
      if (topMatches.length === 1) return { ok: true, room: topMatches[0]!.room };
      return {
        ok: false,
        reason: "task_ambiguous",
        candidates: topMatches.map(({ room }) => formatCandidate(room)),
      };
    }
    return { ok: false, reason: "task_not_found", candidates: [] };
  }

  const normQuery = normalizeClubTargetText(trimmed);
  if (!normQuery) return { ok: false, reason: "task_not_found", candidates: [] };
  const exact = taskRooms.filter(
    (room) => room.name && normalizeClubTargetText(room.name) === normQuery,
  );
  if (exact.length === 1) return { ok: true, room: exact[0]! };
  if (exact.length > 1) {
    return { ok: false, reason: "task_ambiguous", candidates: exact.map(formatCandidate) };
  }
  const substring = taskRooms.filter(
    (room) => room.name && normalizeClubTargetText(room.name).includes(normQuery),
  );
  if (substring.length === 1 && allowSubstring) return { ok: true, room: substring[0]! };
  if (substring.length > 1) {
    return {
      ok: false,
      reason: "task_ambiguous",
      candidates: substring.slice(0, 10).map(formatCandidate),
    };
  }
  return {
    ok: false,
    reason: "task_not_found",
    candidates: substring.slice(0, 10).map(formatCandidate),
  };
}

export function serializeClubQueryTaskItem(task: ClubQueryTaskItem) {
  return {
    kind: task.kind,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    ...(task.project ? { project: task.project } : {}),
    ...(task.relatedProjects ? { relatedProjects: task.relatedProjects } : {}),
    ...(task.taskCode === undefined ? {} : { taskCode: task.taskCode }),
    ...(task.shortCode === undefined ? {} : { shortCode: task.shortCode }),
    ...(task.threadId === undefined ? {} : { threadId: task.threadId }),
    ...(task.roomId === undefined ? {} : { roomId: task.roomId }),
    ...(task.taskNumber === undefined ? {} : { taskNumber: task.taskNumber }),
    ...(task.groupTaskSeq === undefined ? {} : { groupTaskSeq: task.groupTaskSeq }),
    ...(task.taskKey === undefined ? {} : { taskKey: task.taskKey }),
    ...(task.parentGroupId === undefined ? {} : { parentGroupId: task.parentGroupId }),
    ...(task.parentGroupName === undefined ? {} : { parentGroupName: task.parentGroupName }),
    title: task.title,
    status: task.status,
    segment: task.segment,
    settled: task.settled,
    archived: task.archived,
    ...(task.relation === undefined ? {} : { relation: task.relation }),
    tags: [...task.tags],
    ...(task.customTags === undefined ? {} : { customTags: [...task.customTags] }),
    canFollowUp: task.canFollowUp,
    canJoin: task.canJoin,
    updatedAt: task.updatedAt,
    ...(task.agentId === undefined ? {} : { agentId: task.agentId }),
    ...(task.latestRunId === undefined ? {} : { latestRunId: task.latestRunId }),
    ...(task.link === undefined ? {} : { link: task.link }),
    ...(task.snippet === undefined ? {} : { snippet: task.snippet }),
  };
}
