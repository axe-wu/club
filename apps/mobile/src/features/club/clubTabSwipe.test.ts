import { describe, expect, it } from "vite-plus/test";

import { resolveClubTabSwipeTarget } from "./clubTabSwipe";

describe("clubTabSwipe", () => {
  it("commits horizontal tab switches by distance or velocity and ignores vertical scroll", () => {
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "inbox",
        translationX: -72,
        translationY: 12,
        velocityX: -200,
      }),
    ).toBe("tasks");

    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: 70,
        translationY: -10,
        velocityX: 180,
      }),
    ).toBe("inbox");

    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: -30,
        translationY: 4,
        velocityX: -620,
      }),
    ).toBe("contacts");

    // Vertical-dominant drag must not switch tabs.
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: -64,
        translationY: 80,
        velocityX: -550,
      }),
    ).toBeNull();

    // Short slow drag or opposing velocity must not switch tabs.
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: -28,
        translationY: 0,
        velocityX: 600,
      }),
    ).toBeNull();

    // Edge swipe reversed mid-gesture must not commit the opposite tab.
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: -80,
        translationY: 0,
        velocityX: -600,
        allowedDirection: "prev",
      }),
    ).toBeNull();
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: 80,
        translationY: 0,
        velocityX: 600,
        allowedDirection: "next",
      }),
    ).toBeNull();
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "tasks",
        translationX: 70,
        translationY: 0,
        velocityX: 200,
        allowedDirection: "prev",
      }),
    ).toBe("inbox");

    // Swiping past first/last tab does nothing.
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "inbox",
        translationX: 80,
        translationY: 0,
        velocityX: 600,
      }),
    ).toBeNull();
    expect(
      resolveClubTabSwipeTarget({
        currentTab: "settings",
        translationX: -80,
        translationY: 0,
        velocityX: -600,
      }),
    ).toBeNull();
  });
});
