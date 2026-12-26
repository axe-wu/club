import { describe, expect, it, vi } from "vite-plus/test";
import {
  attachTimelineViewport,
  FOLLOWING,
  initialTimelineFollow,
  navigationReleasesFollow,
  transitionTimelineFollow,
  type TimelineNavigation,
} from "./timelineViewport";

describe("timeline follow state machine", () => {
  it("releases follow on user navigation and never re-arms until reaching the end or explicit followEnd", () => {
    const releasedAtEnd = transitionTimelineFollow(FOLLOWING, { type: "navigated" });
    expect(releasedAtEnd).toEqual({ mode: "released", atEnd: true });

    // A reach-end event while still at the end after navigating away must not re-arm follow.
    expect(transitionTimelineFollow(releasedAtEnd, { type: "reachedEnd" })).toBe(releasedAtEnd);

    const readingHistory = transitionTimelineFollow(releasedAtEnd, { type: "leftEnd" });
    expect(readingHistory).toEqual({ mode: "released", atEnd: false });

    // Returning to the bottom re-arms follow.
    expect(transitionTimelineFollow(readingHistory, { type: "reachedEnd" })).toBe(FOLLOWING);

    // Explicit followEnd (e.g. sending a message or clicking scroll-to-end) re-arms follow directly.
    expect(transitionTimelineFollow(readingHistory, { type: "followEnd" })).toBe(FOLLOWING);
    expect(initialTimelineFollow(false)).toEqual({ mode: "released", atEnd: false });
    expect(initialTimelineFollow(true)).toBe(FOLLOWING);
  });

  it("releases follow for upward gestures when content overflows and downward gestures only when away from end", () => {
    const overflowAtEnd = { contentScrollsUp: () => true, awayFromEnd: () => false };
    const overflowAwayFromEnd = { contentScrollsUp: () => true, awayFromEnd: () => true };
    const fitsViewport = { contentScrollsUp: () => false, awayFromEnd: () => false };

    expect(navigationReleasesFollow({ source: "wheel", direction: "up" }, overflowAtEnd)).toBe(
      true,
    );
    expect(navigationReleasesFollow({ source: "wheel", direction: "up" }, fitsViewport)).toBe(
      false,
    );
    expect(navigationReleasesFollow({ source: "wheel", direction: "down" }, overflowAtEnd)).toBe(
      false,
    );
    expect(navigationReleasesFollow({ source: "pointer", onScrollbar: true }, overflowAtEnd)).toBe(
      true,
    );
    expect(
      navigationReleasesFollow({ source: "key", key: "PageUp", direction: "up" }, overflowAtEnd),
    ).toBe(true);
    expect(navigationReleasesFollow({ source: "touch" }, overflowAtEnd)).toBe(false);
    expect(navigationReleasesFollow({ source: "touch" }, overflowAwayFromEnd)).toBe(true);
    expect(
      navigationReleasesFollow({ source: "command", releasesFollow: true }, fitsViewport),
    ).toBe(true);
    expect(
      navigationReleasesFollow({ source: "command", releasesFollow: false }, overflowAwayFromEnd),
    ).toBe(false);
  });

  it("skips iframe hover queries during scroll when no iframe is mounted and resumes once one appears", () => {
    const windowListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const scrollListeners = new Map<string, Set<EventListener>>();
    const iframes: Array<object> = [];
    let hoveredIframe: object | null = null;
    const querySelector = vi.fn((selector: string) =>
      selector === "iframe:hover" ? hoveredIframe : null,
    );

    const scrollNode = {
      scrollTop: 800,
      scrollHeight: 1600,
      clientHeight: 400,
      offsetWidth: 400,
      clientWidth: 400,
      getElementsByTagName: (tag: string) => (tag === "iframe" ? iframes : []),
      querySelector,
      querySelectorAll: () => iframes,
      contains: () => false,
      addEventListener: (type: string, listener: EventListener) => {
        const set = scrollListeners.get(type) ?? new Set();
        set.add(listener);
        scrollListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        scrollListeners.get(type)?.delete(listener);
      },
    } as unknown as HTMLElement;

    const fakeWindow = {
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(listener);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        windowListeners.get(type)?.delete(listener);
      },
    };

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("document", { activeElement: null });
    try {
      const viewport = attachTimelineViewport(scrollNode);
      const events: TimelineNavigation[] = [];
      viewport.subscribe((event) => events.push(event));

      const fireScroll = (nextTop: number) => {
        (scrollNode as { scrollTop: number }).scrollTop = nextTop;
        for (const listener of scrollListeners.get("scroll") ?? []) {
          listener(new Event("scroll"));
        }
      };

      // Without iframes, scrolling must skip iframe:hover queries completely.
      fireScroll(700);
      fireScroll(500);
      expect(querySelector).not.toHaveBeenCalled();
      expect(events).toEqual([]);

      // When an iframe appears, the first scroll re-baselines and the next upward scroll emits.
      const iframe = {};
      iframes.push(iframe);
      hoveredIframe = iframe;
      fireScroll(400);
      expect(events).toEqual([]);

      fireScroll(300);
      expect(querySelector).toHaveBeenCalledWith("iframe:hover");
      expect(events).toEqual([{ source: "scroll" }]);

      viewport.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
