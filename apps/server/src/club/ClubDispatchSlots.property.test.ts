import { arb, forAllAsync } from "@t3tools/shared/testing/propertyCheck";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeClubDispatchSlots } from "./ClubDispatchSlots.ts";

/** Property-based tests for ClubDispatchSlots concurrency ceiling and permit conservation. */
describe("ClubDispatchSlots property-based invariants", () => {
  it.effect(
    "P5.1: enforces perAgent and total caps and leaks zero permits under random failures",
    () =>
      Effect.promise(() =>
        forAllAsync(
          arb.record({
            perAgent: arb.int(1, 3),
            total: arb.int(1, 5),
            jobs: arb.array(
              arb.record({
                agentId: arb.oneOf(["a1", "a2", "a3"] as const),
                shouldFail: arb.bool(),
              }),
              1,
              18,
            ),
          }),
          async ({ perAgent, total, jobs }) => {
            const cap = Math.max(perAgent, total);
            // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- property runner executes multiple deterministic async trials per test
            await Effect.runPromise(
              Effect.gen(function* () {
                const slots = yield* makeClubDispatchSlots({ perAgent, total: cap });
                let activeTotal = 0;
                let maxTotal = 0;
                const activeByAgent = new Map<string, number>();
                const maxByAgent = new Map<string, number>();

                const results = yield* Effect.forEach(
                  jobs.map((job, idx) => ({ ...job, idx })),
                  (job) =>
                    slots
                      .withSlot(
                        { agentId: job.agentId, conversationKey: `conv-${job.idx}` },
                        Effect.gen(function* () {
                          activeTotal += 1;
                          if (activeTotal > maxTotal) maxTotal = activeTotal;
                          const nextAgent = (activeByAgent.get(job.agentId) ?? 0) + 1;
                          activeByAgent.set(job.agentId, nextAgent);
                          if (nextAgent > (maxByAgent.get(job.agentId) ?? 0)) {
                            maxByAgent.set(job.agentId, nextAgent);
                          }
                          yield* Effect.yieldNow;
                          if (job.shouldFail) {
                            return yield* Effect.fail("boom");
                          }
                          return job.idx;
                        }).pipe(
                          Effect.ensuring(
                            Effect.sync(() => {
                              activeTotal -= 1;
                              activeByAgent.set(
                                job.agentId,
                                (activeByAgent.get(job.agentId) ?? 1) - 1,
                              );
                            }),
                          ),
                        ),
                      )
                      .pipe(Effect.result),
                  { concurrency: "unbounded" },
                );

                expect(results.length).toBe(jobs.length);
                expect(activeTotal).toBe(0);
                expect(maxTotal).toBeLessThanOrEqual(cap);
                for (const [, peak] of maxByAgent) {
                  expect(peak).toBeLessThanOrEqual(perAgent);
                }
                const postCheck = yield* slots.withSlot(
                  { agentId: "a1", conversationKey: "conv-post" },
                  Effect.succeed("ok"),
                );
                expect(postCheck).toBe("ok");
              }),
            );
          },
          { seed: 501, numRuns: 30 },
        ),
      ),
  );
});
