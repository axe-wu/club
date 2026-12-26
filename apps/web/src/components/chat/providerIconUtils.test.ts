import { describe, expect, it } from "vite-plus/test";

import { getDisplayModelName } from "./providerIconUtils";

describe("getDisplayModelName", () => {
  it("strips leading subProvider qualifiers separated by middle dot or punctuation", () => {
    expect(
      getDisplayModelName({
        slug: "openai-codex/gpt-5.4",
        name: "ChatGPT / Codex · gpt-5.4",
        subProvider: "ChatGPT / Codex",
      }),
    ).toBe("gpt-5.4");
    expect(
      getDisplayModelName({
        slug: "google/gemini-4-high",
        name: "Google AI Ultra: gemini-4-high",
        subProvider: "Google AI Ultra",
      }),
    ).toBe("gemini-4-high");
  });
});
