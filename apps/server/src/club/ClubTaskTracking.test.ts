import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ClubAgent,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Invocation from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import { layerWithRegistry } from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { hubTaskIndexLayer, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { clubParticipantThreadId } from "./ClubAgentMessage.ts";
import { ClubDesktopOwnerInput } from "./ClubDesktopOwnerInput.ts";
import * as ClubTaskTracking from "./ClubTaskTracking.ts";

const now = DateTime.makeUnsafe("2026-11-27T08:00:00.000Z");
const later = DateTime.makeUnsafe("2026-11-27T08:01:00.000Z");
const providerInstanceId = ProviderInstanceId.make("codex");

function makeRun(
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  occurredAt = now,
  overrides?: Partial<OrchestrationV2Run>,
): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    userMessageId: MessageId.make(`msg:${runId}`),
    rootNodeId: NodeId.make(`node:${runId}`),
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    providerThreadId: null,
    activeAttemptId: null,
    status,
    requestedAt: occurredAt,
    startedAt: status === "queued" ? null : occurredAt,
    completedAt: status === "completed" || status === "failed" ? occurredAt : null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeRunEvent(
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  occurredAt = now,
): OrchestrationV2DomainEvent {
  return {
    type: "run.updated",
    id: EventId.make(`ev:${threadId}:${runId}:${status}`),
    threadId,
    runId,
    providerInstanceId,
    occurredAt,
    payload: makeRun(threadId, runId, status, occurredAt),
  };
}

const makeShells = (entries: ReadonlyArray<readonly [ThreadId, OrchestrationV2ThreadShell]>) =>
  new Map<ThreadId, OrchestrationV2ThreadShell>(entries);

const setShell = (
  shells: Map<ThreadId, OrchestrationV2ThreadShell>,
  id: ThreadId,
  patch: Partial<OrchestrationV2ThreadShell>,
) => {
  shells.set(id, { ...shells.get(id)!, ...patch });
};

const makeDmShell = (
  id: ThreadId,
  agentId = "agent-1",
  overrides?: Partial<OrchestrationV2ThreadShell>,
): [ThreadId, OrchestrationV2ThreadShell] => [
  id,
  { ...liveThreadShell(id), club: { kind: "dm", agentId }, ...overrides },
];

const makeTaskShell = (
  id: ThreadId,
  taskNumber: number,
  title: string,
  sourceThreadId: ThreadId,
  overrides?: Partial<OrchestrationV2ThreadShell> & { readonly agentId?: string },
): [ThreadId, OrchestrationV2ThreadShell] => {
  const { agentId = "agent-1", ...rest } = overrides ?? {};
  const status = rest.status ?? "running";
  return [
    id,
    {
      ...liveThreadShell(id, status === "running" ? undefined : { activeRunId: null }),
      status,
      taskNumber,
      title,
      club: { kind: "task", agentId, sourceThreadId },
      ...rest,
    },
  ];
};

const makeParticipantShell = (
  id: ThreadId,
  agentId: string,
  sourceThreadId: ThreadId,
  overrides?: Partial<OrchestrationV2ThreadShell>,
): [ThreadId, OrchestrationV2ThreadShell] => {
  const status = overrides?.status ?? "running";
  return [
    id,
    {
      ...liveThreadShell(id, status === "running" ? undefined : { activeRunId: null }),
      status,
      club: { kind: "participant", agentId, sourceThreadId },
      ...overrides,
    },
  ];
};

const makeWatchShell = (
  id: ThreadId,
  title: string,
  sourceThreadId: ThreadId,
  scheduledTaskId: string,
  overrides?: Partial<OrchestrationV2ThreadShell> & { readonly agentId?: string },
): [ThreadId, OrchestrationV2ThreadShell] => {
  const { agentId = "agent-1", ...rest } = overrides ?? {};
  const status = rest.status ?? "completed";
  return [
    id,
    {
      ...liveThreadShell(id, status === "running" ? undefined : { activeRunId: null }),
      status,
      title,
      club: {
        kind: "watch",
        agentId,
        sourceThreadId,
        scheduledTaskId: ScheduledTaskId.make(scheduledTaskId),
      },
      ...rest,
    },
  ];
};

const baseTurnItem = (threadId: ThreadId, runId: RunId, at: DateTime.Utc) => ({
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});

const makeAssistantTurnItem = (
  threadId: ThreadId,
  runId: RunId,
  text: string,
  opts?: {
    readonly id?: string;
    readonly messageId?: string;
    readonly ordinal?: number;
    readonly at?: DateTime.Utc;
  },
): OrchestrationV2TurnItem => {
  const at = opts?.at ?? now;
  const itemId = opts?.id ?? `item:${runId}`;
  return {
    ...baseTurnItem(threadId, runId, at),
    id: TurnItemId.make(itemId),
    ordinal: opts?.ordinal ?? 1,
    status: "completed",
    type: "assistant_message",
    phase: "final_answer",
    messageId: MessageId.make(opts?.messageId ?? `msg:${itemId}`),
    text,
    streaming: false,
  };
};

const makeApprovalTurnItem = (
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  requestId: RuntimeRequestId,
  prompt: string,
  reason: string,
  id = `item:${requestId}`,
): Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> => ({
  ...baseTurnItem(threadId, runId, now),
  id: TurnItemId.make(id),
  nodeId,
  status: "pending",
  completedAt: null,
  type: "approval_request",
  requestId,
  requestKind: "command",
  prompt,
  reason,
});

const makePendingApprovalRequest = (
  id: RuntimeRequestId,
  nodeId: NodeId,
  kind: "command" | "user_input" = "command",
  overrides?: Partial<OrchestrationV2RuntimeRequest>,
): OrchestrationV2RuntimeRequest => ({
  id,
  nodeId,
  providerTurnId: null,
  nativeRequestRef: null,
  kind,
  status: "pending",
  createdAt: now,
  resolvedAt: null,
  responseCapability: { type: "message" },
  ...overrides,
});

const makeRuntimeRequestEvent = (
  id: string,
  threadId: ThreadId,
  runId: RunId,
  payload: OrchestrationV2RuntimeRequest,
  occurredAt = now,
): OrchestrationV2DomainEvent => ({
  type: "runtime-request.updated",
  id: EventId.make(id),
  threadId,
  runId,
  nodeId: payload.nodeId,
  providerInstanceId,
  occurredAt,
  payload,
});

const makeUserMessage = (
  id: MessageId,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  occurredAt = now,
): OrchestrationV2ThreadProjection["messages"][number] => ({
  id,
  threadId,
  runId,
  nodeId: null,
  role: "user",
  text,
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "server",
  createdAt: occurredAt,
  updatedAt: occurredAt,
});

const flushWake = (
  h: { readonly service: ClubTaskTracking.ClubTaskTracking["Service"] },
  seconds = 6,
) =>
  Effect.gen(function* () {
    yield* h.service.drainEvents;
    yield* TestClock.adjust(Duration.seconds(seconds));
    yield* h.service.drain;
  });

const expectWakeDispatch = (cmd: OrchestrationV2ServerCommand | undefined) => {
  assert.equal(cmd?.type, "message.dispatch");
  return cmd as Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
};

const expectCancelDispatch = (cmd: OrchestrationV2ServerCommand | undefined, runId: RunId) => {
  assert.equal(cmd?.type, "queued-run.cancel");
  if (cmd?.type === "queued-run.cancel") assert.equal(cmd.runId, runId);
};

const withTrackingDb = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(effect.pipe(Effect.provide(SqlitePersistence.layerMemory)));

const defaultClubAgents: Readonly<Record<string, ClubAgent>> = {
  "agent-1": { name: "A酱", description: "测试", defaultProjectId: null, modelSelection: null },
  "agent-2": { name: "Kobe", description: "审计", defaultProjectId: null, modelSelection: null },
  kobe: { name: "Kobe", description: "协作", defaultProjectId: null, modelSelection: null },
};

function makeHarness(initial: {
  readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
  readonly participantAgentsByTask?: Map<ThreadId, ReadonlyArray<string>>;
  readonly activeRunsByThread?: Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>;
  readonly messagesByThread?: Map<
    ThreadId,
    ReadonlyArray<OrchestrationV2ThreadProjection["messages"][number]>
  >;
  readonly pendingRequestsByThread?: Map<ThreadId, ReadonlyArray<OrchestrationV2RuntimeRequest>>;
  readonly turnItemsByThread?: Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>;
  readonly pendingClubDeliveriesByTask?: Set<ThreadId>;
  readonly clubAgents?: Readonly<Record<string, ClubAgent>>;
  readonly failDispatchTimes?: number;
  readonly failShellReadFor?: { readonly threadId: ThreadId; times: number };
  readonly failParticipantsReadFor?: { readonly threadId: ThreadId; times: number };
}) {
  return Effect.gen(function* () {
    const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const clubDeliverySettled = yield* PubSub.unbounded<ThreadId>();
    const subscribed = yield* Deferred.make<void>();
    const deliverySubscribed = yield* Deferred.make<void>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const participantAgentsByTask =
      initial.participantAgentsByTask ?? new Map<ThreadId, ReadonlyArray<string>>();
    const activeRunsByThread =
      initial.activeRunsByThread ?? new Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>();
    const messagesByThread =
      initial.messagesByThread ??
      new Map<ThreadId, ReadonlyArray<OrchestrationV2ThreadProjection["messages"][number]>>();
    const pendingRequestsByThread =
      initial.pendingRequestsByThread ??
      new Map<ThreadId, ReadonlyArray<OrchestrationV2RuntimeRequest>>();
    const turnItemsByThread =
      initial.turnItemsByThread ?? new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
    const pendingClubDeliveriesByTask = initial.pendingClubDeliveriesByTask ?? new Set<ThreadId>();
    let remainingFailures = initial.failDispatchTimes ?? 0;

    const maybeFailRead = (
      spec: { readonly threadId: ThreadId; times: number } | undefined,
      threadId: ThreadId,
    ) => {
      if (spec !== undefined && spec.threadId === threadId && spec.times > 0) {
        spec.times -= 1;
        return Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "sqlite busy" }),
        );
      }
      return null;
    };

    const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.unwrap(
        PubSub.subscribe(events).pipe(
          Effect.tap(() => Deferred.succeed(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
      dispatch: (command) =>
        Effect.suspend(() => {
          if (command.type === "message.dispatch" && remainingFailures > 0) {
            remainingFailures -= 1;
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "temporary sqlite busy",
              }),
            );
          }
          dispatched.push(command);
          return Effect.succeed({
            commandId: command.commandId,
            sequence: dispatched.length,
            events: [],
          } as never);
        }),
    });

    const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (threadId) =>
        Effect.suspend(
          () =>
            maybeFailRead(initial.failShellReadFor, threadId) ??
            Effect.succeed(initial.shells.get(threadId) ?? null),
        ),
      readShellSnapshot: () =>
        Effect.succeed(
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [...initial.shells.values()].filter(
              (s) => s.deletedAt === null && s.archivedAt === null,
            ),
            archivedThreads: [...initial.shells.values()].filter(
              (s) => s.deletedAt === null && s.archivedAt !== null,
            ),
          }),
        ),
      getClubParticipantIds: (taskThreadId) =>
        Effect.suspend(
          () =>
            maybeFailRead(initial.failParticipantsReadFor, taskThreadId) ??
            Effect.succeed(participantAgentsByTask.get(taskThreadId) ?? []),
        ),
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.succeed({
          runs: (activeRunsByThread.get(threadId) ?? []).filter((run) => {
            if (!filter?.runStatuses) return true;
            if (filter.runStatuses.includes(run.status)) return true;
            return (
              filter.includeOpenDelegatedCompletionRuns === true &&
              run.delegatedCompletion?.disposition === "open" &&
              run.delegatedCompletion.delivery != null
            );
          }),
          messages: (messagesByThread.get(threadId) ?? []).filter((message) =>
            filter?.messageIds ? filter.messageIds.includes(message.id) : true,
          ),
          runtimeRequests: (pendingRequestsByThread.get(threadId) ?? []).filter((req) =>
            filter?.runtimeRequestStatuses
              ? filter.runtimeRequestStatuses.includes(req.status)
              : true,
          ),
          turnItems: (turnItemsByThread.get(threadId) ?? []).filter((item) => {
            if (filter?.turnItemRunId !== undefined && item.runId !== filter.turnItemRunId) {
              return false;
            }
            if (filter?.turnItemTypes !== undefined && !filter.turnItemTypes.includes(item.type)) {
              return false;
            }
            if (
              filter?.turnItemNodeIds !== undefined &&
              (item.nodeId === null || !filter.turnItemNodeIds.includes(item.nodeId))
            ) {
              return false;
            }
            return true;
          }),
        } as never),
    });

    const outboxLayer = Layer.mock(EffectOutbox.EffectOutboxV2)({
      hasPendingClubDeliveries: (conversationId) =>
        Effect.succeed(pendingClubDeliveriesByTask.has(conversationId)),
      streamClubDeliverySettled: Stream.unwrap(
        PubSub.subscribe(clubDeliverySettled).pipe(
          Effect.tap(() => Deferred.succeed(deliverySubscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
    });

    const envLayer = Layer.mock(ServerEnvironment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId: EnvironmentId.make("env:test"),
        label: "Test",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "test",
        capabilities: { repositoryIdentity: false },
      }),
    });

    const settingsLayer = ServerSettings.layerTest({
      clubAgents: initial.clubAgents ?? defaultClubAgents,
    });

    const service = yield* ClubTaskTracking.make({
      quiescentDebounce: Duration.seconds(5),
      wakeRetryDelay: Duration.seconds(2),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(orchestratorLayer, projectionLayer, outboxLayer, envLayer, settingsLayer),
      ),
    );
    yield* service.start();
    yield* Deferred.await(subscribed);
    yield* Deferred.await(deliverySubscribed);

    return {
      service,
      events,
      clubDeliverySettled,
      dispatched,
      shells: initial.shells,
      participantAgentsByTask,
      activeRunsByThread,
      messagesByThread,
      pendingRequestsByThread,
      turnItemsByThread,
      pendingClubDeliveriesByTask,
      publishRun: (
        threadId: ThreadId,
        runId: RunId | string,
        status: OrchestrationV2Run["status"],
        at = now,
      ) => PubSub.publish(events, makeRunEvent(threadId, RunId.make(runId), status, at)),
      publishReq: (
        id: string,
        threadId: ThreadId,
        runId: RunId | string,
        req: OrchestrationV2RuntimeRequest,
        at = now,
      ) =>
        PubSub.publish(events, makeRuntimeRequestEvent(id, threadId, RunId.make(runId), req, at)),
    };
  });
}

