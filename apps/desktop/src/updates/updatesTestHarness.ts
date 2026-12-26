import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

export const flushCallbacks = Effect.yieldNow;

export interface UpdatesHarnessOptions {
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  readonly beforeSetUpdateChannel?: Effect.Effect<void>;
  readonly setUpdateChannelError?: DesktopAppSettings.DesktopSettingsWriteError;
  readonly setDisableDifferentialDownload?: Effect.Effect<void>;
  readonly downloadUpdate?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterDownloadUpdateError>;
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly stopBackend?: Effect.Effect<void>;
  readonly startBackend?: Effect.Effect<void>;
  readonly backendDesiredRunning?: boolean;
  readonly backendInstances?: ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly packageType?: string | undefined;
  readonly installRecord?: string | undefined;
  readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
  readonly appVersion?: string;
  /** Starts from in-memory settings with this track saved, as after a restart. */
  readonly savedChannel?: DesktopAppSettings.DesktopSettings["updateChannel"];
  readonly savedClubHubEnvironment?: DesktopAppSettings.DesktopSettings["clubHubEnvironment"];
  readonly hasUnsavedRendererContent?: Effect.Effect<boolean>;
  /** Adds a WSL backend beside the primary, as on a Windows host with WSL enabled. */
  readonly wslBackend?: boolean;
}

