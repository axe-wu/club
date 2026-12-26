import { describe, expect, it } from "vite-plus/test";

import {
  AUTO_FOCUS_BLOCKING_OVERLAY_SELECTOR,
  canAutoFocusComposer,
  shouldEnableChatViewAutoFocus,
  shouldEnableChatViewPasteToFocus,
  shouldEnableRoomComposerAutoFocus,
  type AutoFocusElementLike,
  type AutoFocusRootLike,
} from "./composerAutoFocus.logic";

const SIDE_CHAT_PARENT_PANEL = {
  openToolDiff: () => {},
  runShellCommand: () => {},
};

function fakeElement(options?: {
  readonly matchedSelectors?: readonly string[];
  readonly closestSelectors?: readonly string[];
  readonly shadowActiveElement?: AutoFocusElementLike | null;
}): AutoFocusElementLike {
  const matched = new Set(options?.matchedSelectors ?? []);
  const closest = new Set(options?.closestSelectors ?? []);
  const matchesList = (selector: string, set: Set<string>) =>
    selector
      .split(",")
      .map((part) => part.trim())
      .some((part) => set.has(part));
  return {
    ...(options?.shadowActiveElement !== undefined
      ? { shadowRoot: { activeElement: options.shadowActiveElement } }
      : {}),
    matches: (selector) => matchesList(selector, matched),
    closest: (selector) => (matchesList(selector, closest) ? {} : null),
  };
}

function fakeRoot(options?: {
  readonly isConnected?: boolean;
  readonly closestSelectors?: readonly string[];
  readonly activeElement?: AutoFocusElementLike | null;
  readonly containsActive?: boolean;
  readonly openOverlay?: boolean;
}): AutoFocusRootLike {
  const activeElement = options?.activeElement ?? null;
  const closest = new Set(options?.closestSelectors ?? []);
  return {
    isConnected: options?.isConnected ?? true,
    matches: () => false,
    closest: (selector) =>
      selector
        .split(",")
        .map((part) => part.trim())
        .some((part) => closest.has(part))
        ? {}
        : null,
    contains: (target) => Boolean(options?.containsActive && target === activeElement),
    ownerDocument: {
      activeElement,
      querySelector: (selector) =>
        options?.openOverlay && selector === AUTO_FOCUS_BLOCKING_OVERLAY_SELECTOR ? {} : null,
    },
  };
}

describe("shouldEnableChatViewAutoFocus", () => {
  const base = {
    embeddedMode: undefined as typeof SIDE_CHAT_PARENT_PANEL | true | undefined,
    inClubSidePanel: false,
    readOnly: false,
    canOperateThread: true,
    composerMounted: true,
    hiddenThread: false,
    backgroundThread: false,
    isCoarsePointer: false,
    isMobileViewport: false,
  };

  it("enables normal threads and Club personal tasks in both main view and right panel", () => {
    expect(shouldEnableChatViewAutoFocus(base)).toBe(true);
    expect(shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true })).toBe(true);
    expect(
      shouldEnableChatViewAutoFocus({
        ...base,
        embeddedMode: true,
        inClubSidePanel: true,
        backgroundThread: true,
      }),
    ).toBe(true);
  });

  it("keeps legacy T3 side chat disabled and blocks read-only, hidden, background, and mobile/touch states", () => {
    expect(shouldEnableChatViewAutoFocus({ ...base, embeddedMode: SIDE_CHAT_PARENT_PANEL })).toBe(
      false,
    );
    expect(shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, readOnly: true })).toBe(
      false,
    );
    expect(
      shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, canOperateThread: false }),
    ).toBe(false);
    expect(
      shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, composerMounted: false }),
    ).toBe(false);
    expect(
      shouldEnableChatViewAutoFocus({
        ...base,
        embeddedMode: true,
        inClubSidePanel: true,
        backgroundThread: true,
        hiddenThread: true,
      }),
    ).toBe(false);
    expect(
      shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, backgroundThread: true }),
    ).toBe(false);
    expect(
      shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, isCoarsePointer: true }),
    ).toBe(false);
    expect(
      shouldEnableChatViewAutoFocus({ ...base, embeddedMode: true, isMobileViewport: true }),
    ).toBe(false);
  });
});

describe("shouldEnableChatViewPasteToFocus", () => {
  const base = {
    embeddedMode: undefined as typeof SIDE_CHAT_PARENT_PANEL | true | undefined,
    inClubSidePanel: false,
    readOnly: false,
    canOperateThread: true,
    hiddenThread: false,
    backgroundThread: false,
  };

  it("allows normal threads and main-view Club personal tasks, while excluding right-panel tasks and T3 side chats", () => {
    expect(shouldEnableChatViewPasteToFocus(base)).toBe(true);
    expect(shouldEnableChatViewPasteToFocus({ ...base, embeddedMode: true })).toBe(true);
    expect(
      shouldEnableChatViewPasteToFocus({ ...base, embeddedMode: true, inClubSidePanel: true }),
    ).toBe(false);
    expect(
      shouldEnableChatViewPasteToFocus({ ...base, embeddedMode: SIDE_CHAT_PARENT_PANEL }),
    ).toBe(false);
    expect(shouldEnableChatViewPasteToFocus({ ...base, readOnly: true })).toBe(false);
    expect(shouldEnableChatViewPasteToFocus({ ...base, hiddenThread: true })).toBe(false);
    expect(shouldEnableChatViewPasteToFocus({ ...base, backgroundThread: true })).toBe(false);
  });
});