describe("ClubTaskTracking", () => {
  it.effect("未登记跟踪的任务完成、失败或待审批时，对 DM 零唤醒零打扰", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskId = ThreadId.make("task:untracked");
        const h = yield* makeHarness({
          shells: makeShells([
            makeDmShell(dmId),
            makeTaskShell(taskId, 61, "未跟踪任务", dmId, { status: "completed" }),
          ]),
        });

        yield* h.publishRun(taskId, "run:1", "completed");
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 0);
      }),
    ),
  );

  it.effect.each([true, false])("跨 Agent 群任务在唤醒前复核归属，撤权 %s", (revoked) =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const task = ThreadId.make("club-hub:hub-task:agent-2");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(task, 1, "群任务私有标题", dmId, {
            club: { kind: "task", agentId: "agent-2", hubRoomId: "hub-task" },
          }),
        ]);
        let user = "owner";
        const h = yield* makeHarness({ shells }).pipe(
          Effect.provide(hubTaskIndexLayer("agent-2", () => user)),
        );
        const created = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [task],
        });
        assert.equal(created.status, "tracking");
        assert.equal(created.tasks[0]?.title, "群任务私有标题");
        setShell(shells, task, {
          status: "completed",
          activeRunId: null,
          latestRunId: RunId.make("run:end"),
        });
        yield* h.publishRun(task, "run:end", "completed");
        yield* h.service.drainEvents;
        if (revoked) user = "another-owner";
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 1);
        assert.equal(expectWakeDispatch(h.dispatched[0]).text.includes("群任务私有标题"), !revoked);
      }),
    ),
  );

  it.effect("多任务批量跟踪：组内任一任务未终态时静默，全员终态且过防抖后一次性静默唤醒 DM", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskA = ThreadId.make("task:a");
        const taskB = ThreadId.make("task:b");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(taskA, 61, "任务 A", dmId),
          makeTaskShell(taskB, 62, "任务 B", dmId),
        ]);
        const h = yield* makeHarness({
          shells,
          turnItemsByThread: new Map([
            [
              taskA,
              [makeAssistantTurnItem(taskA, RunId.make("run:a1"), "任务 A 结论：回归全部通过。")],
            ],
          ]),
        });

        const created = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [taskA, taskB],
          note: "汇总两个任务的测试结论",
        });
        assert.equal(created.status, "tracking");

        // taskA 完成但 taskB 仍在运行 -> 静默
        setShell(shells, taskA, {
          status: "completed",
          activeRunId: null,
          latestRunId: RunId.make("run:a1"),
        });
        yield* h.publishRun(taskA, "run:a1", "completed");
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 0);

        // taskB 出现待审批请求（运行中但需人工介入）-> 全员终态 -> 5s 防抖后一次性唤醒
        const req = makePendingApprovalRequest(
          RuntimeRequestId.make("req:approve-1"),
          NodeId.make("node:b1"),
        );
        h.pendingRequestsByThread.set(taskB, [req]);
        yield* h.publishReq("ev:req-b", taskB, "run:b1", req);
        yield* h.service.drainEvents;

        // 防抖窗口未到时不唤醒
        yield* TestClock.adjust(Duration.seconds(3));
        assert.lengthOf(h.dispatched, 0);

        // 防抖到期后一次性静默唤醒 DM
        yield* TestClock.adjust(Duration.seconds(3));
        yield* h.service.drain;
        assert.lengthOf(h.dispatched, 1);

        const wake = expectWakeDispatch(h.dispatched[0]);
        assert.equal(wake.threadId, dmId);
        assert.equal(wake.createdBy, "agent");
        assert.equal(wake.creationSource, "server");
        assert.equal(wake.context?.clubInternalWake?.kind, "task_tracking");
        assert.include(wake.text, "#61 任务 A");
        assert.include(wake.text, "#62 任务 B");
        assert.include(wake.text, "待人工介入");
        assert.include(wake.text, "汇总两个任务的测试结论");
        assert.include(wake.text, "任务 A 结论：回归全部通过。");
      }),
    ),
  );

  it.effect("多 Agent 协作交接：未投递协作消息、协作者活跃、防抖期内恢复运行均阻断或撤销唤醒", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskId = ThreadId.make("task:collab");
        const kobeThreadId = clubParticipantThreadId(taskId, "kobe");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(taskId, 62, "多 Agent 协作任务", dmId),
          makeParticipantShell(kobeThreadId, "kobe", taskId, { status: "idle" }),
        ]);
        const h = yield* makeHarness({
          shells,
          participantAgentsByTask: new Map([[taskId, ["kobe"]]]),
        });

        yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [taskId],
        });

        // 1. 主责完成但有未投递的 club-reply.deliver -> 仍视为进行中，不唤醒
        setShell(shells, taskId, { status: "completed", activeRunId: null });
        h.pendingClubDeliveriesByTask.add(taskId);
        yield* h.publishRun(taskId, "run:1", "completed");
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 0);

        // 2. 投递完成、协作者 Kobe 启动运行 -> 仍不唤醒
        h.pendingClubDeliveriesByTask.delete(taskId);
        setShell(shells, kobeThreadId, { status: "running" });
        yield* h.publishRun(kobeThreadId, "run:k1", "running");
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 0);

        // 3. Kobe 跑完进入防抖窗口，第 2 秒主责恢复运行 -> 立即撤销防抖定时器
        setShell(shells, kobeThreadId, { status: "completed", activeRunId: null });
        yield* h.publishRun(kobeThreadId, "run:k1", "completed");
        yield* h.service.drainEvents;
        yield* TestClock.adjust(Duration.seconds(2));

        setShell(shells, taskId, { status: "running" });
        yield* PubSub.publish(h.events, {
          type: "run.created",
          id: EventId.make("ev:owner-resume"),
          threadId: taskId,
          runId: RunId.make("run:2"),
          providerInstanceId,
          occurredAt: later,
          payload: makeRun(taskId, RunId.make("run:2"), "queued", later, {
            ordinal: 2,
            userMessageId: MessageId.make("msg:run2"),
            rootNodeId: NodeId.make("node:run2"),
          }),
        });
        yield* flushWake(h, 10);
        assert.lengthOf(h.dispatched, 0);

        // 4. 最终主责也完成且全员空闲过防抖 -> 一次性唤醒
        setShell(shells, taskId, {
          status: "completed",
          activeRunId: null,
          latestRunCompletedAt: later,
        });
        yield* h.publishRun(taskId, "run:2", "completed", later);
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);
      }),
    ),
  );

  it.effect("后台任务 / PR watch 阻塞终态，结束后才触发唤醒；协作者失败判定为 failed", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskId = ThreadId.make("task:bg");
        const kobeThreadId = clubParticipantThreadId(taskId, "kobe");
        const bgTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> = [
          { kind: "monitor", taskId: "pull-request-watch:1" },
        ];
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(taskId, 70, "盯 PR 任务", dmId, {
            status: "completed",
            latestRunCompletedAt: now,
            pendingBackgroundTasks: bgTasks,
          }),
          makeParticipantShell(kobeThreadId, "kobe", taskId, {
            status: "failed",
            latestRunCompletedAt: later,
            lastError: "单测执行崩溃",
          }),
        ]);
        const h = yield* makeHarness({
          shells,
          participantAgentsByTask: new Map([[taskId, ["kobe"]]]),
        });

        // PR watch 活跃时判定为 active
        const created = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [taskId],
        });
        assert.equal(created.status, "tracking");
        yield* TestClock.adjust(Duration.seconds(10));
        yield* h.service.drain;
        assert.lengthOf(h.dispatched, 0);

        // PR watch 结束后，主责虽 completed 但协作者后失败 -> 判定为 failed 并唤醒
        setShell(shells, taskId, { pendingBackgroundTasks: [] });
        yield* PubSub.publish(h.events, {
          type: "provider-thread.updated",
          id: EventId.make("ev:bg-clear"),
          threadId: taskId,
          providerInstanceId,
          occurredAt: later,
          payload: {
            id: ProviderThreadId.make("pt:1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            providerSessionId: null,
            appThreadId: taskId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            contextUsage: null,
            nativeMetadata: null,
            createdAt: now,
            updatedAt: later,
          },
        });
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);
        const wake = expectWakeDispatch(h.dispatched[0]);
        assert.include(wake.text, "执行失败");
        assert.include(wake.text, "协作 Agent 执行失败");
        assert.notInclude(wake.text, "单测执行崩溃");
      }),
    ),
  );

  it.effect("唤醒已入队但 DM 尚未开跑时任务恢复运行：自动取消已入队唤醒并退回跟踪中", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskId = ThreadId.make("task:queued-revoke");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(taskId, 71, "可撤销排队唤醒", dmId),
        ]);
        const h = yield* makeHarness({ shells });

        const created = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [taskId],
        });
        assert.equal(created.status, "tracking");

        // 首次完成并触发唤醒
        setShell(shells, taskId, { status: "completed", activeRunId: null });
        yield* h.publishRun(taskId, "run:1", "completed");
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);
        const firstWake = expectWakeDispatch(h.dispatched[0]);

        // 模拟该唤醒在 DM 里仍处于 queued
        const queuedRunId = RunId.make("run:dm-wake-queued");
        h.activeRunsByThread.set(dmId, [
          makeRun(dmId, queuedRunId, "queued", now, {
            ordinal: 9,
            userMessageId: firstWake.messageId,
            rootNodeId: NodeId.make("node:dm-wake"),
          }),
        ]);

        // 任务恢复运行 -> 撤销已入队的唤醒并退回 active
        setShell(shells, taskId, { status: "running" });
        yield* h.publishRun(taskId, "run:2", "running", later);
        yield* h.service.drainEvents;

        assert.lengthOf(h.dispatched, 2);
        expectCancelDispatch(h.dispatched[1], queuedRunId);

        const listed = yield* h.service.listTrackings({ dmThreadId: dmId });
        assert.lengthOf(listed, 1);
        assert.equal(listed[0]?.tracking.status, "active");
      }),
    ),
  );

  it.effect("逆向状态（already_terminal / 去重 / list / cancel）与 DM 定时盯办统一静默唤醒", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const doneTask = ThreadId.make("task:done");
        const liveTask = ThreadId.make("task:live");
        const watchThread = ThreadId.make("thread:watch-1");
        const watchRunId = RunId.make("run:watch-1");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(doneTask, 80, "已完成任务", dmId, { status: "completed" }),
          makeTaskShell(liveTask, 81, "运行中任务", dmId),
          makeWatchShell(watchThread, "每日 UAT 巡检", dmId, "sched:1", {
            latestRunId: watchRunId,
          }),
        ]);
        const h = yield* makeHarness({
          shells,
          turnItemsByThread: new Map([
            [
              watchThread,
              [makeAssistantTurnItem(watchThread, watchRunId, "UAT 健康检查全部通过。")],
            ],
          ]),
        });

        // 已终态的任务不新建等待订阅
        const immediate = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [doneTask],
        });
        assert.equal(immediate.status, "already_terminal");

        // 重复创建同组任务复用同一条 active 订阅
        const first = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [liveTask],
        });
        const second = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [liveTask],
        });
        assert.equal(first.status, "tracking");
        assert.equal(second.status, "tracking");
        if (first.status === "tracking" && second.status === "tracking") {
          assert.equal(first.tracking.trackingId, second.tracking.trackingId);
          // 取消订阅后即使任务完成也不唤醒
          const cancelled = yield* h.service.cancelTracking({
            dmThreadId: dmId,
            trackingId: first.tracking.trackingId,
          });
          assert.equal(cancelled?.status, "cancelled");
          assert.equal(cancelled?.wasActive, true);
        }

        setShell(shells, liveTask, { status: "completed", activeRunId: null });
        yield* h.publishRun(liveTask, "run:live", "completed");
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 0);

        // DM 定时盯办（watch）完成后走同一静默唤醒通道，不写 club.report.append
        yield* h.publishRun(watchThread, watchRunId, "completed");
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);
        const watchWake = expectWakeDispatch(h.dispatched[0]);
        assert.equal(watchWake.context?.clubInternalWake?.kind, "watch");
        assert.equal(watchWake.context?.clubInternalWake?.scheduledTaskId, "sched:1");
        assert.include(watchWake.text, "每日 UAT 巡检");
        assert.include(watchWake.text, "UAT 健康检查全部通过");
      }),
    ),
  );

  it.effect(
    "跨 Agent 跟踪与移交任务仅暴露状态不泄露审批/提问/凭据/错误详情，且重启/瞬时失败可幂等恢复",
    () =>
      withTrackingDb(
        Effect.gen(function* () {
          const dm1 = ThreadId.make("dm:agent-1");
          const dm2 = ThreadId.make("dm:agent-2");
          const peerTask = ThreadId.make("task:peer");
          const handedOffTask = ThreadId.make("task:handed-off-112");
          const peerNodeId = NodeId.make("node:peer-1");
          const peerReqId = RuntimeRequestId.make("req:peer-approval");
          const handoffNodeId = NodeId.make("node:handoff-1");
          const handoffReqId = RuntimeRequestId.make("req:handoff-approval");
          const shells = makeShells([
            makeDmShell(dm1, "agent-1"),
            makeDmShell(dm2, "agent-2"),
            makeTaskShell(peerTask, 90, "同伴的私密任务", dm2, { agentId: "agent-2" }),
            // 移交给同项目同伴后的私聊任务（sourceThreadId 为 dm1，但当前负责 Agent 为 agent-2）仍按 peer 可见性脱敏
            makeTaskShell(handedOffTask, 112, "交接后的核查任务", dm1, { agentId: "agent-2" }),
          ]);
          const h = yield* makeHarness({
            shells,
            failDispatchTimes: 1,
            pendingRequestsByThread: new Map(),
            turnItemsByThread: new Map([
              [
                peerTask,
                [
                  makeApprovalTurnItem(
                    peerTask,
                    RunId.make("run:p1"),
                    peerNodeId,
                    peerReqId,
                    "rm -rf /secret/prod-token",
                    "高危私密凭据操作",
                  ),
                ],
              ],
              [
                handedOffTask,
                [
                  makeApprovalTurnItem(
                    handedOffTask,
                    RunId.make("run:h1"),
                    handoffNodeId,
                    handoffReqId,
                    "cat /secret/handoff-token",
                    "高敏凭据操作",
                  ),
                ],
              ],
            ]),
          });

          const created = yield* h.service.createTracking({
            dmThreadId: dm1,
            agentId: "agent-1",
            taskThreadIds: [peerTask, handedOffTask],
          });
          assert.equal(created.status, "tracking");
          if (created.status === "tracking") {
            const handedOff = created.tasks.find((t) => t.threadId === handedOffTask);
            assert.equal(handedOff?.title, "交接后的核查任务");
            assert.equal(handedOff?.state, "active");
          }

          // 同伴任务与移交任务先后进入待审批终态：list 与唤醒均不得泄露审批命令与理由
          const peerReq = makePendingApprovalRequest(peerReqId, peerNodeId);
          const handoffReq = makePendingApprovalRequest(handoffReqId, handoffNodeId);
          h.pendingRequestsByThread.set(peerTask, [peerReq]);
          h.pendingRequestsByThread.set(handedOffTask, [handoffReq]);
          yield* h.publishReq("ev:peer-req", peerTask, "run:p1", peerReq);
          yield* h.publishReq("ev:handoff-req", handedOffTask, "run:h1", handoffReq);
          yield* h.service.drainEvents;

          const listedBeforeWake = yield* h.service.listTrackings({
            dmThreadId: dm1,
            agentId: "agent-1",
          });
          assert.lengthOf(listedBeforeWake[0]?.tasks ?? [], 2);
          for (const task of listedBeforeWake[0]?.tasks ?? []) {
            assert.equal(task.outcome, "needs_human");
            assert.isUndefined(task.detail);
          }

          // 第 5s 首次派发遭遇瞬时错误 -> 不应取消，保持 waking，2s 后按同一 commandId 重试成功
          yield* TestClock.adjust(Duration.seconds(5));
          assert.lengthOf(h.dispatched, 0);
          const midSql = yield* SqlClient.SqlClient;
          const wakingRows = yield* midSql<{
            readonly status: string;
            readonly wake_message_id: string | null;
          }>`SELECT status, wake_message_id FROM club_task_trackings`;
          assert.equal(wakingRows[0]?.status, "waking");
          assert.isNotNull(wakingRows[0]?.wake_message_id);

          yield* TestClock.adjust(Duration.seconds(3));
          yield* h.service.drain;
          assert.lengthOf(h.dispatched, 1);
          const wake = expectWakeDispatch(h.dispatched[0]);
          assert.equal(wake.messageId, wakingRows[0]?.wake_message_id);
          assert.include(wake.text, "待人工介入");
          assert.notInclude(wake.text, "rm -rf /secret/prod-token");
          assert.notInclude(wake.text, "高危私密凭据操作");
          assert.notInclude(wake.text, "cat /secret/handoff-token");
          assert.notInclude(wake.text, "高敏凭据操作");

          // 模拟落盘 woken 前进程崩溃（手动回置 waking 且 DM 已有该 message）-> 重启不重复派发
          yield* midSql`UPDATE club_task_trackings SET status = 'waking', woken_at = NULL`;
          h.messagesByThread.set(dm1, [
            makeUserMessage(
              MessageId.make(wakingRows[0]!.wake_message_id!),
              dm1,
              RunId.make("run:dm-already"),
              "已落盘唤醒",
            ),
          ]);
          const restarted = yield* makeHarness({
            shells,
            messagesByThread: h.messagesByThread,
            pendingRequestsByThread: h.pendingRequestsByThread,
            turnItemsByThread: h.turnItemsByThread,
          });
          yield* restarted.service.drain;
          assert.lengthOf(restarted.dispatched, 0);
          const reconciledRows = yield* midSql<{
            readonly status: string;
          }>`SELECT status FROM club_task_trackings`;
          assert.equal(reconciledRows[0]?.status, "woken");
        }),
      ),
  );

  it.effect("协作投递耗尽结算、PR watch 取消事件触发终态唤醒；定时盯办支持排队撤回与重启恢复", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const deliveryTask = ThreadId.make("task:delivery-settle");
        const prTask = ThreadId.make("task:pr-watch");
        const watchThread = ThreadId.make("thread:watch-revoke");
        const watchReq = makePendingApprovalRequest(
          RuntimeRequestId.make("req:watch-approve"),
          NodeId.make("node:watch-1"),
        );
        const basePrLink = {
          host: "github.com",
          repository: "example/club",
          number: 101,
          url: "https://github.com/example/club/pull/101",
          source: "agent" as const,
          linkedAt: DateTime.formatIso(now),
          snapshot: null,
          stack: null,
        };
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(deliveryTask, 91, "投递耗尽任务", dmId, { status: "completed" }),
          makeTaskShell(prTask, 92, "PR 监控任务", dmId, {
            status: "completed",
            pullRequests: [
              {
                ...basePrLink,
                watch: {
                  startedAt: DateTime.formatIso(now),
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: DateTime.formatIso(now),
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                },
              },
            ],
          }),
          makeWatchShell(watchThread, "盯办审批撤回", dmId, "sched:watch-revoke", {
            status: "running",
            latestRunId: RunId.make("run:watch-r1"),
          }),
        ]);
        const h = yield* makeHarness({
          shells,
          pendingClubDeliveriesByTask: new Set([deliveryTask]),
        });

        const created = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [deliveryTask, prTask],
        });
        assert.equal(created.status, "tracking");

        // 1. 协作投递重试耗尽结算（无新 run 事件），PR watch 仍活跃 -> 仍静默
        h.pendingClubDeliveriesByTask.delete(deliveryTask);
        yield* PubSub.publish(h.clubDeliverySettled, deliveryTask);
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 0);

        // 2. PR watch 取消（thread.pull-request-link-updated）-> 全员终态 -> 一次性唤醒
        setShell(shells, prTask, { pullRequests: [basePrLink] });
        yield* PubSub.publish(h.events, {
          type: "thread.pull-request-link-updated",
          id: EventId.make("ev:pr-unwatch"),
          threadId: prTask,
          providerInstanceId,
          occurredAt: later,
          payload: basePrLink,
        });
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);

        // 3. 定时盯办因待审批进入终态 -> 唤醒排入 DM 队列 -> 用户解决审批 -> 自动撤回排队唤醒
        h.pendingRequestsByThread.set(watchThread, [watchReq]);
        yield* h.publishReq("ev:watch-req-pending", watchThread, "run:watch-r1", watchReq);
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 2);
        const watchWake = expectWakeDispatch(h.dispatched[1]);

        const queuedWatchRunId = RunId.make("run:dm-watch-queued");
        h.activeRunsByThread.set(dmId, [
          makeRun(dmId, queuedWatchRunId, "queued", later, {
            ordinal: 12,
            userMessageId: watchWake.messageId,
            rootNodeId: NodeId.make("node:dm-watch-queued"),
          }),
        ]);
        const resolvedWatchReq = { ...watchReq, status: "resolved" as const, resolvedAt: later };
        h.pendingRequestsByThread.set(watchThread, [resolvedWatchReq]);
        yield* h.publishReq(
          "ev:watch-req-resolved",
          watchThread,
          "run:watch-r1",
          resolvedWatchReq,
          later,
        );
        yield* h.service.drainEvents;
        assert.lengthOf(h.dispatched, 3);
        expectCancelDispatch(h.dispatched[2], queuedWatchRunId);

        // 4. 定时盯办在防抖期（pending）重启 -> 关闭旧实例后启动新实例，自动恢复并唤醒
        const watchTurnItems = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>([
          [
            watchThread,
            [
              makeAssistantTurnItem(
                watchThread,
                RunId.make("run:watch-r1"),
                "重启后恢复的巡检结果。",
                { ordinal: 2, at: later },
              ),
            ],
          ],
        ]);
        setShell(shells, watchThread, { status: "completed", activeRunId: null });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const beforeCrash = yield* makeHarness({ shells, turnItemsByThread: watchTurnItems });
            yield* beforeCrash.publishRun(watchThread, "run:watch-r1", "completed", later);
            yield* beforeCrash.service.drainEvents;
            // 不等 5s 防抖，直接退出 scope 模拟进程重启
          }),
        );
        const restarted = yield* makeHarness({ shells, turnItemsByThread: watchTurnItems });
        yield* flushWake(restarted);
        assert.lengthOf(restarted.dispatched, 1);
        assert.include(expectWakeDispatch(restarted.dispatched[0]).text, "重启后恢复的巡检结果");
      }),
    ),
  );

  it.effect("撤回中崩溃恢复、盯办未落 pending 重启补齐、读取 DM 临时失败不误取消", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const taskId = ThreadId.make("task:revoke-crash");
        const watchMissed = ThreadId.make("thread:watch-missed");
        const watchAncient = ThreadId.make("thread:watch-ancient");
        const ancientTime = DateTime.makeUnsafe("2020-01-01T00:00:00.000Z");
        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(taskId, 95, "撤回崩溃任务", dmId, { status: "completed" }),
          makeWatchShell(watchMissed, "崩溃漏落盘盯办", dmId, "sched:missed", {
            latestRunId: RunId.make("run:watch-missed-2"),
            updatedAt: later,
          }),
          makeWatchShell(watchAncient, "升级前历史盯办", dmId, "sched:ancient", {
            latestRunId: RunId.make("run:watch-ancient-1"),
            updatedAt: ancientTime,
          }),
        ]);
        const sql = yield* SqlClient.SqlClient;
        const oldWakeMsgId = MessageId.make("club-dm-wake:cancelled-before-start");
        // 1. 预置：revoking 期间 queued-run.cancel 已提交（cancelled 且 startedAt=null），但跟踪尚未写回 active
        yield* sql`
          INSERT INTO club_task_trackings (
            tracking_id, dm_thread_id, agent_id, task_thread_ids_json,
            note, status, wake_generation, wake_message_id, created_at, updated_at, woken_at, cancelled_at
          ) VALUES (
            'track:revoke-crash', ${dmId}, 'agent-1', ${JSON.stringify([taskId])},
            NULL, 'revoking', 1, ${oldWakeMsgId}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, NULL, NULL
          )
        `;
        // 2. 预置：watchMissed 上一轮已 woken(run-1)，新一轮 run-2 在写入 pending 前进程退出
        yield* sql`
          INSERT INTO club_watch_wakes (
            watch_thread_id, dm_thread_id, scheduled_task_id, dedupe_key,
            status, wake_generation, wake_message_id, updated_at
          ) VALUES (
            ${watchMissed}, ${dmId}, 'sched:missed', ${`watch:${watchMissed}:completed:run:watch-missed-1`},
            'woken', 1, 'club-dm-wake:old-watch', ${DateTime.formatIso(now)}
          )
        `;
        yield* sql`INSERT INTO club_task_tracking_meta (key, value) VALUES ('watch_scan_floor_at', ${DateTime.formatIso(now)})`;

        const h = yield* makeHarness({
          shells,
          // 模拟 DM 读投影临时失败 2 次，验证绝不误取消跟踪，恢复后继续唤醒
          failShellReadFor: { threadId: dmId, times: 2 },
          activeRunsByThread: new Map([
            [
              dmId,
              [
                makeRun(dmId, RunId.make("run:dm-cancelled-wake"), "cancelled", now, {
                  ordinal: 5,
                  userMessageId: oldWakeMsgId,
                  startedAt: null,
                  completedAt: now,
                }),
              ],
            ],
          ]),
          messagesByThread: new Map([
            [
              dmId,
              [
                makeUserMessage(
                  oldWakeMsgId,
                  dmId,
                  RunId.make("run:dm-cancelled-wake"),
                  "被撤回的旧唤醒",
                ),
              ],
            ],
          ]),
          turnItemsByThread: new Map([
            [
              watchMissed,
              [
                makeAssistantTurnItem(
                  watchMissed,
                  RunId.make("run:watch-missed-2"),
                  "新一轮巡检补报结果。",
                  { at: later },
                ),
              ],
            ],
            [
              watchAncient,
              [
                makeAssistantTurnItem(
                  watchAncient,
                  RunId.make("run:watch-ancient-1"),
                  "不应补报的历史盯办。",
                  { at: ancientTime },
                ),
              ],
            ],
          ]),
        });

        // 过防抖 + 退避重试窗口后：revoking 任务应恢复并以新 messageId 唤醒；watchMissed 应补报；watchAncient 不应补报
        yield* TestClock.adjust(Duration.seconds(12));
        yield* h.service.drain;

        const dispatches = h.dispatched.filter(
          (
            cmd,
          ): cmd is Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }> =>
            cmd.type === "message.dispatch",
        );
        assert.lengthOf(dispatches, 2);
        const taskWake = dispatches.find(
          (cmd) => cmd.context?.clubInternalWake?.kind === "task_tracking",
        );
        const watchWake = dispatches.find((cmd) => cmd.context?.clubInternalWake?.kind === "watch");
        assert.isDefined(taskWake);
        assert.notEqual(taskWake?.messageId, oldWakeMsgId);
        assert.include(taskWake?.text ?? "", "撤回崩溃任务");
        assert.isDefined(watchWake);
        assert.include(watchWake?.text ?? "", "新一轮巡检补报结果");
        assert.notInclude(watchWake?.text ?? "", "不应补报的历史盯办");
      }),
    ),
  );

  it.effect("协作者读取临时失败不误判终态；防抖期解除两张待人工卡之一后仍重排汇报剩余卡点", () =>
    withTrackingDb(
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:agent-1");
        const collabTask = ThreadId.make("task:collab-read-fail");
        const kobeThreadId = clubParticipantThreadId(collabTask, "kobe");
        const twoCardsTask = ThreadId.make("task:two-cards");
        const nodeId = NodeId.make("node:two-cards");

        const shells = makeShells([
          makeDmShell(dmId),
          makeTaskShell(collabTask, 96, "协作者读失败重试任务", dmId, { status: "completed" }),
          makeParticipantShell(kobeThreadId, "kobe", collabTask),
          makeTaskShell(twoCardsTask, 97, "双卡待人工任务", dmId),
        ]);
        const h = yield* makeHarness({
          shells,
          participantAgentsByTask: new Map([[collabTask, ["kobe"]]]),
          failParticipantsReadFor: { threadId: collabTask, times: 2 },
        });

        // 1. 主责已完成但读协作者列表临时失败 -> 视为 active（重试），绝不提前误报
        const createdCollab = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [collabTask],
        });
        assert.equal(createdCollab.status, "tracking");
        yield* TestClock.adjust(Duration.seconds(10));
        yield* h.service.drain;
        assert.lengthOf(h.dispatched, 0);

        // 协作者真正完成后才唤醒
        setShell(shells, kobeThreadId, { status: "completed", activeRunId: null });
        yield* h.publishRun(kobeThreadId, "run:kobe-done", "completed", later);
        yield* flushWake(h);
        assert.lengthOf(h.dispatched, 1);

        // 2. 双卡待人工：防抖期解除第 1 张卡，第 2 张卡仍待处理且无新事件 -> 重排防抖并汇报第 2 张卡
        const createdCards = yield* h.service.createTracking({
          dmThreadId: dmId,
          agentId: "agent-1",
          taskThreadIds: [twoCardsTask],
        });
        assert.equal(createdCards.status, "tracking");
        const req1 = makePendingApprovalRequest(RuntimeRequestId.make("req:card-1"), nodeId);
        const req2 = makePendingApprovalRequest(
          RuntimeRequestId.make("req:card-2"),
          nodeId,
          "user_input",
        );
        h.pendingRequestsByThread.set(twoCardsTask, [req1, req2]);
        yield* h.publishReq("ev:card-1-pending", twoCardsTask, "run:cards", req1);
        yield* h.service.drainEvents;
        yield* TestClock.adjust(Duration.seconds(2));

        // 仅解除第 1 张卡，第 2 张卡仍 pending
        const resolvedReq1 = { ...req1, status: "resolved" as const, resolvedAt: later };
        h.pendingRequestsByThread.set(twoCardsTask, [resolvedReq1, req2]);
        yield* h.publishReq("ev:card-1-resolved", twoCardsTask, "run:cards", resolvedReq1, later);
        yield* flushWake(h);

        assert.lengthOf(h.dispatched, 2);
        const cardsWake = expectWakeDispatch(h.dispatched[1]);
        assert.include(cardsWake.text, "双卡待人工任务");
        assert.include(cardsWake.text, "待用户回答");

        // 3. 定时盯办已 woken 且仍在 DM 排队时：出现新结果先撤销旧排队唤醒再派发新结果；归档盯办时同样撤销旧排队唤醒
        const watchThread = ThreadId.make("thread:watch-supersede");
        const run1 = RunId.make("run:ws-1");
        const run2 = RunId.make("run:ws-2");
        shells.set(
          watchThread,
          makeWatchShell(watchThread, "可替换盯办", dmId, "sched:supersede", {
            latestRunId: run1,
          })[1],
        );
        h.turnItemsByThread.set(watchThread, [
          makeAssistantTurnItem(watchThread, run1, "旧巡检结果"),
          makeAssistantTurnItem(watchThread, run2, "新巡检结果", { ordinal: 2, at: later }),
        ]);
        yield* h.publishRun(watchThread, run1, "completed", now);
        yield* flushWake(h);
        const firstWatchWake = expectWakeDispatch(h.dispatched[2]);

        // 模拟 run1 的唤醒仍在 DM 队列，此时 run2 完成 -> 先撤销 run1 排队唤醒，再派发 run2
        const dmQueuedRun1 = RunId.make("run:dm-ws-1");
        h.activeRunsByThread.set(dmId, [
          makeRun(dmId, dmQueuedRun1, "queued", now, {
            ordinal: 20,
            userMessageId: firstWatchWake.messageId,
          }),
        ]);
        setShell(shells, watchThread, { latestRunId: run2 });
        yield* h.publishRun(watchThread, run2, "completed", later);
        yield* h.service.drainEvents;
        expectCancelDispatch(h.dispatched[3], dmQueuedRun1);

        // 清理已撤销的 queued run，等待防抖后派发 run2
        h.activeRunsByThread.set(dmId, []);
        yield* TestClock.adjust(Duration.seconds(6));
        yield* h.service.drain;
        const secondWatchWake = expectWakeDispatch(h.dispatched[4]);
        assert.include(secondWatchWake.text, "新巡检结果");

        const dmQueuedRun2 = RunId.make("run:dm-ws-2");
        h.activeRunsByThread.set(dmId, [
          makeRun(dmId, dmQueuedRun2, "queued", later, {
            ordinal: 21,
            userMessageId: secondWatchWake.messageId,
          }),
        ]);
        setShell(shells, watchThread, { archivedAt: later });
        yield* PubSub.publish(h.events, {
          type: "thread.archived",
          id: EventId.make("ev:watch-archived"),
          threadId: watchThread,
          providerInstanceId,
          occurredAt: later,
          payload: shells.get(watchThread) as never,
        });
        yield* h.service.drainEvents;
        expectCancelDispatch(h.dispatched[5], dmQueuedRun2);
      }),
    ),
  );
});

