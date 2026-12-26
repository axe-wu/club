import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  DesktopUpdateChannelSchema,
  type DesktopRuntimeInfo,
  type DesktopUpdateActionResult,
  type DesktopUpdateChannel,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
} from "@t3tools/contracts";
import { errorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { clubDesktopUpdateFeedUrlForEnvironment } from "../club/ClubHubBundledConfig.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "./releaseNotes.ts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnManualReinstallRequired,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  resolveNotAppliedInstallVersion,
} from "./updateMachine.ts";
import {
  CLUB_MANUAL_DOWNLOAD_URL,
  isBelowMinimumAutoUpdateVersion,
  isUnrecoverableAutoUpdateFailure,
} from "./manualReinstall.ts";
import {
  canAutoDownloadDesktopUpdate,
  isSilentAutoInstallEligible,
  shouldSkipEventDrivenUpdateCheck,
} from "./updateEligibility.ts";

const CHANNEL_CHANGE_RETRY_DELAY = Duration.seconds(1);
const CHANNEL_CHANGE_RETRIES = 30;
const AUTO_UPDATE_STARTUP_DELAY = Duration.seconds(15);
const AUTO_UPDATE_POLL_INTERVAL = Duration.hours(4);
const EVENT_UPDATE_CHECK_COOLDOWN = Duration.minutes(15);
const WAKE_UPDATE_CHECK_DELAY = Duration.seconds(5);
const UPDATE_CHECK_WAIT = Duration.seconds(90);

type UpdateAction = "check" | "download" | "install" | "install-recovery" | "channel";

interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
  readonly failed: boolean;
}

const AppUpdateYmlConfig = Schema.Record(Schema.String, Schema.String);
type AppUpdateYmlConfig = typeof AppUpdateYmlConfig.Type;

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  // Malformed notes must not block update-state decoding; normalizeDesktopUpdateReleaseNotes validates separately.
  releaseNotes: Schema.optional(Schema.Unknown),
  releaseName: Schema.optional(Schema.NullOr(Schema.String)),
  releaseDate: Schema.optional(Schema.String),
  minimumAutoUpdateVersion: Schema.optional(Schema.NullOr(Schema.String)),
});

const DownloadProgressInfo = Schema.Struct({
  percent: Schema.Number,
});
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
const DesktopUpdateInstallRecord = Schema.fromJsonString(
  Schema.Struct({ fromVersion: Schema.String, targetVersion: Schema.String }),
);
const decodeInstallRecord = Schema.decodeUnknownEffect(DesktopUpdateInstallRecord);
const encodeInstallRecord = Schema.encodeEffect(DesktopUpdateInstallRecord);

const decodeAppUpdateYmlConfig = Schema.decodeUnknownEffect(AppUpdateYmlConfig);
const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdateActionInProgressError extends Schema.TaggedError<DesktopUpdateActionInProgressError>()(
  "DesktopUpdateActionInProgressError",
  {
    action: Schema.Literals(["check", "download", "install", "channel"]),
    requestedChannel: DesktopUpdateChannelSchema,
  },
) {
  override get message(): string {
    return `Cannot change the desktop update channel to ${this.requestedChannel} while an update ${this.action} action is in progress.`;
  }
}

export class DesktopUpdateChannelPersistenceError extends Schema.TaggedError<DesktopUpdateChannelPersistenceError>()(
  "DesktopUpdateChannelPersistenceError",
  {
    channel: DesktopUpdateChannelSchema,
    cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
  },
) {
  override get message(): string {
    return `Failed to persist the ${this.channel} desktop update channel.`;
  }
}

export class DesktopUpdatePollerError extends Schema.TaggedError<DesktopUpdatePollerError>()(
  "DesktopUpdatePollerError",
  {
    poller: Schema.Literals(["startup", "poll", "wake", "focus"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.poller} poller failed.`;
  }
}

export class DesktopUpdateEventHandlingError extends Schema.TaggedError<DesktopUpdateEventHandlingError>()(
  "DesktopUpdateEventHandlingError",
  {
    event: Schema.Literals(["update-available", "download-progress", "update-downloaded"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to handle desktop update ${this.event} event.`;
  }
}

export class DesktopUpdaterReportedError extends Schema.TaggedError<DesktopUpdaterReportedError>()(
  "DesktopUpdaterReportedError",
  {
    operation: Schema.Literals(["check", "download", "install", "channel", "background"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop updater ${this.operation} operation reported an error.`;
  }
}

export class DesktopUpdateUnexpectedActionError extends Schema.TaggedError<DesktopUpdateUnexpectedActionError>()(
  "DesktopUpdateUnexpectedActionError",
  {
    action: Schema.Literals(["download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.action} action failed unexpectedly.`;
  }
}

export class DesktopUpdateChannelManagedError extends Schema.TaggedError<DesktopUpdateChannelManagedError>()(
  "DesktopUpdateChannelManagedError",
  {
    channel: DesktopUpdateChannelSchema,
    policyMessage: Schema.String,
  },
) {
  override get message(): string {
    return `${this.policyMessage} The ${this.channel} channel is not available.`;
  }
}

export const DesktopUpdateSetChannelError = Schema.Union([
  DesktopUpdateActionInProgressError,
  DesktopUpdateChannelPersistenceError,
  DesktopUpdateChannelManagedError,
]);
export type DesktopUpdateSetChannelError = typeof DesktopUpdateSetChannelError.Type;

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly isActionActive: Effect.Effect<boolean>;
    readonly isInstallActive: Effect.Effect<boolean>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: DesktopUpdateState;
        readonly changes: Stream.Stream<DesktopUpdateState>;
      },
      never,
      Scope.Scope
    >;
    readonly emitState: Effect.Effect<void>;
    readonly disabledReason: Effect.Effect<Option.Option<string>>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
    readonly setChannel: (
      channel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) => Effect.Effect<DesktopUpdateState, DesktopUpdateSetChannelError>;
    /** `allowDowngrade` is for a guarded track switch, which checked that older release. */
    readonly check: (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) => Effect.Effect<DesktopUpdateCheckResult>;
    readonly download: Effect.Effect<DesktopUpdateActionResult>;
    readonly install: Effect.Effect<DesktopUpdateActionResult>;
    /** Installs an already-downloaded update silently on normal app quit without relaunching. */
    readonly installOnQuit: Effect.Effect<boolean>;
    /** Whether the currently downloaded update is eligible for silent idle install & restart. */
    readonly isIdleInstallEligible: Effect.Effect<boolean>;
    /** Registers a lightweight callback notified when downloaded/hold eligibility changes. */
    readonly onIdleEligibilityChange: (
      listener: () => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Excludes `version` from automatic idle restart (e.g. after explicit cancel), keeping manual install. */
    readonly suppressAutoIdleInstall: (version: string) => Effect.Effect<void>;
    /** Installs an already-downloaded update silently when idle and relaunches. */
    readonly installOnIdle: (
      expectedVersion: string,
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
    /** Suspends local auto-download and quit-install until `expiresAt` (or clears when `null`). */
    readonly setAutomaticUpdatesHold: (expiresAt: number | null) => Effect.Effect<void>;
    readonly installPrepared: (
      expectedVersion: string,
      options?: { readonly skipRefresh?: boolean },
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
  }
>()("@t3tools/desktop/updates/DesktopUpdates") {}

const {
  logInfo: logUpdaterInfo,
  logWarning: logUpdaterWarning,
  logError: logUpdaterError,
} = DesktopObservability.makeComponentLogger("desktop-updater");

function redactMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512);
}

function summarizeCause(cause: unknown, depth: number): string {
  if (depth >= 3) return "[truncated cause]";
  if (Cause.isCause(cause)) {
    return cause.reasons
      .slice(0, 3)
      .map((reason) =>
        reason._tag === "Fail"
          ? summarizeCause(reason.error, depth + 1)
          : reason._tag === "Die"
            ? summarizeCause(reason.defect, depth + 1)
            : "Interrupted",
      )
      .join("; ");
  }
  if (typeof cause === "string") return redactMessage(cause);
  if (typeof cause !== "object" || cause === null) return errorTag(cause);

  const error = cause as {
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  const code =
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
      ? ` [${error.code}]`
      : "";
  const message = typeof error.message === "string" ? `: ${redactMessage(error.message)}` : "";
  const nested =
    error.cause === undefined ? "" : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
  return `${errorTag(cause)}${code}${message}${nested}`;
}

export function describeUpdateErrorCause(cause: unknown): string {
  try {
    return summarizeCause(cause, 0).slice(0, 1024);
  } catch {
    return "UnknownError";
  }
}

function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  const entries: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match?.[1] && match[2]) {
      entries[match[1]] = match[2].trim();
    }
  }

  return decodeAppUpdateYmlConfig(entries).pipe(
    Effect.map((config) => (config.provider ? Option.some(config) : Option.none())),
    Effect.orElseSucceed(() => Option.none<AppUpdateYmlConfig>()),
  );
}

