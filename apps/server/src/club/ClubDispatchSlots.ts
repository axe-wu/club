import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

interface ConversationSlotEntry {
  running: number;
  permits: number;
  acquiring: Deferred.Deferred<void> | null;
}

/**
 * 本机执行 Club 派发的并发名额。同一 Agent 被多个群同时 @ 时，超出名额的派发排队，
 * 不再同时拉起一批模型进程。同一对话（房间 × Agent）的追问并入已占用的名额：
 * 追问可能正是让当前轮次继续的回答，排在自己后面会互相等待。
 */
export const makeClubDispatchSlots = Effect.fn("ClubDispatchSlots.make")(function* (limits: {
  readonly perAgent: number;
  readonly total: number;
}) {
  const total = yield* Semaphore.make(limits.total);
  const perAgent = new Map<string, Semaphore.Semaphore>();
  const conversations = new Map<string, ConversationSlotEntry>();
  const agentSlots = (agentId: string) => {
    let semaphore = perAgent.get(agentId);
    if (!semaphore) {
      semaphore = Semaphore.makeUnsafe(limits.perAgent);
      perAgent.set(agentId, semaphore);
    }
    return semaphore;
  };

  const withSlot = <A, E, R>(
    target: { readonly agentId: string; readonly conversationKey: string },
    effect: Effect.Effect<A, E, R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const agent = agentSlots(target.agentId);
        let entry: ConversationSlotEntry;
        while (true) {
          const existing = conversations.get(target.conversationKey);
          if (existing !== undefined) {
            if (existing.running > 0) {
              entry = existing;
              break;
            }
            if (existing.acquiring !== null) {
              // Wait for the in-flight acquisition on the same conversation instead of taking
              // a second agent permit (which would self-deadlock when perAgent === 1).
              yield* restore(Deferred.await(existing.acquiring));
              continue;
            }
          }
          const acquiring = yield* Deferred.make<void>();
          const created: ConversationSlotEntry = { running: 0, permits: 0, acquiring };
          conversations.set(target.conversationKey, created);
          const releaseBarrier = Effect.suspend(() => {
            if (conversations.get(target.conversationKey) === created && created.running === 0) {
              conversations.delete(target.conversationKey);
            }
            created.acquiring = null;
            return Deferred.succeed(acquiring, undefined);
          });
          yield* restore(Semaphore.take(agent, 1)).pipe(Effect.onInterrupt(() => releaseBarrier));
          yield* restore(Semaphore.take(total, 1)).pipe(
            Effect.onInterrupt(() => Effect.all([Semaphore.release(agent, 1), releaseBarrier])),
          );
          created.permits = 1;
          created.acquiring = null;
          entry = created;
          yield* Deferred.succeed(acquiring, undefined);
          break;
        }
        entry.running += 1;
        return yield* restore(effect).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              entry.running -= 1;
              if (entry.running > 0) return Effect.void;
              conversations.delete(target.conversationKey);
              return Effect.all([
                Semaphore.release(agent, entry.permits),
                Semaphore.release(total, entry.permits),
              ]);
            }),
          ),
        );
      }),
    );

  return { withSlot };
});
