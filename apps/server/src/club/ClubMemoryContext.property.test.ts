import {
  CLUB_ROOM_MEMORY_INLINE_MAX_BYTES,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import type { ClubMemories, ClubMemoryDelivery } from "./ClubMemories.ts";
import {
  clubMemoryAudienceChanged,
  prepareClubMemoryContext,
  readClubMemorySection,
} from "./ClubMemoryContext.ts";

/** Property-based tests for 3-layer Club memory isolation and UTF-8 section pagination. */
describe("ClubMemoryContext property-based invariants", () => {
  const makeFakeMemories = (ownerScope: string, authorizedNotebooks: ReadonlySet<string>) =>
    ({
      ownerScope: () => ownerScope,
      hasNotebook: (roomId: string) => authorizedNotebooks.has(roomId),
    }) as unknown as ClubMemories["Service"];

  const makeMessage = (
    ownerScopeId: string | undefined,
    notebookRoomId: string | undefined,
  ): OrchestrationV2ConversationMessage =>
    ({
      id: "msg-1",
      role: "user",
      text: "hello",
      context: {
        clubMemoryInput: {
          ...(ownerScopeId === undefined ? {} : { ownerScopeId }),
          ...(notebookRoomId === undefined ? {} : { notebookRoomId }),
        },
      },
    }) as unknown as OrchestrationV2ConversationMessage;

  it("P4.1: shared-room delivery carrying Owner scope MUST trigger audience switch for any non-Owner or different Owner", () => {
    forAll(
      arb.record({
        currentOwnerScope: arb.oneOf(["hub:a:owner1", "hub:a:owner2"] as const),
        deliveredOwnerScope: arb.oneOf(["hub:a:owner1", "hub:a:owner2", "hub:b:other"] as const),
        incomingOwnerScope: arb.oneOf(["hub:a:owner1", "hub:a:owner2", undefined] as const),
        threadKind: arb.oneOf(["room", "hub_task"] as const),
      }),
      ({ currentOwnerScope, deliveredOwnerScope, incomingOwnerScope, threadKind }) => {
        const memories = makeFakeMemories(currentOwnerScope, new Set(["room-1"]));
        const thread =
          threadKind === "room"
            ? ({ club: { kind: "room", agentId: "a1", hubRoomId: "room-1" } } as never)
            : ({ club: { kind: "task", agentId: "a1", hubRoomId: "room-1" } } as never);
        const delivered: ClubMemoryDelivery = {
          sections: { agent: "1", owner: "1", room: "room-1:1" },
          ownerScopeId: deliveredOwnerScope,
        };
        const msg = makeMessage(incomingOwnerScope, "room-1");
        const switched = clubMemoryAudienceChanged(memories, thread, msg, delivered);

        const ownerMatches =
          deliveredOwnerScope === currentOwnerScope && incomingOwnerScope === currentOwnerScope;
        if (!ownerMatches) {
          expect(switched).toBe(true);
        } else {
          expect(switched).toBe(false);
        }
      },
      { seed: 401, numRuns: 300 },
    );
  });

  it("P4.2: revoking or switching a shared room notebook ALWAYS triggers audience switch", () => {
    forAll(
      arb.record({
        deliveredRoom: arb.oneOf(["room-1", "room-2", "room-3"] as const),
        incomingRoom: arb.oneOf(["room-1", "room-2", "room-3", undefined] as const),
        roomAuthorized: arb.bool(),
      }),
      ({ deliveredRoom, incomingRoom, roomAuthorized }) => {
        const authorized =
          roomAuthorized && incomingRoom ? new Set([incomingRoom]) : new Set<string>();
        const memories = makeFakeMemories("hub:a:owner1", authorized);
        const thread = { club: { kind: "room", agentId: "a1", hubRoomId: deliveredRoom } } as never;
        const delivered: ClubMemoryDelivery = {
          sections: { room: `${deliveredRoom}:7` },
          ownerScopeId: null,
        };
        const msg = makeMessage(undefined, incomingRoom);
        const switched = clubMemoryAudienceChanged(memories, thread, msg, delivered);

        const expectedKeep = roomAuthorized && incomingRoom === deliveredRoom;
        expect(switched).toBe(!expectedKeep);
      },
      { seed: 402, numRuns: 250 },
    );
  });

  it("P4.3: readClubMemorySection pagination reconstructs exact markdown without exceeding byte limit or splitting surrogates", () => {
    const chunkArb = arb.oneOf([
      "普通中文内容记录与协作约定。",
      "ASCII text with code `const x = 1;` and symbols! ",
      "🚀✨🔥🎉",
      "\n## 章节标题\n",
      "\n```md\n# fenced heading\n```\n",
    ] as const);

    forAll(
      arb.array(chunkArb, 1, 220),
      (parts) => {
        const markdown = parts.join("");
        let reconstructed = "";
        let offset: number | undefined = 0;
        let pages = 0;
        while (offset !== undefined) {
          const page = readClubMemorySection(markdown, undefined, offset);
          expect(page).not.toBeNull();
          expect(Buffer.byteLength(page!.text)).toBeLessThanOrEqual(
            CLUB_ROOM_MEMORY_INLINE_MAX_BYTES,
          );
          // Must not end on an unpaired high surrogate
          const lastCode = page!.text.charCodeAt(page!.text.length - 1);
          expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
          reconstructed += page!.text;
          if (page!.nextOffset !== undefined) {
            expect(page!.nextOffset).toBeGreaterThan(offset);
          }
          offset = page!.nextOffset;
          pages++;
          expect(pages).toBeLessThan(20);
        }
        expect(reconstructed).toBe(markdown);
      },
      { seed: 403, numRuns: 80 },
    );
  });

  it.effect(
    "P4.4: completed compaction triggers automatic memory re-injection once, then resumes delta skipping",
    () =>
      Effect.gen(function* () {
        let delivery: ClubMemoryDelivery = { sections: {}, ownerScopeId: null };
        const memories = {
          ownerScope: () => "local",
          hasNotebook: () => false,
          read: (scope: "agent" | "owner" | "room") =>
            Effect.succeed({
              content: scope === "owner" ? "按第一性原理思考" : "拒绝过度防御审计",
              version: 1,
              updatedAt: null,
              updatedBy: null,
            }),
          readDelivery: () => Effect.succeed(delivery),
          writeDelivery: (_threadId: string, _nativeId: string, next: ClubMemoryDelivery) =>
            Effect.sync(() => {
              delivery = next;
            }),
        } as unknown as ClubMemories["Service"];
        const thread = {
          club: { kind: "dm" as const, agentId: "agent-1" },
          lineage: { rootThreadId: "t1", parentThreadId: null, relationshipToParent: null },
        } as never;
        const msg = makeMessage("local", undefined);

        // 1. 首轮注入
        const first = yield* prepareClubMemoryContext({
          memories,
          thread,
          message: msg,
          providerThreadId: "pt-1",
          nativeThreadId: "native-1",
          description: "架构师",
          latestCompactionId: null,
        });
        expect(first?.entries.map((e) => e.key)).toEqual([
          "club_memory_profile",
          "club_memory_agent",
          "club_memory_owner",
        ]);
        yield* first!.accepted;

        // 2. 同版本未压缩跳过
        const second = yield* prepareClubMemoryContext({
          memories,
          thread,
          message: msg,
          providerThreadId: "pt-1",
          nativeThreadId: "native-1",
          description: "架构师",
          latestCompactionId: null,
        });
        expect(second).toBeUndefined();

        // 3. 发生一次 completed compaction 后，下一轮必须全量重注
        const afterCompact = yield* prepareClubMemoryContext({
          memories,
          thread,
          message: msg,
          providerThreadId: "pt-1",
          nativeThreadId: "native-1",
          description: "架构师",
          latestCompactionId: "compact-item-1",
        });
        expect(afterCompact?.entries.map((e) => e.key)).toEqual([
          "club_memory_profile",
          "club_memory_agent",
          "club_memory_owner",
        ]);
        yield* afterCompact!.accepted;

        // 4. 同一个 compaction 游标不再重复重注
        const afterCompactRepeat = yield* prepareClubMemoryContext({
          memories,
          thread,
          message: msg,
          providerThreadId: "pt-1",
          nativeThreadId: "native-1",
          description: "架构师",
          latestCompactionId: "compact-item-1",
        });
        expect(afterCompactRepeat).toBeUndefined();
      }),
  );

  it.effect(
    "P4.5: long room notebook excerpt stays within inline byte cap and includes section previews",
    () =>
      Effect.gen(function* () {
        const longRoom = [
          "## 发布约定",
          "UAT 验收通过后直接晋升生产镜像，不二次构建。",
          "细节说明：".repeat(300),
          "## 架构底线",
          "严格保持独立迁移账本，不占用上游迁移编号。",
          "更多记录：".repeat(300),
        ].join("\n");
        let delivery: ClubMemoryDelivery = { sections: {}, ownerScopeId: null };
        const memories = {
          ownerScope: () => "local",
          hasNotebook: () => true,
          read: (scope: "agent" | "owner" | "room") =>
            Effect.succeed({
              content: scope === "room" ? longRoom : "",
              version: 1,
              updatedAt: null,
              updatedBy: null,
            }),
          readDelivery: () => Effect.succeed(delivery),
          writeDelivery: (_t: string, _n: string, next: ClubMemoryDelivery) =>
            Effect.sync(() => {
              delivery = next;
            }),
        } as unknown as ClubMemories["Service"];

        const res = yield* prepareClubMemoryContext({
          memories,
          thread: {
            club: { kind: "room" as const, agentId: "agent-1", hubRoomId: "room-1" },
            lineage: { rootThreadId: "t1", parentThreadId: null, relationshipToParent: null },
          } as never,
          message: makeMessage(undefined, "room-1"),
          providerThreadId: "pt-room",
          nativeThreadId: "native-room",
          description: "",
        });
        const roomEntry = res?.entries.find((e) => e.key === "club_memory_room");
        expect(roomEntry).toBeDefined();
        expect(Buffer.byteLength(roomEntry!.text)).toBeLessThanOrEqual(
          CLUB_ROOM_MEMORY_INLINE_MAX_BYTES + 128,
        );
        expect(roomEntry!.text).toContain("发布约定");
        expect(roomEntry!.text).toContain("UAT 验收通过后直接晋升生产镜像");
        expect(roomEntry!.text).toContain("架构底线");
      }),
  );
});
