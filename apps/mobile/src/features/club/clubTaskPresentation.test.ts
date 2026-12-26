import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { clubTaskDisplayStatus, resolveClubLocalTaskAgents } from "./clubTaskPresentation";

function makeTask(overrides: Partial<EnvironmentThreadShell> = {}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    title: "测试任务",
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      startedAt: "2026-11-23T00:01:00.000Z",
      endedAt: "2026-11-23T00:02:00.000Z",
    } as unknown as EnvironmentThreadShell["latestRun"],
    latestUserMessageAt: "2026-11-23T00:01:00.000Z",
    ...overrides,
  });
}

describe("clubTaskPresentation", () => {
  it("maps local task states to mobile display status and hides later/interrupted badges", () => {
    const completed = makeTask({ unreadMessageCount: 0 });
    expect(clubTaskDisplayStatus(completed)).toEqual({
      key: "replied",
      label: "Replied",
      tone: "statusDone",
    });
    expect(clubTaskDisplayStatus(completed, { segment: "later" })).toBeNull();

    const interrupted = makeTask({
      latestRun: {
        runId: RunId.make("run-2"),
        status: "interrupted",
        startedAt: "2026-11-23T00:01:00.000Z",
        endedAt: "2026-11-23T00:02:00.000Z",
      } as unknown as EnvironmentThreadShell["latestRun"],
    });
    expect(clubTaskDisplayStatus(interrupted)).toBeNull();
  });

  it("多 Agent 协同任务返回创建者与所有协作者（去重、按创建时间排序、忽略已删除与跨任务）", () => {
    const task = makeTask({
      id: "task-1" as EnvironmentThreadShell["id"],
      club: { kind: "task", agentId: "creator" },
    });
    const peerB = makeTask({
      id: "part-b" as EnvironmentThreadShell["id"],
      title: "Kobe",
      createdAt: "2026-11-23T00:02:00.000Z",
      club: {
        kind: "participant",
        agentId: "kobe",
        sourceThreadId: "task-1" as EnvironmentThreadShell["id"],
      },
    });
    const peerA = makeTask({
      id: "part-a" as EnvironmentThreadShell["id"],
      title: "A酱",
      createdAt: "2026-11-23T00:01:00.000Z",
      club: {
        kind: "participant",
        agentId: "a-chan",
        sourceThreadId: "task-1" as EnvironmentThreadShell["id"],
      },
    });
    const duplicateCreator = makeTask({
      id: "part-dup" as EnvironmentThreadShell["id"],
      createdAt: "2026-11-23T00:03:00.000Z",
      club: {
        kind: "participant",
        agentId: "creator",
        sourceThreadId: "task-1" as EnvironmentThreadShell["id"],
      },
    });
    const deletedPeer = makeTask({
      id: "part-del" as EnvironmentThreadShell["id"],
      deletedAt: "2026-11-23T00:04:00.000Z",
      club: {
        kind: "participant",
        agentId: "ghost",
        sourceThreadId: "task-1" as EnvironmentThreadShell["id"],
      },
    });
    const otherTaskPeer = makeTask({
      id: "part-other" as EnvironmentThreadShell["id"],
      club: {
        kind: "participant",
        agentId: "other",
        sourceThreadId: "task-2" as EnvironmentThreadShell["id"],
      },
    });
    const clubAgents = {
      creator: {
        name: "主理人",
        description: "",
        avatarUrl: "/avatars/v1/gaze/gaze-01.svg",
        defaultProjectId: null,
        modelSelection: null,
      },
      "a-chan": {
        name: "A酱",
        description: "",
        avatarUrl: "/avatars/v1/clay/clay-37.svg",
        defaultProjectId: null,
        modelSelection: null,
      },
      kobe: {
        name: "Kobe",
        description: "",
        avatarUrl: "/avatars/v1/portrait/portrait-02.svg",
        defaultProjectId: null,
        modelSelection: null,
      },
    };
    expect(
      resolveClubLocalTaskAgents(
        task,
        [task, peerB, peerA, duplicateCreator, deletedPeer, otherTaskPeer],
        clubAgents,
      ),
    ).toEqual([
      { agentId: "creator", name: "主理人", avatarUrl: "/avatars/v1/gaze/gaze-01.svg" },
      { agentId: "a-chan", name: "A酱", avatarUrl: "/avatars/v1/clay/clay-37.svg" },
      { agentId: "kobe", name: "Kobe", avatarUrl: "/avatars/v1/portrait/portrait-02.svg" },
    ]);
  });
});
