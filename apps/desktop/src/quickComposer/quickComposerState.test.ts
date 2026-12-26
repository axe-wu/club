import {
  DEFAULT_QUICK_COMPOSER_SHORTCUT,
  EnvironmentId,
  type QuickComposerOwnAgent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  checkQuickComposerShortcutAvailability,
  quickComposerAccelerator,
  quickComposerShortcutConflict,
} from "./quickComposerShortcut.ts";
import {
  buildQuickComposerTargets,
  computeQuickComposerBounds,
  quickComposerOwnAgentKey,
  resolveQuickComposerSelection,
  shouldHideAppOnQuickComposerDismiss,
} from "./quickComposerState.ts";

const ENV_ID = EnvironmentId.make("env-local");

function makeAgent(overrides: Partial<QuickComposerOwnAgent> = {}): QuickComposerOwnAgent {
  return {
    environmentId: ENV_ID,
    agentId: "agent-1",
    name: "Alpha",
    avatarUrl: null,
    ready: true,
    ...overrides,
  };
}

describe("quickComposerShortcut", () => {
  it("maps the default shortcut to Alt+Shift+Space (Option+Shift+Space on macOS)", () => {
    expect(quickComposerAccelerator(DEFAULT_QUICK_COMPOSER_SHORTCUT)).toBe("Alt+Shift+Space");
  });

  it("flags macOS input-source Space shortcuts (Control+Space and Control+Option+Space)", () => {
    expect(
      quickComposerShortcutConflict(
        {
          key: " ",
          metaKey: false,
          ctrlKey: true,
          shiftKey: false,
          altKey: true,
          modKey: false,
        },
        { platform: "darwin" },
      ),
    ).toContain("input sources");

    expect(
      quickComposerShortcutConflict(
        {
          key: " ",
          metaKey: false,
          ctrlKey: true,
          shiftKey: false,
          altKey: false,
          modKey: false,
        },
        { platform: "darwin" },
      ),
    ).toContain("input sources");
  });

  it("detects conflict with an enabled SnapShot shortcut", () => {
    const conflict = quickComposerShortcutConflict(DEFAULT_QUICK_COMPOSER_SHORTCUT, {
      snapShotEnabled: true,
      snapShotShortcut: DEFAULT_QUICK_COMPOSER_SHORTCUT,
    });
    expect(conflict).toContain("SnapShots");

    const disabledConflict = quickComposerShortcutConflict(DEFAULT_QUICK_COMPOSER_SHORTCUT, {
      snapShotEnabled: false,
      snapShotShortcut: DEFAULT_QUICK_COMPOSER_SHORTCUT,
    });
    expect(disabledConflict).toBeNull();
  });

  it("reuses current registration when probing the already-active accelerator", () => {
    let probed = false;
    const result = checkQuickComposerShortcutAvailability(DEFAULT_QUICK_COMPOSER_SHORTCUT, {
      supported: true,
      platform: "darwin",
      currentAccelerator: "Alt+Shift+Space",
      snapShotEnabled: false,
      snapShotShortcut: { kind: "both-shift-keys" },
      probeAccelerator: () => {
        probed = true;
        return { available: false, message: "occupied" };
      },
    });
    expect(probed).toBe(false);
    expect(result).toEqual({ available: true, message: null });
  });
});

describe("quickComposerState", () => {
  it("lists only ready own agents in activity order", () => {
    const targets = buildQuickComposerTargets({
      ownAgents: [
        makeAgent({ agentId: "unready", name: "Beta", ready: false, lastActiveAtMs: 500 }),
        makeAgent({ agentId: "older", name: "Alpha", ready: true, lastActiveAtMs: 100 }),
        makeAgent({ agentId: "recent", name: "Gamma", ready: true, lastActiveAtMs: 300 }),
      ],
    });

    expect(targets.map((target) => target.key)).toEqual([
      quickComposerOwnAgentKey(ENV_ID, "recent"),
      quickComposerOwnAgentKey(ENV_ID, "older"),
    ]);
  });

  it("remembers the last target and agent action, falling back to primary ready agent", () => {
    const targets = buildQuickComposerTargets({
      ownAgents: [
        makeAgent({ agentId: "main", name: "Main", ready: true, lastActiveAtMs: 200 }),
        makeAgent({ agentId: "helper", name: "Helper", ready: true, lastActiveAtMs: 100 }),
      ],
    });

    const firstOpen = resolveQuickComposerSelection({
      targets,
      draftTargetKey: null,
      draftAgentAction: "dm",
      lastTarget: null,
    });
    expect(firstOpen.target?.key).toBe(quickComposerOwnAgentKey(ENV_ID, "main"));
    expect(firstOpen.agentAction).toBe("dm");

    const rememberedTask = resolveQuickComposerSelection({
      targets,
      draftTargetKey: null,
      draftAgentAction: "dm",
      lastTarget: {
        kind: "own_agent",
        environmentId: ENV_ID,
        agentId: "helper",
        action: "task",
      },
    });
    expect(rememberedTask.target?.key).toBe(quickComposerOwnAgentKey(ENV_ID, "helper"));
    expect(rememberedTask.agentAction).toBe("task");

    const rememberedRoom = resolveQuickComposerSelection({
      targets,
      draftTargetKey: null,
      draftAgentAction: "dm",
      lastTarget: {
        kind: "hub_room",
        roomId: "group-1",
      },
    });
    expect(rememberedRoom.target).toBeNull();
    expect(
      resolveQuickComposerSelection({
        targets,
        draftTargetKey: "own_agent:missing:agent",
        draftAgentAction: "task",
        lastTarget: null,
      }).target,
    ).toBeNull();
  });

  it("centers horizontally on the cursor display work area and clamps to bounds", () => {
    const bounds = computeQuickComposerBounds({
      workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
      width: 640,
      height: 220,
    });
    expect(bounds).toEqual({
      x: 1440 + (1920 - 640) / 2,
      y: 25 + 180,
      width: 640,
      height: 220,
    });

    const tinyDisplay = computeQuickComposerBounds({
      workArea: { x: 0, y: 0, width: 400, height: 300 },
      width: 640,
      height: 480,
    });
    expect(tinyDisplay.width).toBe(368);
    expect(tinyDisplay.height).toBe(268);
    expect(tinyDisplay.x).toBe(16);
    expect(tinyDisplay.y).toBe(16);
  });

  it("hides the macOS app to restore previous app focus only when Club was not focused before open", () => {
    expect(
      shouldHideAppOnQuickComposerDismiss({
        platform: "darwin",
        restoreFocus: true,
        appWasFocusedBeforeOpen: false,
      }),
    ).toBe(true);
    expect(
      shouldHideAppOnQuickComposerDismiss({
        platform: "darwin",
        restoreFocus: true,
        appWasFocusedBeforeOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldHideAppOnQuickComposerDismiss({
        platform: "win32",
        restoreFocus: true,
        appWasFocusedBeforeOpen: false,
      }),
    ).toBe(false);
  });
});
