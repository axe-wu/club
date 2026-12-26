import * as NodeEvents from "node:events";

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, vi } from "vite-plus/test";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const ipcListeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();

class FakeWorkerProcess extends NodeEvents.EventEmitter {
  retry = false;
  uiaHung = false;
  axTrusted = true;
  targetDenied = false;
  killed = false;
  readonly sent: unknown[] = [];

  send(message: unknown) {
    this.sent.push(message);
    if (
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      (message as { readonly type?: unknown }).type === "probe"
    ) {
      const probeMsg = message as unknown as {
        readonly id: number;
        readonly x: number;
        readonly y: number;
      };
      queueMicrotask(() => {
        this.emit("message", {
          type: "probe-result",
          id: probeMsg.id,
          retry: this.retry,
          uiaHung: this.uiaHung,
          axTrusted: this.axTrusted,
          targetDenied: this.targetDenied,
          window: {
            windowId: 4242,
            pid: 99999,
            ownerName: "Safari",
            title: "Docs",
            appPath: "/Applications/Safari.app",
            bounds: { x: 100, y: 120, width: 900, height: 640 },
          },
          elements: [
            {
              bounds: { x: 200, y: 300, width: 400, height: 120 },
              role: "group",
              label: "Article",
            },
          ],
        });
      });
    }
    return true;
  }

  kill() {
    this.killed = true;
    this.emit("exit", 0);
    return true;
  }
}

let latestWorker: FakeWorkerProcess | null = null;

vi.mock("node:child_process", () => ({
  fork: vi.fn(() => {
    const worker = new FakeWorkerProcess();
    latestWorker = worker;
    queueMicrotask(() => {
      worker.emit("message", { type: "ready" });
    });
    return worker;
  }),
  execFile: vi.fn(
    (_cmd: string, _args: unknown, _opts: unknown, cb?: (err: Error | null) => void) => {
      cb?.(new Error("mocked execFile"));
    },
  ),
}));

const screenToDipRect = vi.hoisted(() => vi.fn((_win: unknown, rect: Electron.Rectangle) => rect));
const hostTrust = vi.hoisted(() => vi.fn(() => true));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      let set = ipcListeners.get(channel);
      if (!set) {
        set = new Set();
        ipcListeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      ipcListeners.get(channel)?.delete(listener);
    },
  },
  app: {
    getFileIcon: vi.fn(async () => ({ isEmpty: () => true, toDataURL: () => "" })),
  },
  screen: {
    dipToScreenPoint: (pt: { x: number; y: number }) => pt,
    screenToDipRect,
  },
  systemPreferences: {
    isTrustedAccessibilityClient: hostTrust,
    getMediaAccessStatus: () => "granted",
  },
  desktopCapturer: {
    getSources: vi.fn(async () => []),
  },
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => true }),
  },
}));

import type * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL,
  QUICK_COMPOSER_SNAP_CANCEL_CHANNEL,
  QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL,
  QUICK_COMPOSER_SNAP_HOVER_CHANNEL,
  QUICK_COMPOSER_SNAP_PROBE_CHANNEL,
} from "../ipc/channels.ts";
import { createQuickComposerSnapSession } from "./QuickComposerSnapSession.ts";
import type {
  SnapOverlayExternalHoverUpdate,
  SnapOverlayHoverUpdate,
  SnapOverlaySnapshot,
  SnapRect,
} from "./snapPickerProtocol.ts";

class FakeOverlayWindow extends NodeEvents.EventEmitter {
  destroyed = false;
  visible = false;
  focused = false;
  contentBounds: SnapRect;
  readonly sent: Array<{ readonly channel: string; readonly payload: unknown }> = [];
  private readonly channelWaiters = new Map<string, Array<(payload: unknown) => void>>();
  private onShowInactive: (() => void) | undefined;
  private onLoadUrl: (() => Promise<void> | void) | undefined;

  readonly webContents = Object.assign(new NodeEvents.EventEmitter(), {
    mainFrame: {},
    setWindowOpenHandler: vi.fn(),
    send: (channel: string, payload: unknown) => {
      this.sent.push({ channel, payload });
      const waiters = this.channelWaiters.get(channel);
      if (waiters && waiters.length > 0) {
        this.channelWaiters.delete(channel);
        for (const resolve of waiters) resolve(payload);
      }
    },
  });

