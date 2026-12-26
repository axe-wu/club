import { describe, expect, it } from "vite-plus/test";

import {
  computeUnreadJumpPills,
  markVisibleUnreadTargetsSeen,
  measureRectViewportPosition,
  resolveOrderRangeTargetPositions,
  resolveSliceOrderRange,
  resolveVirtualizedTargetPositions,
  unreadJumpPillsEqual,
  type UnreadJumpTarget,
  type UnreadJumpViewportPosition,
} from "./unreadJump.ts";

describe("unreadJump", () => {
  it("orders approval pills before mention pills, hides visible/seen items, flips direction, and drops revoked targets", () => {
    const targets: UnreadJumpTarget[] = [
      { id: "m-20", kind: "mention", order: 20 },
      { id: "m-10", kind: "mention", order: 10 },
      { id: "a-15", kind: "approval", order: 15 },
      { id: "m-30", kind: "mention", order: 30 },
    ];
    const positions = new Map<string, UnreadJumpViewportPosition>([
      ["m-10", "above"],
      ["a-15", "above"],
      ["m-20", "above"],
      ["m-30", "below"],
    ]);

    expect(computeUnreadJumpPills(targets, new Set(), positions)).toEqual([
      { kind: "approval", count: 1, nextId: "a-15", direction: "up" },
      { kind: "mention", count: 3, nextId: "m-10", direction: "up" },
    ]);

    const filteredPositions = new Map<string, UnreadJumpViewportPosition>([
      ["m-10", "above"],
      ["m-20", "visible"],
      ["m-30", "below"],
    ]);
    expect(
      computeUnreadJumpPills(
        [
          { id: "m-10", kind: "mention", order: 10 },
          { id: "m-20", kind: "mention", order: 20 },
          { id: "m-30", kind: "mention", order: 30 },
        ],
        new Set(["m-10"]),
        filteredPositions,
      ),
    ).toEqual([{ kind: "mention", count: 1, nextId: "m-30", direction: "down" }]);

    // Drops a revoked target pill while preserving remaining offscreen reminders
    const range = { minOrder: 20, maxOrder: 30 };
    const both: UnreadJumpTarget[] = [
      { id: "approval:2", kind: "approval", order: 2 },
      { id: "mention:5", kind: "mention", order: 5 },
    ];
    const initialPills = computeUnreadJumpPills(
      both,
      new Set(),
      resolveOrderRangeTargetPositions(both, range),
    );
    expect(initialPills.map((p) => p.kind)).toEqual(["approval", "mention"]);

    const afterRevoke: UnreadJumpTarget[] = [{ id: "mention:5", kind: "mention", order: 5 }];
    const nextPills = computeUnreadJumpPills(
      afterRevoke,
      new Set(),
      resolveOrderRangeTargetPositions(afterRevoke, range),
    );
    expect(nextPills).toEqual([
      { kind: "mention", count: 1, nextId: "mention:5", direction: "up" },
    ]);
    expect(unreadJumpPillsEqual(initialPills, nextPills)).toBe(false);
  });

  it("marks all visible unread targets seen in one batch and preserves reference when unchanged", () => {
    const targets: UnreadJumpTarget[] = [
      { id: "m-1", kind: "mention", order: 1 },
      { id: "m-2", kind: "mention", order: 2 },
      { id: "m-3", kind: "mention", order: 3 },
    ];
    const positions = new Map<string, UnreadJumpViewportPosition>([
      ["m-1", "visible"],
      ["m-2", "visible"],
      ["m-3", "below"],
    ]);

    const updated = markVisibleUnreadTargetsSeen(targets, new Set(), positions);
    expect([...updated]).toEqual(["m-1", "m-2"]);
    expect(markVisibleUnreadTargetsSeen(targets, updated, positions)).toBe(updated);
  });

  it("resolves unmounted virtualized targets and measures element viewport position", () => {
    const targets: UnreadJumpTarget[] = [
      { id: "a-5", kind: "approval", order: 5 },
      { id: "m-12", kind: "mention", order: 12 },
      { id: "m-30", kind: "mention", order: 30 },
    ];
    const mounted = new Map<string, UnreadJumpViewportPosition>([["m-12", "visible"]]);
    const resolved = resolveVirtualizedTargetPositions(targets, mounted, {
      minOrder: 10,
      maxOrder: 20,
    });
    expect(resolved.get("a-5")).toBe("above");
    expect(resolved.get("m-12")).toBe("visible");
    expect(resolved.get("m-30")).toBe("below");

    const viewport = { top: 100, bottom: 500 };
    expect(measureRectViewportPosition(viewport, { top: 20, bottom: 90 })).toBe("above");
    expect(measureRectViewportPosition(viewport, { top: 520, bottom: 600 })).toBe("below");
    expect(measureRectViewportPosition(viewport, { top: 150, bottom: 240 })).toBe("visible");
  });

  it("bounds slice order ranges for trailing streaming rows and uncommitted middle items", () => {
    const streamFeed = [
      { kind: "message" as const, seq: 1 },
      { kind: "message" as const, seq: 2 },
      { kind: "message" as const, seq: 3 },
      { kind: "stream" as const, seq: null },
    ];
    const streamRange = resolveSliceOrderRange(streamFeed, 3, 3, (item) => item.seq);
    expect(streamRange).toEqual({ minOrder: 3.5, maxOrder: Number.POSITIVE_INFINITY });

    const streamTargets: UnreadJumpTarget[] = [
      { id: "mention:2", kind: "mention", order: 2 },
      { id: "mention:3", kind: "mention", order: 3 },
    ];
    const streamPositions = resolveOrderRangeTargetPositions(streamTargets, streamRange);
    expect(streamPositions.get("mention:2")).toBe("above");
    expect(streamPositions.get("mention:3")).toBe("above");
    expect(computeUnreadJumpPills(streamTargets, new Set(), streamPositions)).toEqual([
      { kind: "mention", count: 2, nextId: "mention:2", direction: "up" },
    ]);

    const middleRange = resolveSliceOrderRange(
      [{ seq: 5 }, { seq: null }, { seq: 10 }],
      1,
      1,
      (item) => item.seq,
    );
    expect(middleRange).toEqual({ minOrder: 5.5, maxOrder: 9.5 });
    const middlePositions = resolveOrderRangeTargetPositions(
      [
        { id: "mention:5", kind: "mention", order: 5 },
        { id: "mention:10", kind: "mention", order: 10 },
      ],
      middleRange,
    );
    expect(middlePositions.get("mention:5")).toBe("above");
    expect(middlePositions.get("mention:10")).toBe("below");
  });

  it("compares unread jump pill arrays structurally for scroll bailout", () => {
    const a = [
      { kind: "mention" as const, count: 1, nextId: "mention:3", direction: "up" as const },
    ];
    const b = [
      { kind: "mention" as const, count: 1, nextId: "mention:3", direction: "up" as const },
    ];
    const c = [
      { kind: "mention" as const, count: 1, nextId: "mention:3", direction: "down" as const },
    ];
    expect(unreadJumpPillsEqual(a, b)).toBe(true);
    expect(unreadJumpPillsEqual(a, c)).toBe(false);
    expect(unreadJumpPillsEqual(a, [])).toBe(false);
  });
});
