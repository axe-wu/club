// @effect-diagnostics nodeBuiltinImport:off -- 幂等键使用固定长度摘要。
import * as NodeCrypto from "node:crypto";
import {
  ExternalScheduledTask,
  ExternalScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskError,
  ThreadId,
  type ExternalScheduledTaskLifetime,
  type ExternalScheduledTaskScheduleKind,
  type ExternalScheduledTaskStatus,
  type OrchestrationV2DomainEvent,
  type ScheduledTaskDismissExternalInput,
  type ScheduledTaskDismissExternalResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import {
  SUPPORTED_EXTERNAL_SCHEDULE_DRIVERS,
  extractExternalScheduleAction,
  parseLegacyExternalSchedule,
} from "./externalScheduleExtractor.ts";

interface ExternalScheduledTaskRow {
  readonly record_id: string;
  readonly provider_driver: string;
  readonly provider_instance_id: string;
  readonly provider_session_id: string | null;
  readonly external_id: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly club_agent_id: string | null;
  readonly club_dm_thread_id: string | null;
  readonly title: string;
  readonly prompt_summary: string | null;
  readonly schedule_summary: string;
  readonly schedule_kind: string | null;
  readonly run_at: string | null;
  readonly interval_seconds: number | null;
  readonly cron_expression: string | null;
  readonly lifetime: string;
  readonly status: string;
  readonly source_tool_name: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly dismissed_at: string | null;
}

export class ExternalScheduledTaskLedger extends Context.Service<
  ExternalScheduledTaskLedger,
  {
    readonly listVisible: () => Effect.Effect<
      ReadonlyArray<ExternalScheduledTask>,
      ScheduledTaskError
    >;
    readonly dismiss: (
      input: ScheduledTaskDismissExternalInput,
    ) => Effect.Effect<ScheduledTaskDismissExternalResult, ScheduledTaskError>;
    readonly pruneExpired: () => Effect.Effect<number, ScheduledTaskError>;
    readonly changes: Stream.Stream<void>;
    readonly ingestEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<boolean>;
  }
>()("t3/scheduledTasks/ExternalScheduledTaskLedger") {}

const stableExternalRecordId = (
  driver: string,
  instanceId: string,
  externalId: string,
): ExternalScheduledTaskId => {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${driver}\0${instanceId}\0${externalId}`)
    .digest("hex")
    .slice(0, 32);
  return ExternalScheduledTaskId.make(`ext-sched:${digest}`);
};

const toLifetime = (value: string): ExternalScheduledTaskLifetime =>
  value === "session" ? "session" : "persistent";

const toStatus = (value: string): ExternalScheduledTaskStatus =>
  value === "paused" ? "paused" : value === "ended" ? "ended" : "active";

const toScheduleKind = (value: string | null): ExternalScheduledTaskScheduleKind | undefined =>
  value === "once" || value === "interval" || value === "cron" || value === "unknown"
    ? value
    : undefined;

const parseMillis = (iso: string | null | undefined): number | undefined => {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const resolveRowSchedule = (
  row: Pick<
    ExternalScheduledTaskRow,
    | "schedule_summary"
    | "schedule_kind"
    | "run_at"
    | "interval_seconds"
    | "cron_expression"
    | "updated_at"
  >,
): {
  readonly scheduleKind: ExternalScheduledTaskScheduleKind;
  readonly runAt: string | null;
  readonly intervalSeconds: number | null;
  readonly cronExpression: string | null;
} => {
  const storedKind = toScheduleKind(row.schedule_kind);
  if (storedKind !== undefined) {
    return {
      scheduleKind: storedKind,
      runAt: row.run_at,
      intervalSeconds:
        row.interval_seconds !== null &&
        Number.isInteger(row.interval_seconds) &&
        row.interval_seconds > 0
          ? row.interval_seconds
          : null,
      cronExpression:
        row.cron_expression !== null && row.cron_expression.trim().length > 0
          ? row.cron_expression.trim()
          : null,
    };
  }
  return parseLegacyExternalSchedule(row.schedule_summary, row.updated_at);
};

const rowToTask = (row: ExternalScheduledTaskRow): ExternalScheduledTask => {
  const schedule = resolveRowSchedule(row);
  return {
    id: ExternalScheduledTaskId.make(row.record_id),
    providerDriver: ProviderDriverKind.make(row.provider_driver),
    providerInstanceId: ProviderInstanceId.make(row.provider_instance_id),
    externalId: row.external_id,
    threadId: ThreadId.make(row.thread_id),
    projectId: ProjectId.make(row.project_id),
    ...(row.club_agent_id ? { clubAgentId: row.club_agent_id } : {}),
    ...(row.club_dm_thread_id ? { clubDmThreadId: ThreadId.make(row.club_dm_thread_id) } : {}),
    title: row.title,
    promptSummary: row.prompt_summary,
    scheduleSummary: row.schedule_summary,
    scheduleKind: schedule.scheduleKind,
    runAt: schedule.runAt,
    intervalSeconds: schedule.intervalSeconds,
    cronExpression: schedule.cronExpression,
    lifetime: toLifetime(row.lifetime),
    status: toStatus(row.status),
    sourceToolName: row.source_tool_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const normalizeTargetText = (value: string | null | undefined): string =>
  (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

const isClippedSummary = (value: string | null | undefined): boolean =>
  typeof value === "string" && value.trimEnd().endsWith("…");

/** Target identifier categories ordered from most specific to broadest. */
const TARGET_REF_CATEGORIES = [
  "job",
  "run",
  "build",
  "deploy",
  "workflow",
  "pr",
  "issue",
  "task",
  "url",
] as const;

type TargetRefCategory = (typeof TARGET_REF_CATEGORIES)[number];
type TypedTargetRefs = Readonly<Record<TargetRefCategory, ReadonlySet<string>>>;

const setsEqual = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean => {
  if (left.size !== right.size) return false;
  for (const entry of left) {
    if (!right.has(entry)) return false;
  }
  return true;
};

const extractTypedTargetRefs = (title: string, promptSummary: string | null): TypedTargetRefs => {
  // When a full prompt summary exists and the display title was clipped at 80 chars,
  // exclude the clipped title so partial URLs/IDs in the title cannot pollute matching.
  const combined =
    promptSummary !== null && promptSummary.trim().length > 0
      ? isClippedSummary(title)
        ? promptSummary
        : `${title}\n${promptSummary}`
      : title;
  const refs: Record<TargetRefCategory, Set<string>> = {
    job: new Set(),
    run: new Set(),
    build: new Set(),
    deploy: new Set(),
    workflow: new Set(),
    pr: new Set(),
    issue: new Set(),
    task: new Set(),
    url: new Set(),
  };

  for (const match of combined.matchAll(/\/actions\/runs\/(\d+)\/job\/(\d+)/giu)) {
    refs.run.add(match[1]!);
    refs.job.add(match[2]!);
  }
  for (const match of combined.matchAll(/\/actions\/runs\/(\d+)/giu)) {
    refs.run.add(match[1]!);
  }
  for (const match of combined.matchAll(
    /\b(job|run|build|deploy|workflow)\s*#?:?\s*([a-z0-9_-]*\d{2,}[a-z0-9_-]*)\b/giu,
  )) {
    const kind = match[1]!.toLowerCase() as "job" | "run" | "build" | "deploy" | "workflow";
    refs[kind].add(match[2]!.toLowerCase());
  }
  for (const match of combined.matchAll(/\b(?:pr|pull|mr)\s*#?:?\s*(\d+)\b/giu)) {
    refs.pr.add(match[1]!);
  }
  for (const match of combined.matchAll(/\b(issue|task)\s*#?:?\s*(\d+)\b/giu)) {
    const kind = match[1]!.toLowerCase() as "issue" | "task";
    refs[kind].add(match[2]!);
  }
  for (const match of combined.matchAll(/https?:\/\/[^\s"'<>]+/giu)) {
    const normalizedUrl = match[0].replace(/[),.;:!?]+$/u, "").toLowerCase();
    if (normalizedUrl.length > 0) {
      refs.url.add(normalizedUrl);
    }
  }
  return refs;
};

const matchesSameOneShotTarget = (
  existing: { readonly title: string; readonly prompt_summary: string | null },
  incoming: { readonly title: string; readonly promptSummary: string | null },
): boolean => {
  const existingPrompt = normalizeTargetText(existing.prompt_summary);
  const incomingPrompt = normalizeTargetText(incoming.promptSummary);

  // Never infer cross-record deduplication from clipped display summaries (`…`), because
  // differing target identifiers may have been truncated past the summary/title clip boundary.
  if (
    isClippedSummary(existing.prompt_summary) ||
    isClippedSummary(incoming.promptSummary) ||
    (existingPrompt.length === 0 && isClippedSummary(existing.title)) ||
    (incomingPrompt.length === 0 && isClippedSummary(incoming.title))
  ) {
    return false;
  }

  const existingRefs = extractTypedTargetRefs(existing.title, existing.prompt_summary);
  const incomingRefs = extractTypedTargetRefs(incoming.title, incoming.promptSummary);

  // Any explicit conflict in any category prohibits merging (e.g. different jobs in the same run,
  // different runs in the same workflow, or different PRs in the same repository).
  for (const category of TARGET_REF_CATEGORIES) {
    const left = existingRefs[category];
    const right = incomingRefs[category];
    if (left.size > 0 && right.size > 0 && !setsEqual(left, right)) {
      return false;
    }
  }

  // Match on the most specific shared category, provided neither side carries an even more
  // specific category that the other side lacks (e.g. a job-level wait vs a run-level wait).
  let mostSpecificMatchedIndex = -1;
  for (let i = 0; i < TARGET_REF_CATEGORIES.length; i++) {
    const category = TARGET_REF_CATEGORIES[i]!;
    const left = existingRefs[category];
    const right = incomingRefs[category];
    if (left.size > 0 && right.size > 0 && setsEqual(left, right)) {
      mostSpecificMatchedIndex = i;
      break;
    }
  }
  if (mostSpecificMatchedIndex >= 0) {
    for (let i = 0; i < mostSpecificMatchedIndex; i++) {
      const moreSpecific = TARGET_REF_CATEGORIES[i]!;
      if (existingRefs[moreSpecific].size > 0 || incomingRefs[moreSpecific].size > 0) {
        return false;
      }
    }
    return true;
  }

  // Fallback to exact untruncated prompt (or title only when both prompts are absent).
  if (existingPrompt.length > 0 && incomingPrompt.length > 0) {
    return existingPrompt === incomingPrompt;
  }
  if (existingPrompt.length === 0 && incomingPrompt.length === 0) {
    const existingTitle = normalizeTargetText(existing.title);
    const incomingTitle = normalizeTargetText(incoming.title);
    return existingTitle.length > 0 && existingTitle === incomingTitle;
  }
  return false;
};

const ledgerError = (message: string, cause?: unknown) =>
  new ScheduledTaskError({
    message,
    ...(cause === undefined ? {} : { cause }),
  });

export const layer = Layer.effect(
  ExternalScheduledTaskLedger,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const changesPubSub = yield* PubSub.unbounded<void>();
    const wakeupOriginTurnByThread = new Map<string, string>();

    const notifyChanged = () => PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

    const pruneStaleRows = Effect.fn("ExternalScheduledTaskLedger.pruneStaleRows")(function* () {
      const nowInstant = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(nowInstant);
      const now = DateTime.formatIso(nowInstant);
      let endedCount = 0;

      // 1. Clean up session-scoped records whose provider session is already stopped or errored.
      const deadSessionRows = yield* sql<{ readonly record_id: string }>`
        UPDATE club_external_scheduled_tasks
        SET status = 'ended', updated_at = ${now}
        WHERE lifetime = 'session'
          AND status IN ('active', 'paused')
          AND provider_session_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_provider_sessions AS s
            WHERE s.provider_session_id = club_external_scheduled_tasks.provider_session_id
              AND s.status IN ('stopped', 'error')
          )
        RETURNING record_id
      `;
      endedCount += deadSessionRows.length;

      // 2a. Atomically expire structured one-shot timers using the partial `run_at` index so a
      // concurrent renewal updating the same record_id to a future `run_at` can never be clobbered.
      const expiredStructuredRows = yield* sql<{ readonly record_id: string }>`
        UPDATE club_external_scheduled_tasks
        SET status = 'ended', updated_at = ${now}
        WHERE status IN ('active', 'paused')
          AND run_at IS NOT NULL
          AND run_at <= ${now}
        RETURNING record_id
      `;
      endedCount += expiredStructuredRows.length;

      // 2b. Expire legacy pre-migration `Once · in Nm` rows (`run_at IS NULL`) with CAS on `updated_at`.
      const legacyCandidates = yield* sql<
        Pick<
          ExternalScheduledTaskRow,
          | "record_id"
          | "schedule_summary"
          | "schedule_kind"
          | "run_at"
          | "interval_seconds"
          | "cron_expression"
          | "updated_at"
        >
      >`
        SELECT
          record_id,
          schedule_summary,
          schedule_kind,
          run_at,
          interval_seconds,
          cron_expression,
          updated_at
        FROM club_external_scheduled_tasks
        WHERE status IN ('active', 'paused')
          AND run_at IS NULL
          AND schedule_kind IS NULL
          AND schedule_summary LIKE 'Once%'
      `;
      for (const row of legacyCandidates) {
        const schedule = resolveRowSchedule(row);
        if (schedule.scheduleKind !== "once") continue;
        const runAtMs = parseMillis(schedule.runAt);
        if (runAtMs === undefined || runAtMs > nowMs) continue;
        const updated = yield* sql<{ readonly record_id: string }>`
          UPDATE club_external_scheduled_tasks
          SET status = 'ended', updated_at = ${now}
          WHERE record_id = ${row.record_id}
            AND status IN ('active', 'paused')
            AND run_at IS NULL
            AND updated_at = ${row.updated_at}
          RETURNING record_id
        `;
        endedCount += updated.length;
      }

      return endedCount;
    });

    // On server boot, every pre-existing `lifetime = 'session'` record came from a previous
    // server run whose provider child processes are gone; also expire any overdue one-shots.
    yield* Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE club_external_scheduled_tasks
        SET status = 'ended', updated_at = ${now}
        WHERE lifetime = 'session'
          AND status IN ('active', 'paused')
      `;
      yield* pruneStaleRows();
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("ExternalScheduledTaskLedger startup cleanup failed", { cause }),
      ),
    );

    const pruneExpired = Effect.fn("ExternalScheduledTaskLedger.pruneExpired")(function* () {
      const ended = yield* pruneStaleRows().pipe(
        Effect.mapError((cause) => ledgerError("Could not prune expired external tasks.", cause)),
      );
      if (ended > 0) {
        yield* notifyChanged();
      }
      return ended;
    });

    const listVisible = Effect.fn("ExternalScheduledTaskLedger.listVisible")(function* () {
      yield* pruneExpired();
      return yield* sql<ExternalScheduledTaskRow>`
        SELECT
          record_id,
          provider_driver,
          provider_instance_id,
          provider_session_id,
          external_id,
          thread_id,
          project_id,
          club_agent_id,
          club_dm_thread_id,
          title,
          prompt_summary,
          schedule_summary,
          schedule_kind,
          run_at,
          interval_seconds,
          cron_expression,
          lifetime,
          status,
          source_tool_name,
          created_at,
          updated_at,
          dismissed_at
        FROM club_external_scheduled_tasks
        WHERE dismissed_at IS NULL AND status IN ('active', 'paused')
        ORDER BY updated_at DESC, record_id ASC
      `.pipe(
        Effect.map((rows) => rows.map(rowToTask)),
        Effect.mapError((cause) => ledgerError("Could not list external scheduled tasks.", cause)),
      );
    });

    const dismiss = Effect.fn("ExternalScheduledTaskLedger.dismiss")(function* (
      input: ScheduledTaskDismissExternalInput,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE club_external_scheduled_tasks
        SET dismissed_at = ${now}, updated_at = ${now}
        WHERE record_id = ${input.id} AND dismissed_at IS NULL
      `.pipe(
        Effect.mapError((cause) =>
          ledgerError("Could not dismiss external scheduled task.", cause),
        ),
      );
      yield* notifyChanged();
      return { id: input.id };
    });

    const ingestEvent = Effect.fn("ExternalScheduledTaskLedger.ingestEvent")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      if (event.type === "provider-session.updated") {
        const status = event.payload.status;
        if (status !== "stopped" && status !== "error") return false;
        const now = DateTime.formatIso(yield* DateTime.now);
        const updated = yield* sql<{ readonly record_id: string }>`
          UPDATE club_external_scheduled_tasks
          SET status = 'ended', updated_at = ${now}
          WHERE provider_session_id = ${event.payload.id}
            AND lifetime = 'session'
            AND status IN ('active', 'paused')
          RETURNING record_id
        `;
        if (updated.length > 0) {
          yield* notifyChanged();
          return true;
        }
        return false;
      }

      if (event.type === "provider-turn.updated") {
        if (event.payload.status !== "running" || !event.threadId) return false;
        const turnKey = String(event.payload.id);
        const originTurnKey = wakeupOriginTurnByThread.get(event.threadId);
        if (originTurnKey !== undefined && originTurnKey === turnKey) {
          return false;
        }
        const activeWakeups = yield* sql<
          Pick<
            ExternalScheduledTaskRow,
            | "record_id"
            | "schedule_summary"
            | "schedule_kind"
            | "run_at"
            | "interval_seconds"
            | "cron_expression"
            | "updated_at"
          >
        >`
          SELECT
            record_id,
            schedule_summary,
            schedule_kind,
            run_at,
            interval_seconds,
            cron_expression,
            updated_at
          FROM club_external_scheduled_tasks
          WHERE provider_driver = 'claudeAgent'
            AND thread_id = ${event.threadId}
            AND source_tool_name = 'ScheduleWakeup'
            AND status IN ('active', 'paused')
        `;
        if (activeWakeups.length === 0) return false;

        const nowInstant = yield* DateTime.now;
        const turnMs =
          event.payload.startedAt !== undefined && event.payload.startedAt !== null
            ? DateTime.toEpochMillis(event.payload.startedAt)
            : DateTime.toEpochMillis(nowInstant);
        const now = DateTime.formatIso(nowInstant);
        let endedAny = false;
        // Only clear a one-shot Claude ScheduleWakeup once its persisted fire time has arrived;
        // ordinary user turns earlier than run_at leave the pending wakeup intact.
        for (const row of activeWakeups) {
          const schedule = resolveRowSchedule(row);
          const runAtMs = parseMillis(schedule.runAt);
          if (runAtMs === undefined || turnMs < runAtMs) continue;
          const updated = yield* sql<{ readonly record_id: string }>`
            UPDATE club_external_scheduled_tasks
            SET status = 'ended', updated_at = ${now}
            WHERE record_id = ${row.record_id}
              AND status IN ('active', 'paused')
            RETURNING record_id
          `;
          if (updated.length > 0) {
            endedAny = true;
          }
        }
        if (endedAny) {
          wakeupOriginTurnByThread.delete(event.threadId);
          yield* notifyChanged();
          return true;
        }
        return false;
      }

      if (event.type !== "turn-item.updated" || event.payload.type !== "dynamic_tool") {
        return false;
      }
      const item = event.payload;
      const driver = item.nativeItemRef?.driver;
      if (!driver || !SUPPORTED_EXTERNAL_SCHEDULE_DRIVERS.has(driver)) {
        return false;
      }

      const action = extractExternalScheduleAction(driver, item);
      if (action === undefined) return false;

      const thread = yield* projections.getThreadShell(item.threadId);
      if (!thread) return false;

      const providerInstanceId = event.providerInstanceId ?? thread.modelSelection.instanceId;
      const nowInstant = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(nowInstant);
      const now = DateTime.formatIso(nowInstant);

      if (action.kind === "upsert") {
        let providerSessionId: string | null = null;
        if (item.providerThreadId !== null) {
          const { providerThreads } = yield* projections
            .getThreadRecords(item.threadId, ["providerThreads"])
            .pipe(Effect.orElseSucceed(() => ({ providerThreads: [] })));
          providerSessionId =
            providerThreads.find((entry) => entry.id === item.providerThreadId)
              ?.providerSessionId ?? null;
        }
        const club = thread.club;
        const clubAgentId = club?.agentId ?? null;
        const clubDmThreadId =
          club?.kind === "dm"
            ? thread.id
            : club?.kind === "task" && club.sourceThreadId !== undefined
              ? club.sourceThreadId
              : null;

        const delayAnchorMs =
          item.completedAt !== null ? DateTime.toEpochMillis(item.completedAt) : nowMs;
        const resolvedRunAtMs =
          action.scheduleKind === "once"
            ? (action.scheduledForMs ??
              parseMillis(action.runAt) ??
              (action.delaySeconds !== undefined
                ? delayAnchorMs + action.delaySeconds * 1000
                : undefined))
            : undefined;
        const resolvedRunAt =
          resolvedRunAtMs !== undefined
            ? DateTime.formatIso(DateTime.makeUnsafe(resolvedRunAtMs))
            : action.runAt;
        const effectiveStatus: ExternalScheduledTaskStatus =
          action.scheduleKind === "once" &&
          resolvedRunAtMs !== undefined &&
          resolvedRunAtMs <= nowMs
            ? "ended"
            : action.status;

        // Check-before-insert convergence for one-shot timers in the same thread/target:
        // supersede older active one-shots targeting the same goal (or already expired) so
        // repeated polling waits never pile up.
        if (action.scheduleKind === "once" && effectiveStatus !== "ended") {
          const existingOnes = yield* sql<
            Pick<
              ExternalScheduledTaskRow,
              | "record_id"
              | "external_id"
              | "title"
              | "prompt_summary"
              | "schedule_summary"
              | "schedule_kind"
              | "run_at"
              | "interval_seconds"
              | "cron_expression"
              | "updated_at"
            >
          >`
            SELECT
              record_id,
              external_id,
              title,
              prompt_summary,
              schedule_summary,
              schedule_kind,
              run_at,
              interval_seconds,
              cron_expression,
              updated_at
            FROM club_external_scheduled_tasks
            WHERE provider_driver = ${driver}
              AND provider_instance_id = ${providerInstanceId}
              AND thread_id = ${item.threadId}
              AND source_tool_name = ${action.sourceToolName}
              AND external_id <> ${action.externalId}
              AND status IN ('active', 'paused')
              AND (
                schedule_kind = 'once'
                OR (schedule_kind IS NULL AND schedule_summary LIKE 'Once%')
              )
          `;
          for (const prev of existingOnes) {
            const prevSchedule = resolveRowSchedule(prev);
            const prevRunAtMs = parseMillis(prevSchedule.runAt);
            const expired = prevRunAtMs !== undefined && prevRunAtMs <= nowMs;
            const sameTarget =
              action.sourceToolName === "ScheduleWakeup" || matchesSameOneShotTarget(prev, action);
            if (!expired && !sameTarget) continue;
            yield* sql`
              UPDATE club_external_scheduled_tasks
              SET status = 'ended', updated_at = ${now}
              WHERE record_id = ${prev.record_id}
                AND status IN ('active', 'paused')
            `;
          }
        }

        const recordId = stableExternalRecordId(driver, providerInstanceId, action.externalId);
        yield* sql`
          INSERT INTO club_external_scheduled_tasks (
            record_id,
            provider_driver,
            provider_instance_id,
            provider_session_id,
            external_id,
            thread_id,
            project_id,
            club_agent_id,
            club_dm_thread_id,
            title,
            prompt_summary,
            schedule_summary,
            schedule_kind,
            run_at,
            interval_seconds,
            cron_expression,
            lifetime,
            status,
            source_tool_name,
            created_at,
            updated_at,
            dismissed_at
          )
          VALUES (
            ${recordId},
            ${driver},
            ${providerInstanceId},
            ${providerSessionId},
            ${action.externalId},
            ${item.threadId},
            ${thread.projectId},
            ${clubAgentId},
            ${clubDmThreadId},
            ${action.title},
            ${action.promptSummary},
            ${action.scheduleSummary},
            ${action.scheduleKind},
            ${resolvedRunAt},
            ${action.intervalSeconds},
            ${action.cronExpression},
            ${action.lifetime},
            ${effectiveStatus},
            ${action.sourceToolName},
            ${now},
            ${now},
            NULL
          )
          ON CONFLICT(provider_driver, provider_instance_id, external_id)
          DO UPDATE SET
            provider_session_id = COALESCE(excluded.provider_session_id, club_external_scheduled_tasks.provider_session_id),
            thread_id = excluded.thread_id,
            project_id = excluded.project_id,
            club_agent_id = COALESCE(excluded.club_agent_id, club_external_scheduled_tasks.club_agent_id),
            club_dm_thread_id = COALESCE(excluded.club_dm_thread_id, club_external_scheduled_tasks.club_dm_thread_id),
            title = excluded.title,
            prompt_summary = COALESCE(excluded.prompt_summary, club_external_scheduled_tasks.prompt_summary),
            schedule_summary = excluded.schedule_summary,
            schedule_kind = excluded.schedule_kind,
            run_at = excluded.run_at,
            interval_seconds = excluded.interval_seconds,
            cron_expression = excluded.cron_expression,
            lifetime = excluded.lifetime,
            status = excluded.status,
            source_tool_name = excluded.source_tool_name,
            updated_at = excluded.updated_at,
            dismissed_at = NULL
        `;
        if (action.sourceToolName === "ScheduleWakeup") {
          if (effectiveStatus === "ended") {
            wakeupOriginTurnByThread.delete(item.threadId);
          } else if (item.providerTurnId !== null) {
            wakeupOriginTurnByThread.set(item.threadId, String(item.providerTurnId));
          } else {
            wakeupOriginTurnByThread.delete(item.threadId);
          }
        }
        yield* notifyChanged();
        return true;
      }

      if (action.kind === "set_status") {
        if (
          action.status === "ended" &&
          action.externalId === `claude-scheduled-wakeup:${item.threadId}`
        ) {
          wakeupOriginTurnByThread.delete(item.threadId);
        }
        const updated = yield* sql<{ readonly record_id: string }>`
          UPDATE club_external_scheduled_tasks
          SET status = ${action.status}, updated_at = ${now}
          WHERE provider_driver = ${driver}
            AND provider_instance_id = ${providerInstanceId}
            AND external_id = ${action.externalId}
            AND status IS NOT ${action.status}
          RETURNING record_id
        `;
        if (updated.length > 0) {
          yield* notifyChanged();
          return true;
        }
        return false;
      }

      // Passive reconciliation on native list calls.
      const existing = yield* sql<
        Pick<
          ExternalScheduledTaskRow,
          | "record_id"
          | "external_id"
          | "title"
          | "prompt_summary"
          | "schedule_summary"
          | "schedule_kind"
          | "run_at"
          | "interval_seconds"
          | "cron_expression"
          | "status"
          | "source_tool_name"
        >
      >`
        SELECT
          record_id,
          external_id,
          title,
          prompt_summary,
          schedule_summary,
          schedule_kind,
          run_at,
          interval_seconds,
          cron_expression,
          status,
          source_tool_name
        FROM club_external_scheduled_tasks
        WHERE provider_driver = ${driver}
          AND provider_instance_id = ${providerInstanceId}
          ${action.scope === "thread" ? sql`AND thread_id = ${item.threadId}` : sql``}
          AND status IN ('active', 'paused')
      `;
      const reportedById = new Map(action.items.map((entry) => [entry.externalId, entry]));
      const allowedTools = action.sourceToolNames ? new Set(action.sourceToolNames) : undefined;
      let mutated = false;
      for (const row of existing) {
        if (allowedTools && !allowedTools.has(row.source_tool_name)) {
          continue;
        }
        const reported = reportedById.get(row.external_id);
        if (reported === undefined) {
          yield* sql`
            UPDATE club_external_scheduled_tasks
            SET status = 'ended', updated_at = ${now}
            WHERE record_id = ${row.record_id}
          `;
          mutated = true;
          continue;
        }
        const nextTitle = reported.title ?? row.title;
        const nextPrompt =
          reported.promptSummary !== undefined ? reported.promptSummary : row.prompt_summary;
        const nextSchedule = reported.scheduleSummary ?? row.schedule_summary;
        const nextScheduleKind = reported.scheduleKind ?? row.schedule_kind;
        const nextRunAt = reported.runAt !== undefined ? reported.runAt : row.run_at;
        const nextIntervalSeconds =
          reported.intervalSeconds !== undefined ? reported.intervalSeconds : row.interval_seconds;
        const nextCronExpression =
          reported.cronExpression !== undefined ? reported.cronExpression : row.cron_expression;
        if (
          reported.status !== row.status ||
          nextTitle !== row.title ||
          nextPrompt !== row.prompt_summary ||
          nextSchedule !== row.schedule_summary ||
          nextScheduleKind !== row.schedule_kind ||
          nextRunAt !== row.run_at ||
          nextIntervalSeconds !== row.interval_seconds ||
          nextCronExpression !== row.cron_expression
        ) {
          yield* sql`
            UPDATE club_external_scheduled_tasks
            SET
              title = ${nextTitle},
              prompt_summary = ${nextPrompt},
              schedule_summary = ${nextSchedule},
              schedule_kind = ${nextScheduleKind},
              run_at = ${nextRunAt},
              interval_seconds = ${nextIntervalSeconds},
              cron_expression = ${nextCronExpression},
              status = ${reported.status},
              updated_at = ${now}
            WHERE record_id = ${row.record_id}
          `;
          mutated = true;
        }
      }
      if (mutated) {
        yield* notifyChanged();
      }
      return mutated;
    });

    // Background observer: isolates native schedule mirroring from the main turn pipeline.
    yield* forkParked(
      Effect.gen(function* () {
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
        yield* eventSink.stream({ afterSequence, bounded: false }).pipe(
          Stream.runForEach((stored) =>
            ingestEvent(stored.event).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("ExternalScheduledTaskLedger failed to ingest event", {
                  eventType: stored.event.type,
                  cause,
                }),
              ),
              Effect.asVoid,
            ),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("ExternalScheduledTaskLedger event stream ended", { cause }),
          ),
        );
      }),
    );

    const changes = Stream.unwrap(
      Effect.map(PubSub.subscribe(changesPubSub), (subscription) =>
        Stream.fromSubscription(subscription),
      ),
    );

    const ingestEventSafe = Effect.fn("ExternalScheduledTaskLedger.ingestEventSafe")(function* (
      event: OrchestrationV2DomainEvent,
    ) {
      return yield* ingestEvent(event).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("ExternalScheduledTaskLedger.ingestEvent failed", {
            eventType: event.type,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    });

    return ExternalScheduledTaskLedger.of({
      listVisible,
      dismiss,
      pruneExpired,
      changes,
      ingestEvent: ingestEventSafe,
    });
  }),
);
