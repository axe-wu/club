import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalScheduledTaskLedger from "./ExternalScheduledTaskLedger.ts";

const PROJECT_ID = ProjectId.make("project:test");
const THREAD_ID = ThreadId.make("thread:dm-1");
const PROVIDER_THREAD_ID = ProviderThreadId.make("provider-thread:1");
const PROVIDER_SESSION_ID = ProviderSessionId.make("provider-session:1");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const makeDynamicToolEvent = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly toolName: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly toolCallId: string;
  readonly toolInput?: unknown;
  readonly toolOutput?: unknown;
  readonly at?: DateTime.Utc;
}): OrchestrationV2DomainEvent => {
  const now = input.at ?? DateTime.makeUnsafe("2026-12-22T02:00:00.000Z");
  const runId = RunId.make("run:1");
  const nodeId = NodeId.make("node:1");
  const turnItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make(`item:${input.toolCallId}`),
    threadId: THREAD_ID,
    runId,
    nodeId,
    providerThreadId: PROVIDER_THREAD_ID,
    providerTurnId: null,
    nativeItemRef: {
      driver: input.driver,
      nativeId: input.toolCallId,
      strength: "strong",
    },
    parentItemId: null,
    ordinal: 1,
    status: input.status,
    title: input.toolName,
    startedAt: now,
    completedAt: input.status === "running" ? null : now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: input.toolName,
    input: input.toolInput ?? {},
    ...(input.toolOutput === undefined ? {} : { output: input.toolOutput }),
  };
  return {
    id: EventId.make(`event:${input.toolCallId}`),
    type: "turn-item.updated",
    threadId: THREAD_ID,
    providerInstanceId: input.instanceId,
    runId,
    nodeId,
    occurredAt: now,
    payload: turnItem,
  };
};

const makeTestLayer = () =>
  ExternalScheduledTaskLedger.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.mock(EventSink.EventSinkV2)({
          latestSequence: () => Effect.succeed(0),
          stream: () => Stream.empty,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: THREAD_ID,
              projectId: PROJECT_ID,
              modelSelection: {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "glm-5.4",
              },
              club: { kind: "dm", agentId: "agent-a" },
            } as never),
          getThreadRecords: () =>
            Effect.succeed({
              providerThreads: [
                {
                  id: PROVIDER_THREAD_ID,
                  providerSessionId: PROVIDER_SESSION_ID,
                },
              ],
            } as never),
        }),
      ),
    ),
  );

