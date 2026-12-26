import type { ClubTaskStatusKey } from "./clubTaskLabels.ts";
import { compareClubTaskRowsDesc } from "./clubTaskPresentation.ts";
import {
  isClubTaskMonitoring,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "./state/models.ts";
import { effectiveSnoozed } from "./state/threadSettled.ts";

// 本地任务的分段与状态推导、任务列表行合并规则，桌面/网页与手机共用同一口径。

/** 复用 T3 的 snoozedUntil 承载「稍后」搁置状态，避免另建状态字段。 */
export const CLUB_LATER_SNOOZE_UNTIL = "2099-12-31T00:00:00.000Z";

export interface ClubTaskIdentity {
  readonly club?: EnvironmentThreadShell["club"];
  readonly deletedAt: unknown;
  readonly delegatedFrom?: unknown | null;
  readonly lineage?: {
    readonly relationshipToParent: string | null;
    readonly sideChat?: boolean | undefined;
  } | null;
}

// Provider-native subagents inherit parent `club` metadata for workspace routing,
// so task lists and badges must also exclude subagent, delegated, and side-chat lineage.
export function isTopLevelClubTask<T extends ClubTaskIdentity>(
  thread: T,
): thread is T & {
  readonly club: Extract<NonNullable<T["club"]>, { readonly kind: "task" }>;
} {
  return (
    thread.club?.kind === "task" &&
    thread.deletedAt === null &&
    thread.lineage?.relationshipToParent !== "subagent" &&
    thread.lineage?.sideChat !== true &&
    thread.delegatedFrom == null
  );
}

function isTopLevelClubParticipant<T extends ClubTaskIdentity>(
  thread: T,
): thread is T & {
  readonly club: Extract<NonNullable<T["club"]>, { readonly kind: "participant" }>;
} {
  return (
    thread.club?.kind === "participant" &&
    thread.deletedAt === null &&
    thread.lineage?.relationshipToParent !== "subagent" &&
    thread.lineage?.sideChat !== true &&
    thread.delegatedFrom == null
  );
}

export function isTopLevelClubParticipantOf(
  candidate: EnvironmentThreadShell,
  environmentId: EnvironmentThreadShell["environmentId"],
  taskThreadId: EnvironmentThreadShell["id"],
): boolean {
  return (
    candidate.environmentId === environmentId &&
    isTopLevelClubParticipant(candidate) &&
    candidate.club.sourceThreadId === taskThreadId
  );
}

/** 协作者在主任务待审批区有可渲染卡片（自身审批/提问，或子代理审批）。 */
export function hasPendingClubParticipantCard(
  participant: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
  >,
): boolean {
  return (
    participant.hasPendingApprovals ||
    participant.hasPendingUserInput ||
    participant.pendingSubagentRequest === "approval"
  );
}

export function clubTaskParticipantKey(environmentId: string, taskThreadId: string): string {
  return `${environmentId}:${taskThreadId}`;
}

/** 一次扫描线程列表，按任务 key 归集全部未删除顶层协作者（participant）线程，排除继承 club 元数据的子代理。 */
export function collectClubTaskParticipantsMap(
  allThreads: Iterable<EnvironmentThreadShell>,
): ReadonlyMap<string, ReadonlyArray<EnvironmentThreadShell>> {
  const byTask = new Map<string, EnvironmentThreadShell[]>();
  for (const candidate of allThreads) {
    if (!isTopLevelClubParticipant(candidate) || candidate.club.sourceThreadId === undefined) {
      continue;
    }
    const key = clubTaskParticipantKey(candidate.environmentId, candidate.club.sourceThreadId);
    const list = byTask.get(key);
    if (list) list.push(candidate);
    else byTask.set(key, [candidate]);
  }
  return byTask;
}

export function resolveClubTaskParticipants(
  task: Pick<EnvironmentThreadShell, "id" | "environmentId">,
  allThreads: Iterable<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  const participants: EnvironmentThreadShell[] = [];
  for (const candidate of allThreads) {
    if (isTopLevelClubParticipantOf(candidate, task.environmentId, task.id)) {
      participants.push(candidate);
    }
  }
  return participants;
}

function isParticipantActive(participant: EnvironmentThreadShell): boolean {
  return threadRuntimeIsActive(participant.runtime);
}

export function isClubTaskAnyActive(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): boolean {
  return threadRuntimeIsActive(task.runtime) || (participants?.some(isParticipantActive) ?? false);
}

export function isClubTaskUnstarted(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): boolean {
  return (
    task.latestRun === null &&
    task.latestUserMessageAt === null &&
    (task.source.latestVisibleMessage === null ||
      task.source.latestVisibleMessage.role === "user") &&
    !isClubTaskAnyActive(task, participants) &&
    !isClubTaskMonitoring(task) &&
    !(participants?.some(isClubTaskMonitoring) ?? false)
  );
}

export function isClubTaskLaterSnoozed(
  task: EnvironmentThreadShell,
  options?: { readonly now?: string },
): boolean {
  // 未传入时刻时按当前时间判断（与原各端实现一致）。
  // @effect-diagnostics-next-line globalDate:off
  return effectiveSnoozed(task, { now: options?.now ?? new Date().toISOString() });
}

/** 三段口径：关注中 / 稍后（未开始或稍后处理）/ 已完成（已验收或已废弃）。 */
export function clubTaskSegment(
  task: EnvironmentThreadShell,
  options?: {
    readonly now?: string;
    readonly participants?: ReadonlyArray<EnvironmentThreadShell> | undefined;
  },
): "following" | "later" | "completed" {
  if (task.settledOverride === "settled" || task.archivedAt !== null) return "completed";
  if (isClubTaskUnstarted(task, options?.participants)) return "later";
  if (isClubTaskLaterSnoozed(task, options)) return "later";
  return "following";
}

/** 线程运行态（与侧栏会话行同一口径）。 */
export type ClubThreadRuntimeStatus =
  | "approval"
  | "input"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export interface ClubThreadRuntimeStatusInput {
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"];
  readonly pendingGuestMessageCount?: number | undefined;
  readonly runtime: {
    readonly status: string;
    readonly lastErrorClass?: string | null | undefined;
  } | null;
  readonly blockedOnThreadWait?: boolean | undefined;
}

const ACTIVE_RUNTIME_STATUSES = new Set(["queued", "starting", "running", "waiting"]);

export function resolveClubThreadRuntimeStatus(
  thread: ClubThreadRuntimeStatusInput,
): ClubThreadRuntimeStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (thread.runtime != null && ACTIVE_RUNTIME_STATUSES.has(thread.runtime.status)) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

type ClubSingleThreadStatus = ClubThreadRuntimeStatus | "auth-refresh";

function resolveSingleThreadTaskStatus(thread: EnvironmentThreadShell): ClubSingleThreadStatus {
  if (thread.source.pendingRuntimeRequest?.kind === "auth_refresh") return "auth-refresh";
  const status = resolveClubThreadRuntimeStatus(thread);
  if (status === "waiting") {
    if (thread.runtime?.status === "running") {
      return thread.blockedOnThreadWait ? "waiting" : "working";
    }
    return isClubTaskMonitoring(thread) ? "waiting" : "ready";
  }
  if (status === "ready" && isClubTaskMonitoring(thread)) {
    return "waiting";
  }
  return status;
}

const PARTICIPANT_PROMOTE_RANK: Partial<Record<ClubSingleThreadStatus, number>> = {
  "auth-refresh": 7,
  approval: 6,
  input: 5,
  request: 5,
  working: 4,
  preparing: 3,
  failed: 2,
  limited: 2,
  waiting: 1,
};

const HUMAN_ATTENTION_STATUSES = new Set<ClubSingleThreadStatus>([
  "auth-refresh",
  "approval",
  "input",
  "request",
]);

function resolveClubTaskPromotedStatus(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): {
  readonly status: ClubSingleThreadStatus;
  readonly participant: EnvironmentThreadShell | null;
} {
  const primary = resolveSingleThreadTaskStatus(task);
  if (!participants || participants.length === 0) {
    return { status: primary, participant: null };
  }

  let bestRank = PARTICIPANT_PROMOTE_RANK[primary] ?? 0;
  let promoted: ClubSingleThreadStatus = primary;
  let winner: EnvironmentThreadShell | null = null;
  for (const participant of participants) {
    const candidate = resolveSingleThreadTaskStatus(participant);
    if (candidate === "waiting" && (primary === "failed" || primary === "limited")) {
      continue;
    }
    const rank = PARTICIPANT_PROMOTE_RANK[candidate] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      promoted = candidate;
      winner = participant;
    }
  }
  return { status: promoted, participant: winner };
}

