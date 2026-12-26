import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyZoomSlotWheel,
  createZoomSlotPhysics,
  filterZoomSelectableProjects,
  isZoomAllowedHubRoom,
  matchesZoomTaskScope,
  matchesZoomTaskView,
  resolveZoomProject,
  shouldAllowThreadNotificationInZoom,
  shouldPreserveZoomSelection,
  stepZoomSlotFrame,
  ZOOM_SLOT_SETTLE_DEBOUNCE_MS,
} from "./clubZoomMode.logic";

const envLocal = "env:local" as EnvironmentId;
const projA = "proj:club" as ProjectId;
const projB = "proj:buzz-app" as ProjectId;
const projScratch = "proj:scratch" as ProjectId;

const allowNotification = (
  overrides: Partial<Parameters<typeof shouldAllowThreadNotificationInZoom>[0]>,
) =>
  shouldAllowThreadNotificationInZoom({
    zoomEnabled: true,
    zoomEnvironmentId: envLocal,
    zoomProjectId: projA,
    environmentId: envLocal,
    threadId: "thread:default" as ThreadId,
    projectId: projA,
    ...overrides,
  });

describe("clubZoomMode.logic", () => {
  it("allows only private Hub groups containing solely self and own agents in Zoom mode", () => {
    const baseRoom = {
      kind: "group" as const,
      visibility: "private" as const,
      memberCount: 3,
      memberAgentOwnerUserIds: ["u-me"],
      members: [
        { actorKind: "user" as const, actorId: "u-me", name: "Me", avatarUrl: null },
        { actorKind: "agent" as const, actorId: "a-1", name: "Kobe", avatarUrl: null },
        { actorKind: "agent" as const, actorId: "a-2", name: "A酱", avatarUrl: null },
      ],
    };

    expect(isZoomAllowedHubRoom(baseRoom, "u-me")).toBe(true);
    expect(isZoomAllowedHubRoom(baseRoom, null)).toBe(false);
    expect(isZoomAllowedHubRoom({ ...baseRoom, visibility: "public" }, "u-me")).toBe(false);
    expect(isZoomAllowedHubRoom({ ...baseRoom, kind: "task" }, "u-me")).toBe(false);
    expect(isZoomAllowedHubRoom({ ...baseRoom, kind: "dm_human" }, "u-me")).toBe(false);
    // Any colleague user rejects Zoom visibility.
    expect(
      isZoomAllowedHubRoom(
        {
          ...baseRoom,
          members: [
            ...baseRoom.members,
            { actorKind: "user" as const, actorId: "u-other", name: "Peer", avatarUrl: null },
          ],
        },
        "u-me",
      ),
    ).toBe(false);
    // Any non-owned agent rejects Zoom visibility.
    expect(
      isZoomAllowedHubRoom({ ...baseRoom, memberAgentOwnerUserIds: ["u-me", "u-other"] }, "u-me"),
    ).toBe(false);
    // Missing owner metadata fails closed when agents exist.
    const { memberAgentOwnerUserIds: _omitted, ...withoutOwners } = baseRoom;
    expect(isZoomAllowedHubRoom(withoutOwners, "u-me")).toBe(false);
  });

  it("keeps archived personal tasks and their own participants and subagents open", () => {
    const project = { environmentId: envLocal, id: projA };
    const owner = {
      environmentId: envLocal,
      id: "task" as ThreadId,
      projectId: projA,
      deletedAt: null,
      archivedAt: "2026-12-01",
      club: { kind: "task" as const },
    };
    expect(matchesZoomTaskView(owner, project, null)).toBe(true);
    for (const child of [
      {
        ...owner,
        id: "peer" as ThreadId,
        club: { kind: "participant" as const, sourceThreadId: owner.id, agentId: "a" },
      },
      {
        ...owner,
        id: "child" as ThreadId,
        club: undefined,
        lineage: { relationshipToParent: "subagent", rootThreadId: owner.id },
      },
    ]) {
      expect(matchesZoomTaskView(child, project, owner)).toBe(true);
      expect(
        matchesZoomTaskView(child, project, { ...owner, club: { kind: "task", hubRoomId: "hub" } }),
      ).toBe(false);
      expect(matchesZoomTaskView(child, project, null)).toBe(false);
      expect(matchesZoomTaskView({ ...child, projectId: projB }, project, owner)).toBe(false);
    }
  });
  it("uses a local fallback without persisting over an offline machine and resolves legacy IDs", () => {
    const remote = "remote" as EnvironmentId;
    const saved = { environmentId: remote, projectId: projB };
    const local = { environmentId: envLocal, id: projA };
    const configs = new Map([
      [envLocal, {}],
      [remote, {}],
    ]);
    expect(resolveZoomProject([local], saved)).toBe(local);
    expect(shouldPreserveZoomSelection(remote, true, [envLocal], configs)).toBe(true);
    expect(shouldPreserveZoomSelection(remote, true, [remote], new Map())).toBe(true);
    expect(shouldPreserveZoomSelection(remote, true, [remote], configs)).toBe(false);
    expect(shouldPreserveZoomSelection(remote, false, [], configs)).toBe(false);
    const target = { id: projB, environmentId: remote };
    expect(resolveZoomProject([local, target], { ...saved, environmentId: null })).toBe(target);
  });
  it("shows a multi-repository task under both projects only on its own machine", () => {
    const task = {
      id: "task" as ThreadId,
      environmentId: envLocal,
      projectId: projA,
      club: { kind: "task" as const, relatedProjectIds: [projB] },
      deletedAt: null,
    };
    expect(matchesZoomTaskScope(task, { id: projA, environmentId: envLocal })).toBe(true);
    expect(matchesZoomTaskScope(task, { id: projB, environmentId: envLocal })).toBe(true);
    expect(matchesZoomTaskScope(task, { id: projB, environmentId: "other" as EnvironmentId })).toBe(
      false,
    );
    expect(
      shouldAllowThreadNotificationInZoom({
        ...task,
        threadId: task.id,
        zoomEnabled: true,
        zoomProjectId: projB,
        zoomEnvironmentId: envLocal,
      }),
    ).toBe(true);
  });
  it("isolates duplicate project IDs and rejects Hub participants", () => {
    const remote = "remote" as EnvironmentId;
    const local = { id: projA, environmentId: envLocal };
    expect(
      resolveZoomProject([local, { ...local, environmentId: remote }], {
        projectId: projA,
        environmentId: remote,
      })?.environmentId,
    ).toBe(remote);
    const parent = {
      id: "task" as ThreadId,
      environmentId: remote,
      projectId: projA,
      deletedAt: null,
      club: { kind: "task" as const, hubRoomId: "room" },
    };
    expect(matchesZoomTaskScope({ ...parent, club: { kind: "task" } }, local)).toBe(false);
    const input = {
      zoomEnvironmentId: remote,
      environmentId: remote,
      threadId: "peer" as ThreadId,
      club: { kind: "participant" as const, agentId: "a", sourceThreadId: parent.id },
    };
    expect(allowNotification({ ...input, parent })).toBe(false);
    expect(allowNotification({ ...input, parent: { ...parent, club: { kind: "task" } } })).toBe(
      true,
    );
    const localGroupParent = {
      id: "club-local-group:1" as ThreadId,
      environmentId: envLocal,
      projectId: projB,
      deletedAt: null,
      club: { kind: "group" as const, agentId: "kobe", memberAgentIds: ["kobe", "achan"] },
    };
    expect(
      allowNotification({
        threadId: localGroupParent.id,
        projectId: projB,
        club: localGroupParent.club,
      }),
    ).toBe(true);
    // Merged local groups (already linked to Hub) are muted in Zoom to avoid duplicate alerts.
    const mergedLocalGroup = {
      ...localGroupParent,
      club: { ...localGroupParent.club, hubRoomId: "hub-room-1" },
    };
    expect(
      allowNotification({
        threadId: mergedLocalGroup.id,
        projectId: projB,
        club: mergedLocalGroup.club,
      }),
    ).toBe(false);
    const groupPeer = {
      threadId: "peer-group" as ThreadId,
      projectId: projB,
      club: {
        kind: "participant" as const,
        agentId: "achan",
        sourceThreadId: localGroupParent.id,
      },
    };
    expect(allowNotification({ ...groupPeer, parent: mergedLocalGroup })).toBe(false);
    expect(allowNotification({ ...groupPeer, parent: localGroupParent })).toBe(true);
  });

  describe("project selection & task scoping", () => {
    it("excludes scratch workspace and resolves valid active project", () => {
      const projects = [
        { environmentId: envLocal, id: projScratch, workspaceRoot: "/Users/dev/.club/scratch" },
        { environmentId: envLocal, id: projA, workspaceRoot: "/Users/dev/cod/club" },
        { environmentId: envLocal, id: projB, workspaceRoot: "/Users/dev/cod/buzz-app" },
      ];
      const scratchMap = new Map([[envLocal, "/Users/dev/.club/scratch"]]);
      const selectable = filterZoomSelectableProjects(projects, scratchMap);

      expect(selectable.map((p) => p.id)).toEqual([projA, projB]);
      expect(
        resolveZoomProject(selectable, { environmentId: envLocal, projectId: projB })?.id,
      ).toBe(projB);
      expect(
        resolveZoomProject(selectable, { environmentId: envLocal, projectId: projScratch })?.id,
      ).toBe(projA);
      expect(resolveZoomProject([], { environmentId: envLocal, projectId: projA })).toBeNull();
    });

    it("scopes Zoom tasks strictly to local non-Hub personal tasks of the selected project", () => {
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "task:1" as ThreadId,
            projectId: projA,
            deletedAt: null,
            club: { kind: "task", agentId: "a", sourceThreadId: "dm:a" as ThreadId },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(true);

      // Different project -> excluded
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "task:2" as ThreadId,
            projectId: projB,
            deletedAt: null,
            club: { kind: "task", agentId: "a", sourceThreadId: "dm:a" as ThreadId },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(false);

      // Hub group task (via hubRoomId or club-hub: prefix) -> excluded
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "task:3" as ThreadId,
            projectId: projA,
            deletedAt: null,
            club: { kind: "task", agentId: "a", hubRoomId: "room-1" },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(false);
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "club-hub:room-1:a" as ThreadId,
            projectId: projA,
            deletedAt: null,
            club: { kind: "task", agentId: "a" },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(false);

      // DM / room / deleted -> excluded
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "dm:a" as ThreadId,
            projectId: projA,
            deletedAt: null,
            club: { kind: "dm", agentId: "a" },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(false);
      expect(
        matchesZoomTaskScope(
          {
            environmentId: envLocal,
            id: "task:4" as ThreadId,
            projectId: projA,
            deletedAt: "2026-01-01T00:00:00Z",
            club: { kind: "task", agentId: "a" },
          },
          { environmentId: envLocal, id: projA },
        ),
      ).toBe(false);
    });
  });

  describe("Zoom notification gating", () => {
    it("allows everything when Zoom is off, and isolates to own DM + active Zoom project when on", () => {
      const dm = { kind: "dm", agentId: "a" } as const;
      const personalTask = {
        kind: "task",
        agentId: "a",
        sourceThreadId: "dm:a" as ThreadId,
      } as const;
      const hubTask = { kind: "task", agentId: "a", hubRoomId: "room-1" } as const;
      const outreachTask = {
        kind: "task",
        agentId: "a",
        outreach: { id: "o1", targetUserId: "u2", targetName: "Colleague" },
      } as const;
      const hubRoom = { kind: "room", agentId: "a", hubRoomId: "room-2" } as const;

      // Non-Zoom allows all
      expect(
        allowNotification({
          zoomEnabled: false,
          threadId: "club-hub:room-2:a" as ThreadId,
          projectId: projB,
          club: hubRoom,
          status: "request",
        }),
      ).toBe(true);

      // Zoom ON: own DM is allowed regardless of DM default project
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "dm:a" as ThreadId,
          club: dm,
          status: "ready",
        }),
      ).toBe(true);

      // Zoom ON: active project personal task allowed; other project task blocked
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "task:b" as ThreadId,
          projectId: projB,
          club: personalTask,
          status: "ready",
        }),
      ).toBe(true);
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "task:a" as ThreadId,
          club: personalTask,
          status: "ready",
        }),
      ).toBe(false);

      // Zoom ON: Hub rooms, Hub tasks, outreach tasks, and guest requests are silenced
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "task:hub" as ThreadId,
          projectId: projB,
          club: hubTask,
          status: "approval",
        }),
      ).toBe(false);
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "task:outreach" as ThreadId,
          projectId: projB,
          club: outreachTask,
          status: "ready",
        }),
      ).toBe(false);
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "club-hub:room-2:a" as ThreadId,
          projectId: projB,
          club: hubRoom,
          status: "approval",
        }),
      ).toBe(false);
      expect(
        allowNotification({
          zoomProjectId: projB,
          threadId: "dm:a" as ThreadId,
          projectId: projB,
          club: dm,
          status: "request",
        }),
      ).toBe(false);
    });
  });

  it("commits wrapped index, advances on a single light notch, and ignores late pixel tails", () => {
    const tailState = { ...createZoomSlotPhysics(3, 1), lastWheelAt: 100 };
    expect(applyZoomSlotWheel(tailState, 2, 0, 350)).toBe(tailState);

    let wrapped = createZoomSlotPhysics(4, 0);
    let now = 1000;
    for (let tick = 0; tick < 5; tick++) {
      wrapped = applyZoomSlotWheel(wrapped, 34, 0, now);
      const mid = stepZoomSlotFrame(wrapped, now + 16);
      expect(mid.committedIndex).toBeNull();
      wrapped = mid.state;
      now += 40;
    }
    expect(
      stepZoomSlotFrame(wrapped, wrapped.lastWheelAt + ZOOM_SLOT_SETTLE_DEBOUNCE_MS + 1)
        .committedIndex,
    ).toBe(1);

    const notch = applyZoomSlotWheel(createZoomSlotPhysics(4, 0), 12, 0, 1000);
    expect(stepZoomSlotFrame(notch, 1000 + ZOOM_SLOT_SETTLE_DEBOUNCE_MS + 5).committedIndex).toBe(
      1,
    );
  });
});
