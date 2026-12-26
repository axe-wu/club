import { DEFAULT_RESOLVED_KEYBINDINGS, parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  buildKeybindingRows,
  CURATED_KEYBINDING_COMMANDS,
  groupKeybindingRows,
} from "./KeybindingsSettings.logic";

const passthroughMessage = (message: string) => message;

describe("KeybindingsSettings.logic", () => {
  it("prunes default keybinding rows to curated essentials, surfaces unassigned curated commands, and groups navigation commands", () => {
    const defaultRows = buildKeybindingRows(
      DEFAULT_RESOLVED_KEYBINDINGS,
      "MacIntel",
      passthroughMessage as never,
    );
    expect(defaultRows).toHaveLength(CURATED_KEYBINDING_COMMANDS.size);
    expect(defaultRows.every((row) => CURATED_KEYBINDING_COMMANDS.has(row.command))).toBe(true);
    expect(defaultRows.some((row) => row.command === "usage.cost")).toBe(false);
    expect(defaultRows.some((row) => row.command === "terminal.toggle")).toBe(false);

    const stopRow = defaultRows.find((row) => row.command === "thread.stop");
    expect(stopRow).toMatchObject({
      command: "thread.stop",
      key: "",
      when: "",
      isUnassigned: true,
      defaultKey: null,
      conflicts: [],
    });

    const groups = groupKeybindingRows(defaultRows);
    const navigationGroup = groups.find((group) => group.id === "navigation");
    expect(navigationGroup?.rows.map((row) => row.command)).toEqual(
      expect.arrayContaining(["navigation.back", "navigation.forward"]),
    );
    expect(groups.some((group) => group.id === "other")).toBe(false);

    const customShortcut = parseKeybindingShortcut("mod+shift+y")!;
    const withCustom = buildKeybindingRows(
      [
        ...DEFAULT_RESOLVED_KEYBINDINGS,
        { command: "usage.cost", shortcut: customShortcut },
        { command: "thread.stop", shortcut: parseKeybindingShortcut("mod+.")! },
      ],
      "MacIntel",
      passthroughMessage as never,
    );
    expect(withCustom.some((row) => row.command === "usage.cost" && row.source === "Custom")).toBe(
      true,
    );
    expect(withCustom.filter((row) => row.command === "thread.stop")).toMatchObject([
      {
        command: "thread.stop",
        key: "mod+.",
        source: "Custom",
        isUnassigned: false,
        defaultKey: null,
      },
    ]);
  });
});
