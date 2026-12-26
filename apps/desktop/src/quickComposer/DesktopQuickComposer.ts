// @effect-diagnostics globalTimers:off -- Blur guard and notification lifetimes run at native Electron event boundaries.
// @effect-diagnostics nodeBuiltinImport:off -- Resolves bundled preload and renderer HTML paths next to the Electron entrypoint.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_QUICK_COMPOSER_SHORTCUT,
  QuickComposerAgentAction,
  QuickComposerAttachmentInput,
  type ClientSettings,
  type DesktopQuickComposerShortcutAvailability,
  type DesktopQuickComposerState,
  type QuickComposerHostSendRequest,
  type QuickComposerHostSendResponse,
  type QuickComposerLastTarget,
  type QuickComposerNavigationTarget,
  type QuickComposerOwnAgent,
  type QuickComposerShortcut,
  type QuickComposerTarget,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import {
  QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL,
  QUICK_COMPOSER_NAVIGATE_CHANNEL,
  QUICK_COMPOSER_STATE_CHANGED_CHANNEL,
  QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL,
  QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL,
  QUICK_COMPOSER_WINDOW_HIDE_CHANNEL,
  QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL,
  QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL,
  QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL,
  QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL,
  QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL,
  QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL,
  QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL,
  QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL,
  QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL,
} from "../ipc/channels.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import {
  openMacPermissionSettings,
  reauthorizeMacScreenRecording,
} from "../permissions/MacPermissionReauth.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import {
  inspectLocalAttachmentPaths,
  materializeAttachmentsForHost,
  QUICK_COMPOSER_MAX_ATTACHMENTS,
} from "./quickComposerAttachments.ts";
import {
  createQuickComposerSnapSession,
  getOwnWindowNativeId,
  type SnapCaptureResult,
} from "./QuickComposerSnapSession.ts";
import { QuickComposerHostBroker } from "./quickComposerBroker.ts";
import { buildQuickComposerHtml, buildQuickComposerStrings } from "./quickComposerHtml.ts";
import type {
  QuickComposerSubmitInput,
  QuickComposerWindowSnapshot,
} from "./quickComposerProtocol.ts";
import {
  checkQuickComposerShortcutAvailability,
  quickComposerAccelerator,
  quickComposerShortcutConflict,
  sameQuickComposerShortcut,
} from "./quickComposerShortcut.ts";
import {
  buildQuickComposerTargets,
  computeQuickComposerBounds,
  EMPTY_QUICK_COMPOSER_DRAFT,
  QUICK_COMPOSER_MAX_HEIGHT,
  QUICK_COMPOSER_MIN_HEIGHT,
  QUICK_COMPOSER_WINDOW_WIDTH,
  quickComposerTargetToLastTarget,
  resolveQuickComposerSelection,
  shouldHideAppOnQuickComposerDismiss,
  type QuickComposerDraftState,
  type QuickComposerWorkArea,
} from "./quickComposerState.ts";

const BLUR_GUARD_MS = 180;
const HOST_SEND_TIMEOUT_MS = 90_000;
const { logInfo, logWarning } = makeComponentLogger("desktop-quick-composer");

const QuickComposerAttachmentListSchema = Schema.Array(QuickComposerAttachmentInput).check(
  Schema.isMaxLength(QUICK_COMPOSER_MAX_ATTACHMENTS),
);

const QuickComposerSubmitInputSchema = Schema.Struct({
  targetKey: Schema.String.check(Schema.isNonEmpty()),
  agentAction: QuickComposerAgentAction,
  text: Schema.String,
  attachments: QuickComposerAttachmentListSchema,
});

const QuickComposerDraftUpdateSchema = Schema.Struct({
  text: Schema.String,
  targetKey: Schema.NullOr(Schema.String),
  agentAction: QuickComposerAgentAction,
  attachments: QuickComposerAttachmentListSchema,
});

const decodeSubmitInput = Schema.decodeUnknownOption(QuickComposerSubmitInputSchema);
const decodeDraftUpdate = Schema.decodeUnknownOption(QuickComposerDraftUpdateSchema);

class QuickComposerLoadError extends Schema.TaggedError<
  QuickComposerLoadError,
  { readonly brand: unique symbol }
>()("QuickComposerLoadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to load the Quick Composer window.";
  }
}

export interface QuickComposerRuntimeHooks {
  readonly registerShortcut: (accelerator: string, callback: () => void) => boolean;
  readonly unregisterShortcut: (accelerator: string) => void;
  readonly probeShortcut: (accelerator: string) => DesktopQuickComposerShortcutAvailability;
  readonly getCursorDisplayWorkArea: () => QuickComposerWorkArea;
  readonly isAnyAppWindowFocused: () => boolean;
  readonly hideApp: () => void;
  readonly showNotification: (input: {
    readonly title: string;
    readonly body: string;
    readonly onClick: () => void;
  }) => void;
  readonly inspectLocalPaths: typeof inspectLocalAttachmentPaths;
  readonly materializeForHost: typeof materializeAttachmentsForHost;
  readonly pickSnapAttachment?: () => Promise<QuickComposerAttachmentInput | null>;
  readonly reauthorizeScreen?: () => Promise<{
    readonly status: "granted" | "prompted" | "unavailable";
  }>;
  readonly openAccessibilitySettings?: () => Promise<void>;
  readonly openScreenSettings?: () => Promise<void>;
  readonly relaunchApp?: (reason: string) => Promise<void>;
}

function defaultProbeShortcut(accelerator: string): DesktopQuickComposerShortcutAvailability {
  try {
    if (!Electron.globalShortcut.register(accelerator, () => undefined)) {
      return {
        available: false,
        message: m(msg("This shortcut is already used by the system or another app.")),
      };
    }
    Electron.globalShortcut.unregister(accelerator);
    return { available: true, message: null };
  } catch {
    return {
      available: false,
      message: m(msg("The system could not register this shortcut.")),
    };
  }
}

