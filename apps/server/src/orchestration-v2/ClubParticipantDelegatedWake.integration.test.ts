import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { ClubAgentMessageInput, clubParticipantThreadId } from "../club/ClubAgentMessage.ts";
import { ClubDesktopOwnerInput } from "../club/ClubDesktopOwnerInput.ts";
import * as ClubTaskTracking from "../club/ClubTaskTracking.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const taskProjectId = ProjectId.make("proj:club-task");
const otherProjectId = ProjectId.make("proj:backend-default");
const primaryAgentId = "agent-primary";
const scratchPeerAgentId = "agent-backend-scratch";
const otherProjectPeerAgentId = "agent-backend-other-proj";

const makeRuntimeLayer = () => {
  const layerPlatformTest = Layer.merge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused"),
    }),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-club-participant-delegated-wake-",
  });
  const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(layerPlatformTest),
  );
  const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
    Layer.provide(layerVcsDriverRegistryTest),
  );
  const orchestrationAdapter = {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const providerInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
    displayName: "Codex test",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const layerProviders = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const settingsLayer = ServerSettings.layerTest({
    providerInstances: {
      [modelSelection.instanceId]: { driver, enabled: true },
    },
    clubAgents: {
      [primaryAgentId]: {
        name: "主责小宁",
        description: "主责",
        modelSelection,
        defaultProjectId: taskProjectId,
        setupStep: "done",
      },
      [scratchPeerAgentId]: {
        name: "后端阿程",
        description: "后端研发",
        modelSelection,
        defaultProjectId: null,
        setupStep: "done",
      },
      [otherProjectPeerAgentId]: {
        name: "架构老梁",
        description: "架构评审",
        modelSelection,
        defaultProjectId: otherProjectId,
        setupStep: "done",
      },
    },
  });
  const databaseLayer = SqlitePersistence.layerMemory;
  const baseLayer = Layer.mergeAll(
    RuntimeLayer.layer,
    ThreadCommandExecutor.layer,
    EffectOutbox.layer,
    ProviderEventIngestor.layer.pipe(
      Layer.provide(Layer.merge(ThreadCommandExecutor.layer, GitVcsDriver.layer)),
    ),
  ).pipe(
    Layer.provideMerge(RuntimeLayer.layerEventSink),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        request: () => Effect.void,
        readRepositoryIdentity: () => Effect.succeed(null),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
        refreshRepositoryIdentity: () => Effect.void,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(databaseLayer),
    Layer.provide(layerCheckpointStoreTest),
    Layer.provide(layerServerConfig),
    Layer.provideMerge(settingsLayer),
    Layer.provide(layerProviders),
    Layer.provide(layerPlatformTest),
  );
  const continuationLayer = ProviderContinuationService.layer.pipe(
    Layer.provide(Layer.merge(ProviderContinuationRequests.layer, IdAllocator.layer)),
    Layer.provideMerge(baseLayer),
  );
  const trackingLayer = Layer.effect(
    ClubTaskTracking.ClubTaskTracking,
    ClubTaskTracking.make({
      quiescentDebounce: Duration.millis(20),
      wakeRetryDelay: Duration.millis(20),
    }),
  ).pipe(
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("env:test"),
          label: "test",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "test",
          capabilities: { repositoryIdentity: false },
        }),
      }),
    ),
    Layer.provideMerge(continuationLayer),
  );
  return trackingLayer;
};

const waitForDelegatedWakeMessage = (
  threadId: ThreadId,
  expectedTaskIds: ReadonlyArray<NodeId>,
  afterSequence: number,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const expected = new Set(expectedTaskIds);
    const hasExpected = Effect.gen(function* () {
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const found = projection.messages.find(
        (message) =>
          message.delegatedCompletion !== undefined &&
          [...expected].every((id) => message.delegatedCompletion!.taskIds.includes(id)),
      );
      if (found === undefined) return Option.none();
      const run = projection.runs.find((candidate) => candidate.userMessageId === found.id);
      return run === undefined ? Option.none() : Option.some({ message: found, run });
    });
    const matched = yield* sink.stream({ threadId, afterSequence }).pipe(
      Stream.filter(
        (stored) => stored.event.type === "run.updated" || stored.event.type === "message.updated",
      ),
      Stream.mapEffect(() => hasExpected),
      Stream.filter(Option.isSome),
      Stream.map((option) => option.value),
      Stream.take(1),
      Stream.runHead,
    );
    if (Option.isSome(matched)) return matched.value;
    return yield* Effect.die(
      `Delegated completion wake did not arrive on ${threadId} for ${expectedTaskIds.join(",")}`,
    );
  });

