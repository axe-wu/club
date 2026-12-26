import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { hasMultipleBackends } from "./updateEligibility.ts";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-idle-updates");

const IDLE_AWAY_THRESHOLD_SECONDS = 300;
const IDLE_LOCKED_GRACE_MS = 60_000;
const IDLE_BUSY_RETRY_DELAY = Duration.seconds(60);
const IDLE_LEASE_TIMEOUT = Duration.seconds(5);
const IDLE_MIN_RECHECK_SECONDS = 10;

type BackendIdleLeaseSupport =
  | "no-backend"
  | "supported"
  | "multi-backend"
  | "no-telemetry-control";

export const listen: Effect.Effect<
  void,
  never,
  | DesktopUpdates.DesktopUpdates
  | DesktopTelemetryPublisher.DesktopTelemetryPublisher
  | DesktopBackendPool.DesktopBackendPool
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronPowerMonitor.ElectronPowerMonitor
  | ElectronWindow.ElectronWindow
  | SecureRandom.SecureRandom
  | Scope.Scope
> = Effect.gen(function* () {
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const backends = yield* DesktopBackendPool.DesktopBackendPool;
  const desktopState = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const reconcileMutex = yield* Semaphore.make(1);

  const activeWatcherRef = yield* Ref.make<{
    readonly version: string;
    readonly fiber: Fiber.Fiber<void, never>;
  } | null>(null);

  const stopActiveWatcher = Effect.gen(function* () {
    const active = yield* Ref.getAndSet(activeWatcherRef, null);
    if (active !== null) {
      yield* Fiber.interrupt(active.fiber);
    }
  });

  yield* Effect.addFinalizer(() => stopActiveWatcher);

  const requestServerIdleLease = Effect.fn("desktop.idleUpdates.requestServerIdleLease")(function* (
    leaseId: string,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const resultQueue = yield* Queue.unbounded<boolean>();
        yield* publisher.idleRestartLeaseResults.pipe(
          Stream.filter((result) => result.leaseId === leaseId),
          Stream.take(1),
          Stream.runForEach((result) =>
            Queue.offer(resultQueue, result.granted).pipe(Effect.asVoid),
          ),
          Effect.forkScoped,
        );
        // Yield once so the PubSub subscription is active before sending the request.
        yield* Effect.yieldNow;
        yield* publisher.requestIdleRestartLease(leaseId);
        const granted = yield* Queue.take(resultQueue).pipe(
          Effect.timeoutOption(IDLE_LEASE_TIMEOUT),
        );
        if (Option.isNone(granted)) {
          // Defensively release in case the server granted right as our timeout fired.
          yield* publisher.releaseIdleRestartLease(leaseId);
          return false;
        }
        return granted.value;
      }),
    ).pipe(
      Effect.onInterrupt(() => publisher.releaseIdleRestartLease(leaseId).pipe(Effect.ignore)),
    );
  });

  const inspectBackendLeaseSupport = Effect.gen(
    function* (): Effect.fn.Return<BackendIdleLeaseSupport> {
      const list = yield* backends.list;
      if (hasMultipleBackends(list.length)) return "multi-backend";
      let hasRunningBackend = false;
      for (const instance of list) {
        const snapshot = yield* instance.snapshot;
        if (!snapshot.desiredRunning) continue;
        hasRunningBackend = true;
        const config = yield* instance.currentConfig;
        if (
          Option.isSome(config) &&
          (config.value.bootstrapDelivery !== "fd3" ||
            config.value.bootstrap.desktopTelemetryControlFd === undefined)
        ) {
          return "no-telemetry-control";
        }
      }
      return hasRunningBackend ? "supported" : "no-backend";
    },
  );

  const hasUnsavedUserContent = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.hasUnsavedDraft)) return true;
    return yield* electronWindow.hasUnsavedRendererContent;
  });

  const watchForIdleInstall = (version: string): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* Queue.sliding<void>(1);
        const signalChange = () => {
          Queue.offerUnsafe(signals, undefined);
        };

        const initialIdleState = yield* powerMonitor.getSystemIdleState(
          IDLE_AWAY_THRESHOLD_SECONDS,
        );
        let locked = initialIdleState === "locked";
        let lockedSinceMs: number | null = locked ? yield* Clock.currentTimeMillis : null;
        let suspended = false;

        const recordLock = () => {
          if (!locked) {
            locked = true;
            lockedSinceMs = null;
          }
          signalChange();
        };

        yield* powerMonitor.onSimpleEvent("lock-screen", recordLock);
        yield* powerMonitor.onSimpleEvent("unlock-screen", () => {
          locked = false;
          lockedSinceMs = null;
          signalChange();
        });
        yield* powerMonitor.onSimpleEvent("suspend", () => {
          suspended = true;
          signalChange();
        });
        yield* powerMonitor.onSimpleEvent("resume", () => {
          suspended = false;
          locked = false;
          lockedSinceMs = null;
          signalChange();
        });
        yield* electronApp.on("browser-window-focus", signalChange);
        yield* electronApp.on("browser-window-blur", signalChange);

        const waitUntilSignalOr = (duration: Duration.Duration) =>
          // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - races OS/window activity signal against away countdown
          Effect.raceFirst(Queue.take(signals), Effect.sleep(duration)).pipe(Effect.asVoid);

        const isCurrentlyAway = Effect.gen(function* () {
          if (suspended) return false;
          if (locked) {
            const nowMs = yield* Clock.currentTimeMillis;
            return lockedSinceMs !== null && nowMs - lockedSinceMs >= IDLE_LOCKED_GRACE_MS;
          }
          if (yield* electronWindow.hasFocusedWindow) return false;
          const idleSeconds = yield* powerMonitor.getSystemIdleTime;
          return idleSeconds >= IDLE_AWAY_THRESHOLD_SECONDS;
        });

        while (true) {
          if (yield* Ref.get(desktopState.quitting)) return;
          if (!(yield* updates.isIdleInstallEligible)) return;

          const osIdleState = yield* powerMonitor.getSystemIdleState(IDLE_AWAY_THRESHOLD_SECONDS);
          if (osIdleState === "locked" && !locked) {
            locked = true;
            lockedSinceMs = yield* Clock.currentTimeMillis;
          }

          if (suspended) {
            yield* Queue.take(signals);
            continue;
          }

          if (locked) {
            const nowMs = yield* Clock.currentTimeMillis;
            lockedSinceMs ??= nowMs;
            const remainingMs = IDLE_LOCKED_GRACE_MS - (nowMs - lockedSinceMs);
            if (remainingMs > 0) {
              yield* waitUntilSignalOr(Duration.millis(remainingMs));
              continue;
            }
          } else {
            const focused = yield* electronWindow.hasFocusedWindow;
            if (focused) {
              // Zero timer wakeups while the user is actively using Club.
              yield* Queue.take(signals);
              continue;
            }
            const idleSeconds = yield* powerMonitor.getSystemIdleTime;
            if (idleSeconds < IDLE_AWAY_THRESHOLD_SECONDS) {
              const remainingSeconds = Math.max(
                IDLE_MIN_RECHECK_SECONDS,
                IDLE_AWAY_THRESHOLD_SECONDS - idleSeconds,
              );
              yield* waitUntilSignalOr(Duration.seconds(remainingSeconds));
              continue;
            }
          }

          if (yield* updates.isActionActive) {
            yield* waitUntilSignalOr(IDLE_BUSY_RETRY_DELAY);
            continue;
          }

          const backendSupport = yield* inspectBackendLeaseSupport;
          if (backendSupport === "no-telemetry-control") {
            // Backends without a telemetry control pipe (e.g. WSL-only) cannot coordinate an idle fence.
            return;
          }
          if (backendSupport === "multi-backend") {
            yield* waitUntilSignalOr(IDLE_BUSY_RETRY_DELAY);
            continue;
          }

          if (yield* hasUnsavedUserContent) {
            yield* waitUntilSignalOr(IDLE_BUSY_RETRY_DELAY);
            continue;
          }

          const needsServerLease = backendSupport === "supported";
          let leaseId: string | null = null;
          if (needsServerLease) {
            leaseId = yield* random.uuidV4();
            const granted = yield* requestServerIdleLease(leaseId);
            if (!granted) {
              yield* waitUntilSignalOr(IDLE_BUSY_RETRY_DELAY);
              continue;
            }
          }

          const releaseLease = () =>
            leaseId === null
              ? Effect.void
              : publisher.releaseIdleRestartLease(leaseId).pipe(Effect.ignore);

          let handoffAccepted = false;
          const outcome = yield* Effect.gen(function* () {
            // Complete the only async renderer probe first, then synchronously re-verify all local invariants.
            if (yield* electronWindow.hasUnsavedRendererContent) {
              return "retry" as const;
            }
            const stillSafe =
              !(yield* Ref.get(desktopState.quitting)) &&
              !(yield* updates.isActionActive) &&
              (yield* updates.isIdleInstallEligible) &&
              (yield* inspectBackendLeaseSupport) === backendSupport &&
              !(yield* Ref.get(desktopState.hasUnsavedDraft)) &&
              (yield* isCurrentlyAway);

            if (!stillSafe) {
              return "recheck" as const;
            }

            yield* logInfo("triggering silent idle auto-install", {
              version,
              locked,
              needsServerLease,
            });
            const result = yield* updates.installOnIdle(version);
            if (result.accepted && !result.failed) {
              handoffAccepted = true;
              return "installed" as const;
            }
            if (result.failed) {
              yield* logWarning("silent idle auto-install failed; stopping retries for version", {
                version,
                message: result.state.message,
              });
              return "stop" as const;
            }
            return "retry" as const;
          }).pipe(
            Effect.ensuring(Effect.suspend(() => (handoffAccepted ? Effect.void : releaseLease()))),
          );

          if (outcome === "installed" || outcome === "stop") {
            return;
          }
          if (outcome === "retry") {
            yield* waitUntilSignalOr(IDLE_BUSY_RETRY_DELAY);
          }
        }
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        logWarning("idle auto-update watcher stopped unexpectedly", {
          version,
          cause: String(cause),
        }),
      ),
      Effect.ensuring(
        Ref.update(activeWatcherRef, (current) =>
          current !== null && current.version === version ? null : current,
        ),
      ),
    );

  const reconcile = reconcileMutex.withPermits(1)(
    Effect.gen(function* () {
      const state = yield* updates.getState;
      const eligible = yield* updates.isIdleInstallEligible;
      if (!eligible || state.downloadedVersion === null) {
        yield* stopActiveWatcher;
        return;
      }
      if ((yield* inspectBackendLeaseSupport) === "no-telemetry-control") {
        yield* stopActiveWatcher;
        return;
      }
      const targetVersion = state.downloadedVersion;
      const current = yield* Ref.get(activeWatcherRef);
      if (current !== null && current.version === targetVersion) {
        return;
      }
      yield* stopActiveWatcher;
      const fiber = yield* watchForIdleInstall(targetVersion).pipe(Effect.forkIn(scope));
      yield* Ref.set(activeWatcherRef, { version: targetVersion, fiber });
    }),
  );

  const context = yield* Effect.context<never>();
  yield* updates.onIdleEligibilityChange(() => {
    void Effect.runPromiseWith(context)(reconcile.pipe(Effect.ignore));
  });
  yield* reconcile;
});
