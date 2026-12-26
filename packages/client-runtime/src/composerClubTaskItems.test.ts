import { EnvironmentId, ThreadId, type HubLocalRoomSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  makeClubThreadShell,
  makeHubRoomSummary,
  type ClubThreadShellOverrides,
} from "./clubHubTestFixtures.ts";
import { buildClubTaskContextRecord, matchComposerClubTaskItems } from "./composerClubTaskItems.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

const envId = EnvironmentId.make("env-local");

function makeLocalTask(
  overrides: Omit<ClubThreadShellOverrides, "latestVisibleMessage"> & {
    readonly title: string;
    readonly latestText?: string;
  },
): EnvironmentThreadShell {
  const { latestText, updatedAt = "2026-04-10T12:00:00.000Z", club, ...rest } = overrides;
  return makeClubThreadShell({
    environmentId: envId,
    createdAt: "2026-04-10T10:00:00.000Z",
    updatedAt,
    startedAt: null,
    club: club ?? { kind: "task", agentId: "party" },
    latestVisibleMessage: latestText
      ? {
          id: `msg-${overrides.id}`,
          role: "assistant",
          text: latestText,
          createdAt: updatedAt,
        }
      : null,
    ...rest,
  });
}

function makeHubRoom(
  overrides: Partial<HubLocalRoomSummary> & { id: string; kind: HubLocalRoomSummary["kind"] },
): HubLocalRoomSummary {
  return makeHubRoomSummary({
    ownerUserId: "user-me",
    updatedAt: "2026-04-10T12:00:00.000Z",
    ...overrides,
  });
}

describe("matchComposerClubTaskItems", () => {
  it("returns only following personal and group tasks, excluding completed, later, self, and duplicates", () => {
    const parentGroup = makeHubRoom({
      id: "group-club",
      kind: "group",
      name: "Club Group",
      taskKey: "CLUB",
    });

    const followingLocal = makeLocalTask({
      id: "task-184",
      title: "Fix built-in file reader",
      taskNumber: 184,
      latestText: "Desktop uses right panel and mobile uses bottom sheet.",
      updatedAt: "2026-04-10T12:05:00.000Z",
      pullRequests: [
        {
          host: "github.com",
          repository: "axe-wu/club",
          number: 2960,
          url: "https://github.com/axe-wu/club/pull/2960",
          source: "created",
          linkedAt: "2026-04-10T12:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    });
    const completedLocal = makeLocalTask({
      id: "task-180",
      title: "Completed old task",
      taskNumber: 180,
      settledOverride: "settled",
    });
    const archivedLocal = makeLocalTask({
      id: "task-181",
      title: "Abandoned task",
      taskNumber: 181,
      archivedAt: "2026-04-10T11:00:00.000Z",
    });
    const laterUnstarted = makeLocalTask({
      id: "task-182",
      title: "Saved for later",
      taskNumber: 182,
      latestUserMessageAt: null,
    });
    const snoozedLocal = makeLocalTask({
      id: "task-183",
      title: "Snoozed task",
      taskNumber: 183,
      snoozedUntil: "2099-12-31T00:00:00.000Z",
    });
    const currentTask = makeLocalTask({
      id: "task-self",
      title: "Current open task",
      taskNumber: 190,
    });

    const followingGroupTask = makeHubRoom({
      id: "hub-task-16",
      kind: "task",
      parentRoomId: "group-club",
      name: "Unified outreach base",
      taskKey: "CLUB",
      groupTaskSeq: 16,
      taskStatus: "open",
      updatedAt: "2026-04-10T12:10:00.000Z",
      lastMessage: {
        text: "All cross-owner primitives merged.",
        senderName: "Party",
        createdAt: "2026-04-10T12:10:00.000Z",
      },
    });
    const doneGroupTask = makeHubRoom({
      id: "hub-task-15",
      kind: "task",
      parentRoomId: "group-club",
      name: "Finished group task",
      taskKey: "CLUB",
      groupTaskSeq: 15,
      taskStatus: "done",
    });

    const items = matchComposerClubTaskItems({
      localThreads: [
        followingLocal,
        completedLocal,
        archivedLocal,
        laterUnstarted,
        snoozedLocal,
        currentTask,
      ],
      hubRooms: [parentGroup, followingGroupTask, doneGroupTask],
      currentEnvironmentId: envId,
      currentUserId: "user-me",
      excludeThreadId: ThreadId.make("task-self"),
      query: "",
      now: "2026-04-10T12:00:00.000Z",
    });

    expect(items.map((item) => item.taskCode)).toEqual(["CLUB-16", "Task #184"]);

    const mobile = matchComposerClubTaskItems({
      localThreads: [],
      hubRooms: [parentGroup, followingGroupTask, doneGroupTask],
      currentEnvironmentId: null,
      currentUserId: "user-me",
      query: "16",
    });
    expect(mobile.map((item) => item.taskCode)).toEqual(["CLUB-16"]);

    const byNumber = matchComposerClubTaskItems({
      localThreads: [followingLocal],
      hubRooms: [parentGroup, followingGroupTask],
      currentEnvironmentId: envId,
      currentUserId: "user-me",
      query: "184",
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(byNumber.map((item) => item.taskCode)).toEqual(["Task #184"]);

    const byGroupCode = matchComposerClubTaskItems({
      localThreads: [followingLocal],
      hubRooms: [parentGroup, followingGroupTask],
      currentEnvironmentId: envId,
      currentUserId: "user-me",
      query: "club-16",
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(byGroupCode.map((item) => item.taskCode)).toEqual(["CLUB-16"]);

    const record = buildClubTaskContextRecord(byNumber[0]!);
    expect(record.clubTask).toEqual({
      taskKind: "dm",
      taskCode: "Task #184",
      summary: "Desktop uses right panel and mobile uses bottom sheet.",
      deliverables: [
        "axe-wu/club#2960 (https://github.com/axe-wu/club/pull/2960)",
      ],
    });

    const groupRecord = buildClubTaskContextRecord(byGroupCode[0]!);
    expect(groupRecord.threadId).toBe("hub:hub-task-16");
    expect(groupRecord.clubTask).toEqual({
      taskKind: "group",
      taskCode: "CLUB-16",
      roomId: "hub-task-16",
      summary: "All cross-owner primitives merged.",
    });
  });
});
