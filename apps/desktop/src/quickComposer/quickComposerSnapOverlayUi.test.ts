import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  app: { getFileIcon: vi.fn() },
  screen: {
    dipToScreenPoint: (pt: { x: number; y: number }) => pt,
    screenToDipRect: (_win: unknown, rect: Electron.Rectangle) => rect,
  },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
}));

import { probeOwnElectronWindowDom } from "./QuickComposerSnapSession.ts";
import {
  buildQuickComposerSnapOverlayHtml,
  buildSnapOverlayStrings,
} from "./quickComposerSnapOverlayHtml.ts";
import { mountQuickComposerSnapOverlayUi } from "./quickComposerSnapOverlayUi.ts";
import type {
  SnapOverlayExternalHoverUpdate,
  SnapOverlayPreloadBridge,
  SnapOverlaySelection,
  SnapOverlaySnapshot,
  SnapRect,
} from "./snapPickerProtocol.ts";

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("quickComposerSnapOverlayUi + own-window DOM clipping (DOM)", () => {
  beforeEach(() => {
    document.documentElement.innerHTML = "";
    document.documentElement.style.cssText = "";
    document.body.style.cssText = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps submitted drag bounds locked to screen coordinates even when overlayBounds shift mid-drag", async () => {
    document.documentElement.innerHTML = buildQuickComposerSnapOverlayHtml();
    const listeners: {
      hover: ((update: SnapOverlayExternalHoverUpdate) => void) | null;
      bounds: ((bounds: SnapRect) => void) | null;
    } = { hover: null, bounds: null };
    const confirmed: SnapOverlaySelection[] = [];

    const bridge: SnapOverlayPreloadBridge = {
      getInit: vi.fn(async () => ({
        displayBounds: { x: 0, y: 0, width: 1470, height: 956 },
        overlayBounds: { x: 0, y: 0, width: 1470, height: 956 },
        dark: true,
        strings: buildSnapOverlayStrings(),
      })),
      probePoint: vi.fn(async () => ({ candidates: [], axTrusted: true })),
      onHover: vi.fn((listener) => {
        listeners.hover = listener;
        return () => {
          listeners.hover = null;
        };
      }),
      onBoundsChange: vi.fn((listener) => {
        listeners.bounds = listener;
        return () => {
          listeners.bounds = null;
        };
      }),
      confirmSelection: vi.fn((selection) => {
        confirmed.push(selection);
      }),
      cancel: vi.fn(),
    };

    const mounted = mountQuickComposerSnapOverlayUi(document, bridge);
    await flushMicrotasks();

    const stage = document.getElementById("snap-stage") as HTMLElement;
    // Start dragging while overlay origin is y=0: screen rect is [100..300] x [120..200].
    stage.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        clientX: 100,
        clientY: 120,
        screenX: 100,
        screenY: 120,
      }),
    );
    // Window shifts down by 37px, and mousemove arrives BEFORE onBoundsChange (clientY is already 163 while cached origin is still y=0).
    stage.dispatchEvent(
      new MouseEvent("mousemove", {
        button: 0,
        clientX: 300,
        clientY: 163,
        screenX: 300,
        screenY: 200,
      }),
    );
    listeners.bounds?.({ x: 0, y: 37, width: 1470, height: 919 });
    stage.dispatchEvent(
      new MouseEvent("mouseup", {
        button: 0,
        clientX: 300,
        clientY: 163,
        screenX: 300,
        screenY: 200,
      }),
    );

    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]!.bounds).toEqual({ x: 100, y: 120, width: 200, height: 80 });

    // A fresh drag after the overlay moved to y=44 uses the updated live origin.
    listeners.bounds?.({ x: 0, y: 44, width: 1470, height: 912 });
    stage.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 100, clientY: 200 }));
    stage.dispatchEvent(new MouseEvent("mousemove", { button: 0, clientX: 300, clientY: 320 }));
    stage.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 300, clientY: 320 }));

    expect(confirmed).toHaveLength(2);
    expect(confirmed[1]!.bounds).toEqual({ x: 100, y: 244, width: 200, height: 120 });

    mounted.dispose();
  });

  it("preserves live bounds pushed before late getInit and prevents stale initial probes from overwriting newer onHover", async () => {
    document.documentElement.innerHTML = buildQuickComposerSnapOverlayHtml();
    let resolveInit!: (snapshot: SnapOverlaySnapshot) => void;
    const listeners: {
      hover: ((update: SnapOverlayExternalHoverUpdate) => void) | null;
      bounds: ((bounds: SnapRect) => void) | null;
    } = { hover: null, bounds: null };
    const confirmed: SnapOverlaySelection[] = [];

    const probePoint = vi.fn(async () => ({
      candidates: [
        {
          bounds: { x: -1800, y: 100, width: 100, height: 100 },
          appName: "Club",
          appPath: "/Applications/Club.app",
          label: "Stale target",
          role: "button",
        },
      ],
      axTrusted: true,
    }));

    const bridge: SnapOverlayPreloadBridge = {
      getInit: () =>
        new Promise<SnapOverlaySnapshot>((resolve) => {
          resolveInit = resolve;
        }),
      probePoint,
      onHover: (listener) => {
        listeners.hover = listener;
        return () => {
          listeners.hover = null;
        };
      },
      onBoundsChange: (listener) => {
        listeners.bounds = listener;
        return () => {
          listeners.bounds = null;
        };
      },
      confirmSelection: (selection) => {
        confirmed.push(selection);
      },
      cancel: vi.fn(),
    };

    const mounted = mountQuickComposerSnapOverlayUi(document, bridge);

    // Live bounds arrive BEFORE stale getInit() resolves (negative multi-display origin).
    const liveBounds: SnapRect = { x: -1920, y: 25, width: 1920, height: 1055 };
    listeners.bounds?.(liveBounds);

    resolveInit({
      displayBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      overlayBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      recheckClick: true,
      initialCursor: { x: -1600, y: 250 },
      dark: false,
      strings: buildSnapOverlayStrings(),
    });
    await flushMicrotasks();

    // With main-process onHover attached, getInit must not fire a redundant probePoint.
    expect(probePoint).not.toHaveBeenCalled();

    // Newer onHover target arrives and is confirmed on click.
    listeners.hover?.({
      candidates: [
        {
          bounds: { x: -1700, y: 225, width: 300, height: 100 },
          appName: "Club",
          appPath: "/Applications/Club.app",
          label: "Fresh target",
          role: "article",
        },
      ],
      axTrusted: true,
      screenX: -1600,
      screenY: 250,
      paused: false,
      overlayBounds: liveBounds,
    });
    await flushMicrotasks();

    const stage = document.getElementById("snap-stage") as HTMLElement;
    // Click confirms the fresh onHover candidate.
    stage.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 250, clientY: 220 }));
    stage.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 250, clientY: 220 }));
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]!.label).toBe("Fresh target");

    // Drag confirms in exact negative multi-display screen coordinates using live y=25 (not stale y=0).
    stage.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 220, clientY: 200 }));
    stage.dispatchEvent(new MouseEvent("mousemove", { button: 0, clientX: 520, clientY: 300 }));
    stage.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 520, clientY: 300 }));
    expect(confirmed).toHaveLength(2);
    expect(confirmed[1]!.bounds).toEqual({ x: -1700, y: 225, width: 300, height: 100 });

    // A click outside the previous hover must resolve its own target, even on a negative display.
    for (const type of ["mousedown", "mouseup"]) {
      stage.dispatchEvent(new MouseEvent(type, { button: 0, clientX: 150, clientY: 100 }));
    }
    await flushMicrotasks();
    expect(probePoint).toHaveBeenCalledWith(-1770, 125);
    expect(confirmed.at(-1)?.bounds).toEqual({ x: -1800, y: 100, width: 100, height: 100 });

    mounted.dispose();
  });

  it("clips own-window DOM candidates across scroll containers, fixed CB properties, scaled borders, overflow-clip-margin, and body propagation", async () => {
    // Viewport is 960x640 CSS px (= 1200x800 DIPs at zoomFactor 1.25).
    Object.defineProperty(document.documentElement, "clientWidth", {
      value: 960,
      configurable: true,
    });
    Object.defineProperty(document.documentElement, "clientHeight", {
      value: 640,
      configurable: true,
    });

    const makeOwnWindow = (contentBounds: SnapRect, zoomFactor: number) =>
      ({
        isDestroyed: () => false,
        isVisible: () => true,
        getContentBounds: () => contentBounds,
        webContents: {
          getZoomFactor: () => zoomFactor,
          executeJavaScript: async (script: string) =>
            new Function("document", "window", `return ${script}`)(document, window),
        },
      }) as unknown as Electron.BrowserWindow;

    let hitTarget: Element | null = null;
    Object.defineProperty(document, "elementFromPoint", {
      value: vi.fn(() => hitTarget),
      configurable: true,
    });

    // 1) Scroll container clipping + zoomFactor 1.25 + tiny sliver omission + short body propagation.
    document.body.style.overflow = "hidden";
    document.body.getBoundingClientRect = () => makeRect(0, 0, 960, 100);
    document.body.innerHTML = `
      <div id="scroller" style="overflow-y: auto; position: relative;">
        <article id="clipped-msg" role="article" aria-label="Long reply"></article>
        <article id="sliver-msg" role="article" aria-label="Tiny sliver"></article>
      </div>
      <div id="below-short-body" role="article" aria-label="Below short body"></div>
    `;
    const scroller = document.getElementById("scroller") as HTMLElement;
    const clippedMsg = document.getElementById("clipped-msg") as HTMLElement;
    const sliverMsg = document.getElementById("sliver-msg") as HTMLElement;
    const belowShortBody = document.getElementById("below-short-body") as HTMLElement;
    scroller.getBoundingClientRect = () => makeRect(60, 44, 800, 496);
    clippedMsg.getBoundingClientRect = () => makeRect(20, -80, 860, 700);
    sliverMsg.getBoundingClientRect = () => makeRect(100, 530, 300, 120);
    belowShortBody.getBoundingClientRect = () => makeRect(100, 150, 200, 100);

    const zoomedWin = makeOwnWindow({ x: 100, y: 50, width: 1200, height: 800 }, 1.25);
    hitTarget = clippedMsg;
    const msgBounds = (await probeOwnElectronWindowDom(zoomedWin, 400, 300)).find(
      (item) => item.label === "Long reply",
    )?.bounds;
    expect(msgBounds).toEqual({ x: 175, y: 105, width: 1000, height: 620 });

    hitTarget = sliverMsg;
    expect(
      (await probeOwnElectronWindowDom(zoomedWin, 300, 715)).find(
        (item) => item.label === "Tiny sliver",
      ),
    ).toBeUndefined();

    // Short body overflow propagates to viewport when html is overflow: visible, so y=150..250 stays intact.
    const unitWin = makeOwnWindow({ x: 0, y: 0, width: 960, height: 640 }, 1);
    hitTarget = belowShortBody;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 150, 200)).find(
        (item) => item.label === "Below short body",
      )?.bounds,
    ).toEqual({ x: 100, y: 150, width: 200, height: 100 });

    // 2) will-change: transform, individual translate, and content-visibility: auto clip fixed children.
    document.body.style.overflow = "";
    for (const [label, containerStyle] of [
      ["WillChange fixed", "overflow: hidden; will-change: transform;"],
      ["Translate fixed", "overflow: hidden; translate: 10px 0px;"],
      ["ContentVis fixed", "content-visibility: auto;"],
    ] as const) {
      document.body.innerHTML = `<div id="cb" style="${containerStyle}"><div id="fx" role="dialog" aria-label="${label}" style="position: fixed;"></div></div>`;
      const cb = document.getElementById("cb") as HTMLElement;
      const fx = document.getElementById("fx") as HTMLElement;
      cb.getBoundingClientRect = () => makeRect(50, 100, 300, 120); // bottom = 220
      fx.getBoundingClientRect = () => makeRect(60, 120, 200, 200); // extends to 320
      hitTarget = fx;
      const res = (await probeOwnElectronWindowDom(unitWin, 120, 150)).find(
        (item) => item.label === label,
      );
      expect(res?.bounds).toEqual({ x: 60, y: 120, width: 200, height: 100 });
    }

    // 3) Scaled container (scale 0.5) with 20px border scales border/client box to [110..190], not [120..180].
    document.body.innerHTML = `
      <div id="scaled" style="overflow: hidden; border: 20px solid black; transform: scale(0.5);">
        <div id="inner" role="article" aria-label="Scaled child"></div>
      </div>
    `;
    const scaled = document.getElementById("scaled") as HTMLElement;
    const inner = document.getElementById("inner") as HTMLElement;
    scaled.getBoundingClientRect = () => makeRect(100, 100, 100, 100);
    Object.defineProperty(scaled, "offsetWidth", { value: 200, configurable: true });
    Object.defineProperty(scaled, "offsetHeight", { value: 200, configurable: true });
    Object.defineProperty(scaled, "clientLeft", { value: 20, configurable: true });
    Object.defineProperty(scaled, "clientTop", { value: 20, configurable: true });
    Object.defineProperty(scaled, "clientWidth", { value: 160, configurable: true });
    Object.defineProperty(scaled, "clientHeight", { value: 160, configurable: true });
    inner.getBoundingClientRect = () => makeRect(100, 100, 100, 100);
    hitTarget = inner;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 150, 150)).find(
        (item) => item.label === "Scaled child",
      )?.bounds,
    ).toEqual({ x: 110, y: 110, width: 80, height: 80 });

    // 4) overflow: clip with overflow-clip-margin expands clip bounds beyond padding box.
    document.body.innerHTML = `
      <div id="clipbox" style="overflow: clip; overflow-clip-margin: 15px;">
        <div id="overflowing" role="article" aria-label="Clip margin child"></div>
      </div>
    `;
    const clipbox = document.getElementById("clipbox") as HTMLElement;
    const overflowing = document.getElementById("overflowing") as HTMLElement;
    clipbox.getBoundingClientRect = () => makeRect(100, 100, 100, 100);
    overflowing.getBoundingClientRect = () => makeRect(70, 70, 160, 160);
    hitTarget = overflowing;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 150, 150)).find(
        (item) => item.label === "Clip margin child",
      )?.bounds,
    ).toEqual({ x: 85, y: 85, width: 130, height: 130 });

    // 5) Rotated 90deg and mirrored scaleX(-1) containers map asymmetric borders to the rotated/flipped sides.
    document.body.innerHTML = `
      <div id="rot" style="overflow: hidden; border-top: 40px solid black; border-right: 15px solid black; border-bottom: 10px solid black; border-left: 5px solid black; transform: rotate(90deg);">
        <div id="rot-child" role="article" aria-label="Rotated child"></div>
      </div>
    `;
    const rot = document.getElementById("rot") as HTMLElement;
    const rotChild = document.getElementById("rot-child") as HTMLElement;
    rot.getBoundingClientRect = () => makeRect(100, 100, 150, 200);
    Object.defineProperty(rot, "offsetWidth", { value: 200, configurable: true });
    Object.defineProperty(rot, "offsetHeight", { value: 150, configurable: true });
    Object.defineProperty(rot, "clientLeft", { value: 5, configurable: true });
    Object.defineProperty(rot, "clientTop", { value: 40, configurable: true });
    Object.defineProperty(rot, "clientWidth", { value: 180, configurable: true });
    Object.defineProperty(rot, "clientHeight", { value: 100, configurable: true });
    rotChild.getBoundingClientRect = () => makeRect(90, 90, 170, 220);
    hitTarget = rotChild;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 150, 150)).find(
        (item) => item.label === "Rotated child",
      )?.bounds,
    ).toEqual({ x: 110, y: 105, width: 100, height: 180 });

    document.body.innerHTML = `
      <div id="mir" style="overflow: hidden; border-left: 30px solid black; transform: scaleX(-1);">
        <div id="mir-child" role="article" aria-label="Mirrored child"></div>
      </div>
    `;
    const mir = document.getElementById("mir") as HTMLElement;
    const mirChild = document.getElementById("mir-child") as HTMLElement;
    mir.getBoundingClientRect = () => makeRect(100, 100, 200, 100);
    Object.defineProperty(mir, "offsetWidth", { value: 200, configurable: true });
    Object.defineProperty(mir, "offsetHeight", { value: 100, configurable: true });
    Object.defineProperty(mir, "clientLeft", { value: 30, configurable: true });
    Object.defineProperty(mir, "clientTop", { value: 0, configurable: true });
    Object.defineProperty(mir, "clientWidth", { value: 170, configurable: true });
    Object.defineProperty(mir, "clientHeight", { value: 100, configurable: true });
    mirChild.getBoundingClientRect = () => makeRect(80, 100, 240, 100);
    hitTarget = mirChild;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 150, 150)).find(
        (item) => item.label === "Mirrored child",
      )?.bounds,
    ).toEqual({ x: 100, y: 100, width: 170, height: 100 });

    // 6) html { contain: style } prevents short body overflow from propagating to viewport.
    document.documentElement.style.contain = "style";
    document.body.style.overflow = "hidden";
    document.body.getBoundingClientRect = () => makeRect(0, 0, 960, 100);
    document.body.innerHTML = `<div id="contained-body-child" role="article" aria-label="Contained body child"></div>`;
    const containedChild = document.getElementById("contained-body-child") as HTMLElement;
    containedChild.getBoundingClientRect = () => makeRect(20, 0, 200, 200);
    hitTarget = containedChild;
    expect(
      (await probeOwnElectronWindowDom(unitWin, 50, 50)).find(
        (item) => item.label === "Contained body child",
      )?.bounds,
    ).toEqual({ x: 20, y: 0, width: 200, height: 100 });
  });
});
