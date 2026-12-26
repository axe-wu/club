import { describe, expect, it } from "vite-plus/test";
import {
  resolveThreadWorkGroupInitialScroll,
  shouldFollowThreadFeedSubmission,
} from "./thread-feed-scroll-position";

describe("tool-group scroll restoration", () => {
  const position = {
    rowId: "read-output",
    offsetWithinRow: 80,
    scrollOffset: 600,
  };

  it("restores the visible row and its detail offset rather than stale absolute pixels", () => {
    const before = [{ id: "first" }, { id: "read-output" }, { id: "last" }];
    const after = [{ id: "older" }, ...before];
    expect(resolveThreadWorkGroupInitialScroll(before, position)).toEqual({
      index: 1,
      viewOffset: -80,
    });
    expect(resolveThreadWorkGroupInitialScroll(after, position)).toEqual({
      index: 2,
      viewOffset: -80,
    });
  });
});

describe("shouldFollowThreadFeedSubmission", () => {
  it.each([
    {
      name: "follows an immediate connected submission to the end",
      input: {
        contentPresentationKind: "ready",
        queued: false,
        deliveryDeferred: false,
      },
      expected: true,
    },
    {
      name: "does not follow when the submission is queued",
      input: {
        contentPresentationKind: "ready",
        queued: true,
        deliveryDeferred: false,
      },
      expected: false,
    },
    {
      name: "does not follow when offline delivery is deferred",
      input: {
        contentPresentationKind: "ready",
        queued: false,
        deliveryDeferred: true,
      },
      expected: false,
    },
    {
      name: "does not follow before the feed is ready",
      input: {
        contentPresentationKind: "loading",
        queued: false,
        deliveryDeferred: false,
      },
      expected: false,
    },
  ])("$name", ({ input, expected }) => {
    expect(shouldFollowThreadFeedSubmission(input)).toBe(expected);
  });
});
