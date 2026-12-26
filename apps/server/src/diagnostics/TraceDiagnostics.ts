import type {
  ServerTraceDiagnosticsErrorKind,
  ServerTraceDiagnosticsFailureSummary,
  ServerTraceDiagnosticsLogEvent,
  ServerTraceDiagnosticsRecentFailure,
  ServerTraceDiagnosticsResult,
  ServerTraceDiagnosticsSpanOccurrence,
  ServerTraceDiagnosticsSpanSummary,
} from "@t3tools/contracts";
import { WsRpcGroup } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

interface TraceEventLike {
  readonly name?: unknown;
  readonly timeUnixNano?: unknown;
  readonly attributes?: unknown;
}

export interface TraceDiagnosticsOptions {
  readonly traceFilePath: string;
  readonly maxFiles: number;
  readonly slowSpanThresholdMs?: number;
  readonly readAt?: DateTime.Utc;
}

export class TraceFileReadError extends Schema.TaggedError<TraceFileReadError>()(
  "TraceFileReadError",
  {
    traceFilePath: Schema.String,
    causeTag: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read local trace file '${this.traceFilePath}'.`;
  }
}

export class TraceDiagnostics extends Context.Service<
  TraceDiagnostics,
  {
    readonly read: (
      options: TraceDiagnosticsOptions,
    ) => Effect.Effect<ServerTraceDiagnosticsResult>;
  }
>()("t3/diagnostics/TraceDiagnostics") {}

interface TraceDiagnosticsErrorSummary {
  readonly kind: ServerTraceDiagnosticsErrorKind;
  readonly message: string;
}

const DEFAULT_SLOW_SPAN_THRESHOLD_MS = 1_000;
const TOP_LIMIT = 10;
const RECENT_LIMIT = 20;
const MAX_FILE_CACHE_ENTRIES = 32;

const STREAMING_RPC_METHODS: ReadonlySet<string> = new Set(
  [...WsRpcGroup.requests.values()]
    .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
    .map((rpc) => rpc._tag),
);

interface TraceDiagnosticsSpanAccumulator {
  readonly count: number;
  readonly failureCount: number;
  readonly totalDurationMs: number;
  readonly maxDurationMs: number;
}

interface TraceDiagnosticsSnapshot {
  readonly parseErrorCount: number;
  readonly recordCount: number;
  readonly failureCount: number;
  readonly interruptionCount: number;
  readonly slowSpanCount: number;
  readonly firstSpanAt: DateTime.Utc | null;
  readonly lastSpanAt: DateTime.Utc | null;
  readonly spansByName: ReadonlyMap<string, TraceDiagnosticsSpanAccumulator>;
  readonly failuresByKey: ReadonlyMap<string, ServerTraceDiagnosticsFailureSummary>;
  readonly latestFailures: ReadonlyArray<ServerTraceDiagnosticsRecentFailure>;
  readonly slowestSpans: ReadonlyArray<ServerTraceDiagnosticsSpanOccurrence>;
  readonly latestWarningAndErrorLogs: ReadonlyArray<ServerTraceDiagnosticsLogEvent>;
  readonly logLevelCounts: Readonly<Record<string, number>>;
}

interface CachedTraceFileEntry {
  readonly signature: string;
  readonly snapshot: TraceDiagnosticsSnapshot;
}

export function toRotatedTracePaths(
  traceFilePath: string,
  maxFiles: number,
): ReadonlyArray<string> {
  const backupCount = Math.max(0, Math.floor(maxFiles));
  const backups = Array.from(
    { length: backupCount },
    (_, index) => `${traceFilePath}.${backupCount - index}`,
  );
  return [...backups, traceFilePath];
}

function isRecordObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function toStringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function toNumberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function unixNanoToDateTime(value: unknown): DateTime.Utc | null {
  const text = toStringValue(value);
  if (!text) return null;
  try {
    const millis = Number(BigInt(text) / 1_000_000n);
    return Option.getOrNull(DateTime.make(millis));
  } catch {
    return null;
  }
}

function readExitTag(exit: unknown): string | null {
  if (!isRecordObject(exit) || !("_tag" in exit)) return null;
  return toStringValue(exit._tag);
}

function readExitCause(exit: unknown): string {
  if (!isRecordObject(exit) || !("cause" in exit)) return "Failure";
  return toStringValue(exit.cause)?.trim() ?? "Failure";
}

function isTraceEvent(value: unknown): value is TraceEventLike {
  return typeof value === "object" && value !== null;
}

function readEventAttributes(event: TraceEventLike): Readonly<Record<string, unknown>> {
  return typeof event.attributes === "object" && event.attributes !== null
    ? (event.attributes as Readonly<Record<string, unknown>>)
    : {};
}

function makeEmptyDiagnostics(input: {
  readonly traceFilePath: string;
  readonly scannedFilePaths: ReadonlyArray<string>;
  readonly readAt: DateTime.Utc;
  readonly slowSpanThresholdMs: number;
  readonly error?: TraceDiagnosticsErrorSummary;
  readonly partialFailure?: boolean;
}): ServerTraceDiagnosticsResult {
  return {
    traceFilePath: input.traceFilePath,
    scannedFilePaths: [...input.scannedFilePaths],
    readAt: input.readAt,
    recordCount: 0,
    parseErrorCount: 0,
    firstSpanAt: Option.none(),
    lastSpanAt: Option.none(),
    failureCount: 0,
    interruptionCount: 0,
    slowSpanThresholdMs: input.slowSpanThresholdMs,
    slowSpanCount: 0,
    logLevelCounts: {},
    topSpansByCount: [],
    slowestSpans: [],
    commonFailures: [],
    latestFailures: [],
    latestWarningAndErrorLogs: [],
    partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
    error: Option.fromNullishOr(input.error),
  };
}

function isNotFoundError(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "NotFound";
}

function insertBounded<A>(
  items: A[],
  item: A,
  limit: number,
  order: (left: A, right: A) => number,
): void {
  if (items.length >= limit && order(item, items[items.length - 1]!) >= 0) {
    return;
  }

  items.push(item);
  items.sort(order);
  if (items.length > limit) {
    items.length = limit;
  }
}

const slowestFirst = (
  left: ServerTraceDiagnosticsSpanOccurrence,
  right: ServerTraceDiagnosticsSpanOccurrence,
) => right.durationMs - left.durationMs;

const latestEndedFirst = (
  left: ServerTraceDiagnosticsRecentFailure,
  right: ServerTraceDiagnosticsRecentFailure,
) => DateTime.toEpochMillis(right.endedAt) - DateTime.toEpochMillis(left.endedAt);

const latestSeenFirst = (
  left: ServerTraceDiagnosticsLogEvent,
  right: ServerTraceDiagnosticsLogEvent,
) => DateTime.toEpochMillis(right.seenAt) - DateTime.toEpochMillis(left.seenAt);

export function makeTraceDiagnosticsAggregator(
  slowSpanThresholdMs = DEFAULT_SLOW_SPAN_THRESHOLD_MS,
) {
  let parseErrorCount = 0;
  let recordCount = 0;
  let failureCount = 0;
  let interruptionCount = 0;
  let slowSpanCount = 0;
  let firstSpanAt: DateTime.Utc | null = null;
  let lastSpanAt: DateTime.Utc | null = null;

  const spansByName = new Map<
    string,
    { count: number; failureCount: number; totalDurationMs: number; maxDurationMs: number }
  >();
  const failuresByKey = new Map<string, ServerTraceDiagnosticsFailureSummary>();
  const latestFailures: ServerTraceDiagnosticsRecentFailure[] = [];
  const slowestSpans: ServerTraceDiagnosticsSpanOccurrence[] = [];
  const latestWarningAndErrorLogs: ServerTraceDiagnosticsLogEvent[] = [];
  const logLevelCounts: Record<string, number> = {};

  const addLine = (line: string) => {
    if (line.trim().length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parseErrorCount += 1;
      return;
    }

    if (!isRecordObject(parsed)) {
      parseErrorCount += 1;
      return;
    }

    const name = toStringValue(parsed.name);
    const traceId = toStringValue(parsed.traceId);
    const spanId = toStringValue(parsed.spanId);
    const durationMs = toNumberValue(parsed.durationMs);
    const endedAt = unixNanoToDateTime(parsed.endTimeUnixNano);
    const startedAt = unixNanoToDateTime(parsed.startTimeUnixNano);

    if (!name || !traceId || !spanId || durationMs === null || !endedAt) {
      parseErrorCount += 1;
      return;
    }

    recordCount += 1;
    firstSpanAt =
      startedAt && (firstSpanAt === null || DateTime.isLessThan(startedAt, firstSpanAt))
        ? startedAt
        : firstSpanAt;
    lastSpanAt =
      lastSpanAt === null || DateTime.isGreaterThan(endedAt, lastSpanAt) ? endedAt : lastSpanAt;

    const exitTag = readExitTag(parsed.exit);
    const status = isRecordObject(parsed.status) ? parsed.status : {};
    const attributes = isRecordObject(parsed.attributes) ? parsed.attributes : {};
    const isFailure = exitTag === "Failure" || status.code === "2";
    const isInterrupted =
      exitTag === "Interrupted" ||
      attributes["effect.fiber.interrupted"] === true ||
      status.message === "Interrupted";
    if (isFailure) failureCount += 1;
    if (isInterrupted) interruptionCount += 1;

    const spanSummary = spansByName.get(name) ?? {
      count: 0,
      failureCount: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    spanSummary.count += 1;
    spanSummary.totalDurationMs += durationMs;
    spanSummary.maxDurationMs = Math.max(spanSummary.maxDurationMs, durationMs);
    if (isFailure) spanSummary.failureCount += 1;
    spansByName.set(name, spanSummary);

    const spanItem = { name, durationMs, endedAt, traceId, spanId };
    // A subscription's span lasts until the client unsubscribes, so its duration is not latency.
    const isClosedSubscription =
      isInterrupted && STREAMING_RPC_METHODS.has(toStringValue(attributes["rpc.method"]) ?? "");
    if (!isClosedSubscription) {
      if (durationMs >= slowSpanThresholdMs) {
        slowSpanCount += 1;
      }
      insertBounded(slowestSpans, spanItem, TOP_LIMIT, slowestFirst);
    }

    if (isFailure) {
      const cause =
        exitTag === "Failure"
          ? readExitCause(parsed.exit)
          : (toStringValue(status.message)?.trim() ?? "Failure");
      insertBounded(latestFailures, { ...spanItem, cause }, RECENT_LIMIT, latestEndedFirst);

      const failureKey = `${name}\0${cause}`;
      const existing = failuresByKey.get(failureKey);
      const isLatestFailure = !existing || DateTime.isGreaterThan(endedAt, existing.lastSeenAt);
      failuresByKey.set(failureKey, {
        name,
        cause,
        count: (existing?.count ?? 0) + 1,
        lastSeenAt: isLatestFailure ? endedAt : existing!.lastSeenAt,
        traceId: isLatestFailure ? traceId : existing!.traceId,
        spanId: isLatestFailure ? spanId : existing!.spanId,
      });
    }

    if (Array.isArray(parsed.events)) {
      for (const rawEvent of parsed.events) {
        if (!isTraceEvent(rawEvent)) continue;
        const attributes = readEventAttributes(rawEvent);
        const level = toStringValue(attributes["effect.logLevel"]);
        if (!level) continue;

        logLevelCounts[level] = (logLevelCounts[level] ?? 0) + 1;
        const normalizedLevel = level.toLowerCase();
        if (
          normalizedLevel !== "warning" &&
          normalizedLevel !== "warn" &&
          normalizedLevel !== "error" &&
          normalizedLevel !== "fatal"
        ) {
          continue;
        }

        const seenAt = unixNanoToDateTime(rawEvent.timeUnixNano) ?? endedAt;
        const message = toStringValue(rawEvent.name)?.trim() ?? "Log event";
        insertBounded(
          latestWarningAndErrorLogs,
          { spanName: name, level, message, seenAt, traceId, spanId },
          RECENT_LIMIT,
          latestSeenFirst,
        );
      }
    }
  };

  const finish = (input: {
    readonly traceFilePath: string;
    readonly scannedFilePaths: ReadonlyArray<string>;
    readonly readAt: DateTime.Utc;
    readonly error?: TraceDiagnosticsErrorSummary;
    readonly partialFailure?: boolean;
  }): ServerTraceDiagnosticsResult => {
    const topSpansByCount: ServerTraceDiagnosticsSpanSummary[] = [...spansByName.entries()]
      .map(([name, span]) => ({
        name,
        count: span.count,
        failureCount: span.failureCount,
        totalDurationMs: span.totalDurationMs,
        averageDurationMs: span.count > 0 ? span.totalDurationMs / span.count : 0,
        maxDurationMs: span.maxDurationMs,
      }))
      .toSorted(
        (left, right) => right.count - left.count || right.maxDurationMs - left.maxDurationMs,
      )
      .slice(0, TOP_LIMIT);

    return {
      traceFilePath: input.traceFilePath,
      scannedFilePaths: input.scannedFilePaths,
      readAt: input.readAt,
      recordCount,
      parseErrorCount,
      firstSpanAt: Option.fromNullishOr(firstSpanAt),
      lastSpanAt: Option.fromNullishOr(lastSpanAt),
      failureCount,
      interruptionCount,
      slowSpanThresholdMs,
      slowSpanCount,
      logLevelCounts,
      topSpansByCount,
      slowestSpans,
      commonFailures: [...failuresByKey.values()]
        .toSorted(
          (left, right) =>
            right.count - left.count ||
            DateTime.toEpochMillis(right.lastSeenAt) - DateTime.toEpochMillis(left.lastSeenAt),
        )
        .slice(0, TOP_LIMIT),
      latestFailures,
      latestWarningAndErrorLogs,
      partialFailure: input.partialFailure ? Option.some(true) : Option.none(),
      error: Option.fromNullishOr(input.error),
    };
  };

  const snapshot = (): TraceDiagnosticsSnapshot => ({
    parseErrorCount,
    recordCount,
    failureCount,
    interruptionCount,
    slowSpanCount,
    firstSpanAt,
    lastSpanAt,
    spansByName,
    failuresByKey,
    latestFailures,
    slowestSpans,
    latestWarningAndErrorLogs,
    logLevelCounts,
  });

  const merge = (other: TraceDiagnosticsSnapshot) => {
    parseErrorCount += other.parseErrorCount;
    recordCount += other.recordCount;
    failureCount += other.failureCount;
    interruptionCount += other.interruptionCount;
    slowSpanCount += other.slowSpanCount;
    if (
      other.firstSpanAt !== null &&
      (firstSpanAt === null || DateTime.isLessThan(other.firstSpanAt, firstSpanAt))
    ) {
      firstSpanAt = other.firstSpanAt;
    }
    if (
      other.lastSpanAt !== null &&
      (lastSpanAt === null || DateTime.isGreaterThan(other.lastSpanAt, lastSpanAt))
    ) {
      lastSpanAt = other.lastSpanAt;
    }
    for (const [name, span] of other.spansByName) {
      const existing = spansByName.get(name);
      if (existing) {
        existing.count += span.count;
        existing.failureCount += span.failureCount;
        existing.totalDurationMs += span.totalDurationMs;
        existing.maxDurationMs = Math.max(existing.maxDurationMs, span.maxDurationMs);
      } else {
        spansByName.set(name, { ...span });
      }
    }
    for (const [key, failure] of other.failuresByKey) {
      const existing = failuresByKey.get(key);
      const isLatestFailure =
        !existing || DateTime.isGreaterThan(failure.lastSeenAt, existing.lastSeenAt);
      failuresByKey.set(key, {
        name: failure.name,
        cause: failure.cause,
        count: (existing?.count ?? 0) + failure.count,
        lastSeenAt: isLatestFailure ? failure.lastSeenAt : existing!.lastSeenAt,
        traceId: isLatestFailure ? failure.traceId : existing!.traceId,
        spanId: isLatestFailure ? failure.spanId : existing!.spanId,
      });
    }
    for (const failure of other.latestFailures) {
      insertBounded(latestFailures, failure, RECENT_LIMIT, latestEndedFirst);
    }
    for (const span of other.slowestSpans) {
      insertBounded(slowestSpans, span, TOP_LIMIT, slowestFirst);
    }
    for (const logEvent of other.latestWarningAndErrorLogs) {
      insertBounded(latestWarningAndErrorLogs, logEvent, RECENT_LIMIT, latestSeenFirst);
    }
    for (const [level, count] of Object.entries(other.logLevelCounts)) {
      logLevelCounts[level] = (logLevelCounts[level] ?? 0) + count;
    }
  };

  return { addLine, snapshot, merge, finish };
}

/** Succeeds with false if the file is absent. */
export function streamTraceFileLines(
  fileSystem: FileSystem.FileSystem,
  path: string,
  onLine: (line: string) => void,
): Effect.Effect<boolean, TraceFileReadError> {
  return fileSystem.stream(path).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEachArray((lines) => Effect.sync(() => lines.forEach(onLine))),
    Effect.as(true),
    Effect.catchTags({
      PlatformError: (cause) =>
        isNotFoundError(cause)
          ? Effect.succeed(false)
          : Effect.fail(
              new TraceFileReadError({
                traceFilePath: path,
                causeTag: cause.reason._tag,
                cause,
              }),
            ),
    }),
  );
}

const readFileSignature = (
  fileSystem: FileSystem.FileSystem,
  path: string,
): Effect.Effect<Option.Option<string>> =>
  fileSystem.stat(path).pipe(
    Effect.map((info) => {
      const mtimeMs = Option.match(info.mtime, {
        onNone: () => "none",
        onSome: (date) => String(date.getTime()),
      });
      return Option.some(`${info.size}:${mtimeMs}`);
    }),
    Effect.catchTags({
      PlatformError: () => Effect.succeedNone,
    }),
    // Test stubs built with FileSystem.layerNoop die on unimplemented `stat`; fall back to streaming.
    Effect.catchDefect(() => Effect.succeedNone),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const fileCache = new Map<string, CachedTraceFileEntry>();

  const read: TraceDiagnostics["Service"]["read"] = Effect.fn("TraceDiagnostics.read")(
    function* (options) {
      const readAt = options.readAt ?? (yield* DateTime.now);
      const slowSpanThresholdMs = options.slowSpanThresholdMs ?? DEFAULT_SLOW_SPAN_THRESHOLD_MS;
      const paths = toRotatedTracePaths(options.traceFilePath, options.maxFiles);
      const aggregator = makeTraceDiagnosticsAggregator(slowSpanThresholdMs);
      const results = yield* Effect.forEach(
        paths,
        (path) =>
          Effect.gen(function* () {
            const cacheKey = `${path}\0${slowSpanThresholdMs}`;
            const signature = yield* readFileSignature(fileSystem, path);
            if (Option.isSome(signature)) {
              const cached = fileCache.get(cacheKey);
              if (cached !== undefined && cached.signature === signature.value) {
                fileCache.delete(cacheKey);
                fileCache.set(cacheKey, cached);
                aggregator.merge(cached.snapshot);
                return true;
              }
            }
            const fileAggregator = makeTraceDiagnosticsAggregator(slowSpanThresholdMs);
            const found = yield* streamTraceFileLines(fileSystem, path, fileAggregator.addLine);
            if (!found) {
              fileCache.delete(cacheKey);
              return false;
            }
            const fileSnapshot = fileAggregator.snapshot();
            aggregator.merge(fileSnapshot);
            if (Option.isSome(signature)) {
              fileCache.delete(cacheKey);
              fileCache.set(cacheKey, { signature: signature.value, snapshot: fileSnapshot });
              while (fileCache.size > MAX_FILE_CACHE_ENTRIES) {
                const oldest = fileCache.keys().next().value;
                if (oldest === undefined) break;
                fileCache.delete(oldest);
              }
            }
            return true;
          }).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to read local trace file.").pipe(
                Effect.annotateLogs({
                  traceFilePath: cause.traceFilePath,
                  errorTag: cause._tag,
                  causeTag: cause.causeTag,
                }),
              ),
            ),
            Effect.result,
          ),
        { concurrency: 1 },
      );
      const foundFile = results.some((result) => Result.isSuccess(result) && result.success);
      const readFailure = results.find(Result.isFailure);
      const readFailureError = readFailure
        ? ({
            kind: "trace-file-read-failed",
            message: readFailure.failure.message,
          } satisfies TraceDiagnosticsErrorSummary)
        : undefined;

      if (!foundFile) {
        return makeEmptyDiagnostics({
          traceFilePath: options.traceFilePath,
          scannedFilePaths: paths,
          readAt,
          slowSpanThresholdMs,
          error:
            readFailureError ??
            ({
              kind: "trace-file-not-found",
              message: "No local trace files were found.",
            } satisfies TraceDiagnosticsErrorSummary),
        });
      }

      return aggregator.finish({
        traceFilePath: options.traceFilePath,
        scannedFilePaths: paths,
        readAt,
        ...(readFailureError ? { partialFailure: true, error: readFailureError } : {}),
      });
    },
  );

  return TraceDiagnostics.of({ read });
});

export const layer = Layer.effect(TraceDiagnostics, make);

export const readTraceDiagnostics = Effect.fn("TraceDiagnostics.readTraceDiagnostics")(function* (
  options: TraceDiagnosticsOptions,
): Effect.fn.Return<ServerTraceDiagnosticsResult, never, TraceDiagnostics> {
  const diagnostics = yield* TraceDiagnostics;
  return yield* diagnostics.read(options);
});
