import * as NodeEvents from "node:events";

import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_QUICK_COMPOSER_SHORTCUT,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ThreadId,
  type ClientSettings,
  type QuickComposerHostSendRequest,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const ipcListeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();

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
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  BrowserWindow: {
    getFocusedWindow: () => null,
  },
  app: {
    hide: vi.fn(),
  },
  Notification: {
    isSupported: () => false,
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL,
  QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL,
  QUICK_COMPOSER_WINDOW_HIDE_CHANNEL,
  QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL,
  QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL,
  QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import {
  DesktopQuickComposer,
  makeWithHooks,
  type QuickComposerRuntimeHooks,
} from "./DesktopQuickComposer.ts";
import { materializeAttachmentsForHost } from "./quickComposerAttachments.ts";
import { quickComposerOwnAgentKey } from "./quickComposerState.ts";

class FakeWebContents extends NodeEvents.EventEmitter {
  readonly id: number;
  readonly mainFrame = {};
  readonly sent: Array<{ readonly channel: string; readonly args: readonly unknown[] }> = [];
  private readonly channelWaiters = new Map<string, Array<(args: readonly unknown[]) => void>>();
  windowOpenHandler: unknown = null;

  constructor(id: number) {
    super();
    this.id = id;
  }

  send(channel: string, ...args: unknown[]) {
    this.sent.push({ channel, args });
    const waiters = this.channelWaiters.get(channel);
    if (waiters && waiters.length > 0) {
      this.channelWaiters.delete(channel);
      for (const resolve of waiters) resolve(args);
    }
  }

  waitForSend(channel: string, afterCount = 0): Promise<readonly unknown[]> {
    const matching = this.sent.filter((entry) => entry.channel === channel);
    if (matching.length > afterCount) return Promise.resolve(matching[afterCount]!.args);
    return new Promise((resolve) => {
      const list = this.channelWaiters.get(channel) ?? [];
      list.push(resolve);
      this.channelWaiters.set(channel, list);
    });
  }

  setWindowOpenHandler(handler: unknown) {
    this.windowOpenHandler = handler;
  }

  isLoadingMainFrame() {
    return false;
  }

  isDestroyed() {
    return false;
  }
}

class FakeBrowserWindow extends NodeEvents.EventEmitter {
  readonly webContents: FakeWebContents;
  destroyed = false;
  visible = false;
  focused = false;
  bounds = { x: 0, y: 0, width: 640, height: 188 };
  alwaysOnTopCalls: Array<[boolean, string | undefined]> = [];
  visibleOnAllWorkspacesCalls: Array<[boolean, unknown]> = [];
  loadedUrls: string[] = [];

  constructor(id: number) {
    super();
    this.webContents = new FakeWebContents(id);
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

  show() {
    this.visible = true;
  }

  hide() {
    this.visible = false;
    this.focused = false;
  }

  focus() {
    this.focused = true;
  }

  blur() {
    this.focused = false;
  }

  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }

  getBounds() {
    return { ...this.bounds };
  }

  setBounds(next: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...next };
  }

  setAlwaysOnTop(flag: boolean, level?: string) {
    this.alwaysOnTopCalls.push([flag, level]);
  }

  setVisibleOnAllWorkspaces(visible: boolean, options?: unknown) {
    this.visibleOnAllWorkspacesCalls.push([visible, options]);
  }

  async loadURL(url: string) {
    this.loadedUrls.push(url);
  }
}