const activeNotifications = new Set<Electron.Notification>();

const defaultQuickComposerRuntimeHooks: QuickComposerRuntimeHooks = {
  registerShortcut: (accelerator, callback) => {
    try {
      return Electron.globalShortcut.register(accelerator, callback);
    } catch {
      return false;
    }
  },
  unregisterShortcut: (accelerator) => {
    try {
      Electron.globalShortcut.unregister(accelerator);
    } catch {
      // Ignore unregistration errors during teardown.
    }
  },
  probeShortcut: defaultProbeShortcut,
  getCursorDisplayWorkArea: () => {
    try {
      const point = Electron.screen.getCursorScreenPoint();
      return Electron.screen.getDisplayNearestPoint(point).workArea;
    } catch {
      return Electron.screen.getPrimaryDisplay().workArea;
    }
  },
  isAnyAppWindowFocused: () => Electron.BrowserWindow.getFocusedWindow() !== null,
  hideApp: () => {
    try {
      Electron.app.hide();
    } catch {
      // Ignore on platforms where app.hide() is unavailable.
    }
  },
  showNotification: ({ title, body, onClick }) => {
    try {
      if (!Electron.Notification.isSupported()) return;
      const notification = new Electron.Notification({
        title,
        body,
        silent: false,
      });
      // Retain a strong reference until dismissal so GC cannot drop the click handler.
      activeNotifications.add(notification);
      const release = () => {
        activeNotifications.delete(notification);
      };
      notification.on("click", () => {
        release();
        onClick();
      });
      notification.on("close", release);
      notification.on("failed", release);
      notification.show();
    } catch {
      // Best-effort system notification.
    }
  },
  inspectLocalPaths: inspectLocalAttachmentPaths,
  materializeForHost: materializeAttachmentsForHost,
};

export class DesktopQuickComposer extends Context.Service<
  DesktopQuickComposer,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (settings: ClientSettings) => Effect.Effect<void>;
    readonly state: Effect.Effect<DesktopQuickComposerState>;
    readonly checkShortcut: (
      shortcut: QuickComposerShortcut,
    ) => Effect.Effect<DesktopQuickComposerShortcutAvailability>;
    readonly setShortcutSuppressed: (suppressed: boolean) => Effect.Effect<void>;
    readonly open: Effect.Effect<void>;
    readonly hide: (options?: { readonly restoreFocus?: boolean }) => Effect.Effect<void>;
    readonly toggle: Effect.Effect<void>;
    readonly publishOwnAgents: (
      agents: ReadonlyArray<QuickComposerOwnAgent>,
    ) => Effect.Effect<void>;
    readonly setHostReady: (ready: boolean) => Effect.Effect<void>;
    readonly completeHostSend: (response: QuickComposerHostSendResponse) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/quickComposer/DesktopQuickComposer") {}

function formatTargetSendSuccessTitle(
  target: QuickComposerTarget,
  action: QuickComposerAgentAction,
): string {
  if (action === "task") {
    return m(msg("Task created for {name}"), { name: target.name });
  }
  return m(msg("Sent to {name}"), { name: target.name });
}

function summarizeSentBody(text: string, attachmentCount: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (trimmed.length > 0 && attachmentCount > 0) {
    return `${trimmed.slice(0, 80)} (+${attachmentCount})`;
  }
  if (trimmed.length > 0) {
    return trimmed.slice(0, 100);
  }
  return m(msg("{count, plural, one {Sent 1 attachment} other {Sent {count} attachments}}"), {
    count: String(attachmentCount),
  });
}

