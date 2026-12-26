import { describe, expect, it } from "vite-plus/test";
import { splitNativeChildWorkSteps, summarizeNativeChildStep } from "./nativeChildWork.ts";

describe("nativeChildWork helpers", () => {
  it("extracts trailing text-only PLANNER_RESPONSE as finalReplyText only when it has no tool calls", () => {
    const split = splitNativeChildWorkSteps([
      {
        index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        text: "Let me inspect the repository first.",
        toolCalls: [{ name: "run_command", input: '{"cmd":"git status"}' }],
      },
      {
        index: 1,
        type: "GENERIC",
        status: "DONE",
        text: "On branch main",
        toolCalls: [],
      },
      {
        index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        text: "## Final Summary\n\nAll checks passed.",
        toolCalls: [],
      },
    ]);

    expect(split.processSteps).toHaveLength(2);
    expect(split.processSteps.map((step) => step.index)).toEqual([0, 1]);
    expect(split.finalReplyText).toBe("## Final Summary\n\nAll checks passed.");

    const withTools = splitNativeChildWorkSteps([
      {
        index: 0,
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        text: "Running tests…",
        toolCalls: [{ name: "run_command", input: "{}" }],
      },
    ]);

    expect(withTools.processSteps).toHaveLength(1);
    expect(withTools.finalReplyText).toBeNull();
  });

  it("summarizes tool calls first and falls back to the first non-empty line of text", () => {
    expect(
      summarizeNativeChildStep({
        index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        text: "Checking files",
        toolCalls: [
          { name: "read_file", input: "{}" },
          { name: "edit_file", input: "{}" },
        ],
      }),
    ).toBe("read_file, edit_file");

    expect(
      summarizeNativeChildStep({
        index: 1,
        type: "GENERIC",
        status: "DONE",
        text: "\n  First output line  \nSecond line",
        toolCalls: [],
      }),
    ).toBe("First output line");
  });
});
