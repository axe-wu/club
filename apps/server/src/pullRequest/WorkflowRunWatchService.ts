import {
  CommandId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ThreadWorkflowRunWatch,
  type WorkflowRunConclusion,
  type WorkflowRunStatus,
} from "@t3tools/contracts";
import type { WorkflowRunJobFailure } from "@t3tools/source-control-core/server/driver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import {
  threadWorkflowRunKeysEqual,
  threadWorkflowRunsOf,
} from "../sourceControl/threadWorkflowRuns.ts";
import {
  resolveWorkflowRunTarget,
  type ResolvedWorkflowRunTarget,
  type WorkflowRunTarget,
  type WorkflowRunTargetError,
} from "./workflowRunTarget.ts";

export class WorkflowRunWatchFailedError extends Schema.TaggedError<WorkflowRunWatchFailedError>()(
  "WorkflowRunWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change whether the workflow run is watched.";
  }
}

export class WorkflowRunUnavailableError extends Schema.TaggedError<WorkflowRunUnavailableError>()(
  "WorkflowRunUnavailableError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export class WorkflowRunWatchFromSubagentError extends Schema.TaggedError<WorkflowRunWatchFromSubagentError>()(
  "WorkflowRunWatchFromSubagentError",
  {},
) {
  override get message(): string {
    return "This thread is a subagent or delegated child, so it cannot watch workflow runs. Its parent thread owns the watch: finish your task and report back instead.";
  }
}

export class WorkflowRunWatchThreadNotFoundError extends Schema.TaggedError<WorkflowRunWatchThreadNotFoundError>()(
  "WorkflowRunWatchThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export interface WatchWorkflowRunOutcome extends ResolvedWorkflowRunTarget {
  readonly watching: boolean;
  readonly wasWatching: boolean;
  readonly alreadyCompleted: boolean;
  readonly status: WorkflowRunStatus;
  readonly conclusion: WorkflowRunConclusion | null;
  readonly label: string | null;
  readonly workflowName: string | null;
  readonly displayTitle: string | null;
  readonly headBranch: string | null;
  readonly runNumber: number | null;
  readonly failedJobs?: ReadonlyArray<WorkflowRunJobFailure>;
}

export interface UnwatchWorkflowRunOutcome extends ResolvedWorkflowRunTarget {
  readonly watching: false;
  readonly wasWatching: boolean;
}

export type WorkflowRunWatchError =
  | WorkflowRunWatchFailedError
  | WorkflowRunUnavailableError
  | WorkflowRunWatchFromSubagentError
  | WorkflowRunWatchThreadNotFoundError
  | WorkflowRunTargetError;

export class WorkflowRunWatchService extends Context.Service<
  WorkflowRunWatchService,
  {
    readonly watch: (input: {
      readonly threadId: ThreadId;
      readonly target: WorkflowRunTarget;
      readonly label?: string | undefined;
    }) => Effect.Effect<WatchWorkflowRunOutcome, WorkflowRunWatchError>;
    readonly unwatch: (input: {
      readonly threadId: ThreadId;
      readonly target: WorkflowRunTarget;
    }) => Effect.Effect<UnwatchWorkflowRunOutcome, WorkflowRunWatchError>;
  }