const seedParticipantWithInitialRun = (input: {
  readonly taskThreadId: ThreadId;
  readonly peerAgentId: string;
  readonly suffix: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;

    yield* projects.create({
      commandId: CommandId.make(`cmd:create-proj:${input.suffix}`),
      projectId: taskProjectId,
      title: "Club Task Project",
      workspaceRoot: `/workspace/${input.suffix}`,
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`cmd:create-task:${input.suffix}`),
      threadId: input.taskThreadId,
      projectId: taskProjectId,
      title: `协作任务-${input.suffix}`,
      club: { kind: "task", agentId: primaryAgentId },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const ownerStartCmd = CommandId.make(`cmd:owner-start:${input.suffix}`);
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: ownerStartCmd,
        threadId: input.taskThreadId,
        messageId: MessageId.make(`msg:owner-start:${input.suffix}`),
        text: "开始推进",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        clubRecipients: [primaryAgentId],
      })
      .pipe(
        Effect.provideService(ClubDesktopOwnerInput, {
          commandId: ownerStartCmd,
          agentId: primaryAgentId,
          isCurrent: Effect.succeed(true),
        }),
      );
    const primaryRun = (yield* orchestrator.getThreadProjection(input.taskThreadId)).runs[0]!;

    // 主责 Agent 公开派活给协办 Agent（requiresReply=true），创建 club-participant 线程。
    const dispatchPeerCmd = CommandId.make(`cmd:dispatch-peer:${input.suffix}`);
    yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: dispatchPeerCmd,
        threadId: input.taskThreadId,
        messageId: MessageId.make(`msg:dispatch-peer:${input.suffix}`),
        text: "请实现并派小严验收后回报",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
        clubRecipients: [input.peerAgentId],
      })
      .pipe(
        Effect.provideService(ClubAgentMessageInput, {
          action: "dispatch",
          commandId: dispatchPeerCmd,
          threadId: input.taskThreadId,
          agentId: primaryAgentId,
          runId: primaryRun.id,
          requiresReply: true,
        }),
      );

    // 将主责第一轮标为 completed，以便后续观察回告或跟踪。
    yield* sink.write({
      events: [
        {
          id: EventId.make(`evt:primary-done:${input.suffix}`),
          type: "run.updated",
          threadId: input.taskThreadId,
          runId: primaryRun.id,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            ...primaryRun,
            status: "completed",
            startedAt: input.now,
            completedAt: input.now,
          },
        },
      ],
    });

    const participantThreadId = clubParticipantThreadId(input.taskThreadId, input.peerAgentId);
    const peerProjection = yield* orchestrator.getThreadProjection(participantThreadId);
    const peerRun = peerProjection.runs[0]!;
    const peerProviderThreadId = peerRun.providerThreadId!;
    const peerRootNodeId = peerRun.rootNodeId!;
    // 协办第一轮进入 running 且 provider 已受理 turn，可发出 delegate_task。
    yield* sink.write({
      events: [
        {
          id: EventId.make(`evt:peer-running:${input.suffix}`),
          type: "run.updated",
          threadId: participantThreadId,
          runId: peerRun.id,
          nodeId: peerRootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: { ...peerRun, status: "running", startedAt: input.now },
        },
        {
          id: EventId.make(`evt:peer-provider-turn:${input.suffix}`),
          type: "provider-turn.updated",
          threadId: participantThreadId,
          runId: peerRun.id,
          nodeId: peerRootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: ProviderTurnId.make(`provider-turn:${input.suffix}`),
            providerThreadId: peerProviderThreadId,
            nodeId: peerRootNodeId,
            runAttemptId: peerRun.activeAttemptId,
            nativeTurnRef: { driver, nativeId: `native:${input.suffix}`, strength: "strong" },
            ordinal: 1,
            status: "running",
            startedAt: input.now,
            completedAt: null,
          },
        },
      ],
    });
    return {
      participantThreadId,
      peerRun: { ...peerRun, status: "running" as const, startedAt: input.now },
      peerProviderThreadId,
      peerRootNodeId,
      primaryRun,
    };
  });