  waitForSend(channel: string): Promise<unknown> {
    const existing = this.sent.find((entry) => entry.channel === channel);
    if (existing) return Promise.resolve(existing.payload);
    return new Promise((resolve) => {
      const list = this.channelWaiters.get(channel) ?? [];
      list.push(resolve);
      this.channelWaiters.set(channel, list);
    });
  }

  constructor(
    initialBounds: SnapRect,
    hooks?: {
      readonly onShowInactive?: () => void;
      readonly onLoadUrl?: () => Promise<void> | void;
    },
  ) {
    super();
    this.contentBounds = { ...initialBounds };
    this.onShowInactive = hooks?.onShowInactive;
    this.onLoadUrl = hooks?.onLoadUrl;
  }

  isDestroyed() {
    return this.destroyed;
  }

  isVisible() {
    return this.visible;
  }

  isFocused() {
    return this.focused;
  }

  getContentBounds() {
    return { ...this.contentBounds };
  }

  setAlwaysOnTop = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  getMediaSourceId = () => "window:777:0";

  setBounds(rect: SnapRect) {
    // Simulate macOS notch menu bar clamping once visible: AppKit keeps y at >= 37.
    if (this.visible && rect.y < 37) {
      this.contentBounds = {
        x: rect.x,
        y: 37,
        width: rect.width,
        height: rect.height - 37,
      };
      return;
    }
    this.contentBounds = { ...rect };
  }

  async loadURL(_url: string) {
    await this.onLoadUrl?.();
  }

  showInactive() {
    this.visible = true;
    this.onShowInactive?.();
  }

  hide() {
    this.visible = false;
  }

  destroy() {
    this.destroyed = true;
    this.visible = false;
  }
}

