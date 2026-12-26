import type { HubRoom, HubRoomMember } from "@t3tools/contracts";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";
import { describe, expect, it } from "vite-plus/test";

import {
  hasUnreadClubMention,
  rebaseHubDraftMentions,
  resolveComposerMentions,
} from "./clubHubMentions.ts";
import {
  buildClubHubRoomCursors,
  summarizeRoomMembers,
  withInheritedTaskMembers,
} from "./clubHubSync.ts";
import { makeHubRoom } from "./clubHubTestFixtures.ts";
import {
  canViewTaskAgentFullSession,
  isClubLocalTaskUnread,
  isInitiatedClubHubTaskCompletedUnread,
  resolveTaskAgentPresentation,
} from "./clubTaskPresentation.ts";

/** Property-based tests for Club client-runtime unread, badge, cursor, and mention invariants. */
describe("club client-runtime property-based invariants", () => {
  it("P2.1: hasUnreadClubMention ignores self/uncommitted/read msgs, clears at maxSeq, and is order-invariant", () => {
    const msgArb = arb.record({
      seq: arb.oneOf([null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const),
      senderKind: arb.oneOf(["user", "agent", "system"] as const),
      senderId: arb.oneOf(["u1", "u2", "u3", "a1"] as const),
      mentions: arb.array(
        arb.record({
          actorKind: arb.oneOf(["user", "agent"] as const),
          actorId: arb.oneOf(["u1", "u2", "a1"] as const),
        }),
        0,
        3,
      ),
    });

    forAll(
      arb.record({
        lastReadSeq: arb.int(0, 12),
        messages: arb.array(msgArb, 0, 20),
      }),
      ({ lastReadSeq, messages }) => {
        const result = hasUnreadClubMention("u1", lastReadSeq, messages);
        // Permutation invariance (reversed order must agree)
        expect(hasUnreadClubMention("u1", lastReadSeq, [...messages].reverse())).toBe(result);

        // Raising lastReadSeq to >= max committed seq MUST clear unread mention
        const maxSeq = messages.reduce(
          (acc, m) => (m.seq !== null && m.seq > acc ? m.seq : acc),
          0,
        );
        expect(hasUnreadClubMention("u1", maxSeq, messages)).toBe(false);

        // Self-sent user messages alone NEVER trigger unread mention
        const selfOnly = messages.filter((m) => m.senderKind === "user" && m.senderId === "u1");
        expect(hasUnreadClubMention("u1", 0, selfOnly)).toBe(false);

        // Uncommitted (seq === null) messages alone NEVER trigger unread mention
        const pendingOnly = messages.filter((m) => m.seq === null);
        expect(hasUnreadClubMention("u1", 0, pendingOnly)).toBe(false);

        // Monotonicity: raising lastReadSeq can never flip false -> true
        if (!result) {
          expect(hasUnreadClubMention("u1", lastReadSeq + 1, messages)).toBe(false);
        }
      },
      { seed: 201, numRuns: 300 },
    );
  });

  it("P2.2 (#2813): archived tasks never show unread; done non-requester tasks never show unread dot", () => {
    forAll(
      arb.record({
        unreadMessageCount: arb.int(0, 10),
        hasPendingApprovals: arb.bool(),
        pendingSubagentRequest: arb.oneOf([null, "approval", "user_input"] as const),
        archived: arb.bool(),
        settled: arb.bool(),
        taskStatus: arb.oneOf(["open", "done", "closed"] as const),
        hubOwnerUserId: arb.oneOf(["u1", "u2"] as const),
        hubUnreadCount: arb.int(0, 10),
        viewerUserId: arb.oneOf(["u1", "u2", null] as const),
      }),
      (s) => {
        const archivedAt = s.archived ? ("2026-12-01T00:00:00.000Z" as never) : null;
        const unread = isClubLocalTaskUnread(
          {
            unreadMessageCount: s.unreadMessageCount,
            hasPendingApprovals: s.hasPendingApprovals,
            pendingSubagentRequest: s.pendingSubagentRequest,
            settledOverride: s.settled ? "settled" : null,
            archivedAt,
          },
          [],
          {
            hubRoom: {
              unreadCount: s.hubUnreadCount,
              taskStatus: s.taskStatus,
              ownerUserId: s.hubOwnerUserId,
            },
            currentUserId: s.viewerUserId,
          },
        );

        // Archived tasks are ALWAYS unread=false
        if (s.archived) {
          expect(unread).toBe(false);
          return;
        }
        // Abandoned ("closed") hub tasks NEVER qualify as completed-unread
        if (s.taskStatus === "closed") {
          expect(
            isInitiatedClubHubTaskCompletedUnread(
              {
                unreadCount: s.hubUnreadCount,
                taskStatus: "closed",
                ownerUserId: s.hubOwnerUserId,
              },
              s.viewerUserId,
            ),
          ).toBe(false);
        }
        // Settled tasks ONLY show unread when viewer is requester of a `done` hub task with unreadCount > 0
        if (s.settled) {
          const expected =
            s.viewerUserId !== null &&
            s.hubOwnerUserId === s.viewerUserId &&
            s.taskStatus === "done" &&
            s.hubUnreadCount > 0;
          expect(unread).toBe(expected);
        }
      },
      { seed: 202, numRuns: 300 },
    );
  });

  it("P2.3 (#2757): exhaustively verifies owner/primary/collaborator visibility across all combinations", () => {
    for (const primaryAgentId of ["a1", "a2", null] as const) {
      for (const agentId of ["a1", "a2", "a3"] as const) {
        for (const agentOwnerUserId of ["u1", "u2", null] as const) {
          for (const viewerUserId of ["u1", "u2", null] as const) {
            const fullSession = canViewTaskAgentFullSession({ agentOwnerUserId, viewerUserId });
            const expectedFull = viewerUserId !== null && agentOwnerUserId === viewerUserId;
            expect(fullSession).toBe(expectedFull);

            const pres = resolveTaskAgentPresentation({
              primaryAgentId,
              agentId,
              agentOwnerUserId,
              viewerUserId,
            });
            const expectedPres =
              primaryAgentId !== null && agentId === primaryAgentId && expectedFull
                ? "primary-full"
                : "bubble-result";
            expect(pres).toBe(expectedPres);
          }
        }
      }
    }
  });

  it("P2.4: buildClubHubRoomCursors partitions all rooms into cursors vs omitted, never omitting open or unread tasks", () => {
    const roomArb = arb.record({
      kind: arb.oneOf(["group", "task", "dm_human", "dm_agent"] as const),
      taskStatus: arb.oneOf(["open", "done", "closed", null] as const),
      lastSeq: arb.int(0, 50),
      localTip: arb.int(0, 50),
    });

    forAll(
      arb.array(roomArb, 0, 25),
      (specs) => {
        const tips = new Map<string, number>();
        const rooms: HubRoom[] = specs.map((spec, idx) => {
          const id = `r-${idx}`;
          tips.set(id, spec.localTip);
          return makeHubRoom({
            id,
            kind: spec.kind,
            name: `Room ${idx}`,
            parentRoomId: spec.kind === "task" ? "grp-parent" : null,
            sourceSeq: null,
            ownerUserId: "u1",
            assigneeAgentId: spec.kind === "task" ? "a1" : null,
            taskNumber: spec.kind === "task" ? idx + 1 : null,
            taskStatus: spec.kind === "task" ? (spec.taskStatus ?? "open") : null,
            lastSeq: spec.lastSeq,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          });
        });

        const { cursors, omitted } = buildClubHubRoomCursors(rooms, (r) => tips.get(r.id) ?? 0);
        for (const room of rooms) {
          const inCursors = Object.prototype.hasOwnProperty.call(cursors, room.id);
          const inOmitted = omitted.has(room.id);
          // Strict disjoint partition
          expect(inCursors !== inOmitted).toBe(true);
          // Open tasks, non-tasks, and unread tasks MUST NEVER be omitted
          const tip = tips.get(room.id) ?? 0;
          if (room.kind !== "task" || room.taskStatus === "open" || tip < room.lastSeq) {
            expect(inOmitted).toBe(false);
            expect(cursors[room.id]).toBe(tip > 0 ? tip : null);
          } else {
            expect(inOmitted).toBe(true);
          }
        }
      },
      { seed: 204, numRuns: 250 },
    );
  });

  it("P2.5: withInheritedTaskMembers & summarizeRoomMembers never duplicate actors and preserve member count", () => {
    const actorIds = ["u1", "u2", "u3", "u4", "u5", "a1", "a2"] as const;
    const memberArb = arb.record({
      actorKind: arb.oneOf(["user", "agent"] as const),
      actorId: arb.oneOf(actorIds),
    });

    forAll(
      arb.record({
        ownSpecs: arb.array(memberArb, 0, 8),
        parentSpecs: arb.array(memberArb, 0, 8),
        previewLimit: arb.int(1, 9),
      }),
      ({ ownSpecs, parentSpecs, previewLimit }) => {
        const dedupe = (
          roomId: string,
          specs: ReadonlyArray<{ readonly actorKind: "user" | "agent"; readonly actorId: string }>,
        ): HubRoomMember[] => {
          const seen = new Set<string>();
          const out: HubRoomMember[] = [];
          for (const s of specs) {
            const k = `${s.actorKind}:${s.actorId}`;
            if (seen.has(k)) continue;
            seen.add(k);
            out.push({
              roomId,
              actorKind: s.actorKind,
              actorId: s.actorId,
              lastReadSeq: 0,
              joinedAt: "2026-12-01T00:00:00.000Z",
            });
          }
          return out;
        };

        const own = dedupe("task-1", ownSpecs);
        const parent = dedupe("grp-1", parentSpecs);
        const room = makeHubRoom({
          id: "task-1",
          kind: "task",
          name: "Task",
          parentRoomId: "grp-1",
          sourceSeq: null,
          ownerUserId: "u1",
          assigneeAgentId: "a1",
          taskNumber: 1,
          taskStatus: "open",
          lastSeq: 1,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        });

        const merged = withInheritedTaskMembers(room, own, parent);
        const keys = merged.map((m) => `${m.actorKind}:${m.actorId}`);
        // No duplicates
        expect(new Set(keys).size).toBe(keys.length);
        // Parent agents are NOT inherited into tasks, only parent users
        for (const m of merged) {
          if (m.actorKind === "agent") {
            expect(own.some((o) => o.actorKind === "agent" && o.actorId === m.actorId)).toBe(true);
          }
        }
        // summarizeRoomMembers count matches merged length & preview respects previewLimit
        const summary = summarizeRoomMembers(room, own, parent, previewLimit);
        expect(summary.count).toBe(merged.length);
        expect(summary.preview.length).toBeLessThanOrEqual(previewLimit);
      },
      { seed: 205, numRuns: 250 },
    );
  });

  it("P2.6 (#2740): rebaseHubDraftMentions shifts selected mention offsets accurately on prefix insertion", () => {
    const candidates = [
      { actorKind: "agent" as const, actorId: "a1", name: "Ann" },
      { actorKind: "agent" as const, actorId: "a2", name: "Ann" },
      { actorKind: "user" as const, actorId: "u1", name: "小王" },
    ];
    forAll(
      arb.record({
        prefix: arb.string("abc你好123 ", 1, 10),
        suffix: arb.string("处理下ok ", 0, 8),
        pickFirst: arb.bool(),
      }),
      ({ prefix, suffix, pickFirst }) => {
        const chosen = pickFirst ? candidates[0]! : candidates[1]!;
        const initialText = `@Ann ${suffix}`;
        const selected = [{ ...chosen, start: 0 }];
        const spacedPrefix = `${prefix} `;
        const nextText = `${spacedPrefix}${initialText}`;
        const rebased = rebaseHubDraftMentions(initialText, nextText, selected);
        expect(rebased).toHaveLength(1);
        expect(rebased[0]!.start).toBe(spacedPrefix.length);
        const resolved = resolveComposerMentions(nextText, candidates, rebased);
        expect(resolved).toEqual([{ actorKind: chosen.actorKind, actorId: chosen.actorId }]);
      },
      { seed: 206, numRuns: 200 },
    );
  });
});
