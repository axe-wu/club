import type {
  ExternalScheduledTask,
  ExternalScheduledTaskScheduleKind,
  OrchestrationV2TurnItem,
  ScheduledTask,
  ThreadId,
  ThreadWorkflowRunWatch,
  WorkflowRunStatus,
} from "@t3tools/contracts";
import { formatClubUpcomingTime } from "@t3tools/shared/clubDisplayTime";
import { parseLegacyExternalSchedule } from "@t3tools/shared/externalScheduleParse";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export interface ClubWorkflowRunWatchItem {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly watch: ThreadWorkflowRunWatch;
}

export interface ClubThreadWatchSelection {
  readonly watches: ReadonlyArray<ScheduledTask>;
  readonly externalWatches: ReadonlyArray<ExternalScheduledTask>;
  readonly workflowRuns: ReadonlyArray<ClubWorkflowRunWatchItem>;
  readonly totalCount: number;
  readonly runningCount: number;
  readonly pausedCount: number;
}

export interface ClubThreadWatchSourceThread {
  readonly id: ThreadId;
  readonly deletedAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly club?:
    | {
        readonly kind: string;
        readonly sourceThreadId?: ThreadId | undefined;
      }
    | undefined;
  readonly workflowRuns?: ReadonlyArray<ThreadWorkflowRunWatch> | undefined;
}

export function collectCreatedWatchThreadIds(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> | null | undefined,
): ReadonlySet<ThreadId> {
  const ids = new Set<ThreadId>();
  if (!turnItems) return ids;
  for (const item of turnItems) {
    if (item.type === "thread_created" && !item.externalTask) {
      ids.add(item.targetThreadId);
    }
  }
  return ids;
}

export function selectClubThreadWatches(input: {
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<ScheduledTask> | undefined;
  readonly externalTasks: ReadonlyArray<ExternalScheduledTask> | undefined;
  readonly threads?: ReadonlyArray<ClubThreadWatchSourceThread> | undefined;
  readonly extraThreadIds?: ReadonlySet<ThreadId> | undefined;
}): ClubThreadWatchSelection {
  const watches = (input.tasks ?? []).filter(
    (task) =>
      (task.enabled || task.club?.pausedReason === "agent_usage_limit") &&
      ((task.club?.destination.kind === "dm" &&
        task.club.destination.dmThreadId === input.threadId) ||
        task.threadId === input.threadId),
  );
  const externalWatches = (input.externalTasks ?? []).filter(
    (task) => task.clubDmThreadId === input.threadId || task.threadId === input.threadId,
  );
  const workflowRuns: Array<ClubWorkflowRunWatchItem> = [];
  const seenWorkflowKeys = new Set<string>();
  for (const thread of input.threads ?? []) {
    if (thread.deletedAt != null || thread.archivedAt != null) continue;
    const matchesThread =
      thread.id === input.threadId ||
      thread.club?.sourceThreadId === input.threadId ||
      input.extraThreadIds?.has(thread.id) === true;
    if (!matchesThread) continue;
    for (const watch of thread.workflowRuns ?? []) {
      if (watch.status === "completed") continue;
      const id = `workflow:${thread.id}:${watch.host.toLowerCase()}/${watch.repository.toLowerCase()}#${watch.runId}`;
      if (seenWorkflowKeys.has(id)) continue;
      seenWorkflowKeys.add(id);
      workflowRuns.push({ id, threadId: thread.id, watch });
    }
  }
  const runningCount =
    watches.filter((task) => task.lastRunStatus === "running").length + workflowRuns.length;
  const pausedCount =
    watches.filter((task) => !task.enabled && task.club?.pausedReason === "agent_usage_limit")
      .length + externalWatches.filter((task) => task.status === "paused").length;
  return {
    watches,
    externalWatches,
    workflowRuns,
    totalCount: watches.length + externalWatches.length + workflowRuns.length,
    runningCount,
    pausedCount,
  };
}

