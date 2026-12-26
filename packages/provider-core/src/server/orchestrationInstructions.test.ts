import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3BrowserToolInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__club__device_list,mcp__club__device_open,mcp__club__device_screenshot,mcp__club__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## Club devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Club devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## Club devices");
  });
});

describe("T3 browser instructions", () => {
  it("routes default browser guidance between Club preview_* and local ego-browser TaskSpace", () => {
    assert.equal(t3BrowserToolInstructions(), T3_CODE_BROWSER_TOOL_INSTRUCTIONS);
    assert.equal(t3BrowserToolInstructions("builtin"), T3_CODE_BROWSER_TOOL_INSTRUCTIONS);
    assert.equal(t3BrowserToolInstructions("ego-lite"), T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS);
    for (const token of [
      "`ego-browser`",
      "`ego-browser skill`",
      "`createTaskSpace`",
      "`useTaskSpace`",
      "`task.finish({ keep: [] })`",
      "fall back to `preview_*`",
    ]) {
      assert.include(T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS, token);
    }
    assert.notInclude(T3_CODE_BROWSER_TOOL_INSTRUCTIONS, "ego lite");
  });

  it("re-delivers browser instructions to ACP, OpenCode, and Cursor when ego-lite mode toggles", () => {
    const builtinState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      defaultBrowser: "builtin",
    } as const;
    const egoState = { ...builtinState, defaultBrowser: "ego-lite" } as const;

    const acpBuiltin = t3AcpPromptWithInstructions({ prompt: "Open app.", state: builtinState });
    assert.include(acpBuiltin, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.notInclude(acpBuiltin, "createTaskSpace");

    const acpToggled = t3AcpPromptWithInstructions({
      prompt: "Open app.",
      state: egoState,
      previousState: builtinState,
    });
    assert.include(acpToggled, T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS.trim());
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state: egoState, previousState: egoState }),
      "Again.",
    );

    assert.include(
      t3OrchestrationSystemPrompt(true, false, "ego-lite"),
      T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS.trim(),
    );
    assert.notInclude(t3OrchestrationSystemPrompt(true, false, "builtin"), "createTaskSpace");

    const cursorFirst = t3OrchestrationPrompt({
      prompt: "Inspect page.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      defaultBrowser: "ego-lite",
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
    });
    assert.include(cursorFirst, T3_CODE_EGO_LITE_BROWSER_INSTRUCTIONS.trim());

    const cursorToggled = t3OrchestrationPrompt({
      prompt: "Inspect page.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      defaultBrowser: "builtin",
      orchestrationDelivered: true,
      deviceInstructionsDelivered: false,
      browserModeDelivered: "ego-lite",
    });
    assert.include(cursorToggled, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Inspect page.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        defaultBrowser: "ego-lite",
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserModeDelivered: "ego-lite",
      }),
      "Inspect page.",
    );
  });
});
