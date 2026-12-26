import type { HubRoom } from "@t3tools/contracts";
import {
  extractClubHubTaskRoomId,
  type ClubHubTaskThreadLike,
} from "@t3tools/client-runtime/club-hub-tasks";
import { formatClubHubTaskShortCode } from "@t3tools/shared/clubTaskCode";

export interface ClubTaskHeaderCode {
  readonly kind: "local" | "group";
  readonly taskNumber: number | null;
  /** 群任务每群唯一编号（如 `CLUB-16`），优先于 taskNumber 展示。 */
  readonly taskCode: string | null;
}

/**
 * 任务详情头部的编号：线程是群任务主责 Agent 的主会话时优先显示每群唯一编号（如 `CLUB-16`），
 * 缺短码/群内序号时回退「群任务 #N」（Hub taskNumber）；
 * 否则（个人任务、协作者会话、房间未同步或缺 Hub 编号）显示本地「任务 #N」。
 */
export function resolveClubTaskHeaderCode(input: {
  readonly thread: ClubHubTaskThreadLike;
  readonly localTaskNumber: number | null | undefined;
  readonly hubRoomsById: ReadonlyMap<
    string,
    Pick<HubRoom, "id" | "kind" | "taskNumber" | "assigneeAgentId"> &
      Partial<Pick<HubRoom, "taskKey" | "groupTaskSeq" | "parentRoomId">>
  >;
}): ClubTaskHeaderCode {
  const local: ClubTaskHeaderCode = {
    kind: "local",
    taskNumber: input.localTaskNumber ?? null,
    taskCode: null,
  };
  const roomId = extractClubHubTaskRoomId(input.thread);
  if (roomId === null) return local;
  const room = input.hubRoomsById.get(roomId);
  if (room === undefined || room.kind !== "task") return local;
  if (room.assigneeAgentId !== null && input.thread.club?.agentId !== room.assigneeAgentId) {
    return local;
  }
  const parentRoom =
    room.parentRoomId != null ? input.hubRoomsById.get(room.parentRoomId) : undefined;
  const shortCode = formatClubHubTaskShortCode(room, parentRoom?.taskKey ?? null);
  if (shortCode === null && room.taskNumber == null) return local;
  return { kind: "group", taskNumber: room.taskNumber, taskCode: shortCode };
}

/** Keep tasks with identical titles distinguishable when selecting a reference. */
export function clubTaskReferenceLabel(item: {
  readonly title: string;
  readonly taskCode: string;
}) {
  return item.title.includes(item.taskCode) ? item.title : `${item.taskCode} ${item.title}`;
}
