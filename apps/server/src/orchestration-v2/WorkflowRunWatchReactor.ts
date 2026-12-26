import {
  CommandId,
  MessageId,
  SourceControlProviderKind,
  type OrchestrationV2Notification,
  type ThreadWorkflowRunWatch,
} from "@t3tools/contracts";
import type {
  WorkflowRunReadError,
  WorkflowRunSnapshot,
} from "@t3tools/source-control-core/server/driver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { forkParked } from "../serverActivation.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import {
  normalizeThreadWorkflowRunKey,
  threadWorkflowRunKeyOf,
} from "../sourceControl/threadWorkflowRuns.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Lightweight conditional (ETag 304) sweeps; unchanged runs spend 0 GitHub quota. */
const SWEEP_SECONDS = 90;
const READ_FAILURE_LIMIT = 8;
/** Group reads in flight at once, staying well inside GitHub's secondary rate limit. */
const GROUP_READS = 4;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2 * 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 10 * 60_000;

interface WatchTarget {
  readonly thread: ProjectionStore.ProjectionThreadWorkflowRuns;
  readonly watch: ThreadWorkflowRunWatch;
}

interface WatchGroup {
  readonly key: string;
  readonly host: string;
  readonly repository: string;
  readonly runId: number;
  readonly targets: ReadonlyArray<WatchTarget>;
}

interface Wake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

function workflowDisplayLabel(
  watch: Pick<ThreadWorkflowRunWatch, "label" | "displayTitle" | "workflowName" | "runId">,
  snapshot?: Pick<WorkflowRunSnapshot, "displayTitle" | "workflowName">,
): string {
  return (
    watch.label ??
    snapshot?.displayTitle ??
    snapshot?.workflowName ??
    watch.displayTitle ??
    watch.workflowName ??
    `#${watch.runId}`
  );
}

function buildTerminalWake(target: WatchTarget, snapshot: WorkflowRunSnapshot): Wake {
  const label = workflowDisplayLabel(target.watch, snapshot);
  const conclusion = snapshot.conclusion ?? "completed";
  const succeeded =
    conclusion === "success" || conclusion === "neutral" || conclusion === "skipped";
  const branchText = snapshot.headBranch ? ` (${snapshot.headBranch})` : "";
  const runNumberText = snapshot.runNumber ? ` #${snapshot.runNumber}` : "";
  const failedJobs = snapshot.failedJobs ?? [];
  const failedDetails =
    failedJobs.length > 0
      ? `\nFailed jobs:\n${failedJobs
          .map((job) => {
            const steps =
              job.failedSteps.length > 0 ? `: failed steps: ${job.failedSteps.join(", ")}` : "";
            return `- ${job.name} (${job.conclusion ?? "failed"})${steps}`;
          })
          .join("\n")}`
      : "";

  return {
    text: `GitHub Actions workflow run "${label}"${runNumberText} on ${snapshot.repository}${branchText} finished with conclusion: ${conclusion}.\nURL: ${snapshot.url}${failedDetails}\nThe workflow run watch has automatically ended.`,
    notification: {
      source: { kind: "monitor" },
      outcome: succeeded ? "completed" : "failed",
      summary: `${label}: ${conclusion}`,
    },
  };
}

function mergeWatchSnapshot(
  current: ThreadWorkflowRunWatch,
  snapshot: WorkflowRunSnapshot,
): ThreadWorkflowRunWatch {
  return {
    ...current,
    url: snapshot.url,
    workflowName: snapshot.workflowName ?? current.workflowName ?? null,
    displayTitle: snapshot.displayTitle ?? current.displayTitle ?? null,
    headBranch: snapshot.headBranch ?? current.headBranch ?? null,
    headSha: snapshot.headSha ?? current.headSha ?? null,
    runNumber: snapshot.runNumber ?? current.runNumber ?? null,
    status: snapshot.status,
    conclusion: snapshot.conclusion,
    updatedAt: snapshot.updatedAt ?? current.updatedAt ?? null,
  };
}

function watchesEqual(left: ThreadWorkflowRunWatch, right: ThreadWorkflowRunWatch): boolean {
  return (
    left.url === right.url &&
    left.startedAt === right.startedAt &&
    left.label === right.label &&
    (left.workflowName ?? null) === (right.workflowName ?? null) &&
    (left.displayTitle ?? null) === (right.displayTitle ?? null) &&
    (left.headBranch ?? null) === (right.headBranch ?? null) &&
    (left.headSha ?? null) === (right.headSha ?? null) &&
    (left.runNumber ?? null) === (right.runNumber ?? null) &&
    left.status === right.status &&
    (left.conclusion ?? null) === (right.conclusion ?? null) &&
    (left.updatedAt ?? null) === (right.updatedAt ?? null)
  );
}

