import { describe, expect, it } from "vite-plus/test";
import { resolveClubThreadTitle } from "./clubThreadTitle.ts";

describe("resolveClubThreadTitle", () => {
  it("uses the live Agent name for own Club DM threads even when thread.title is stale", () => {
    expect(
      resolveClubThreadTitle(
        { title: "NewBot1", club: { kind: "dm", agentId: "agent-1" } },
        { "agent-1": { name: "Agent-Sky" } },
      ),
    ).toBe("Agent-Sky");
  });

  it("trims the live Agent name and falls back to thread.title when blank or missing", () => {
    expect(
      resolveClubThreadTitle(
        { title: "NewBot1", club: { kind: "dm", agentId: "agent-1" } },
        { "agent-1": { name: "  Agent-Sky  " } },
      ),
    ).toBe("Agent-Sky");

    expect(
      resolveClubThreadTitle(
        { title: "NewBot1", club: { kind: "dm", agentId: "agent-1" } },
        { "agent-1": { name: "   " } },
      ),
    ).toBe("NewBot1");

    expect(
      resolveClubThreadTitle(
        { title: "NewBot1", club: { kind: "dm", agentId: "missing" } },
        { "agent-1": { name: "Agent-Sky" } },
      ),
    ).toBe("NewBot1");
  });

  it("ignores prototype keys and keeps thread.title for non-DM threads", () => {
    expect(
      resolveClubThreadTitle({ title: "NewBot1", club: { kind: "dm", agentId: "toString" } }, {}),
    ).toBe("NewBot1");

    expect(
      resolveClubThreadTitle(
        { title: "Fix login bug", club: { kind: "task", agentId: "agent-1" } },
        { "agent-1": { name: "Agent-Sky" } },
      ),
    ).toBe("Fix login bug");

    expect(
      resolveClubThreadTitle(
        { title: "Core Team", club: { kind: "group", agentId: "agent-1" } },
        { "agent-1": { name: "Agent-Sky" } },
      ),
    ).toBe("Core Team");

    expect(
      resolveClubThreadTitle({ title: "Plain thread" }, { "agent-1": { name: "Agent-Sky" } }),
    ).toBe("Plain thread");
  });
});