/** 本地任务状态键（含协作者状态提升）。 */
export function clubTaskStatusKey(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): ClubTaskStatusKey {
  if (task.settledOverride === "settled") return "done";
  if (task.archivedAt !== null) return "closed";
  if (task.source.pendingRuntimeRequest?.kind === "auth_refresh") return "auth-refresh";
  if (isClubTaskUnstarted(task, participants)) return "idle";
  return resolveClubTaskPromotedStatus(task, participants).status;
}

/** 若任务因协作者等待人工介入（重新登录/待审批/待确认/待处理）而提升状态，返回该协作者线程；否则返回 null。 */
export function resolveClubTaskAttentionParticipant(
  task: EnvironmentThreadShell,
  participants?: ReadonlyArray<EnvironmentThreadShell>,
): EnvironmentThreadShell | null {
  if (task.settledOverride === "settled" || task.archivedAt !== null) return null;
  if (task.source.pendingRuntimeRequest?.kind === "auth_refresh") return null;
  if (isClubTaskUnstarted(task, participants)) return null;
  const promoted = resolveClubTaskPromotedStatus(task, participants);
  return promoted.participant !== null && HUMAN_ATTENTION_STATUSES.has(promoted.status)
    ? promoted.participant
    : null;
}

/** 任务列表行至少带稳定 key 与用于排序的最近动态时间。 */
export interface ClubTaskRowOrder {
  readonly key: string;
  readonly timestamp: string;
}

/**
 * 任务列表行：本地任务与群任务各自映射成行（返回 null 表示不列出），合在一起按最近动态倒序，
 * 同一时间按 key 稳定排序。行的 key 与内容由调用方决定，以保持各端现有的行 key 与展示字段。
 */
export function buildClubTaskRows<
  L,
  H,
  LR extends ClubTaskRowOrder,
  HR extends ClubTaskRowOrder,
>(input: {
  readonly localTasks: Iterable<L>;
  readonly localRow: (task: L) => LR | null;
  readonly hubTasks: Iterable<H>;
  readonly hubRow: (room: H) => HR | null;
}): Array<LR | HR> {
  const rows: Array<LR | HR> = [];
  for (const task of input.localTasks) {
    const row = input.localRow(task);
    if (row) rows.push(row);
  }
  for (const room of input.hubTasks) {
    const row = input.hubRow(room);
    if (row) rows.push(row);
  }
  return rows.sort(compareClubTaskRowsDesc);
}