describe("Orchestrator clubInternalWake authorization & visibility", () => {
  it.effect(
    "拒绝伪造/改写 clubInternalWake；入队保留 Owner 凭据；对预览、会话内查找与 t3_queue 完全隐藏",
    () =>
      Effect.gen(function* () {
        const dmId = ThreadId.make("dm:wake-auth");
        const projectId = ProjectId.make("proj:wake-auth");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projects = yield* ProjectStore.ProjectStoreV2;

        const createDm = (threadId: ThreadId, commandId: string, title: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(commandId),
            threadId,
            projectId,
            title,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            club: { kind: "dm", agentId: "agent-1" },
            createdBy: "user",
            creationSource: "web",
          });

        const dispatchOwnerTurn = (
          threadId: ThreadId,
          commandId: string,
          messageId: string,
          text: string,
        ) => {
          const cmdId = CommandId.make(commandId);
          return orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: cmdId,
              threadId,
              messageId: MessageId.make(messageId),
              text,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.provideService(ClubDesktopOwnerInput, {
                commandId: cmdId,
                agentId: "agent-1",
                isCurrent: Effect.succeed(true),
              }),
            );
        };

        const dispatchWake = (
          threadId: ThreadId,
          commandId: string,
          messageId: string,
          text: string,
          trackingId: string,
          authorized = true,
        ) => {
          const cmdId = CommandId.make(commandId);
          const effect = orchestrator.dispatch({
            type: "message.dispatch",
            commandId: cmdId,
            threadId,
            messageId: MessageId.make(messageId),
            text,
            attachments: [],
            context: {
              version: 1,
              records: [],
              clubInternalWake: { kind: "task_tracking", trackingId },
            },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          return authorized
            ? effect.pipe(
                Effect.provideService(ClubTaskTracking.ClubInternalWakeInput, {
                  commandId: cmdId,
                  threadId,
                }),
              )
            : effect;
        };

        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("ev:create-proj"),
          aggregateKind: "project",
          aggregateId: projectId,
          type: "project.created",
          occurredAt: DateTime.formatIso(now),
          commandId: CommandId.make("cmd:create-proj"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: "Wake Auth Project",
            workspaceRoot: "/tmp/wake-auth",
            defaultModelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            scripts: [],
            createdAt: DateTime.formatIso(now),
            updatedAt: DateTime.formatIso(now),
          },
        });

        yield* createDm(dmId, "cmd:create-dm", "小助手");

        // 1. 未提供 ClubInternalWakeInput 时拒绝 message.dispatch 伪造
        const forged = yield* Effect.exit(
          dispatchWake(
            dmId,
            "cmd:forged-wake",
            "msg:forged-wake",
            "伪造的内部唤醒",
            "track:1",
            false,
          ),
        );
        assert.equal(forged._tag, "Failure");

        // 2. Owner 在 DM 发起运行中轮次（携带 ClubDesktopOwnerInput）
        yield* dispatchOwnerTurn(
          dmId,
          "cmd:owner-active",
          "msg:owner-active",
          "请帮我检查当前分支",
        );
        const activeOwnerRunId = (yield* projections.getThreadShell(dmId))?.activeRunId;
        assert.isNotNull(activeOwnerRunId);
        assert.equal(yield* orchestrator.isClubOwnerInput(dmId, activeOwnerRunId!), true);

        // 3. 排队一条普通消息 + 一条服务端授权的静默内部唤醒
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:normal-queued"),
          threadId: dmId,
          messageId: MessageId.make("msg:normal-queued"),
          text: "用户普通排队消息",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        const dmOwnerKeep = ThreadId.make("dm:owner-keep");
        yield* createDm(dmOwnerKeep, "cmd:create-dm-keep", "凭据保留测试");
        yield* dispatchOwnerTurn(
          dmOwnerKeep,
          "cmd:owner-keep-run",
          "msg:owner-keep-run",
          "用户主轮次",
        );
        const ownerKeepRunId = (yield* projections.getThreadShell(dmOwnerKeep))!.activeRunId!;
        yield* dispatchWake(
          dmOwnerKeep,
          "cmd:auth-wake-keep",
          "msg:auth-wake-keep",
          "[系统内部唤醒·任务跟踪完成] SECRET_WAKE_MARKER",
          "track:keep",
        );
        // 内部唤醒仅入队时，当前运行中的 Owner 轮次凭据仍有效
        assert.equal(yield* orchestrator.isClubOwnerInput(dmOwnerKeep, ownerKeepRunId), true);

        // 4. 拒绝通过队列命令伪造、改写、提前、重排或未授权取消内部唤醒
        const normalQueuedRun = (yield* projections.getThreadRecords(dmId, ["runs"], {
          runStatuses: ["queued"],
        })).runs[0]!;
        const wakeQueuedRun = (yield* projections.getThreadRecords(dmOwnerKeep, ["runs"], {
          runStatuses: ["queued"],
        })).runs[0]!;
        const unauthorizedQueueCommands: ReadonlyArray<OrchestrationV2ServerCommand> = [
          {
            type: "queued-run.edit",
            commandId: CommandId.make("cmd:forged-edit"),
            threadId: dmId,
            runId: normalQueuedRun.id,
            text: "企图伪造隐藏",
            context: {
              version: 1,
              records: [],
              clubInternalWake: { kind: "task_tracking", trackingId: "track:forged" },
            },
          },
          {
            type: "queued-run.edit",
            commandId: CommandId.make("cmd:edit-wake"),
            threadId: dmOwnerKeep,
            runId: wakeQueuedRun.id,
            text: "企图改写内部唤醒",
          },
          {
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("cmd:promote-wake"),
            threadId: dmOwnerKeep,
            queuedRunId: wakeQueuedRun.id,
            targetRunId: ownerKeepRunId,
          },
          {
            type: "queued-run.reorder",
            commandId: CommandId.make("cmd:reorder-wake"),
            threadId: dmOwnerKeep,
            runId: wakeQueuedRun.id,
            beforeRunId: null,
          },
          {
            type: "queued-run.cancel",
            commandId: CommandId.make("cmd:unauth-cancel-wake"),
            threadId: dmOwnerKeep,
            runId: wakeQueuedRun.id,
          },
          {
            type: "queued-run.start",
            commandId: CommandId.make("cmd:start-wake"),
            threadId: dmOwnerKeep,
            runId: wakeQueuedRun.id,
          },
        ];
        for (const command of unauthorizedQueueCommands) {
          assert.equal((yield* Effect.exit(orchestrator.dispatch(command)))._tag, "Failure");
        }

        // 被拒绝的 edit / promote / reorder / start / cancel 不得清掉当前运行中 Owner 轮次的凭据
        assert.equal(yield* orchestrator.isClubOwnerInput(dmOwnerKeep, ownerKeepRunId), true);

        // 5. 空闲 DM 上授权派发内部唤醒：不进入 latestVisibleMessage，且 ThreadFind 搜索不到内部唤醒原文
        const dmIdle = ThreadId.make("dm:wake-idle");
        yield* createDm(dmIdle, "cmd:create-dm-idle", "空闲私聊");
        yield* dispatchWake(
          dmIdle,
          "cmd:auth-wake",
          "msg:auth-wake",
          "[系统内部唤醒·任务跟踪完成] UNIQUE_INTERNAL_WAKE_TOKEN",
          "track:1",
        );
        const shell = yield* projections.getThreadShell(dmIdle);
        assert.isNotNull(shell);
        assert.isNull(shell!.latestVisibleMessage);
        assert.equal(Option.isSome(Option.fromNullishOr(shell!.latestRunId)), true);

        const findHidden = yield* projections.searchThread({
          threadId: dmIdle,
          query: "UNIQUE_INTERNAL_WAKE_TOKEN",
        });
        assert.equal(findHidden.totalMatches, 0);
        const findVisible = yield* projections.searchThread({
          threadId: dmId,
          query: "请帮我检查当前分支",
        });
        assert.equal(findVisible.totalMatches, 1);

        // 6. t3_queue list / read / cancel 对 clubInternalWake 完全隐藏
        const threadMcpLayer = (() => {
          const deps = Layer.mergeAll(
            Layer.succeed(Invocation.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-test"),
              capabilities: new Set(["orchestration"] as const),
              thread: {
                threadId: dmOwnerKeep,
                providerSessionId: "test-session",
                providerInstanceId,
              },
              client: undefined,
              issuedAt: 0,
              requestNamespace: "req:queue",
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
              getProjectThreadRecords: (input, fields, filter) =>
                Effect.gen(function* () {
                  const thread = yield* projections.getThread(input.threadId);
                  const records = yield* projections.getThreadRecords(
                    input.threadId,
                    fields,
                    filter,
                  );
                  return { ...records, thread } as never;
                }).pipe(Effect.orDie),
              getMessagesById: (id, messageIds) =>
                projections.getThreadRecords(id, ["messages"], { messageIds }).pipe(
                  Effect.map(
                    ({ messages }) => new Map(messages.map((message) => [message.id, message])),
                  ),
                  Effect.orDie,
                ),
              dispatch: (cmd) => orchestrator.dispatch(cmd),
            }),
            Layer.mock(ThreadSearch.ThreadSearch)({}),
            Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(7)),
            ),
          );
          return Layer.merge(
            deps,
            McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer).pipe(Layer.provide(deps)),
          );
        })();
        const queueCheck = yield* Effect.gen(function* () {
          const toolkit = yield* ThreadToolkit;
          const runQueue = (input: Parameters<typeof toolkit.handle<"t3_queue">>[1]) =>
            toolkit.handle("t3_queue", input).pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((chunks) => chunks.at(-1)),
            );
          return {
            listed: (yield* runQueue({ action: "list" }))?.result,
            read: yield* runQueue({ action: "read", queuedRunId: wakeQueuedRun.id }),
            cancel: yield* runQueue({ action: "cancel", queuedRunId: wakeQueuedRun.id }),
          };
        }).pipe(Effect.provide(threadMcpLayer));
        assert.deepEqual(queueCheck.listed, { items: [], nextCursor: null });
        assert.equal(queueCheck.read?.isFailure, true);
        assert.equal(queueCheck.cancel?.isFailure, true);

        // 带 ClubInternalWakeInput 授权的 queued-run.cancel 允许服务端撤回内部唤醒
        const authCancelCmdId = CommandId.make("cmd:auth-cancel-wake");
        yield* orchestrator
          .dispatch({
            type: "queued-run.cancel",
            commandId: authCancelCmdId,
            threadId: dmOwnerKeep,
            runId: wakeQueuedRun.id,
          })
          .pipe(
            Effect.provideService(ClubTaskTracking.ClubInternalWakeInput, {
              commandId: authCancelCmdId,
              threadId: dmOwnerKeep,
            }),
          );
        const remainingQueued = (yield* projections.getThreadRecords(dmOwnerKeep, ["runs"], {
          runStatuses: ["queued"],
        })).runs;
        assert.lengthOf(remainingQueued, 0);
      }).pipe(
        Effect.provide(
          (() => {
            const databaseLayer = SqlitePersistence.layerMemory;
            return Layer.merge(
              ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
              layerWithRegistry(
                { name: "club-internal-wake" },
                ProviderAdapterRegistry.layerFromAdapters([
                  {
                    instanceId: providerInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
                    planSelectionTransition: () =>
                      Effect.succeed({ type: "apply_on_next_turn" as const }),
                    openSession: () => Effect.die("No provider process needed for wake test"),
                  } as ProviderAdapter.ProviderAdapterV2["Service"],
                ]),
                {
                  databaseLayer,
                  useThreadManagementService: false,
                  runEffectWorker: false,
                  settingsLayer: ServerSettings.layerTest({
                    clubAgents: {
                      "agent-1": {
                        name: "小助手",
                        description: "测试",
                        modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
                        defaultProjectId: ProjectId.make("proj:wake-auth"),
                      },
                    },
                  }).pipe(Layer.orDie),
                },
              ),
            );
          })(),
        ),
      ),
  );

  it.effect("cleanupTrackingsForHandoff 只清理原负责人旧跟踪，支持合组摘除且不动第三方旁观", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dmA = ThreadId.make("dm:agent-1");
        const dmPeer = ThreadId.make("dm:agent-2");
        const task1 = ThreadId.make("task:handoff-1");
        const task2 = ThreadId.make("task:handoff-2");
        const projectId = ProjectId.make("proj:club");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [dmA, { ...liveThreadShell(dmA), projectId, club: { kind: "dm", agentId: "agent-1" } }],
          [
            dmPeer,
            { ...liveThreadShell(dmPeer), projectId, club: { kind: "dm", agentId: "agent-2" } },
          ],
          [
            task1,
            {
              ...liveThreadShell(task1),
              projectId,
              status: "running",
              taskNumber: 121,
              title: "移交任务 1",
              club: { kind: "task", agentId: "agent-1", sourceThreadId: dmA },
            },
          ],
          [
            task2,
            {
              ...liveThreadShell(task2),
              projectId,
              status: "running",
              taskNumber: 122,
              title: "保留任务 2",
              club: { kind: "task", agentId: "agent-1", sourceThreadId: dmA },
            },
          ],
        ]);
        const harness = yield* makeHarness({
          shells,
          clubAgents: {
            "agent-1": {
              name: "产品阿派",
              description: "原负责人",
              modelSelection: null,
              defaultProjectId: projectId,
            },
            "agent-2": {
              name: "产品小宁",
              description: "第三方旁观",
              modelSelection: null,
              defaultProjectId: projectId,
            },
          },
        });

        const single = yield* harness.service.createTracking({
          dmThreadId: dmA,
          agentId: "agent-1",
          taskThreadIds: [task1],
          note: "单任务跟踪",
        });
        assert.equal(single.status, "tracking");

        const grouped = yield* harness.service.createTracking({
          dmThreadId: dmA,
          agentId: "agent-1",
          taskThreadIds: [task1, task2],
          note: "合组跟踪",
        });
        assert.equal(grouped.status, "tracking");

        const peerTrack = yield* harness.service.createTracking({
          dmThreadId: dmPeer,
          agentId: "agent-2",
          taskThreadIds: [task1],
          note: "第三方旁观跟踪",
        });
        assert.equal(peerTrack.status, "tracking");

        const cleaned = yield* harness.service.cleanupTrackingsForHandoff({
          taskThreadId: task1,
          fromAgentId: "agent-1",
        });
        assert.deepEqual(cleaned, { cancelledCount: 1, trimmedCount: 1 });

        const listA = yield* harness.service.listTrackings({
          dmThreadId: dmA,
          includeHistory: true,
        });
        const singleAfter = listA.find((row) => row.tracking.note === "单任务跟踪");
        const groupedAfter = listA.find((row) => row.tracking.note === "合组跟踪");
        assert.equal(singleAfter?.tracking.status, "cancelled");
        assert.equal(singleAfter?.tracking.cancelReason, "handoff_cleanup");
        assert.equal(groupedAfter?.tracking.status, "active");
        assert.deepEqual(groupedAfter?.tracking.taskThreadIds, [task2]);

        const listPeer = yield* harness.service.listTrackings({ dmThreadId: dmPeer });
        assert.lengthOf(listPeer, 1);
        assert.deepEqual(listPeer[0]?.tracking.taskThreadIds, [task1]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    ),
  );

  it.effect("enforceAgentUsageLimit 自动终止该 Agent 跟踪并停用 PR 监控，不连坐其他 Agent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dm1 = ThreadId.make("dm:agent-1");
        const dm2 = ThreadId.make("dm:agent-2");
        const task1 = ThreadId.make("task:limit-1");
        const projectId = ProjectId.make("proj:club");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [dm1, { ...liveThreadShell(dm1), projectId, club: { kind: "dm", agentId: "agent-1" } }],
          [dm2, { ...liveThreadShell(dm2), projectId, club: { kind: "dm", agentId: "agent-2" } }],
          [
            task1,
            {
              ...liveThreadShell(task1),
              projectId,
              status: "running",
              taskNumber: 130,
              title: "额度治理任务",
              club: { kind: "task", agentId: "agent-1", sourceThreadId: dm1 },
              pullRequests: [
                {
                  host: "github.com",
                  repository: "example/club",
                  number: 2999,
                  url: "https://github.com/example/club/pull/2999",
                  source: "agent",
                  linkedAt: "2026-12-11T09:00:00.000Z",
                  snapshot: null,
                  stack: null,
                  watch: {
                    startedAt: "2026-12-11T09:00:00.000Z",
                    headSha: null,
                    failedChecks: [],
                    passed: false,
                    passedChecks: [],
                    remarksThrough: "2026-12-11T09:00:00.000Z",
                    remarkIds: [],
                    conflicting: false,
                    wakes: 0,
                  },
                },
              ],
            },
          ],
        ]);
        const harness = yield* makeHarness({
          shells,
          clubAgents: {
            "agent-1": {
              name: "A酱",
              description: "测试",
              modelSelection: null,
              defaultProjectId: projectId,
            },
            "agent-2": {
              name: "产品小宁",
              description: "测试",
              modelSelection: null,
              defaultProjectId: projectId,
            },
          },
        });

        yield* harness.service.createTracking({
          dmThreadId: dm1,
          agentId: "agent-1",
          taskThreadIds: [task1],
          note: "A酱跟踪",
        });
        yield* harness.service.createTracking({
          dmThreadId: dm2,
          agentId: "agent-2",
          taskThreadIds: [task1],
          note: "小宁旁观",
        });

        const watchersBefore = yield* harness.service.listTaskWatchers({ threadId: task1 });
        assert.equal(watchersBefore.watchers.length, 3); // 2 task_track + 1 pr_watch

        const governed = yield* harness.service.enforceAgentUsageLimit({
          agentId: "agent-1",
          resetAt: "2026-12-11T15:00:00.000Z",
        });
        assert.equal(governed.cancelledTrackings, 1);
        assert.equal(governed.unwatchedPrs, 1);

        const list1 = yield* harness.service.listTrackings({
          dmThreadId: dm1,
          includeHistory: true,
        });
        assert.equal(list1[0]?.tracking.status, "cancelled");
        assert.equal(list1[0]?.tracking.cancelReason, "agent_usage_limit");

        const list2 = yield* harness.service.listTrackings({ dmThreadId: dm2 });
        assert.lengthOf(list2, 1);
        assert.equal(list2[0]?.tracking.status, "active");

        const unwatchCmd = harness.dispatched.find(
          (cmd) => cmd.type === "thread.pull-request.watch" && cmd.watching === false,
        );
        assert.isDefined(unwatchCmd);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    ),
  );

  it.effect("listTaskWatchers 与 cancelTaskWatcher 支持从任务维度查看并取消跟踪", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dm1 = ThreadId.make("dm:agent-1");
        const task1 = ThreadId.make("task:watch-1");
        const projectId = ProjectId.make("proj:club");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [dm1, { ...liveThreadShell(dm1), projectId, club: { kind: "dm", agentId: "agent-1" } }],
          [
            task1,
            {
              ...liveThreadShell(task1),
              projectId,
              status: "running",
              taskNumber: 131,
              title: "任务维度查看监听",
              club: { kind: "task", agentId: "agent-1", sourceThreadId: dm1 },
            },
          ],
        ]);
        const harness = yield* makeHarness({
          shells,
          clubAgents: {
            "agent-1": {
              name: "A酱",
              description: "测试",
              modelSelection: null,
              defaultProjectId: projectId,
            },
          },
        });

        const created = yield* harness.service.createTracking({
          dmThreadId: dm1,
          agentId: "agent-1",
          taskThreadIds: [task1],
          note: "任务完成后通知",
        });
        assert.equal(created.status, "tracking");

        const listed = yield* harness.service.listTaskWatchers({ threadId: task1 });
        assert.lengthOf(listed.watchers, 1);
        assert.equal(listed.watchers[0]?.kind, "task_track");
        assert.equal(listed.watchers[0]?.watcherAgentName, "A酱");
        assert.equal(listed.watchers[0]?.note, "任务完成后通知");
        assert.equal(listed.watchers[0]?.canCancel, true);

        const mismatched = yield* harness.service.cancelTaskWatcher({
          kind: "task_track",
          id: listed.watchers[0]!.id,
          taskThreadId: ThreadId.make("task:unrelated"),
        });
        assert.deepEqual(mismatched, { ok: false });
        assert.lengthOf((yield* harness.service.listTaskWatchers({ threadId: task1 })).watchers, 1);

        const cancelled = yield* harness.service.cancelTaskWatcher({
          kind: "task_track",
          id: listed.watchers[0]!.id,
          taskThreadId: task1,
        });
        assert.deepEqual(cancelled, { ok: true });

        const after = yield* harness.service.listTaskWatchers({ threadId: task1 });
        assert.lengthOf(after.watchers, 0);

        // 已 woken 且唤醒已落地的记录不可被 cancelTaskWatcher 回改或复活。
        const sql = yield* SqlClient.SqlClient;
        const wokenTrack = yield* harness.service.createTracking({
          dmThreadId: dm1,
          agentId: "agent-1",
          taskThreadIds: [task1],
          note: "已唤醒记录",
        });
        if (wokenTrack.status !== "tracking") {
          assert.fail("expected tracking status");
        }
        yield* sql`
          UPDATE club_task_trackings
          SET status = 'woken', woken_at = '2026-12-11T09:10:00.000Z'
          WHERE tracking_id = ${wokenTrack.tracking.trackingId}
        `;
        const cancelWoken = yield* harness.service.cancelTaskWatcher({
          kind: "task_track",
          id: wokenTrack.tracking.trackingId,
          taskThreadId: task1,
        });
        assert.deepEqual(cancelWoken, { ok: false });
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
    ),
  );

  it.effect(
    "协办线程处于 open delegatedCompletion.delivery 窗口时保持活跃，并在 subagent.updated 收尾后重新评估唤醒 DM",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dmId = ThreadId.make("dm:agent-1");
          const taskId = ThreadId.make("task:subagent-wake");
          const participantId = clubParticipantThreadId(taskId, "kobe");
          const peerRunId = RunId.make("run:peer-1");
          const childNodeId = NodeId.make("node:child-1");
          const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
            [dmId, { ...liveThreadShell(dmId), club: { kind: "dm", agentId: "agent-1" } }],
            [
              taskId,
              {
                ...liveThreadShell(taskId),
                status: "completed",
                taskNumber: 121,
                title: "协办子任务验收",
                club: { kind: "task", agentId: "agent-1", sourceThreadId: dmId },
              },
            ],
            [
              participantId,
              {
                ...liveThreadShell(participantId),
                status: "completed",
                club: {
                  kind: "participant",
                  agentId: "kobe",
                  sourceThreadId: taskId,
                },
              },
            ],
          ]);
          const activeRunsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>([
            [
              participantId,
              [
                makeRun(participantId, peerRunId, "completed", now, {
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: {
                      generation: 1,
                      messageId: MessageId.make("msg:pending-wake"),
                      taskIds: [childNodeId],
                    },
                  },
                }),
              ],
            ],
          ]);
          const h = yield* makeHarness({
            shells,
            participantAgentsByTask: new Map([[taskId, ["kobe"]]]),
            activeRunsByThread,
          });

          const created = yield* h.service.createTracking({
            dmThreadId: dmId,
            agentId: "agent-1",
            taskThreadIds: [taskId],
          });
          assert.equal(created.status, "tracking");

          // open delegatedCompletion.delivery 窗口期：即使过了防抖也不得误判终态并提前唤醒 DM。
          yield* TestClock.adjust(Duration.seconds(10));
          yield* h.service.drain;
          assert.lengthOf(h.dispatched, 0);

          // 模拟 delivery 清空且仅收到 subagent.updated（先进入防抖窗口，再用 claimed 事件撤销防抖，最后 acknowledged 唤醒）。
          activeRunsByThread.set(participantId, [
            makeRun(participantId, peerRunId, "completed", later, {
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: null,
              },
            }),
          ]);
          yield* PubSub.publish(h.events, {
            type: "subagent.updated",
            id: EventId.make("ev:subagent-terminal-1"),
            threadId: participantId,
            runId: peerRunId,
            nodeId: childNodeId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: childNodeId,
              threadId: participantId,
              runId: peerRunId,
              parentNodeId: NodeId.make("node:peer-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("thread:child-1"),
              nativeTaskRef: null,
              prompt: "验收",
              title: "验收小严",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "acknowledged", observedByRunId: peerRunId },
              status: "completed",
              result: "通过",
              startedAt: now,
              completedAt: later,
              updatedAt: later,
            },
          });
          yield* h.service.drainEvents;
          // 仍在 5s 防抖窗口内：若突然收到新的 claimed 子任务事件，必须按 active 立即撤销防抖唤醒！
          yield* TestClock.adjust(Duration.seconds(2));
          activeRunsByThread.set(participantId, [
            makeRun(participantId, peerRunId, "completed", later, {
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 3,
                delivery: {
                  generation: 2,
                  messageId: MessageId.make("msg:pending-wake-2"),
                  taskIds: [childNodeId],
                },
              },
            }),
          ]);
          yield* PubSub.publish(h.events, {
            type: "subagent.updated",
            id: EventId.make("ev:subagent-claimed-revoke"),
            threadId: participantId,
            runId: peerRunId,
            nodeId: childNodeId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: childNodeId,
              threadId: participantId,
              runId: peerRunId,
              parentNodeId: NodeId.make("node:peer-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("thread:child-1"),
              nativeTaskRef: null,
              prompt: "验收",
              title: "验收小严",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "claimed", observedByRunId: null },
              status: "completed",
              result: "通过",
              startedAt: now,
              completedAt: later,
              updatedAt: later,
            },
          });
          yield* h.service.drainEvents;
          yield* TestClock.adjust(Duration.seconds(6));
          yield* h.service.drain;
          assert.lengthOf(h.dispatched, 0);

          // 最终 delivery 再次清空且 subagent.updated 收尾 -> 防抖后正常唤醒 DM。
          activeRunsByThread.set(participantId, [
            makeRun(participantId, peerRunId, "completed", later, {
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 3,
                delivery: null,
              },
            }),
          ]);
          yield* PubSub.publish(h.events, {
            type: "subagent.updated",
            id: EventId.make("ev:subagent-terminal-final"),
            threadId: participantId,
            runId: peerRunId,
            nodeId: childNodeId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            occurredAt: later,
            payload: {
              id: childNodeId,
              threadId: participantId,
              runId: peerRunId,
              parentNodeId: NodeId.make("node:peer-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("thread:child-1"),
              nativeTaskRef: null,
              prompt: "验收",
              title: "验收小严",
              model: null,
              completionWake: "always",
              completionDelivery: { state: "acknowledged", observedByRunId: peerRunId },
              status: "completed",
              result: "通过",
              startedAt: now,
              completedAt: later,
              updatedAt: later,
            },
          });
          yield* h.service.drainEvents;
          yield* TestClock.adjust(Duration.seconds(6));
          yield* h.service.drain;
          assert.lengthOf(h.dispatched, 1);
          assert.equal(h.dispatched[0]?.type, "message.dispatch");
        }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
      ),
  );
});
