import { assert, describe, it } from "@effect/vitest";
import { ThreadId, MessageId, type OrchestrationV2AppThread } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  canSuggestNextPrompt,
  canSuggestNextPromptForTurn,
  lowestSuggestionEffort,
  makeLatestPromptSampler,
  offerablePromptSuggestion,
  repeatsAttachmentPrompt,
} from "./promptSuggestion.ts";

const makeTurn = (
  overrides?: Partial<{
    readonly text: string;
    readonly inlineContextLength: number;
    readonly hasAttachment: boolean;
    readonly delegated: boolean;
  }>,
) =>
  ({
    message: {
      messageId: MessageId.make("message:follow-up"),
      text: overrides?.text ?? "Thanks, now fix the bug.",
      attachments: overrides?.hasAttachment
        ? [
            {
              type: "image" as const,
              id: "att-1",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 12,
            },
          ]
        : [],
      createdBy: "user" as const,
      creationSource: "server" as const,
    },
    ...(overrides?.inlineContextLength === undefined
      ? {}
      : { inlineContextLength: overrides.inlineContextLength }),
    appThread: {
      lineage: {
        relationshipToParent: overrides?.delegated ? "subagent" : null,
      },
      delegatedFrom: null,
    } as unknown as OrchestrationV2AppThread,
  }) as const;

describe("promptSuggestion", () => {
  it("uses the lowest known effort offered by the model regardless of catalog order", () => {
    assert.equal(lowestSuggestionEffort(["high", "low", "minimal", "none"]), "none");
    assert.equal(lowestSuggestionEffort(["high", "medium"]), "medium");
    assert.isUndefined(lowestSuggestionEffort(["auto"]));
  });

  it("only predicts for the Club composer a person can use", () => {
    const { appThread } = makeTurn();
    assert.isTrue(canSuggestNextPrompt({ ...appThread, club: { kind: "dm" } }));
    assert.isTrue(canSuggestNextPrompt({ ...appThread, club: { kind: "task" } }));
    assert.isFalse(
      canSuggestNextPrompt({ ...appThread, club: { kind: "task", hubRoomId: "group-task" } }),
    );
    assert.isFalse(
      canSuggestNextPrompt({
        ...appThread,
        club: { kind: "room", hubRoomId: "room", agentId: "agent" },
      }),
    );
    assert.isFalse(
      canSuggestNextPrompt({
        ...appThread,
        club: { kind: "participant", sourceThreadId: ThreadId.make("task"), agentId: "agent" },
      }),
    );
    const participantThread = {
      ...appThread,
      club: {
        kind: "participant" as const,
        sourceThreadId: ThreadId.make("task"),
        agentId: "agent",
      },
    };
    assert.isTrue(
      canSuggestNextPromptForTurn({
        appThread: participantThread,
        promptSuggestionsEligible: true,
      }),
    );
    assert.isFalse(
      canSuggestNextPromptForTurn({
        appThread: { ...appThread, club: { kind: "task" } },
        promptSuggestionsEligible: false,
      }),
    );
    assert.isFalse(
      canSuggestNextPromptForTurn({
        appThread: makeTurn({ delegated: true }).appThread,
        promptSuggestionsEligible: true,
      }),
    );
  });
  it("rejects the attachment-only placeholder and repeated attachment prompts", () => {
    const turn = makeTurn();
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));

    const withAttachment = makeTurn({
      text: "Context:\nFix the layout",
      inlineContextLength: "Context:\n".length,
      hasAttachment: true,
    });
    assert.isTrue(repeatsAttachmentPrompt(withAttachment, "fix the layout"));
    assert.isFalse(repeatsAttachmentPrompt(withAttachment, "Now run the tests"));
  });

  it("filters delegated wakes, PR watch updates, and punctuation-only replies", () => {
    const turn = makeTurn();
    assert.isNull(offerablePromptSuggestion(turn, "  ...  "));
    assert.isNull(offerablePromptSuggestion(turn, "—"));
    assert.isNull(offerablePromptSuggestion(turn, "Delegated task finished."));
    assert.isNull(offerablePromptSuggestion(turn, "Update on pull request #123: checks passed"));
    assert.isNull(
      offerablePromptSuggestion(turn, "Update on pull request #42 (owner/repo): new comment"),
    );
    assert.isNull(offerablePromptSuggestion(makeTurn({ delegated: true }), "Run the tests"));
    assert.equal(offerablePromptSuggestion(turn, "  Run the tests  "), "Run the tests");
  });

  it.effect("interrupts a superseded sampler for the same thread", () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const runSampler = makeLatestPromptSampler(scope, "test.prompt-sampler");
      const firstStarted = yield* Deferred.make<void>();
      const firstInterrupted = yield* Deferred.make<void>();
      const secondDone = yield* Deferred.make<string>();

      yield* runSampler(
        "thread-1",
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
        ),
      );
      yield* Deferred.await(firstStarted);

      yield* runSampler("thread-1", Deferred.succeed(secondDone, "latest").pipe(Effect.asVoid));
      yield* Deferred.await(firstInterrupted);
      assert.equal(yield* Deferred.await(secondDone), "latest");

      const thirdStarted = yield* Deferred.make<void>();
      const thirdInterrupted = yield* Deferred.make<void>();
      yield* runSampler(
        "thread-1",
        Deferred.succeed(thirdStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(thirdInterrupted, undefined)),
        ),
      );
      yield* Deferred.await(thirdStarted);
      yield* runSampler.cancel("thread-1");
      yield* Deferred.await(thirdInterrupted);
    }),
  );
});
