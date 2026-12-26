import { describe, expect, it } from "@effect/vitest";
import { mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each([
    "javascript:alert(1)",
    "file:///tmp/logo.png",
    "not a URL",
    "https://example.com/" + "x".repeat(4096),
  ])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });

  it.each(["club", "club-direct", "t3-code", "t3-code-direct"] as const)(
    "treats host server %s tools as first-party instead of a third-party integration",
    (serverName) => {
      expect(mcpToolPresentation({ serverName, toolName: "delegate_task" })).toEqual({});
      expect(mcpToolPresentation({ toolName: `mcp__${serverName}__delegate_task` })).toEqual({});
    },
  );
});
