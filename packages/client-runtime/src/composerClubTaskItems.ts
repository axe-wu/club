import {
  ThreadId,
  type ClubTaskContextMetadata,
  type EnvironmentId,
  type HubLocalRoomSummary,
  type ThreadContextRecord,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  extractClubHubTaskRoomId,
  filterPersonalClubHubTasks,
  type ClubHubTaskApprovalLike,
} from "./clubHubTasks.ts";
import { formatClubHubRoomTaskCode, formatClubTaskCode } from "./clubTaskCode.ts";
import {
  compareClubTaskRowsDesc,
  resolveClubHubTaskActivityTimestamp,
  resolveClubLocalTaskActivityTimestamp,
} from "./clubTaskPresentation.ts";
import {
  clubTaskParticipantKey,
  clubTaskSegment,
  collectClubTaskParticipantsMap,
  isTopLevelClubTask,
} from "./clubTaskState.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const COMPOSER_CLUB_TASK_RESULT_LIMIT = 12;
const SUMMARY_MAX_CHARS = 320;

export interface ComposerClubTaskItem {
  readonly id: string;
  readonly type: "club-task";
  readonly taskKind: "dm" | "group";
  readonly taskCode: string;
  readonly taskNumber?: number | undefined;
  readonly title: string;
  readonly label: string;
  readonly description: string;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly roomId?: string | undefined;
  readonly summary?: string | undefined;
  readonly deliverables?: ReadonlyArray<string> | undefined;
}

type TaskMatch = Omit<ComposerClubTaskItem, "environmentId"> & {
  readonly environmentId: EnvironmentId | null;
};
interface InternalTaskCandidate {
  readonly key: string;
  readonly timestamp: string;
  readonly item: TaskMatch;
  readonly searchCode: string;
  readonly searchNumber: string;
  readonly searchTitle: string;
}

function normalizeQuery(raw: string): string {
  return raw.normalize("NFKC").trim().toLowerCase();
}

function cleanSnippet(
  raw: string | null | undefined,
  maxChars = SUMMARY_MAX_CHARS,
): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1)}…` : normalized;
}

function summarizePullRequests(
  pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined,
): string[] {
  if (!pullRequests || pullRequests.length === 0) return [];
  const results: string[] = [];
  for (const pr of pullRequests.slice(0, 6)) {
    const label = pr.repository ? `${pr.repository}#${pr.number}` : `PR #${pr.number}`;
    results.push(pr.url ? `${label} (${pr.url})` : label);
  }
  return results;
}

function scoreTaskCandidate(candidate: InternalTaskCandidate, query: string): number {
  if (query.length === 0) return 1;
  const stripped = query.startsWith("#") ? query.slice(1) : query;
  if (!stripped) return 1;
  if (candidate.searchCode === stripped || candidate.searchNumber === stripped) return 100;
  if (candidate.searchCode.startsWith(stripped) || candidate.searchNumber.startsWith(stripped)) {
    return 80;
  }
  if (candidate.searchCode.includes(stripped)) return 60;
  if (candidate.searchTitle.includes(stripped)) return 40;
  return 0;
}

/**
 * Matches only "following" (关注中) Club tasks — both local personal tasks (`任务 #N`) and
 * visible group tasks (`CLUB-16`) — strictly in memory with zero network calls.
 */
