import { clubHeadlessBuild, notifySupervisor, manageHeadlessUpdate } from "./clubHeadlessUpdate.ts";
import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  ServerSelfUpdateError,
  type ProviderSessionId,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateStatus,
  type ServerCancelSelfUpdateInput,
  type ServerCancelSelfUpdateResult,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  crossesReleaseTrack,
} from "@t3tools/shared/cliRelease";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { databaseMigrationHeads } from "../persistence/databaseMigrationHead.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
} from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { decodeServiceUnit, isExactServiceVersion } from "./serviceProtocol.ts";

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
}): ServerSelfUpdateCapability | null {
  if (input.desktopManaged) return "desktop-managed" as const;
  return input.launcherManaged ? ("boot-service" as const) : null;
}

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly subscribeStatus: Stream.Stream<ServerSelfUpdateStatus>;
    readonly cancel: (
      input: ServerCancelSelfUpdateInput,
    ) => Effect.Effect<ServerCancelSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
      skipRefresh?: boolean,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const executablePath = yield* HostProcess.ExecutablePath;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
    // The executable path is resolved, so it names the real path of a symlinked T3 home.
    const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
    if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
      return [];
    }
    const unitPath = yield* bootServiceUnitPath();
    // A stopped service's unit still names the launcher runtime it will start.
    const unit =
      unitPath === undefined
        ? Option.none<string>()
        : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
    const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
    // The unit may name it through another spelling of a symlinked T3 home.
    const references = Option.isNone(program)
      ? []
      : [
          program.value,
          yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
        ];
    const removed = yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [packageJson.version],
      references,
    });
    if (removed.length > 0) {
      yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
    }
    return removed;
  },
);

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

function clubUpdateBlockReason(
  targetVersion: string,
  targetClubDatabaseMigration: number | undefined,
  heads: ReturnType<typeof databaseMigrationHeads>,
): string | undefined {
  if (heads === undefined) {
    return `无法读取数据库以确认 t3@${targetVersion} 兼容。`;
  }
  if (
    heads.club !== undefined &&
    (targetClubDatabaseMigration === undefined || targetClubDatabaseMigration < heads.club)
  ) {
    return `无法确认 t3@${targetVersion} 支持当前 Club 迁移账本（水位 ${heads.club}），已拦截更新。`;
  }
  return undefined;
}

export interface UpdateActivity {
  readonly count: Effect.Effect<number, ServerSelfUpdateError>;
  readonly reserve: Effect.Effect<number, ServerSelfUpdateError>;
  readonly release: Effect.Effect<void>;
  readonly cursor: Effect.Effect<number, ServerSelfUpdateError>;
  readonly changes: (afterSequence: number) => Stream.Stream<unknown, ServerSelfUpdateError>;
}

const IDLE_RESTART_LEASE_TTL = Duration.seconds(30);