const completeDelegatedChild = (input: {
  readonly childThreadId: ThreadId;
  readonly replyText: string;
  readonly suffix: string;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const childProjection = yield* orchestrator.getThreadProjection(input.childThreadId);
    const childRun = childProjection.runs[0]!;
    const msgId = MessageId.make(`msg:child-reply:${input.suffix}`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`evt:child-msg:${input.suffix}`),
          type: "message.updated",
          threadId: input.childThreadId,
          runId: childRun.id,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: msgId,
            threadId: input.childThreadId,
            runId: childRun.id,
            nodeId: childRun.rootNodeId,
            role: "assistant",
            text: input.replyText,
            attachments: [],
            createdBy: "agent",
            creationSource: "provider",
            streaming: false,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`evt:child-item:${input.suffix}`),
          type: "turn-item.updated",
          threadId: input.childThreadId,
          runId: childRun.id,
          ...(childRun.rootNodeId === null ? {} : { nodeId: childRun.rootNodeId }),
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: TurnItemId.make(`item:child-reply:${input.suffix}`),
            threadId: input.childThreadId,
            runId: childRun.id,
            nodeId: childRun.rootNodeId,
            providerThreadId: childRun.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
            type: "assistant_message",
            messageId: msgId,
            text: input.replyText,
            streaming: false,
          },
        },
        {
          id: EventId.make(`evt:child-done:${input.suffix}`),
          type: "run.updated",
          threadId: input.childThreadId,
          runId: childRun.id,
          ...(childRun.rootNodeId === null ? {} : { nodeId: childRun.rootNodeId }),
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            ...childRun,
            status: "completed",
            startedAt: input.now,
            completedAt: input.now,
          },
        },
      ],
    });
  });

