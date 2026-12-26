import type { ClubAgent, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addLocalGroupMember,
  bindLocalGroupHubRoom,
  buildHubUpgradeMembers,
  buildLocalGroupClub,
  createLocalClubGroupThreadId,
  executeLocalGroupToHubTransition,
  filterLocalGroupMentionOptions,
  findOriginLocalGroupThread,
  isActiveLocalGroupClub,
  isLocalClubInboxClub,
  isLocalGroupMergedToHub,
  removeLocalGroupMember,
} from "./clubLocalGroup.logic";

const modelSelection = {
  instanceId: "codex-1",
  model: "gpt-5",
} as unknown as NonNullable<ClubAgent["modelSelection"]>;

describe("clubLocalGroup.logic", () => {
  it("builds local group thread id and fixed-primary member invariant", () => {
    expect(createLocalClubGroupThreadId("abc-123")).toBe("club-local-group:abc-123");
    expect(buildLocalGroupClub([])).toBeNull();
    expect(buildLocalGroupClub(["  "])).toBeNull();

    const club = buildLocalGroupClub(["kobe", "achan", "kobe", "  "]);
    expect(club).toEqual({
      kind: "group",
      agentId: "kobe",
      memberAgentIds: ["kobe", "achan"],
    });

    // Adding a duplicate is a no-op; adding a new member keeps primary fixed.
    expect(addLocalGroupMember(club!, "achan")).toBeNull();
    const expanded = addLocalGroupMember(club!, "cody");
    expect(expanded).toEqual({
      kind: "group",
      agentId: "kobe",
      memberAgentIds: ["kobe", "achan", "cody"],
    });

    // Removing primary agent is forbidden; removing non-primary succeeds.
    expect(removeLocalGroupMember(expanded!, "kobe")).toBeNull();
    expect(removeLocalGroupMember(expanded!, "unknown")).toBeNull();
    expect(removeLocalGroupMember(expanded!, "achan")).toEqual({
      kind: "group",
      agentId: "kobe",
      memberAgentIds: ["kobe", "cody"],
    });

    // Once linked to a Hub room, local group becomes read-only and hides from inbox.
    const merged = bindLocalGroupHubRoom(expanded!, "hub-room-1");
    expect(isLocalGroupMergedToHub(merged)).toBe(true);
    expect(isActiveLocalGroupClub(merged)).toBe(false);
    expect(isLocalClubInboxClub(merged)).toBe(false);
    expect(addLocalGroupMember(merged, "other")).toBeNull();
    expect(removeLocalGroupMember(merged, "achan")).toBeNull();
  });

  it("restricts @ mention candidates strictly to local group members", () => {
    const clubAgents = {
      kobe: { name: "Kobe", modelSelection },
      achan: { name: "A酱", modelSelection },
      outsider: { name: "Outsider", modelSelection },
      unconfigured: { name: "NoModel", modelSelection: null },
    };

    const options = filterLocalGroupMentionOptions(clubAgents, {
      kind: "group",
      agentId: "kobe",
      memberAgentIds: ["kobe", "achan", "unconfigured"],
    });

    expect(options.map(([id]) => id)).toEqual(["kobe", "achan"]);
  });

  it("finds non-deleted origin local group thread for read-only Hub history lookup", () => {
    const origin = {
      id: "club-local-group:1" as ThreadId,
      deletedAt: null,
      club: {
        kind: "group" as const,
        agentId: "kobe",
        memberAgentIds: ["kobe", "achan"],
        hubRoomId: "hub-room-9",
      },
    };
    const deleted = {
      ...origin,
      id: "club-local-group:2" as ThreadId,
      deletedAt: "2026-12-24T00:00:00Z",
    };

    expect(findOriginLocalGroupThread([deleted, origin], "hub-room-9")).toBe(origin);
    expect(findOriginLocalGroupThread([deleted], "hub-room-9")).toBeNull();
    expect(findOriginLocalGroupThread([origin], "hub-room-other")).toBeNull();
  });

  it("builds deduplicated sorted Hub upgrade members without carrying history", () => {
    expect(
      buildHubUpgradeMembers(
        ["kobe", "achan", "kobe"],
        [
          { actorKind: "user", actorId: "u2" },
          { actorKind: "agent", actorId: "kobe" },
          { actorKind: "user", actorId: "u1" },
        ],
      ),
    ).toEqual([
      { actorKind: "agent", actorId: "achan" },
      { actorKind: "agent", actorId: "kobe" },
      { actorKind: "user", actorId: "u1" },
      { actorKind: "user", actorId: "u2" },
    ]);
  });

  it("enforces Hub transition state machine: create failure skips bind; retry rechecks the current invitation before binding", async () => {
    let bindCalls = 0;
    const createFailed = await executeLocalGroupToHubTransition({
      createHubRoom: async () => {
        throw new Error("Hub unreachable");
      },
      bindLocalGroup: async () => {
        bindCalls += 1;
        return { ok: true };
      },
      formatCreateError: (reason) => (reason instanceof Error ? reason.message : "failed"),
    });
    expect(createFailed).toEqual({ kind: "create-failed", error: "Hub unreachable" });
    expect(bindCalls).toBe(0);

    let createCalls = 0;
    const bindFailed = await executeLocalGroupToHubTransition({
      createHubRoom: async () => {
        createCalls += 1;
        return { id: "hub-room-1" };
      },
      bindLocalGroup: async () => ({ ok: false, error: "Provider busy" }),
      formatCreateError: () => "failed",
    });
    expect(bindFailed).toEqual({
      kind: "bind-failed",
      roomId: "hub-room-1",
      bindError: "Provider busy",
    });
    expect(createCalls).toBe(1);

    let boundRoomId = "";
    const retried = await executeLocalGroupToHubTransition({
      createHubRoom: async () => {
        createCalls += 1;
        return { id: "hub-room-1" };
      },
      bindLocalGroup: async (roomId) => {
        boundRoomId = roomId;
        return { ok: true };
      },
      formatCreateError: () => "failed",
    });
    expect(retried).toEqual({ kind: "bound", roomId: "hub-room-1" });
    expect(boundRoomId).toBe("hub-room-1");
    expect(createCalls).toBe(2);
  });
});
