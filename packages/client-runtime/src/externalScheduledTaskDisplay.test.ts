import {
  ExternalScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ExternalScheduledTask,
  type ScheduledTask,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { selectClubThreadWatches } from "./externalScheduledTaskDisplay.ts";

const NOW_ISO = "2026-12-25T10:00:00.000Z";
const NEXT_ISO = "2026-12-25T10:05:00.000Z";

function makeScheduledTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: ScheduledTaskId.make("sched-1"),
    title: "Watch PR CI",
    prompt: "Check CI status",
    projectId: ProjectId.make("proj-1"),
    threadId: ThreadId.make("dm-1"),
    schedule: { type: "interval", everyMs: 300_000 },
    enabled: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    lastRunAt: null,
    lastRunStatus: "never",
    nextRunAt: NEXT_ISO,
    modelSelection: {
      instanceId: ProviderInstanceId.make("inst-1"),
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  } as ScheduledTask;
}

function makeExternalTask(overrides: Partial<ExternalScheduledTask> = {}): ExternalScheduledTask {
  return {
    id: ExternalScheduledTaskId.make("ext-1"),
    providerDriver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("inst-1"),
    externalId: "cron-1",
    projectId: ProjectId.make("proj-1"),
    threadId: ThreadId.make("task-1"),
    clubDmThreadId: ThreadId.make("dm-1"),
    title: "Poll release status",
    scheduleSummary: "every 5m",
    scheduleKind: "interval",
    intervalSeconds: 300,
    lifetime: "session",
    status: "active",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  } as ExternalScheduledTask;
}

describe("selectClubThreadWatches", () => {
  it("selects DM-owned watches across tasks while excluding disabled and unrelated watches", () => {
    const dmId = ThreadId.make("dm-1");
    const taskInDm = ThreadId.make("task-1");
    const otherDm = ThreadId.make("dm-2");

    const activeDirect = makeScheduledTask({
      id: ScheduledTaskId.make("s-direct"),
      threadId: dmId,
      lastRunStatus: "running",
    });
    const pausedByLimitForDm = makeScheduledTask({
      id: ScheduledTaskId.make("s-limit"),
      threadId: taskInDm,
      enabled: false,
      club: {
        agentId: "agent-1",
        destination: { kind: "dm", dmThreadId: dmId },
        pausedReason: "agent_usage_limit",
      },
    });
    const manuallyDisabled = makeScheduledTask({
      id: ScheduledTaskId.make("s-disabled"),
      threadId: dmId,
      enabled: false,
    });
    const unrelatedTask = makeScheduledTask({
      id: ScheduledTaskId.make("s-other"),
      threadId: otherDm,
    });

    const extOwnedByDm = makeExternalTask({
      id: ExternalScheduledTaskId.make("e-dm"),
      threadId: taskInDm,
      clubDmThreadId: dmId,
    });
    const extPaused = makeExternalTask({
      id: ExternalScheduledTaskId.make("e-paused"),
      threadId: dmId,
      clubDmThreadId: undefined,
      status: "paused",
    });
    const extOther = makeExternalTask({
      id: ExternalScheduledTaskId.make("e-other"),
      threadId: ThreadId.make("task-other"),
      clubDmThreadId: otherDm,
    });

    const dmSelection = selectClubThreadWatches({
      threadId: dmId,
      tasks: [activeDirect, pausedByLimitForDm, manuallyDisabled, unrelatedTask],
      externalTasks: [extOwnedByDm, extPaused, extOther],
    });

    expect(dmSelection.watches.map((w) => w.id)).toEqual(["s-direct", "s-limit"]);
    expect(dmSelection.externalWatches.map((w) => w.id)).toEqual(["e-dm", "e-paused"]);
    expect(dmSelection.totalCount).toBe(4);
    expect(dmSelection.runningCount).toBe(1);
    expect(dmSelection.pausedCount).toBe(2);

    // Task view only matches watches bound to that specific task thread.
    const taskSelection = selectClubThreadWatches({
      threadId: taskInDm,
      tasks: [activeDirect, pausedByLimitForDm, manuallyDisabled, unrelatedTask],
      externalTasks: [extOwnedByDm, extPaused, extOther],
    });
    expect(taskSelection.watches.map((w) => w.id)).toEqual(["s-limit"]);
    expect(taskSelection.externalWatches.map((w) => w.id)).toEqual(["e-dm"]);
    expect(taskSelection.totalCount).toBe(2);
    expect(taskSelection.runningCount).toBe(0);
    expect(taskSelection.pausedCount).toBe(1);

    // Active workflow run watches on the DM thread and its child task threads are included; completed/archived are skipped.
    const withWorkflowRuns = selectClubThreadWatches({
      threadId: dmId,
      tasks: [],
      externalTasks: [],
      threads: [
        {
          id: dmId,
          workflowRuns: [
            {
              host: "github.com",
              repository: "axe-wu/club",
              runId: 101,
              url: "https://github.com/axe-wu/club/actions/runs/101",
              startedAt: "2026-04-12T08:00:00.000Z",
              label: "Club Release 0.2.64",
              status: "in_progress",
            },
          ],
        },
        {
          id: taskInDm,
          club: { kind: "task", sourceThreadId: dmId },
          workflowRuns: [
            {
              host: "github.com",
              repository: "axe-wu/club",
              runId: 102,
              url: "https://github.com/axe-wu/club/actions/runs/102",
              startedAt: "2026-04-12T08:05:00.000Z",
              status: "queued",
            },
            {
              host: "github.com",
              repository: "axe-wu/club",
              runId: 103,
              url: "https://github.com/axe-wu/club/actions/runs/103",
              startedAt: "2026-04-12T07:00:00.000Z",
              status: "completed",
            },
          ],
        },
        {
          id: ThreadId.make("archived-task"),
          archivedAt: "2026-04-12T09:00:00.000Z",
          club: { kind: "task", sourceThreadId: dmId },
          workflowRuns: [
            {
              host: "github.com",
              repository: "axe-wu/club",
              runId: 104,
              url: "https://github.com/axe-wu/club/actions/runs/104",
              startedAt: "2026-04-12T08:00:00.000Z",
              status: "in_progress",
            },
          ],
        },
      ],
    });
    expect(withWorkflowRuns.workflowRuns.map((item) => item.watch.runId)).toEqual([101, 102]);
    expect(withWorkflowRuns.totalCount).toBe(2);
    expect(withWorkflowRuns.runningCount).toBe(2);
  });
});