function workflowRunWatchLabel(
  watch: Pick<ThreadWorkflowRunWatch, "label" | "displayTitle" | "workflowName" | "runId">,
): string {
  return watch.label ?? watch.displayTitle ?? watch.workflowName ?? `#${watch.runId}`;
}

function formatWorkflowRunWatchStatus(status: WorkflowRunStatus, resolve: MFunctionType): string {
  switch (status) {
    case "queued":
    case "requested":
    case "pending":
      return resolve(msg("Queued", { $context: "workflow run status" }));
    case "waiting":
      return resolve(msg("Waiting", { $context: "workflow run status" }));
    case "in_progress":
      return resolve(msg("Running", { $context: "workflow run status" }));
    case "completed":
      return resolve(msg("Completed", { $context: "workflow run status" }));
  }
}

export function formatWorkflowRunWatchHeadline(
  watch: Pick<
    ThreadWorkflowRunWatch,
    "label" | "displayTitle" | "workflowName" | "runId" | "status"
  >,
  resolve: MFunctionType,
): string {
  const label = workflowRunWatchLabel(watch);
  const status = formatWorkflowRunWatchStatus(watch.status, resolve);
  return resolve(msg("Watch pipeline · {label} · {status}", { label, status }));
}

export function formatClubWatchCadence(
  schedule: ScheduledTask["schedule"],
  resolve: MFunctionType,
): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- Webhook is a protocol name, the same in every locale.
  if (schedule.type === "webhook") return "Webhook";
  if (schedule.type === "once") {
    return resolve(msg("Once", { $context: "watch schedule cadence" }));
  }
  if (schedule.type === "interval") {
    const mins = Math.round(schedule.everyMs / 60_000);
    if (mins >= 60 && mins % 60 === 0) {
      return resolve(
        msg("{count, plural, =1 {Every hour} other {Every {count} hours}}", { count: mins / 60 }),
      );
    }
    return resolve(
      msg("{count, plural, =1 {Every minute} other {Every {count} minutes}}", {
        count: Math.max(1, mins),
      }),
    );
  }
  const days = schedule.weekdays ?? [];
  if (days.length === 0 || days.length === 7) {
    return resolve(msg("Daily at {time}", { time: schedule.timeOfDay }));
  }
  if (days.length === 5 && days.every((d) => d >= 1 && d <= 5)) {
    return resolve(msg("Weekdays at {time}", { time: schedule.timeOfDay }));
  }
  return schedule.timeOfDay;
}

export interface ExternalWatchScheduleDisplay {
  /** Full localized schedule summary (e.g. "单次 · 18:25", "每 5 分钟", "每天 09:00"). */
  readonly label: string;
  /** Cadence label without repeating the upcoming clock time (e.g. "单次", "每 5 分钟"). */
  readonly cadence: string;
  /** Compact upcoming trigger clock/day for right-aligned meta columns (e.g. "18:25"), or null. */
  readonly upcomingTime: string | null;
}

const GENERIC_FALLBACK_SUMMARIES = new Set([
  "managed by antigravity",
  "claude session cron",
  "claude scheduled wakeup",
  "antigravity schedule",
]);

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function resolveDisplaySchedule(task: ExternalScheduledTask): {
  readonly scheduleKind: ExternalScheduledTaskScheduleKind;
  readonly runAt: string | number | null;
  readonly intervalSeconds: number | null;
  readonly cronExpression: string | null;
} {
  if (task.scheduleKind !== undefined) {
    return {
      scheduleKind: task.scheduleKind,
      runAt: task.runAt ?? null,
      intervalSeconds: task.intervalSeconds ?? null,
      cronExpression: task.cronExpression ?? null,
    };
  }
  const parsed = parseLegacyExternalSchedule(task.scheduleSummary, task.updatedAt);
  return {
    scheduleKind: parsed.scheduleKind,
    runAt: parsed.runAtMs,
    intervalSeconds: parsed.intervalSeconds,
    cronExpression: parsed.cronExpression,
  };
}

