import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("places a run-start item ahead of the run's items, then appends once taken", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-start");
    const allocate = (id: string, placement?: "run_start") =>
      positions.allocate({
        threadId,
        turnItemId: TurnItemId.make(id),
        runId: RunId.make("run:2"),
        runOrdinal: 2,
        ...(placement === undefined ? {} : { placement }),
      });
    const message = yield* allocate("item:message");
    const recovery = yield* allocate("item:recovery", "run_start");
    assert.isBelow(recovery, message);
    assert.isAbove(recovery, 1_999_999);
    assert.equal(yield* allocate("item:retry-recovery", "run_start"), message + 1);
    assert.equal(yield* allocate("item:reply"), message + 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves tail-bucket placement for runless items instead of burying them before run 1",
  () =>
    Effect.gen(function* () {
      const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
      const threadId = ThreadId.make("thread:runless-tail");
      const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");

      // Pre-run item stays in bucket 0.
      const preRun: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:brief"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("msg:brief"),
        inputIntent: "turn_start",
        text: "初始背景",
        attachments: [],
      };
      const normalizedPreRun = yield* positions.normalize(preRun);
      assert.equal(normalizedPreRun.ordinal, 1);

      // Run 3 allocates items in [3_000_000, 3_999_999].
      const run3Ordinal = yield* positions.allocate({
        threadId,
        turnItemId: TurnItemId.make("item:run3-reply"),
        runId: RunId.make("run:3"),
        runOrdinal: 3,
      });
      assert.equal(run3Ordinal, 3_000_001);

      // Any runless tail item (assistant_message, system_notice, user_message) placed after run 3 stays at the tail.
      const tailAssistant: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:tail-assistant"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: run3Ordinal + 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        phase: "final_answer",
        messageId: MessageId.make("msg:tail-assistant"),
        text: "尾部消息",
        streaming: false,
      };
      const normalizedTail = yield* positions.normalize(tailAssistant);
      assert.equal(normalizedTail.ordinal, 3_000_002);

      // Subsequent update to the same runless item keeps its allocated position even if ordinal differs.
      const updatedTail = yield* positions.normalize({ ...tailAssistant, ordinal: 1 });
      assert.equal(updatedTail.ordinal, 3_000_002);
    }).pipe(Effect.provide(layerTest)),
);
