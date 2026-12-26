import type { HubRoomDirectoryMember, HubRoomWithMembers, HubUser } from "@t3tools/contracts";
import { normalizeClubTargetText, scoreClubCandidate } from "@t3tools/shared/clubPinyin";
import {
  formatClubHubTaskCode,
  formatClubTaskDisplayCode,
  normalizeClubGroupTaskKey,
  parseClubTaskCodeQuery,
} from "@t3tools/shared/clubTaskCode";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveGroupMentionTarget,
  resolveJoinedGroupTarget,
  resolvePersonDirectMessageTarget,
} from "./ClubTargetResolver.ts";
import { scoreClubTaskCodeMatch, type ClubQueryTaskItem } from "./ClubTaskQuery.ts";

/** Property-based tests for task code round-trips, disambiguation, and anti-ambiguity target lookup. */
describe("Club task query & target resolver property-based invariants", () => {
  it("P3.1: format <-> parse round-trip holds for all valid DM and group task codes", () => {
    const keyAlpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    forAll(
      arb.record({
        taskKey: arb.string(keyAlpha, 2, 6),
        seq: arb.int(1, 99_999),
      }),
      ({ taskKey, seq }) => {
        // Personal display code (任务 #N), bare #N & explicit MY-N round-trip
        const dmCode = formatClubTaskDisplayCode("local", seq)!;
        expect(dmCode).toBe(`任务 #${seq}`);
        expect(parseClubTaskCodeQuery(dmCode)).toEqual({ kind: "dm", taskNumber: seq });
        expect(parseClubTaskCodeQuery(`#${seq}`)).toEqual({
          kind: "ambiguous_number",
          taskNumber: seq,
        });
        // Group display code (群任务 #N) resolves to the Hub taskNumber
        expect(parseClubTaskCodeQuery(formatClubTaskDisplayCode("group", seq)!)).toEqual({
          kind: "hub_legacy",
          taskNumber: seq,
        });
        expect(parseClubTaskCodeQuery(`MY-${seq}`)).toEqual({ kind: "dm", taskNumber: seq });

        // Group key code round-trip (KEY-N) for all non-reserved keys (excludes MY / LEASE)
        if (normalizeClubGroupTaskKey(taskKey) !== null) {
          const groupCode = formatClubHubTaskCode({
            taskKey,
            groupTaskSeq: seq,
            taskNumber: seq + 100,
          });
          expect(groupCode).toBe(`${taskKey}-${seq}`);
          const parsedGroup = parseClubTaskCodeQuery(groupCode!);
          expect(parsedGroup).toEqual({ kind: "group_key", taskKey, groupTaskSeq: seq });
        }

        // Legacy hub task code round-trip (群#N)
        const legacyCode = formatClubHubTaskCode({ taskNumber: seq });
        expect(legacyCode).toBe(`群#${seq}`);
        const parsedLegacy = parseClubTaskCodeQuery(legacyCode!);
        expect(parsedLegacy).toEqual({ kind: "hub_legacy", taskNumber: seq });
      },
      { seed: 301, numRuns: 300 },
    );
  });

  it("P3.2: scoreClubTaskCodeMatch enforces strict kind isolation and current-key > previous-key precedence", () => {
    const makeTask = (overrides: Partial<ClubQueryTaskItem>): ClubQueryTaskItem => ({
      kind: "group",
      title: "Task",
      status: "idle",
      segment: "following",
      settled: false,
      archived: false,
      tags: [],
      canFollowUp: true,
      canJoin: false,
      updatedAt: "2026-12-01T00:00:00.000Z",
      updatedAtMs: 1_764_547_200_000,
      searchText: "Task",
      ...overrides,
    });

    forAll(
      arb.record({
        seq: arb.int(1, 5000),
        currentKey: arb.oneOf(["CLUB", "DEV", "OPS", "QA"] as const),
        oldKey: arb.oneOf(["OLD", "LEGACY", "V1"] as const),
      }),
      ({ seq, currentKey, oldKey }) => {
        const dmTask = makeTask({ kind: "dm", taskNumber: seq });
        const groupCurrent = makeTask({
          kind: "group",
          taskKey: currentKey,
          groupTaskSeq: seq,
          taskNumber: seq,
        });
        const groupRenamed = makeTask({
          kind: "group",
          taskKey: "OTHER",
          previousTaskKeys: [oldKey],
          groupTaskSeq: seq,
          taskNumber: seq + 1,
        });

        // DM query never matches group tasks
        const dmParsed = parseClubTaskCodeQuery(`MY-${seq}`)!;
        expect(scoreClubTaskCodeMatch(dmTask, dmParsed)).toBe(100);
        expect(scoreClubTaskCodeMatch(groupCurrent, dmParsed)).toBe(0);

        // Group key query never matches DM tasks; current key strictly beats previous key
        const groupParsed = parseClubTaskCodeQuery(`${currentKey}-${seq}`)!;
        const oldParsed = parseClubTaskCodeQuery(`${oldKey}-${seq}`)!;
        expect(scoreClubTaskCodeMatch(dmTask, groupParsed)).toBe(0);
        expect(scoreClubTaskCodeMatch(groupCurrent, groupParsed)).toBe(100);
        expect(scoreClubTaskCodeMatch(groupRenamed, oldParsed)).toBe(90);
        expect(scoreClubTaskCodeMatch(groupCurrent, groupParsed)).toBeGreaterThan(
          scoreClubTaskCodeMatch(groupRenamed, oldParsed),
        );

        // Bare #N ranks DM (100) > group taskNumber (95) > group groupTaskSeq (85), never masking either
        const bareParsed = parseClubTaskCodeQuery(`#${seq}`)!;
        const groupSeqOnly = makeTask({
          kind: "group",
          taskKey: currentKey,
          groupTaskSeq: seq,
          taskNumber: seq + 999,
        });
        expect(scoreClubTaskCodeMatch(dmTask, bareParsed)).toBe(100);
        expect(scoreClubTaskCodeMatch(groupCurrent, bareParsed)).toBe(95);
        expect(scoreClubTaskCodeMatch(groupSeqOnly, bareParsed)).toBe(85);
      },
      { seed: 302, numRuns: 250 },
    );
  });

  it("P3.3: target resolvers NEVER silently pick one candidate when >= 2 share the exact normalized name", () => {
    const names = ["研发群", "产品组", "Alice", "Bob", "测试", "项目A"] as const;
    forAll(
      arb.record({
        name: arb.oneOf(names),
        copies: arb.int(2, 5),
        padSpaces: arb.bool(),
      }),
      ({ name, copies, padSpaces }) => {
        const query = padSpaces ? `  ${name.toUpperCase()}  ` : name;

        // 1. Groups
        const rooms: HubRoomWithMembers[] = Array.from({ length: copies }, (_, i) => ({
          id: `grp-${i}`,
          kind: "group",
          visibility: "private",
          name,
          description: null,
          parentRoomId: null,
          sourceSeq: null,
          ownerUserId: "u1",
          assigneeAgentId: null,
          taskNumber: null,
          taskStatus: null,
          lastSeq: 1,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        }));
        const groupRes = resolveJoinedGroupTarget(query, rooms);
        expect(groupRes.ok).toBe(false);
        if (!groupRes.ok) expect(groupRes.reason).toBe("group_ambiguous");

        // 2. Group @mentions
        const members: HubRoomDirectoryMember[] = Array.from({ length: copies }, (_, i) => ({
          roomId: "grp-0",
          actorKind: "user",
          actorId: `u-${i}`,
          lastReadSeq: 0,
          joinedAt: "2026-12-01T00:00:00.000Z",
          actor: {
            id: `u-${i}`,
            memberId: `M${i}`,
            name,
            account: `acc_${i}`,
            avatarUrl: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        }));
        const mentionRes = resolveGroupMentionTarget(`@${query}`, members);
        expect(mentionRes.ok).toBe(false);
        if (!mentionRes.ok) expect(mentionRes.reason).toBe("mention_ambiguous");

        // 3. Direct message person lookup
        const users: HubUser[] = members.map((m) => m.actor as HubUser);
        const personRes = resolvePersonDirectMessageTarget(query, users, []);
        expect(personRes.ok).toBe(false);
        if (!personRes.ok) expect(personRes.reason).toBe("person_ambiguous");
      },
      { seed: 303, numRuns: 200 },
    );
  });

  it("P3.4: normalizeClubTargetText is idempotent & scoreClubCandidate gives exact matches top band", () => {
    const alphabet = "abcABC123 研发产品群组　\t";
    forAll(
      arb.string(alphabet, 1, 20),
      (raw) => {
        const once = normalizeClubTargetText(raw);
        const twice = normalizeClubTargetText(once);
        expect(twice).toBe(once);
        expect(once).not.toMatch(/\s/u);
        if (once.length > 0) {
          const scored = scoreClubCandidate(raw, raw);
          expect(scored).not.toBeNull();
          expect(scored!.matchReason).toBe("substring");
          expect(scored!.score).toBe(900);
        }
      },
      { seed: 304, numRuns: 300 },
    );
  });
});
