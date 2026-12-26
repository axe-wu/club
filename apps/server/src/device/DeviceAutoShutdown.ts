import type {
  DeviceServiceState,
  OrchestrationV2DomainEvent,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as DeviceService from "./DeviceService.ts";

/** Grace window after a thread's run finishes so quick follow-up turns reuse the booted simulator. */
const DEFAULT_IDLE_SHUTDOWN_GRACE = Duration.minutes(5);

interface DeviceAutoShutdownOptions {
  readonly idleGrace?: Duration.Input | undefined;
}

const isThreadClosingEvent = (
  type: OrchestrationV2DomainEvent["type"],
): type is "thread.settled" | "thread.archived" | "thread.deleted" =>
  type === "thread.settled" || type === "thread.archived" || type === "thread.deleted";

const isActiveRunStatus = (status: OrchestrationV2RunStatus): boolean =>
  status === "preparing" ||
  status === "queued" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting";

const isTerminalRunStatus = (status: OrchestrationV2RunStatus): boolean =>
  status === "completed" ||
  status === "interrupted" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "rolled_back";

const isThreadClosed = (
  shell: Pick<OrchestrationV2ThreadShell, "archivedAt" | "deletedAt" | "settledOverride">,
): boolean =>
  shell.archivedAt !== null || shell.deletedAt !== null || shell.settledOverride === "settled";

const isThreadBusy = (
  shell: Pick<OrchestrationV2ThreadShell, "activeRunId" | "activityRunStatus">,
): boolean => shell.activeRunId !== null || shell.activityRunStatus != null;

const indexSessionsByThread = (state: DeviceServiceState): Map<ThreadId, Map<string, string>> => {
  const byThread = new Map<ThreadId, Map<string, string>>();
  for (const session of state.sessions) {
    let devices = byThread.get(session.threadId);
    if (!devices) {
      devices = new Map();
      byThread.set(session.threadId, devices);
    }
    devices.set(`${session.hostId}\u0000${session.deviceId}`, session.openedAt);
  }
  return byThread;
};

/**
 * Releases thread device sessions and shuts down unused virtual simulators when a thread settles,
 * archives, or deletes, or after an idle grace window following run completion.
 */
export const make = Effect.fn("DeviceAutoShutdown.make")(function* (
  options: DeviceAutoShutdownOptions = {},
) {
  const devices = yield* DeviceService.DeviceService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const idleGrace = Duration.fromInputUnsafe(options.idleGrace ?? DEFAULT_IDLE_SHUTDOWN_GRACE);

  const start = Effect.fn("DeviceAutoShutdown.start")(function* () {
    const idleTimers = yield* FiberMap.make<ThreadId>();
    const immediateReleases = yield* FiberMap.make<ThreadId>();
    // Tracks the DeviceService state revision at which each thread's idle timer was armed so
    // earlier state snapshots drained later from PubSub never cancel a newly armed timer.
    const armedAtRevision = new Map<ThreadId, number>();

    const cancelIdleTimer = (threadId: ThreadId) =>
      Effect.sync(() => {
        armedAtRevision.delete(threadId);
      }).pipe(Effect.andThen(FiberMap.remove(idleTimers, threadId)));

    const waitAndReleaseIdle = Effect.fn("DeviceAutoShutdown.waitAndReleaseIdle")(
      function* (threadId: ThreadId, _expectedRevision: number) {
        while (true) {
          yield* Effect.sleep(idleGrace);
          const sessions = yield* devices.sessionsForThread(threadId);
          if (sessions.length === 0) return;

          const shell = yield* orchestrator
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (shell !== undefined) {
            if (shell === null || isThreadClosed(shell)) {
              yield* devices.releaseThreadSessions({ threadId, respectProxyActivity: false });
              return;
            }
            if (isThreadBusy(shell)) return;
          }

          const result = yield* devices.releaseThreadSessions({
            threadId,
            respectProxyActivity: true,
          });
          if (!result.deferredByProxy) return;
        }
      },
      (effect, threadId, expectedRevision) =>
        effect.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (armedAtRevision.get(threadId) === expectedRevision) {
                armedAtRevision.delete(threadId);
              }
            }),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning("Device idle auto-shutdown failed", { threadId, cause }),
          ),
        ),
    );

    const handleDomainEvent = Effect.fn("DeviceAutoShutdown.handleDomainEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      if (isThreadClosingEvent(event.type)) {
        yield* cancelIdleTimer(event.threadId);
        const sessions = yield* devices.sessionsForThread(event.threadId);
        if (sessions.length === 0) return;
        yield* FiberMap.run(
          immediateReleases,
          event.threadId,
          devices
            .releaseThreadSessions({ threadId: event.threadId, respectProxyActivity: false })
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Device cleanup on thread close failed", {
                      threadId: event.threadId,
                      eventType: event.type,
                      cause,
                    }),
              ),
            ),
          { onlyIfMissing: true },
        );
        return;
      }

      if (
        event.type === "run.created" ||
        (event.type === "run.updated" && isActiveRunStatus(event.payload.status))
      ) {
        yield* cancelIdleTimer(event.threadId);
        return;
      }

      if (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) {
        const state = yield* devices.state;
        if (!state.sessions.some((session) => session.threadId === event.threadId)) return;
        armedAtRevision.set(event.threadId, state.revision);
        yield* FiberMap.run(
          idleTimers,
          event.threadId,
          waitAndReleaseIdle(event.threadId, state.revision),
        );
      }
    });

    // Subscribe before reading initial state so newly opened sessions during grace cancel timers.
    const deviceSubscription = yield* devices.subscribe;
    let knownSessions = indexSessionsByThread(yield* devices.state);

    yield* forkParked(
      Stream.fromSubscription(deviceSubscription).pipe(
        Stream.runForEach((state) =>
          Effect.gen(function* () {
            const nextSessions = indexSessionsByThread(state);
            for (const [threadId, nextDevices] of nextSessions) {
              const previousDevices = knownSessions.get(threadId);
              let reopened = false;
              for (const [key, openedAt] of nextDevices) {
                if (previousDevices?.get(key) !== openedAt) {
                  reopened = true;
                  break;
                }
              }
              const armedRevision = armedAtRevision.get(threadId);
              if (reopened && armedRevision !== undefined && state.revision > armedRevision) {
                yield* cancelIdleTimer(threadId);
              }
            }
            for (const threadId of knownSessions.keys()) {
              const armedRevision = armedAtRevision.get(threadId);
              if (
                !nextSessions.has(threadId) &&
                armedRevision !== undefined &&
                state.revision > armedRevision
              ) {
                yield* cancelIdleTimer(threadId);
              }
            }
            knownSessions = nextSessions;
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Device session watcher failed", { cause }),
        ),
      ),
    );

    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, handleDomainEvent).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Device auto-shutdown event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start };
});

export const layer = Layer.effectDiscard(make().pipe(Effect.flatMap((service) => service.start())));