it.live.each([
  { label: "无默认项目(Scratch)", peerAgentId: scratchPeerAgentId },
  { label: "默认项目与任务项目不同", peerAgentId: otherProjectPeerAgentId },
] as const)(
  "club-participant($label) 派出 delegate_task 完成后自动唤醒父线程，并将无显式 @ 的汇报公开投影且回告主责",
  ({ peerAgentId }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const now = yield* DateTime.now;
        const suffix = `basic-${peerAgentId}`;
        const taskThreadId = ThreadId.make(`task:${suffix}`);

        const { participantThreadId, peerRun, peerRootNodeId } =
          yield* seedParticipantWithInitialRun({
            taskThreadId,
            peerAgentId,
            suffix,
            now,
          });

        // 协办线程派出 async delegate_task 并结束第一轮。
        const delegated = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`cmd:delegate:${suffix}`),
          parentThreadId: participantThreadId,
          parentRunId: peerRun.id,
          parentNodeId: peerRootNodeId,
          task: "执行验收",
          title: "验收小严",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const subagentEvent = delegated.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        );
        if (subagentEvent?.event.type !== "subagent.updated") {
          return yield* Effect.die("Missing delegated subagent event");
        }
        const taskId = subagentEvent.event.payload.id;
        const childThreadId = subagentEvent.event.payload.childThreadId!;

        const latestPeerRun = (yield* orchestrator.getThreadProjection(
          participantThreadId,
        )).runs.find((r) => r.id === peerRun.id)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:peer-run1-done:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: latestPeerRun.id,
              nodeId: peerRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...latestPeerRun, status: "completed", completedAt: now },
            },
          ],
        });

        // 子任务完成 -> ProviderContinuationService 必须成功唤醒 club-participant 父线程！
        const wakeSeq = yield* sink.latestSequence();
        yield* completeDelegatedChild({
          childThreadId,
          replyText: "桌面端与回归验收全部通过。",
          suffix,
          now,
        });
        const wake = yield* waitForDelegatedWakeMessage(participantThreadId, [taskId], wakeSeq);
        assert.deepEqual(wake.message.delegatedCompletion?.taskIds, [taskId]);

        // 模拟唤醒轮次进入 running，并输出未显式 @ 主责的最终汇报正文。
        const wakeAttemptId =
          wake.run.activeAttemptId ?? RunAttemptId.make(`attempt:wake:${suffix}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:wake-running:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: wake.run.id,
              ...(wake.run.rootNodeId === null ? {} : { nodeId: wake.run.rootNodeId }),
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...wake.run,
                status: "running",
                activeAttemptId: wakeAttemptId,
                startedAt: now,
              },
            },
          ],
        });
        const replyItemId = TurnItemId.make(`item:peer-wake-report:${suffix}`);
        const replyMsgId = MessageId.make(`msg:peer-wake-report:${suffix}`);
        yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make(`session:${suffix}`),
          providerInstanceId: modelSelection.instanceId,
          threadId: participantThreadId,
          runId: wake.run.id,
          ...(wake.run.rootNodeId === null ? {} : { nodeId: wake.run.rootNodeId }),
          clubConversationId: taskThreadId,
          clubReply: {
            conversationId: taskThreadId,
            agentId: peerAgentId,
            attemptId: wakeAttemptId,
            loadAgents: settings.getSettings.pipe(
              Effect.map((s) => s.clubAgents),
              Effect.orDie,
            ),
          },
          event: {
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: replyItemId,
              threadId: participantThreadId,
              runId: wake.run.id,
              nodeId: wake.run.rootNodeId,
              providerThreadId: wake.run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 10,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: replyMsgId,
              text: "验收小严已验收通过，PR 可以合并。",
              phase: "final_answer",
              streaming: false,
            },
          },
        });

        // 1. 汇报已投影到主任务公开时间线。
        const mainProjection = yield* orchestrator.getThreadProjection(taskThreadId);
        const projectedReply = mainProjection.turnItems.find(
          (item) => item.id === TurnItemId.make(`club-public-reply:${replyItemId}`),
        );
        assert.equal(
          projectedReply?.type === "assistant_message" ? projectedReply.text : null,
          "验收小严已验收通过，PR 可以合并。",
        );
        // 2. 即使协办在唤醒轮次未显式写 @主责，仍自动生成 club-reply.deliver 回告主责 Agent。
        assert.equal(yield* outbox.hasPendingClubDeliveries(taskThreadId), true);
        assert.deepEqual(
          projectedReply?.type === "assistant_message"
            ? projectedReply.clubDeliveries?.map((d) => d.agentId)
            : [],
          [primaryAgentId],
        );
      }),
    ).pipe(Effect.provide(makeRuntimeLayer())),
);

it.live(
  "club-participant 叠加 watch_pull_request 与双子任务并发完成时，所有子任务完成通知均正常唤醒投递",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const suffix = "pr-watch-dual-children";
        const taskThreadId = ThreadId.make(`task:${suffix}`);

        const { participantThreadId, peerRun, peerRootNodeId } =
          yield* seedParticipantWithInitialRun({
            taskThreadId,
            peerAgentId: scratchPeerAgentId,
            suffix,
            now,
          });

        // 同时挂上 watch_pull_request + 两个 async delegate_task。
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`cmd:pr-link:${suffix}`),
          threadId: participantThreadId,
          host: "github.com",
          repository: "axe-wu/club",
          number: 120,
          url: "https://github.com/axe-wu/club/pull/120",
          source: "agent",
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`cmd:pr-watch:${suffix}`),
          threadId: participantThreadId,
          host: "github.com",
          repository: "axe-wu/club",
          number: 120,
          watching: true,
          until: "checks",
          checksPending: true,
        });

        const spawnChild = (name: string) =>
          Effect.gen(function* () {
            const res = yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`cmd:delegate:${suffix}:${name}`),
              parentThreadId: participantThreadId,
              parentRunId: peerRun.id,
              parentNodeId: peerRootNodeId,
              task: `执行 ${name}`,
              title: name,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
              createdBy: "agent",
              creationSource: "mcp",
            });
            const sub = res.storedEvents.find(({ event }) => event.type === "subagent.updated");
            if (sub?.event.type !== "subagent.updated") return yield* Effect.die("no subagent");
            return {
              taskId: sub.event.payload.id,
              childThreadId: sub.event.payload.childThreadId!,
            };
          });

        const child1 = yield* spawnChild("架构老梁");
        const child2 = yield* spawnChild("验收小严");

        const latestPeerRun = (yield* orchestrator.getThreadProjection(
          participantThreadId,
        )).runs.find((r) => r.id === peerRun.id)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:peer-done:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: latestPeerRun.id,
              nodeId: peerRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...latestPeerRun, status: "completed", completedAt: now },
            },
          ],
        });

        // 第一个子任务完成 -> 立即唤醒父线程（创建新 run）。
        const wake1Seq = yield* sink.latestSequence();
        yield* completeDelegatedChild({
          childThreadId: child1.childThreadId,
          replyText: "架构评审通过。",
          suffix: `${suffix}-c1`,
          now,
        });
        const wake1 = yield* waitForDelegatedWakeMessage(
          participantThreadId,
          [child1.taskId],
          wake1Seq,
        );

        // 第二个子任务在第一轮唤醒尚未结束前完成 -> 记为 pending，并在第一轮唤醒结束后自动续投递！
        const wake2Seq = yield* sink.latestSequence();
        yield* completeDelegatedChild({
          childThreadId: child2.childThreadId,
          replyText: "桌面验收通过。",
          suffix: `${suffix}-c2`,
          now,
        });

        // 结束第一轮唤醒，验证第二轮唤醒立即投递 child2（若已在 queued 时合并进 wake1 也合法）。
        const alreadyCoalesced = wake1.message.delegatedCompletion?.taskIds.includes(child2.taskId);
        if (!alreadyCoalesced) {
          const latestRun = (yield* orchestrator.getThreadProjection(
            participantThreadId,
          )).runs.find((r) => r.id === wake1.run.id)!;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`evt:wake1-done:${suffix}`),
                type: "run.updated",
                threadId: participantThreadId,
                runId: latestRun.id,
                ...(latestRun.rootNodeId === null ? {} : { nodeId: latestRun.rootNodeId }),
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: { ...latestRun, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          const wake2 = yield* waitForDelegatedWakeMessage(
            participantThreadId,
            [child2.taskId],
            wake2Seq,
          );
          assert.include(wake2.message.delegatedCompletion?.taskIds ?? [], child2.taskId);
        }
      }),
    ).pipe(Effect.provide(makeRuntimeLayer())),
);

it.live(
  "服务重启后：已完成但未投递的 settled_only 子任务与 club-participant 未投递唤醒均可被恢复并唤醒父线程",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const now = yield* DateTime.now;
        const suffix = "restart-recovery";
        const taskThreadId = ThreadId.make(`task:${suffix}`);

        const { participantThreadId, peerRun, peerRootNodeId } =
          yield* seedParticipantWithInitialRun({
            taskThreadId,
            peerAgentId: scratchPeerAgentId,
            suffix,
            now,
          });

        // 协办线程以 wait(settled_only) 方式派出子任务。
        const delegated = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`cmd:delegate:${suffix}`),
          parentThreadId: participantThreadId,
          parentRunId: peerRun.id,
          parentNodeId: peerRootNodeId,
          task: "等待式验收",
          title: "验收小严",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const subagentEvent = delegated.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        );
        if (subagentEvent?.event.type !== "subagent.updated") {
          return yield* Effect.die("Missing subagent");
        }
        const taskId = subagentEvent.event.payload.id;
        const childThreadId = subagentEvent.event.payload.childThreadId!;

        // 子任务在父轮次仍 running 时完成（settled_only 下父轮次未立即收唤醒）。
        const childDoneSeq = yield* sink.latestSequence();
        yield* completeDelegatedChild({
          childThreadId,
          replyText: "重启前已完成验收。",
          suffix,
          now,
        });

        const childFinalized = yield* sink
          .stream({
            threadId: participantThreadId,
            afterSequence: childDoneSeq,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === taskId &&
                stored.event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(childFinalized));

        // 模拟服务重启：先运行 ProviderRuntimeRecoveryService 切停残留活跃轮次，再运行 recoverDelegatedTasks。
        const wakeSeq = yield* sink.latestSequence();
        yield* recovery.recover;
        yield* orchestrator.recoverDelegatedTasks;

        const wake = yield* waitForDelegatedWakeMessage(participantThreadId, [taskId], wakeSeq);
        assert.deepEqual(wake.message.delegatedCompletion?.taskIds, [taskId]);

        const afterWake = yield* orchestrator.getThreadProjection(participantThreadId);
        assert.equal(afterWake.subagents.find((s) => s.id === taskId)?.completionWake, "always");
        const activeWakeRun: OrchestrationV2Run = wake.run;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:wake-cleanup:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: activeWakeRun.id,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...activeWakeRun, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
      }),
    ).pipe(Effect.provide(makeRuntimeLayer())),
);

it.live(
  "外层 club_task_track 感知 club-participant 的 open delegatedCompletion.delivery 与 subagent.updated，不会提前误判终态",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const tracking = yield* ClubTaskTracking.ClubTaskTracking;
        const now = yield* DateTime.now;
        const suffix = "task-tracking-open-delivery";
        const taskThreadId = ThreadId.make(`task:${suffix}`);
        const dmThreadId = ThreadId.make(`dm:${suffix}`);

        const { participantThreadId, peerRun, peerRootNodeId } =
          yield* seedParticipantWithInitialRun({
            taskThreadId,
            peerAgentId: scratchPeerAgentId,
            suffix,
            now,
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd:create-dm:${suffix}`),
          threadId: dmThreadId,
          projectId: taskProjectId,
          title: "主责私聊",
          club: { kind: "dm", agentId: primaryAgentId },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // 协办第一轮已结束，但仍持有 open delegatedCompletion.delivery（子任务刚完成、等待唤醒轮次落盘的窗口）。
        const pendingWakeMsgId = MessageId.make(`msg:pending-wake:${suffix}`);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:peer-open-delivery:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: peerRun.id,
              nodeId: peerRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...peerRun,
                status: "completed",
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: pendingWakeMsgId,
                    taskIds: [NodeId.make(`node:fake-child:${suffix}`)],
                  },
                },
              },
            },
          ],
        });

        // 在该窗口期调用 evaluateTask：必须保持 active，不能误判 completed！
        const duringHandoff = yield* tracking.evaluateTask(taskThreadId, {
          dmThreadId,
          agentId: primaryAgentId,
        });
        assert.equal(duringHandoff.state, "active");

        // 同样，通过 ProjectionStore filter 查询必须能把带有 open delivery 的 completed run 查出来。
        const queried = yield* projections.getThreadRecords(participantThreadId, ["runs"], {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeOpenDelegatedCompletionRuns: true,
        });
        assert.equal(
          queried.runs.some((r) => r.id === peerRun.id),
          true,
        );

        // 当 delivery 清空后，evaluateTask 立即识别为 terminal / completed。
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:peer-delivery-cleared:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: peerRun.id,
              nodeId: peerRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...peerRun,
                status: "completed",
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: null,
                },
              },
            },
          ],
        });
        const afterSettled = yield* tracking.evaluateTask(taskThreadId, {
          dmThreadId,
          agentId: primaryAgentId,
        });
        assert.equal(afterSettled.state, "terminal");
        assert.equal(afterSettled.outcome, "completed");

        // 验证新增 SQLite 索引与查询计划：均命中部分索引，不触发全表/全历史 run 扫描。
        const sql = yield* SqlClient.SqlClient;
        const recoveryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT sub.thread_id
          FROM orchestration_v2_projection_subagents AS sub
          JOIN orchestration_v2_projection_runs AS run
            ON run.run_id = sub.run_id AND run.thread_id = sub.thread_id
          WHERE sub.origin = 'app_owned'
            AND sub.status IN ('completed', 'failed', 'cancelled', 'interrupted')
            AND sub.completion_delivery_state = 'pending'
            AND CASE WHEN json_valid(sub.payload_json)
              THEN json_extract(sub.payload_json, '$.completionWake') = 'always'
              ELSE 0 END
            AND run.status NOT IN ('preparing', 'starting', 'running')
            AND CASE WHEN json_valid(run.payload_json)
              THEN COALESCE(json_extract(run.payload_json, '$.delegatedCompletion.disposition'), 'open') = 'open'
              ELSE 1 END
        `;
        assert.isTrue(
          recoveryPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_subagents_pending_delivery_idx"),
          ),
        );
        const openDeliveryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT payload_json
          FROM orchestration_v2_projection_runs
          WHERE +thread_id = ${participantThreadId}
            AND run_id IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${participantThreadId}
                AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              UNION
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${participantThreadId}
                AND CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
            )
          ORDER BY +ordinal ASC
        `;
        assert.isTrue(
          openDeliveryPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_runs_delegated_delivery_idx"),
          ),
        );
      }),
    ).pipe(Effect.provide(makeRuntimeLayer())),
);