describe("QuickComposerSnapSession", () => {
  beforeEach(() => {
    ipcHandlers.clear();
    ipcListeners.clear();
    latestWorker = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const windowsSession = Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const bounds = { x: 0, y: 0, width: 1470, height: 956 };
    const overlay = new FakeOverlayWindow(bounds);
    const session = createQuickComposerSnapSession({
      platform: "win32",
      electronWindow: {
        create: () => Effect.succeed(overlay),
        main: Effect.succeedNone,
      } as unknown as typeof ElectronWindow.ElectronWindow.Service,
      isDark: async () => false,
      getCursorDisplayBounds: () => bounds,
      getCursorPoint: () => ({ x: 150, y: 170 }),
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The session runs effects from Electron callbacks.
      runPromise: Effect.runPromiseWith(context),
    });
    return { overlay, session };
  });
  effectIt.live(
    "recycles a hung Windows UIA worker on demand and limits restarts across probes",
    () =>
      Effect.gen(function* () {
        const { overlay, session } = yield* windowsSession;
        yield* Effect.promise(async () => {
          try {
            await session.startLive({
              excludeWindowIds: [],
              isPointOverComposer: () => false,
              onCaptureStart: () => undefined,
              onResult: () => undefined,
            });
            await overlay.waitForSend(QUICK_COMPOSER_SNAP_HOVER_CHANNEL);
            const event = {
              sender: overlay.webContents,
              senderFrame: overlay.webContents.mainFrame,
            };
            const probe = () =>
              ipcHandlers.get(QUICK_COMPOSER_SNAP_PROBE_CHANNEL)!(event, {
                x: 150,
                y: 170,
              }) as Promise<SnapOverlayHoverUpdate>;
            const now = vi.spyOn(performance, "now").mockReturnValue(1000);
            const first = latestWorker!;
            first.uiaHung = true;
            expect((await probe()).candidates.length).toBeGreaterThan(0);
            expect(first.killed).toBe(true);
            expect(latestWorker).toBe(first);
            await probe();
            const second = latestWorker!;
            expect(second).not.toBe(first);
            second.uiaHung = true;
            now.mockReturnValue(2999);
            expect((await probe()).candidates.length).toBeGreaterThan(0);
            expect(second.killed).toBe(false);
            now.mockReturnValue(3000);
            await probe();
            expect(second.killed).toBe(true);
          } finally {
            session.dispose();
          }
        });
      }),
  );
  effectIt.live(
    "anchors Windows UIA rectangles to the overlay, retries without movement and enables click rechecks",
    () =>
      Effect.gen(function* () {
        const { overlay, session } = yield* windowsSession;
        yield* Effect.promise(async () => {
          try {
            screenToDipRect.mockImplementation((_win, rect) => ({
              x: rect.x / 2,
              y: rect.y / 2,
              width: rect.width / 2,
              height: rect.height / 2,
            }));
            await session.startLive({
              excludeWindowIds: [],
              isPointOverComposer: () => false,
              onCaptureStart: () => undefined,
              onResult: () => undefined,
            });
            await overlay.waitForSend(QUICK_COMPOSER_SNAP_HOVER_CHANNEL);
            const event = {
              sender: overlay.webContents,
              senderFrame: overlay.webContents.mainFrame,
            };
            expect(
              await ipcHandlers.get(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL)!(event),
            ).toMatchObject({ recheckClick: true });
            const worker = latestWorker!;
            worker.retry = true;
            const result = (await ipcHandlers.get(QUICK_COMPOSER_SNAP_PROBE_CHANNEL)!(event, {
              x: 150,
              y: 170,
            })) as SnapOverlayHoverUpdate;
            worker.retry = false;
            expect(result.candidates[0]?.bounds).toEqual({
              x: 100,
              y: 150,
              width: 200,
              height: 60,
            });
            expect(screenToDipRect).toHaveBeenCalledWith(overlay, {
              x: 200,
              y: 300,
              width: 400,
              height: 120,
            });
            expect(result.accessibilityUnavailable).toBeUndefined();
            const before = worker.sent.length;
            await vi.waitFor(() => expect(worker.sent.length).toBeGreaterThan(before));
            expect(worker.sent.at(-1)).toMatchObject({ type: "probe", excludeAxPid: process.pid });
          } finally {
            screenToDipRect.mockReset();
            session.dispose();
          }
        });
      }),
  );

  effectIt.live(
    "keeps window capture and restricts Accessibility settings to the active overlay after a denied probe",
    () =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const bounds = { x: 0, y: 0, width: 1470, height: 956 };
        const overlay = new FakeOverlayWindow(bounds);
        const openAccessibilitySettings = vi.fn(async () => {});
        const session = createQuickComposerSnapSession({
          platform: "darwin",
          electronWindow: {
            create: () => Effect.succeed(overlay),
            main: Effect.succeedNone,
          } as unknown as typeof ElectronWindow.ElectronWindow.Service,
          isDark: async () => false,
          getCursorDisplayBounds: () => bounds,
          openAccessibilitySettings,
          // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The session runs effects from Electron callbacks.
          runPromise: Effect.runPromiseWith(context),
        });
        yield* Effect.promise(async () => {
          try {
            await session.startLive({
              excludeWindowIds: [],
              isPointOverComposer: () => false,
              onCaptureStart: () => undefined,
              onResult: () => undefined,
            });
            const event = {
              sender: overlay.webContents,
              senderFrame: overlay.webContents.mainFrame,
            };
            const cancel = [...ipcListeners.get(QUICK_COMPOSER_SNAP_CANCEL_CHANNEL)!][0]!;
            const stale = latestWorker!;
            const probe = () =>
              ipcHandlers.get(QUICK_COMPOSER_SNAP_PROBE_CHANNEL)!(event, {
                x: 300,
                y: 340,
              }) as Promise<SnapOverlayHoverUpdate>;
            hostTrust.mockReturnValueOnce(false);
            expect((await probe()).axTrusted).toBe(false);
            expect((await probe()).axTrusted).toBe(true);
            stale.axTrusted = false;
            stale.targetDenied = true;
            expect((await probe()).axTrusted).toBe(false);
            expect(stale.killed).toBe(false);
            stale.targetDenied = false;
            const result = await probe();
            expect(stale.killed).toBe(true);
            expect(result.axTrusted).toBe(false);
            expect(result.candidates.map((c) => c.windowId)).toEqual([4242]);
            cancel({ ...event, senderFrame: {} }, "open-accessibility");
            expect(openAccessibilitySettings).not.toHaveBeenCalled();
            cancel(event, "open-accessibility");
            cancel(event, "open-accessibility");
            expect(openAccessibilitySettings).toHaveBeenCalledTimes(1);
          } finally {
            session.dispose();
          }
        });
      }),
  );

  effectIt.live(
    "syncs live overlayBounds after showInactive macOS notch clamping, on move/resize, and on hover/probe",
    () =>
      Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- createQuickComposerSnapSession requires a runPromise callback to invoke ElectronWindow effects from IPC handlers.
        const runPromise = Effect.runPromiseWith(context);
        const displayBounds: SnapRect = { x: 0, y: 0, width: 1470, height: 956 };
        let initBeforeShow: SnapOverlaySnapshot | null = null;
        let fakeOverlay: FakeOverlayWindow | null = null;

        const electronWindow = {
          create: () =>
            Effect.sync(() => {
              fakeOverlay = new FakeOverlayWindow(displayBounds, {
                onLoadUrl: async () => {
                  // Simulate renderer invoking getInit() during DOMContentLoaded while show: false.
                  const getInit = ipcHandlers.get(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL);
                  expect(getInit).toBeDefined();
                  initBeforeShow = (await getInit!({
                    sender: fakeOverlay!.webContents,
                    senderFrame: fakeOverlay!.webContents.mainFrame,
                  })) as SnapOverlaySnapshot;
                },
                onShowInactive: () => {
                  // Simulate macOS AppKit pushing panel window below notch / menu bar (37px).
                  fakeOverlay!.contentBounds = { x: 0, y: 37, width: 1470, height: 919 };
                },
              });
              return fakeOverlay as unknown as Electron.BrowserWindow;
            }),
          main: Effect.succeedNone,
        } as unknown as typeof ElectronWindow.ElectronWindow.Service;

        const session = createQuickComposerSnapSession({
          platform: "darwin",
          electronWindow,
          isDark: async () => true,
          getCursorDisplayBounds: () => displayBounds,
          getCursorPoint: () => ({ x: 300, y: 340 }),
          runPromise,
        });

        yield* Effect.promise(async () => {
          await session.startLive({
            excludeWindowIds: [],
            isPointOverComposer: () => false,
            onCaptureStart: () => undefined,
            onResult: () => undefined,
          });
          const hoverPayload = (await fakeOverlay!.waitForSend(
            QUICK_COMPOSER_SNAP_HOVER_CHANNEL,
          )) as SnapOverlayExternalHoverUpdate;

          // Pre-show init observed stale y=0 before AppKit constrained the panel.
          expect(initBeforeShow!.overlayBounds).toEqual({ x: 0, y: 0, width: 1470, height: 956 });

          // Immediately after showInactive(), live clamped bounds (y=37) are published on all channels.
          const boundsEvents = fakeOverlay!.sent.filter(
            (entry) => entry.channel === QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL,
          );
          expect(boundsEvents.at(-1)?.payload).toEqual({ x: 0, y: 37, width: 1470, height: 919 });
          expect(hoverPayload.overlayBounds).toEqual({ x: 0, y: 37, width: 1470, height: 919 });
          expect(hoverPayload.candidates[0]?.bounds).toEqual({
            x: 200,
            y: 300,
            width: 400,
            height: 120,
          });

          const probeHandler = ipcHandlers.get(QUICK_COMPOSER_SNAP_PROBE_CHANNEL);
          const probeResult = (await probeHandler!(
            {
              sender: fakeOverlay!.webContents,
              senderFrame: fakeOverlay!.webContents.mainFrame,
            },
            { x: 300, y: 340 },
          )) as SnapOverlayHoverUpdate;
          expect(probeResult.overlayBounds).toEqual({ x: 0, y: 37, width: 1470, height: 919 });

          // Subsequent AppKit move/resize pushes updated bounds and detaches cleanly on stop.
          fakeOverlay!.contentBounds = { x: 0, y: 44, width: 1470, height: 912 };
          fakeOverlay!.emit("move");
          const updatedBoundsEvents = fakeOverlay!.sent.filter(
            (entry) => entry.channel === QUICK_COMPOSER_SNAP_BOUNDS_CHANNEL,
          );
          expect(updatedBoundsEvents.at(-1)?.payload).toEqual({
            x: 0,
            y: 44,
            width: 1470,
            height: 912,
          });

          // An outstanding denial from this overlay cannot dispose the next session's worker.
          const previousWorker = latestWorker!;
          previousWorker.axTrusted = false;
          const outstanding = probeHandler!(
            { sender: fakeOverlay!.webContents, senderFrame: fakeOverlay!.webContents.mainFrame },
            { x: 300, y: 340 },
          );
          session.stop();
          await outstanding;
          expect(previousWorker.killed).toBe(false);
          expect(fakeOverlay!.listenerCount("move")).toBe(0);
          expect(fakeOverlay!.listenerCount("resize")).toBe(0);
          expect(ipcHandlers.has(QUICK_COMPOSER_SNAP_GET_INIT_CHANNEL)).toBe(false);
          session.dispose();
          expect(latestWorker?.killed).toBe(true);
        });
      }),
  );
});