export function makeHarness(options: UpdatesHarnessOptions = {}) {
  let checkCount = 0;
  let quitAndInstallCount = 0;
  const quitAndInstallCalls: Array<{
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }> = [];
  let downloadCount = 0;
  let allowDowngrade = false;
  const checkAllowedDowngrade: boolean[] = [];
  let fullChangelog = false;
  const feedUrls: ElectronUpdater.ElectronUpdaterFeedUrl[] = [];
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const appListeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const powerListeners = new Map<string, Set<() => void>>();
  let hasFocusedWindow = true;
  let hasUnsavedRendererContent = false;
  let systemIdleSeconds = 0;
  let systemIdleState: ElectronPowerMonitor.ElectronIdleState = "active";
  const sentStates: DesktopUpdateState[] = [];
  const installSteps: string[] = [];

  const addEventListener = <F extends (...args: readonly unknown[]) => void>(
    map: Map<string, Set<F>>,
    eventName: string,
    listener: F,
  ) => {
    const eventListeners = map.get(eventName) ?? new Set<F>();
    eventListeners.add(listener);
    map.set(eventName, eventListeners);
  };

  const removeEventListener = <F extends (...args: readonly unknown[]) => void>(
    map: Map<string, Set<F>>,
    eventName: string,
    listener: F,
  ) => {
    const eventListeners = map.get(eventName);
    if (!eventListeners) {
      return;
    }
    eventListeners.delete(listener);
    if (eventListeners.size === 0) {
      map.delete(eventName);
    }
  };

  const addListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    addEventListener(listeners, eventName, listener);
  const removeListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    removeEventListener(listeners, eventName, listener);

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedUrls.push(options);
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: () => Effect.void,
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setFullChangelog: (value) =>
      Effect.sync(() => {
        fullChangelog = value;
      }),
    setDisableDifferentialDownload: () => options.setDisableDifferentialDownload ?? Effect.void,
    checkForUpdates: Effect.sync(() => {
      checkCount += 1;
      checkAllowedDowngrade.push(allowDowngrade);
    }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
    downloadUpdate: Effect.sync(() => {
      downloadCount += 1;
    }).pipe(Effect.andThen(options.downloadUpdate ?? Effect.void)),
    quitAndInstall: (callOptions) =>
      Effect.sync(() => {
        quitAndInstallCount += 1;
        quitAndInstallCalls.push(callOptions);
        installSteps.push("quitAndInstall");
      }).pipe(Effect.andThen(options.quitAndInstall ?? Effect.void)),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            removeListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
          }),
      ).pipe(Effect.asVoid),
  } satisfies ElectronUpdater.ElectronUpdater["Service"]);

  const layerApp = Layer.mock(ElectronApp.ElectronApp, {
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addEventListener(
            appListeners,
            eventName,
            listener as unknown as (...args: readonly unknown[]) => void,
          );
        }),
        () =>
          Effect.sync(() => {
            removeEventListener(
              appListeners,
              eventName,
              listener as unknown as (...args: readonly unknown[]) => void,
            );
          }),
      ).pipe(Effect.asVoid),
  });

  const layerPowerMonitor = Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
    isOnBatteryPower: Effect.succeed(false),
    getSystemIdleTime: Effect.sync(() => systemIdleSeconds),
    getSystemIdleState: () => Effect.sync(() => systemIdleState),
    getCurrentThermalState: Effect.succeed("nominal"),
    onSimpleEvent: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addEventListener(powerListeners, eventName, listener);
        }),
        () =>
          Effect.sync(() => {
            removeEventListener(powerListeners, eventName, listener);
          }),
      ).pipe(Effect.asVoid),
    onThermalStateChange: () => Effect.void,
    onSpeedLimitChange: () => Effect.void,
  } satisfies ElectronPowerMonitor.ElectronPowerMonitor["Service"]);

  const layerWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeedNone,
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    hasFocusedWindow: Effect.sync(() => hasFocusedWindow),
    hasUnsavedRendererContent:
      options.hasUnsavedRendererContent ?? Effect.sync(() => hasUnsavedRendererContent),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        sentStates.push(state as DesktopUpdateState);
      }),
    destroyAll: Effect.sync(() => {
      installSteps.push("destroyAll");
    }),
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerSshEnvironment = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    closeAllTunnels: Effect.sync(() => {
      installSteps.push("closeSshTunnels");
    }),
  });

  let backendDesiredRunning = options.backendDesiredRunning ?? true;
  const stubBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    start: Effect.sync(() => {
      backendDesiredRunning = true;
      installSteps.push("startBackend");
    }).pipe(Effect.andThen(options.startBackend ?? Effect.void)),
    stop: () =>
      Effect.sync(() => {
        backendDesiredRunning = false;
      }).pipe(Effect.andThen(options.stopBackend ?? Effect.void)),
    currentConfig: Effect.succeedNone,
    snapshot: Effect.sync(() => ({
      desiredRunning: backendDesiredRunning,
      ready: false,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    })),
    waitForReady: () => Effect.succeed(true),
  };
  let wslBackendEnabled = options.wslBackend === true;
  const wslBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    ...stubBackendInstance,
    id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
    label: Effect.succeed("Ubuntu"),
  };
  const layerBackend =
    options.backendInstances !== undefined
      ? DesktopBackendPool.layerTest(options.backendInstances)
      : Layer.succeed(
          DesktopBackendPool.DesktopBackendPool,
          DesktopBackendPool.DesktopBackendPool.of({
            get: Effect.fn("DesktopBackendPool.get")(function (id) {
              return Effect.sync(() => {
                if (id === stubBackendInstance.id) return Option.some(stubBackendInstance);
                if (wslBackendEnabled && id === wslBackendInstance.id) {
                  return Option.some(wslBackendInstance);
                }
                return Option.none();
              });
            }),
            list: Effect.sync(() =>
              wslBackendEnabled ? [stubBackendInstance, wslBackendInstance] : [stubBackendInstance],
            ),
            primary: Effect.succeed(stubBackendInstance),
            register: Effect.fn("DesktopBackendPool.register")(function () {
              return Effect.die("DesktopBackendPool.layerTest does not support register");
            }),
            unregister: Effect.fn("DesktopBackendPool.unregister")(function () {
              return Effect.die("DesktopBackendPool.layerTest does not support unregister");
            }),
          }),
        );

  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: `/tmp/t3-desktop-updates-home-${process.pid}`,
    platform: options.platform ?? "darwin",
    processArch: "x64",
    appVersion: options.appVersion ?? "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
          T3CODE_DESKTOP_MOCK_UPDATES: "true",
          T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
          ...options.env,
        }),
      ),
    ),
  );

  let testSettings: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...(options.savedChannel === undefined
      ? {}
      : { updateChannel: options.savedChannel, updateChannelConfiguredByUser: true }),
    ...(options.savedClubHubEnvironment === undefined
      ? {}
      : { clubHubEnvironment: options.savedClubHubEnvironment }),
  };
  const setUpdateChannelError = options.setUpdateChannelError;
  const layerSettings =
    setUpdateChannelError ||
    options.beforeSetUpdateChannel ||
    options.savedChannel ||
    options.savedClubHubEnvironment !== undefined
      ? Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
          get: Effect.sync(() => testSettings),
          load: Effect.sync(() => testSettings),
          setMainWindowBounds: () => Effect.die("unexpected main window bounds update"),
          setServerExposureMode: () => Effect.die("unexpected server exposure update"),
          setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
          setUpdateChannel: (channel) =>
            setUpdateChannelError
              ? Effect.fail(setUpdateChannelError)
              : (options.beforeSetUpdateChannel ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      const changed = testSettings.updateChannel !== channel;
                      testSettings = {
                        ...testSettings,
                        updateChannel: channel,
                        updateChannelConfiguredByUser: true,
                      };
                      return { settings: testSettings, changed };
                    }),
                  ),
                ),
          setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
          setWslDistro: () => Effect.die("unexpected WSL distro change"),
          setClubHubEnvironment: () => Effect.die("unexpected Club Hub environment change"),
          setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
          setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
          applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
          applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
        } satisfies DesktopAppSettings.DesktopAppSettings["Service"])
      : DesktopAppSettings.layer;

  const updateRestartMarkers = new Set<string>();
  const updateMarkerContents = new Map<string, string>();
  const installRecords = new Map<string, string>();
  let previousInstallRecord = options.installRecord;
  const isInstallRecord = (path: string) =>
    path.endsWith(DesktopUpdates.DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const layerFileSystem = FileSystem.layerNoop({
    readFileString: (path) => {
      const installRecord = isInstallRecord(path)
        ? (installRecords.get(path) ?? previousInstallRecord)
        : undefined;
      if (installRecord !== undefined) return Effect.succeed(installRecord);
      return path === "/missing/resources/package-type" && options.packageType !== undefined
        ? Effect.succeed(options.packageType)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "readFileString",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          );
    },
    makeDirectory: () => Effect.void,
    writeFileString: (path, data) =>
      Effect.sync(() => {
        if (isInstallRecord(path)) installRecords.set(path, data);
        else {
          if (path.endsWith("/desktop-update-restart")) updateRestartMarkers.add(path);
          updateMarkerContents.set(path, data);
        }
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        const contents = updateMarkerContents.get(from);
        if (contents !== undefined) updateMarkerContents.set(to, contents);
        updateMarkerContents.delete(from);
      }),
    remove: (path) =>
      Effect.sync(() => {
        updateRestartMarkers.delete(path);
        updateMarkerContents.delete(path);
        installRecords.delete(path);
        if (isInstallRecord(path)) previousInstallRecord = undefined;
      }),
  });

  const layer = DesktopUpdates.layer.pipe(
    Layer.provide(layerFileSystem),
    Layer.provide(DesktopUpdatePolicy.layerTest(options.policy)),
    Layer.provideMerge(layerUpdater),
    Layer.provideMerge(layerApp),
    Layer.provideMerge(layerPowerMonitor),
    Layer.provideMerge(layerWindow),
    Layer.provideMerge(layerBackend),
    Layer.provideMerge(layerSshEnvironment),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(
      DesktopConfig.layerTest({
        T3CODE_HOME: `/tmp/t3-desktop-updates-test-${process.pid}`,
        T3CODE_DESKTOP_MOCK_UPDATES: "true",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
        ...options.env,
      }),
    ),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return {
    layer,
    setWslBackend: (enabled: boolean) => {
      wslBackendEnabled = enabled;
    },
    checkCount: () => checkCount,
    quitAndInstalls: () => quitAndInstallCount,
    quitAndInstallCalls,
    installSteps,
    updateRestartMarkers,
    updateInProgressMarker: () =>
      [...updateMarkerContents].find(([path]) => path.endsWith("/desktop-update-in-progress"))?.[1],
    installRecords,
    previousInstallRecord: () => previousInstallRecord,
    downloadCount: () => downloadCount,
    feedUrls: (): ElectronUpdater.ElectronUpdaterFeedUrl[] => feedUrls,
    fullChangelog: () => fullChangelog,
    /** Whether each feed check could offer an older release, and the flag now. */
    checkAllowedDowngrade,
    allowDowngrade: () => allowDowngrade,
    listenerCount: () =>
      Array.from(listeners.values()).reduce(
        (total, eventListeners) => total + eventListeners.size,
        0,
      ),
    appListenerCount: (eventName?: string) =>
      eventName === undefined
        ? Array.from(appListeners.values()).reduce((total, set) => total + set.size, 0)
        : (appListeners.get(eventName)?.size ?? 0),
    powerListenerCount: (eventName?: string) =>
      eventName === undefined
        ? Array.from(powerListeners.values()).reduce((total, set) => total + set.size, 0)
        : (powerListeners.get(eventName)?.size ?? 0),
    setHasFocusedWindow: (value: boolean) => {
      hasFocusedWindow = value;
    },
    setHasUnsavedRendererContent: (value: boolean) => {
      hasUnsavedRendererContent = value;
    },
    setSystemIdleTime: (seconds: number) => {
      systemIdleSeconds = seconds;
    },
    setSystemIdleState: (state: ElectronPowerMonitor.ElectronIdleState) => {
      systemIdleState = state;
    },
    emitApp: (eventName: string, ...args: readonly unknown[]) => {
      for (const listener of appListeners.get(eventName) ?? []) {
        listener(...args);
      }
    },
    emitPower: (
      eventName: "lock-screen" | "unlock-screen" | "on-ac" | "on-battery" | "suspend" | "resume",
    ) => {
      for (const listener of powerListeners.get(eventName) ?? []) {
        listener();
      }
    },
    sentStates,
    emit: (eventName: string, payload?: unknown) => {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}
