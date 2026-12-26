import type { HubUser } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveClubMembersDirectoryView } from "./clubMembersDirectory.logic";

const PEER: HubUser = {
  id: "user-peer",
  name: "吴晓宁",
  account: "wuxiaoning",
  avatarUrl: null,
  createdAt: "2026-12-01T00:00:00.000Z",
};

describe("resolveClubMembersDirectoryView", () => {
  it("preserves already-loaded team members across transient WS reconnects for the same account", () => {
    const requestKey = "https://club.example.test/club:user-me:";
    const loadedDirectory = { key: requestKey, items: [PEER], error: "" };

    const disconnectedView = resolveClubMembersDirectoryView({
      hubState: {
        status: "disconnected",
        url: "https://club.example.test/club",
        userId: "user-me",
        error: "Disconnected",
      },
      debouncedQuery: "",
      directory: loadedDirectory,
      cachedInitialDirectory: { key: requestKey, items: [PEER] },
    });

    expect(disconnectedView.hubConnected).toBe(false);
    expect(disconnectedView.hasCachedPeople).toBe(true);
    expect(disconnectedView.loadingPeople).toBe(false);
    expect(disconnectedView.people).toEqual([PEER]);
    expect(disconnectedView.requestKey).toBe(requestKey);
  });

  it("reuses module initial directory cache when switching back or before effect completes", () => {
    const initialKey = "https://club.example.test/club:user-me:";
    const view = resolveClubMembersDirectoryView({
      hubState: {
        status: "connected",
        url: "https://club.example.test/club",
        userId: "user-me",
      },
      debouncedQuery: "",
      directory: { key: "", items: [], error: "" },
      cachedInitialDirectory: { key: initialKey, items: [PEER] },
    });

    expect(view.hasCachedPeople).toBe(true);
    expect(view.loadingPeople).toBe(false);
    expect(view.people).toEqual([PEER]);
  });

  it("clears cached people on sign-out or account switch so stale accounts never leak", () => {
    const oldKey = "https://club.example.test/club:user-me:";
    const signedOut = resolveClubMembersDirectoryView({
      hubState: {
        status: "disconnected",
        url: "https://club.example.test/club",
        userId: null,
      },
      debouncedQuery: "",
      directory: { key: oldKey, items: [PEER], error: "" },
      cachedInitialDirectory: { key: oldKey, items: [PEER] },
    });
    expect(signedOut.hasCachedPeople).toBe(false);
    expect(signedOut.people).toEqual([]);
    expect(signedOut.requestKey).toBe("");

    const switchedAccount = resolveClubMembersDirectoryView({
      hubState: {
        status: "connected",
        url: "https://club.example.test/club",
        userId: "user-other",
      },
      debouncedQuery: "",
      directory: { key: oldKey, items: [PEER], error: "" },
      cachedInitialDirectory: { key: oldKey, items: [PEER] },
    });
    expect(switchedAccount.hasCachedPeople).toBe(false);
    expect(switchedAccount.loadingPeople).toBe(true);
    expect(switchedAccount.people).toEqual([]);
  });
});
