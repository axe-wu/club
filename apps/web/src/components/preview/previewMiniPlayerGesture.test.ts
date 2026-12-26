import { resolveCanvasBackingSize } from "@t3tools/client-runtime/device/frame";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveServerStreamFrameCap } from "~/browser/ServerBrowserSurface";
import { resolvePreviewActivity } from "~/lib/usePreviewVisibility";
import {
  browserMiniPlayerSource,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "~/previewMiniPlayerStore";

import { resolveChatCanvasLayout } from "../chat/chatCanvasLayout";
import {
  type PreviewMiniPlayerGesture,
  settlePreviewMiniPlayerResize,
  stepPreviewMiniPlayerGesture,
} from "./previewMiniPlayerGesture";
import {
  resolveNearestPreviewMiniPlayerCorner,
  snapPreviewMiniPlayerToCorner,
} from "./previewMiniPlayerLayout";

const container = { width: 1_440, height: 900 };
const frame = { x: 996, y: 433, width: 268, height: 179 };
const gesture: PreviewMiniPlayerGesture = {
  pointerId: 1,
  pointerType: "mouse",
  pointerX: 996,
  pointerY: 433,
  frame,
  direction: "northwest",
  source: { width: 1_200, height: 800 },
  moved: true,
};
const pointer = { pointerId: 1, buttons: 1, clientX: 936, clientY: 393 };

describe("stepPreviewMiniPlayerGesture", () => {
  it("ends on a move without the primary button instead of following the hover", () => {
    expect(stepPreviewMiniPlayerGesture(gesture, pointer, container).kind).toBe("resize");
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, buttons: 0 }, container)).toEqual({
      kind: "end",
    });
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, buttons: 2 }, container)).toEqual({
      kind: "end",
    });
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, pointerId: 2 }, container)).toEqual({
      kind: "ignore",
    });
  });

  it("resizes at the shape the gesture started with", () => {
    const step = stepPreviewMiniPlayerGesture(gesture, pointer, container);
    expect(step).toEqual({ kind: "resize", frame: { x: 936, y: 393, width: 328, height: 219 } });
  });
});

describe("settlePreviewMiniPlayerResize", () => {
  it("keeps the corner opposite the handle when the source changed shape mid-resize", () => {
    const source = { width: 1_200, height: 1_000 };
    const settled = settlePreviewMiniPlayerResize({
      frame,
      direction: "northwest",
      held: gesture.source,
      source,
      container,
    });
    expect(settled).toEqual({ x: 1_018, y: 407, width: 246, height: 205 });
    expect(
      resolveChatCanvasLayout({
        container,
        preview: {
          key: "browser:tab",
          width: settled!.width,
          position: settled,
          source,
          lastInteraction: "resize",
        },
      }).frame,
    ).toEqual(settled);
    expect(
      settlePreviewMiniPlayerResize({
        frame,
        direction: "northwest",
        held: gesture.source,
        source: { width: 600, height: 400 },
        container,
      }),
    ).toBeNull();
  });
});

