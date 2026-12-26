import { describe, expect, it } from "vite-plus/test";

import {
  deriveAutoIncrementProviderLabel,
  isDefaultOrAutoIncrementedProviderLabel,
} from "./AddProviderInstanceDialog.logic";

describe("deriveAutoIncrementProviderLabel", () => {
  it("keeps base label when unused and increments single-word vs multi-word duplicates", () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean, string]> = [
      ["Grok", ["Codex", "Claude"], false, "Grok"],
      ["Codex", ["Codex", "Claude"], true, "Codex2"],
      ["Codex", ["Codex", "Codex2", "Claude"], true, "Codex3"],
      ["Grok", ["grok"], true, "Grok2"],
      ["Test ACP", ["Test ACP"], true, "Test ACP 2"],
      ["Test ACP", ["Test ACP", "Test ACP 2"], true, "Test ACP 3"],
    ];
    for (const [baseLabel, existing, hasExistingDriver, expected] of cases) {
      expect(
        deriveAutoIncrementProviderLabel(baseLabel, new Set(existing), hasExistingDriver),
      ).toBe(expected);
    }
  });
});

describe("isDefaultOrAutoIncrementedProviderLabel", () => {
  it("recognizes default and auto-incremented labels", () => {
    expect(isDefaultOrAutoIncrementedProviderLabel("Codex", "Codex")).toBe(true);
    expect(isDefaultOrAutoIncrementedProviderLabel("Codex2", "Codex")).toBe(true);
    expect(isDefaultOrAutoIncrementedProviderLabel("Test ACP 2", "Test ACP")).toBe(true);
    expect(isDefaultOrAutoIncrementedProviderLabel("Work Codex", "Codex")).toBe(false);
  });
});
