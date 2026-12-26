import type { HubAgent, HubUser } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { clubMemberDirectoryScope, searchClubGroupMemberDirectory } from "./clubMemberDirectory.ts";

describe("clubMemberDirectory", () => {
  it("separates member selections across accounts and Hubs but keeps the same endpoint", () => {
    const current = clubMemberDirectoryScope("https://hub.test/club", "alice");
    expect(clubMemberDirectoryScope("https://hub.test/club/", "alice")).toBe(current);
    expect(clubMemberDirectoryScope("https://hub.test/club", "bob")).not.toBe(current);
    expect(clubMemberDirectoryScope("https://hub.test/other", "alice")).not.toBe(current);
    expect(clubMemberDirectoryScope("https://hub.test/club", null)).not.toBe(current);
  });

  it("excludes the current user and agents owned by someone else", async () => {
    const date = "2026-12-23T00:00:00.000Z";
    const user = (id: string): HubUser => ({
      id,
      name: id,
      account: id,
      avatarUrl: null,
      createdAt: date,
    });
    const agent = (id: string, ownerUserId: string): HubAgent => ({
      id,
      ownerUserId,
      nodeId: "test-node",
      name: id,
      description: "",
      avatarUrl: null,
      mentionable: true,
      status: "online",
      updatedAt: date,
    });
    const publish = vi.fn();
    searchClubGroupMemberDirectory({
      query: "",
      selfUserId: "self",
      searchUsers: async () => [user("self"), user("peer")],
      searchAgents: async () => [agent("own-agent", "self"), agent("other-agent", "peer")],
      formatError: () => "Directory error",
      publish,
    });
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        people: [expect.objectContaining({ id: "peer" })],
        agents: [expect.objectContaining({ id: "own-agent" })],
        hasMorePeople: false,
        hasMoreAgents: false,
        error: "",
      }),
    );
  });

  it("discards a result after its search was cancelled", async () => {
    const users = Promise.withResolvers<readonly HubUser[]>();
    const publish = vi.fn();
    const cancel = searchClubGroupMemberDirectory({
      query: "previous",
      selfUserId: "self",
      searchUsers: () => users.promise,
      searchAgents: async () => [],
      formatError: () => "Directory error",
      publish,
    });
    cancel();
    vi.useFakeTimers();
    try {
      users.resolve([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
