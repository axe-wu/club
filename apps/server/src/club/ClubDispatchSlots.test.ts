import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeClubDispatchSlots } from "./ClubDispatchSlots.ts";

it.effect("每个 Agent 和整机的派发并发有上限，超出排队；同一对话的追问并入已占名额", () =>
  Effect.gen(function* () {
    const slots = yield* makeClubDispatchSlots({ perAgent: 1, total: 2 });
    const run = Effect.fn(function* (agentId: string, conversationKey: string) {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const fiber = yield* slots
        .withSlot(
          { agentId, conversationKey },
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      return { started, finish, fiber };
    });

    const first = yield* run("agent-a", "room-1");
    yield* Deferred.await(first.started);
    // 同一 Agent 的另一个房间排队。
    const queued = yield* run("agent-a", "room-2");
    assert.isFalse(yield* Deferred.isDone(queued.started));
    // 同一对话的追问不排队。
    const followUp = yield* run("agent-a", "room-1");
    yield* Deferred.await(followUp.started);
    // 另一个 Agent 占用整机第二个名额，第三个 Agent 排队。
    const other = yield* run("agent-b", "room-3");
    yield* Deferred.await(other.started);
    const third = yield* run("agent-c", "room-4");
    assert.isFalse(yield* Deferred.isDone(third.started));
    // 排队中的派发被中断时不占名额。
    yield* Fiber.interrupt(third.fiber);

    // 首轮结束但追问仍在运行，名额不释放。
    yield* Deferred.succeed(first.finish, undefined);
    yield* Fiber.join(first.fiber);
    assert.isFalse(yield* Deferred.isDone(queued.started));
    yield* Deferred.succeed(followUp.finish, undefined);
    yield* Fiber.join(followUp.fiber);
    yield* Deferred.await(queued.started);

    yield* Deferred.succeed(other.finish, undefined);
    yield* Fiber.join(other.fiber);
    const next = yield* run("agent-d", "room-5");
    yield* Deferred.await(next.started);
    yield* Deferred.succeed(next.finish, undefined);
    yield* Deferred.succeed(queued.finish, undefined);
    yield* Fiber.join(next.fiber);
    yield* Fiber.join(queued.fiber);
  }),
);
