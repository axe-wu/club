import { describe, expect, it } from "vite-plus/test";

import {
  resolveAutoLoadAnchorAfterCompletion,
  shouldRearmTopHistoryAutoLoad,
  shouldTriggerTopHistoryLoad,
} from "./clubHistoryAutoLoad";

describe("shouldTriggerTopHistoryLoad", () => {
  const base = {
    enabled: true,
    settling: false,
    hasMore: true,
    loading: false,
    hasError: false,
    isFollowingEnd: false,
    offsetY: 120,
    previousOffsetY: 320,
    viewportHeight: 800,
    topInset: 96,
    currentAnchorKey: "msg-50",
    lastAttemptedAnchorKey: null as string | null,
  };

  it("triggers on upward prefetch or clamped y=0 edge while blocking premature, concurrent, failed, downward, or duplicate-anchor loads", () => {
    expect(shouldTriggerTopHistoryLoad(base)).toBe(true);
    expect(shouldTriggerTopHistoryLoad({ ...base, offsetY: 0, previousOffsetY: 0 })).toBe(true);
    expect(shouldTriggerTopHistoryLoad({ ...base, offsetY: 0, previousOffsetY: null })).toBe(true);
    expect(shouldTriggerTopHistoryLoad({ ...base, settling: true })).toBe(false);
    expect(shouldTriggerTopHistoryLoad({ ...base, isFollowingEnd: true })).toBe(false);
    expect(shouldTriggerTopHistoryLoad({ ...base, loading: true })).toBe(false);
    expect(shouldTriggerTopHistoryLoad({ ...base, hasError: true })).toBe(false);
    expect(shouldTriggerTopHistoryLoad({ ...base, hasMore: false })).toBe(false);
    expect(shouldTriggerTopHistoryLoad({ ...base, enabled: false })).toBe(false);
    // Scrolling downward away from top does not trigger
    expect(shouldTriggerTopHistoryLoad({ ...base, offsetY: 200, previousOffsetY: 120 })).toBe(
      false,
    );
    // Same anchor key does not spin infinitely; re-arms once older messages prepend and shift anchor
    expect(shouldTriggerTopHistoryLoad({ ...base, lastAttemptedAnchorKey: "msg-50" })).toBe(false);
    expect(
      shouldTriggerTopHistoryLoad({
        ...base,
        currentAnchorKey: "msg-1",
        lastAttemptedAnchorKey: "msg-50",
      }),
    ).toBe(true);
  });

  it("re-arms auto-load once the user scrolls away from the top zone beyond hysteresis", () => {
    // thresholdPx = 96 + 800 * 0.75 = 696; re-arm requires > 696 + 48 = 744
    expect(
      shouldRearmTopHistoryAutoLoad({
        offsetY: 720,
        viewportHeight: 800,
        topInset: 96,
        lastAttemptedAnchorKey: "msg-50",
      }),
    ).toBe(false);
    expect(
      shouldRearmTopHistoryAutoLoad({
        offsetY: 750,
        viewportHeight: 800,
        topInset: 96,
        lastAttemptedAnchorKey: "msg-50",
      }),
    ).toBe(true);
    expect(
      shouldRearmTopHistoryAutoLoad({
        offsetY: 900,
        viewportHeight: 800,
        topInset: 96,
        lastAttemptedAnchorKey: null,
      }),
    ).toBe(false);
  });

  it("resolves post-completion anchor guard without deadlocking or spinning", () => {
    // Anchor did not advance (e.g., empty/filtered page): keep guard to avoid y=0 tight loop
    expect(
      resolveAutoLoadAnchorAfterCompletion({
        succeeded: true,
        attemptedAnchorKey: "msg-50",
        currentAnchorKey: "msg-50",
      }),
    ).toBe("msg-50");
    // Anchor advanced: clear guard immediately
    expect(
      resolveAutoLoadAnchorAfterCompletion({
        succeeded: true,
        attemptedAnchorKey: "msg-50",
        currentAnchorKey: "msg-1",
      }),
    ).toBeNull();
    // Request failed: clear guard (error state blocks auto-load until manual retry)
    expect(
      resolveAutoLoadAnchorAfterCompletion({
        succeeded: false,
        attemptedAnchorKey: "msg-50",
        currentAnchorKey: "msg-50",
      }),
    ).toBeNull();
  });
});
