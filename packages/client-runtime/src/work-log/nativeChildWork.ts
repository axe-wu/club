import type { OrchestrationV2NativeChildStep } from "@t3tools/contracts";

export interface SplitNativeChildWorkSteps {
  readonly processSteps: ReadonlyArray<OrchestrationV2NativeChildStep>;
  readonly finalReplyText: string | null;
}

/** Formats a raw native step enum (e.g. `PLANNER_RESPONSE`) into a readable label. */
export function formatNativeChildStepLabel(type: string): string {
  const words = type.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Separates intermediate execution steps from a trailing final assistant reply
 * (`PLANNER_RESPONSE` with text and no tool calls) so the final summary can be
 * displayed prominently below the process log.
 */
export function splitNativeChildWorkSteps(
  steps: ReadonlyArray<OrchestrationV2NativeChildStep>,
): SplitNativeChildWorkSteps {
  const last = steps.at(-1);
  if (
    last !== undefined &&
    last.type === "PLANNER_RESPONSE" &&
    last.toolCalls.length === 0 &&
    last.text !== null &&
    last.text.trim().length > 0
  ) {
    return {
      processSteps: steps.slice(0, -1),
      finalReplyText: last.text.trim(),
    };
  }
  return {
    processSteps: steps,
    finalReplyText: null,
  };
}

/** Single-line summary of a native step for compact process rows. */
export function summarizeNativeChildStep(step: OrchestrationV2NativeChildStep): string {
  if (step.toolCalls.length > 0) {
    const names = step.toolCalls.map((call) => call.name);
    const unique = [...new Set(names)];
    const summary =
      names.length === unique.length ? unique.join(", ") : `${unique.join(", ")} (${names.length})`;
    return summary;
  }
  const firstLine = step.text
    ?.split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) {
    return firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
  }
  return formatNativeChildStepLabel(step.type);
}