function createHarness(options?: {
  readonly platform?: NodeJS.Platform;
  readonly initialSettings?: ClientSettings;
  readonly registerShortcutResult?: boolean;
  readonly hooks?: Partial<QuickComposerRuntimeHooks>;
}) {
  const platform = options?.platform ?? "darwin";
  const mainWindow = new FakeBrowserWindow(1);
  const createdAuxiliaryWindows: FakeBrowserWindow[] = [];
  const registeredShortcuts = new Map<string, () => void>();
  const notifications: Array<{
    readonly title: string;
    readonly body: string;
    readonly onClick: () => void;
  }> = [];
  const notificationWaiters: Array<
    (notification: {
      readonly title: string;
      readonly body: string;
      readonly onClick: () => void;
    }) => void
  > = [];
  let appFocusedBeforeOpen = false;
  let hideAppCalls = 0;
  let activateMainCalls = 0;
  const hooks: QuickComposerRuntimeHooks = {
    registerShortcut: (accelerator, callback) => {
      if (options?.registerShortcutResult === false) return false;
      registeredShortcuts.set(accelerator, callback);
      return true;
    },
    unregisterShortcut: (accelerator) => {
      registeredShortcuts.delete(accelerator);
    },
    probeShortcut: (accelerator) =>
      registeredShortcuts.has(accelerator)
        ? { available: false, message: "occupied" }
        : { available: true, message: null },
    getCursorDisplayWorkArea: () => ({ x: 100, y: 50, width: 1440, height: 900 }),
    isAnyAppWindowFocused: () => appFocusedBeforeOpen,
    hideApp: () => {
      hideAppCalls += 1;
    },
    showNotification: (notification) => {
      notifications.push(notification);
      while (notificationWaiters.length > 0) {
        notificationWaiters.shift()!(notification);
      }
    },
    inspectLocalPaths: async () => ({ attachments: [], warning: null }),
    materializeForHost: async (attachments) => attachments,
    pickSnapAttachment: async () => null,
    ...options?.hooks,
  };

  const layer = Layer.effect(DesktopQuickComposer, makeWithHooks(hooks)).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform,
          stateDir: "/tmp/club-test",
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        DesktopState.layer,
        DesktopClientSettings.layerTest(
          Option.some(options?.initialSettings ?? DEFAULT_CLIENT_SETTINGS),
        ),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          activate: Effect.sync(() => {
            activateMainCalls += 1;
          }),
          ensureMain: Effect.succeed(mainWindow as unknown as Electron.BrowserWindow),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          create: (
            _opts: Electron.BrowserWindowConstructorOptions,
            behavior?: { readonly auxiliary?: boolean },
          ) =>
            Effect.sync(() => {
              expect(behavior?.auxiliary).toBe(true);
              const win = new FakeBrowserWindow(100 + createdAuxiliaryWindows.length);
              createdAuxiliaryWindows.push(win);
              return win as unknown as Electron.BrowserWindow;
            }),
          main: Effect.succeedSome(mainWindow as unknown as Electron.BrowserWindow),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(ElectronTheme.ElectronTheme, {
          shouldUseDarkColors: Effect.succeed(true),
          setSource: () => Effect.void,
          onUpdated: () => Effect.void,
        }),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFiles: () => Effect.succeed([]),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
      ),
    ),
  );

  return {
    layer,
    mainWindow,
    createdAuxiliaryWindows,
    registeredShortcuts,
    notifications,
    setAppFocusedBeforeOpen: (value: boolean) => {
      appFocusedBeforeOpen = value;
    },
    getHideAppCalls: () => hideAppCalls,
    getActivateMainCalls: () => activateMainCalls,
    waitForNotification: () =>
      notifications.length > 0
        ? Effect.succeed(notifications[notifications.length - 1]!)
        : Effect.promise(
            () =>
              new Promise<{
                readonly title: string;
                readonly body: string;
                readonly onClick: () => void;
              }>((resolve) => {
                notificationWaiters.push(resolve);
              }),
          ),
  };
}

