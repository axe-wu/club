import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("reserves an idle restart against concurrent run admission", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("idle-restart");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const run: OrchestrationV2Run = {
      id: RunId.make("idle-restart-run"),
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make("idle-restart-message"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const event = {
      id: EventId.make("idle-restart-run-created"),
      type: "run.created" as const,
      threadId,
      occurredAt: now,
      payload: run,
    };
    assert.deepEqual(yield* sink.reserveIdleRestart, []);
    yield* sink.write({ events: [event] }).pipe(Effect.flip);
    yield* sink.releaseIdleRestart;
    yield* sink.write({ events: [event] });
    assert.deepEqual(yield* sink.reserveIdleRestart, [null]);

    const hold = {
      ...event,
      id: EventId.make("idle-restart-run-held"),
      type: "run.updated" as const,
      payload: { ...run, queueHeld: true },
    };
    yield* sink.write({ events: [hold] });
    assert.deepEqual(yield* sink.reserveIdleRestart, []);
    const resume = {
      ...hold,
      id: EventId.make("idle-restart-run-resumed"),
      payload: { ...run, queueHeld: false },
    };
    yield* sink.write({ events: [resume] }).pipe(Effect.flip);
    yield* sink.releaseIdleRestart;
    yield* sink.write({ events: [resume] });
    assert.deepEqual(yield* sink.reserveIdleRestart, [null]);
    yield* sink.write({
      events: [
        {
          ...resume,
          id: EventId.make("idle-restart-run-waiting"),
          payload: { ...run, status: "waiting" },
        },
      ],
    });
    assert.deepEqual(yield* sink.reserveIdleRestart, [null]);
    yield* sink.write({
      events: [
        {
          ...resume,
          id: EventId.make("idle-restart-run-completed"),
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    assert.deepEqual(yield* sink.reserveIdleRestart, []);
  }).pipe(Effect.provide(layer)),
);