it.live(
  "私密协办轮次派出的子任务完成后，即使中间穿插公开轮次，也按 parentRunId 精确隔离，不泄漏到公开时间线也不错投 replyTo",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        const now = yield* DateTime.now;
        const suffix = "private-parent-provenance";
        const taskThreadId = ThreadId.make(`task:${suffix}`);

        const { participantThreadId, peerRun, peerRootNodeId, primaryRun } =
          yield* seedParticipantWithInitialRun({
            taskThreadId,
            peerAgentId: scratchPeerAgentId,
            suffix,
            now,
          });

        // 结束初始公开轮次，先进入一轮私密沟通并由该私密轮次派出异步子任务。
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:peer-initial-done:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: peerRun.id,
              nodeId: peerRootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...peerRun, status: "completed", completedAt: now },
            },
            {
              id: EventId.make(`evt:primary-active:${suffix}`),
              type: "run.updated",
              threadId: taskThreadId,
              runId: primaryRun.id,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...primaryRun, status: "running", startedAt: now, completedAt: null },
            },
          ],
        });

        // 加入第 3 名协作者（满足 ≥3 人任务的点对点私下隔离前提）。
        const thirdPeerCmd = CommandId.make(`cmd:third-peer:${suffix}`);
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: thirdPeerCmd,
            threadId: taskThreadId,
            messageId: MessageId.make(`msg:third-peer:${suffix}`),
            text: "请第三方协作者同步关注进展",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
            clubRecipients: [otherProjectPeerAgentId],
          })
          .pipe(
            Effect.provideService(ClubAgentMessageInput, {
              action: "dispatch",
              commandId: thirdPeerCmd,
              threadId: taskThreadId,
              agentId: primaryAgentId,
              runId: primaryRun.id,
              requiresReply: false,
            }),
          );

        const privateCmd = CommandId.make(`cmd:private-turn:${suffix}`);
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: privateCmd,
            threadId: taskThreadId,
            messageId: MessageId.make(`msg:private-turn:${suffix}`),
            text: "私下排查敏感配置",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
            clubRecipients: [scratchPeerAgentId],
          })
          .pipe(
            Effect.provideService(ClubAgentMessageInput, {
              action: "send",
              commandId: privateCmd,
              threadId: taskThreadId,
              agentId: primaryAgentId,
              runId: primaryRun.id,
              requiresReply: false,
              note: "私下排查敏感配置",
            }),
          );
        const privateRun = (yield* orchestrator.getThreadProjection(participantThreadId)).runs.at(
          -1,
        )!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:private-run-running:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: privateRun.id,
              ...(privateRun.rootNodeId === null ? {} : { nodeId: privateRun.rootNodeId }),
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...privateRun, status: "running", startedAt: now },
            },
          ],
        });

        // 私密轮次派出异步子任务，随后私密轮次结束。
        const delegated = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`cmd:private-delegate:${suffix}`),
          parentThreadId: participantThreadId,
          parentRunId: privateRun.id,
          parentNodeId: privateRun.rootNodeId!,
          task: "执行私密核查",
          title: "私密核查子任务",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const subagentEvent = delegated.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        );
        if (subagentEvent?.event.type !== "subagent.updated") {
          return yield* Effect.die("Missing private subagent");
        }
        const taskId = subagentEvent.event.payload.id;
        const childThreadId = subagentEvent.event.payload.childThreadId!;
        const latestPrivateRun = (yield* orchestrator.getThreadProjection(
          participantThreadId,
        )).runs.find((r) => r.id === privateRun.id)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:private-run-done:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: latestPrivateRun.id,
              ...(latestPrivateRun.rootNodeId === null
                ? {}
                : { nodeId: latestPrivateRun.rootNodeId }),
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...latestPrivateRun, status: "completed", completedAt: now },
            },
          ],
        });

        // 在私密子任务尚未完成前，中间穿插一轮公开 requiresReply=true 轮次并正常结束。
        const interleavedPublicCmd = CommandId.make(`cmd:interleaved-public:${suffix}`);
        yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: interleavedPublicCmd,
            threadId: taskThreadId,
            messageId: MessageId.make(`msg:interleaved-public:${suffix}`),
            text: "公开插播问候",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
            clubRecipients: [scratchPeerAgentId],
          })
          .pipe(
            Effect.provideService(ClubAgentMessageInput, {
              action: "dispatch",
              commandId: interleavedPublicCmd,
              threadId: taskThreadId,
              agentId: primaryAgentId,
              runId: primaryRun.id,
              requiresReply: true,
            }),
          );
        const interleavedRun = (yield* orchestrator.getThreadProjection(
          participantThreadId,
        )).runs.at(-1)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`evt:interleaved-done:${suffix}`),
              type: "run.updated",
              threadId: participantThreadId,
              runId: interleavedRun.id,
              ...(interleavedRun.rootNodeId === null ? {} : { nodeId: interleavedRun.rootNodeId }),
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...interleavedRun, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });

        // 私密子任务完成并唤醒父线程，输出私密核查结论。
        const wakeSeq = yield* sink.latestSequence();
        yield* completeDelegatedChild({
          childThreadId,
          replyText: "私密核查结论：仅内部可见。",
          suffix,
          now,
        });
        const wake = yield* waitForDelegatedWakeMessage(participantThreadId, [taskId], wakeSeq);
        const wakeAttemptId =
          wake.run.activeAttemptId ?? RunAttemptId.make(`attempt:priv:${suffix}`);
        const replyItemId = TurnItemId.make(`item:priv-wake-report:${suffix}`);
        yield* ingestor.ingestNormalized({
          providerSessionId: ProviderSessionId.make(`session:${suffix}`),
          providerInstanceId: modelSelection.instanceId,
          threadId: participantThreadId,
          runId: wake.run.id,
          ...(wake.run.rootNodeId === null ? {} : { nodeId: wake.run.rootNodeId }),
          clubConversationId: taskThreadId,
          clubReply: {
            conversationId: taskThreadId,
            agentId: scratchPeerAgentId,
            attemptId: wakeAttemptId,
            loadAgents: settings.getSettings.pipe(
              Effect.map((s) => s.clubAgents),
              Effect.orDie,
            ),
          },
          event: {
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: replyItemId,
              threadId: participantThreadId,
              runId: wake.run.id,
              nodeId: wake.run.rootNodeId,
              providerThreadId: wake.run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 30,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make(`msg:priv-wake-report:${suffix}`),
              text: "私密核查结论：仅内部可见。",
              phase: "final_answer",
              streaming: false,
            },
          },
        });

        // 绝不能泄漏到公开时间线，也不能把私密结论通过 club-reply.deliver 回告给中间穿插公开轮次的发送者！
        const mainProjection = yield* orchestrator.getThreadProjection(taskThreadId);
        assert.isUndefined(
          mainProjection.turnItems.find(
            (item) => item.id === TurnItemId.make(`club-public-reply:${replyItemId}`),
          ),
        );
        assert.equal(yield* outbox.hasPendingClubDeliveries(taskThreadId), false);
      }),
    ).pipe(Effect.provide(makeRuntimeLayer())),
);
