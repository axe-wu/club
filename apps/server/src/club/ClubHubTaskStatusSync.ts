import { extractClubHubTaskRoomId } from "@t3tools/shared/clubHubTask";
import {
  CommandId,
  type HubNodeServerFrame,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ClubTaskCommand } from "./ClubTaskLifecycle.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

export type HubTaskStatusFrame = Extract<HubNodeServerFrame, { type: "task.status" }>;

type TaskShell = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "club"
  | "projectId"
  | "deletedAt"
  | "archivedAt"
  | "settledOverride"
  | "activeRunId"
  | "linkOrigin"
  | "lineage"
>;

/** 本机与该群任务对应的负责 Agent 任务线程（Hub 派发线程或挂到群里的私聊任务）。 */
export function findLocalHubTaskThreads<T extends TaskShell>(
  threads: ReadonlyArray<T>,
  frame: Pick<HubTaskStatusFrame, "roomId" | "agentId">,
): T[] {
  return threads.filter(
    (thread) =>
      thread.deletedAt === null &&
      thread.linkOrigin === undefined &&
      thread.lineage.relationshipToParent !== "subagent" &&
      thread.lineage.sideChat !== true &&
      thread.club?.kind === "task" &&
      thread.club.agentId === frame.agentId &&
      extractClubHubTaskRoomId(thread) === frame.roomId,
  );
}

export function localTaskCommandsForHubStatus(
  thread: Pick<TaskShell, "id" | "archivedAt" | "settledOverride">,
  taskStatus: HubTaskStatusFrame["taskStatus"],
): Array<ClubTaskCommand["type"]> {
  // 只比对显式验收与归档，不看自动结算；已一致时返回空，Hub 重连补发不会重复执行。
  const archived = thread.archivedAt !== null;
  const settled = thread.settledOverride === "settled";
  switch (taskStatus) {
    case "done":
      return [
        ...(archived ? (["thread.unarchive"] as const) : []),
        ...(settled ? [] : (["thread.settle"] as const)),
      ];
    case "closed":
      return archived ? [] : ["thread.archive"];
    case "open":
      return [
        ...(archived ? (["thread.unarchive"] as const) : []),
        ...(settled ? (["thread.unsettle"] as const) : []),
      ];
  }
}

/**
 * 按 Hub 下发的 task.status 同步本机任务线程：验收结算、废弃归档、重开恢复。
 * 负责 Agent 收尾时本轮可能还在收口，结算等这一轮完成后再执行。
 */
export const applyHubTaskStatus = Effect.fn("ClubHubTaskStatusSync.apply")(function* (
  threads: Pick<
    ThreadManagementServiceShape,
    "getShellSnapshot" | "clubTaskCommand" | "clubTaskCommandAfterRun"
  >,
  frame: HubTaskStatusFrame,
) {
  const snapshot = yield* threads.getShellSnapshot();
  const targets = findLocalHubTaskThreads(
    [...snapshot.threads, ...snapshot.archivedThreads],
    frame,
  );
  // 同一任务可能反复验收、重开，命令号带上收到的时间，避免被当作已处理的旧命令。
  const receivedAt = yield* Clock.currentTimeMillis;
  for (const thread of targets) {
    for (const type of localTaskCommandsForHubStatus(thread, frame.taskStatus)) {
      const command = {
        type,
        threadId: thread.id,
        commandId: CommandId.make(`club-hub-status:${thread.id}:${type}:${receivedAt}`),
        ...(type === "thread.unsettle" ? { reason: "user" as const } : {}),
      } as ClubTaskCommand;
      if (type === "thread.settle" && thread.activeRunId !== null) {
        yield* threads.clubTaskCommandAfterRun(command, thread, thread.activeRunId);
        continue;
      }
      yield* threads.clubTaskCommand(command, thread).pipe(
        Effect.catch((error) =>
          Effect.logWarning("按 Hub 同步本机任务状态失败", {
            roomId: frame.roomId,
            threadId: thread.id,
            type,
            error,
          }),
        ),
      );
    }
  }
});
