import type { ModelSelection } from "@t3tools/contracts";
import type { ProviderOutreachRuntime } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";

import {
  buildOutreachPrompt,
  buildOutreachPromptWithRules,
  type OutreachPromptInput,
  OutreachTurnOutput,
  outreachSystemPrompt,
} from "./OutreachPrompt.ts";
import { makeOutreachSandbox, type OutreachRuntimeRecipe } from "./OutreachSandbox.ts";

/** Pins the recipe's cheapest reasoning level, replacing whatever level the selection carried. */
export const lowEffortSelection = (
  selection: ModelSelection,
  recipe: OutreachRuntimeRecipe,
): ModelSelection => {
  const ids = new Set(recipe.lowEffort.map(({ id }) => id));
  const kept = (Array.isArray(selection.options) ? selection.options : []).filter(
    (option) => !ids.has(option.id),
  );
  return { ...selection, options: [...kept, ...recipe.lowEffort] };
};

/**
 * One outreach round as the node runs it: rules as the system prompt where the runtime allows it
 * (otherwise in front of the prompt), inside a fresh sandbox. The eval calls this too, so it
 * measures exactly what colleagues get.
 */
export const generateOutreachTurn = Effect.fn("ClubOutreach.generateTurn")(function* (input: {
  readonly driverKind: string;
  readonly runtime: ProviderOutreachRuntime;
  readonly recipe: OutreachRuntimeRecipe;
  readonly modelSelection: ModelSelection;
  readonly promptInput: OutreachPromptInput;
}) {
  const { promptInput, recipe } = input;
  const launch = yield* input.runtime.launch;
  const call = yield* makeOutreachSandbox({
    driverKind: input.driverKind,
    launch,
    systemPrompt: outreachSystemPrompt({
      agentName: promptInput.agentName,
      ownerName: promptInput.outreach.ownerName,
      targetName: promptInput.outreach.targetName,
      mode: promptInput.outreach.mode,
    }),
  });
  return yield* input.runtime.run({
    operation: "clubOutreachReply",
    cwd: call.workDir,
    prompt: recipe.systemPrompt
      ? buildOutreachPrompt(promptInput)
      : buildOutreachPromptWithRules(promptInput),
    outputSchema: OutreachTurnOutput,
    modelSelection: input.modelSelection,
    sandbox: call.sandbox,
  });
}, Effect.scoped);
