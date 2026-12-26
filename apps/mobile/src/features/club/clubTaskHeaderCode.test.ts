import { describe, expect, it } from "vite-plus/test";

import { resolveClubTaskHeaderCode } from "./clubTaskHeaderCode";

type TestHubRoom =
  Parameters<typeof resolveClubTaskHeaderCode>[0]["hubRoomsById"] extends ReadonlyMap<
    string,
    infer V
  >
    ? V
    : never;

const groupRoom: TestHubRoom = {
  id: "group-1",
  kind: "group",
  taskNumber: null,
  taskKey: "CLUB2",
  assigneeAgentId: null,
};
const room: TestHubRoom = {
  id: "room-1",
  kind: "task",
  taskNumber: 42,
  taskKey: null,
  groupTaskSeq: 12,
  parentRoomId: "group-1",
  assigneeAgentId: "agent-a",
};
const legacyRoom: TestHubRoom = {
  id: "room-legacy",
  kind: "task",
  taskNumber: 42,
  assigneeAgentId: "agent-a",
};
const hubRoomsById = new Map<string, TestHubRoom>([
  [groupRoom.id, groupRoom],
  [room.id, room],
  [legacyRoom.id, legacyRoom],
]);

describe("resolveClubTaskHeaderCode", () => {
  it("resolves group short code from parentRoom taskKey for assignee, falls back to Hub taskNumber, and keeps local code for non-assignee or unsynced threads", () => {
    expect(
      resolveClubTaskHeaderCode({
        thread: { id: "club-hub:room-1:agent-a", club: { kind: "task", agentId: "agent-a" } },
        localTaskNumber: 7,
        hubRoomsById,
      }),
    ).toEqual({ kind: "group", taskNumber: 42, taskCode: "CLUB2-12" });
    expect(
      resolveClubTaskHeaderCode({
        thread: {
          id: "club-hub:room-legacy:agent-a",
          club: { kind: "task", agentId: "agent-a" },
        },
        localTaskNumber: 7,
        hubRoomsById,
      }),
    ).toEqual({ kind: "group", taskNumber: 42, taskCode: null });

    const local = { kind: "local", taskNumber: 7, taskCode: null };
    // Collaborator (non-assignee) and unsynced room fall back to local task number
    expect(
      resolveClubTaskHeaderCode({
        thread: { id: "club-hub:room-1:agent-b", club: { kind: "task", agentId: "agent-b" } },
        localTaskNumber: 7,
        hubRoomsById,
      }),
    ).toEqual(local);
    expect(
      resolveClubTaskHeaderCode({
        thread: { id: "club-hub:room-2:agent-a", club: { kind: "task", agentId: "agent-a" } },
        localTaskNumber: 7,
        hubRoomsById,
      }),
    ).toEqual(local);
    expect(
      resolveClubTaskHeaderCode({
        thread: { id: "club-hub:room-1:agent-a", club: { kind: "task", agentId: "agent-a" } },
        localTaskNumber: undefined,
        hubRoomsById: new Map([["room-1", { ...legacyRoom, id: "room-1", taskNumber: null }]]),
      }),
    ).toEqual({ kind: "local", taskNumber: null, taskCode: null });
  });
});
