import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryCancelDesktopUpdate,
  DesktopTelemetryIdleRestartLeaseResult,
  DesktopTelemetryRequestDesktopUpdate,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import type * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopIdleAutoUpdate from "./DesktopIdleAutoUpdate.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

// Updater/idle callbacks invoked from synchronous Electron listeners settle in one microtask turn.
const settle = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* Effect.promise(() => Promise.resolve());
  yield* Effect.yieldNow;
  yield* Effect.promise(() => Promise.resolve());
  yield* Effect.yieldNow;
});

interface IdleTestContext {
  readonly requestedLeases: string[];
  readonly releasedLeases: string[];
  readonly respondLease: (result: {
    readonly leaseId: string;
    readonly granted: boolean;
    readonly activeTaskCount?: number;
  }) => Effect.Effect<void>;
  readonly setAutoGrantLease: (granted: boolean | null) => void;
}

function runIdleAutoUpdateTest(
  harness: ReturnType<typeof makeHarness>,
  body: (
    context: IdleTestContext,
  ) => Effect.Effect<void, never, DesktopUpdates.DesktopUpdates | DesktopState.DesktopState>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const requestedLeases: string[] = [];
      const releasedLeases: string[] = [];
      const leaseResults = yield* PubSub.unbounded<DesktopTelemetryIdleRestartLeaseResult>();
      let autoGrantLease: boolean | null = true;

      const respondLease: IdleTestContext["respondLease"] = ({
        leaseId,
        granted,
        activeTaskCount = granted ? 0 : 1,
      }) =>
        PubSub.publish(leaseResults, {
          version: 1 as const,
          type: "idleRestartLeaseResult" as const,
          leaseId,
          granted,
          activeTaskCount,
        }).pipe(Effect.asVoid);

      const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        controlSourceRemovals: Stream.empty,
        publishUpdateReport: () => Effect.void,
        updateRequests: Stream.empty,
        updateCommits: Stream.empty,
        updateCancellations: Stream.empty,
        requestIdleRestartLease: (leaseId) =>
          Effect.gen(function* () {
            requestedLeases.push(leaseId);
            if (autoGrantLease !== null) {
              yield* respondLease({ leaseId, granted: autoGrantLease });
            }
          }),
        releaseIdleRestartLease: (leaseId) =>
          Effect.sync(() => {
            releasedLeases.push(leaseId);
          }),
        idleRestartLeaseResults: Stream.fromPubSub(leaseResults),
      });

      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* DesktopIdleAutoUpdate.listen.pipe(
        Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
      );
      yield* settle;
      yield* body({
        requestedLeases,
        releasedLeases,
        respondLease,
        setAutoGrantLease: (granted) => {
          autoGrantLease = granted;
        },
      });
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
}