>()("t3/pullRequest/WorkflowRunWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const driversOption = yield* Effect.serviceOption(SourceControlDrivers);
  const settingsServiceOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const random = yield* SecureRandom.SecureRandom;

  const requireThread = Effect.fn("WorkflowRunWatchService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new WorkflowRunWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new WorkflowRunWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  const existingWatchOf = (
    shell: OrchestrationV2ThreadShell,
    target: ResolvedWorkflowRunTarget,
  ): ThreadWorkflowRunWatch | undefined =>
    threadWorkflowRunsOf(shell).find((candidate) => threadWorkflowRunKeysEqual(candidate, target));

  const dispatchWatch = (command: Parameters<typeof engine.dispatch>[0]) =>
    engine
      .dispatch(command)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(new WorkflowRunWatchFailedError({ cause })),
        ),
      );

  const watch: WorkflowRunWatchService["Service"]["watch"] = Effect.fn(
    "WorkflowRunWatchService.watch",
  )(function* (input) {
    const thread = yield* requireThread(input.threadId);
    if (thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null) {
      return yield* new WorkflowRunWatchFromSubagentError();
    }
    const project = yield* projects.getShell(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError((cause) => new WorkflowRunWatchFailedError({ cause })),
    );
    const settings = Option.isSome(settingsServiceOption)
      ? yield* settingsServiceOption.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const target = yield* resolveWorkflowRunTarget(input.target, {
      project,
      settings,
      requireTrustedHost: true,
    });
    const before = existingWatchOf(thread, target);

    const github = Option.isSome(driversOption)
      ? yield* driversOption.value.get(SourceControlProviderKind.make("github"))
      : null;
    if (github?.readWorkflowRun === undefined) {
      return yield* new WorkflowRunUnavailableError({
        detail: "GitHub Actions workflow run reading is unavailable in this server build.",
      });
    }

    const snapshot = yield* github
      .readWorkflowRun({
        host: target.host,
        repository: target.repository,
        runId: target.runId,
        allowReserve: true,
        includeFailedJobs: true,
      })
      .pipe(
        Effect.mapError(
          (error) => new WorkflowRunUnavailableError({ detail: error.message, cause: error }),
        ),
      );

    const explicitLabel = input.label?.trim() || null;

    if (snapshot.status === "completed") {
      if (before !== undefined) {
        const uuid = yield* random.uuidV4().pipe(Effect.orDie);
        yield* dispatchWatch({
          type: "thread.workflow-run-watch.sync",
          commandId: CommandId.make(`server:mcp-wf-unwatch:${thread.id}:${uuid}`),
          threadId: thread.id,
          host: target.host,
          repository: target.repository,
          runId: target.runId,
          startedAt: before.startedAt,
          watch: null,
        });
      }
      return {
        ...target,
        url: snapshot.url,
        watching: false,
        wasWatching: before !== undefined,
        alreadyCompleted: true,
        status: snapshot.status,
        conclusion: snapshot.conclusion,
        label: explicitLabel ?? before?.label ?? null,
        workflowName: snapshot.workflowName,
        displayTitle: snapshot.displayTitle,
        headBranch: snapshot.headBranch,
        runNumber: snapshot.runNumber,
        ...(snapshot.failedJobs !== undefined ? { failedJobs: snapshot.failedJobs } : {}),
      } satisfies WatchWorkflowRunOutcome;
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const nextWatch: ThreadWorkflowRunWatch = {
      host: target.host,
      repository: target.repository,
      runId: target.runId,
      url: snapshot.url,
      startedAt: before?.startedAt ?? nowIso,
      ...(explicitLabel !== null ? { label: explicitLabel } : {}),
      workflowName: snapshot.workflowName,
      displayTitle: snapshot.displayTitle,
      headBranch: snapshot.headBranch,
      headSha: snapshot.headSha,
      runNumber: snapshot.runNumber,
      status: snapshot.status,
      conclusion: snapshot.conclusion,
      updatedAt: snapshot.updatedAt ?? nowIso,
    };

    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* dispatchWatch({
      type: "thread.workflow-run-watch.arm",
      commandId: CommandId.make(`server:mcp-wf-watch:${thread.id}:${uuid}`),
      threadId: thread.id,
      host: target.host,
      repository: target.repository,
      runId: target.runId,
      expectedStartedAt: before?.startedAt ?? null,
      watch: nextWatch,
      source: "agent",
    });

    const after = yield* requireThread(thread.id);
    const afterWatch = existingWatchOf(after, target);
    return {
      ...target,
      url: snapshot.url,
      watching: afterWatch !== undefined,
      wasWatching: before !== undefined,
      alreadyCompleted: false,
      status: snapshot.status,
      conclusion: snapshot.conclusion,
      label: afterWatch?.label ?? explicitLabel ?? before?.label ?? null,
      workflowName: snapshot.workflowName,
      displayTitle: snapshot.displayTitle,
      headBranch: snapshot.headBranch,
      runNumber: snapshot.runNumber,
    } satisfies WatchWorkflowRunOutcome;
  });

  const unwatch: WorkflowRunWatchService["Service"]["unwatch"] = Effect.fn(
    "WorkflowRunWatchService.unwatch",
  )(function* (input) {
    const thread = yield* requireThread(input.threadId);
    const project = yield* projects.getShell(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError((cause) => new WorkflowRunWatchFailedError({ cause })),
    );
    const target = yield* resolveWorkflowRunTarget(input.target, {
      project,
      requireTrustedHost: false,
    });
    const before = existingWatchOf(thread, target);
    if (before !== undefined) {
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      yield* dispatchWatch({
        type: "thread.workflow-run.watch",
        commandId: CommandId.make(`server:mcp-wf-unwatch:${thread.id}:${uuid}`),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        runId: target.runId,
        watching: false,
      });
    }
    return {
      ...target,
      url: before?.url ?? target.url,
      watching: false,
      wasWatching: before !== undefined,
    } satisfies UnwatchWorkflowRunOutcome;
  });

  return WorkflowRunWatchService.of({ watch, unwatch });
});

export const layer = Layer.effect(WorkflowRunWatchService, make);
