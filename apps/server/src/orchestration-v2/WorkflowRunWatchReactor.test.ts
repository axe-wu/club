import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  WorkflowRunReadError,
  type ReadWorkflowRunInput,
  type WorkflowRunSnapshot,
} from "@t3tools/source-control-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as WorkflowRunWatchReactor from "./WorkflowRunWatchReactor.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "workflow-run-watch-reactor" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
).pipe(
  Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(layerDatabase),
  Layer.provideMerge(
    ServerSettings.layerTest({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const PROJECT_ID = ProjectId.make("project-wf");

function makeSnapshot(overrides: Partial<WorkflowRunSnapshot> = {}): WorkflowRunSnapshot {
  return {
    host: "github.com",
    repository: "axe-wu/club",
    runId: 5001,
    url: "https://github.com/axe-wu/club/actions/runs/5001",
    workflowName: "Club Release",
    displayTitle: "Club Release 0.2.64",
    headBranch: "main",
    headSha: "deadbeef",
    runNumber: 64,
    status: "queued",
    conclusion: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    etag: 'W/"e1"',
    notModified: false,
    ...overrides,
  };
}

const createAndWatchThread = Effect.fn("createAndWatchThread")(function* (
  threadId: ThreadId,
  runId = 5001,
  overrides: {
    readonly label?: string;
    readonly startedAt?: string;
    readonly status?: "queued" | "in_progress";
  } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${threadId}`),
    threadId,
    projectId: PROJECT_ID,
    title: `Thread ${threadId}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* armWatch(threadId, runId, overrides);
});

const armWatch = Effect.fn("armWatch")(function* (
  threadId: ThreadId,
  runId: number,
  overrides: {
    readonly label?: string;
    readonly startedAt?: string;
    readonly expectedStartedAt?: string | null;
    readonly status?: "queued" | "in_progress";
    readonly source?: "user" | "agent";
    readonly commandSuffix?: string;
  } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const startedAt = overrides.startedAt ?? "2026-10-10T00:00:00.000Z";
  yield* orchestrator.dispatch({
    type: "thread.workflow-run-watch.arm",
    commandId: CommandId.make(`watch-${threadId}-${runId}-${overrides.commandSuffix ?? startedAt}`),
    threadId,
    host: "github.com",
    repository: "axe-wu/club",
    runId,
    expectedStartedAt: overrides.expectedStartedAt ?? null,
    source: overrides.source ?? "agent",
    watch: {
      host: "github.com",
      repository: "axe-wu/club",
      runId,
      url: `https://github.com/axe-wu/club/actions/runs/${runId}`,
      startedAt,
      ...(overrides.label ? { label: overrides.label } : {}),
      workflowName: "Club Release",
      displayTitle: "Club Release 0.2.64",
      headBranch: "main",
      runNumber: 64,
      status: overrides.status ?? "queued",
      conclusion: null,
      updatedAt: startedAt,
    },
  });
});

const makeDriversLayer = (
  readWorkflowRun: (
    input: ReadWorkflowRunInput,
  ) => Effect.Effect<WorkflowRunSnapshot, WorkflowRunReadError>,
) =>
  Layer.mock(SourceControlDrivers)({
    kinds: [],
    loaded: () => [],
    get: (kind) => Effect.succeed(kind === "github" ? ({ readWorkflowRun } as never) : null),
  });

it.layer(layerTest)("WorkflowRunWatchReactor", (it) => {
  it.effect(
    "silently tracks queued -> in_progress, skips ETag 304, auto-unwatches & wakes on terminal failure with failed jobs, and recovers across restart",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("wf-lifecycle-1");
        yield* createAndWatchThread(threadId, 5001, { label: "Club Release 0.2.64" });

        // Active shell index must see the thread as mayBeLive while watching.
        const index = yield* projections.listActiveShellIndex();
        assert.isTrue(index.some((row) => row.id === threadId && row.mayBeLive));

        let step = 0;
        const seenEtags: Array<string | undefined> = [];
        const drivers = makeDriversLayer((input) => {
          seenEtags.push(input.ifNoneMatch);
          step += 1;
          if (step === 1) {
            return Effect.succeed(
              makeSnapshot({
                status: "in_progress",
                etag: 'W/"e2"',
                updatedAt: "2026-10-10T00:02:00.000Z",
              }),
            );
          }
          if (step === 2) {
            return Effect.succeed(makeSnapshot({ notModified: true, etag: 'W/"e2"' }));
          }
          return Effect.succeed(
            makeSnapshot({
              status: "completed",
              conclusion: "failure",
              etag: 'W/"e3"',
              updatedAt: "2026-10-10T00:05:00.000Z",
              failedJobs: [
                {
                  name: "build-macos",
                  conclusion: "failure",
                  failedSteps: ["Notarize DMG"],
                  htmlUrl: "https://github.com/axe-wu/club/actions/runs/5001/job/10",
                },
              ],
            }),
          );
        });

        const reactor = yield* WorkflowRunWatchReactor.make.pipe(Effect.provide(drivers));

        // 1. queued -> in_progress: updates persisted watch silently without waking thread.
        yield* reactor.sweep;
        const afterProgress = yield* projections.getThreadProjection(threadId);
        assert.equal(afterProgress.thread.workflowRuns?.[0]?.status, "in_progress");
        assert.equal(afterProgress.messages.length, 0);

        // 2. ETag 304: sends cached ETag and does not wake or mutate.
        yield* reactor.sweep;
        assert.equal(seenEtags[1], 'W/"e2"');
        const afterNotModified = yield* projections.getThreadProjection(threadId);
        assert.equal(afterNotModified.messages.length, 0);

        // 3. Simulate server restart by building a fresh reactor over the same SQLite store.
        const restarted = yield* WorkflowRunWatchReactor.make.pipe(Effect.provide(drivers));
        yield* restarted.sweep;

        const afterTerminal = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(afterTerminal.thread.workflowRuns ?? [], []);
        assert.equal(afterTerminal.messages.length, 1);
        assert.include(afterTerminal.messages[0]!.text, "Club Release 0.2.64");
        assert.include(afterTerminal.messages[0]!.text, "failure");
        assert.include(afterTerminal.messages[0]!.text, "build-macos");
        assert.include(afterTerminal.messages[0]!.text, "Notarize DMG");
        assert.equal(afterTerminal.messages[0]!.notification?.source.kind, "monitor");
        assert.equal(afterTerminal.messages[0]!.notification?.outcome, "failed");
      }),
  );

  it.effect(
    "backs off on rate-limit without incrementing failures, and resumes once retryAt passes",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("wf-ratelimit-1");
        yield* createAndWatchThread(threadId, 5002);

        let calls = 0;
        let rateLimited = true;
        const reactor = yield* WorkflowRunWatchReactor.make.pipe(
          Effect.provide(
            makeDriversLayer((input) =>
              Effect.gen(function* () {
                calls += 1;
                const now = yield* Clock.currentTimeMillis;
                if (rateLimited) {
                  return yield* new WorkflowRunReadError({
                    ...input,
                    reason: "rate-limited",
                    detail: "API rate limit exceeded",
                    retryAt: now + 120_000,
                  });
                }
                return makeSnapshot({
                  runId: 5002,
                  url: "https://github.com/axe-wu/club/actions/runs/5002",
                  status: "completed",
                  conclusion: "success",
                });
              }),
            ),
          ),
        );

        // First sweep hits rate limit.
        yield* reactor.sweep;
        assert.equal(calls, 1);

        // Second sweep within backoff window makes 0 GitHub calls.
        yield* TestClock.adjust("60 seconds");
        yield* reactor.sweep;
        assert.equal(calls, 1);

        // After retryAt passes, sweep resumes and completes.
        rateLimited = false;
        yield* TestClock.adjust("65 seconds");
        yield* reactor.sweep;
        assert.equal(calls, 2);

        const after = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(after.thread.workflowRuns ?? [], []);
        assert.equal(after.messages.length, 1);
        assert.equal(after.messages[0]!.notification?.outcome, "completed");
      }),
  );

  it.effect(
    "trips circuit breaker after 8 consecutive unreadable failures while ignoring transient failures",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("wf-circuit-1");
        yield* createAndWatchThread(threadId, 5003);

        let reason: "failed" | "not-found" = "failed";
        const reactor = yield* WorkflowRunWatchReactor.make.pipe(
          Effect.provide(
            makeDriversLayer((input) =>
              Effect.fail(
                new WorkflowRunReadError({
                  ...input,
                  reason,
                  detail: reason === "failed" ? "502 Bad Gateway" : "404 Not Found",
                }),
              ),
            ),
          ),
        );

        // 10 transient failures must NOT end the watch.
        for (let i = 0; i < 10; i += 1) yield* reactor.sweep;
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.length,
          1,
        );

        // 8 consecutive not-found failures trip the circuit breaker and wake the thread.
        reason = "not-found";
        for (let i = 0; i < 7; i += 1) yield* reactor.sweep;
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.length,
          1,
        );

        yield* reactor.sweep;
        const after = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(after.thread.workflowRuns ?? [], []);
        assert.equal(after.messages.length, 1);
        assert.include(after.messages[0]!.text, "8 times in a row");
      }),
  );

  it.effect(
    "groups multiple threads watching the same run into one GitHub API read and wakes all",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadA = ThreadId.make("wf-group-a");
        const threadB = ThreadId.make("wf-group-b");
        yield* createAndWatchThread(threadA, 5004);
        yield* createAndWatchThread(threadB, 5004);

        let calls = 0;
        const reactor = yield* WorkflowRunWatchReactor.make.pipe(
          Effect.provide(
            makeDriversLayer(() => {
              calls += 1;
              return Effect.succeed(
                makeSnapshot({
                  runId: 5004,
                  url: "https://github.com/axe-wu/club/actions/runs/5004",
                  status: "completed",
                  conclusion: "success",
                }),
              );
            }),
          ),
        );

        yield* reactor.sweep;
        assert.equal(calls, 1);
        assert.equal((yield* projections.getThreadProjection(threadA)).messages.length, 1);
        assert.equal((yield* projections.getThreadProjection(threadB)).messages.length, 1);
      }),
  );

  it.effect(
    "enforces archive/settle lifecycle guards and CAS expectedStartedAt so stale watches never re-arm or duplicate wakes",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        // 1. Archiving or settling rejects arming a watch at the orchestrator lock boundary.
        const archivedId = ThreadId.make("wf-archived-1");
        yield* createAndWatchThread(archivedId, 5101);
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-wf-1"),
          threadId: archivedId,
        });
        assert.deepEqual(
          (yield* projections.getThreadProjection(archivedId)).thread.workflowRuns ?? [],
          [],
        );
        const archiveArmExit = yield* Effect.exit(
          armWatch(archivedId, 5101, { commandSuffix: "after-archive" }),
        );
        assert.isTrue(Exit.isFailure(archiveArmExit));

        const settledId = ThreadId.make("wf-settled-1");
        yield* createAndWatchThread(settledId, 5102);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-wf-1"),
          threadId: settledId,
        });
        assert.deepEqual(
          (yield* projections.getThreadProjection(settledId)).thread.workflowRuns ?? [],
          [],
        );
        const settleArmExit = yield* Effect.exit(
          armWatch(settledId, 5102, { commandSuffix: "after-settle" }),
        );
        assert.isTrue(Exit.isFailure(settleArmExit));

        // 2. CAS check: if Reactor completed or user cancelled while a second watch read was in flight,
        // arming with the stale expectedStartedAt is silently dropped instead of re-arming.
        const casId = ThreadId.make("wf-cas-1");
        yield* createAndWatchThread(casId, 5103, { startedAt: "2026-10-10T00:00:00.000Z" });
        yield* orchestrator.dispatch({
          type: "thread.workflow-run.watch",
          commandId: CommandId.make("cancel-wf-cas-1"),
          threadId: casId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5103,
          watching: false,
        });
        yield* armWatch(casId, 5103, {
          startedAt: "2026-10-10T00:00:00.000Z",
          expectedStartedAt: "2026-10-10T00:00:00.000Z",
          commandSuffix: "stale-rearm",
        });
        assert.deepEqual(
          (yield* projections.getThreadProjection(casId)).thread.workflowRuns ?? [],
          [],
        );

        // 3. Duplicate arm on an existing watch preserves newer Reactor progress (never downgrades
        // in_progress back to queued) while still allowing label updates.
        const dupId = ThreadId.make("wf-dup-progress-1");
        yield* createAndWatchThread(dupId, 5104, {
          startedAt: "2026-10-10T00:00:00.000Z",
          status: "in_progress",
        });
        yield* armWatch(dupId, 5104, {
          startedAt: "2026-10-10T00:00:00.000Z",
          expectedStartedAt: "2026-10-10T00:00:00.000Z",
          status: "queued",
          label: "Release 0.2.64",
          commandSuffix: "dup-stale-queued",
        });
        const dupWatch = (yield* projections.getThreadProjection(dupId)).thread.workflowRuns?.[0];
        assert.equal(dupWatch?.status, "in_progress");
        assert.equal(dupWatch?.label, "Release 0.2.64");

        // 4. Idempotent no-wake terminal cleanup succeeds even if Reactor already removed the watch.
        yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.sync",
          commandId: CommandId.make("cleanup-already-gone-5103"),
          threadId: casId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5103,
          startedAt: "2026-10-10T00:00:00.000Z",
          watch: null,
        });
      }),
  );

  it.effect(
    "isolates failure counters and ETag cache per watch instance so re-armed watches do not inherit stale state",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("wf-rearm-isolation-1");
        yield* createAndWatchThread(threadId, 5201, { startedAt: "2026-10-10T00:00:00.000Z" });

        let mode: "fail" | "progress" = "fail";
        const seenEtags: Array<string | undefined> = [];
        const reactor = yield* WorkflowRunWatchReactor.make.pipe(
          Effect.provide(
            makeDriversLayer((input) => {
              seenEtags.push(input.ifNoneMatch);
              if (mode === "fail") {
                return Effect.fail(
                  new WorkflowRunReadError({
                    ...input,
                    reason: "not-found",
                    detail: "404 Not Found",
                  }),
                );
              }
              return Effect.succeed(
                makeSnapshot({
                  runId: 5201,
                  url: "https://github.com/axe-wu/club/actions/runs/5201",
                  status: "in_progress",
                  etag: 'W/"rearm-1"',
                  updatedAt: "2026-10-10T00:02:00.000Z",
                }),
              );
            }),
          ),
        );

        // 7 failures on watch instance #1 (1 short of circuit breaker).
        for (let i = 0; i < 7; i += 1) yield* reactor.sweep;
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.length,
          1,
        );

        // Cancel and re-arm watch instance #2 with a new startedAt.
        yield* orchestrator.dispatch({
          type: "thread.workflow-run.watch",
          commandId: CommandId.make("cancel-rearm-1"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5201,
          watching: false,
        });
        yield* armWatch(threadId, 5201, {
          startedAt: "2026-10-10T00:01:00.000Z",
          expectedStartedAt: null,
          commandSuffix: "rearm-2",
        });

        // 1 failure on watch instance #2 must NOT trip the circuit breaker.
        yield* reactor.sweep;
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.length,
          1,
        );

        // Progress updates and caches ETag for instance #2; re-arming instance #3 must NOT reuse that ETag.
        mode = "progress";
        yield* reactor.sweep;
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.[0]?.status,
          "in_progress",
        );

        yield* orchestrator.dispatch({
          type: "thread.workflow-run.watch",
          commandId: CommandId.make("cancel-rearm-2"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5201,
          watching: false,
        });
        yield* armWatch(threadId, 5201, {
          startedAt: "2026-10-10T00:03:00.000Z",
          expectedStartedAt: null,
          status: "queued",
          commandSuffix: "rearm-3",
        });

        yield* reactor.sweep;
        assert.equal(seenEtags.at(-1), undefined);
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.[0]?.status,
          "in_progress",
        );
      }),
  );

  it.effect(
    "preserves host rate-limit backoff when a concurrent sibling request on the same host succeeds, and uses the partial SQLite index",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND archived_at IS NULL
            AND CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.workflowRuns') > 0
              ELSE 0 END
        `;
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_workflow_runs_idx"),
          ),
        );

        const threadA = ThreadId.make("wf-concurrent-rl-a");
        const threadB = ThreadId.make("wf-concurrent-rl-b");
        yield* createAndWatchThread(threadA, 5301);
        yield* createAndWatchThread(threadB, 5302);

        const secondInFlight = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();
        let calls = 0;
        const reactor = yield* WorkflowRunWatchReactor.make.pipe(
          Effect.provide(
            makeDriversLayer((input) =>
              Effect.gen(function* () {
                calls += 1;
                const now = yield* Clock.currentTimeMillis;
                if (input.runId === 5301) {
                  yield* Deferred.await(secondInFlight);
                  yield* Deferred.succeed(releaseSecond, undefined);
                  return yield* new WorkflowRunReadError({
                    ...input,
                    reason: "rate-limited",
                    detail: "403 rate limit",
                    retryAt: now + 120_000,
                  });
                }
                // Enter concurrently with 5301, then return success AFTER 5301 fails with rate-limit.
                yield* Deferred.succeed(secondInFlight, undefined);
                yield* Deferred.await(releaseSecond);
                yield* Effect.yieldNow;
                return makeSnapshot({
                  runId: 5302,
                  url: "https://github.com/axe-wu/club/actions/runs/5302",
                  status: "in_progress",
                });
              }),
            ),
          ),
        );

        const firstSweep = yield* Effect.forkChild(reactor.sweep);
        yield* Fiber.join(firstSweep);
        assert.equal(calls, 2);

        // 90 seconds later (still inside the 120s backoff), no GitHub reads may occur.
        yield* TestClock.adjust("90 seconds");
        yield* reactor.sweep;
        assert.equal(calls, 2);
      }),
  );

  it.effect(
    "preserves concurrent label updates across Reactor progress sync and emits no events on no-op or stale arm",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("wf-label-noop-1");
        yield* createAndWatchThread(threadId, 5401);

        // Update the watch label explicitly to "Old Label", then to "New Label".
        yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.arm",
          commandId: CommandId.make("arm-label-old"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5401,
          expectedStartedAt: "2026-10-10T00:00:00.000Z",
          watch: {
            host: "github.com",
            repository: "axe-wu/club",
            runId: 5401,
            url: "https://github.com/axe-wu/club/actions/runs/5401",
            startedAt: "2026-10-10T00:00:00.000Z",
            label: "Old Label",
            status: "queued",
            conclusion: null,
          },
          source: "agent",
        });

        // Duplicate arm with explicit new label updates label; duplicate unlabeled arm emits 0 events and keeps it.
        yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.arm",
          commandId: CommandId.make("arm-label-new"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5401,
          expectedStartedAt: "2026-10-10T00:00:00.000Z",
          watch: {
            host: "github.com",
            repository: "axe-wu/club",
            runId: 5401,
            url: "https://github.com/axe-wu/club/actions/runs/5401",
            startedAt: "2026-10-10T00:00:00.000Z",
            label: "New Label",
            status: "queued",
            conclusion: null,
          },
          source: "agent",
        });

        const noopDuplicate = yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.arm",
          commandId: CommandId.make("arm-noop-unlabeled"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5401,
          expectedStartedAt: "2026-10-10T00:00:00.000Z",
          watch: {
            host: "github.com",
            repository: "axe-wu/club",
            runId: 5401,
            url: "https://github.com/axe-wu/club/actions/runs/5401",
            startedAt: "2026-10-10T00:00:00.000Z",
            status: "queued",
            conclusion: null,
          },
          source: "agent",
        });
        assert.equal(noopDuplicate.storedEvents.length, 0);

        const staleCas = yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.arm",
          commandId: CommandId.make("arm-stale-cas"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5401,
          expectedStartedAt: "2026-09-09T00:00:00.000Z",
          watch: {
            host: "github.com",
            repository: "axe-wu/club",
            runId: 5401,
            url: "https://github.com/axe-wu/club/actions/runs/5401",
            startedAt: "2026-09-09T00:00:00.000Z",
            label: "Stale Label",
            status: "queued",
            conclusion: null,
          },
          source: "agent",
        });
        assert.equal(staleCas.storedEvents.length, 0);

        // Background Reactor progress sync carrying an older label preserves locked "New Label".
        yield* orchestrator.dispatch({
          type: "thread.workflow-run-watch.sync",
          commandId: CommandId.make("sync-progress-old-label"),
          threadId,
          host: "github.com",
          repository: "axe-wu/club",
          runId: 5401,
          startedAt: "2026-10-10T00:00:00.000Z",
          watch: {
            host: "github.com",
            repository: "axe-wu/club",
            runId: 5401,
            url: "https://github.com/axe-wu/club/actions/runs/5401",
            startedAt: "2026-10-10T00:00:00.000Z",
            label: "Old Label",
            status: "in_progress",
            conclusion: null,
          },
        });

        const updated = (yield* projections.getThreadProjection(threadId)).thread.workflowRuns?.[0];
        assert.equal(updated?.status, "in_progress");
        assert.equal(updated?.label, "New Label");
      }),
  );
});