describe("DesktopQuickComposer", () => {
  beforeEach(() => {
    ipcHandlers.clear();
    ipcListeners.clear();
  });

  effectIt.effect(
    "registers the default global shortcut, opens an auxiliary floating window without activating main, and restores focus on hide",
    () => {
      const harness = createHarness({ platform: "darwin" });
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;

        const state = yield* service.state;
        expect(state.enabled).toBe(true);
        expect(state.shortcutRegistered).toBe(true);
        expect(harness.registeredShortcuts.has("Alt+Shift+Space")).toBe(true);
        expect(harness.createdAuxiliaryWindows).toHaveLength(0);

        // Open while another external app had focus.
        harness.setAppFocusedBeforeOpen(false);
        yield* service.open;

        expect(harness.createdAuxiliaryWindows).toHaveLength(1);
        expect(harness.getActivateMainCalls()).toBe(0);
        const aux = harness.createdAuxiliaryWindows[0]!;
        expect(aux.isVisible()).toBe(true);
        expect(aux.isFocused()).toBe(true);
        expect(aux.alwaysOnTopCalls[0]).toEqual([true, "screen-saver"]);
        expect(aux.visibleOnAllWorkspacesCalls[0]).toEqual([
          true,
          { visibleOnFullScreen: true, skipTransformProcessType: true },
        ]);

        // Reject untrusted sender on window IPC.
        const getSnapshotHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL)!;
        const unauthorizedError = yield* Effect.promise(() =>
          Promise.resolve()
            .then(() =>
              getSnapshotHandler({ sender: harness.mainWindow.webContents, senderFrame: {} }),
            )
            .then(
              () => null,
              (error: unknown) => error,
            ),
        );
        expect(unauthorizedError).toBeInstanceOf(Error);
        expect((unauthorizedError as Error).message).toContain("Unauthorized");

        // Pressing Esc (hide IPC) hides the floating window and calls app.hide() to return focus to the previous app.
        for (const listener of ipcListeners.get(QUICK_COMPOSER_WINDOW_HIDE_CHANNEL) ?? []) {
          listener({ sender: aux.webContents, senderFrame: aux.webContents.mainFrame });
        }
        yield* Effect.yieldNow;
        expect(aux.isVisible()).toBe(false);
        expect(harness.getHideAppCalls()).toBe(1);

        // Opening while Club itself was already focused must NOT call app.hide() on dismiss.
        harness.setAppFocusedBeforeOpen(true);
        yield* service.open;
        expect(aux.isVisible()).toBe(true);
        yield* service.toggle;
        expect(aux.isVisible()).toBe(false);
        expect(harness.getHideAppCalls()).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  effectIt.effect("rejects a saved Hub target without sending or hiding the draft", () => {
    const harness = createHarness();
    return Effect.gen(function* () {
      const service = yield* DesktopQuickComposer;

      yield* service.initialize;
      yield* service.open;

      const aux = harness.createdAuxiliaryWindows[0]!;
      const submitHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL)!;
      const response = (yield* Effect.promise(() =>
        Promise.resolve(
          submitHandler(
            { sender: aux.webContents, senderFrame: aux.webContents.mainFrame },
            {
              targetKey: "hub_room:room-1",
              agentAction: "dm",
              text: "Ship it!",
              attachments: [],
            },
          ),
        ),
      )) as { accepted: boolean };

      expect(response.accepted).toBe(false);
      expect(aux.isVisible()).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  effectIt.effect(
    "routes own-agent task creation through the main window host broker and completes with navigation",
    () => {
      const harness = createHarness();
      const envId = EnvironmentId.make("env-local");
      const threadId = ThreadId.make("task-thread-9");
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;
        yield* service.setHostReady(true);
        yield* service.publishOwnAgents([
          {
            environmentId: envId,
            agentId: "agent-alpha",
            name: "Alpha",
            avatarUrl: null,
            ready: true,
          },
        ]);
        yield* service.open;

        const aux = harness.createdAuxiliaryWindows[0]!;
        const submitHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL)!;
        const accepted = (yield* Effect.promise(() =>
          Promise.resolve(
            submitHandler(
              { sender: aux.webContents, senderFrame: aux.webContents.mainFrame },
              {
                targetKey: quickComposerOwnAgentKey(envId, "agent-alpha"),
                agentAction: "task",
                text: "Audit the API timeout",
                attachments: [],
              },
            ),
          ),
        )) as { accepted: boolean };
        expect(accepted.accepted).toBe(true);

        const hostRequestArgs = yield* Effect.promise(() =>
          harness.mainWindow.webContents.waitForSend(QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL),
        );
        const request = hostRequestArgs[0] as QuickComposerHostSendRequest;
        expect(request.action).toBe("task");
        expect(request.agentId).toBe("agent-alpha");
        expect(request.text).toBe("Audit the API timeout");

        const completeDeferred = yield* Deferred.make<void>();
        yield* service.completeHostSend({
          requestId: request.requestId,
          ok: true,
          navigationTarget: {
            kind: "thread",
            environmentId: envId,
            threadId,
          },
          title: "Task created for Alpha",
          body: "Audit the API timeout",
        });
        yield* Deferred.succeed(completeDeferred, undefined);

        const notification = yield* harness.waitForNotification();
        expect(notification.title).toBe("Task created for Alpha");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  effectIt.effect("unregisters global shortcut when disabled via configure", () => {
    const harness = createHarness();
    return Effect.gen(function* () {
      const service = yield* DesktopQuickComposer;
      yield* service.initialize;
      expect(harness.registeredShortcuts.size).toBe(1);

      yield* service.configure({
        ...DEFAULT_CLIENT_SETTINGS,
        quickComposerEnabled: false,
      });
      expect(harness.registeredShortcuts.size).toBe(0);
      const state = yield* service.state;
      expect(state.enabled).toBe(false);
      expect(state.shortcutRegistered).toBe(false);

      // Re-enabling with a new shortcut registers the new accelerator.
      yield* service.configure({
        ...DEFAULT_CLIENT_SETTINGS,
        quickComposerEnabled: true,
        quickComposerShortcut: {
          ...DEFAULT_QUICK_COMPOSER_SHORTCUT,
          key: "k",
        },
      });
      expect(harness.registeredShortcuts.has("Alt+Shift+K")).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  effectIt.effect(
    "rejects forged attachment filePaths, invalid submission schemas, and oversized base64 payloads",
    () => {
      const harness = createHarness();
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;
        const environmentId = EnvironmentId.make("env-local");
        yield* service.publishOwnAgents([
          { environmentId, agentId: "agent", name: "Alpha", ready: true },
        ]);
        yield* service.open;

        const aux = harness.createdAuxiliaryWindows[0]!;
        const submitHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL)!;
        const senderEvent = { sender: aux.webContents, senderFrame: aux.webContents.mainFrame };

        // Forged local filePath not granted via native OS pickFiles dialog must be rejected.
        const forgedResult = (yield* Effect.promise(() =>
          Promise.resolve(
            submitHandler(senderEvent, {
              targetKey: quickComposerOwnAgentKey(environmentId, "agent"),
              agentAction: "dm",
              text: "exfiltrate",
              attachments: [
                {
                  id: "forged-1",
                  name: "id_rsa",
                  mimeType: "text/plain",
                  sizeBytes: 128,
                  kind: "file",
                  filePath: "/Users/victim/.ssh/id_rsa",
                },
              ],
            }),
          ),
        )) as { accepted: boolean; error?: string };
        expect(forgedResult.accepted).toBe(false);
        expect(forgedResult.error).toContain("Invalid");

        // Malformed payload (invalid agentAction) must fail schema decoding.
        const malformedResult = (yield* Effect.promise(() =>
          Promise.resolve(
            submitHandler(senderEvent, {
              targetKey: quickComposerOwnAgentKey(environmentId, "agent"),
              agentAction: "arbitrary",
              text: "hi",
              attachments: [],
            }),
          ),
        )) as { accepted: boolean; error?: string };
        expect(malformedResult.accepted).toBe(false);

        // Oversized dataBase64 payload must be rejected by materializeAttachmentsForHost.
        const oversizedBase64 = "A".repeat(
          Math.ceil((PROVIDER_SEND_TURN_MAX_FILE_BYTES * 4) / 3) + 16,
        );
        const oversizedError = yield* Effect.promise(() =>
          materializeAttachmentsForHost([
            {
              id: "big-1",
              name: "huge.bin",
              mimeType: "application/octet-stream",
              sizeBytes: 10,
              kind: "file",
              dataBase64: oversizedBase64,
            },
          ]).then(
            () => null,
            (error: unknown) => error,
          ),
        );
        expect(oversizedError).toBeInstanceOf(Error);
        expect((oversizedError as Error).message).toContain("maximum attachment size");

        // materializeAttachmentsForHost strips previewDataUrl and filePath from host IPC payload.
        const materialized = yield* Effect.promise(() =>
          materializeAttachmentsForHost([
            {
              id: "paste-1",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 4,
              kind: "image",
              dataBase64: Buffer.from("test").toString("base64"),
              previewDataUrl: "data:image/png;base64,dGVzdA==",
            },
          ]),
        );
        expect(materialized).toHaveLength(1);
        expect(materialized[0]!.previewDataUrl).toBeUndefined();
        expect(materialized[0]!.filePath).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    },
  );

  effectIt.effect(
    "synchronously prevents close when not quitting and preserves concurrent drafts during in-flight sends",
    () => {
      const harness = createHarness();
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;
        yield* service.setHostReady(true);
        yield* service.publishOwnAgents([
          {
            environmentId: EnvironmentId.make("env-local"),
            agentId: "alpha",
            name: "Alpha",
            ready: true,
          },
        ]);
        yield* service.open;

        const aux = harness.createdAuxiliaryWindows[0]!;
        let prevented = false;
        aux.emit("close", {
          preventDefault: () => {
            prevented = true;
          },
        });
        expect(prevented).toBe(true);
        expect(aux.isVisible()).toBe(false);
        expect(aux.isDestroyed()).toBe(false);

        // Reopen and submit to own_agent so delivery stays in flight awaiting host completion.
        yield* service.open;
        const submitHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL)!;
        const updateDraftListeners = ipcListeners.get(QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL)!;
        const getSnapshotHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL)!;
        const senderEvent = { sender: aux.webContents, senderFrame: aux.webContents.mainFrame };

        const firstSend = (yield* Effect.promise(() =>
          Promise.resolve(
            submitHandler(senderEvent, {
              targetKey: quickComposerOwnAgentKey("env-local", "alpha"),
              agentAction: "dm",
              text: "First in-flight message",
              attachments: [],
            }),
          ),
        )) as { accepted: boolean };
        expect(firstSend.accepted).toBe(true);

        const requestArgs = yield* Effect.promise(() =>
          harness.mainWindow.webContents.waitForSend(QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL),
        );
        const hostReq = requestArgs[0] as { requestId: string };

        // While first submission is still in flight, user starts typing a new draft.
        for (const listener of updateDraftListeners) {
          listener(senderEvent, {
            text: "Second concurrent draft",
            targetKey: quickComposerOwnAgentKey("env-local", "alpha"),
            agentAction: "dm",
            attachments: [],
          });
        }

        // Completing the first submission must NOT wipe the user's concurrent second draft.
        yield* service.completeHostSend({
          requestId: hostReq.requestId,
          ok: true,
          navigationTarget: {
            kind: "thread",
            environmentId: EnvironmentId.make("env-local"),
            threadId: ThreadId.make("alpha"),
          },
          title: "Sent to Alpha",
          body: "First in-flight message",
        });

        const snapshot = (yield* Effect.promise(() =>
          Promise.resolve(getSnapshotHandler(senderEvent)),
        )) as { draft: { text: string } };
        expect(snapshot.draft.text).toBe("Second concurrent draft");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  effectIt.effect(
    "hides composer during snap capture, preserves prior focus origin, appends snapped attachment, and surfaces errors",
    () => {
      let shouldFail = false;
      const harness = createHarness({
        hooks: {
          pickSnapAttachment: async () => {
            if (shouldFail) throw new Error("permission denied");
            // Simulate Club overlay momentarily holding focus before composer reopens.
            harness.setAppFocusedBeforeOpen(true);
            return {
              id: "snap-1",
              name: "Club-Members.png",
              mimeType: "image/png",
              sizeBytes: 128,
              kind: "image",
              dataBase64: Buffer.from("png").toString("base64"),
            };
          },
        },
      });
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;
        harness.setAppFocusedBeforeOpen(false);
        yield* service.open;

        const aux = harness.createdAuxiliaryWindows[0]!;
        const startSnapHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL)!;
        const getSnapshotHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL)!;
        const senderEvent = { sender: aux.webContents, senderFrame: aux.webContents.mainFrame };

        yield* Effect.promise(() => Promise.resolve(startSnapHandler(senderEvent)));
        expect(aux.isVisible()).toBe(true);

        const snapshot = (yield* Effect.promise(() =>
          Promise.resolve(getSnapshotHandler(senderEvent)),
        )) as { draft: { attachments: ReadonlyArray<{ name: string }>; error: string | null } };
        expect(snapshot.draft.attachments.map((item) => item.name)).toEqual(["Club-Members.png"]);
        expect(snapshot.draft.error).toBeNull();

        // Dismissing after snap must still restore focus to the original external app.
        yield* service.hide({ restoreFocus: true });
        expect(harness.getHideAppCalls()).toBe(1);

        // Capture errors surface in non-retryable draft.notice (not retryable draft.error).
        shouldFail = true;
        yield* service.open;
        yield* Effect.promise(() => Promise.resolve(startSnapHandler(senderEvent)));
        const failedSnapshot = (yield* Effect.promise(() =>
          Promise.resolve(getSnapshotHandler(senderEvent)),
        )) as { draft: { error: string | null; notice?: { message: string } | null } };
        expect(failedSnapshot.draft.error).toBeNull();
        expect(failedSnapshot.draft.notice?.message).toContain("Could not capture");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  effectIt.effect(
    "reuses the same idempotencyKey when retrying a failed task submission and rotates it after edits",
    () => {
      const harness = createHarness();
      const envId = EnvironmentId.make("env-retry");
      return Effect.gen(function* () {
        const service = yield* DesktopQuickComposer;
        yield* service.initialize;
        yield* service.setHostReady(true);
        yield* service.publishOwnAgents([
          {
            environmentId: envId,
            agentId: "agent-alpha",
            name: "Alpha",
            avatarUrl: null,
            ready: true,
          },
        ]);
        yield* service.open;

        const aux = harness.createdAuxiliaryWindows[0]!;
        const submitHandler = ipcHandlers.get(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL)!;
        const senderEvent = { sender: aux.webContents, senderFrame: aux.webContents.mainFrame };
        const attachments = [1, 2].map((taskNumber) => ({
          id: "snap-" + taskNumber,
          name: "Club-snap.png",
          mimeType: "image/png",
          kind: "image" as const,
          sizeBytes: 1,
          dataBase64: "AQ==",
          source: {
            kind: "snap-shot" as const,
            capturedAt: "2026-08-24T11:00:00.000Z",
            appName: "Club",
            windowTitle: "",
            club: {
              version: "1",
              region: { x: 0, y: 0, width: 30, height: 30 },
              taskNumber,
              threadId: "test-" + taskNumber,
            },
          },
        }));
        const submit = (text: string) =>
          Effect.promise(() =>
            Promise.resolve(
              submitHandler(senderEvent, {
                targetKey: quickComposerOwnAgentKey(envId, "agent-alpha"),
                agentAction: "task",
                text,
                attachments,
              }),
            ),
          );

        let seenHostRequests = 0;
        const nextHostRequest = () =>
          Effect.promise(async () => {
            const args = await harness.mainWindow.webContents.waitForSend(
              QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL,
              seenHostRequests,
            );
            seenHostRequests += 1;
            return args[0] as QuickComposerHostSendRequest;
          });

        // 1) First attempt fails (e.g. host timeout / window closed before ack).
        yield* submit("Audit the API timeout");
        const first = yield* nextHostRequest();
        expect(first.idempotencyKey).toBeTruthy();
        yield* service.completeHostSend({
          requestId: first.requestId,
          ok: false,
          error: "The Club window closed before finishing the send.",
        });
        yield* harness.waitForNotification();

        // 2) Retrying the restored draft sends a fresh requestId but preserves idempotencyKey.
        yield* submit("Audit the API timeout");
        const retried = yield* nextHostRequest();
        expect(retried.attachments).toEqual(attachments);
        expect(retried.requestId).not.toBe(first.requestId);
        expect(retried.idempotencyKey).toBe(first.idempotencyKey);
        yield* service.completeHostSend({
          requestId: retried.requestId,
          ok: false,
          error: "Timed out",
        });
        yield* harness.waitForNotification();

        // 3) Editing the text rotates to a fresh idempotencyKey.
        yield* submit("Audit the API timeout v2");
        const edited = yield* nextHostRequest();
        expect(edited.idempotencyKey).toBeTruthy();
        expect(edited.idempotencyKey).not.toBe(first.idempotencyKey);
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
