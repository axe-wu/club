import { assert, describe, it } from "vite-plus/test";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";

import {
  isSidebarToggleShortcut,
  resolveShortcutCommand,
  type ShortcutEventLike,
} from "./keybindings";

function event(overrides: Partial<ShortcutEventLike>): ShortcutEventLike {
  return {
    key: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe("resolveShortcutCommand lazy context", () => {
  it("reads context only once a binding the caller handles matches the key", () => {
    let reads = 0;
    const readContext = () => {
      reads += 1;
      return { composerFocus: true, editableFocus: true, composerRequiresModifier: true };
    };
    const options = { platform: "MacIntel", readContext };

    assert.isNull(
      resolveShortcutCommand(event({ key: "a" }), DEFAULT_RESOLVED_KEYBINDINGS, options),
    );
    assert.isFalse(
      isSidebarToggleShortcut(
        event({ key: "k", metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.strictEqual(reads, 0);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "b", metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
      "sidebar.toggle",
    );
    assert.isAbove(reads, 0);
  });
});