describe("shouldEnableRoomComposerAutoFocus", () => {
  it("requires visible, non-hidden desktop fine-pointer context", () => {
    expect(
      shouldEnableRoomComposerAutoFocus({
        visible: true,
        hidden: false,
        isCoarsePointer: false,
        isMobileViewport: false,
      }),
    ).toBe(true);
    expect(
      shouldEnableRoomComposerAutoFocus({
        visible: false,
        hidden: false,
        isCoarsePointer: false,
        isMobileViewport: false,
      }),
    ).toBe(false);
    expect(
      shouldEnableRoomComposerAutoFocus({
        visible: true,
        hidden: true,
        isCoarsePointer: false,
        isMobileViewport: false,
      }),
    ).toBe(false);
    expect(
      shouldEnableRoomComposerAutoFocus({
        visible: true,
        hidden: false,
        isCoarsePointer: true,
        isMobileViewport: false,
      }),
    ).toBe(false);
    expect(
      shouldEnableRoomComposerAutoFocus({
        visible: true,
        hidden: false,
        isCoarsePointer: false,
        isMobileViewport: true,
      }),
    ).toBe(false);
  });
});

describe("canAutoFocusComposer", () => {
  const noOverlays = {
    isCommandPaletteOpen: () => false,
    isModelPickerOpen: () => false,
  };

  it("allows focus on a connected visible root when focus is on body or a clicked button", () => {
    expect(canAutoFocusComposer(fakeRoot(), noOverlays)).toBe(true);
    expect(canAutoFocusComposer(fakeRoot({ activeElement: fakeElement() }), noOverlays)).toBe(true);
  });

  it("blocks disconnected, hidden, inert, and aria-hidden roots", () => {
    expect(canAutoFocusComposer(null, noOverlays)).toBe(false);
    expect(canAutoFocusComposer(fakeRoot({ isConnected: false }), noOverlays)).toBe(false);
    expect(canAutoFocusComposer(fakeRoot({ closestSelectors: ["[inert]"] }), noOverlays)).toBe(
      false,
    );
    expect(
      canAutoFocusComposer(fakeRoot({ closestSelectors: ['[aria-hidden="true"]'] }), noOverlays),
    ).toBe(false);
    expect(canAutoFocusComposer(fakeRoot({ closestSelectors: [".hidden"] }), noOverlays)).toBe(
      false,
    );
  });

  it("blocks when command palette, model picker, or any floating overlay is open", () => {
    expect(
      canAutoFocusComposer(fakeRoot(), {
        isCommandPaletteOpen: () => true,
        isModelPickerOpen: () => false,
      }),
    ).toBe(false);
    expect(
      canAutoFocusComposer(fakeRoot(), {
        isCommandPaletteOpen: () => false,
        isModelPickerOpen: () => true,
      }),
    ).toBe(false);
    expect(canAutoFocusComposer(fakeRoot({ openOverlay: true }), noOverlays)).toBe(false);
  });

  it("blocks stealing focus from search, rename, draft project trigger, or another composer, while allowing in-place composer refocus", () => {
    const searchInput = fakeElement({ closestSelectors: ["input"] });
    expect(canAutoFocusComposer(fakeRoot({ activeElement: searchInput }), noOverlays)).toBe(false);

    const shadowInput = fakeElement({
      shadowActiveElement: fakeElement({ closestSelectors: ["input"] }),
    });
    expect(canAutoFocusComposer(fakeRoot({ activeElement: shadowInput }), noOverlays)).toBe(false);

    const draftTrigger = fakeElement({ matchedSelectors: ["[data-draft-project-trigger]"] });
    expect(canAutoFocusComposer(fakeRoot({ activeElement: draftTrigger }), noOverlays)).toBe(false);

    const otherComposer = fakeElement({
      closestSelectors: ['[contenteditable="true"]', '[data-testid="composer-editor"]'],
    });
    expect(
      canAutoFocusComposer(
        fakeRoot({ activeElement: otherComposer, containsActive: false }),
        noOverlays,
      ),
    ).toBe(false);

    const ownComposer = fakeElement({
      closestSelectors: ['[contenteditable="true"]', '[data-testid="composer-editor"]'],
    });
    expect(
      canAutoFocusComposer(
        fakeRoot({ activeElement: ownComposer, containsActive: true }),
        noOverlays,
      ),
    ).toBe(true);
  });
});
