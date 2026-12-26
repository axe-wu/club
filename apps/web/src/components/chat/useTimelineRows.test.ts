import { describe, expect, it } from "vite-plus/test";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { nextStableRowsState, type StableRowsHookState } from "./useTimelineRows";

describe("nextStableRowsState", () => {
  it("returns the previous state reference when given fresh equivalent arrays and cloned rows", () => {
    const initial: StableRowsHookState = {
      identity: "env-1:task-1",
      source: null,
      stable: { byId: new Map(), result: [] },
    };

    const firstRows: MessagesTimelineRow[] = [
      {
        kind: "working",
        id: "working-1",
        createdAt: "2026-11-25T03:00:00.000Z",
      },
    ];
    const afterFirst = nextStableRowsState(initial, firstRows, "env-1:task-1");
    expect(afterFirst).not.toBe(initial);
    expect(afterFirst.stable.result).toHaveLength(1);

    // 模拟 Club 过滤（.filter）与时间聚类装饰（attachClubTimeSeparators）每次渲染返回的新数组与克隆行对象
    const clonedRows: MessagesTimelineRow[] = [
      {
        kind: "working",
        id: "working-1",
        createdAt: "2026-11-25T03:00:00.000Z",
      },
    ];
    const afterSecond = nextStableRowsState(afterFirst, clonedRows, "env-1:task-1");
    expect(afterSecond).toBe(afterFirst);
    expect(afterSecond.stable.result).toBe(afterFirst.stable.result);
  });

  it("resets and updates state when the thread identity or row content changes", () => {
    const initial: StableRowsHookState = {
      identity: "env-1:task-1",
      source: null,
      stable: { byId: new Map(), result: [] },
    };
    const rowA = {
      kind: "working",
      id: "working-1",
      createdAt: "2026-11-25T03:00:00.000Z",
    } satisfies MessagesTimelineRow;
    const afterFirst = nextStableRowsState(initial, [rowA], "env-1:task-1");

    const afterIdentitySwitch = nextStableRowsState(afterFirst, [rowA], "env-1:task-2");
    expect(afterIdentitySwitch).not.toBe(afterFirst);
    expect(afterIdentitySwitch.identity).toBe("env-1:task-2");

    const afterContentChange = nextStableRowsState(
      afterIdentitySwitch,
      [{ ...rowA, compacting: true }],
      "env-1:task-2",
    );
    expect(afterContentChange).not.toBe(afterIdentitySwitch);
    expect(afterContentChange.stable.result[0]).toMatchObject({ compacting: true });

    const deferredToggleA: MessagesTimelineRow = {
      kind: "work-toggle",
      deferredWorkItemIds: ["anchor-1"],
      id: "work-toggle:work-group:cmd-1",
      createdAt: "2026-11-25T03:00:00.000Z",
      runId: null,
      groupId: "work-group:cmd-1",
      hiddenCount: 5,
      expanded: true,
      summary: "Ran 5 commands",
      summaryKind: "command",
      hasFailure: false,
    };
    const afterDeferred = nextStableRowsState(initial, [deferredToggleA], "env-1:task-1");
    const { deferredWorkItemIds: _cleared, ...withoutDeferred } = deferredToggleA;
    const afterDeferredCleared = nextStableRowsState(
      afterDeferred,
      [withoutDeferred],
      "env-1:task-1",
    );
    expect(afterDeferredCleared).not.toBe(afterDeferred);
    expect(afterDeferredCleared.stable.result[0]).not.toHaveProperty("deferredWorkItemIds");
  });
});