function createBaseUpdateState(
  channel: DesktopUpdateChannel,
  disabledReason: Option.Option<string>,
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopUpdateState {
  const enabled = Option.isNone(disabledReason);
  return {
    ...createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, channel),
    enabled,
    status: enabled ? "idle" : "disabled",
    message: Option.getOrNull(disabledReason),
  };
}

function getCanRetryFromState(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null || state.downloadedVersion !== null;
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "downloaded";
}

function shouldBroadcastDownloadProgress(
  currentState: DesktopUpdateState,
  nextPercent: number,
): boolean {
  if (currentState.status !== "downloading") {
    return true;
  }

  const currentPercent = currentState.downloadPercent;
  if (currentPercent === null) {
    return true;
  }

  const previousStep = Math.floor(currentPercent / 10);
  const nextStep = Math.floor(nextPercent / 10);
  return nextStep !== previousStep || nextPercent === 100;
}

function getAutoUpdateDisabledReason(args: {
  policy: DesktopUpdatePolicy.UpdatePolicy;
  isDevelopment: boolean;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImage?: string | undefined;
  isDebPackage: boolean;
  disabledByEnv: boolean;
  hasUpdateFeedConfig: boolean;
}): string | null {
  if (args.policy.mode === "off") {
    return args.policy.message ?? "Updates are turned off on this machine.";
  }
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the T3CODE_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return "Automatic updates on Linux require the AppImage or the .deb package.";
  }
  return null;
}

function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

