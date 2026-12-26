import { describe, expect, it } from "vite-plus/test";

import {
  buildSnapHierarchy,
  intersectRect,
  rectContainsPoint,
  sanitizeSnapFileName,
  type SnapWindowInfo,
} from "./snapPickerProtocol.ts";

const DISPLAY = { x: 0, y: 0, width: 1440, height: 900 };

const SAMPLE_WINDOW: SnapWindowInfo = {
  windowId: 89783,
  pid: 46853,
  ownerName: "Club",
  title: "club / Party",
  appPath: "/Applications/Club.app",
  bounds: { x: 100, y: 60, width: 1200, height: 800 },
};

describe("snapPickerProtocol", () => {
  it("orders snapped elements from finest leaf to whole window and deduplicates wrapper rects", () => {
    const hierarchy = buildSnapHierarchy({
      displayBounds: DISPLAY,
      window: SAMPLE_WINDOW,
      appIconDataUrl: "data:image/png;base64,AAAA",
      elements: [
        // Degenerate tiny node should be ignored.
        { bounds: { x: 112, y: 200, width: 4, height: 4 }, role: "image", label: "" },
        // Wrapper with identical bounds to Members button but empty label.
        { bounds: { x: 110, y: 200, width: 32, height: 32 }, role: "group", label: "" },
        // Semantic Members button (within 2px tolerance -> upgrades the duplicate entry's label).
        { bounds: { x: 111, y: 200, width: 32, height: 32 }, role: "button", label: "Members" },
        // Sidebar panel.
        {
          bounds: { x: 100, y: 100, width: 260, height: 760 },
          role: "navigation",
          label: "Sidebar",
        },
        // Tab bar.
        {
          bounds: { x: 140, y: 120, width: 420, height: 40 },
          role: "tablist",
          label: "Watching 13",
        },
      ],
    });

    expect(hierarchy).toHaveLength(4);
    expect(hierarchy.map((item) => item.label)).toEqual([
      "Members",
      "Watching 13",
      "Sidebar",
      "club / Party",
    ]);
    expect(hierarchy[0]!.elementWindowId).toBe(SAMPLE_WINDOW.windowId);
    expect(hierarchy[0]!.windowId).toBeUndefined();
    expect(hierarchy[0]!.role).toBe("button");
    expect(hierarchy[0]!.appIconDataUrl).toBe("data:image/png;base64,AAAA");
    expect(hierarchy[3]!.role).toBe("window");
    expect(hierarchy[3]!.windowId).toBe(89783);
  });

  it("clips UIA elements on a left-hand display without turning them into whole-window captures", () => {
    const hierarchy = buildSnapHierarchy({
      displayBounds: { ...DISPLAY, x: -1440 },
      window: { ...SAMPLE_WINDOW, bounds: { ...SAMPLE_WINDOW.bounds, x: -400 } },
      elements: [
        { bounds: { x: -50, y: 100, width: 200, height: 40 }, role: "button", label: "Save" },
      ],
    });
    expect(hierarchy[0]).toMatchObject({
      elementWindowId: SAMPLE_WINDOW.windowId,
      bounds: { x: -50, y: 100, width: 50, height: 40 },
    });
    expect(hierarchy[0]?.windowId).toBeUndefined();
    expect(hierarchy[1]?.windowId).toBe(SAMPLE_WINDOW.windowId);
  });

  it("falls back cleanly to the L0 window when no accessibility elements are available", () => {
    const hierarchy = buildSnapHierarchy({
      displayBounds: DISPLAY,
      window: SAMPLE_WINDOW,
      elements: [],
    });

    expect(hierarchy).toHaveLength(1);
    expect(hierarchy[0]).toMatchObject({
      appName: "Club",
      label: "club / Party",
      role: "window",
      windowId: 89783,
      bounds: SAMPLE_WINDOW.bounds,
    });
  });

  it("clips bounds to display, checks point containment, and sanitizes snap filenames", () => {
    expect(rectContainsPoint(SAMPLE_WINDOW.bounds, 100, 60)).toBe(true);
    expect(rectContainsPoint(SAMPLE_WINDOW.bounds, 1300, 60)).toBe(false);
    expect(intersectRect({ x: -50, y: 10, width: 200, height: 100 }, DISPLAY)).toEqual({
      x: 0,
      y: 10,
      width: 150,
      height: 100,
    });
    expect(sanitizeSnapFileName("Club", "Members / Settings")).toBe("Club-Members-Settings.png");
    expect(sanitizeSnapFileName("", "")).toBe("snap.png");
  });
});
