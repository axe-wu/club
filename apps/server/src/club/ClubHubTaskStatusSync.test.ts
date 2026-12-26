import { RunId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type { ClubTaskCommand } from "./ClubTaskLifecycle.ts";
import {
  applyHubTaskStatus,
  findLocalHubTaskThreads,
  localTaskCommandsForHubStatus,
} from "./ClubHubTaskStatusSync.ts";

const ARCHIVED_AT = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const task = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(ThreadId.make(id), { activeRunId: null }),
  club: { kind: "task", agentId: "agent-1" },
  ...overrides,
});

describe("ClubHubTaskStatusSync", () => {
  it("只找负责 Agent 的群任务线程：Hub 派发线程与挂到群里的私聊任务", () => {
    const primary = task("club-hub:room-1:agent-1");
    const attached = task("local-task", {
      club: { kind: "task", agentId: "agent-1", hubRoomId: "room-1" },
    });
    const collaborator = task("club-hub:room-1:agent-2", {
      club: { kind: "task", agentId: "agent-2" },
    });
    const otherRoom = task("club-hub:room-2:agent-1");
    const deleted = task("club-hub:room-1:agent-1-deleted", {
      club: { kind: "task", agentId: "agent-1", hubRoomId: "room-1" },
      deletedAt: ARCHIVED_AT,
    });
    expect(
      findLocalHubTaskThreads([primary, attached, collaborator, otherRoom, deleted], {
        roomId: "room-1",
        agentId: "agent-1",
      }).map(({ id }) => id),
    ).toEqual(["club-hub:room-1:agent-1", "local-task"]);
  });

  it("按本机现状只补缺的命令，重放幂等", () => {
    const open = { id: ThreadId.make("t"), archivedAt: null, settledOverride: null } as const;
    const settled = { ...open, settledOverride: "settled" } as const;
    const archived = { ...open, archivedAt: ARCHIVED_AT } as const;
    expect(localTaskCommandsForHubStatus(open, "done")).toEqual(["thread.settle"]);
    expect(localTaskCommandsForHubStatus(settled, "done")).toEqual([]);
    expect(localTaskCommandsForHubStatus(archived, "done")).toEqual([
      "thread.unarchive",
      "thread.settle",
    ]);
    expect(localTaskCommandsForHubStatus(open, "closed")).toEqual(["thread.archive"]);
    expect(localTaskCommandsForHubStatus(archived, "closed")).toEqual([]);
    expect(localTaskCommandsForHubStatus(settled, "open")).toEqual(["thread.unsettle"]);
    expect(localTaskCommandsForHubStatus({ ...settled, archivedAt: ARCHIVED_AT }, "open")).toEqual([
      "thread.unarchive",
      "thread.unsettle",
    ]);
    expect(localTaskCommandsForHubStatus(open, "open")).toEqual([]);
  });

  it.effect("Hub 完成后结算本机主线程；本轮仍在收口时等这一轮结束再结算", () =>
    Effect.gen(function* () {
      const idle = task("club-hub:room-1:agent-1");
      const running = task("club-hub:room-3:agent-1", {
        activeRunId: RunId.make("run-1"),
      });
      const now: Array<{ type: string; threadId: string; reason?: string }> = [];
      const afterRun: Array<{ type: string; threadId: string; runId: string }> = [];
      const threads = {
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [idle, running],
            archivedThreads: [],
          } as never),
        clubTaskCommand: (command: ClubTaskCommand) =>
          Effect.sync(() => {
            now.push({
              type: command.type,
              threadId: command.threadId,
              ...("reason" in command ? { reason: command.reason } : {}),
            });
            return { sequence: 1 } as never;
          }),
        clubTaskCommandAfterRun: (command: ClubTaskCommand, _shell: unknown, runId: RunId) =>
          Effect.sync(() => {
            afterRun.push({ type: command.type, threadId: command.threadId, runId });
          }),
      };
      yield* applyHubTaskStatus(threads, {
        type: "task.status",
        roomId: "room-1",
        agentId: "agent-1",
        taskStatus: "done",
      });
      yield* applyHubTaskStatus(threads, {
        type: "task.status",
        roomId: "room-3",
        agentId: "agent-1",
        taskStatus: "done",
      });
      expect(now).toEqual([{ type: "thread.settle", threadId: idle.id }]);
      expect(afterRun).toEqual([{ type: "thread.settle", threadId: running.id, runId: "run-1" }]);
    }),
  );

  it.effect("重开时撤销验收并以用户身份保持进行中；本地命令失败只记日志", () =>
    Effect.gen(function* () {
      const settled = task("club-hub:room-1:agent-1", { settledOverride: "settled" });
      const commands: Array<ClubTaskCommand> = [];
      yield* applyHubTaskStatus(
        {
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [settled],
              archivedThreads: [],
            } as never),
          clubTaskCommand: (command) =>
            Effect.sync(() => commands.push(command)).pipe(
              Effect.andThen(Effect.fail(new Error("busy") as never)),
            ),
          clubTaskCommandAfterRun: () => Effect.void,
        },
        { type: "task.status", roomId: "room-1", agentId: "agent-1", taskStatus: "open" },
      );
      expect(commands).toMatchObject([
        { type: "thread.unsettle", threadId: settled.id, reason: "user" },
      ]);
    }),
  );
});
