import type { LegendListRef } from "@legendapp/list/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  readTimelinePosition,
  rememberTimelinePosition,
  type RememberedTimelinePosition,
} from "./timelineScrollAnchoring";
import type { TimelineViewport } from "./timelineViewport";
import { startTimelinePositionRestore } from "./useTimelinePositionRestore";

function createViewportStub(scrollNode: HTMLElement): {
  readonly viewport: TimelineViewport;
  readonly navigations: Array<{ readonly releasesFollow: boolean }>;
} {
  const listeners = new Set<() => void>();
  const navigations: Array<{ readonly releasesFollow: boolean }> = [];
  return {
    navigations,
    viewport: {
      scrollNode,
      subscribe: (listener) => {
        const wrapped = () => listener({ source: "scroll" });
        listeners.add(wrapped);
        return () => listeners.delete(wrapped);
      },
      navigate: (options) => {
        navigations.push(options);
      },
      holdProgrammaticScroll: () => () => {},
      followReleased: () => {},
      onFollowReleased: () => () => {},
    },
  };
}

function useFakeAnimationFrames() {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    Number(setTimeout(() => cb(16), 16)),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("startTimelinePositionRestore", () => {
  it("waits for the pinned row to mount without jumping back to a stale scrollOffset after content grew", async () => {
    useFakeAnimationFrames();
    const element = {
      scrollTop: 0,
      scrollHeight: 3200,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 100 }) as DOMRect,
    } as unknown as HTMLElement;
    let elementLookups = 0;
    const rowElement = {
      getBoundingClientRect: () => ({ top: 100 + 2000 - element.scrollTop }) as DOMRect,
    } as unknown as HTMLElement;

    const list = {
      getScrollableNode: () => element,
      getState: () => ({
        data: [{ id: "row-1" }, { id: "row-subagent" }, { id: "row-3" }],
        indexByKey: (key: string) => (key === "row-subagent" ? 1 : undefined),
        elementAtIndex: (index: number) => {
          if (index !== 1) return undefined;
          elementLookups += 1;
          // Mounts on the 2nd frame only if scroll stayed near scrollToIndex's target (~2000).
          return elementLookups >= 2 && element.scrollTop >= 1800 ? rowElement : undefined;
        },
      }),
      scrollToIndex: vi.fn(async () => {
        element.scrollTop = 2000;
      }),
      scrollToOffset: vi.fn(async ({ offset }: { offset: number }) => {
        element.scrollTop = offset;
      }),
      scrollToEnd: vi.fn(async () => {}),
    } as unknown as LegendListRef;

    const { viewport, navigations } = createViewportStub(element);
    const positioned: string[] = [];
    const saved: RememberedTimelinePosition = {
      rowId: "row-subagent",
      offsetWithinRow: 30,
      scrollOffset: 1000,
      atEnd: false,
    };

    const stop = startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey: "env-1:task-parent",
      listOpenedOn: "env-1:task-parent",
      rememberedPosition: saved,
      citationPending: false,
      releaseForFind: false,
      onPositioned: (identity) => positioned.push(identity),
    });

    await vi.runAllTimersAsync();
    stop();

    expect(navigations).toEqual([{ releasesFollow: true }]);
    expect(list.scrollToOffset).not.toHaveBeenCalledWith({ offset: 1000, animated: false });
    expect(element.scrollTop).toBe(2030);
    expect(positioned).toEqual(["env-1:task-parent"]);
  });

  it("settles scrollOffset across layout growth when the saved row id is no longer present", async () => {
    useFakeAnimationFrames();
    const element = {
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 0 }) as DOMRect,
    } as unknown as HTMLElement;

    const list = {
      getScrollableNode: () => element,
      getState: () => ({
        data: [{ id: "row-a" }, { id: "row-b" }],
        indexByKey: () => undefined,
        elementAtIndex: () => undefined,
      }),
      scrollToIndex: vi.fn(async () => {}),
      scrollToOffset: vi.fn(async ({ offset }: { offset: number }) => {
        const maxScroll = element.scrollHeight - element.clientHeight;
        element.scrollTop = Math.min(offset, maxScroll);
        (element as { scrollHeight: number }).scrollHeight = 2000;
      }),
      scrollToEnd: vi.fn(async () => {}),
    } as unknown as LegendListRef;

    const { viewport } = createViewportStub(element);
    const positioned: string[] = [];

    const stop = startTimelinePositionRestore({
      list,
      viewport,
      listIdentityKey: "env-1:task-parent-2",
      listOpenedOn: "env-1:task-parent-2",
      rememberedPosition: {
        rowId: "row-missing",
        offsetWithinRow: 12,
        scrollOffset: 850,
        atEnd: false,
      },
      citationPending: false,
      releaseForFind: false,
      onPositioned: (identity) => positioned.push(identity),
    });

    await vi.runAllTimersAsync();
    stop();

    expect(element.scrollTop).toBe(850);
    expect(positioned).toEqual(["env-1:task-parent-2"]);
  });

  it("remembers non-end scroll positions without flipping atEnd to true when follow is off", () => {
    rememberTimelinePosition(
      "env-1:task-remember",
      {
        rowId: "row-subagent",
        offsetWithinRow: 24,
        scrollOffset: 640,
        atEnd: false,
      },
      false,
    );

    expect(readTimelinePosition("env-1:task-remember")).toMatchObject({
      rowId: "row-subagent",
      offsetWithinRow: 24,
      scrollOffset: 640,
      atEnd: false,
    });
  });
});
