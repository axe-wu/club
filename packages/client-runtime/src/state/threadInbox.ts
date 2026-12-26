// @effect-diagnostics globalTimers:off - Shelf placement timers run in web and native clients, outside an Effect runtime.
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
>;

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun"
>;

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => number | undefined,
): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
        observedReturnAt?.(thread) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "activeOrderKey"
      | "pendingGuestMessageCount"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

// Retain placement values only. Holding the whole shell would also keep messages and requests.
const placementKeys = [
  "archivedAt",
  "deletedAt",
  "pinnedAt",
  "settledOverride",
  "settledAt",
  "snoozedAt",
  "snoozedUntil",
  "activeOrderKey",
] as const;
type Placement = ReadonlyArray<string | null>;
function placementOf(thread: TrackedInboxThread, prior: Placement | null | undefined): Placement {
  if (prior && placementKeys.every((key, index) => (thread[key] ?? null) === prior[index]))
    return prior;
  return placementKeys.map((key) => thread[key] ?? null);
}

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
export function createInboxReturnTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<
    string,
    { working: boolean; deadline: number | null; placement: Placement | null }
  >();
  const returns = new Map<string, number>();
  let observedWorking: ReadonlyMap<string, boolean> | undefined;
  let observedReturns: ReadonlyMap<string, number> | undefined;
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledFor = Infinity;
  let version = 0;
  const now = () => {
    // @effect-diagnostics-next-line globalDate:off - The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (next: number) => {
    if (next === scheduledFor) return;
    clearTimeout(timer);
    timer = undefined;
    scheduledFor = next;
    if (next === Infinity) return;
    timer = setTimeout(
      () => {
        const at = now();
        scheduledFor = Infinity;
        let nextDeadline = Infinity;
        for (const [key, state] of states) {
          if (state.deadline !== null && state.deadline <= at) {
            state.working = false;
            state.deadline = null;
            returns.set(key, at);
          } else if (state.deadline !== null) nextDeadline = Math.min(nextDeadline, state.deadline);
        }
        observedWorking = undefined;
        observedReturns = undefined;
        schedule(nextDeadline);
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
      readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
    } {
      if (threads === null) {
        schedule(Infinity);
        observedWorking = undefined;
        observedReturns = undefined;
        states.clear();
        returns.clear();
        return { isWorking: isThreadWorking, returnedAt: () => undefined };
      }
      let nextDeadline = Infinity;
      const present = new Set<string>();
      const at = now();
      // @effect-diagnostics-next-line globalDate:off - Snooze checks compare wall-clock ISO times.
      const observedAt = new Date(at).toISOString();
      for (const thread of threads) {
        const key = keyOf(thread);
        present.add(key);
        const previous = states.get(key);
        const actual = isThreadWorking(thread);
        const placement =
          actual || previous?.working ? placementOf(thread, previous?.placement) : null;
        let deadline: number | null = null;
        if (!actual && previous?.working) {
          const actionable =
            thread.hasPendingApprovals ||
            thread.hasPendingUserInput ||
            thread.pendingSubagentRequest != null ||
            (thread.pendingGuestMessageCount ?? 0) > 0 ||
            (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
            thread.runtime?.lastError != null ||
            thread.latestRun?.status === "failed";
          const moved = previous.placement !== placement;
          const excluded =
            thread.archivedAt != null ||
            thread.deletedAt != null ||
            thread.pinnedAt != null ||
            thread.settledOverride === "settled" ||
            effectiveSnoozed(thread, { now: observedAt });
          // Only shelf placement is held: execution state and attention requests stay authoritative.
          const endedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
          const endedLongAgo = endedAt !== null && endedAt <= at - STALE_EXIT_MS;
          deadline =
            !actionable && !moved && !excluded && !endedLongAgo
              ? (previous.deadline ?? at + WORKING_EXIT_GRACE_MS)
              : null;
        }
        const working = actual || (deadline !== null && deadline > at);
        if (working && deadline !== null) nextDeadline = Math.min(nextDeadline, deadline);
        if (previous?.working !== working) observedWorking = undefined;
        if (previous?.working && !working) {
          returns.set(key, at);
          observedReturns = undefined;
        }
        if (
          previous?.working !== working ||
          previous.deadline !== deadline ||
          previous.placement !== placement
        ) {
          states.set(key, { working, deadline: working ? deadline : null, placement });
        }
      }
      for (const key of states.keys()) {
        if (!present.has(key)) {
          states.delete(key);
          observedWorking = undefined;
          if (returns.delete(key)) observedReturns = undefined;
        }
      }
      schedule(nextDeadline);
      if (!observedWorking) {
        const working = new Map<string, boolean>();
        states.forEach((state, key) => working.set(key, state.working));
        observedWorking = working;
      }
      const workingSnapshot = observedWorking;
      const returnSnapshot = (observedReturns ??= new Map(returns));
      return {
        isWorking: (thread) => workingSnapshot.get(keyOf(thread)) ?? isThreadWorking(thread),
        returnedAt: (thread) => returnSnapshot.get(keyOf(thread)),
      };
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
    returnedAt: (thread: ThreadKeyInput) => returns.get(keyOf(thread)),
  };
}
