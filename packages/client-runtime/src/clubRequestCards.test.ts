import type { HubAgentApproval } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeHubApproval } from "./clubHubTestFixtures.ts";
import {
  CLUB_AGENT_DM_ACTIVE_OUTREACH_LIMIT,
  CLUB_AGENT_DM_PENDING_APPROVAL_LIMIT,
  describeClubHubApproval,
  formatClubConfirmSourceLabel,
  formatClubMemorySettledLabel,
  isClubMemoryRemoval,
  partitionRuntimeApprovalOptions,
  selectClubAgentDmApprovals,
  validateClubMemoryDecision,
} from "./clubRequestCards.ts";

function makeApproval(id: string, overrides: Partial<HubAgentApproval> = {}): HubAgentApproval {
  return makeHubApproval({
    id,
    roomId: "room-1",
    requestSeq: 10,
    createdAt: "2026-04-10T10:00:00.000Z",
    ...overrides,
  });
}

describe("clubRequestCards", () => {
  it("validates memory edits, tracks live removal state, and distinguishes saved removal from saved addition", () => {
    expect(isClubMemoryRemoval(undefined, "")).toBe(false);
    expect(isClubMemoryRemoval("old", "  ")).toBe(true);
    expect(isClubMemoryRemoval("old", "replacement")).toBe(false);

    expect(
      validateClubMemoryDecision({
        decision: "confirm",
        initialContent: "note",
        draft: "   ",
      }).ok,
    ).toBe(false);

    expect(
      validateClubMemoryDecision({
        decision: "confirm",
        oldContent: "old",
        initialContent: "old-next",
        draft: "   ",
      }),
    ).toEqual({ ok: true, editedContent: "" });

    expect(
      validateClubMemoryDecision({
        decision: "confirm",
        initialContent: "same",
        draft: "same",
      }),
    ).toEqual({ ok: true });

    const savedAdd = formatClubMemorySettledLabel({
      status: "saved",
      summary: "rule-a",
      scope: "room",
      isRemoval: false,
    });
    const savedRemoval = formatClubMemorySettledLabel({
      status: "saved",
      summary: "rule-a",
      scope: "room",
      isRemoval: true,
    });
    expect(savedRemoval).not.toBe(savedAdd);
    expect(savedRemoval).toContain("rule-a");
  });

  it("includes group @ collaboration approvals, enforces owner guard, sorts newest-first, and applies unified caps", () => {
    const items: HubAgentApproval[] = [
      makeApproval("grp-old", { createdAt: "2026-04-10T08:00:00.000Z" }),
      makeApproval("grp-new", { createdAt: "2026-04-10T12:00:00.000Z" }),
      makeApproval("other-owner", {
        ownerUserId: "u-someone-else",
        createdAt: "2026-04-10T13:00:00.000Z",
      }),
      makeApproval("rejected-history", {
        status: "rejected",
        createdAt: "2026-04-10T14:00:00.000Z",
      }),
      ...Array.from({ length: 8 }, (_, idx) =>
        makeApproval(`extra-${idx}`, {
          kind: idx % 2 === 0 ? "invite" : "direct_dm",
          createdAt: `2026-04-10T09:0${idx}:00.000Z`,
        }),
      ),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeApproval(`outreach-${idx}`, {
          status: "approved",
          createdAt: `2026-04-10T11:0${idx}:00.000Z`,
          outreach: {
            id: `o-${idx}`,
            mode: "outreach",
            maxTurns: 8,
            ttlMs: 3_600_000,
            sourceAgentId: "a-src",
            sourceAgentName: "Helper",
            openingText: "Hi",
          },
        }),
      ),
      makeApproval("revoked-outreach", {
        status: "approved",
        revokedAt: "2026-04-10T11:59:00.000Z",
        outreach: {
          id: "o-revoked",
          mode: "once",
          maxTurns: 1,
          ttlMs: 3_600_000,
          sourceAgentId: "a-src",
          sourceAgentName: "Helper",
          openingText: "Hi",
        },
      }),
    ];

    const selected = selectClubAgentDmApprovals(items, {
      agentId: "agent-1",
      currentUserId: "u-owner",
    });

    expect(selected.pending).toHaveLength(CLUB_AGENT_DM_PENDING_APPROVAL_LIMIT);
    expect(selected.pending[0]!.id).toBe("grp-new");
    expect(selected.pending.some((item) => item.id === "other-owner")).toBe(false);
    expect(selected.pending.some((item) => item.id === "rejected-history")).toBe(false);
    expect(selected.activeOutreach).toHaveLength(CLUB_AGENT_DM_ACTIVE_OUTREACH_LIMIT);
    expect(selected.activeOutreach[0]!.id).toBe("outreach-4");
    expect(selected.activeOutreach.some((item) => item.id === "revoked-outreach")).toBe(false);

    const groupView = describeClubHubApproval(makeApproval("grp-new"), undefined, {
      requesterName: "Alice",
      roomName: "Design Group",
      requestText: "@Bot check PR",
    });
    expect(groupView).toMatchObject({
      requesterLabel: "Alice",
      sourceLabel: "Design Group",
      bodyText: "@Bot check PR",
      canJumpToOriginal: true,
    });
    expect(groupView.actions.map((a) => [a.decision, a.scope])).toEqual([
      ["rejected", undefined],
      ["approved", "thread"],
      ["approved", "once"],
    ]);
  });

  it("partitions runtime approval actions and omits same-thread confirm attribution", () => {
    const partitioned = partitionRuntimeApprovalOptions(undefined);
    expect(partitioned.dismissOption?.decision).toBe("decline");
    expect(partitioned.acceptOption?.decision).toBe("accept");
    expect(partitioned.moreOptions.map((o) => o.decision)).toEqual(["cancel", "acceptForSession"]);

    expect(
      formatClubConfirmSourceLabel({
        threadId: "t-dm" as never,
        sourceThreadId: "t-dm" as never,
      }),
    ).toBeNull();
    const attribution = formatClubConfirmSourceLabel({
      threadId: "t-dm" as never,
      sourceThreadId: "t-task" as never,
      sourceTaskNumber: 42,
      sourceAgentName: "Kobe",
    });
    expect(attribution).toContain("#42");
    expect(attribution).toContain("Kobe");
  });
});