export const makeWithHooks = Effect.fn("DesktopQuickComposer.makeWithHooks")(function* (
  hooks: QuickComposerRuntimeHooks = defaultQuickComposerRuntimeHooks,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);

  const supported =
    environment.platform === "darwin" ||
    environment.platform === "win32" ||
    environment.platform === "linux";

  const settingsRef = yield* Ref.make<ClientSettings>(DEFAULT_CLIENT_SETTINGS);
  const stateRef = yield* Ref.make<DesktopQuickComposerState>({
    enabled: DEFAULT_CLIENT_SETTINGS.quickComposerEnabled,
    supported,
    shortcut: DEFAULT_QUICK_COMPOSER_SHORTCUT,
    shortcutRegistered: false,
    shortcutMessage: null,
  });
  const ownAgentsRef = yield* Ref.make<ReadonlyArray<QuickComposerOwnAgent>>([]);
  const draftRef = yield* Ref.make<QuickComposerDraftState>(EMPTY_QUICK_COMPOSER_DRAFT);
  const syncUnsavedDraft = (draft: QuickComposerDraftState) =>
    Ref.set(
      desktopState.hasUnsavedDraft,
      inFlightAttachments.size > 0 || draft.text.trim().length > 0 || draft.attachments.length > 0,
    );
  const setDraft = (next: QuickComposerDraftState) =>
    Ref.set(draftRef, next).pipe(Effect.andThen(syncUnsavedDraft(next)));
  const updateDraft = (f: (current: QuickComposerDraftState) => QuickComposerDraftState) =>
    Ref.updateAndGet(draftRef, f).pipe(Effect.flatMap(syncUnsavedDraft));

  const startupReady = yield* Latch.make(true);
  const configMutex = yield* Semaphore.make(1);
  const windowMutex = yield* Semaphore.make(1);

  let initialized = false;
  let shortcutSuppressed = false;
  let registeredAccelerator: string | undefined;
  let composerWindow: Electron.BrowserWindow | undefined;
  let currentWindowHeight = QUICK_COMPOSER_MIN_HEIGHT;
  let appWasFocusedBeforeOpen = false;
  let openedAtMs = 0;
  let suppressBlurHide = false;
  let snapInProgress = false;
  let blurHideTimer: ReturnType<typeof setTimeout> | null = null;
  let focusNonce = 0;
  let registeredHostWebContents: Electron.WebContents | null = null;
  let detachHostListeners: (() => void) | null = null;
  // Allow-list of local file paths explicitly granted via the native OS file picker dialog.
  const authorizedAttachmentPaths = new Map<string, string>();
  // Track in-flight submissions so concurrent draft edits or completions do not revoke retry paths.
  const inFlightAttachments = new Map<string, ReadonlyArray<QuickComposerAttachmentInput>>();
  // Preserve the business idempotency key across retries of an unconfirmed failed submission so
  // retrying after a host timeout or window close deduplicates instead of creating a second task.
  let pendingRetrySubmission: {
    readonly idempotencyKey: string;
    readonly fingerprint: string;
  } | null = null;

  const submissionFingerprint = (
    targetKey: string,
    agentAction: QuickComposerSubmitInput["agentAction"],
    text: string,
    attachments: ReadonlyArray<QuickComposerAttachmentInput>,
  ) =>
    JSON.stringify({
      targetKey,
      agentAction,
      text: text.trim(),
      attachments: attachments.map((item) => item.id),
    });

  const registerAuthorizedAttachments = (
    attachments: ReadonlyArray<QuickComposerAttachmentInput>,
  ) => {
    for (const attachment of attachments) {
      if (attachment.filePath !== undefined) {
        authorizedAttachmentPaths.set(attachment.id, attachment.filePath);
      }
    }
  };

  const hasUnauthorizedFilePath = (
    attachments: ReadonlyArray<QuickComposerAttachmentInput>,
  ): boolean =>
    attachments.some(
      (attachment) =>
        attachment.filePath !== undefined &&
        authorizedAttachmentPaths.get(attachment.id) !== attachment.filePath,
    );

  const filterAuthorizedAttachments = (
    attachments: ReadonlyArray<QuickComposerAttachmentInput>,
  ): ReadonlyArray<QuickComposerAttachmentInput> =>
    attachments.filter(
      (attachment) =>
        attachment.filePath === undefined ||
        authorizedAttachmentPaths.get(attachment.id) === attachment.filePath,
    );

  const pruneAuthorizedAttachments = (
    retainedAttachments: ReadonlyArray<QuickComposerAttachmentInput>,
  ) => {
    const retainedIds = new Set(retainedAttachments.map((item) => item.id));
    for (const pending of inFlightAttachments.values()) {
      for (const item of pending) {
        retainedIds.add(item.id);
      }
    }
    for (const id of authorizedAttachmentPaths.keys()) {
      if (!retainedIds.has(id)) {
        authorizedAttachmentPaths.delete(id);
      }
    }
  };

  const snapSession = hooks.pickSnapAttachment
    ? null
    : createQuickComposerSnapSession({
        platform: environment.platform,
        electronWindow,
        ...(hooks.openAccessibilitySettings
          ? { openAccessibilitySettings: hooks.openAccessibilitySettings }
          : {}),
        isDark: () => runPromise(electronTheme.shouldUseDarkColors),
        getCursorDisplayBounds: () => {
          try {
            const point = Electron.screen.getCursorScreenPoint();
            return Electron.screen.getDisplayNearestPoint(point).bounds;
          } catch {
            return Electron.screen.getPrimaryDisplay().bounds;
          }
        },
        getCursorPoint: () => {
          try {
            return Electron.screen.getCursorScreenPoint();
          } catch {
            return { x: 0, y: 0 };
          }
        },
        runPromise,
      });

  const broker = new QuickComposerHostBroker({
    timeoutMs: HOST_SEND_TIMEOUT_MS,
    ensureHost: () => {
      // Ensure a main window exists if the user closed it on macOS, without stealing focus.
      void runPromise(desktopWindow.ensureMain.pipe(Effect.ignoreCause));
    },
    messages: {
      shuttingDown: () => m(msg("Club is shutting down.")),
      duplicateRequest: () => m(msg("Duplicate quick composer request.")),
      timedOut: () => m(msg("Club did not finish sending the message in time.")),
      windowClosed: () => m(msg("The Club window closed before finishing the send.")),
    },
  });

  const clearRegisteredHost = () => {
    detachHostListeners?.();
    detachHostListeners = null;
    registeredHostWebContents = null;
    broker.clearHost();
  };

  const releaseShortcut = () => {
    if (registeredAccelerator !== undefined) {
      hooks.unregisterShortcut(registeredAccelerator);
      registeredAccelerator = undefined;
    }
  };

  const emitStateToMain = Effect.gen(function* () {
    const main = yield* electronWindow.main;
    if (Option.isNone(main) || main.value.isDestroyed()) return;
    const currentState = yield* Ref.get(stateRef);
    main.value.webContents.send(QUICK_COMPOSER_STATE_CHANGED_CHANNEL, currentState);
  }).pipe(Effect.ignoreCause);

  const buildSnapshot = Effect.gen(function* (): Effect.fn.Return<QuickComposerWindowSnapshot> {
    const dark = yield* electronTheme.shouldUseDarkColors;
    const settings = yield* Ref.get(settingsRef);
    const ownAgents = yield* Ref.get(ownAgentsRef);
    const draft = yield* Ref.get(draftRef);
    const targets = buildQuickComposerTargets({ ownAgents });
    const selection = resolveQuickComposerSelection({
      targets,
      draftTargetKey: draft.targetKey,
      draftAgentAction: draft.agentAction,
      lastTarget: settings.quickComposerLastTarget,
    });
    return {
      dark,
      platform: environment.platform,
      strings: buildQuickComposerStrings(),
      targets,
      selectedTargetKey: selection.target?.key ?? null,
      agentAction: selection.agentAction,
      draft,
      snapActive: snapSession?.isOpen() ?? false,
      focusNonce,
    };
  });

  const pushSnapshotToWindow = Effect.gen(function* () {
    const window = composerWindow;
    if (!window || window.isDestroyed()) return;
    const snapshot = yield* buildSnapshot;
    if (!window.isDestroyed()) {
      window.webContents.send(QUICK_COMPOSER_WINDOW_SNAPSHOT_CHANNEL, snapshot);
    }
  }).pipe(Effect.ignoreCause);

  const navigateMainToTarget = Effect.fn("desktop.quickComposer.navigateMainToTarget")(
    function* (target: QuickComposerNavigationTarget) {
      yield* desktopWindow.activate.pipe(Effect.ignoreCause);
      const main = yield* electronWindow.main;
      if (Option.isNone(main) || main.value.isDestroyed()) return;
      const targetWindow = main.value;
      const send = () => {
        if (!targetWindow.isDestroyed()) {
          targetWindow.webContents.send(QUICK_COMPOSER_NAVIGATE_CHANNEL, target);
        }
      };
      if (targetWindow.webContents.isLoadingMainFrame()) {
        targetWindow.webContents.once("did-finish-load", send);
      } else {
        send();
      }
    },
    (effect) => Effect.ignoreCause(effect),
  );

  const persistLastTarget = Effect.fn("desktop.quickComposer.persistLastTarget")(function* (
    lastTarget: QuickComposerLastTarget,
  ) {
    const current = yield* Ref.get(settingsRef);
    const next: ClientSettings = {
      ...current,
      quickComposerLastTarget: lastTarget,
    };
    yield* Ref.set(settingsRef, next);
    yield* clientSettings.set(next).pipe(Effect.ignoreCause);
  });

  const clearBlurHideTimer = () => {
    if (blurHideTimer !== null) {
      clearTimeout(blurHideTimer);
      blurHideTimer = null;
    }
  };

  const hide = Effect.fn("desktop.quickComposer.hide")(function (options?: {
    readonly restoreFocus?: boolean;
  }) {
    return Effect.sync(() => {
      clearBlurHideTimer();
      snapSession?.stop();
      const restoreFocus = options?.restoreFocus ?? true;
      const window = composerWindow;
      if (!window || window.isDestroyed()) return;
      const wasVisible = window.isVisible();
      if (wasVisible) {
        if (environment.platform === "win32") {
          window.blur();
        }
        window.hide();
      }
      if (
        wasVisible &&
        shouldHideAppOnQuickComposerDismiss({
          platform: environment.platform,
          restoreFocus,
          appWasFocusedBeforeOpen,
        })
      ) {
        hooks.hideApp();
      }
    });
  });

  const isTrustedComposerSender = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => {
    const window = composerWindow;
    return (
      window !== undefined &&
      !window.isDestroyed() &&
      event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame
    );
  };

  const preloadPath = NodePath.join(__dirname, "quick-composer-preload.cjs");
  const composerDataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(buildQuickComposerHtml())}`;

  const ensureComposerWindow = Effect.fn("desktop.quickComposer.ensureWindow")(function* () {
    if (composerWindow && !composerWindow.isDestroyed()) {
      return composerWindow;
    }
    const initialBounds = computeQuickComposerBounds({
      workArea: hooks.getCursorDisplayWorkArea(),
      width: QUICK_COMPOSER_WINDOW_WIDTH,
      height: currentWindowHeight,
    });
    const window = yield* electronWindow.create(
      {
        ...initialBounds,
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        backgroundColor: "#00000000",
        title: m(msg("Quick Composer")),
        ...(environment.platform === "darwin" ? { type: "panel" as const } : {}),
        webPreferences: {
          preload: preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      },
      { auxiliary: true },
    );

    composerWindow = window;
    // Stay strictly above the live snap overlay ("pop-up-menu") while floating over full-screen apps.
    window.setAlwaysOnTop(true, environment.platform === "linux" ? "normal" : "screen-saver");
    if (environment.platform === "darwin") {
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());

    window.on("close", (event) => {
      // Keep the lightweight auxiliary window alive unless the app is quitting.
      // preventDefault() must run synchronously during the Electron close event.
      if (composerWindow === window && !window.isDestroyed()) {
        if (!runSync(Ref.get(desktopState.quitting))) {
          event.preventDefault();
          void runPromise(hide({ restoreFocus: true }));
        }
      }
    });

    window.on("blur", () => {
      if (suppressBlurHide || window.isDestroyed() || !window.isVisible()) return;
      clearBlurHideTimer();
      const attemptHide = () => {
        if (suppressBlurHide || window.isDestroyed() || !window.isVisible()) return;
        if (window.isFocused() || snapSession?.isWindowFocused()) return;
        void runPromise(
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            if (nowMs - openedAtMs < BLUR_GUARD_MS) return;
            yield* hide({ restoreFocus: false });
          }),
        );
      };
      if (snapSession?.isOpen()) {
        blurHideTimer = setTimeout(() => {
          blurHideTimer = null;
          attemptHide();
        }, 45);
        blurHideTimer.unref();
      } else {
        attemptHide();
      }
    });

    window.once("closed", () => {
      if (composerWindow === window) {
        composerWindow = undefined;
      }
    });

    yield* Effect.tryPromise({
      try: () => window.loadURL(composerDataUrl),
      catch: (cause) => new QuickComposerLoadError({ cause }),
    }).pipe(
      Effect.catchCause((cause) =>
        logWarning("failed to load quick composer HTML", { cause: String(cause) }),
      ),
    );

    return window;
  });

  const handleLiveSnapResult = async (
    result: SnapCaptureResult,
    previousAppWasFocused: boolean,
  ) => {
    clearBlurHideTimer();
    suppressBlurHide = false;
    snapInProgress = false;
    if (result.status === "captured") {
      await runPromise(
        updateDraft((current) => {
          if (current.attachments.length >= QUICK_COMPOSER_MAX_ATTACHMENTS) {
            return current;
          }
          return {
            ...current,
            attachments: [...current.attachments, result.attachment],
            error: null,
            notice: null,
          };
        }),
      );
    } else if (result.status === "permission-denied") {
      await runPromise(
        Ref.update(draftRef, (current) => ({
          ...current,
          notice: {
            message: m(
              msg("Screen Recording permission needs to be refreshed to capture other apps."),
            ),
            action: "reauthorize-screen-recording" as const,
          },
        })),
      );
    } else if (result.status === "failed") {
      await runPromise(
        Ref.update(draftRef, (current) => ({
          ...current,
          notice: {
            message: m(msg("Could not capture the selected screen area.")),
          },
        })),
      );
    }
    const window = composerWindow;
    if (window && !window.isDestroyed()) {
      focusNonce += 1;
      openedAtMs = await runPromise(Clock.currentTimeMillis);
      appWasFocusedBeforeOpen = previousAppWasFocused;
      await runPromise(pushSnapshotToWindow);
      if (!window.isVisible()) {
        window.show();
      }
      window.focus();
    }
  };

  const startLiveSnapOverlay = async () => {
    if (!snapSession) return;
    const window = composerWindow;
    if (!window || window.isDestroyed() || !window.isVisible()) return;
    const previousAppWasFocused = appWasFocusedBeforeOpen;
    const composerNativeId = getOwnWindowNativeId(window, environment.platform);
    const excludeWindowIds = composerNativeId !== null ? [composerNativeId] : [];
    await snapSession.startLive({
      excludeWindowIds,
      isPointOverComposer: (screenX, screenY) => {
        if (!composerWindow || composerWindow.isDestroyed() || !composerWindow.isVisible()) {
          return false;
        }
        const b = composerWindow.getBounds();
        const pad = 4;
        return (
          screenX >= b.x - pad &&
          screenX <= b.x + b.width + pad &&
          screenY >= b.y - pad &&
          screenY <= b.y + b.height + pad
        );
      },
      onCaptureStart: ({ hideComposer }) => {
        clearBlurHideTimer();
        snapInProgress = true;
        suppressBlurHide = true;
        if (
          hideComposer &&
          composerWindow &&
          !composerWindow.isDestroyed() &&
          composerWindow.isVisible()
        ) {
          composerWindow.hide();
        }
      },
      onResult: (result) => {
        void handleLiveSnapResult(result, previousAppWasFocused);
      },
      onStateChange: () => {
        void runPromise(pushSnapshotToWindow);
      },
    });
  };

  const openInternal = (options?: { readonly autoStartSnap?: boolean }) =>
    windowMutex.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Ref.get(desktopState.quitting)) return;
        const window = yield* ensureComposerWindow().pipe(
          Effect.catchCause((cause) =>
            logWarning("could not create quick composer window", { cause: String(cause) }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (!window || window.isDestroyed()) return;

        if (!window.isVisible()) {
          appWasFocusedBeforeOpen = hooks.isAnyAppWindowFocused();
        }
        const bounds = computeQuickComposerBounds({
          workArea: hooks.getCursorDisplayWorkArea(),
          width: QUICK_COMPOSER_WINDOW_WIDTH,
          height: currentWindowHeight,
        });
        window.setBounds(bounds, false);
        focusNonce += 1;
        openedAtMs = yield* Clock.currentTimeMillis;
        yield* pushSnapshotToWindow;
        window.show();
        window.focus();
        if (options?.autoStartSnap !== false && snapSession) {
          void startLiveSnapOverlay();
        }
      }).pipe(Effect.withSpan("desktop.quickComposer.open")),
    );

  const open = openInternal({ autoStartSnap: true });

  const toggle = Effect.gen(function* () {
    const window = composerWindow;
    if (window && !window.isDestroyed() && window.isVisible()) {
      yield* hide({ restoreFocus: true });
      return;
    }
    yield* open;
  });

  const deliverSubmission = async (
    submissionId: string,
    idempotencyKey: string,
    fingerprint: string,
    input: QuickComposerSubmitInput,
    target: QuickComposerTarget,
  ) => {
    const text = input.text.trim();
    const attachments = input.attachments;
    const savedDraftOnFailure: QuickComposerDraftState = {
      text: input.text,
      targetKey: target.key,
      agentAction: input.agentAction,
      attachments,
      error: null,
    };

    const finishSuccess = async () => {
      inFlightAttachments.delete(submissionId);
      if (pendingRetrySubmission?.idempotencyKey === idempotencyKey) {
        pendingRetrySubmission = null;
      }
      const currentDraft = await runPromise(Ref.get(draftRef));
      await runPromise(syncUnsavedDraft(currentDraft));
      pruneAuthorizedAttachments(currentDraft.attachments);
      await runPromise(pushSnapshotToWindow);
    };

    const handleFailure = async (errorMessage: string) => {
      inFlightAttachments.delete(submissionId);
      const currentDraft = await runPromise(Ref.get(draftRef));
      const hasNewUserDraft = currentDraft.text.length > 0 || currentDraft.attachments.length > 0;
      if (!hasNewUserDraft) {
        pendingRetrySubmission = { idempotencyKey, fingerprint };
        registerAuthorizedAttachments(savedDraftOnFailure.attachments);
        await runPromise(
          setDraft({
            ...savedDraftOnFailure,
            error: errorMessage,
          }),
        );
        pruneAuthorizedAttachments(savedDraftOnFailure.attachments);
      } else {
        await runPromise(syncUnsavedDraft(currentDraft));
        pruneAuthorizedAttachments(currentDraft.attachments);
      }
      await runPromise(pushSnapshotToWindow);
      hooks.showNotification({
        title: m(msg("Failed to send to {name}"), { name: target.name }),
        body: `${errorMessage} · ${m(msg("Click to retry"))}`,
        onClick: () => {
          void runPromise(open);
        },
      });
    };

    try {
      const materialized = await hooks.materializeForHost(attachments);
      const request: QuickComposerHostSendRequest = {
        requestId: NodeCrypto.randomUUID(),
        idempotencyKey,
        environmentId: target.environmentId,
        agentId: target.agentId,
        action: input.agentAction,
        text,
        attachments: [...materialized],
      };
      const response = await broker.request(request);
      if (!response.ok) {
        await handleFailure(response.error);
        return;
      }

      await finishSuccess();
      hooks.showNotification({
        title: response.title || formatTargetSendSuccessTitle(target, input.agentAction),
        body: response.body || summarizeSentBody(text, attachments.length),
        onClick: () => {
          void runPromise(navigateMainToTarget(response.navigationTarget));
        },
      });
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : m(msg("Could not send the message."));
      await handleFailure(message);
    }
  };

  const handleSubmit = Effect.fn("desktop.quickComposer.handleSubmit")(function* (
    input: QuickComposerSubmitInput,
  ) {
    const snapshot = yield* buildSnapshot;
    const target = snapshot.targets.find((item) => item.key === input.targetKey);
    if (!target || target.kind !== "own_agent") {
      return {
        accepted: false,
        error: m(msg("Select a recipient before sending.")),
      };
    }
    if (!target.ready) {
      return {
        accepted: false,
        error: m(msg("Finish setting up this Agent in Club first.")),
      };
    }
    if (input.text.trim().length === 0 && input.attachments.length === 0) {
      return {
        accepted: false,
        error: m(msg("Type a message or attach a file.")),
      };
    }
    if (hasUnauthorizedFilePath(input.attachments)) {
      return {
        accepted: false,
        error: m(msg("Invalid submission payload.")),
      };
    }

    const submissionId = NodeCrypto.randomUUID();
    const fingerprint = submissionFingerprint(
      target.key,
      input.agentAction,
      input.text,
      input.attachments,
    );
    const idempotencyKey =
      pendingRetrySubmission?.fingerprint === fingerprint
        ? pendingRetrySubmission.idempotencyKey
        : NodeCrypto.randomUUID();
    pendingRetrySubmission = null;
    inFlightAttachments.set(submissionId, input.attachments);
    yield* persistLastTarget(quickComposerTargetToLastTarget(target, input.agentAction));
    // Clear stale error immediately and dismiss without blocking the user's current app.
    yield* setDraft({
      text: "",
      targetKey: target.key,
      agentAction: input.agentAction,
      attachments: [],
      error: null,
    });
    yield* hide({ restoreFocus: true });

    void deliverSubmission(submissionId, idempotencyKey, fingerprint, input, target);
    return { accepted: true };
  });

  // Install minimal allow-listed IPC handlers exclusively for the sandboxed auxiliary window.
  const onGetSnapshot = (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      return Promise.reject(new Error("Unauthorized quick composer IPC sender."));
    }
    return runPromise(buildSnapshot);
  };

  const onSubmit = (event: Electron.IpcMainInvokeEvent, raw: unknown) => {
    if (!isTrustedComposerSender(event)) {
      return Promise.reject(new Error("Unauthorized quick composer IPC sender."));
    }
    const decoded = decodeSubmitInput(raw);
    if (Option.isNone(decoded)) {
      return Promise.resolve({ accepted: false, error: m(msg("Invalid submission payload.")) });
    }
    return runPromise(handleSubmit(decoded.value));
  };

  const onUpdateDraft = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!isTrustedComposerSender(event)) return;
    const decoded = decodeDraftUpdate(raw);
    if (Option.isNone(decoded)) return;
    const update = decoded.value;
    const safeAttachments = filterAuthorizedAttachments(update.attachments);
    pruneAuthorizedAttachments(safeAttachments);
    void runPromise(
      updateDraft((current) => ({
        text: update.text,
        targetKey: update.targetKey,
        agentAction: update.agentAction,
        attachments: safeAttachments,
        error: current.error,
        notice: current.notice ?? null,
      })),
    );
  };

  const onClearError = (event: Electron.IpcMainEvent) => {
    if (!isTrustedComposerSender(event)) return;
    void runPromise(
      Ref.update(draftRef, (current) => ({ ...current, error: null, notice: null })).pipe(
        Effect.andThen(pushSnapshotToWindow),
      ),
    );
  };

  const onHide = (event: Electron.IpcMainEvent) => {
    if (!isTrustedComposerSender(event)) return;
    void runPromise(hide({ restoreFocus: true }));
  };

  const onResize = (event: Electron.IpcMainEvent, rawHeight: unknown) => {
    if (!isTrustedComposerSender(event)) return;
    if (typeof rawHeight !== "number" || !Number.isFinite(rawHeight)) return;
    const clamped = Math.max(
      QUICK_COMPOSER_MIN_HEIGHT,
      Math.min(QUICK_COMPOSER_MAX_HEIGHT, Math.round(rawHeight)),
    );
    if (clamped === currentWindowHeight) return;
    currentWindowHeight = clamped;
    const window = composerWindow;
    if (!window || window.isDestroyed()) return;
    const currentBounds = window.getBounds();
    window.setBounds({ ...currentBounds, height: clamped }, false);
  };

  const onPickFiles = async (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      throw new Error("Unauthorized quick composer IPC sender.");
    }
    const window = composerWindow;
    if (!window || window.isDestroyed()) {
      return { attachments: [], warning: null };
    }
    suppressBlurHide = true;
    try {
      const draft = await runPromise(Ref.get(draftRef));
      const paths = await runPromise(
        electronDialog
          .pickFiles({
            owner: Option.some(window),
            defaultPath: Option.none(),
            filters: [],
            multiple: true,
          })
          .pipe(Effect.orElseSucceed(() => [] as readonly string[])),
      );
      if (paths.length === 0) return { attachments: [], warning: null };
      const result = await hooks.inspectLocalPaths(paths, draft.attachments.length);
      registerAuthorizedAttachments(result.attachments);
      return result;
    } finally {
      suppressBlurHide = false;
      if (composerWindow && !composerWindow.isDestroyed() && composerWindow.isVisible()) {
        composerWindow.focus();
      }
    }
  };

  const onStartSnap = async (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      throw new Error("Unauthorized quick composer IPC sender.");
    }
    if (hooks.pickSnapAttachment) {
      if (snapInProgress) return;
      snapInProgress = true;
      suppressBlurHide = true;
      // Preserve prior focus origin so dismissing Quick Composer after snapping still returns to the previous app.
      const previousAppWasFocused = appWasFocusedBeforeOpen;
      try {
        await runPromise(hide({ restoreFocus: false }));
        const captured = await hooks.pickSnapAttachment();
        if (captured) {
          await runPromise(
            updateDraft((current) => {
              if (current.attachments.length >= QUICK_COMPOSER_MAX_ATTACHMENTS) {
                return current;
              }
              return {
                ...current,
                attachments: [...current.attachments, captured],
                error: null,
                notice: null,
              };
            }),
          );
        }
      } catch {
        await runPromise(
          Ref.update(draftRef, (current) => ({
            ...current,
            notice: {
              message: m(msg("Could not capture the selected screen area.")),
            },
          })),
        );
      } finally {
        suppressBlurHide = false;
        snapInProgress = false;
        await runPromise(openInternal({ autoStartSnap: false }));
        appWasFocusedBeforeOpen = previousAppWasFocused;
      }
      return;
    }

    if (!snapSession || snapInProgress) return;
    if (snapSession.isOpen()) {
      snapSession.stop();
      return;
    }
    await startLiveSnapOverlay();
  };

  const onReauthorizeScreen = async (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      throw new Error("Unauthorized quick composer IPC sender.");
    }
    await runPromise(
      Ref.update(draftRef, (current) => ({ ...current, notice: null })).pipe(
        Effect.andThen(hide({ restoreFocus: false })),
      ),
    );
    if (environment.platform !== "darwin") return;
    const outcome = await (hooks.reauthorizeScreen
      ? hooks.reauthorizeScreen()
      : reauthorizeMacScreenRecording({ platform: environment.platform }));
    if (outcome.status !== "granted") {
      await runPromise(
        Ref.update(draftRef, (current) => ({
          ...current,
          notice: {
            message: m(
              msg("Allow Screen Recording in the system prompt, then restart Club to apply."),
            ),
            action: "screen-recording-pending-restart" as const,
          },
        })).pipe(Effect.andThen(pushSnapshotToWindow)),
      );
    }
  };

  const onOpenScreenSettings = async (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      throw new Error("Unauthorized quick composer IPC sender.");
    }
    await runPromise(hide({ restoreFocus: false }));
    if (environment.platform !== "darwin") return;
    if (hooks.openScreenSettings) {
      await hooks.openScreenSettings();
    } else {
      await openMacPermissionSettings("screen-recording", { platform: environment.platform });
    }
  };

  const onRelaunchApp = async (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedComposerSender(event)) {
      throw new Error("Unauthorized quick composer IPC sender.");
    }
    if (hooks.relaunchApp) {
      await hooks.relaunchApp("macScreenRecordingPermission");
      return;
    }
    Electron.app.relaunch();
    Electron.app.exit(0);
  };

  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL, onGetSnapshot);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL, onSubmit);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL, onPickFiles);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL, onStartSnap);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL, onReauthorizeScreen);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL, onOpenScreenSettings);
  Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL);
  Electron.ipcMain.handle(QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL, onRelaunchApp);
  Electron.ipcMain.on(QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL, onUpdateDraft);
  Electron.ipcMain.on(QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL, onClearError);
  Electron.ipcMain.on(QUICK_COMPOSER_WINDOW_HIDE_CHANNEL, onHide);
  Electron.ipcMain.on(QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL, onResize);

  yield* electronTheme.onUpdated(() => {
    void runPromise(pushSnapshotToWindow);
  });
  const unsubscribeLocale = onLocaleChange(() => {
    void runPromise(pushSnapshotToWindow);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      clearBlurHideTimer();
      unsubscribeLocale();
      releaseShortcut();
      clearRegisteredHost();
      broker.close();
      snapSession?.dispose();
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_GET_SNAPSHOT_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_SUBMIT_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_PICK_FILES_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_START_SNAP_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_REAUTHORIZE_SCREEN_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_OPEN_SCREEN_SETTINGS_CHANNEL);
      Electron.ipcMain.removeHandler(QUICK_COMPOSER_WINDOW_RELAUNCH_APP_CHANNEL);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_WINDOW_UPDATE_DRAFT_CHANNEL, onUpdateDraft);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_WINDOW_CLEAR_ERROR_CHANNEL, onClearError);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_WINDOW_HIDE_CHANNEL, onHide);
      Electron.ipcMain.removeListener(QUICK_COMPOSER_WINDOW_RESIZE_CHANNEL, onResize);
      if (composerWindow && !composerWindow.isDestroyed()) {
        composerWindow.destroy();
      }
      composerWindow = undefined;
    }),
  );

  const onGlobalShortcutTriggered = () => {
    if (shortcutSuppressed) return;
    void runPromise(toggle);
  };

  const applySettings = Effect.fn("desktop.quickComposer.applySettings")(function* (
    settings: ClientSettings,
    force = false,
  ) {
    const previous = yield* Ref.get(settingsRef);
    yield* Ref.set(settingsRef, settings);

    const inputsChanged =
      settings.quickComposerEnabled !== previous.quickComposerEnabled ||
      !sameQuickComposerShortcut(settings.quickComposerShortcut, previous.quickComposerShortcut) ||
      settings.snapShotEnabled !== previous.snapShotEnabled ||
      settings.snapShotShortcut !== previous.snapShotShortcut;

    if (!force && initialized && !inputsChanged) {
      return;
    }
    initialized = true;
    releaseShortcut();

    const shortcut = settings.quickComposerShortcut;
    if (!settings.quickComposerEnabled || !supported) {
      yield* Ref.set(stateRef, {
        enabled: settings.quickComposerEnabled,
        supported,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: supported
          ? null
          : m(msg("Quick Composer global shortcuts are not supported on this platform.")),
      });
      yield* emitStateToMain;
      return;
    }

    const conflict = quickComposerShortcutConflict(shortcut, {
      platform: environment.platform,
      snapShotEnabled: settings.snapShotEnabled,
      snapShotShortcut: settings.snapShotShortcut,
    });
    if (conflict !== null) {
      yield* Ref.set(stateRef, {
        enabled: true,
        supported,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: conflict,
      });
      yield* emitStateToMain;
      return;
    }

    const accelerator = quickComposerAccelerator(shortcut);
    const ok = hooks.registerShortcut(accelerator, onGlobalShortcutTriggered);
    if (ok) {
      registeredAccelerator = accelerator;
      yield* logInfo("registered quick composer global shortcut", { accelerator });
    } else {
      yield* logWarning("failed to register quick composer global shortcut", { accelerator });
    }
    yield* Ref.set(stateRef, {
      enabled: true,
      supported,
      shortcut,
      shortcutRegistered: ok,
      shortcutMessage: ok
        ? null
        : m(msg("This shortcut is already used by the system or another app.")),
    });
    yield* emitStateToMain;
  });

  const initialize = configMutex.withPermits(1)(
    Effect.gen(function* () {
      yield* startupReady.close;
      const saved = yield* clientSettings.get.pipe(
        Effect.orElseSucceed(() => Option.none<ClientSettings>()),
      );
      yield* applySettings(
        Option.getOrElse(saved, () => DEFAULT_CLIENT_SETTINGS),
        true,
      );
    }).pipe(
      Effect.ensuring(startupReady.open),
      Effect.withSpan("desktop.quickComposer.initialize"),
    ),
  );

  const configure = (settings: ClientSettings) =>
    configMutex.withPermits(1)(applySettings(settings, false));

  const checkShortcut = Effect.fn("desktop.quickComposer.checkShortcut")(function* (
    shortcut: QuickComposerShortcut,
  ) {
    yield* startupReady.await;
    const settings = yield* Ref.get(settingsRef);
    return checkQuickComposerShortcutAvailability(shortcut, {
      supported,
      platform: environment.platform,
      currentAccelerator: registeredAccelerator,
      snapShotEnabled: settings.snapShotEnabled,
      snapShotShortcut: settings.snapShotShortcut,
      probeAccelerator: hooks.probeShortcut,
    });
  });

  const setShortcutSuppressed = Effect.fn("desktop.quickComposer.setShortcutSuppressed")(function (
    suppressed: boolean,
  ) {
    return Effect.sync(() => {
      shortcutSuppressed = suppressed;
    });
  });

  const publishOwnAgents = Effect.fn("desktop.quickComposer.publishOwnAgents")(function* (
    agents: ReadonlyArray<QuickComposerOwnAgent>,
  ) {
    yield* Ref.set(ownAgentsRef, agents);
    yield* pushSnapshotToWindow;
  });

  const setHostReady = Effect.fn("desktop.quickComposer.setHostReady")(function* (ready: boolean) {
    if (!ready) {
      clearRegisteredHost();
      return;
    }
    const main = yield* electronWindow.main;
    if (Option.isNone(main)) return;
    const webContents = main.value.webContents;
    if (webContents.isDestroyed()) return;

    if (registeredHostWebContents !== webContents) {
      clearRegisteredHost();
      registeredHostWebContents = webContents;
      const onUnavailable = () => clearRegisteredHost();
      const onNavigation = (
        event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      ) => {
        if (event.isMainFrame && !event.isSameDocument) clearRegisteredHost();
      };
      webContents.on("did-start-navigation", onNavigation);
      webContents.once("destroyed", onUnavailable);
      detachHostListeners = () => {
        webContents.removeListener("did-start-navigation", onNavigation);
        webContents.removeListener("destroyed", onUnavailable);
      };
    }

    broker.registerHost((request) => {
      webContents.send(QUICK_COMPOSER_HOST_SEND_REQUEST_CHANNEL, request);
    });
  });

  const completeHostSend = Effect.fn("desktop.quickComposer.completeHostSend")(function (
    response: QuickComposerHostSendResponse,
  ) {
    return Effect.sync(() => {
      broker.complete(response);
    });
  });

  return DesktopQuickComposer.of({
    initialize,
    configure,
    state: startupReady.await.pipe(Effect.andThen(Ref.get(stateRef))),
    checkShortcut,
    setShortcutSuppressed,
    open,
    hide,
    toggle,
    publishOwnAgents,
    setHostReady,
    completeHostSend,
  });
});

const make = Effect.gen(function* () {
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const permissions = yield* MacPermissions.MacPermissions;
  const runtimeContext = yield* Effect.context<DesktopLifecycle.DesktopLifecycleRuntimeServices>();
  const runRelaunch = (reason: string) =>
    Effect.runPromiseWith(runtimeContext)(lifecycle.relaunch(reason));
  const runPermissions = Effect.runPromiseWith(
    yield* Effect.context<MacPermissions.MacPermissions>(),
  );
  return yield* makeWithHooks({
    ...defaultQuickComposerRuntimeHooks,
    reauthorizeScreen: () => runPermissions(permissions.reauthorize("screen-recording")),
    openAccessibilitySettings: () =>
      runPermissions(permissions.openSettings("accessibility", null)).then(() => undefined),
    openScreenSettings: () =>
      runPermissions(
        permissions.openSettings("screen-recording", null, undefined, {
          onRelaunch: () => {
            void runRelaunch("macScreenRecordingPermission").catch(() => undefined);
          },
        }),
      ).then(() => undefined),
    relaunchApp: runRelaunch,
  });
});

export const layer = Layer.effect(DesktopQuickComposer, make);