describe("ExternalScheduledTaskLedger", () => {
  it.effect(
    "ends Claude session crons when provider session stops and filters short Antigravity wakeups",
    () =>
      Effect.gen(function* () {
        const ledger = yield* ExternalScheduledTaskLedger.ExternalScheduledTaskLedger;

        // Claude CronCreate records a session-scoped schedule.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: CLAUDE_DRIVER,
            instanceId: ProviderInstanceId.make("claudeAgent"),
            toolName: "CronCreate",
            status: "completed",
            toolCallId: "claude-cron-1",
            toolInput: { cron: "*/30 * * * *", prompt: "Check build status" },
            toolOutput: { id: "cron-abc1" },
          }),
        );

        // Antigravity short 30s wakeup timer is ignored as noise.
        const ignoredShort = yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: ProviderInstanceId.make("antigravity"),
            toolName: "Run schedule",
            status: "running",
            toolCallId: "agy-short-1",
            toolInput: { DurationSeconds: 30, Prompt: "Check status" },
          }),
        );
        assert.isFalse(ignoredShort);

        // Antigravity running schedule calls must NOT be recorded before completion
        // (avoids phantom active rows on failure and duplicate rows when TaskId arrives).
        const runningAgy = yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: ProviderInstanceId.make("antigravity"),
            toolName: "Run schedule",
            status: "running",
            toolCallId: "agy-cron-1",
            toolInput: {
              CronExpression: "0 * * * *",
              IsDaemon: true,
              Prompt: "Hourly digest",
            },
          }),
        );
        assert.isFalse(runningAgy);

        const failedAgy = yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: ProviderInstanceId.make("antigravity"),
            toolName: "Run schedule",
            status: "failed",
            toolCallId: "agy-fail-1",
            toolInput: {
              CronExpression: "0 * * * *",
              IsDaemon: true,
              Prompt: "Will fail",
            },
          }),
        );
        assert.isFalse(failedAgy);

        // Antigravity daemon cron IS recorded once on completion (using its real TaskId).
        const recordedCron = yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: ProviderInstanceId.make("antigravity"),
            toolName: "Run schedule",
            status: "completed",
            toolCallId: "agy-cron-1",
            toolInput: {
              CronExpression: "0 * * * *",
              IsDaemon: true,
              Prompt: "Hourly digest",
            },
            toolOutput: { TaskId: "task-agy-99" },
          }),
        );
        assert.isTrue(recordedCron);
        assert.lengthOf(yield* ledger.listVisible(), 2);

        // Claude ScheduleWakeup stays alive across a CronList reconciliation and across an early
        // ordinary user turn before scheduledFor, then ends once a turn runs at/after scheduledFor.
        const wakeupAtMs = 900_000;
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: CLAUDE_DRIVER,
            instanceId: ProviderInstanceId.make("claudeAgent"),
            toolName: "ScheduleWakeup",
            status: "completed",
            toolCallId: "claude-wake-1",
            toolInput: { delaySeconds: 900, reason: "Check deploy in 15m" },
            toolOutput: { scheduledFor: wakeupAtMs },
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: CLAUDE_DRIVER,
            instanceId: ProviderInstanceId.make("claudeAgent"),
            toolName: "CronList",
            status: "completed",
            toolCallId: "claude-cron-list-1",
            toolOutput: {
              jobs: [{ id: "cron-abc1", cron: "*/30 * * * *", prompt: "Check build status" }],
            },
          }),
        );
        assert.isTrue(
          (yield* ledger.listVisible()).some((task) => task.sourceToolName === "ScheduleWakeup"),
        );

        // An early ordinary user turn at minute 2 (before scheduledFor) must keep the wakeup active.
        yield* ledger.ingestEvent({
          id: EventId.make("event:early-user-turn"),
          type: "provider-turn.updated",
          threadId: THREAD_ID,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          occurredAt: DateTime.makeUnsafe(120_000),
          payload: {
            id: "turn:early-user",
            status: "running",
            startedAt: DateTime.makeUnsafe(120_000),
          } as never,
        });
        assert.isTrue(
          (yield* ledger.listVisible()).some((task) => task.sourceToolName === "ScheduleWakeup"),
        );

        // Once a turn starts at/after scheduledFor, the one-shot wakeup is marked ended.
        yield* ledger.ingestEvent({
          id: EventId.make("event:wakeup-fire-turn"),
          type: "provider-turn.updated",
          threadId: THREAD_ID,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          occurredAt: DateTime.makeUnsafe(wakeupAtMs),
          payload: {
            id: "turn:wakeup",
            status: "running",
            startedAt: DateTime.makeUnsafe(wakeupAtMs),
          } as never,
        });
        assert.isFalse(
          (yield* ledger.listVisible()).some((task) => task.sourceToolName === "ScheduleWakeup"),
        );

        // Stopping the provider session ends Claude's session cron, but keeps Antigravity's persistent daemon.
        const now = DateTime.makeUnsafe("2026-12-22T03:00:00.000Z");
        yield* ledger.ingestEvent({
          id: EventId.make("event:session-stop"),
          type: "provider-session.updated",
          threadId: THREAD_ID,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          occurredAt: now,
          payload: {
            id: PROVIDER_SESSION_ID,
            driver: CLAUDE_DRIVER,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            status: "stopped",
            startedAt: now,
            updatedAt: now,
            endedAt: now,
          } as never,
        });

        const remaining = yield* ledger.listVisible();
        assert.lengthOf(remaining, 1);
        assert.equal(remaining[0]?.externalId, "task-agy-99");
        assert.equal(remaining[0]?.lifetime, "persistent");

        // Killing the Antigravity task marks it ended.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: ProviderInstanceId.make("antigravity"),
            toolName: "manage_task",
            status: "completed",
            toolCallId: "agy-kill-1",
            toolInput: { Action: "kill", TaskId: "task-agy-99" },
            toolOutput: { ok: true },
          }),
        );
        assert.lengthOf(yield* ledger.listVisible(), 0);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "auto-expires Antigravity one-shot timers at runAt, deduplicates repeated same-target waits, and ignores Club schedule_task payloads",
    () =>
      Effect.gen(function* () {
        const ledger = yield* ExternalScheduledTaskLedger.ExternalScheduledTaskLedger;
        const instanceId = ProviderInstanceId.make("antigravity");

        // Club native schedule_task payload shape must never be mirrored as an external task.
        const ignoredClubPayload = yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-club-alias",
            toolInput: {
              prompt: "Check build",
              schedule: { type: "interval", everyMs: 300_000 },
            },
          }),
        );
        assert.isFalse(ignoredClubPayload);

        // Repeated one-shot waits targeting the same run ID converge to a single active row.
        const t0 = yield* DateTime.now;
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wait-1",
            toolInput: {
              DurationSeconds: 180,
              Prompt: "Check GitHub Actions run 51545551239 status",
            },
            toolOutput: { TaskId: "task-wait-1" },
            at: t0,
          }),
        );
        yield* TestClock.adjust("60 seconds");
        const t1 = yield* DateTime.now;
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wait-2",
            toolInput: {
              DurationSeconds: 180,
              Prompt: "Re-check run 51545551239 after 3m",
            },
            toolOutput: { TaskId: "task-wait-2" },
            at: t1,
          }),
        );

        // Replaying the exact same event later must keep the original completedAt-anchored runAt
        // instead of shifting expiry forward.
        const initialRunAt = (yield* ledger.listVisible()).find(
          (task) => task.externalId === "task-wait-2",
        )?.runAt;
        yield* TestClock.adjust("30 seconds");
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wait-2-replay",
            toolInput: {
              DurationSeconds: 180,
              Prompt: "Re-check run 51545551239 after 3m",
            },
            toolOutput: { TaskId: "task-wait-2" },
            at: t1,
          }),
        );
        const replayedRunAt = (yield* ledger.listVisible()).find(
          (task) => task.externalId === "task-wait-2",
        )?.runAt;
        assert.equal(replayedRunAt, initialRunAt);

        // A distinct one-shot wait for a different target coexists until it expires.
        const t2 = yield* DateTime.now;
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wait-other",
            toolInput: {
              DurationSeconds: 300,
              Prompt: "Verify deployment PR #999",
            },
            toolOutput: { TaskId: "task-wait-other" },
            at: t2,
          }),
        );

        const activeBeforeExpiry = yield* ledger.listVisible();
        assert.lengthOf(activeBeforeExpiry, 2);
        const runWait = activeBeforeExpiry.find((task) => task.externalId === "task-wait-2");
        assert.isDefined(runWait);
        assert.equal(runWait?.scheduleKind, "once");
        assert.isString(runWait?.runAt);
        assert.isFalse(activeBeforeExpiry.some((task) => task.externalId === "task-wait-1"));

        // Just before task-wait-2 expires (at t=60+30+149s = 239s; runAt=240s), both are still visible.
        yield* TestClock.adjust("149 seconds");
        assert.lengthOf(yield* ledger.listVisible(), 2);

        // Once task-wait-2 passes runAt (t=241s), pruneExpired ends only it.
        yield* TestClock.adjust("2 seconds");
        const endedCount = yield* ledger.pruneExpired();
        assert.equal(endedCount, 1);
        const remaining = yield* ledger.listVisible();
        assert.lengthOf(remaining, 1);
        assert.equal(remaining[0]?.externalId, "task-wait-other");

        // Subscribing to changes receives a notification when listVisible() prunes an expired row.
        const nextChangeFiber = yield* ledger.changes.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Advance past task-wait-other's 300s duration (90 + 300 = 390s) -> listVisible auto-ends & notifies.
        yield* TestClock.adjust("155 seconds");
        assert.lengthOf(yield* ledger.listVisible(), 0);
        const notifications = yield* Fiber.join(nextChangeFiber);
        assert.lengthOf(notifications, 1);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "does not falsely merge distinct runs sharing a PR or first-line title",
    () =>
      Effect.gen(function* () {
        const ledger = yield* ExternalScheduledTaskLedger.ExternalScheduledTaskLedger;
        const agyInstance = ProviderInstanceId.make("antigravity");
        const now = yield* DateTime.now;
        // Two distinct runs sharing the same first line and pull request reference must both stay active.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-pr-run-1",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "检查构建\nPR #486 run 111001",
            },
            toolOutput: { TaskId: "task-pr-run-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-pr-run-2",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "检查构建\nPR #486 run 222002",
            },
            toolOutput: { TaskId: "task-pr-run-2" },
            at: now,
          }),
        );

        // Same workflow with different runs must not merge.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wf-run-1",
            toolInput: { DurationSeconds: 600, Prompt: "Check workflow 9001 run 333001" },
            toolOutput: { TaskId: "task-wf-run-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-wf-run-2",
            toolInput: { DurationSeconds: 600, Prompt: "Check workflow 9001 run 333002" },
            toolOutput: { TaskId: "task-wf-run-2" },
            at: now,
          }),
        );

        // Same run with different GitHub job URLs must not merge.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-run-job-1",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "Check https://github.com/axe-wu/club/actions/runs/555001/job/1001",
            },
            toolOutput: { TaskId: "task-run-job-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-run-job-2",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "Check https://github.com/axe-wu/club/actions/runs/555001/job/1002",
            },
            toolOutput: { TaskId: "task-run-job-2" },
            at: now,
          }),
        );

        // Same repository URL with different pull request numbers must not merge.
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-repo-pr-1",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "Watch https://github.com/axe-wu/club PR 801 checks",
            },
            toolOutput: { TaskId: "task-repo-pr-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-repo-pr-2",
            toolInput: {
              DurationSeconds: 600,
              Prompt: "Watch https://github.com/axe-wu/club PR 802 checks",
            },
            toolOutput: { TaskId: "task-repo-pr-2" },
            at: now,
          }),
        );

        // Long prompts sharing a header PR ref and the first 500 chars but differing past the
        // summary clip limit must not merge even with the shared PR ref in the visible prefix.
        const sharedPrefix = `PR 486\n${"检查发布流水线步骤说明：".repeat(50)}`;
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-long-1",
            toolInput: { DurationSeconds: 600, Prompt: `${sharedPrefix} run 777001` },
            toolOutput: { TaskId: "task-long-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-long-2",
            toolInput: { DurationSeconds: 600, Prompt: `${sharedPrefix} run 777002` },
            toolOutput: { TaskId: "task-long-2" },
            at: now,
          }),
        );

        // Same full GitHub job URL on line 1 (long enough to clip the 80-char title differently
        // under "Check" vs "Re-check" prefixes) must still converge via the untruncated summary.
        const longJobUrl =
          "https://github.com/sample-org/demo-monorepo/actions/runs/888001/job/999001";
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-long-url-1",
            toolInput: { DurationSeconds: 600, Prompt: `Check ${longJobUrl}` },
            toolOutput: { TaskId: "task-long-url-1" },
            at: now,
          }),
        );
        yield* ledger.ingestEvent(
          makeDynamicToolEvent({
            driver: ANTIGRAVITY_DRIVER,
            instanceId: agyInstance,
            toolName: "schedule",
            status: "completed",
            toolCallId: "agy-long-url-2",
            toolInput: { DurationSeconds: 600, Prompt: `Re-check ${longJobUrl}` },
            toolOutput: { TaskId: "task-long-url-2" },
            at: now,
          }),
        );

        const visible = yield* ledger.listVisible();
        assert.lengthOf(visible, 11);
        assert.isFalse(visible.some((task) => task.externalId === "task-long-url-1"));
        assert.isTrue(visible.some((task) => task.externalId === "task-long-url-2"));
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "cleans up stale session zombies on boot and dead provider sessions on listVisible without harming persistent schedules",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const staleAt = "1969-12-31T23:00:00.000Z";

        // Pre-seed database as if upgrading from an older server run with legacy zombie rows
        // plus legitimate persistent periodic schedules.
        yield* sql`
          INSERT INTO club_external_scheduled_tasks (
            record_id, provider_driver, provider_instance_id, provider_session_id,
            external_id, thread_id, project_id, title, prompt_summary, schedule_summary,
            lifetime, status, source_tool_name, created_at, updated_at, dismissed_at
          ) VALUES
            ('ext-sched:legacy-zombie', 'antigravity', 'antigravity', 'provider-session:old',
             'task-zombie-1', ${THREAD_ID}, ${PROJECT_ID}, 'Check run 51545551239', NULL, 'Once · in 3m',
             'session', 'active', 'schedule', ${staleAt}, ${staleAt}, NULL),
            ('ext-sched:persistent-once-expired', 'antigravity', 'antigravity', NULL,
             'antigravity-once-expired', ${THREAD_ID}, ${PROJECT_ID}, 'Expired one-shot', NULL, 'Once · 1969-12-31T23:30:00.000Z',
             'persistent', 'active', 'local.schedule.create', ${staleAt}, ${staleAt}, NULL),
            ('ext-sched:persistent-cron', 'antigravity', 'antigravity', NULL,
             'agy-daemon-keep', ${THREAD_ID}, ${PROJECT_ID}, 'Hourly digest', NULL, 'cron: 0 * * * *',
             'persistent', 'active', 'schedule', ${staleAt}, ${staleAt}, NULL)
        `;

        // Boot a fresh ExternalScheduledTaskLedger against the pre-seeded DB.
        const bootedLedger = yield* ExternalScheduledTaskLedger.ExternalScheduledTaskLedger.pipe(
          Effect.provide(
            ExternalScheduledTaskLedger.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SqlClient.SqlClient, sql),
                  Layer.mock(EventSink.EventSinkV2)({
                    latestSequence: () => Effect.succeed(0),
                    stream: () => Stream.empty,
                  }),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getThreadShell: () =>
                      Effect.succeed({
                        id: THREAD_ID,
                        projectId: PROJECT_ID,
                        modelSelection: {
                          instanceId: ProviderInstanceId.make("claudeAgent"),
                          model: "claude-sonnet",
                        },
                        club: { kind: "dm", agentId: "agent-a" },
                      } as never),
                    getThreadRecords: () =>
                      Effect.succeed({
                        providerThreads: [
                          {
                            id: PROVIDER_THREAD_ID,
                            providerSessionId: PROVIDER_SESSION_ID,
                          },
                        ],
                      } as never),
                  }),
                ),
              ),
            ),
          ),
        );

        // Startup cleanup removed both the legacy session zombie and the expired persistent one-shot,
        // while preserving the persistent daemon cron and hydrating its structured cron field.
        const afterBoot = yield* bootedLedger.listVisible();
        assert.lengthOf(afterBoot, 1);
        assert.equal(afterBoot[0]?.externalId, "agy-daemon-keep");
        assert.equal(afterBoot[0]?.scheduleKind, "cron");
        assert.equal(afterBoot[0]?.cronExpression, "0 * * * *");

        // During runtime, record a session-scoped Claude cron, then mark its session stopped
        // directly in the projection table (simulating a missed provider-session.updated event).
        yield* bootedLedger.ingestEvent(
          makeDynamicToolEvent({
            driver: CLAUDE_DRIVER,
            instanceId: ProviderInstanceId.make("claudeAgent"),
            toolName: "CronCreate",
            status: "completed",
            toolCallId: "claude-cron-dead-session",
            toolInput: { cron: "*/15 * * * *", prompt: "Poll deploy" },
            toolOutput: { id: "cron-live-then-dead" },
          }),
        );
        assert.lengthOf(yield* bootedLedger.listVisible(), 2);

        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, updated_at, payload_json
          ) VALUES (
            ${PROVIDER_SESSION_ID}, ${THREAD_ID}, 'claudeAgent', 'stopped', '1970-01-01T00:05:00.000Z', '{}'
          )
        `;

        // listVisible detects the stopped session in DB and cleans up the session cron,
        // still keeping the persistent daemon intact.
        const afterSessionDead = yield* bootedLedger.listVisible();
        assert.lengthOf(afterSessionDead, 1);
        assert.equal(afterSessionDead[0]?.externalId, "agy-daemon-keep");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