export const make = Effect.fn("cloud.server_self_update.make")(function* (
  activity?: UpdateActivity,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const desktopTelemetry = yield* Effect.serviceOption(
    DesktopTelemetryReceiver.DesktopTelemetryReceiver,
  );
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const releaseBaseUrl =
    mirror?.feedUrl ??
    Option.getOrUndefined(yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option));
  const inFlight = yield* Ref.make(false);
  const scope = yield* Scope.Scope;
  const status = yield* SubscriptionRef.make<ServerSelfUpdateStatus>({ status: "idle" });
  const mutex = yield* Semaphore.make(1);
  if (clubHeadlessBuild && activity) {
    yield* manageHeadlessUpdate(
      activity,
      status,
      mutex,
      !managedUpdateRefusal(policy.document) && !mirror,
    );
  }
  const legacyUpdate = yield* Ref.make(false);
  const activeIdleLease = yield* Ref.make<{
    readonly leaseId: string;
    readonly timeoutFiber: Fiber.Fiber<void, never>;
  } | null>(null);
  const waitingSignal = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  yield* pruneRuntimesOnStart({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const capability: ServerSelfUpdateCapability | null =
    serverConfig.mode === "desktop" ? "desktop-managed" : launcher.managed ? "boot-service" : null;

  const isUpdateBusy = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(status);
    return (
      (yield* Ref.get(legacyUpdate)) ||
      (yield* Ref.get(activeIdleLease)) !== null ||
      current.status === "downloading" ||
      current.status === "waiting-for-idle" ||
      current.status === "installing"
    );
  });

  if (
    capability === "desktop-managed" &&
    activity !== undefined &&
    Option.isSome(desktopTelemetry)
  ) {
    const telemetry = desktopTelemetry.value;
    const releaseIdleLease = (expectedLeaseId?: string, fromTimeout = false) =>
      mutex.withPermits(1)(
        Effect.gen(function* () {
          const lease = yield* Ref.get(activeIdleLease);
          if (
            lease === null ||
            (expectedLeaseId !== undefined && lease.leaseId !== expectedLeaseId)
          ) {
            return;
          }
          yield* Ref.set(activeIdleLease, null);
          if (!fromTimeout) {
            yield* Fiber.interrupt(lease.timeoutFiber).pipe(Effect.forkDetach);
          }
          yield* activity.release;
        }),
      );

    yield* Effect.addFinalizer(() => releaseIdleLease());

    yield* telemetry.onIdleRestartLeaseMessage((message) => {
      if (message.type === "releaseIdleRestartLease") {
        return releaseIdleLease(message.leaseId).pipe(Effect.ignore({ log: true }));
      }
      return mutex
        .withPermits(1)(
          Effect.gen(function* () {
            if (yield* isUpdateBusy) {
              yield* telemetry
                .sendIdleRestartLeaseResult({
                  leaseId: message.leaseId,
                  granted: false,
                  activeTaskCount: 1,
                })
                .pipe(Effect.ignore({ log: true }));
              return;
            }
            const reserved = yield* activity.reserve.pipe(
              Effect.map((activeTaskCount) => ({ ok: true as const, activeTaskCount })),
              Effect.catchTags({
                ServerSelfUpdateError: () =>
                  Effect.succeed({ ok: false as const, activeTaskCount: 1 }),
              }),
            );
            if (!reserved.ok || reserved.activeTaskCount > 0) {
              yield* telemetry
                .sendIdleRestartLeaseResult({
                  leaseId: message.leaseId,
                  granted: false,
                  activeTaskCount: reserved.activeTaskCount,
                })
                .pipe(Effect.ignore({ log: true }));
              return;
            }
            const timeoutFiber = yield* Effect.sleep(IDLE_RESTART_LEASE_TTL).pipe(
              Effect.andThen(releaseIdleLease(message.leaseId, true)),
              Effect.forkIn(scope),
            );
            yield* Ref.set(activeIdleLease, {
              leaseId: message.leaseId,
              timeoutFiber,
            });
            const sent = yield* telemetry
              .sendIdleRestartLeaseResult({
                leaseId: message.leaseId,
                granted: true,
                activeTaskCount: 0,
              })
              .pipe(
                Effect.as(true),
                Effect.catchCause(() => Effect.succeed(false)),
              );
            if (!sent) {
              yield* Ref.set(activeIdleLease, null);
              yield* Fiber.interrupt(timeoutFiber).pipe(Effect.forkDetach);
              yield* activity.release;
            }
          }),
        )
        .pipe(Effect.ignore({ log: true }));
    });
  }
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const crossesTrackUnsafely = (
    input: ServerSelfUpdateInput,
    readHeads: () => ReturnType<typeof databaseMigrationHeads>,
  ) =>
    trackSwitchBlockReason({
      serverVersion: serverConfig.desktopAppVersion ?? packageJson.version,
      targetVersion: input.targetVersion,
      targetDatabaseMigration: input.targetDatabaseMigration,
      databaseMigration: () => readHeads()?.upstream,
    });

  const prepare: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.prepare",
  )(function* (input, reportProgress = () => Effect.void, onHandoffAccepted = () => Effect.void) {
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(input.targetVersion.trim()) : undefined,
    );
    if (policyRefusal !== undefined) {
      return yield* failWith(policyRefusal);
    }
    if (capability === "desktop-managed") {
      if (desktopAppUpdate.available) {
        const currentVersion = serverConfig.desktopAppVersion ?? packageJson.version;
        const switchingTrack = input.channel !== undefined;
        if (!switchingTrack && compareSemverVersions(input.targetVersion, currentVersion) < 0) {
          return yield* failWith(
            `当前版本是 t3@${currentVersion}，无法降级到 t3@${input.targetVersion}。`,
          );
        }
        const checkClubCompatibility =
          switchingTrack || input.targetClubDatabaseMigration !== undefined;
        if (checkClubCompatibility) {
          const heads = databaseMigrationHeads(serverConfig.dbPath);
          const unsafeCrossing = switchingTrack ? crossesTrackUnsafely(input, () => heads) : null;
          if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
          const clubRefusal = clubUpdateBlockReason(
            input.targetVersion,
            input.targetClubDatabaseMigration,
            heads,
          );
          if (clubRefusal !== undefined) return yield* failWith(clubRefusal);
        }
        const prepared = yield* desktopAppUpdate.run(
          reportProgress,
          input.channel === undefined
            ? undefined
            : { channel: input.channel, targetVersion: input.targetVersion },
          input.restartPolicy === "when-idle",
        );
        if (
          (checkClubCompatibility || input.restartPolicy === "when-idle") &&
          prepared.targetVersion !== input.targetVersion
        ) {
          if (input.restartPolicy === "when-idle" && prepared.desktopUpdateToken !== undefined) {
            yield* desktopAppUpdate.cancel(prepared.desktopUpdateToken);
          }
          return yield* failWith(
            `无法确认实际下载的 t3@${prepared.targetVersion} 支持当前 Club 迁移账本，已拦截更新。`,
          );
        }
        return prepared;
      }
      return yield* failWith(
        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",
      );
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",
      );
    }

    const unsafeCrossing = crossesTrackUnsafely(input, () =>
      databaseMigrationHeads(serverConfig.dbPath),
    );
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const targetVersion = input.targetVersion.trim();
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact t3 version.`);
    }
    if (yield* Ref.getAndSet(inFlight, true)) {
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const paths = yield* ensurePinnedRuntimeInstalled({
        baseDir: serverConfig.baseDir,
        version: targetVersion,
        fs,
        path,
        runner,
        httpClient,
        platform,
        arch,
        releaseBaseUrl,
        requirePublishedRelease: mirror !== undefined,
        validate: (runtime) =>
          runStagedServicePreflight({
            runner,
            runtime,
            targetVersion,
            databasePath: serverConfig.dbPath,
            launcherProtocol,
          }).pipe(
            Effect.flatMap((preflight) => {
              const reason = clubUpdateBlockReason(
                targetVersion,
                preflight.clubDatabaseMigration,
                databaseMigrationHeads(serverConfig.dbPath),
              );
              return reason === undefined
                ? Effect.void
                : Effect.fail(
                    new PinnedRuntimePreflightBlockedError({ version: targetVersion, reason }),
                  );
            }),
          ),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "PinnedRuntimePreflightBlockedError") {
            return failWith(error.reason, error);
          }
          if (mirror !== undefined && isUnpublishedRelease(error)) {
            return failWith(
              `${mirror.organization}'s update mirror has no t3@${targetVersion} for this machine.`,
              error,
            );
          }
          const downloadFailure = [
            error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
            error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
          ]
            .filter((part) => part !== undefined)
            .join(" ");
          return failWith(
            `Could not prepare t3@${targetVersion} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
            error,
          );
        }),
      );

      if (input.stageOnly === true) {
        yield* Ref.set(inFlight, false);
        return { targetVersion, method: "boot-service" as const };
      }
      yield* reportProgress("installing");
      const updateId = yield* Effect.uninterruptible(
        launcher.requestUpdate({ targetVersion, dbPath: serverConfig.dbPath }).pipe(
          Effect.mapError((error) =>
            failWith(
              error._tag === "ServiceLauncherRejectedError"
                ? error.reason
                : "Could not ask the service launcher to activate the prepared update.",
              error,
            ),
          ),
          // The launcher stops this server next; one from before its serving lock holds nothing
          // until the new server starts, so this marker is what an SSH launch waits on.
          Effect.tap(() =>
            DesktopUpdateMarker.publish(
              path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
            ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore({ log: true })),
          ),
          Effect.tap(() => onHandoffAccepted()),
        ),
      );

      yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
        updateId,
        targetVersion,
        runtimePath: paths.entryPath,
      });
      return { targetVersion, method: "boot-service" as const, updateId };
    }).pipe(Effect.onError(() => Ref.set(inFlight, false)));
  });

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn("ServerSelfUpdate.update")(
    function* (input, reportProgress, onHandoffAccepted) {
      if (input.restartPolicy !== "when-idle") {
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* mutex.withPermits(1)(
              Effect.gen(function* () {
                if (yield* isUpdateBusy)
                  return yield* failWith(
                    capability === "boot-service"
                      ? "A server update is already in progress."
                      : "A desktop app update is already in progress.",
                  );
                yield* Ref.set(legacyUpdate, true);
              }),
            );
            return yield* restore(prepare(input, reportProgress, onHandoffAccepted)).pipe(
              Effect.ensuring(Ref.set(legacyUpdate, false)),
            );
          }),
        );
      }
      if (
        input.stageOnly === true ||
        capability !== "desktop-managed" ||
        !desktopAppUpdate.available ||
        activity === undefined
      ) {
        return yield* failWith("This computer does not support updating when idle.");
      }

      const fail = (error: ServerSelfUpdateError) =>
        now.pipe(
          Effect.flatMap((failedAt) =>
            SubscriptionRef.set(status, {
              status: "failed",
              method: "desktop-app",
              targetVersion: input.targetVersion,
              reason: error.reason,
              failedAt,
            }),
          ),
        );
      yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          if (yield* isUpdateBusy) {
            return yield* failWith("An update is already in progress.");
          }
          yield* SubscriptionRef.set(status, {
            status: "downloading",
            method: "desktop-app",
            targetVersion: input.targetVersion,
            startedAt: yield* now,
          });
        }),
      );

      return yield* Effect.gen(function* () {
        const activeCount = activity.count;
        const result = yield* prepare(input, reportProgress, onHandoffAccepted);
        const { desktopUpdateToken: requestId, ...prepared } = result;
        if (requestId === undefined) {
          yield* SubscriptionRef.set(status, { status: "idle" });
          return result;
        }
        const { cursor, activeTaskCount } = yield* activity.cursor.pipe(
          Effect.flatMap((cursor) =>
            activeCount.pipe(Effect.map((activeTaskCount) => ({ cursor, activeTaskCount }))),
          ),
          Effect.tapError(() => desktopAppUpdate.cancel(requestId).pipe(Effect.ignore)),
        );
        const waiting = {
          status: "waiting-for-idle",
          method: "desktop-app",
          requestId,
          targetVersion: prepared.targetVersion,
          activeTaskCount,
          scheduledAt: yield* now,
        } as const;
        const cancelled = yield* Deferred.make<void>();

        const check = mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* SubscriptionRef.get(status);
            if (current.status !== "waiting-for-idle" || current.requestId !== requestId) {
              return "stopped" as const;
            }
            const count = yield* activity.reserve;
            if (count > 0) {
              if (current.activeTaskCount !== count) {
                yield* SubscriptionRef.set(status, { ...current, activeTaskCount: count });
              }
              return "busy" as const;
            }
            yield* SubscriptionRef.set(status, {
              status: "installing",
              method: "desktop-app",
              targetVersion: prepared.targetVersion,
              startedAt: yield* now,
            });
            return "install" as const;
          }),
        );
        const worker = Effect.gen(function* () {
          const decision = yield* Stream.concat(
            Stream.make(undefined),
            Stream.merge(
              activity.changes(cursor).pipe(
                Stream.debounce("250 millis"),
                Stream.map(() => undefined),
              ),
              // Some providers settle background work without publishing a run event.
              Stream.tick("2 seconds").pipe(Stream.drop(1)),
            ),
          ).pipe(
            Stream.interruptWhen(Deferred.await(cancelled)),
            Stream.mapEffect(() => check),
            Stream.filter((decision) => decision !== "busy"),
            Stream.runHead,
            Effect.onInterrupt(() => activity.release),
          );
          if (Option.isSome(decision) && decision.value === "install") {
            return yield* desktopAppUpdate
              .commit(requestId, onHandoffAccepted, true)
              .pipe(Effect.ensuring(activity.release));
          }
        }).pipe(
          Effect.catchTags({
            ServerSelfUpdateError: (error) =>
              mutex.withPermits(1)(
                Effect.gen(function* () {
                  if ((yield* Ref.get(waitingSignal)) !== cancelled) return;
                  const current = yield* SubscriptionRef.get(status);
                  if (
                    current.status !== "installing" &&
                    (current.status !== "waiting-for-idle" || current.requestId !== requestId)
                  )
                    return;
                  yield* desktopAppUpdate.cancel(requestId).pipe(Effect.ignore);
                  yield* fail(error);
                }),
              ),
          }),
        );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Ref.set(waitingSignal, cancelled);
            yield* SubscriptionRef.set(status, waiting);
            yield* Effect.forkIn(Effect.interruptible(worker), scope);
          }),
        );
        return { ...prepared, deferred: true, activeTaskCount };
      }).pipe(
        Effect.tapError(fail),
        Effect.onInterrupt(() =>
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* SubscriptionRef.get(status);
              if (current.status === "downloading")
                yield* SubscriptionRef.set(status, { status: "idle" });
            }),
          ),
        ),
      );
    },
  );

  const cancel: ServerSelfUpdate["Service"]["cancel"] = Effect.fn("ServerSelfUpdate.cancel")(
    function (input) {
      return mutex.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(status);
          if (
            current.status !== "waiting-for-idle" ||
            (input.requestId !== undefined && input.requestId !== current.requestId)
          ) {
            return { cancelled: false, reason: "There is no matching update waiting to restart." };
          }
          if (clubHeadlessBuild && current.method === "respawn") {
            notifySupervisor("club-cancel", current.requestId);
          } else if (!(yield* desktopAppUpdate.cancel(current.requestId))) {
            return { cancelled: false, reason: "The update is already installing." };
          }
          const signal = yield* Ref.getAndSet(waitingSignal, undefined);
          if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
          yield* SubscriptionRef.set(status, { status: "idle" });
          return { cancelled: true };
        }),
      );
    },
  );

  return ServerSelfUpdate.of({
    update: Effect.fn("ServerSelfUpdate.request")((input, reportProgress, onHandoffAccepted) =>
      input.restartPolicy === "when-idle"
        ? Effect.forkIn(update(input, reportProgress, onHandoffAccepted), scope).pipe(
            Effect.flatMap(Fiber.join),
          )
        : update(input, reportProgress, onHandoffAccepted),
    ),
    cancel: Effect.fn("ServerSelfUpdate.requestCancellation")((input) =>
      Effect.forkIn(cancel(input), scope).pipe(Effect.flatMap(Fiber.join)),
    ),
    subscribeStatus: SubscriptionRef.changes(status),
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function* (requestId, onHandoffAccepted, skipRefresh) {
        if (yield* isUpdateBusy) {
          return yield* failWith("An update is already in progress.");
        }
        return yield* desktopAppUpdate.commit(requestId, onHandoffAccepted, skipRefresh);
      },
    ),
  });
});

export const layer = Layer.effect(
  ServerSelfUpdate,
  Effect.gen(function* () {
    const store = yield* ProjectionStoreV2;
    const events = yield* EventSinkV2;
    const providerSessions = yield* ProviderSessionManagerV2;
    const terminalManager = yield* Effect.serviceOption(TerminalManager);
    const countTerminalBlockers = Option.match(terminalManager, {
      onNone: () => Effect.succeed(0),
      onSome: (terminals) =>
        terminals.hasRunningSubprocess.pipe(Effect.map((running) => (running ? 1 : 0))),
    });
    const countBlockers = (runs: ReadonlyArray<ProviderSessionId | null>) =>
      Effect.all([
        providerSessions.countRestartBlockingSessions(new Set(runs.filter((id) => id !== null))),
        countTerminalBlockers,
      ]).pipe(Effect.map(([sessions, terminals]) => runs.length + sessions + terminals));
    return yield* make({
      count: store.listRestartBlockingRunSessions.pipe(
        Effect.mapError(
          (cause) => new ServerSelfUpdateError({ reason: "Could not check running tasks.", cause }),
        ),
        Effect.flatMap(countBlockers),
      ),
      // Keep admission fenced while checking work that outlived its persisted run.
      reserve: Effect.uninterruptibleMask((restore) =>
        events.reserveIdleRestart.pipe(
          Effect.mapError(
            (cause) =>
              new ServerSelfUpdateError({ reason: "Could not reserve an idle restart.", cause }),
          ),
          Effect.flatMap((runs) =>
            restore(countBlockers(runs)).pipe(
              Effect.onExit((exit) =>
                runs.length === 0 && (Exit.isFailure(exit) || exit.value > 0)
                  ? events.releaseIdleRestart
                  : Effect.void,
              ),
            ),
          ),
        ),
      ),
      release: events.releaseIdleRestart,
      cursor: events
        .latestSequence()
        .pipe(
          Effect.mapError(
            (cause) =>
              new ServerSelfUpdateError({ reason: "Could not read task activity.", cause }),
          ),
        ),
      changes: (afterSequence) =>
        events.stream({ afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.created" ||
              event.type === "run.updated" ||
              event.type === "thread.deleted",
          ),
          Stream.mapError(
            (cause) =>
              new ServerSelfUpdateError({ reason: "Could not watch running tasks.", cause }),
          ),
        ),
    });
  }),
).pipe(Layer.provide(ProcessRunner.layer));

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
