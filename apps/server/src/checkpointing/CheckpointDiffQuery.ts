import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
  type OrchestrationTurnDiffStats,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES } from "../vcs/VcsDriver.ts";
import {
  checkpointRefForScopeOrdinal,
  checkpointTurnStartRefForScopeOrdinal,
} from "../orchestration-v2/CheckpointService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  CheckpointDiffResultInvalidError,
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
  CheckpointWorkspacePathMissingError,
  type CheckpointServiceError,
} from "./Errors.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { isGitImport, parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "./Diffs.ts";

// Windows limits a command line to 32,767 characters. Leave room for the rest of git's arguments.
const MAX_PATHSPEC_CHARS = 24_000;
const MAX_SUMMARY_FILES = 200;

function summarizeTurnDiffFiles(
  files: ReadonlyArray<TurnDiffFileSummary>,
): OrchestrationTurnDiffStats {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    fileCount: files.length,
    additions,
    deletions,
    files: files.slice(0, MAX_SUMMARY_FILES).map((file) => ({
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
    })),
  };
}

function batchFilePaths(files: ReadonlyArray<TurnDiffFileSummary>) {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const file of files) {
    const paths = file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
    const size = paths.reduce((total, path) => total + path.length + 16, 0);
    if (batch.length > 0 && length + size > MAX_PATHSPEC_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(...paths);
    length += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export class CheckpointDiffQuery extends Context.Service<
  CheckpointDiffQuery,
  {
    readonly getTurnDiff: (
      input: OrchestrationGetTurnDiffInput,
    ) => Effect.Effect<OrchestrationGetTurnDiffResultType, CheckpointServiceError>;

    readonly getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Effect.Effect<OrchestrationGetFullThreadDiffResult, CheckpointServiceError>;
  }
>()("t3/checkpointing/CheckpointDiffQuery") {}

const isTurnDiffResult = Schema.is(OrchestrationGetTurnDiffResult);

function buildTurnDiffResult(
  input: {
    readonly threadId: ThreadId;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
  },
  diff: string,
  stats?: OrchestrationTurnDiffStats,
): OrchestrationGetTurnDiffResultType {
  return {
    threadId: input.threadId,
    fromTurnCount: input.fromTurnCount,
    toTurnCount: input.toTurnCount,
    diff,
    ...(stats === undefined ? {} : { stats }),
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const digest = yield* Digest.Digest;

  const queryTurnDiff = Effect.fn("CheckpointDiffQuery.queryTurnDiff")(function* (
    input: OrchestrationGetTurnDiffInput & { readonly statsOnly?: boolean },
    operation: "CheckpointDiffQuery.getTurnDiff" | "CheckpointDiffQuery.getFullThreadDiff",
  ) {
    const ignoreWhitespace = input.ignoreWhitespace ?? true;
    const statsOnly = input.statsOnly === true;
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": input.threadId,
      "checkpoint.from_turn_count": input.fromTurnCount,
      "checkpoint.to_turn_count": input.toTurnCount,
      "checkpoint.ignore_whitespace": ignoreWhitespace,
      "checkpoint.stats_only": statsOnly,
    });

    if (input.fromTurnCount === input.toTurnCount) {
      const emptyDiff = buildTurnDiffResult(
        input,
        "",
        statsOnly ? { fileCount: 0, additions: 0, deletions: 0, files: [] } : undefined,
      );
      if (!isTurnDiffResult(emptyDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return emptyDiff;
    }

    const projection = yield* threads.getCheckpointContext(input.threadId).pipe(
      Effect.mapError(
        () =>
          new CheckpointThreadNotFoundError({
            operation,
            threadId: input.threadId,
          }),
      ),
      Effect.withSpan("checkpoint.turnDiff.lookupContext"),
    );
    const completedRunIds = new Set(
      projection.runs.filter((run) => run.status === "completed").map((run) => run.id),
    );
    const readyCheckpoints = projection.checkpoints.filter(
      (checkpoint) =>
        checkpoint.status === "ready" &&
        checkpoint.appRunOrdinal !== null &&
        checkpoint.runId !== null &&
        completedRunIds.has(checkpoint.runId),
    );
    const maxTurnCount = readyCheckpoints.reduce(
      (max, checkpoint) => Math.max(max, checkpoint.appRunOrdinal ?? 0),
      0,
    );
    if (input.toTurnCount > maxTurnCount) {
      return yield* new CheckpointTurnRangeUnavailableError({
        operation,
        threadId: input.threadId,
        requestedTurnCount: input.toTurnCount,
        availableTurnCount: maxTurnCount,
      });
    }

    const toCheckpoint = readyCheckpoints.find(
      (checkpoint) => checkpoint.appRunOrdinal === input.toTurnCount,
    );
    if (toCheckpoint === undefined) {
      return yield* new CheckpointRefUnavailableError({
        operation,
        threadId: input.threadId,
        turnCount: input.toTurnCount,
        checkpoint: "to",
      });
    }

    const toScope = projection.checkpointScopes.find((scope) => scope.id === toCheckpoint.scopeId);
    if (toScope === undefined) {
      return yield* new CheckpointWorkspacePathMissingError({
        operation,
        threadId: input.threadId,
      });
    }

    // Capture compares against the preceding scope ordinal, even when that
    // checkpoint belongs to a stopped run or has no run. Shared workspaces and
    // isolated non-mutating turns may also record a turn-start baseline for
    // single-turn diff attribution.
    const singleTurnDiff = input.fromTurnCount === input.toTurnCount - 1;
    const turnStartRef =
      singleTurnDiff && toCheckpoint.ordinalWithinScope > 0
        ? yield* Effect.gen(function* () {
            const candidate = yield* checkpointTurnStartRefForScopeOrdinal({
              scopeId: toCheckpoint.scopeId,
              ordinalWithinScope: toCheckpoint.ordinalWithinScope,
            }).pipe(Effect.provideService(Digest.Digest, digest));
            const exists = yield* checkpointStore
              .hasCheckpointRef({ cwd: toScope.cwd, checkpointRef: candidate })
              .pipe(Effect.orElseSucceed(() => false));
            return exists ? candidate : undefined;
          })
        : undefined;
    const parentCheckpoint = singleTurnDiff
      ? projection.checkpoints.find(
          (checkpoint) =>
            checkpoint.status === "ready" &&
            checkpoint.scopeId === toCheckpoint.scopeId &&
            checkpoint.ordinalWithinScope === toCheckpoint.ordinalWithinScope - 1,
        )
      : undefined;

    const firstScope =
      input.fromTurnCount === 0
        ? projection.checkpointScopes.find((scope) => scope.kind === "root_run")
        : undefined;
    const fromCheckpointRef =
      turnStartRef ??
      (input.fromTurnCount === 0
        ? firstScope === undefined
          ? undefined
          : yield* checkpointRefForScopeOrdinal({
              scopeId: firstScope.id,
              ordinalWithinScope: 0,
            }).pipe(Effect.provideService(Digest.Digest, digest))
        : (
            parentCheckpoint ??
            readyCheckpoints.find((checkpoint) => checkpoint.appRunOrdinal === input.fromTurnCount)
          )?.ref);
    if (fromCheckpointRef === undefined) {
      return yield* new CheckpointRefUnavailableError({
        operation,
        threadId: input.threadId,
        turnCount: input.fromTurnCount,
        checkpoint: "from",
      });
    }

    const comparison = {
      cwd: toScope.cwd,
      fromCheckpointRef,
      toCheckpointRef: toCheckpoint.ref,
      fallbackFromToHead: false,
      ignoreWhitespace,
    };
    const authoredPaths = yield* checkpointStore
      .listAuthoredPaths(comparison)
      .pipe(Effect.orElseSucceed(() => null));
    const files = statsOnly
      ? yield* checkpointStore
          .diffCheckpoints({ ...comparison, format: "numstat" })
          .pipe(Effect.map(parseTurnDiffFilesFromNumstat))
      : authoredPaths !== null
        ? yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
            Effect.map(parseTurnDiffFilesFromNumstat),
            Effect.orElseSucceed(() => []),
          )
        : [];
    let retainedFiles = files.filter((file) => !isGitImport(file, authoredPaths));

    if (statsOnly) {
      if (projection.worktreePath === null && projection.sharedTouchedFiles !== undefined) {
        const completedOrdinals = new Set(
          readyCheckpoints
            .map((checkpoint) => checkpoint.appRunOrdinal)
            .filter(
              (ordinal): ordinal is number =>
                ordinal !== null && ordinal > input.fromTurnCount && ordinal <= input.toTurnCount,
            ),
        );
        const touchedPaths = new Set(
          projection.sharedTouchedFiles
            .filter((entry) => completedOrdinals.has(entry.appRunOrdinal))
            .map((entry) => entry.path),
        );
        retainedFiles = retainedFiles.filter((file) => touchedPaths.has(file.path));
      }
      const statsResult = buildTurnDiffResult(input, "", summarizeTurnDiffFiles(retainedFiles));
      if (!isTurnDiffResult(statsResult)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return statsResult;
    }

    // Select retained paths before generating a patch, so imported bulk cannot exhaust its output limit.
    const pathBatches =
      retainedFiles.length === files.length ? [undefined] : batchFilePaths(retainedFiles);
    let diff = "";
    let remainingBytes = CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
    for (const filePaths of pathBatches) {
      const patch = yield* checkpointStore
        .diffCheckpoints({
          ...comparison,
          ...(filePaths === undefined ? {} : { filePaths }),
          // One extra byte distinguishes an exact fit from a truncated patch.
          maxOutputBytes: remainingBytes + 1,
        })
        .pipe(Effect.withSpan("checkpoint.turnDiff.diffCheckpoints"));
      const patchBytes = Buffer.byteLength(patch);
      diff += patch;
      if (patchBytes > remainingBytes) {
        // Reserve marker space only on overflow, which may trim an earlier batch.
        // Streaming decode drops an incomplete final UTF-8 character at the byte boundary.
        diff =
          new TextDecoder().decode(
            Buffer.from(diff).subarray(
              0,
              CHECKPOINT_DIFF_MAX_OUTPUT_BYTES -
                Buffer.byteLength(CHECKPOINT_DIFF_TRUNCATED_MARKER),
            ),
            { stream: true },
          ) + CHECKPOINT_DIFF_TRUNCATED_MARKER;
        break;
      }
      remainingBytes -= patchBytes;
    }

    const turnDiff = buildTurnDiffResult(input, diff);
    if (!isTurnDiffResult(turnDiff)) {
      return yield* new CheckpointDiffResultInvalidError({
        operation,
        threadId: input.threadId,
      });
    }

    return turnDiff;
  });

  const getTurnDiff: CheckpointDiffQuery["Service"]["getTurnDiff"] = Effect.fn("getTurnDiff")(
    function* (input) {
      return yield* queryTurnDiff(input, "CheckpointDiffQuery.getTurnDiff");
    },
  );

  const getFullThreadDiff: CheckpointDiffQuery["Service"]["getFullThreadDiff"] = Effect.fn(
    "CheckpointDiffQuery.getFullThreadDiff",
  )(function* (input) {
    const operation = "CheckpointDiffQuery.getFullThreadDiff";
    const ignoreWhitespace = input.ignoreWhitespace ?? true;
    const statsOnly = input.statsOnly === true;
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": input.threadId,
      "checkpoint.from_turn_count": 0,
      "checkpoint.to_turn_count": input.toTurnCount,
      "checkpoint.ignore_whitespace": ignoreWhitespace,
      "checkpoint.diff_kind": "full-thread",
      "checkpoint.stats_only": statsOnly,
    });

    if (input.toTurnCount === 0) {
      const emptyDiff = buildTurnDiffResult(
        {
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: 0,
        },
        "",
        statsOnly ? { fileCount: 0, additions: 0, deletions: 0, files: [] } : undefined,
      );
      if (!isTurnDiffResult(emptyDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return emptyDiff satisfies OrchestrationGetFullThreadDiffResult;
    }

    const turnDiff = yield* queryTurnDiff(
      {
        threadId: input.threadId,
        fromTurnCount: 0,
        toTurnCount: input.toTurnCount,
        ignoreWhitespace,
        statsOnly,
      },
      operation,
    );
    if (!isTurnDiffResult(turnDiff)) {
      return yield* new CheckpointDiffResultInvalidError({
        operation,
        threadId: input.threadId,
      });
    }

    return turnDiff satisfies OrchestrationGetFullThreadDiffResult;
  });

  return CheckpointDiffQuery.of({
    getTurnDiff,
    getFullThreadDiff,
  });
});

export const layer = Layer.effect(CheckpointDiffQuery, make);
