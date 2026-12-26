import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import {
  NodeId,
  CommandId,
  type ClubAgent,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlError from "effect/sql/SqlError";

import { AgentScope } from "@t3tools/shared/AgentScope";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveT3McpSummaryAction } from "@t3tools/shared/t3McpToolPresentation";
import {
  isEphemeralTempImagePath,
  snapshotEphemeralViewedImage,
} from "../assets/ViewedImageCache.ts";
import * as ServerConfig from "../config.ts";
import {
  ProviderTurnAnalytics,
  type ProviderTurnAnalyticsContext,
} from "../telemetry/ProviderUsageAnalytics.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailureTurnItem } from "@t3tools/provider-core/server/failure";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";
import { boundFileChangeForStorage } from "./WireProjection.ts";
import {
  CLUB_AGENT_MESSAGE_TOOL,
  clubParticipantThreadId,
  clubReplyInputId,
  readClubReply,
  resolveClubCompanion,
} from "../club/ClubAgentMessage.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";

export class ProviderEventNormalizeError extends Schema.TaggedError<ProviderEventNormalizeError>()(
  "ProviderEventNormalizeError",
  {
    providerSessionId: ProviderSessionId,
    threadId: ThreadId,
    // The rejected payload cannot be validated again while reporting its normalization failure.
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to normalize provider event ${this.eventType} for thread ${this.threadId}.`;
  }
}

export class ProviderEventPublishError extends Schema.TaggedError<ProviderEventPublishError>()(
  "ProviderEventPublishError",
  {
    providerSessionId: ProviderSessionId,
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to publish ${this.eventCount} normalized provider event(s).`;
  }
}

// A write that outlasts busy_timeout at BEGIN IMMEDIATE fails before anything
// commits, and the sink publishes only after a commit, so repeating the whole
// write is safe. Failing it would fail the run over a brief lock.
const isLockTimeout = (error: EventSink.EventSinkV2Error) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const retryLockTimeout = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
  Effect.retry(write, { while: isLockTimeout, times: 2 });

export const ProviderEventIngestorV2Error = Schema.Union([
  ProviderEventNormalizeError,
  ProviderEventPublishError,
]);
export type ProviderEventIngestorV2Error = typeof ProviderEventIngestorV2Error.Type;

type TodoListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

function withPlanStepDurations(
  plan: TodoListPlan,
  previous: TodoListPlan | undefined,
  occurredAt: DateTime.Utc,
): TodoListPlan {
  const occurredAtIso = DateTime.formatIso(occurredAt);
  const occurredAtMs = DateTime.toEpochMillis(occurredAt);
  const previousById = new Map(previous?.steps.map((step) => [step.id, step]));
  // Provider step IDs may be positional. Changed text must not inherit another task's timing.
  const previousStep = (step: TodoListPlan["steps"][number]) => {
    const prior = previousById.get(step.id);
    return prior?.text === step.text ? prior : undefined;
  };
  const hasNewCompletion = plan.steps.some((step) => {
    const prior = previousStep(step);
    return step.status === "completed" && prior?.status !== "completed";
  });
  let fallbackCompletionConsumed = false;

  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const prior = previousStep(step);
      const baseStep = { id: step.id, text: step.text, status: step.status };
      if (step.status === "completed") {
        if (prior?.status === "completed") {
          return {
            ...baseStep,
            ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
          };
        }
        const durationAnchorAt =
          prior?.status === "running" || !fallbackCompletionConsumed
            ? prior?.durationAnchorAt
            : occurredAtIso;
        fallbackCompletionConsumed = true;
        const anchorMs =
          durationAnchorAt === undefined ? occurredAtMs : Date.parse(durationAnchorAt);
        const durationMs = Number.isFinite(anchorMs) ? Math.max(0, occurredAtMs - anchorMs) : 0;
        return {
          ...baseStep,
          ...(durationMs > 0 ? { durationMs } : {}),
        };
      }
      if (step.status === "running") {
        return {
          ...baseStep,
          durationAnchorAt:
            prior?.status === "running" ? (prior.durationAnchorAt ?? occurredAtIso) : occurredAtIso,
        };
      }
      return {
        ...baseStep,
        durationAnchorAt:
          hasNewCompletion || prior?.status !== "pending"
            ? occurredAtIso
            : (prior.durationAnchorAt ?? occurredAtIso),
      };
    }),
  };
}

const CONVERSATION_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
]);

function runsOffNativeBranch(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly providerThreadId: ProviderThreadId;
  readonly retainedNativeTurnIds: ReadonlySet<string>;
  readonly reportingRunId: RunId | undefined;
}): ReadonlyArray<OrchestrationV2Run> {
  const { attempts, providerTurns, runs } = input.projection;
  const nativeTurnId = (run: OrchestrationV2Run) => {
    const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
    if (attempt === undefined) return null;
    const ref = providerTurns.find(
      (turn) => turn.id === attempt.providerTurnId || turn.runAttemptId === attempt.id,
    )?.nativeTurnRef;
    return ref?.strength === "strong" ? ref.nativeId : null;
  };
  const settled = runs.flatMap((run) =>
    run.providerThreadId === input.providerThreadId &&
    run.id !== input.reportingRunId &&
    CONVERSATION_RUN_STATUSES.has(run.status)
      ? [{ run, nativeTurnId: nativeTurnId(run) }]
      : [],
  );
  const lastRetainedOrdinal = settled.reduce(
    (last, { run, nativeTurnId }) =>
      nativeTurnId !== null && input.retainedNativeTurnIds.has(nativeTurnId)
        ? Math.max(last, run.ordinal)
        : last,
    0,
  );
  return settled
    .filter(({ run, nativeTurnId }) =>
      nativeTurnId === null
        ? run.ordinal > lastRetainedOrdinal
        : !input.retainedNativeTurnIds.has(nativeTurnId),
    )
    .map(({ run }) => run);
}