describe("DesktopIdleAutoUpdate", () => {
  it.effect(
    "mounts away listeners only while an eligible update is downloaded and tears them down on hold or revocation",
    () => {
      const harness = makeHarness();

      return runIdleAutoUpdateTest(harness, () =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          // Baseline listeners belong solely to DesktopUpdates wake/focus check triggers.
          const baselineAppListeners = harness.appListenerCount();
          const baselinePowerListeners = harness.powerListenerCount();
          assert.equal(harness.appListenerCount("browser-window-blur"), 0);
          assert.equal(harness.powerListenerCount("lock-screen"), 0);

          // Downloading a release mounts the idle watcher listeners.
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;
          assert.equal(harness.appListenerCount("browser-window-blur"), 1);
          assert.equal(harness.powerListenerCount("lock-screen"), 1);

          // Setting automaticUpdatesHold tears down the watcher completely.
          yield* updates.setAutomaticUpdatesHold(Number.POSITIVE_INFINITY);
          yield* settle;
          assert.equal(harness.appListenerCount(), baselineAppListeners);
          assert.equal(harness.powerListenerCount(), baselinePowerListeners);

          // Clearing hold re-arms the watcher; finite hold expiry also re-arms automatically.
          const nowMs = yield* Clock.currentTimeMillis;
          yield* updates.setAutomaticUpdatesHold(nowMs + 5 * 60_000);
          yield* settle;
          assert.equal(harness.powerListenerCount(), baselinePowerListeners);

          yield* TestClock.adjust("5 minutes");
          yield* settle;
          assert.equal(harness.powerListenerCount("lock-screen"), 1);

          harness.emit("update-not-available");
          yield* settle;
          assert.equal(harness.appListenerCount(), baselineAppListeners);
          assert.equal(harness.powerListenerCount(), baselinePowerListeners);
        }),
      );
    },
  );

  it.effect(
    "installs silently once unfocused and system-idle for 5 minutes with server idle lease, never while focused",
    () => {
      const harness = makeHarness();

      return runIdleAutoUpdateTest(harness, ({ requestedLeases }) =>
        Effect.gen(function* () {
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;

          // Window is focused: even 10 minutes of OS idle must never abruptly restart.
          harness.setSystemIdleTime(600);
          yield* TestClock.adjust("10 minutes");
          yield* settle;
          assert.equal(requestedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);

          // User blurs window while still active (idle < 5 minutes): waits remaining time.
          harness.setHasFocusedWindow(false);
          harness.setSystemIdleTime(120);
          harness.emitApp("browser-window-blur");
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 0);

          // After remaining 180s pass and OS idle reaches 300s, acquires lease and installs.
          harness.setSystemIdleTime(300);
          yield* TestClock.adjust("180 seconds");
          yield* settle;

          assert.equal(requestedLeases.length, 1);
          assert.equal(harness.quitAndInstalls(), 1);
          assert.deepEqual(harness.quitAndInstallCalls[0], {
            isSilent: true,
            isForceRunAfter: true,
          });
        }),
      );
    },
  );

  it.effect(
    "respects screen-lock grace, cancels on unlock or suspend, and installs after sustained lock",
    () => {
      const harness = makeHarness();

      return runIdleAutoUpdateTest(harness, ({ requestedLeases }) =>
        Effect.gen(function* () {
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;

          // Locking then unlocking before 60s cancels the install.
          harness.emitPower("lock-screen");
          yield* settle;
          yield* TestClock.adjust("45 seconds");
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 0);

          harness.emitPower("unlock-screen");
          yield* settle;
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 0);

          // Locking then suspending pauses; resume resets lock state.
          harness.emitPower("lock-screen");
          yield* settle;
          yield* TestClock.adjust("30 seconds");
          harness.emitPower("suspend");
          yield* settle;
          yield* TestClock.adjust("5 minutes");
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 0);

          harness.emitPower("resume");
          yield* settle;
          yield* TestClock.adjust("2 minutes");
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 0);

          // Sustained lock for 60s installs silently.
          harness.emitPower("lock-screen");
          yield* settle;
          yield* TestClock.adjust("60 seconds");
          yield* settle;

          assert.equal(requestedLeases.length, 1);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      );
    },
  );

  it.effect(
    "defers install while server reports running tasks, unsaved drafts, or multiple backends, then installs once clear",
    () => {
      const harness = makeHarness({ wslBackend: true });

      return runIdleAutoUpdateTest(harness, ({ requestedLeases, setAutoGrantLease }) =>
        Effect.gen(function* () {
          const desktopState = yield* DesktopState.DesktopState;
          harness.setHasFocusedWindow(false);
          harness.setSystemIdleTime(360);
          yield* Ref.set(desktopState.hasUnsavedDraft, true);
          setAutoGrantLease(false);

          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;

          // Blocked by unsaved QuickComposer draft before even asking server.
          assert.equal(requestedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);

          // Clear QuickComposer draft, set renderer unsaved content (file conflict / un-uploaded file).
          yield* Ref.set(desktopState.hasUnsavedDraft, false);
          harness.setWslBackend(false);
          harness.setHasUnsavedRendererContent(true);
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          assert.equal(requestedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);

          // Clear renderer unsaved content, re-enable multi-backend (WSL): still blocked.
          harness.setHasUnsavedRendererContent(false);
          harness.setWslBackend(true);
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          assert.equal(requestedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);

          // Single backend now, but server reports active agent tasks (lease denied).
          harness.setWslBackend(false);
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          assert.equal(requestedLeases.length, 1);
          assert.equal(harness.quitAndInstalls(), 0);

          // Server becomes idle -> next retry grants lease and installs.
          setAutoGrantLease(true);
          yield* TestClock.adjust("60 seconds");
          yield* settle;
          assert.equal(requestedLeases.length, 2);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      );
    },
  );

  it.effect(
    "releases a granted lease without installing if the user returns mid-handshake or install fails",
    () => {
      const harness = makeHarness({
        quitAndInstall: Effect.fail(
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: "latest",
            isSilent: true,
            isForceRunAfter: true,
            cause: new Error("installer error"),
          }),
        ),
      });

      return runIdleAutoUpdateTest(
        harness,
        ({ requestedLeases, releasedLeases, respondLease, setAutoGrantLease }) =>
          Effect.gen(function* () {
            setAutoGrantLease(null);
            harness.setHasFocusedWindow(false);
            harness.setSystemIdleTime(360);

            harness.emit("update-downloaded", { version: "1.2.4" });
            yield* settle;
            assert.equal(requestedLeases.length, 1);

            // User refocuses window while lease response is in flight -> lease must be released cleanly.
            harness.setHasFocusedWindow(true);
            harness.emitApp("browser-window-focus");
            yield* respondLease({ leaseId: requestedLeases[0]!, granted: true });
            yield* settle;

            assert.deepEqual(releasedLeases, [requestedLeases[0]]);
            assert.equal(harness.quitAndInstalls(), 0);

            // User leaves again -> lease granted -> quitAndInstall fails -> lease released & no retry loop.
            harness.setHasFocusedWindow(false);
            harness.setSystemIdleTime(360);
            harness.emitApp("browser-window-blur");
            yield* settle;
            assert.equal(requestedLeases.length, 2);

            yield* respondLease({ leaseId: requestedLeases[1]!, granted: true });
            yield* settle;

            assert.equal(harness.quitAndInstalls(), 1);
            assert.deepEqual(releasedLeases, [requestedLeases[0], requestedLeases[1]]);

            // No further retries after failure.
            yield* TestClock.adjust("5 minutes");
            yield* settle;
            assert.equal(requestedLeases.length, 2);
            assert.equal(harness.quitAndInstalls(), 1);
          }),
      );
    },
  );

  it.effect("skips server lease when no local backend is configured to run", () => {
    const harness = makeHarness({ backendDesiredRunning: false });

    return runIdleAutoUpdateTest(harness, ({ requestedLeases }) =>
      Effect.gen(function* () {
        harness.setHasFocusedWindow(false);
        harness.setSystemIdleTime(360);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        assert.equal(requestedLeases.length, 0);
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });

  it.effect(
    "skips idle auto-install without retrying when the only backend lacks telemetry control (WSL-only)",
    () => {
      const wslOnlyBackend: DesktopBackendPool.DesktopBackendInstance = {
        id: "primary" as DesktopBackendPool.BackendInstanceId,
        label: Effect.succeed("Ubuntu"),
        start: Effect.void,
        stop: () => Effect.void,
        currentConfig: Effect.succeedSome({
          bootstrapDelivery: "stdin",
          bootstrap: { mode: "desktop" },
        } as unknown as Parameters<
          DesktopBackendPool.DesktopBackendInstance["currentConfig"] extends Effect.Effect<
            Option.Option<infer C>
          >
            ? (c: C) => void
            : never
        >[0]),
        snapshot: Effect.succeed({
          desiredRunning: true,
          ready: true,
          activePid: Option.some(1234),
          restartAttempt: 0,
          restartScheduled: false,
        }),
        waitForReady: () => Effect.succeed(true),
      };
      const harness = makeHarness({ backendInstances: [wslOnlyBackend] });

      return runIdleAutoUpdateTest(harness, ({ requestedLeases, releasedLeases }) =>
        Effect.gen(function* () {
          harness.setHasFocusedWindow(false);
          harness.setSystemIdleTime(360);

          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;
          yield* TestClock.adjust("10 minutes");
          yield* settle;

          assert.equal(requestedLeases.length, 0);
          assert.equal(releasedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      );
    },
  );

  it.effect(
    "does not auto-install a version after the user explicitly cancels a prepared remote update",
    () => {
      const harness = makeHarness();

      return Effect.scoped(
        Effect.gen(function* () {
          const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
          const cancellations = yield* Queue.unbounded<DesktopTelemetryCancelDesktopUpdate>();
          const leaseResults = yield* PubSub.unbounded<DesktopTelemetryIdleRestartLeaseResult>();
          const requestedLeases: string[] = [];

          const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
            latest: Effect.succeedNone,
            changes: Stream.empty,
            encoded: Stream.empty,
            handleControlForSource: () => Effect.void,
            removeControlSource: () => Effect.void,
            controlSourceRemovals: Stream.empty,
            publishUpdateReport: () => Effect.void,
            updateRequests: Stream.fromQueue(requests),
            updateCommits: Stream.empty,
            updateCancellations: Stream.fromQueue(cancellations),
            requestIdleRestartLease: (leaseId) =>
              Effect.sync(() => {
                requestedLeases.push(leaseId);
              }).pipe(
                Effect.andThen(
                  PubSub.publish(leaseResults, {
                    version: 1 as const,
                    type: "idleRestartLeaseResult" as const,
                    leaseId,
                    granted: true,
                    activeTaskCount: 0,
                  }),
                ),
                Effect.asVoid,
              ),
            releaseIdleRestartLease: () => Effect.void,
            idleRestartLeaseResults: Stream.fromPubSub(leaseResults),
          });

          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* DesktopRemoteUpdates.listen.pipe(
            Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
          );
          yield* DesktopIdleAutoUpdate.listen.pipe(
            Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
          );
          yield* settle;

          harness.setHasFocusedWindow(false);
          harness.setSystemIdleTime(360);

          // Remote when-idle prepares 1.2.4, then user cancels it.
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* Queue.offer(requests, {
            version: 1,
            type: "requestDesktopUpdate",
            requestId: "req-cancel-me",
            holdPrepared: true,
          });
          yield* settle;

          yield* Queue.offer(cancellations, {
            version: 1,
            type: "cancelDesktopUpdate",
            requestId: "req-cancel-me",
          });
          yield* settle;

          yield* TestClock.adjust("5 minutes");
          yield* settle;
          assert.equal(requestedLeases.length, 0);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.isFalse(yield* updates.isIdleInstallEligible);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "releases a granted lease if interrupted or invalidated while awaiting the final renderer probe",
    () => {
      let probeCalls = 0;
      const firstFinalProbeStarted = Deferred.makeUnsafe<void>();
      const releaseFirstFinalProbe = Deferred.makeUnsafe<boolean>();
      const secondFinalProbeStarted = Deferred.makeUnsafe<void>();
      const releaseSecondFinalProbe = Deferred.makeUnsafe<boolean>();
      const harness = makeHarness({
        hasUnsavedRendererContent: Effect.suspend(() => {
          probeCalls += 1;
          if (probeCalls === 2) {
            return Deferred.succeed(firstFinalProbeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirstFinalProbe)),
            );
          }
          if (probeCalls === 4) {
            return Deferred.succeed(secondFinalProbeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSecondFinalProbe)),
            );
          }
          return Effect.succeed(false);
        }),
      });

      return runIdleAutoUpdateTest(harness, ({ requestedLeases, releasedLeases }) =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          harness.setHasFocusedWindow(false);
          harness.setSystemIdleTime(360);

          // Case 1: update held/interrupted while final renderer probe is in flight -> lease MUST be released.
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* Deferred.await(firstFinalProbeStarted);
          assert.equal(requestedLeases.length, 1);

          yield* updates.setAutomaticUpdatesHold(Number.POSITIVE_INFINITY);
          yield* settle;
          assert.deepEqual(releasedLeases, [requestedLeases[0]]);
          assert.equal(harness.quitAndInstalls(), 0);

          // Case 2: QuickComposer draft restored while final renderer probe is in flight -> refuses install & releases lease.
          yield* updates.setAutomaticUpdatesHold(null);
          yield* Deferred.await(secondFinalProbeStarted);
          assert.equal(requestedLeases.length, 2);

          yield* Ref.set(desktopState.hasUnsavedDraft, true);
          yield* Deferred.succeed(releaseSecondFinalProbe, false);
          yield* settle;

          assert.deepEqual(releasedLeases, [requestedLeases[0], requestedLeases[1]]);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      );
    },
  );
});