describe("preview corner snap, collapse clearance, and downsampling invariants", () => {
  it("magnetically snaps to all four corners within threshold and keeps mid-canvas free", () => {
    const player = { width: 280, height: 180 };
    const topLeftInput = { x: 24, y: 30 };
    const topLeft = snapPreviewMiniPlayerToCorner({
      position: topLeftInput,
      player,
      container,
    });
    expect(topLeft.snapped).toBe(true);
    expect(topLeft.corner).toBe("top-left");
    expect(topLeft.position.x).toBeGreaterThanOrEqual(0);
    expect(topLeft.position.y).toBeGreaterThanOrEqual(0);
    expect(topLeft.position.x).toBeLessThan(topLeftInput.x);
    expect(topLeft.position.y).toBeLessThan(topLeftInput.y);

    const inset = topLeft.position.x;
    expect(topLeft.position.y).toBe(inset);

    const bottomRightInput = {
      x: container.width - player.width - 25,
      y: container.height - player.height - 20,
    };
    const bottomRight = snapPreviewMiniPlayerToCorner({
      position: bottomRightInput,
      player,
      container,
    });
    expect(bottomRight.snapped).toBe(true);
    expect(bottomRight.corner).toBe("bottom-right");
    expect(bottomRight.position.x).toBeGreaterThan(bottomRightInput.x);
    expect(bottomRight.position.y).toBeGreaterThan(bottomRightInput.y);
    expect(container.width - (bottomRight.position.x + player.width)).toBe(inset);
    expect(container.height - (bottomRight.position.y + player.height)).toBe(inset);

    const topRight = snapPreviewMiniPlayerToCorner({
      position: { x: container.width - player.width - 24, y: 26 },
      player,
      container,
    });
    expect(topRight.snapped).toBe(true);
    expect(topRight.corner).toBe("top-right");
    expect(container.width - (topRight.position.x + player.width)).toBe(inset);
    expect(topRight.position.y).toBe(inset);

    const bottomLeft = snapPreviewMiniPlayerToCorner({
      position: { x: 26, y: container.height - player.height - 24 },
      player,
      container,
    });
    expect(bottomLeft.snapped).toBe(true);
    expect(bottomLeft.corner).toBe("bottom-left");
    expect(bottomLeft.position.x).toBe(inset);
    expect(container.height - (bottomLeft.position.y + player.height)).toBe(inset);

    const center = snapPreviewMiniPlayerToCorner({
      position: { x: 500, y: 300 },
      player,
      container,
    });
    expect(center.snapped).toBe(false);
    expect(center.position).toEqual({ x: 500, y: 300 });
    expect(
      resolveNearestPreviewMiniPlayerCorner({ ...center.position, ...player }, container),
    ).toBe("top-left");
  });

  it("clears the composer area by default and frees chat layout when collapsed", () => {
    const composerHeight = 110;
    const defaultLayout = resolveChatCanvasLayout({
      container,
      composerHeight,
      preview: {
        key: "device:local:sim",
        width: null,
        position: null,
        source: { width: 1_206, height: 2_622 },
      },
    });
    expect(defaultLayout.frame).not.toBeNull();
    expect(defaultLayout.frame!.y).toBeGreaterThanOrEqual(0);
    expect(defaultLayout.frame!.y + defaultLayout.frame!.height).toBeLessThan(
      container.height - composerHeight,
    );

    const collapsedLayout = resolveChatCanvasLayout({
      container,
      composerHeight,
      preview: {
        key: "device:local:sim",
        width: null,
        position: null,
        collapsed: true,
        source: { width: 1_206, height: 2_622 },
      },
    });
    expect(collapsedLayout.frame).toBeNull();
    expect(collapsedLayout.overlapsChat).toBe(false);
  });

  it("pauses streams when hidden, backgrounded, or minimized and marks unfocused when blurred", () => {
    expect(
      resolvePreviewActivity({
        explicitVisible: true,
        hiddenThread: false,
        backgroundThread: false,
        documentActivity: { visible: true, focused: true },
      }),
    ).toEqual({ active: true, unfocused: false });

    expect(
      resolvePreviewActivity({
        explicitVisible: true,
        hiddenThread: false,
        backgroundThread: false,
        documentActivity: { visible: true, focused: false },
      }),
    ).toEqual({ active: true, unfocused: true });

    expect(
      resolvePreviewActivity({
        explicitVisible: true,
        hiddenThread: false,
        backgroundThread: false,
        documentActivity: { visible: false, focused: false },
      }),
    ).toEqual({ active: false, unfocused: false });

    expect(
      resolvePreviewActivity({
        explicitVisible: true,
        hiddenThread: true,
        backgroundThread: false,
        documentActivity: { visible: true, focused: true },
      }),
    ).toEqual({ active: false, unfocused: false });
  });

  it("downsamples device canvas backing store and shrinks server browser stream cap in floating mode", () => {
    const downsampled = resolveCanvasBackingSize(1_206, 2_622, { maxWidth: 448, maxHeight: 960 });
    expect(downsampled.width).toBeLessThanOrEqual(448);
    expect(downsampled.height).toBeLessThanOrEqual(960);
    expect(resolveCanvasBackingSize(1_206, 2_622, null)).toEqual({ width: 1_206, height: 2_622 });

    const expandedCap = resolveServerStreamFrameCap({ width: 1_100, height: 720 }, 2, "expanded");
    const floatingCap = resolveServerStreamFrameCap({ width: 320, height: 200 }, 2, "floating");
    expect(floatingCap.width).toBeLessThan(expandedCap.width);
    expect(floatingCap.height).toBeLessThan(expandedCap.height);
    // Floating caps DPR at 1.5x (320 * 1.5 = 480 -> quantized to 512) instead of 2x (640).
    expect(floatingCap.width).toBe(512);
  });
});

describe("usePreviewMiniPlayerStore", () => {
  it("guards floating preview close by source identity so stale async closes cannot dismiss a switched or reopened preview", () => {
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const store = usePreviewMiniPlayerStore.getState();
    const firstDeviceSource = {
      kind: "device" as const,
      hostId: "local",
      deviceId: "sim-1",
      platform: "ios" as const,
      name: "iPhone",
    };
    store.open(threadRef, firstDeviceSource);
    // Moving or collapsing keeps the same source reference, so closing with it succeeds.
    store.setCollapsed(threadRef, true);
    store.open(threadRef, { ...firstDeviceSource });
    expect(
      selectThreadPreviewMiniPlayer(usePreviewMiniPlayerStore.getState().byThreadKey, threadRef)
        ?.source,
    ).toBe(firstDeviceSource);

    // Switching to a browser preview while shutdown is in flight must not be closed by the stale source.
    const browserSource = browserMiniPlayerSource("tab-1");
    store.open(threadRef, browserSource);
    store.close(threadRef, firstDeviceSource);
    expect(
      selectThreadPreviewMiniPlayer(usePreviewMiniPlayerStore.getState().byThreadKey, threadRef)
        ?.source,
    ).toBe(browserSource);

    // Reopening the same device after close produces a new source instance; stale close must not dismiss it.
    store.close(threadRef, browserSource);
    const reopenedDeviceSource = { ...firstDeviceSource };
    store.open(threadRef, reopenedDeviceSource);
    store.close(threadRef, firstDeviceSource);
    expect(
      selectThreadPreviewMiniPlayer(usePreviewMiniPlayerStore.getState().byThreadKey, threadRef)
        ?.source,
    ).toBe(reopenedDeviceSource);

    store.close(threadRef, reopenedDeviceSource);
    expect(
      selectThreadPreviewMiniPlayer(usePreviewMiniPlayerStore.getState().byThreadKey, threadRef),
    ).toBeNull();
    usePreviewMiniPlayerStore.setState(usePreviewMiniPlayerStore.getInitialState(), true);
  });
});