export interface ProviderEventIngestInput {
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly commandId?: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly nodeId?: NodeId;
  readonly rawEventId?: RawEventId;
  readonly event: ProviderAdapter.ProviderAdapterV2Event;
  readonly clubCoordinationOnly?: true;
  readonly clubConversationId?: ThreadId;
  readonly clubReply?: {
    readonly conversationId: ThreadId;
    readonly agentId: string;
    readonly attemptId: RunAttemptId;
    readonly loadAgents: Effect.Effect<Readonly<Record<string, ClubAgent>>>;
  };
  readonly analyticsContext?: ProviderTurnAnalyticsContext;
}

export interface ProviderEventIngestorV2Shape {
  readonly normalize: (
    input: ProviderEventIngestInput,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, ProviderEventIngestorV2Error>;
  readonly ingestNormalized: (
    input: ProviderEventIngestInput & {
      readonly writeIfRunCurrent?: {
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
      readonly writeIfProviderThreadOwner?: {
        readonly providerThreadId: ProviderThreadId;
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedLastRunOrdinal: number;
      };
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, ProviderEventIngestorV2Error>;
}

export class ProviderEventIngestorV2 extends Context.Service<
  ProviderEventIngestorV2,
  ProviderEventIngestorV2Shape
>()("t3/orchestration-v2/ProviderEventIngestor/ProviderEventIngestorV2") {}

function compactUndefined<T extends Record<string, unknown>>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
}

const decodeDomainEvent = Schema.decodeUnknownEffect(OrchestrationV2DomainEvent);

export const layer: Layer.Layer<
  ProviderEventIngestorV2,
  never,
  | EventSink.EventSinkV2
  | GitVcsDriver.GitVcsDriver
  | IdAllocator.IdAllocatorV2
  | ProjectionStore.ProjectionStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
  | ProviderInstanceRegistry.ProviderInstanceRegistry
> = Layer.effect(
  ProviderEventIngestorV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const analytics = yield* ProviderTurnAnalytics;
    const agentScope = yield* AgentScope;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const usageLimitResets = yield* UsageLimitResetFallback;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathService = yield* Effect.serviceOption(Path.Path);
    const scope = yield* Effect.scope;
    const completedTurnAnalytics = new Set<string>();

    const makeDomainEvent =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(function* (
        input: ProviderEventIngestInput,
        payloadInput: {
          readonly type: OrchestrationV2DomainEvent["type"];
          readonly payload: OrchestrationV2DomainEvent["payload"];
          readonly threadId?: ThreadId;
          readonly runId?: RunId | null;
          readonly nodeId?: NodeId | null;
          readonly occurredAt?: DateTime.Utc;
        },
      ) {
        const threadId = payloadInput.threadId ?? input.threadId;
        const eventId = yield* idAllocator.allocate.event({
          threadId,
          providerSessionId: input.providerSessionId,
        });
        const occurredAt = payloadInput.occurredAt ?? (yield* DateTime.now);
        return yield* decodeDomainEvent(
          compactUndefined({
            id: eventId,
            type: payloadInput.type,
            threadId,
            runId: payloadInput.runId ?? input.runId,
            nodeId: payloadInput.nodeId ?? input.nodeId,
            driver: input.event.driver,
            providerInstanceId: input.providerInstanceId,
            rawEventId: input.rawEventId,
            occurredAt,
            payload: payloadInput.payload,
          }),
        );
      });

    const readSecretToolLabel = (toolInput: unknown): string | undefined => {
      if (typeof toolInput !== "object" || toolInput === null || !("label" in toolInput)) {
        return undefined;
      }
      if (typeof toolInput.label !== "string") return undefined;
      const trimmed = toolInput.label.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };

    const dismissPendingSecretRequests = Effect.fn(
      "ProviderEventIngestor.dismissPendingSecretRequests",
    )(function* (
      input: ProviderEventIngestInput,
      options: {
        readonly threadId: ThreadId;
        readonly providerTurnId?: ProviderTurnId | undefined;
        readonly runId?: RunId | null | undefined;
        readonly label?: string | undefined;
        readonly excludeLabels?: ReadonlySet<string> | undefined;
      },
    ) {
      const { turnItems } = yield* projections
        .getThreadRecords(options.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemStatuses: ["waiting"],
          ...(options.runId != null ? { turnItemRunId: options.runId } : {}),
        })
        .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
      const now = yield* DateTime.now;
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const item of turnItems) {
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        if (
          options.providerTurnId !== undefined &&
          item.providerTurnId !== options.providerTurnId &&
          !(item.providerTurnId === null && options.runId != null && item.runId === options.runId)
        ) {
          continue;
        }
        if (options.label !== undefined && item.label !== options.label) continue;
        if (options.excludeLabels?.has(item.label)) continue;
        events.push(
          yield* makeDomainEvent(input, {
            type: "turn-item.updated",
            threadId: options.threadId,
            nodeId: item.nodeId,
            runId: item.runId,
            occurredAt: now,
            payload: {
              ...item,
              status: "cancelled",
              secretStatus: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          }),
        );
      }
      return events;
    });

    const dismissNativeUserInputs = Effect.fn("ProviderEventIngestor.dismissNativeUserInputs")(
      function* (
        input: ProviderEventIngestInput,
        providerTurnId: ProviderTurnId,
        threadId = input.threadId,
        retained: ReadonlyArray<RuntimeRequestId> = [],
      ) {
        const pending = yield* projections.getPendingNativeUserInputs(threadId, providerTurnId);
        const now = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [];
        const kept = new Set(retained);
        for (const request of pending.runtimeRequests) {
          if (kept.has(request.id)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              payload: { ...request, status: "cancelled", resolvedAt: now },
            }),
          );
        }
        for (const node of pending.nodes) {
          if (node.runtimeRequestId !== null && kept.has(node.runtimeRequestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "node.updated",
              threadId,
              nodeId: node.id,
              runId: node.runId,
              payload: { ...node, status: "cancelled", completedAt: now },
            }),
          );
        }
        for (const item of pending.turnItems) {
          if (item.type === "user_input_request" && kept.has(item.requestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "turn-item.updated",
              threadId,
              nodeId: item.nodeId,
              runId: item.runId,
              payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
            }),
          );
        }
        events.push(
          ...(yield* dismissPendingSecretRequests(input, {
            threadId,
            providerTurnId,
            runId: input.runId,
          })),
        );
        return events;
      },
    );

    /** Providers may reveal native subagent models late; lock full-row updates against concurrent thread commands. */
    const syncSubagentThreadModel = Effect.fn("ProviderEventIngestor.syncSubagentThreadModel")(
      function* (input: ProviderEventIngestInput, subagent: OrchestrationV2Subagent) {
        const { childThreadId, model } = subagent;
        if (
          subagent.origin !== "provider_native" ||
          childThreadId === null ||
          (model === null && subagent.modelSelection === undefined)
        ) {
          return [];
        }
        const reportedSelection = ({ modelSelection }: { modelSelection: ModelSelection }) =>
          subagent.modelSelection ??
          (model === null || model === modelSelection.model
            ? modelSelection
            : { instanceId: modelSelection.instanceId, model });
        const staleThread = projections.getThread(childThreadId).pipe(
          Effect.map((thread) =>
            modelSelectionsEqual(thread.modelSelection, reportedSelection(thread)) ? null : thread,
          ),
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        );
        if ((yield* staleThread) === null) return [];
        return yield* threadCommands.withLock(
          childThreadId,
          Effect.gen(function* () {
            const thread = yield* staleThread;
            if (thread === null) return [];
            const now = yield* DateTime.now;
            const event = yield* makeDomainEvent(input, {
              type: "thread.model-selection-updated",
              threadId: thread.id,
              payload: {
                ...thread,
                modelSelection: reportedSelection(thread),
                updatedAt: now,
              },
              occurredAt: now,
            });
            return yield* eventSink.write({ events: [event] }).pipe(retryLockTimeout);
          }),
        );
      },
    );

    /** Retire rewound runs like CheckpointRollbackService; retain the reporting run and its lastRunOrdinal. */
    const rollBackRewoundRuns = Effect.fn("ProviderEventIngestor.rollBackRewoundRuns")(function* (
      input: ProviderEventIngestInput,
      rewind: {
        readonly threadId: ThreadId;
        readonly providerThreadId: ProviderThreadId;
        readonly retainedNativeTurnIds: ReadonlySet<string>;
      },
    ) {
      const projection = yield* projections.getThreadRecords(rewind.threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "nodes",
        "checkpoints",
      ]);
      const runs = runsOffNativeBranch({
        projection,
        providerThreadId: rewind.providerThreadId,
        retainedNativeTurnIds: rewind.retainedNativeTurnIds,
        reportingRunId: input.runId,
      });
      if (runs.length === 0) return [];
      const now = yield* DateTime.now;
      const eventId = () =>
        idAllocator.allocate.event({
          threadId: rewind.threadId,
          providerSessionId: input.providerSessionId,
        });
      const runIds = new Set(runs.map((run) => run.id));
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const checkpoint of projection.checkpoints) {
        if (checkpoint.status !== "ready" || checkpoint.runId === null) continue;
        if (!runIds.has(checkpoint.runId)) continue;
        events.push({
          id: yield* eventId(),
          type: "checkpoint.captured",
          threadId: rewind.threadId,
          runId: checkpoint.runId,
          nodeId: checkpoint.nodeId,
          providerInstanceId: input.providerInstanceId,
          occurredAt: now,
          payload: { ...checkpoint, status: "stale" },
        });
      }
      for (const run of runs) {
        const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
        events.push({
          id: yield* eventId(),
          type: "run.updated",
          threadId: rewind.threadId,
          runId: run.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "rolled_back", completedAt: now },
        });
        if (rootNode !== undefined) {
          events.push({
            id: yield* eventId(),
            type: "node.updated",
            threadId: rewind.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "rolled_back", completedAt: now },
          });
        }
      }
      return events;
    });

    const isDirectClubPublicTrigger = (
      message: OrchestrationV2ThreadProjection["messages"][number] | undefined,
    ) =>
      Boolean(message?.context?.clubPublicInput || message?.context?.clubAgentInput?.publicReply);

    const resolveClubTriggerMessage = Effect.fnUntraced(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      let currentRunId: RunId = runId;
      const visited = new Set<RunId>();
      while (!visited.has(currentRunId)) {
        visited.add(currentRunId);
        const originalInput = yield* projections.getRunMessage(threadId, currentRunId);
        if (originalInput === undefined || isDirectClubPublicTrigger(originalInput)) {
          return originalInput;
        }
        if (originalInput.delegatedCompletion !== undefined) {
          currentRunId = originalInput.delegatedCompletion.parentRunId;
          continue;
        }
        if (originalInput.notification?.source.kind === "delegated_task") {
          const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
            subagentIds: originalInput.notification.source.taskIds,
          });
          const parentRunIds = new Set(
            subagents.flatMap((task) => (task.runId === null ? [] : [task.runId])),
          );
          if (parentRunIds.size === 1) {
            currentRunId = [...parentRunIds][0]!;
            continue;
          }
          return originalInput;
        }
        if (
          originalInput.notification === undefined &&
          originalInput.context?.clubInternalWake === undefined
        ) {
          return originalInput;
        }
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
        });
        const currentIndex = messages.findIndex((message) => message.id === originalInput.id);
        const candidates = currentIndex >= 0 ? messages.slice(0, currentIndex) : messages;
        return (
          candidates.findLast(
            (message) =>
              message.role === "user" &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined &&
              message.idleCompaction === undefined &&
              message.context?.clubInternalWake === undefined &&
              message.context?.clubDeliveryNotice === undefined &&
              message.context?.clubJoinNotice === undefined &&
              message.context?.clubCrossAgentNotice === undefined &&
              message.context?.clubTaskBrief !== true,
          ) ?? originalInput
        );
      }
      return undefined;
    });

    const normalize: ProviderEventIngestorV2Shape["normalize"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input) {
          switch (input.event.type) {
            case "app_thread.created": {
              const offered = input.event.appThread;
              const existing = yield* projections.findThread(offered.id);
              if (
                existing !== null &&
                (input.event.createOnly === true ||
                  (existing.title === offered.title &&
                    modelSelectionsEqual(existing.modelSelection, offered.modelSelection)))
              )
                return [];
              const now = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: existing === null ? "thread.created" : "thread.metadata-updated",
                  threadId: offered.id,
                  payload:
                    existing === null
                      ? offered
                      : {
                          ...existing,
                          title: offered.title,
                          modelSelection: offered.modelSelection,
                          updatedAt: now,
                        },
                  occurredAt: now,
                }),
              ];
            }
            case "provider_session.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "provider-session.updated",
                  payload: input.event.providerSession,
                }),
              ];
            case "provider_thread.updated": {
              const threadId = input.event.providerThread.appThreadId ?? input.threadId;
              const updated = yield* makeDomainEvent(input, {
                type: "provider-thread.updated",
                threadId,
                payload: input.event.providerThread,
              });
              return input.event.retainedNativeTurnIds === undefined
                ? [updated]
                : [
                    updated,
                    ...(yield* rollBackRewoundRuns(input, {
                      threadId,
                      providerThreadId: input.event.providerThread.id,
                      retainedNativeTurnIds: new Set(input.event.retainedNativeTurnIds),
                    })),
                  ];
            }
            case "provider_turn.updated":
              return [
                ...(["completed", "interrupted", "failed", "cancelled"].includes(
                  input.event.providerTurn.status,
                )
                  ? yield* dismissNativeUserInputs(
                      input,
                      input.event.providerTurn.id,
                      input.event.threadId,
                      input.event.retainedRuntimeRequestIds,
                    )
                  : []),
                yield* makeDomainEvent(input, {
                  type: "provider-turn.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload: input.event.providerTurn,
                  nodeId: input.event.providerTurn.nodeId,
                }),
              ];
            case "node.updated":
              // Adapters send an unchanged node again with each text delta. Compare with the
              // stored node, not the last one sent, because the server also writes nodes.
              if (yield* projections.isNodeStored(input.event.node)) return [];
              return [
                yield* makeDomainEvent(input, {
                  type: "node.updated",
                  threadId: input.event.node.threadId,
                  payload: input.event.node,
                  runId: input.event.node.runId,
                  nodeId: input.event.node.id,
                }),
              ];
            case "subagent.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "subagent.updated",
                  threadId: input.event.subagent.threadId,
                  payload: input.event.subagent,
                  runId: input.event.subagent.runId,
                  nodeId: input.event.subagent.id,
                }),
              ];
            case "message.updated":
              if (
                input.event.message.role === "assistant" &&
                (input.clubCoordinationOnly ||
                  (input.clubConversationId &&
                    input.runId &&
                    input.event.message.threadId === input.threadId &&
                    (yield* projections.hasFinishedClubSend(
                      input.clubConversationId,
                      input.runId,
                    ))))
              )
                return [];
              const message = input.event.message;
              const text =
                input.clubReply &&
                message.role === "assistant" &&
                message.threadId === input.threadId &&
                message.runId === input.runId
                  ? readClubReply(message.text, message.streaming).text
                  : message.text;
              return [
                yield* makeDomainEvent(input, {
                  type: "message.updated",
                  threadId: message.threadId,
                  payload: text === message.text ? message : { ...message, text },
                  runId: input.event.message.runId,
                  nodeId: input.event.message.nodeId,
                }),
              ];
            case "turn_item.updated": {
              const raw = input.event.turnItem;
              if (
                raw.type === "assistant_message" &&
                (input.clubCoordinationOnly ||
                  (input.clubConversationId &&
                    input.runId &&
                    raw.threadId === input.threadId &&
                    (yield* projections.hasFinishedClubSend(
                      input.clubConversationId,
                      input.runId,
                    ))))
              )
                return [];
              let item =
                raw.type === "dynamic_tool" &&
                (raw.toolName === CLUB_AGENT_MESSAGE_TOOL ||
                  raw.toolName?.endsWith(`.${CLUB_AGENT_MESSAGE_TOOL}`)) &&
                typeof raw.input === "object" &&
                raw.input !== null &&
                "note" in raw.input
                  ? { ...raw, input: { ...raw.input, note: "私下说明" } }
                  : raw;
              let resolvedClubTrigger:
                | {
                    readonly threadId: ThreadId;
                    readonly runId: RunId;
                    readonly message:
                      | OrchestrationV2ThreadProjection["messages"][number]
                      | undefined;
                  }
                | undefined;
              if (
                input.clubReply &&
                raw.type === "assistant_message" &&
                raw.threadId === input.threadId &&
                raw.runId === input.runId
              ) {
                const { text, recipients, requiresReply } = readClubReply(raw.text, raw.streaming);
                item = text === raw.text ? raw : { ...raw, text };
                if (
                  !raw.streaming &&
                  raw.status === "completed" &&
                  (recipients !== undefined ? recipients.length > 0 : raw.phase !== "commentary") &&
                  text.trim() &&
                  raw.runId !== null
                ) {
                  const { conversationId, agentId, loadAgents } = input.clubReply;
                  let replyTo: string | undefined;
                  if (recipients === undefined) {
                    const original = yield* resolveClubTriggerMessage(raw.threadId, raw.runId);
                    resolvedClubTrigger = {
                      threadId: raw.threadId,
                      runId: raw.runId,
                      message: original,
                    };
                    const delivery = original?.context?.clubAgentInput;
                    if (
                      delivery?.publicReply &&
                      delivery.requiresReply &&
                      original?.senderThreadId
                    ) {
                      const sender = yield* projections.getThreadShell(original.senderThreadId);
                      const senderId = sender?.club?.agentId;
                      if (senderId) {
                        const run = yield* projections.getThreadRecords(
                          raw.threadId,
                          ["turnItems"],
                          {
                            turnItemRunId: raw.runId,
                            turnItemTypes: ["assistant_message"],
                          },
                        );
                        const alreadyReturned = run.turnItems.some(
                          (prior) =>
                            prior.id !== raw.id &&
                            prior.type === "assistant_message" &&
                            prior.clubDeliveries?.some((target) => target.agentId === senderId),
                        );
                        if (!alreadyReturned) replyTo = senderId;
                      }
                    }
                  }
                  const conversation =
                    recipients?.length || replyTo
                      ? yield* projections.getThread(conversationId)
                      : undefined;
                  if (
                    (conversation?.club?.kind === "task" || conversation?.club?.kind === "group") &&
                    conversation.settledOverride !== "settled" &&
                    !conversation.archivedAt &&
                    !conversation.deletedAt &&
                    !conversation.linkOrigin
                  ) {
                    const primary = conversation.club.agentId;
                    const participants = new Set([
                      primary,
                      ...(conversation.club.kind === "group"
                        ? conversation.club.memberAgentIds
                        : yield* projections.getClubParticipantIds(conversationId)),
                    ]);
                    const agents = participants.has(agentId) ? yield* loadAgents : {};
                    const targets = recipients
                      ? recipients.map(
                          (target) => resolveClubCompanion(agents, agentId, target)?.id,
                        )
                      : replyTo &&
                          replyTo !== agentId &&
                          Object.hasOwn(agents, replyTo) &&
                          agents[replyTo]?.modelSelection &&
                          participants.has(replyTo)
                        ? [replyTo]
                        : [];
                    const clubDeliveries = [...new Set(targets)]
                      .filter((id) => conversation.club?.kind !== "group" || participants.has(id))
                      .filter((id): id is string => id !== undefined)
                      .map((id) => ({
                        agentId: id,
                        threadId:
                          id === primary
                            ? conversationId
                            : clubParticipantThreadId(conversationId, id),
                        messageId: clubReplyInputId(raw.messageId, id),
                        publicProjection: true,
                        ...(requiresReply ? { requiresReply: true } : {}),
                      }));
                    if (clubDeliveries.length > 0) item = { ...raw, text, clubDeliveries };
                  }
                }
              }
              const viewedImagePath =
                item.type === "dynamic_tool" ? item.viewedImagePath : undefined;
              if (
                Option.isSome(serverConfig) &&
                Option.isSome(fileSystem) &&
                Option.isSome(pathService) &&
                viewedImagePath !== undefined &&
                isEphemeralTempImagePath(pathService.value, viewedImagePath)
              ) {
                yield* snapshotEphemeralViewedImage({
                  stateDir: serverConfig.value.stateDir,
                  threadId: item.threadId,
                  sourcePath: viewedImagePath,
                }).pipe(
                  Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
                  Effect.provideService(FileSystem.FileSystem, fileSystem.value),
                  Effect.provideService(Path.Path, pathService.value),
                );
              }
              const events = [
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId: item.threadId,
                  payload: boundFileChangeForStorage(stripUnservedToolOutputImageBytes(item)),
                  runId: item.runId,
                  nodeId: item.nodeId,
                }),
              ];
              // 若 request_secret 工具调用本身已结束（超时/取消/失败/完成），立即关闭同 run 下仍悬空的 pending 凭据卡；
              // 若同 run 仍有其他活跃中的 request_secret 调用，绝不误清仍被活跃调用占用的同名 label。
              if (
                item.type === "dynamic_tool" &&
                item.runId !== null &&
                (item.status === "completed" ||
                  item.status === "failed" ||
                  item.status === "cancelled") &&
                resolveT3McpSummaryAction(item.toolName, item.input) === "secret-request"
              ) {
                const { turnItems: runTools } = yield* projections
                  .getThreadRecords(item.threadId, ["turnItems"], {
                    turnItemRunId: item.runId,
                    turnItemTypes: ["dynamic_tool"],
                  })
                  .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
                let otherActiveCount = 0;
                const occupiedLabels = new Set<string>();
                let hasUnlabeledActiveCall = false;
                for (const candidate of runTools) {
                  if (
                    candidate.id === item.id ||
                    candidate.type !== "dynamic_tool" ||
                    (candidate.status !== "pending" &&
                      candidate.status !== "running" &&
                      candidate.status !== "waiting") ||
                    resolveT3McpSummaryAction(candidate.toolName, candidate.input) !==
                      "secret-request"
                  ) {
                    continue;
                  }
                  otherActiveCount += 1;
                  const activeLabel = readSecretToolLabel(candidate.input);
                  if (activeLabel === undefined) {
                    hasUnlabeledActiveCall = true;
                  } else {
                    occupiedLabels.add(activeLabel);
                  }
                }
                const toolLabel = readSecretToolLabel(item.input);
                if (otherActiveCount === 0) {
                  events.push(
                    ...(yield* dismissPendingSecretRequests(input, {
                      threadId: item.threadId,
                      runId: item.runId,
                    })),
                  );
                } else if (
                  !hasUnlabeledActiveCall &&
                  toolLabel !== undefined &&
                  !occupiedLabels.has(toolLabel)
                ) {
                  events.push(
                    ...(yield* dismissPendingSecretRequests(input, {
                      threadId: item.threadId,
                      runId: item.runId,
                      label: toolLabel,
                      excludeLabels: occupiedLabels,
                    })),
                  );
                }
              }
              if (
                item.type !== "assistant_message" ||
                !item.runId ||
                !item.threadId.startsWith("club-participant:") ||
                (item.phase === "commentary" &&
                  !item.clubDeliveries?.length &&
                  (item.streaming ||
                    item.status !== "completed" ||
                    (!item.text.includes("![") && !item.text.includes("<img")) ||
                    !chatMarkdownImageSources(item.text).length))
              )
                return events;
              const source = yield* projections.getThread(item.threadId);
              if (source.club?.kind !== "participant") return events;
              const threadId = source.club.sourceThreadId;
              const id = TurnItemId.make(`club-public-reply:${item.id}`);
              const previous = yield* projections.getTurnItem({ threadId, itemId: id });
              const projectedText = item.streaming ? "" : item.text;
              if (
                previous?.type === "assistant_message" &&
                previous.streaming === item.streaming &&
                previous.status === item.status &&
                previous.text === projectedText &&
                (previous.attachments?.length ?? 0) === (item.attachments?.length ?? 0) &&
                (previous.clubDeliveries?.length ?? 0) === (item.clubDeliveries?.length ?? 0)
              )
                return events;
              const trigger =
                resolvedClubTrigger !== undefined &&
                resolvedClubTrigger.threadId === item.threadId &&
                resolvedClubTrigger.runId === item.runId
                  ? resolvedClubTrigger.message
                  : yield* resolveClubTriggerMessage(item.threadId, item.runId);
              if (!isDirectClubPublicTrigger(trigger)) return events;
              events.push(
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId,
                  payload: {
                    ...item,
                    id,
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    text: projectedText,
                    // A completed illustrated update is a public reply on the task timeline.
                    ...(item.phase === "commentary" && !item.clubDeliveries?.length
                      ? { phase: "partial_answer" as const }
                      : {}),
                    ordinal:
                      previous?.ordinal ?? (yield* projections.getNextTurnItemOrdinal(threadId)),
                    clubSource: {
                      threadId: item.threadId,
                      itemId: item.id,
                      agentId: source.club.agentId,
                    },
                  },
                }),
              );
              return events;
            }
            case "runtime_request.updated":
              return [
                yield* makeDomainEvent(input, {
                  type: "runtime-request.updated",
                  ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
                  payload: input.event.runtimeRequest,
                  nodeId: input.event.runtimeRequest.nodeId,
                }),
              ];
            case "plan.updated": {
              const occurredAt = yield* DateTime.now;
              const plan = input.event.plan;
              const previous =
                plan.kind === "todo_list"
                  ? yield* projections.getPlan(plan.threadId, plan.id)
                  : undefined;
              const payload =
                plan.kind === "todo_list"
                  ? withPlanStepDurations(
                      plan,
                      previous?.kind === "todo_list" ? previous : undefined,
                      occurredAt,
                    )
                  : plan;
              return [
                yield* makeDomainEvent(input, {
                  type: "plan.updated",
                  threadId: plan.threadId,
                  payload,
                  runId: plan.runId,
                  nodeId: plan.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "steer.updated": {
              const item = yield* projections.getTurnItem({
                threadId: input.event.threadId,
                itemId: idAllocator.derive.userTurnItem({ messageId: input.event.messageId }),
              });
              if (
                item?.type !== "user_message" ||
                item.status === input.event.status ||
                (item.status !== "pending" && item.status !== "completed")
              ) {
                return [];
              }
              const occurredAt = yield* DateTime.now;
              return [
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  threadId: item.threadId,
                  payload: {
                    ...item,
                    status: input.event.status,
                    completedAt: input.event.status === "pending" ? null : occurredAt,
                    updatedAt: occurredAt,
                  },
                  runId: item.runId,
                  nodeId: item.nodeId,
                  occurredAt,
                }),
              ];
            }
            case "background_work.updated":
              return [];
            case "command_output.delta":
            case "prompt_suggestion.updated":
              // The session manager serves these to clients before ingestion.
              return [];
            case "turn.terminal":
              const dismissed = yield* dismissNativeUserInputs(
                input,
                input.event.providerTurnId,
                undefined,
                input.event.retainedRuntimeRequestIds,
              );
              if (input.event.status !== "failed") {
                return dismissed;
              }
              const occurredAt = yield* DateTime.now;
              const reported = (yield* agentScope.oomKilled(input.threadId))
                ? { ...input.event.failure, message: "Killed: out of memory.", code: "oom_kill" }
                : input.event.failure;
              // A proxied CLI can drop the reset time; the hub still knows when its pool refills.
              const endpoint =
                reported.class === "usage_limit" && reported.resetAt == null
                  ? (yield* Effect.flatMap(
                      instances.getInstance(input.providerInstanceId),
                      (instance) => instance?.snapshot.getSnapshot ?? Effect.undefined,
                    ))?.auth.endpoint
                  : undefined;
              const hubResetAt =
                endpoint === undefined
                  ? null
                  : yield* Effect.gen(function* () {
                      // The failing run's model, which may differ from a selection changed mid-turn.
                      const { runs } =
                        input.runId === undefined
                          ? { runs: [] }
                          : yield* projections.getThreadRecords(input.threadId, ["runs"], {
                              runIds: [input.runId],
                            });
                      return (
                        runs[0]?.modelSelection ??
                        (yield* projections.getThread(input.threadId)).modelSelection
                      ).model;
                    }).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.flatMap((model) =>
                        usageLimitResets.resetAt(input.event.driver, endpoint, model),
                      ),
                    );
              const failure = hubResetAt === null ? reported : { ...reported, resetAt: hubResetAt };
              return [
                ...dismissed,
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  payload: makeProviderFailureTurnItem({
                    driver: input.event.driver,
                    threadId: input.threadId,
                    runId: input.runId ?? null,
                    nodeId: input.nodeId ?? null,
                    providerThreadId: input.event.providerThreadId,
                    providerTurnId: input.event.providerTurnId,
                    itemOrdinal: input.event.failureItemOrdinal,
                    failure,
                    ...(input.event.retry === undefined ? {} : { retry: input.event.retry }),
                    ...(input.event.retryStartedAt === undefined
                      ? {}
                      : { retryStartedAt: input.event.retryStartedAt }),
                    occurredAt,
                  }),
                }),
              ];
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderEventNormalizeError({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  eventType: input.event.type,
                  cause,
                }),
            ),
          ),
      );

    return ProviderEventIngestorV2.of({
      normalize,
      ingestNormalized:
        /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
        Effect.fnUntraced(
          function* (input) {
            const events = yield* normalize(input);
            if (events.length === 0) {
              return [];
            }
            const mapWriteError = (cause: unknown) =>
              new ProviderEventPublishError({
                providerSessionId: input.providerSessionId,
                eventCount: events.length,
                cause,
              });
            const clubReply = input.clubReply;
            const runId = input.runId;
            const effects =
              clubReply && runId
                ? events.flatMap((event) => {
                    if (
                      event.type !== "turn-item.updated" ||
                      event.threadId !== clubReply.conversationId ||
                      event.payload.type !== "assistant_message"
                    )
                      return [];
                    const sourceMessageId = event.payload.messageId;
                    return (event.payload.clubDeliveries ?? []).map(
                      (delivery) =>
                        ({
                          id: delivery.messageId,
                          commandId: CommandId.make(delivery.messageId),
                          threadId: delivery.threadId,
                          request: {
                            type: "club-reply.deliver",
                            conversationId: clubReply.conversationId,
                            sourceThreadId: input.threadId,
                            sourceMessageId,
                            senderId: clubReply.agentId,
                            recipientId: delivery.agentId,
                            ...(delivery.requiresReply ? { requiresReply: true } : {}),
                            inputId: delivery.messageId,
                          },
                        }) satisfies PendingOrchestrationEffectV2,
                    );
                  })
                : [];
            if (effects.length && clubReply && runId) {
              const result = yield* eventSink
                .writeIfRunCurrent({
                  threadId: input.threadId,
                  runId,
                  activeAttemptId: clubReply.attemptId,
                  expectedStatus: "running",
                  unlessInterruptRequested: {
                    requestId: idAllocator.derive.runSignalTurnItem({
                      runId,
                      signal: "interrupt-request",
                    }),
                    resultId: idAllocator.derive.runSignalTurnItem({
                      runId,
                      signal: "interrupt-result",
                    }),
                  },
                  events,
                  effects,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
              return result.storedEvents;
            }
            if (input.writeIfProviderThreadOwner !== undefined) {
              const ownerResult = yield* eventSink
                .writeIfProviderThreadOwner({
                  guardPendingUserInputCancellations: true,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  ...input.writeIfProviderThreadOwner,
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
              return ownerResult.storedEvents;
            }
            if (input.writeIfRunCurrent === undefined) {
              return yield* eventSink
                .write({
                  guardPendingUserInputCancellations: true,
                  ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                  events,
                })
                .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            }
            const result = yield* eventSink
              .writeIfRunCurrent({
                guardPendingUserInputCancellations: true,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                threadId: input.threadId,
                ...input.writeIfRunCurrent,
                events,
              })
              .pipe(retryLockTimeout, Effect.mapError(mapWriteError));
            return result.storedEvents;
          },
          (effect, input) =>
            effect.pipe(
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  if (
                    storedEvents.length === 0 ||
                    input.event.type !== "turn.terminal" ||
                    input.event.status !== "failed" ||
                    input.event.failure.class !== "usage_limit"
                  )
                    return;
                  const instance = yield* instances.getInstance(input.providerInstanceId);
                  if (!instance?.snapshot.refreshUsage) return;
                  yield* instance.snapshot.refreshUsage.pipe(
                    Effect.ignoreCause({ log: true }),
                    Effect.forkIn(scope, { startImmediately: true }),
                  );
                }),
              ),
              Effect.flatMap((storedEvents) =>
                Effect.gen(function* () {
                  if (input.event.type !== "app_thread.created") return storedEvents;
                  const created = storedEvents.find(
                    (stored) => stored.event.type === "thread.created",
                  );
                  if (created?.event.type !== "thread.created") return storedEvents;
                  const child = created.event.payload;
                  if (child.worktreePath === null || child.branch === null) return storedEvents;
                  // Git renames before scanning committed threads. If that scan missed this
                  // creation, HEAD already has the new name, even if the parent moved away.
                  const branch = yield* git.resolveBranchName(child.worktreePath, "HEAD");
                  if (branch === null || branch === child.branch) return storedEvents;
                  const now = yield* DateTime.now;
                  const event = yield* makeDomainEvent(input, {
                    type: "thread.metadata-updated",
                    threadId: child.id,
                    payload: { ...child, branch, updatedAt: now },
                    occurredAt: now,
                  });
                  const synced = yield* eventSink.write({ events: [event] });
                  return [...storedEvents, ...synced];
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Native thread worktree branch recheck failed", {
                      threadId:
                        input.event.type === "app_thread.created"
                          ? input.event.appThread.id
                          : input.threadId,
                      cause,
                    }).pipe(Effect.as(storedEvents)),
                  ),
                ),
              ),
              // @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off - The predicate narrows the captured event for the subagent update.
              Effect.flatMap((storedEvents) =>
                storedEvents.length === 0 || input.event.type !== "subagent.updated"
                  ? Effect.succeed(storedEvents)
                  : syncSubagentThreadModel(input, input.event.subagent).pipe(
                      Effect.map((synced) => [...storedEvents, ...synced]),
                      Effect.mapError(
                        (cause) =>
                          new ProviderEventPublishError({
                            providerSessionId: input.providerSessionId,
                            eventCount: 1,
                            cause,
                          }),
                      ),
                    ),
              ),
              Effect.tap((storedEvents) =>
                Effect.gen(function* () {
                  if (storedEvents.length === 0 || input.event.type !== "provider_turn.updated")
                    return;
                  const providerTurn = input.event.providerTurn;
                  if (
                    providerTurn.status !== "completed" &&
                    providerTurn.status !== "failed" &&
                    providerTurn.status !== "interrupted" &&
                    providerTurn.status !== "cancelled"
                  )
                    return;
                  const key = `${input.providerInstanceId}:${providerTurn.id}`;
                  if (completedTurnAnalytics.has(key)) return;
                  completedTurnAnalytics.add(key);
                  if (completedTurnAnalytics.size > 4096) {
                    const oldest = completedTurnAnalytics.values().next().value;
                    if (oldest !== undefined) completedTurnAnalytics.delete(oldest);
                  }
                  yield* analytics.turnCompleted({
                    driver: input.event.driver,
                    providerTurn,
                    ...(input.analyticsContext === undefined
                      ? {}
                      : { context: input.analyticsContext }),
                  });
                }),
              ),
              (effect) =>
                input.event.type === "app_thread.created"
                  ? threadCommands.withLock(input.event.appThread.id, effect)
                  : effect,
            ),
        ),
    });
  }),
);
