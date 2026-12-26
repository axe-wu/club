import * as DateTime from "effect/DateTime";
import type { ServerSelfUpdateStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { UpdateActivity } from "./selfUpdate.ts";

// Only a supervised server has both an IPC channel and an installed build identity.
const build = process.env.CLUB_HEADLESS_BUILD;
const sequence = Number(process.env.CLUB_HEADLESS_SEQUENCE);
const source = process.connected && build && /^[0-9a-f]{40}$/.test(build) ? build : undefined;
// IPC checks the exact commit. People see a comparable build number within this Hub.
export const clubHeadlessBuild =
  source && Number.isSafeInteger(sequence) && sequence > 0 ? "#" + sequence : source;
export function notifySupervisor(type: string, digest?: string) {
  if (clubHeadlessBuild && process.connected)
    process.send?.({ type, build: source, digest }, () => {});
}

interface SupervisorEvent {
  readonly type: string;
  readonly digest?: string;
  readonly reason?: string;
  readonly target?: string;
}

export const manageHeadlessUpdate = Effect.fn("club.manageHeadlessUpdate")(function* (
  activity: UpdateActivity,
  status: SubscriptionRef.SubscriptionRef<ServerSelfUpdateStatus>,
  mutex: Semaphore.Semaphore,
  enabled: boolean,
) {
  const inbox: SupervisorEvent[] = [];
  const receive = (message: SupervisorEvent) => {
    inbox.push(message);
  };
  const disconnected = () => process.kill(process.pid, "SIGTERM");
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      process.on("message", receive);
      process.once("disconnect", disconnected);
      if (enabled) notifySupervisor("club-enabled");
    }),
    () =>
      Effect.sync(() => {
        process.off("message", receive);
        process.off("disconnect", disconnected);
      }),
  );
  if (!enabled) return;
  const tick = mutex.withPermits(1)(
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const message of inbox.splice(0)) {
        const targetVersion = message.target ?? "Club";
        if (message.type === "club-failure" || message.type === "club-aborted") {
          if (message.type === "club-aborted") yield* activity.release;
          yield* SubscriptionRef.set(status, {
            status: "failed",
            method: "respawn",
            targetVersion,
            reason: message.reason ?? "Update failed",
            failedAt: now,
          });
        } else if (message.type === "club-downloading") {
          yield* SubscriptionRef.set(status, {
            status: "downloading",
            method: "respawn",
            targetVersion,
            startedAt: now,
          });
        } else if (message.type === "club-current") {
          yield* SubscriptionRef.set(status, { status: "idle" });
        } else if (message.type === "club-staged" && message.digest) {
          yield* SubscriptionRef.set(status, {
            status: "waiting-for-idle",
            method: "respawn",
            targetVersion,
            scheduledAt: now,
            requestId: message.digest,
            activeTaskCount: 0,
          });
        }
      }
      const state = yield* SubscriptionRef.get(status);
      if (state.status !== "waiting-for-idle") return;
      const count = yield* activity.reserve;
      if (count > 0) {
        if (state.activeTaskCount !== count)
          yield* SubscriptionRef.set(status, { ...state, activeTaskCount: count });
        return;
      }
      yield* SubscriptionRef.set(status, {
        status: "installing",
        method: "respawn",
        targetVersion: state.targetVersion,
        startedAt: now,
      });
      notifySupervisor("club-idle", state.requestId);
    }),
  );
  yield* tick.pipe(
    Effect.ignore({ log: true }),
    Effect.andThen(Effect.sleep("2 seconds")),
    Effect.forever,
    Effect.forkScoped,
  );
});
