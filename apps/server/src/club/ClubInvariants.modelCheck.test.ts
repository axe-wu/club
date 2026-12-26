import {
  type HubRoomWithMembers,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { formatClubHubTaskCode } from "@t3tools/shared/clubTaskCode";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import ClubMemoryMigration from "../persistence/ClubMigrations/009_ClubMemories.ts";
import * as Settings from "../serverSettings.ts";
import { makeClubDispatchSlots } from "./ClubDispatchSlots.ts";
import * as ClubMemories from "./ClubMemories.ts";
import { clubMemoryAudienceChanged, prepareClubMemoryContext } from "./ClubMemoryContext.ts";
import { resolveJoinedHubTaskRoom } from "./ClubTaskQuery.ts";

/** Regression suite for implicit Club invariants. */
describe("Club implicit invariants: counterexample regressions", () => {
  it.effect(
    "Regression BUG-2.1: clearDelivery resets empty-nativeId delivery row so non-owner turn injects memories and stops audience thrashing",
    () =>
      Effect.gen(function* () {
        const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
        const settingsLayer = Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed({ clubAgents: { "agent-1": {} } } as never),
        });
        const configLayer = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
        const memoriesLayer = ClubMemories.layer.pipe(
          Layer.provide(Layer.mergeAll(sqlLayer, settingsLayer, configLayer)),
        );
        const layer = Layer.mergeAll(sqlLayer, settingsLayer, configLayer, memoriesLayer);

        yield* Effect.gen(function* () {
          yield* ClubMemoryMigration;
          const memories = yield* ClubMemories.ClubMemories;
          yield* memories.putAgent("agent-1", {
            content: "Agent 经验记忆",
            expectedVersion: 0,
          });
          yield* memories.save(
            "owner",
            ClubMemories.LOCAL_CLUB_OWNER,
            { newContent: "Owner 机密偏好" },
            "op-1",
          );

          const now = DateTime.makeUnsafe("2026-11-22T00:00:00.000Z");
          const threadId = ThreadId.make("thread-mem-1");
          const thread = {
            ...liveThreadShell(threadId),
            projectId: ProjectId.make("proj-1"),
            title: "群任务",
            club: {
              kind: "room" as const,
              agentId: "agent-1",
              hubRoomId: "group-1",
            },
          };
          const ownerMessage: OrchestrationV2ConversationMessage = {
            id: MessageId.make("m-owner"),
            threadId,
            runId: RunId.make("run-1"),
            nodeId: NodeId.make("node-1"),
            role: "user",
            createdBy: "user",
            creationSource: "server",
            text: "owner turn",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            context: {
              version: 1,
              records: [],
              clubMemoryInput: { ownerScopeId: ClubMemories.LOCAL_CLUB_OWNER },
            },
          };
          const peerMessage: OrchestrationV2ConversationMessage = {
            ...ownerMessage,
            id: MessageId.make("m-peer"),
            text: "peer turn",
            context: {
              version: 1,
              records: [],
              clubMemoryInput: {},
            },
          };

          // Turn 1 (Owner) with nativeThreadId = undefined writes native_thread_id = ''
          const turn1 = yield* prepareClubMemoryContext({
            memories,
            thread,
            message: ownerMessage,
            providerThreadId: "pt-1",
            nativeThreadId: undefined,
            description: "公开说明",
          });
          assert.isDefined(turn1);
          yield* turn1!.accepted;

          // Turn 2 (Peer) detects audience change even when priorNativeId is ""
          const prior = yield* memories.readDelivery("pt-1", "");
          assert.isTrue(clubMemoryAudienceChanged(memories, thread, peerMessage, prior));

          // Audience switch resets native session and clears stale delivery row
          yield* memories.clearDelivery("pt-1");
          const turn2 = yield* prepareClubMemoryContext({
            memories,
            thread,
            message: peerMessage,
            providerThreadId: "pt-1",
            nativeThreadId: "native-fresh",
            description: "公开说明",
          });
          assert.isDefined(turn2);
          assert.deepEqual(
            turn2!.entries.map(({ key }) => key),
            ["club_memory_profile", "club_memory_agent"],
          );
          yield* turn2!.accepted;

          // Turn 3 (Peer again) must NOT trigger another audience switch
          const afterTurn2 = yield* memories.readDelivery("pt-1", "native-fresh");
          assert.isFalse(clubMemoryAudienceChanged(memories, thread, peerMessage, afterTurn2));
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "Regression BUG-3.4: concurrent same-conversation fibers do not self-deadlock when perAgent === 1",
    () =>
      Effect.gen(function* () {
        const slots = yield* makeClubDispatchSlots({ perAgent: 1, total: 1 });
        const blockerHeld = yield* Deferred.make<void>();
        const releaseBlocker = yield* Deferred.make<void>();

        // Hold the single agent permit on conversation B so both conversation A fibers queue together.
        const blocker = yield* Effect.forkChild(
          slots.withSlot(
            { agentId: "agent-1", conversationKey: "conv-b" },
            Effect.gen(function* () {
              yield* Deferred.succeed(blockerHeld, undefined);
              yield* Deferred.await(releaseBlocker);
            }),
          ),
        );
        yield* Deferred.await(blockerHeld);

        const started = yield* Deferred.make<void>();
        const a1 = yield* Effect.forkChild(
          slots.withSlot(
            { agentId: "agent-1", conversationKey: "conv-a" },
            Deferred.succeed(started, undefined).pipe(Effect.as("a1")),
          ),
        );
        const a2 = yield* Effect.forkChild(
          slots.withSlot(
            { agentId: "agent-1", conversationKey: "conv-a" },
            Deferred.await(started).pipe(Effect.as("a2")),
          ),
        );

        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseBlocker, undefined);
        yield* Fiber.join(blocker);

        const [r1, r2] = yield* Effect.all([Fiber.join(a1), Fiber.join(a2)]);
        assert.equal(r1, "a1");
        assert.equal(r2, "a2");

        // Verify permits were cleanly returned to 1/1 by acquiring another conversation.
        const after = yield* slots.withSlot(
          { agentId: "agent-1", conversationKey: "conv-c" },
          Effect.succeed("ok"),
        );
        assert.equal(after, "ok");
      }),
  );

  it("Regression BUG-4.2: resolveJoinedHubTaskRoom resolves keyed task codes formatted by formatClubHubTaskCode", () => {
    const taskRoom: HubRoomWithMembers = {
      id: "room-task-42",
      kind: "task",
      visibility: "private",
      name: "群协作任务",
      description: null,
      parentRoomId: "group-1",
      sourceSeq: null,
      ownerUserId: "u-owner",
      assigneeAgentId: "agent-1",
      taskKey: "CLUB",
      groupTaskSeq: 42,
      taskNumber: 42,
      taskStatus: "open",
      lastSeq: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      members: [],
    };
    const code = formatClubHubTaskCode(taskRoom);
    assert.equal(code, "CLUB-42");

    const resolved = resolveJoinedHubTaskRoom(code!, [taskRoom]);
    assert.isTrue(resolved.ok);
    if (resolved.ok) {
      assert.equal(resolved.room.id, "room-task-42");
    }
  });
});