function formatIntervalSecondsLocalized(seconds: number, resolve: MFunctionType): string {
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded >= 3600 && rounded % 3600 === 0) {
    return resolve(
      msg("{count, plural, =1 {Every hour} other {Every {count} hours}}", {
        count: rounded / 3600,
      }),
    );
  }
  if (rounded >= 60 && rounded % 60 === 0) {
    return resolve(
      msg("{count, plural, =1 {Every minute} other {Every {count} minutes}}", {
        count: rounded / 60,
      }),
    );
  }
  return resolve(msg("Every {seconds} sec", { seconds: rounded }));
}

function formatCronExpressionLocalized(expr: string, resolve: MFunctionType): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    return `${resolve(msg("Scheduled watch"))} · ${expr.trim()}`;
  }
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  if (dom === "*" && month === "*" && dow === "*") {
    if (minute === "*" && hour === "*") {
      return formatIntervalSecondsLocalized(60, resolve);
    }
    const stepMin = /^\*\/(\d+)$/.exec(minute);
    if (stepMin && hour === "*") {
      const mins = Number(stepMin[1]);
      // Only steps that divide 60 evenly represent a true fixed minute interval (e.g. */5, */15, */30).
      if (Number.isInteger(mins) && mins > 0 && mins <= 60 && 60 % mins === 0) {
        return formatIntervalSecondsLocalized(mins * 60, resolve);
      }
    }
    if (/^\d+$/.test(minute) && Number(minute) === 0) {
      if (hour === "*") {
        return formatIntervalSecondsLocalized(3600, resolve);
      }
      const stepHour = /^\*\/(\d+)$/.exec(hour);
      if (stepHour) {
        const hours = Number(stepHour[1]);
        // Only steps that divide 24 evenly represent a true fixed hour interval (e.g. */2, */6, */12).
        if (Number.isInteger(hours) && hours > 0 && hours <= 24 && 24 % hours === 0) {
          return formatIntervalSecondsLocalized(hours * 3600, resolve);
        }
      }
    }
  }
  if (dom === "*" && month === "*" && /^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour)) {
    const m = Number(minute);
    const h = Number(hour);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      const time = `${padTwo(h)}:${padTwo(m)}`;
      if (dow === "*" || dow === "0-6" || dow === "0-7" || dow === "1-7") {
        return resolve(msg("Daily at {time}", { time }));
      }
      if (dow === "1-5" || dow.toLowerCase() === "mon-fri") {
        return resolve(msg("Weekdays at {time}", { time }));
      }
    }
  }
  return `${resolve(msg("Scheduled watch"))} · ${expr.trim()}`;
}

export function isGenericExternalWatchTitle(title: string): boolean {
  return GENERIC_FALLBACK_SUMMARIES.has(title.trim().toLowerCase());
}

export function describeExternalWatchSchedule(
  task: ExternalScheduledTask,
  resolve: MFunctionType,
  nowMs?: number,
): ExternalWatchScheduleDisplay {
  const parsed = resolveDisplaySchedule(task);
  if (parsed.scheduleKind === "once") {
    const onceLabel = resolve(msg("Once", { $context: "watch schedule cadence" }));
    const upcomingTime =
      parsed.runAt !== null ? formatClubUpcomingTime(parsed.runAt, nowMs) || null : null;
    return {
      label: upcomingTime ? `${onceLabel} · ${upcomingTime}` : onceLabel,
      cadence: onceLabel,
      upcomingTime,
    };
  }
  if (parsed.scheduleKind === "interval" && parsed.intervalSeconds !== null) {
    const cadence = formatIntervalSecondsLocalized(parsed.intervalSeconds, resolve);
    return { label: cadence, cadence, upcomingTime: null };
  }
  if (parsed.scheduleKind === "cron" && parsed.cronExpression !== null) {
    const cadence = formatCronExpressionLocalized(parsed.cronExpression, resolve);
    return { label: cadence, cadence, upcomingTime: null };
  }
  const normalized = task.scheduleSummary.trim().toLowerCase();
  const fallback = GENERIC_FALLBACK_SUMMARIES.has(normalized)
    ? resolve(msg("Scheduled watch"))
    : task.scheduleSummary;
  return { label: fallback, cadence: fallback, upcomingTime: null };
}