function resolveConfiguredUpdateFeedUrl(raw: Option.Option<string>): string | undefined {
  const value = Option.getOrUndefined(raw);
  if (value === undefined) return undefined;
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronApp = yield* Effect.serviceOption(ElectronApp.ElectronApp);
  const powerMonitor = yield* Effect.serviceOption(ElectronPowerMonitor.ElectronPowerMonitor);
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
  // Any user can set the mock flag or update URL env, so neither replaces an administrator's update source.
  const mockUpdates = config.mockUpdates && policy.message === null;
  const configuredUpdateFeedUrl =
    policy.message === null ? resolveConfiguredUpdateFeedUrl(config.updateFeedUrl) : undefined;

  const appUpdateYmlConfigRef = yield* Ref.make<Option.Option<AppUpdateYmlConfig>>(Option.none());
  const activeUpdateActionRef = yield* Ref.make<Option.Option<UpdateAction>>(Option.none());
  const installRunningBackendsRef = yield* Ref.make<
    ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>
  >([]);
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastLoggedDownloadMilestoneRef = yield* Ref.make(-1);
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  const autoDownloadAttemptedVersionRef = yield* Ref.make(Option.none<string>());
  const autoIdleInstallAttemptedVersionRef = yield* Ref.make(Option.none<string>());
  // Tracks whether the currently downloaded version is still authoritatively offered by the feed
  // (cleared on update-not-available / manual-reinstall / track change, preserved on network errors).
  const quitInstallEligibleVersionRef = yield* Ref.make(Option.none<string>());
  const automaticUpdatesHoldUntilRef = yield* Ref.make<number | null>(null);
  const configureScopeRef = yield* Ref.make<Option.Option<Scope.Scope>>(Option.none());
  const holdExpiryFiberRef = yield* Ref.make<Option.Option<Fiber.Fiber<void, never>>>(
    Option.none(),
  );
  const idleEligibilityListeners = new Set<() => void>();
  const notifyIdleEligibilityListeners = Effect.sync(() => {
    for (const listener of idleEligibilityListeners) {
      listener();
    }
  });
  const nextEventCheckAllowedAtMsRef = yield* Ref.make(0);
  const wakeCheckPendingRef = yield* Ref.make(false);
  // The release a track switch's database check cleared. A build crosses to another track only
  // through such a switch, and never below that release: version order alone cannot tell whether
  // a Stable knows a Nightly's migrations.
  const releaseFloorRef = yield* Ref.make(Option.none<string>());
  const offerable = (version: string, state: DesktopUpdateState) =>
    Ref.get(releaseFloorRef).pipe(
      Effect.map(
        (floor) =>
          desktopUpdateChannelOf(version) === state.channel &&
          (Option.isSome(floor)
            ? compareSemverVersions(version, floor.value) >= 0
            : desktopUpdateChannelOf(environment.appVersion) === state.channel),
      ),
    );
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(
      environment.appVersion,
      environment.runtimeInfo,
      environment.defaultDesktopSettings.updateChannel,
    ),
  );

  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  // Serialize writes and publishes against subscription so snapshots cannot overlap the first change.
  const stateMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.getAndSet(updateStateRef, state).pipe(
          Effect.tap(() => PubSub.publish(stateChanges, state)),
        ),
      )
      .pipe(
        Effect.tap((previous) =>
          previous.status === "downloaded" || state.status === "downloaded"
            ? notifyIdleEligibilityListeners
            : Effect.void,
        ),
        Effect.andThen(emitState),
      );

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const nextState = f(state);
        return setState(nextState).pipe(Effect.as(nextState));
      }),
    );

  const readAppUpdateYml = fileSystem.readFileString(environment.appUpdateYmlPath, "utf-8").pipe(
    Effect.option,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
        onSome: parseAppUpdateYml,
      }),
    ),
  );

  // electron-updater uses this marker to install .deb updates with dpkg.
  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.resourcesPath, "package-type"))
          .pipe(
            Effect.map((packageType) => packageType.trim() === "deb"),
            Effect.orElseSucceed(() => false),
          )
      : false;

  const hasUpdateFeedConfig = Ref.get(appUpdateYmlConfigRef).pipe(
    Effect.flatMap((appUpdateYmlConfig) =>
      desktopSettings.get.pipe(
        Effect.map(
          (settings) =>
            Option.isSome(appUpdateYmlConfig) ||
            mockUpdates ||
            policy.feedUrl !== undefined ||
            configuredUpdateFeedUrl !== undefined ||
            (environment.isPackaged &&
              policy.message === null &&
              settings.clubHubEnvironment !== null),
        ),
      ),
    ),
  );

  const resolveDisabledReason = Effect.gen(function* () {
    const hasFeedConfig = yield* hasUpdateFeedConfig;
    return Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        policy,
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.getOrUndefined(config.appImagePath),
        isDebPackage,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig: hasFeedConfig,
      }),
    );
  });

  // Without nightly, an install on that channel stays put until its user picks stable: moving it
  // silently would be a downgrade nobody asked for, and checking nightly would break the policy.
  const channelBlockedReason = (channel: DesktopUpdateChannel): Option.Option<string> =>
    channel === "nightly" && !policy.allowNightly
      ? Option.some(
          `${policy.message ?? "Nightly updates are turned off on this machine."} Switch to the stable channel to keep getting updates.`,
        )
      : Option.none();

  const resolveStateDisabledReason = (channel: DesktopUpdateChannel) =>
    resolveDisabledReason.pipe(Effect.map(Option.orElse(() => channelBlockedReason(channel))));

  const activeUpdateAction = Ref.get(activeUpdateActionRef);

  const tryStartUpdateAction = (action: UpdateAction): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) ? [false, activeAction] : [true, Option.some(action)],
    );

  const tryStartChannelChange = Ref.modify(activeUpdateActionRef, (activeAction) =>
    Option.isSome(activeAction)
      ? [activeAction, activeAction]
      : [Option.none<UpdateAction>(), Option.some<UpdateAction>("channel")],
  );

  const finishUpdateAction = (action: UpdateAction): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished = Option.isSome(activeAction) && activeAction.value === action;
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  // Re-runs admit after each finished action, so a caller waiting on a check decides on its result.
  const admitAfterCheck = Effect.fn("desktop.updates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const applyAutoUpdaterChannel = Effect.fn("desktop.updates.applyAutoUpdaterChannel")(function* (
    channel: DesktopUpdateChannel,
  ) {
    yield* Effect.annotateCurrentSpan({ channel });
    const allowsPrerelease = channel === "nightly";
    yield* electronUpdater.setChannel(channel);
    yield* electronUpdater.setAllowPrerelease(allowsPrerelease);
    // An older build can lack migrations this one ran. Only a guarded track switch's own check
    // may offer one.
    yield* electronUpdater.setAllowDowngrade(false);
    yield* electronUpdater.setFullChangelog(allowsPrerelease);
    yield* logUpdaterInfo("using update channel", {
      channel,
      allowPrerelease: allowsPrerelease,
      fullChangelog: allowsPrerelease,
    });
  });

  // The flag is shared updater state, so callers flip it only while holding a reservation.
  const runUpdaterCheck = Effect.fn("desktop.updates.runUpdaterCheck")(function* (
    allowDowngrade: boolean,
  ) {
    const restoreDowngrade = yield* electronUpdater.allowDowngrade;
    if (allowDowngrade) yield* electronUpdater.setAllowDowngrade(true);
    return yield* electronUpdater.checkForUpdates.pipe(
      Effect.ensuring(electronUpdater.setAllowDowngrade(restoreDowngrade).pipe(Effect.ignore)),
    );
  });

  const checkForUpdates = Effect.fn("desktop.updates.checkForUpdates")(function* (
    reason: string,
    actionReservation: "acquire" | "held" = "acquire",
    allowDowngrade = false,
  ) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const state = yield* Ref.get(updateStateRef);
    // A configured updater is disabled only by a channel the managed policy blocks.
    if (state.status === "disabled") return false;
    if (state.status === "downloading") {
      yield* logUpdaterInfo("skipping update check while update is active", {
        reason,
        status: state.status,
      });
      return false;
    }

    if (actionReservation === "acquire" && !(yield* tryStartUpdateAction("check"))) return false;

    const nowMs = yield* Clock.currentTimeMillis;
    yield* Ref.set(
      nextEventCheckAllowedAtMsRef,
      nowMs + Duration.toMillis(EVENT_UPDATE_CHECK_COOLDOWN),
    );

    const check = Effect.gen(function* () {
      // An offer stays on screen while re-checking, so finding it again changes nothing.
      if (!isOffered(state)) {
        yield* setState(reduceDesktopUpdateStateOnCheckStart(state, yield* currentIsoTimestamp));
      }
      yield* logUpdaterInfo("checking for updates", { reason });

      return yield* runUpdaterCheck(allowDowngrade).pipe(
        Effect.as(true),
        Effect.catchTags({
          ElectronUpdaterCheckForUpdatesError: Effect.fn(
            "desktop.updates.handleCheckForUpdatesFailure",
          )(function* (error) {
            const failedAt = yield* currentIsoTimestamp;
            const cause = describeUpdateErrorCause(error.cause);
            yield* updateState((current) =>
              policy.feedUrl === undefined &&
              isUnrecoverableAutoUpdateFailure({
                context: "check",
                message: error.message,
                cause,
                targetVersion: current.availableVersion,
                notAppliedVersion: current.notAppliedVersion,
              })
                ? reduceDesktopUpdateStateOnManualReinstallRequired(current, {
                    checkedAt: failedAt,
                    manualReinstallUrl: CLUB_MANUAL_DOWNLOAD_URL,
                    message: `${error.message} ${cause}`,
                    errorContext: "check",
                  })
                : reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return true;
          }),
        }),
      );
    });

    return yield* actionReservation === "held"
      ? check
      : check.pipe(
          Effect.onInterrupt(() => setState(state)),
          Effect.ensuring(finishUpdateAction("check")),
        );
  });

  // Install refreshes before downloading, and a second check could pick a stale, older release.
  const downloadAvailableUpdate = Effect.fn("desktop.updates.downloadAvailableUpdate")(function* (
    refresh: boolean,
  ) {
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          const state = yield* Ref.get(updateStateRef);
          if (
            !(yield* Ref.get(updaterConfiguredRef)) ||
            state.status !== "available" ||
            state.manualReinstallUrl !== undefined
          ) {
            return "refused" as const;
          }
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          return (yield* tryStartUpdateAction("download"))
            ? ("admitted" as const)
            : ("refused" as const);
        }),
      ),
    );
    if (admission === "refused") {
      return { accepted: false, completed: false };
    }

    const offered = yield* Ref.get(updateStateRef);
    let state = offered;
    return yield* Effect.gen(function* () {
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        yield* logUpdaterInfo("checking for updates", { reason: "download" });
        yield* runUpdaterCheck(
          offered.channel !== desktopUpdateChannelOf(environment.appVersion),
        ).pipe(
          // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
          Effect.catchTags({
            ElectronUpdaterCheckForUpdatesError: (error) =>
              logUpdaterWarning(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
              }),
          }),
        );
      }
      state = yield* Ref.get(updateStateRef);
      if (state.status !== "available" || state.manualReinstallUrl !== undefined) {
        return { accepted: true, completed: false };
      }
      yield* setState(reduceDesktopUpdateStateOnDownloadStart(state));
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );
      yield* logUpdaterInfo("downloading update");
      yield* electronUpdater.downloadUpdate;
      return { accepted: true, completed: true };
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("desktop.updates.handleDownloadFailure")(
          function* (error) {
            const cause = describeUpdateErrorCause(error.cause);
            yield* updateState((current) =>
              policy.feedUrl === undefined &&
              isUnrecoverableAutoUpdateFailure({
                context: "download",
                message: error.message,
                cause,
                targetVersion: current.availableVersion,
                notAppliedVersion: current.notAppliedVersion,
              })
                ? reduceDesktopUpdateStateOnManualReinstallRequired(current, {
                    manualReinstallUrl: CLUB_MANUAL_DOWNLOAD_URL,
                    message: `${error.message} ${cause}`,
                    errorContext: "download",
                  })
                : reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return { accepted: true, completed: false };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) => (current.status === "downloading" ? state : current)).pipe(
          Effect.asVoid,
        ),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdateUnexpectedActionError({ action: "download", cause });
        return Effect.gen(function* () {
          yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: describeUpdateErrorCause(error.cause),
            action: error.action,
          });
          return { accepted: true, completed: false };
        });
      }),
      Effect.ensuring(finishUpdateAction("download")),
    );
  });

  const updateRestartMarkerDir = environment.path.join(environment.baseDir, "runtime");
  const updateRestartMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_RESTART_MARKER_FILE,
  );
  const writeUpdateRestartMarker = fileSystem
    .makeDirectory(updateRestartMarkerDir, { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(updateRestartMarkerPath, "")),
      Effect.catch((error) =>
        logUpdaterWarning("Could not write the update restart marker.", { errorTag: error._tag }),
      ),
    );

  const updateInProgressMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  );
  const encodeUpdateMarker = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
  );
  const updateInProgressTempPath = `${updateInProgressMarkerPath}.tmp`;
  const writeUpdateInProgressMarker = Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const contents = yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    });
    yield* fileSystem.writeFileString(updateInProgressTempPath, contents);
    yield* fileSystem.rename(updateInProgressTempPath, updateInProgressMarkerPath);
  }).pipe(
    Effect.ensuring(
      fileSystem.remove(updateInProgressTempPath, { force: true }).pipe(Effect.ignore),
    ),
    Effect.catch((error) =>
      logUpdaterWarning("Could not write the update-in-progress marker.", { errorTag: error._tag }),
    ),
  );
  const removeUpdateInProgressMarker = fileSystem
    .remove(updateInProgressMarkerPath, { force: true })
    .pipe(Effect.ignore);

  // Failed or interrupted installs leave no replacement backend; later quits must release the tunnel.
  const removeUpdateRestartMarker = fileSystem
    .remove(updateRestartMarkerPath, { force: true })
    .pipe(Effect.ignore);

  const installRecordPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  );
  const writeInstallRecord = (targetVersion: string) =>
    encodeInstallRecord({ fromVersion: environment.appVersion, targetVersion }).pipe(
      Effect.flatMap((text) => fileSystem.writeFileString(installRecordPath, text)),
      Effect.catch((error) =>
        logUpdaterWarning("Could not record the update install.", { errorTag: error._tag }),
      ),
    );
  const removeInstallRecord = fileSystem
    .remove(installRecordPath, { force: true })
    .pipe(Effect.ignore);

  const readNotAppliedInstallVersion = fileSystem.readFileString(installRecordPath).pipe(
    Effect.flatMap(decodeInstallRecord),
    Effect.option,
    Effect.map((record) =>
      Option.flatMap(record, (value) =>
        Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
      ),
    ),
    Effect.tap((notAppliedVersion) =>
      Option.isNone(notAppliedVersion) ? removeInstallRecord : Effect.void,
    ),
  );

  const baseUpdateState = (channel: DesktopUpdateChannel, disabledReason: Option.Option<string>) =>
    Ref.get(notAppliedVersionRef).pipe(
      Effect.map((notAppliedVersion) => ({
        ...createBaseUpdateState(channel, disabledReason, environment),
        // Callers fall back to the channel's reason only when nothing else turns updates off.
        ...(Option.isSome(disabledReason) &&
        disabledReason.value === Option.getOrUndefined(channelBlockedReason(channel))
          ? { channelBlockedByPolicy: true as const }
          : {}),
        ...Option.match(notAppliedVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ notAppliedVersion: version }),
        }),
      })),
    );

  const resetInstallAction = Effect.all(
    [
      finishUpdateAction("install"),
      Ref.set(desktopState.quitting, false),
      Ref.set(installRunningBackendsRef, []),
      removeUpdateRestartMarker,
      removeUpdateInProgressMarker,
      removeInstallRecord,
    ],
    { discard: true },
  );

  const recoverFailedInstall = Effect.fn("desktop.updates.recoverFailedInstall")(function* (
    message: string,
    causeDetail?: string,
  ) {
    const ownsRecovery = yield* Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) && activeAction.value === "install"
        ? ([true, Option.some<UpdateAction>("install-recovery")] as const)
        : ([false, activeAction] as const),
    );
    if (!ownsRecovery) return;

    yield* Ref.set(desktopState.quitting, false);
    yield* removeUpdateRestartMarker;
    yield* removeUpdateInProgressMarker;
    yield* removeInstallRecord;
    yield* Effect.gen(function* () {
      const runningInstances = yield* Ref.getAndSet(installRunningBackendsRef, []);
      const instances = (yield* pool.list).filter((instance) =>
        runningInstances.includes(instance),
      );
      const restartExit = yield* Effect.forEach(instances, (instance) => instance.start, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.exit);
      yield* updateState((current) =>
        policy.feedUrl === undefined &&
        isUnrecoverableAutoUpdateFailure({
          context: "install",
          message,
          cause: causeDetail,
          targetVersion: current.downloadedVersion ?? current.availableVersion,
          notAppliedVersion: current.notAppliedVersion,
        })
          ? reduceDesktopUpdateStateOnManualReinstallRequired(current, {
              manualReinstallUrl: CLUB_MANUAL_DOWNLOAD_URL,
              message: causeDetail ? `${message} ${causeDetail}` : message,
              errorContext: "install",
            })
          : reduceDesktopUpdateStateOnInstallFailure(current, message),
      );
      if (Exit.isFailure(restartExit)) {
        yield* logUpdaterError("Desktop update install recovery could not restart every backend.");
      }
    }).pipe(
      Effect.catchCause(() =>
        logUpdaterError("Desktop update install recovery failed unexpectedly."),
      ),
      Effect.ensuring(finishUpdateAction("install-recovery")),
    );
  });

  const installDownloadedUpdate = (
    expectedVersion?: string,
    options?: { readonly waitForCheck?: boolean },
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const waitForCheck = options?.waitForCheck !== false;
        const admission = yield* admitAfterCheck(
          Effect.gen(function* () {
            const state = yield* Ref.get(updateStateRef);
            const activeAction = yield* Ref.get(activeUpdateActionRef);
            const hasExpectedDownload =
              state.downloadedVersion !== null &&
              (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (
              (yield* Ref.get(desktopState.quitting)) ||
              !(yield* Ref.get(updaterConfiguredRef)) ||
              state.manualReinstallUrl !== undefined ||
              !hasExpectedDownload
            ) {
              return "refused" as const;
            }
            if (Option.isSome(activeAction)) {
              return waitForCheck && activeAction.value === "check"
                ? ("wait-for-check" as const)
                : ("refused" as const);
            }
            const hasInstallableDownload =
              state.status === "downloaded" ||
              (state.status === "error" &&
                (state.errorContext === null || state.errorContext === "install"));
            if (!hasInstallableDownload) return "refused" as const;
            return (yield* tryStartUpdateAction("install"))
              ? ("admitted" as const)
              : ("refused" as const);
          }),
        );
        if (admission === "refused") {
          return { accepted: false, completed: false, failed: false };
        }

        yield* Ref.set(desktopState.quitting, true);
        yield* Ref.set(installRunningBackendsRef, []);

        return yield* Effect.gen(function* () {
          yield* writeUpdateRestartMarker;
          yield* writeUpdateInProgressMarker;
          const { downloadedVersion } = yield* Ref.get(updateStateRef);
          if (downloadedVersion !== null) yield* writeInstallRecord(downloadedVersion);
          // Stop pooled backends and SSH tunnels before quitAndInstall can outrun their scope finalizers.
          const instances = yield* pool.list;
          // stop clears desiredRunning, so retain the recovery set beforehand.
          const runningInstances = yield* Effect.filter(instances, (instance) =>
            instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
          );
          yield* Ref.set(installRunningBackendsRef, runningInstances);
          yield* Effect.all(
            [
              Effect.forEach(
                instances,
                (instance) =>
                  instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
                { concurrency: "unbounded" },
              ),
              sshEnvironment.closeAllTunnels,
            ],
            { concurrency: "unbounded" },
          );
          yield* electronUpdater.quitAndInstall({
            isSilent: true,
            isForceRunAfter: true,
          });
          return { accepted: true, completed: false, failed: false };
        }).pipe(
          Effect.catchTags({
            ElectronUpdaterQuitAndInstallError: Effect.fn("desktop.updates.handleInstallFailure")(
              function* (error) {
                const cause = describeUpdateErrorCause(error.cause);
                yield* recoverFailedInstall(error.message, cause);
                yield* logUpdaterError(error.message, {
                  errorTag: error._tag,
                  cause,
                  channel: error.channel,
                  isSilent: error.isSilent,
                  isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
              },
            ),
          }),
          Effect.onInterrupt(() => resetInstallAction),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              const error = new DesktopUpdateUnexpectedActionError({ action: "install", cause });
              yield* recoverFailedInstall(error.message);
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
                action: error.action,
              });
              return { accepted: true, completed: false, failed: true };
            }),
          ),
        );
      }),
    ).pipe(Effect.withSpan("desktop.updates.installDownloadedUpdate"));

  const installWithExpectedVersion = Effect.fn("desktop.updates.install")(function* (
    expectedVersion?: string,
    options?: { readonly skipRefresh?: boolean; readonly waitForCheck?: boolean },
  ) {
    if (yield* Ref.get(desktopState.quitting)) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    let installVersion = expectedVersion;
    // A download can be hours old: a release published since replaces it before restarting.
    const retained = yield* Ref.get(updateStateRef);
    if (
      options?.skipRefresh !== true &&
      retained.downloadedVersion !== null &&
      (expectedVersion === undefined || retained.downloadedVersion === expectedVersion) &&
      (yield* checkForUpdates(
        "install",
        "acquire",
        retained.channel !== desktopUpdateChannelOf(environment.appVersion),
      )) &&
      (yield* Ref.get(updateStateRef)).status === "available"
    ) {
      const refreshed = yield* Ref.get(updateStateRef);
      // electron-updater compares a stale feed with the running build, not the retained download.
      if (
        refreshed.availableVersion === null ||
        compareSemverVersions(refreshed.availableVersion, retained.downloadedVersion) <= 0
      ) {
        yield* setState(retained);
      } else {
        const download = yield* downloadAvailableUpdate(false);
        if (!download.completed) {
          return {
            accepted: download.accepted,
            completed: false,
            failed: download.accepted,
            state: yield* Ref.get(updateStateRef),
          };
        }
        if (expectedVersion !== undefined) {
          installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
        }
      }
    }
    const result = yield* installDownloadedUpdate(
      installVersion,
      options?.waitForCheck === undefined ? undefined : { waitForCheck: options.waitForCheck },
    );
    return {
      accepted: result.accepted,
      completed: result.completed,
      failed: result.failed,
      state: yield* Ref.get(updateStateRef),
    };
  });

  const isAutomaticUpdatesHeld = Effect.gen(function* () {
    const holdUntil = yield* Ref.get(automaticUpdatesHoldUntilRef);
    if (holdUntil === null) return false;
    const now = yield* Clock.currentTimeMillis;
    if (now >= holdUntil) {
      yield* Ref.set(automaticUpdatesHoldUntilRef, null);
      yield* notifyIdleEligibilityListeners;
      return false;
    }
    return true;
  });

  const canRunSilentInstall =
    /* Eligibility checks run on discrete state/away boundaries; avoid noisy trace spans. */
    Effect.fnUntraced(function* (options?: { readonly excludeIdleAttempted?: boolean }) {
      const state = yield* Ref.get(updateStateRef);
      const updaterConfigured = yield* Ref.get(updaterConfiguredRef);
      const held = yield* isAutomaticUpdatesHeld;
      const eligibleVersion = Option.getOrNull(yield* Ref.get(quitInstallEligibleVersionRef));
      const excludedVersion = options?.excludeIdleAttempted
        ? Option.getOrNull(yield* Ref.get(autoIdleInstallAttemptedVersionRef))
        : null;
      return isSilentAutoInstallEligible({
        platform: environment.platform,
        policyMode: policy.mode,
        updaterConfigured,
        automaticUpdatesHeld: held,
        state,
        appVersion: environment.appVersion,
        eligibleDownloadedVersion: eligibleVersion,
        excludedVersion,
      });
    });

  const isIdleInstallEligible = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return false;
    return yield* canRunSilentInstall({ excludeIdleAttempted: true });
  });

  const checkAndAutoDownload = Effect.fn("desktop.updates.checkAndAutoDownload")(function* (
    reason: "startup" | "poll" | "wake" | "focus",
  ) {
    const checked = yield* checkForUpdates(reason);
    if (!checked) return;
    yield* Effect.yieldNow;
    if (yield* isAutomaticUpdatesHeld) return;
    const state = yield* Ref.get(updateStateRef);
    const attemptedVersion = Option.getOrNull(yield* Ref.get(autoDownloadAttemptedVersionRef));
    const downloadCandidate = {
      policyMode: policy.mode,
      state,
      appVersion: environment.appVersion,
      attemptedVersion,
    };
    if (!canAutoDownloadDesktopUpdate(downloadCandidate)) {
      return;
    }
    const targetVersion = downloadCandidate.state.availableVersion;
    yield* logUpdaterInfo("auto-downloading available update in background", {
      reason,
      version: targetVersion,
    });
    const result = yield* downloadAvailableUpdate(false);
    if (result.accepted) {
      yield* Ref.set(autoDownloadAttemptedVersionRef, Option.some(targetVersion));
    }
  });

  const shouldRunEventDrivenCheck = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;
    if (Option.isSome(yield* activeUpdateAction)) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    const nextAllowedAtMs = yield* Ref.get(nextEventCheckAllowedAtMsRef);
    const state = yield* Ref.get(updateStateRef);
    const eligibleVersion = Option.getOrNull(yield* Ref.get(quitInstallEligibleVersionRef));
    if (
      shouldSkipEventDrivenUpdateCheck({
        nowMs,
        nextAllowedAtMs,
        state,
        eligibleDownloadedVersion: eligibleVersion,
      })
    ) {
      return false;
    }
    return !(yield* isAutomaticUpdatesHeld);
  });

  const logPollerError = (
    poller: "startup" | "poll" | "wake" | "focus",
    cause: Cause.Cause<unknown>,
  ) => {
    if (Cause.hasInterruptsOnly(cause)) {
      return Effect.void;
    }
    const error = new DesktopUpdatePollerError({ poller, cause });
    return logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      poller: error.poller,
    });
  };

  const installOnQuit = Effect.fn("desktop.updates.installOnQuit")(function* () {
    if (!(yield* canRunSilentInstall())) {
      return false;
    }
    const state = yield* Ref.get(updateStateRef);
    if (state.downloadedVersion === null) {
      return false;
    }
    if (!(yield* tryStartUpdateAction("install"))) {
      return false;
    }

    const targetVersion = state.downloadedVersion;
    yield* writeInstallRecord(targetVersion);
    return yield* sshEnvironment.closeAllTunnels.pipe(
      Effect.andThen(
        electronUpdater.quitAndInstall({
          isSilent: true,
          isForceRunAfter: false,
        }),
      ),
      Effect.andThen(
        logUpdaterInfo("installing downloaded update on quit", { version: targetVersion }),
      ),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* removeInstallRecord;
          yield* finishUpdateAction("install");
          yield* logUpdaterWarning(
            "failed to install downloaded update on quit; quitting normally",
            {
              version: targetVersion,
              cause: describeUpdateErrorCause(cause),
            },
          );
          return false;
        }),
      ),
    );
  });

  const installOnIdle = Effect.fn("desktop.updates.installOnIdle")(function* (
    expectedVersion: string,
  ) {
    const state = yield* Ref.get(updateStateRef);
    if (!(yield* isIdleInstallEligible) || state.downloadedVersion !== expectedVersion) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state,
      };
    }
    const previousAttempted = yield* Ref.getAndSet(
      autoIdleInstallAttemptedVersionRef,
      Option.some(expectedVersion),
    );
    yield* logUpdaterInfo("installing downloaded update while idle", { version: expectedVersion });
    const result = yield* installWithExpectedVersion(expectedVersion, {
      skipRefresh: true,
      waitForCheck: false,
    });
    if (!result.accepted && !result.failed) {
      yield* Ref.set(autoIdleInstallAttemptedVersionRef, previousAttempted);
    }
    return result;
  });

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    yield* Ref.set(configureScopeRef, Option.some(scope));
    yield* Effect.addFinalizer(() =>
      Ref.set(configureScopeRef, Option.none()).pipe(
        Effect.andThen(Ref.getAndSet(holdExpiryFiberRef, Option.none())),
        Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Fiber.interrupt })),
      ),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    // Keep cold-start focus from bypassing the startup delay and adding launch-time IO.
    yield* Ref.set(
      nextEventCheckAllowedAtMsRef,
      nowMs + Duration.toMillis(AUTO_UPDATE_STARTUP_DELAY),
    );

    const scheduleEventCheck =
      /* Focus/wake cooldown checks must remain untraced so short-circuited events produce zero trace disk writes. */
      Effect.fnUntraced(function* (reason: "wake" | "focus") {
        if (reason === "focus" && (yield* Ref.get(wakeCheckPendingRef))) return;
        if (!(yield* shouldRunEventDrivenCheck)) return;
        if (reason === "wake") {
          if (yield* Ref.getAndSet(wakeCheckPendingRef, true)) return;
          yield* Effect.sleep(WAKE_UPDATE_CHECK_DELAY).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (!(yield* shouldRunEventDrivenCheck)) return;
                yield* checkAndAutoDownload("wake");
              }),
            ),
            Effect.ensuring(Ref.set(wakeCheckPendingRef, false)),
            Effect.catchCause((cause) => logPollerError("wake", cause)),
            Effect.forkIn(scope),
          );
          return;
        }
        yield* checkAndAutoDownload("focus").pipe(
          Effect.catchCause((cause) => logPollerError("focus", cause)),
          Effect.forkIn(scope),
        );
      });

    const context = yield* Effect.context<never>();
    const triggerEventCheck = (reason: "wake" | "focus") => {
      void Effect.runPromiseWith(context)(scheduleEventCheck(reason));
    };

    if (Option.isSome(powerMonitor)) {
      yield* powerMonitor.value.onSimpleEvent("resume", () => triggerEventCheck("wake"));
      yield* powerMonitor.value.onSimpleEvent("unlock-screen", () => triggerEventCheck("wake"));
    }
    if (Option.isSome(electronApp)) {
      yield* electronApp.value.on("browser-window-focus", () => triggerEventCheck("focus"));
    }

    yield* Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(
      Effect.andThen(checkAndAutoDownload("startup")),
      Effect.catchCause((cause) => logPollerError("startup", cause)),
      Effect.forkScoped,
    );
    yield* Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(
      Effect.andThen(checkAndAutoDownload("poll")),
      Effect.forever,
      Effect.catchCause((cause) => logPollerError("poll", cause)),
      Effect.forkScoped,
    );
  }).pipe(Effect.withSpan("desktop.updates.startPollers"));

  const handleUpdateAvailable = Effect.fn("desktop.updates.handleUpdateAvailable")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateAvailable")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring update outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            const checkedAt = yield* currentIsoTimestamp;
            yield* setState(reduceDesktopUpdateStateOnNoUpdate(state, checkedAt));
            yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            return;
          }
          const checkedAt = yield* currentIsoTimestamp;
          if (
            policy.feedUrl === undefined &&
            isBelowMinimumAutoUpdateVersion(environment.appVersion, info.minimumAutoUpdateVersion)
          ) {
            yield* Ref.set(quitInstallEligibleVersionRef, Option.none());
            yield* setState(
              reduceDesktopUpdateStateOnManualReinstallRequired(state, {
                availableVersion: info.version,
                checkedAt,
                manualReinstallUrl: CLUB_MANUAL_DOWNLOAD_URL,
                message: `Version ${environment.appVersion} is below minimum auto-update version ${info.minimumAutoUpdateVersion}.`,
                errorContext: "check",
              }),
            );
            yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            yield* logUpdaterInfo(
              "manual reinstall required because build is below minimum version",
              {
                currentVersion: environment.appVersion,
                availableVersion: info.version,
                minimumAutoUpdateVersion: info.minimumAutoUpdateVersion,
              },
            );
            return;
          }
          if (isOffered(state) && state.availableVersion === info.version) return;

          const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
            releaseNotesOfOfferedVersion(info),
            info.version,
            state.channel,
            info.releaseDate,
          );
          yield* setState(
            reduceDesktopUpdateStateOnUpdateAvailable(
              state,
              info.version,
              checkedAt,
              releaseNotes,
              omittedReleaseCount,
            ),
          );
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          yield* logUpdaterInfo("update available", {
            version: info.version,
            releaseNoteGroups: releaseNotes.length,
            omittedReleaseCount,
          });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-available", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateNotAvailable = Effect.gen(function* () {
    const checkedAt = yield* currentIsoTimestamp;
    const state = yield* Ref.get(updateStateRef);
    // An authoritative no-update response means any previously downloaded release was pulled/rolled back.
    yield* Ref.set(quitInstallEligibleVersionRef, Option.none());
    yield* setState(reduceDesktopUpdateStateOnNoUpdate(state, checkedAt));
    yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
    yield* logUpdaterInfo("no updates available");
  }).pipe(Effect.withSpan("desktop.updates.handleUpdateNotAvailable"));

  const handleUpdaterError = Effect.fn("desktop.updates.handleUpdaterError")(function* (
    cause: unknown,
  ) {
    const activeAction = yield* activeUpdateAction;
    const error = new DesktopUpdaterReportedError({
      operation: Option.match(activeAction, {
        onNone: () => "background" as const,
        onSome: (action) => (action === "install-recovery" ? "install" : action),
      }),
      cause,
    });
    const causeDetail = describeUpdateErrorCause(error.cause);
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(error.message, causeDetail);
      yield* logUpdaterError(error.message, {
        errorTag: error._tag,
        cause: causeDetail,
        operation: error.operation,
      });
      return;
    }

    if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      yield* updateState((current) =>
        policy.feedUrl === undefined &&
        isUnrecoverableAutoUpdateFailure({
          context: "background",
          message: error.message,
          cause: causeDetail,
          targetVersion: current.downloadedVersion ?? current.availableVersion,
          notAppliedVersion: current.notAppliedVersion,
        })
          ? reduceDesktopUpdateStateOnManualReinstallRequired(current, {
              checkedAt,
              manualReinstallUrl: CLUB_MANUAL_DOWNLOAD_URL,
              message: `${error.message} ${causeDetail}`,
              errorContext: current.errorContext,
            })
          : {
              ...current,
              status: "error",
              message: error.message,
              checkedAt,
              downloadPercent: null,
              errorContext: current.errorContext,
              canRetry: getCanRetryFromState(current),
            },
      );
    }

    yield* logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: causeDetail,
      operation: error.operation,
    });
  });

  const handleDownloadProgress = Effect.fn("desktop.updates.handleDownloadProgress")(function* (
    raw: unknown,
  ) {
    yield* decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyDownloadProgress")(function* (progress) {
          const state = yield* Ref.get(updateStateRef);
          const percent = Math.floor(progress.percent);
          if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null) {
            yield* setState(reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent));
          }
          const milestone = percent - (percent % 10);
          const lastLoggedMilestone = yield* Ref.get(lastLoggedDownloadMilestoneRef);
          if (milestone > lastLoggedMilestone) {
            yield* Ref.set(lastLoggedDownloadMilestoneRef, milestone);
            yield* logUpdaterInfo("download progress", { percent });
          }
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "download-progress", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateDownloaded = Effect.fn("desktop.updates.handleUpdateDownloaded")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateDownloaded")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          // A download can finish after its track switch moved on; never offer that build.
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring download outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            // Its progress events left the updater "downloading", which would block every check.
            if (state.status === "downloading") {
              yield* setState(
                reduceDesktopUpdateStateOnNoUpdate(state, yield* currentIsoTimestamp),
              );
            }
            return;
          }
          yield* Ref.set(quitInstallEligibleVersionRef, Option.some(info.version));
          yield* setState(reduceDesktopUpdateStateOnDownloadComplete(state, info.version));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-downloaded", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    isActionActive: activeUpdateAction.pipe(Effect.map(Option.isSome)),
    isInstallActive: activeUpdateAction.pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => resolveStateDisabledReason(state.channel)),
    ),
    configure: Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      // Runs synchronously up to the first await, so a check's outcome is applied before the
      // check's promise resolves and wakes the actions waiting on it.
      const runEffect = (effect: Effect.Effect<void>) => {
        void Effect.runPromiseWith(context)(effect);
      };

      const appUpdateYmlConfig = yield* readAppUpdateYml;
      yield* Ref.set(appUpdateYmlConfigRef, appUpdateYmlConfig);

      const notAppliedVersion = yield* readNotAppliedInstallVersion;
      yield* Ref.set(notAppliedVersionRef, notAppliedVersion);
      if (Option.isSome(notAppliedVersion)) {
        yield* logUpdaterWarning("the last update install did not apply", {
          version: environment.appVersion,
          targetVersion: notAppliedVersion.value,
        });
      }

      const settings = yield* desktopSettings.get;
      const runtimeClubUpdateFeedUrl =
        environment.isPackaged && policy.message === null && settings.clubHubEnvironment !== null
          ? clubDesktopUpdateFeedUrlForEnvironment(settings.clubHubEnvironment)
          : undefined;

      if (mockUpdates) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (policy.feedUrl !== undefined) {
        // The administrator's mirror replaces the GitHub feed baked into app-update.yml.
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: policy.feedUrl,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (configuredUpdateFeedUrl !== undefined) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: configuredUpdateFeedUrl,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (runtimeClubUpdateFeedUrl !== undefined) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: runtimeClubUpdateFeedUrl,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      }

      const disabledReason = yield* resolveDisabledReason;
      // A blocked nightly channel still lets the user switch back to stable, so it stays updatable.
      yield* Ref.set(desktopState.canInstallUpdates, Option.isNone(disabledReason));
      yield* setState(
        yield* baseUpdateState(
          settings.updateChannel,
          Option.orElse(disabledReason, () => channelBlockedReason(settings.updateChannel)),
        ),
      );
      if (Option.isSome(disabledReason)) {
        return;
      }
      yield* Ref.set(updaterConfiguredRef, true);

      yield* electronUpdater.setAutoDownload(false);
      yield* electronUpdater.setAutoInstallOnAppQuit(false);
      yield* applyAutoUpdaterChannel(settings.updateChannel);
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );

      if (isArm64HostRunningIntelBuild(environment.runtimeInfo)) {
        yield* logUpdaterInfo(
          "Apple Silicon host detected while running Intel build; updates will switch to arm64 packages",
        );
      }

      yield* electronUpdater.on("checking-for-update", () => {
        runEffect(
          logUpdaterInfo("looking for updates").pipe(
            Effect.withSpan("desktop.updates.handleCheckingForUpdate"),
          ),
        );
      });
      yield* electronUpdater.on("update-available", (info: unknown) => {
        runEffect(handleUpdateAvailable(info));
      });
      yield* electronUpdater.on("update-not-available", () => {
        runEffect(handleUpdateNotAvailable);
      });
      yield* electronUpdater.on("error", (error: unknown) => {
        runEffect(handleUpdaterError(error));
      });
      yield* electronUpdater.on("download-progress", (progress: unknown) => {
        runEffect(handleDownloadProgress(progress));
      });
      yield* electronUpdater.on("update-downloaded", (info: unknown) => {
        runEffect(handleUpdateDownloaded(info));
      });

      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.updates.configure")),
    setChannel: Effect.fn("desktop.updates.setChannel")(function* (
      nextChannel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) {
      yield* Effect.annotateCurrentSpan({ channel: nextChannel });
      if (Option.isSome(channelBlockedReason(nextChannel))) {
        return yield* new DesktopUpdateChannelManagedError({
          channel: nextChannel,
          policyMessage: policy.message ?? "Your administrator manages T3 Code updates.",
        });
      }
      // A background check holds the updater only briefly, so wait it out instead of refusing.
      const activeAction = yield* tryStartChannelChange.pipe(
        Effect.repeat({
          while: (active) => Option.isSome(active) && active.value === "check",
          schedule: Schedule.spaced(CHANNEL_CHANGE_RETRY_DELAY),
          times: CHANNEL_CHANGE_RETRIES,
        }),
      );
      if (Option.isSome(activeAction)) {
        return yield* new DesktopUpdateActionInProgressError({
          action: activeAction.value === "install-recovery" ? "install" : activeAction.value,
          requestedChannel: nextChannel,
        });
      }

      return yield* Effect.gen(function* () {
        const previousFloor = yield* Ref.getAndSet(
          releaseFloorRef,
          Option.fromNullishOr(options?.minimumVersion),
        );
        const state = yield* Ref.get(updateStateRef);
        const retained = state.downloadedVersion ?? state.availableVersion;
        // A build from another track re-checks, so retrying a track switch finds an older release.
        // So does a retained offer below the new floor, which must not install.
        if (
          nextChannel === state.channel &&
          nextChannel === desktopUpdateChannelOf(environment.appVersion) &&
          (retained === null || (yield* offerable(retained, state)))
        ) {
          return state;
        }

        yield* desktopSettings.setUpdateChannel(nextChannel).pipe(
          Effect.onError(() => Ref.set(releaseFloorRef, previousFloor)),
          Effect.mapError(
            (cause) => new DesktopUpdateChannelPersistenceError({ channel: nextChannel, cause }),
          ),
        );

        const disabledReason = yield* resolveDisabledReason;
        yield* Ref.set(quitInstallEligibleVersionRef, Option.none());
        yield* setState(yield* baseUpdateState(nextChannel, disabledReason));

        if (Option.isSome(disabledReason) || !(yield* Ref.get(updaterConfiguredRef))) {
          return yield* Ref.get(updateStateRef);
        }

        yield* applyAutoUpdaterChannel(nextChannel);
        // Only leaving the running build's track can need an older release.
        yield* checkForUpdates(
          "channel-change",
          "held",
          nextChannel !== desktopUpdateChannelOf(environment.appVersion),
        );
        return yield* Ref.get(updateStateRef);
      }).pipe(Effect.ensuring(finishUpdateAction("channel")));
    }),
    check: Effect.fn("desktop.updates.check")(function* (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) {
      yield* Effect.annotateCurrentSpan({ reason });
      if (!(yield* Ref.get(updaterConfiguredRef))) {
        return {
          checked: false,
          state: yield* Ref.get(updateStateRef),
        };
      }
      const checked = yield* checkForUpdates(reason, "acquire", options?.allowDowngrade === true);
      return {
        checked,
        state: yield* Ref.get(updateStateRef),
      };
    }),
    download: Effect.gen(function* () {
      const result = yield* downloadAvailableUpdate(true);
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(Effect.withSpan("desktop.updates.download")),
    install: installWithExpectedVersion().pipe(
      Effect.map(({ accepted, completed, state }) => ({ accepted, completed, state })),
    ),
    installOnQuit: installOnQuit(),
    isIdleInstallEligible,
    onIdleEligibilityChange: Effect.fnUntraced(function* (listener) {
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          idleEligibilityListeners.add(listener);
        }),
        () =>
          Effect.sync(() => {
            idleEligibilityListeners.delete(listener);
          }),
      ).pipe(Effect.asVoid);
    }),
    suppressAutoIdleInstall: Effect.fnUntraced(function* (version) {
      yield* Ref.set(autoIdleInstallAttemptedVersionRef, Option.some(version));
      yield* notifyIdleEligibilityListeners;
    }),
    installOnIdle,
    setAutomaticUpdatesHold: Effect.fnUntraced(function* (expiresAt) {
      const previousFiber = yield* Ref.getAndSet(holdExpiryFiberRef, Option.none());
      if (Option.isSome(previousFiber)) {
        yield* Fiber.interrupt(previousFiber.value);
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const effectiveExpiresAt =
        expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= nowMs ? null : expiresAt;
      const changed = yield* Ref.modify(automaticUpdatesHoldUntilRef, (current) => [
        current !== effectiveExpiresAt,
        effectiveExpiresAt,
      ]);
      if (effectiveExpiresAt !== null && Number.isFinite(effectiveExpiresAt)) {
        const configureScope = yield* Ref.get(configureScopeRef);
        if (Option.isSome(configureScope)) {
          const delayMs = effectiveExpiresAt - nowMs;
          const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const cleared = yield* Ref.modify(automaticUpdatesHoldUntilRef, (current) =>
                  current === effectiveExpiresAt ? [true, null] : [false, current],
                );
                yield* Ref.set(holdExpiryFiberRef, Option.none());
                if (cleared) yield* notifyIdleEligibilityListeners;
              }),
            ),
            Effect.forkIn(configureScope.value),
          );
          yield* Ref.set(holdExpiryFiberRef, Option.some(fiber));
        }
      }
      if (changed) yield* notifyIdleEligibilityListeners;
    }),
    installPrepared: Effect.fn("DesktopUpdates.installPrepared")(
      function (expectedVersion, options) {
        return installWithExpectedVersion(expectedVersion, options);
      },
    ),
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