type TaskMatchInput = {
  readonly localThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly hubRooms: ReadonlyArray<HubLocalRoomSummary>;
  readonly currentEnvironmentId: EnvironmentId | null;
  readonly currentUserId: string | null;
  readonly ownedAgentIds?: ReadonlySet<string> | undefined;
  readonly pendingApprovals?: ReadonlyArray<ClubHubTaskApprovalLike> | undefined;
  readonly excludeThreadId?: ThreadId | null | undefined;
  readonly excludeRoomId?: string | null | undefined;
  readonly query: string;
  readonly limit?: number | undefined;
  readonly now?: string | undefined;
};
// Hub chat inserts a text label and doesn't need a machine. Only an environment
// composer can turn a match into a structured ThreadContextRecord.
export function matchComposerClubTaskItems(
  input: TaskMatchInput & { currentEnvironmentId: EnvironmentId },
  resolve?: MFunctionType,
): ComposerClubTaskItem[];
export function matchComposerClubTaskItems(
  input: TaskMatchInput,
  resolve?: MFunctionType,
): TaskMatch[];
export function matchComposerClubTaskItems(
  input: TaskMatchInput,
  resolve: MFunctionType = mFallback,
): TaskMatch[] {
  const limit = input.limit ?? COMPOSER_CLUB_TASK_RESULT_LIMIT;
  const query = normalizeQuery(input.query);
  const participantsByTask = collectClubTaskParticipantsMap(input.localThreads);
  const hubRoomsById = new Map<string, HubLocalRoomSummary>();
  for (const room of input.hubRooms) {
    hubRoomsById.set(room.id, room);
  }

  const candidates: InternalTaskCandidate[] = [];
  const coveredHubRoomIds = new Set<string>();

  // 1. Local top-level Club tasks in the "following" segment (plus local threads backing a group task).
  for (const thread of input.localThreads) {
    if (!isTopLevelClubTask(thread)) continue;
    const participants = participantsByTask.get(
      clubTaskParticipantKey(thread.environmentId, thread.id),
    );
    const hubRoomId = extractClubHubTaskRoomId(thread);
    const hubRoom = hubRoomId ? (hubRoomsById.get(hubRoomId) ?? null) : null;
    if (hubRoomId) coveredHubRoomIds.add(hubRoomId);

    // Exclude current thread/room from self-reference.
    if (
      (input.excludeThreadId && thread.id === input.excludeThreadId) ||
      (input.excludeRoomId && hubRoomId === input.excludeRoomId)
    ) {
      continue;
    }

    // Strict "following" filter.
    if (hubRoom) {
      if (hubRoom.hidden || hubRoom.taskStatus === "done" || hubRoom.taskStatus === "closed") {
        continue;
      }
    } else if (
      clubTaskSegment(thread, { participants, ...(input.now ? { now: input.now } : {}) }) !==
      "following"
    ) {
      continue;
    }

    const isGroup = hubRoom !== null || hubRoomId !== null;
    const parentRoom = hubRoom?.parentRoomId ? hubRoomsById.get(hubRoom.parentRoomId) : undefined;
    const taskCode = isGroup
      ? ((hubRoom ? formatClubHubRoomTaskCode(hubRoom, resolve, parentRoom?.taskKey) : null) ??
        resolve(msg("Group task")))
      : (formatClubTaskCode("local", thread.source.taskNumber, resolve) ?? resolve(msg("Task")));

    const title = (hubRoom?.name?.trim() || thread.title.trim() || taskCode).trim();
    const summary = cleanSnippet(
      hubRoom?.lastMessage?.text ?? thread.source.latestVisibleMessage?.text,
    );
    const deliverables = summarizePullRequests(thread.source.pullRequests);
    const timestamp = resolveClubLocalTaskActivityTimestamp(thread, hubRoom);

    const item: TaskMatch = {
      id: hubRoomId
        ? `club-task:hub:${hubRoomId}`
        : `club-task:local:${thread.environmentId}:${thread.id}`,
      type: "club-task",
      taskKind: isGroup ? "group" : "dm",
      taskCode,
      ...(isGroup
        ? hubRoom?.taskNumber
          ? { taskNumber: hubRoom.taskNumber }
          : {}
        : thread.source.taskNumber
          ? { taskNumber: thread.source.taskNumber }
          : {}),
      title,
      label: title,
      description: summary ?? (parentRoom?.name?.trim() || ""),
      environmentId: thread.environmentId,
      threadId: thread.id,
      ...(hubRoomId ? { roomId: hubRoomId } : {}),
      ...(summary ? { summary } : {}),
      ...(deliverables.length > 0 ? { deliverables } : {}),
    };

    const numberPart = isGroup
      ? String(hubRoom?.groupTaskSeq ?? hubRoom?.taskNumber ?? "")
      : String(thread.source.taskNumber ?? "");

    candidates.push({
      key: item.id,
      timestamp,
      item,
      searchCode: normalizeQuery(taskCode),
      searchNumber: numberPart,
      searchTitle: normalizeQuery(title),
    });
  }

  // 2. Visible group tasks not backed by a local thread, strictly in "following" state (open).
  const personalHubTasks = filterPersonalClubHubTasks({
    hubRooms: input.hubRooms,
    currentUserId: input.currentUserId,
    ownedAgentIds: input.ownedAgentIds,
    pendingApprovals: input.pendingApprovals,
    coveredRoomIds: coveredHubRoomIds,
  });

  for (const room of personalHubTasks) {
    if (room.hidden || room.taskStatus === "done" || room.taskStatus === "closed") continue;
    if (input.excludeRoomId && room.id === input.excludeRoomId) continue;

    const parentRoom = room.parentRoomId ? hubRoomsById.get(room.parentRoomId) : undefined;
    const taskCode =
      formatClubHubRoomTaskCode(room, resolve, parentRoom?.taskKey) ?? resolve(msg("Group task"));
    const title = (room.name?.trim() || taskCode).trim();
    const summary = cleanSnippet(room.lastMessage?.text);
    const timestamp = resolveClubHubTaskActivityTimestamp(room);

    const item: TaskMatch = {
      id: `club-task:hub:${room.id}`,
      type: "club-task",
      taskKind: "group",
      taskCode,
      ...(room.taskNumber ? { taskNumber: room.taskNumber } : {}),
      title,
      label: title,
      description: summary ?? (parentRoom?.name?.trim() || ""),
      environmentId: input.currentEnvironmentId,
      roomId: room.id,
      ...(summary ? { summary } : {}),
    };

    candidates.push({
      key: item.id,
      timestamp,
      item,
      searchCode: normalizeQuery(taskCode),
      searchNumber: String(room.groupTaskSeq ?? room.taskNumber ?? ""),
      searchTitle: normalizeQuery(title),
    });
  }

  const scored: Array<{ readonly candidate: InternalTaskCandidate; readonly score: number }> = [];
  for (const candidate of candidates) {
    const score = scoreTaskCandidate(candidate, query);
    if (score > 0) scored.push({ candidate, score });
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return compareClubTaskRowsDesc(left.candidate, right.candidate);
  });

  return scored.slice(0, limit).map((entry) => entry.candidate.item);
}

/**
 * Builds the canonical `ThreadContextRecord` carrying structured Club task metadata
 * (title, taskCode, latest conclusion summary, and deliverables index).
 * Called lazily only when the user actually selects a task from the `#` menu.
 */
export function buildClubTaskContextRecord(item: ComposerClubTaskItem): ThreadContextRecord {
  const threadId = item.threadId ?? ThreadId.make(`hub:${item.roomId ?? item.id}`);
  const clubTask: ClubTaskContextMetadata = {
    taskKind: item.taskKind,
    taskCode: item.taskCode,
    ...(item.roomId ? { roomId: item.roomId } : {}),
    ...(item.summary ? { summary: item.summary } : {}),
    ...(item.deliverables && item.deliverables.length > 0
      ? { deliverables: [...item.deliverables] }
      : {}),
  };
  return threadContextRecord({ environmentId: item.environmentId, threadId }, item.title, clubTask);
}
