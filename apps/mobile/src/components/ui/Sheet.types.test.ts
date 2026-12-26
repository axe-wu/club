import { describe, expect, it } from "vite-plus/test";

import { shouldDismissSheetSwipe } from "./Sheet.types";

describe("shouldDismissSheetSwipe", () => {
  it("dismisses when dragged past the distance or downward velocity threshold", () => {
    expect(shouldDismissSheetSwipe(0, 0)).toBe(false);
    expect(shouldDismissSheetSwipe(80, 800)).toBe(false);
    expect(shouldDismissSheetSwipe(81, 0)).toBe(true);
    expect(shouldDismissSheetSwipe(20, 850)).toBe(true);
    expect(shouldDismissSheetSwipe(-120, -1500)).toBe(false);
  });
});