function endsWithoutRead({ thread }: WatchTarget): "settled" | "subagent" | undefined {
  if (thread.settledOverride === "settled" || thread.settledAt !== null) return "settled";
  if (thread.lineage.relationshipToParent === "subagent") return "subagent";
  return undefined;
}

export class WorkflowRunWatchReactor extends Context.Service<
  WorkflowRunWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/WorkflowRunWatchReactor") {}

/** @public */
export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const drivers = yield* SourceControlDrivers;
  const random = yield* SecureRandom.SecureRandom;

  interface CachedGroupEtag {
    readonly etag: string;
    readonly syncedMembers: ReadonlySet<string>;
  }

  const watchMemberKey = (target: WatchTarget): string =>
    `${target.thread.id}:${threadWorkflowRunKeyOf(target.watch)}:${target.watch.startedAt}`;

  const passes = Semaphore.makeUnsafe(1);
  const etags = new Map<string, CachedGroupEtag>();
  const readFailures = new Map<string, number>();
  const rateLimitBackoffUntil = new Map<string, number>();

  const record = Effect.fn("WorkflowRunWatchReactor.record")(function* (
    target: WatchTarget,
    next: ThreadWorkflowRunWatch | null,
    wake?: Wake,
  ) {
    const uuid = yield* random.uuidV4();
    const key = normalizeThreadWorkflowRunKey(target.watch);
    yield* engine.dispatch({
      type: "thread.workflow-run-watch.sync",
      commandId: CommandId.make(`server:wf-watch:${target.thread.id}:${uuid}`),
      threadId: target.thread.id,
      ...key,
      startedAt: target.watch.startedAt,
      watch: next,
      ...(wake === undefined
        ? {}
        : { wake: { ...wake, messageId: MessageId.make(`message:wf-watch:${uuid}`) } }),
    });
  });

  const giveUp = (target: WatchTarget, detail: string) => {
    const label = workflowDisplayLabel(target.watch);
    return record(target, null, {
      text: `Club stopped watching GitHub Actions workflow run "${label}" (${target.watch.url}) because reading it failed ${READ_FAILURE_LIMIT} times in a row (${detail}). Check it yourself, and call watch_workflow_run again only if it is still running.`,
      notification: {
        source: { kind: "monitor" },
        outcome: "failed",
        summary: `${label}: stopped watching, could not read run`,
      },
    }).pipe(Effect.catch(() => record(target, null)));
  };

  const eachTarget = <E>(
    group: WatchGroup,
    step: (target: WatchTarget) => Effect.Effect<void, E>,
  ) =>
    Effect.forEach(group.targets, (target) =>
      step(target).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          logFailure("workflow run watch update failed", {
            threadId: target.thread.id,
            workflowRun: group.key,
          })(cause).pipe(Effect.as(false)),
        ),
      ),
    ).pipe(Effect.map((landed) => landed.every(Boolean)));

  const readGroup = Effect.fn("WorkflowRunWatchReactor.readGroup")(function* (group: WatchGroup) {
    const now = yield* Clock.currentTimeMillis;
    const backoffUntil = rateLimitBackoffUntil.get(group.host);
    if (backoffUntil !== undefined) {
      if (now < backoffUntil) return;
      rateLimitBackoffUntil.delete(group.host);
    }

    const github = yield* drivers.get(SourceControlProviderKind.make("github"));
    if (github?.readWorkflowRun === undefined) {
      return;
    }

    const memberKeys = group.targets.map(watchMemberKey);
    const cachedEtag = etags.get(group.key);
    const ifNoneMatch =
      cachedEtag !== undefined && memberKeys.every((key) => cachedEtag.syncedMembers.has(key))
        ? cachedEtag.etag
        : undefined;

    const readExit = yield* Effect.exit(
      github.readWorkflowRun({
        host: group.host,
        repository: group.repository,
        runId: group.runId,
        ifNoneMatch,
        allowReserve: false,
        includeFailedJobs: true,
      }),
    );

    if (Exit.isFailure(readExit)) {
      if (Cause.hasInterruptsOnly(readExit.cause)) {
        return yield* Effect.failCause(readExit.cause);
      }
      const readError = Option.getOrUndefined(
        Cause.findErrorOption(readExit.cause) as Option.Option<WorkflowRunReadError>,
      );
      if (readError?.reason === "rate-limited") {
        const retryAt =
          readError.retryAt !== undefined && readError.retryAt > now
            ? Math.min(readError.retryAt, now + MAX_RATE_LIMIT_BACKOFF_MS)
            : now + DEFAULT_RATE_LIMIT_BACKOFF_MS;
        const previousUntil = rateLimitBackoffUntil.get(group.host) ?? 0;
        rateLimitBackoffUntil.set(group.host, Math.max(previousUntil, retryAt));
        return;
      }
      // Transient transport / 5xx failures recover on later sweeps without breaking the watch.
      if (readError?.reason === "failed") {
        for (const key of memberKeys) readFailures.delete(key);
        return yield* logFailure("workflow run watch transient read failed", {
          workflowRun: group.key,
        })(readExit.cause);
      }
      const detail = readError?.detail ?? "unknown error";
      for (const target of group.targets) {
        const memberKey = watchMemberKey(target);
        const failures = (readFailures.get(memberKey) ?? 0) + 1;
        readFailures.set(memberKey, failures);
        if (failures >= READ_FAILURE_LIMIT) {
          const landed = yield* giveUp(target, detail).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              logFailure("workflow run watch give-up failed", {
                threadId: target.thread.id,
                workflowRun: group.key,
              })(cause).pipe(Effect.as(false)),
            ),
          );
          if (landed) {
            readFailures.delete(memberKey);
          }
        }
      }
      if (group.targets.every((target) => !readFailures.has(watchMemberKey(target)))) {
        etags.delete(group.key);
      }
      return;
    }

    for (const key of memberKeys) readFailures.delete(key);
    const snapshot = readExit.value;
    if (snapshot.notModified) {
      if (snapshot.etag !== null) {
        etags.set(group.key, { etag: snapshot.etag, syncedMembers: new Set(memberKeys) });
      }
      return;
    }

    if (snapshot.status === "completed") {
      etags.delete(group.key);
      yield* eachTarget(group, (target) =>
        record(target, null, buildTerminalWake(target, snapshot)),
      );
      return;
    }

    const landed = yield* eachTarget(group, (target) => {
      const next = mergeWatchSnapshot(target.watch, snapshot);
      return watchesEqual(next, target.watch) ? Effect.void : record(target, next);
    });
    if (landed && snapshot.etag !== null) {
      etags.set(group.key, { etag: snapshot.etag, syncedMembers: new Set(memberKeys) });
    }
  });

  const pass = Effect.fnUntraced(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [host, until] of rateLimitBackoffUntil) {
      if (until <= now) rateLimitBackoffUntil.delete(host);
    }

    const threads = yield* projections.getThreadsWithWorkflowRuns();
    const targets: Array<WatchTarget> = threads.flatMap((thread) =>
      (thread.workflowRuns ?? []).map((watch) => ({ thread, watch })),
    );

    const byRun = new Map<string, Array<WatchTarget>>();
    const activeMemberKeys = new Set<string>();
    const ending: Array<WatchTarget> = [];
    for (const target of targets) {
      if (endsWithoutRead(target) !== undefined) {
        ending.push(target);
        continue;
      }
      const key = threadWorkflowRunKeyOf(target.watch);
      byRun.set(key, [...(byRun.get(key) ?? []), target]);
      activeMemberKeys.add(watchMemberKey(target));
    }

    for (const key of etags.keys()) {
      if (!byRun.has(key)) etags.delete(key);
    }
    for (const key of readFailures.keys()) {
      if (!activeMemberKeys.has(key)) readFailures.delete(key);
    }

    yield* Effect.forEach(
      ending,
      (target) =>
        record(target, null).pipe(
          Effect.catchCause(
            logFailure("workflow run watch cleanup failed", {
              threadId: target.thread.id,
              workflowRun: threadWorkflowRunKeyOf(target.watch),
            }),
          ),
        ),
      { discard: true },
    );

    const groups: ReadonlyArray<WatchGroup> = [...byRun].map(([key, members]) => {
      const normalized = normalizeThreadWorkflowRunKey(members[0]!.watch);
      return {
        key,
        host: normalized.host,
        repository: normalized.repository,
        runId: normalized.runId,
        targets: members,
      };
    });

    const reads = yield* Semaphore.make(GROUP_READS);
    yield* Effect.forEach(
      groups,
      (group) =>
        reads.withPermit(
          readGroup(group).pipe(
            Effect.catchCause(
              logFailure("workflow run watch check failed", { workflowRun: group.key }),
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  }, passes.withPermit);

  const sweep = pass().pipe(
    Effect.catchCause(logFailure("workflow run watch sweep failed", {})),
    Effect.withSpan("WorkflowRunWatchReactor.sweep"),
  );

  const start: WorkflowRunWatchReactor["Service"]["start"] = Effect.fn(
    "WorkflowRunWatchReactor.start",
  )(function* () {
    yield* forkParked(
      sweep.pipe(Effect.repeat(Schedule.spaced(`${SWEEP_SECONDS} seconds`)), Effect.asVoid),
    );
  });

  return { start, sweep } satisfies WorkflowRunWatchReactor["Service"];
});

export const layer = Layer.effect(WorkflowRunWatchReactor, make);
