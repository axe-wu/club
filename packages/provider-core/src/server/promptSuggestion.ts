import { isDelegatedAppThread } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

import type {
  ProviderAdapterV2,
  ProviderAdapterV2OpenSessionInput,
  ProviderAdapterV2TurnInput,
} from "./ProviderAdapter.ts";

// Catalogs can list the strongest option first. Only rank recognized choices.
export const reasoningEffortOrder: readonly string[] = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

export function lowestSuggestionEffort(levels: readonly string[]) {
  return reasoningEffortOrder.find((level) => levels.includes(level));
}

export function withPromptSuggestionRunner(
  adapter: ProviderAdapterV2["Service"],
  promptSuggestionRunner: NonNullable<ProviderAdapterV2OpenSessionInput["promptSuggestionRunner"]>,
): ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    openSession: (input) => adapter.openSession({ ...input, promptSuggestionRunner }),
  };
}

/** Background Club sessions have no composer subscribed to their own run. */
export function canSuggestNextPrompt(
  thread: Pick<ProviderAdapterV2TurnInput["appThread"], "lineage" | "delegatedFrom" | "club">,
) {
  const club = thread.club;
  return (
    !isDelegatedAppThread(thread) &&
    (!club || club.kind === "dm" || (club.kind === "task" && !club.hubRoomId && !club.outreach))
  );
}

/** Turn-level eligibility: honors server-computed routing (e.g. public Club collaborator replies). */
export function canSuggestNextPromptForTurn(turn: {
  readonly appThread: Parameters<typeof canSuggestNextPrompt>[0];
  readonly promptSuggestionsEligible?: boolean;
}) {
  if (isDelegatedAppThread(turn.appThread)) return false;
  if (turn.promptSuggestionsEligible !== undefined) return turn.promptSuggestionsEligible;
  return canSuggestNextPrompt(turn.appThread);
}

/** Instruction for providers that predict the next prompt by sampling a throwaway turn. */
export const PROMPT_SUGGESTION_INSTRUCTION =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.";

const ATTACHMENT_PLACEHOLDER_OPENING = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(
  0,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.indexOf("."),
).toLowerCase();

// Suggestions insert only text. A model can echo the placeholder from any earlier upload,
// sometimes cut short, so match its opening rather than the whole string.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterV2TurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  const unprefixed = suggestion.replace(/^Ultrathink:\s*/i, "").toLowerCase();
  if (unprefixed.startsWith(ATTACHMENT_PLACEHOLDER_OPENING)) return true;
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.slice(turn.inlineContextLength).trim().toLowerCase() ===
      suggestion.toLowerCase()
  );
}

/** The trimmed suggestion to offer after `turn`, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  turn: Pick<
    ProviderAdapterV2TurnInput,
    "message" | "inlineContextLength" | "promptSuggestionsEligible"
  > & {
    readonly appThread: Parameters<typeof canSuggestNextPrompt>[0];
  },
  suggestion: string,
): string | null {
  const text = suggestion.trim();
  // Delegated threads have no one typing. Delegated completion wakes and PR watch updates
  // arrive as user input, so a prediction can imitate one even after a human turn.
  // Models asked to "reply with nothing" sometimes send a lone dash or ellipsis instead.
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    !canSuggestNextPromptForTurn(turn) ||
    text.startsWith("Delegated task") ||
    /^Update on pull request #\d+(?: \(|[,:])/i.test(text) ||
    repeatsAttachmentPrompt(turn, text)
  ) {
    return null;
  }
  return text;
}

/**
 * Runs at most one prediction per thread in `scope`. A newer turn's start or prediction interrupts
 * the one it supersedes, so a slow older result never replaces the newer suggestion.
 */
export const makeLatestPromptSampler = (scope: Scope.Scope, failureLog: string) => {
  const running = new Map<string, Fiber.Fiber<void>>();
  const cancel = Effect.fnUntraced(function* (threadId: string) {
    const previous = running.get(threadId);
    if (previous !== undefined) {
      running.delete(threadId);
      yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
    }
  });
  const run = Effect.fnUntraced(function* <E>(threadId: string, sample: Effect.Effect<void, E>) {
    yield* cancel(threadId);
    const fiber: Fiber.Fiber<void> = yield* sample.pipe(
      // Provider errors can carry response text, so only the tag is logged.
      Effect.catchCause((cause) => Effect.logDebug(failureLog, { error: causeErrorTag(cause) })),
      Effect.ensuring(
        Effect.sync(() => {
          if (running.get(threadId) === fiber) running.delete(threadId);
        }),
      ),
      // Adapters start predictions while settling a turn, often inside uninterruptible regions.
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    running.set(threadId, fiber);
  });
  return Object.assign(run, { cancel });
};
