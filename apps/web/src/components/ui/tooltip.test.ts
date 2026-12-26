import { describe, expect, it, vi } from "vite-plus/test";

import { createTooltipHoverTracker } from "./tooltip";

function makeTrigger(options?: { readonly focusVisible?: boolean }) {
  const focusVisible = options?.focusVisible === true;
  const activeElement = focusVisible
    ? { matches: (selector: string) => selector === ":focus-visible" }
    : null;
  return {
    ownerDocument: { activeElement },
    contains: (node: unknown) => focusVisible && node === activeElement,
  } as unknown as HTMLElement;
}

describe("createTooltipHoverTracker", () => {
  it("dismisses every unfocused tooltip when nested tooltips are hovered before scroll", () => {
    const tracker = createTooltipHoverTracker();
    const closeOuter = vi.fn();
    const closeInner = vi.fn();
    const outerActionsRef = { current: { close: closeOuter, unmount: vi.fn() } };
    const innerActionsRef = { current: { close: closeInner, unmount: vi.fn() } };

    tracker.hover(makeTrigger(), outerActionsRef);
    tracker.hover(makeTrigger(), innerActionsRef);
    tracker.dismissUnfocused();

    expect(closeOuter).toHaveBeenCalledTimes(1);
    expect(closeInner).toHaveBeenCalledTimes(1);
  });

  it("keeps outer tooltip tracked after releasing an inner tooltip and preserves focus-visible triggers", () => {
    const tracker = createTooltipHoverTracker();
    const closeOuter = vi.fn();
    const closeInner = vi.fn();
    const closeFocused = vi.fn();
    const outerActionsRef = { current: { close: closeOuter, unmount: vi.fn() } };
    const innerActionsRef = { current: { close: closeInner, unmount: vi.fn() } };
    const focusedActionsRef = { current: { close: closeFocused, unmount: vi.fn() } };

    tracker.hover(makeTrigger(), outerActionsRef);
    tracker.hover(makeTrigger(), innerActionsRef);
    tracker.hover(makeTrigger({ focusVisible: true }), focusedActionsRef);
    tracker.release(innerActionsRef);
    tracker.dismissUnfocused();

    expect(closeOuter).toHaveBeenCalledTimes(1);
    expect(closeInner).not.toHaveBeenCalled();
    expect(closeFocused).not.toHaveBeenCalled();
  });
});
