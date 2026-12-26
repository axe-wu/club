import type {
  ExternalScheduledTaskLifetime,
  ExternalScheduledTaskScheduleKind,
  ExternalScheduledTaskStatus,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { parseLegacyExternalSchedule as parseLegacyScheduleRaw } from "@t3tools/shared/externalScheduleParse";
import * as DateTime from "effect/DateTime";

type DynamicToolItem = Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>;

export interface StructuredExternalSchedule {
  readonly scheduleKind: ExternalScheduledTaskScheduleKind;
  readonly runAt: string | null;
  readonly intervalSeconds: number | null;
  readonly cronExpression: string | null;
}

export interface ExternalScheduleReconcileItem {
  readonly externalId: string;
  readonly title?: string;
  readonly promptSummary?: string | null;
  readonly scheduleSummary?: string;
  readonly scheduleKind?: ExternalScheduledTaskScheduleKind;
  readonly runAt?: string | null;
  readonly intervalSeconds?: number | null;
  readonly cronExpression?: string | null;
  readonly status: "active" | "paused";
}

export type ExternalScheduleAction =
  | {
      readonly kind: "upsert";
      readonly externalId: string;
      readonly title: string;
      readonly promptSummary: string | null;
      readonly scheduleSummary: string;
      readonly scheduleKind: ExternalScheduledTaskScheduleKind;
      readonly runAt: string | null;
      readonly intervalSeconds: number | null;
      readonly cronExpression: string | null;
      readonly lifetime: ExternalScheduledTaskLifetime;
      readonly status: "active" | "paused";
      readonly sourceToolName: string;
      readonly scheduledForMs?: number;
      readonly delaySeconds?: number;
    }
  | {
      readonly kind: "set_status";
      readonly externalId: string;
      readonly status: ExternalScheduledTaskStatus;
    }
  | {
      readonly kind: "reconcile";
      readonly scope: "instance" | "thread";
      readonly sourceToolNames?: ReadonlyArray<string>;
      readonly items: ReadonlyArray<ExternalScheduleReconcileItem>;
    };

const PROMPT_SUMMARY_MAX_CHARS = 500;
const TITLE_MAX_CHARS = 80;
const MIN_ONESHOT_TIMER_SECONDS = 60;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const clipText = (value: string, maxChars: number): string => {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`;
};

const firstLineTitle = (value: string | undefined, fallback: string): string => {
  if (!value) return fallback;
  const line = value.split("\n")[0]?.trim() ?? "";
  return clipText(line, TITLE_MAX_CHARS) || fallback;
};

const parseIsoMillis = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

const toIsoString = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const tryParseJson = (text: string): unknown => {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
};

function extractContentBlocksText(blocks: ReadonlyArray<unknown>): string | undefined {
  const texts: string[] = [];
  for (const entry of blocks) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed) texts.push(trimmed);
      continue;
    }
    const block = asRecord(entry);
    const inner = asRecord(block?.content);
    const text = nonEmptyString(block?.text) ?? nonEmptyString(inner?.text);
    if (text) texts.push(text);
  }
  const joined = texts.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

function unwrapOutputRecord(output: unknown): {
  readonly record: Record<string, unknown> | undefined;
  readonly text: string | undefined;
  readonly isError: boolean;
} {
  if (output === undefined || output === null) {
    return { record: undefined, text: undefined, isError: false };
  }
  if (typeof output === "string") {
    const parsed = tryParseJson(output);
    const record = asRecord(parsed);
    return {
      record,
      text: output,
      isError: hasErrorMarker(record) || /"errorCategory"\s*:\s*"[^"]+"/u.test(output),
    };
  }
  // ACP can pass content blocks directly as a top-level array.
  if (Array.isArray(output)) {
    const joined = extractContentBlocksText(output);
    if (joined) {
      const parsed = asRecord(tryParseJson(joined));
      return {
        record: parsed,
        text: joined,
        isError: hasErrorMarker(parsed) || /"errorCategory"\s*:\s*"[^"]+"/u.test(joined),
      };
    }
    return { record: undefined, text: undefined, isError: false };
  }
  const top = asRecord(output);
  if (!top) {
    return { record: undefined, text: undefined, isError: false };
  }
  if (hasErrorMarker(top)) {
    return { record: top, text: undefined, isError: true };
  }
  const nested =
    asRecord(top.structuredContent) ?? asRecord(top.result) ?? asRecord(top.value) ?? undefined;
  if (nested) {
    if (hasErrorMarker(nested)) {
      return { record: nested, text: undefined, isError: true };
    }
    return { record: nested, text: nonEmptyString(top.text), isError: false };
  }
  // MCP/ACP content blocks: [{ type: "text", text: "..." }]
  if (Array.isArray(top.content)) {
    const joined = extractContentBlocksText(top.content);
    if (joined) {
      const parsed = asRecord(tryParseJson(joined));
      return {
        record: parsed ?? top,
        text: joined,
        isError: hasErrorMarker(parsed) || /"errorCategory"\s*:\s*"[^"]+"/u.test(joined),
      };
    }
  }
  return { record: top, text: nonEmptyString(top.text), isError: false };
}

function hasErrorMarker(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  if (record.isError === true || record.ok === false || record.success === false) return true;
  if (nonEmptyString(record.errorCategory) !== undefined) return true;
  if (record.status === "failed" || record.status === "error") return true;
  if (nonEmptyString(record.error) !== undefined) return true;
  if (asRecord(record.error) !== undefined) return true;
  return false;
}

function formatDurationSeconds(seconds: number): string {
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded % 3600 === 0) {
    const hours = rounded / 3600;
    return hours === 1 ? "Every hour" : `Every ${hours} hours`;
  }
  if (rounded % 60 === 0) {
    const minutes = rounded / 60;
    return minutes === 1 ? "Every minute" : `Every ${minutes} minutes`;
  }
  return `Every ${rounded}s`;
}

export function parseLegacyExternalSchedule(
  scheduleSummary: string,
  anchorIso?: string,
): StructuredExternalSchedule {
  const parsed = parseLegacyScheduleRaw(scheduleSummary, anchorIso);
  return {
    scheduleKind: parsed.scheduleKind,
    runAt: parsed.runAtMs !== null ? toIsoString(parsed.runAtMs) : null,
    intervalSeconds: parsed.intervalSeconds,
    cronExpression: parsed.cronExpression,
  };
}

function summarizeTrigger(
  triggerValue: unknown,
  fallbackRecord: Record<string, unknown> | undefined,
  fallbackLabel: string,
): StructuredExternalSchedule & {
  readonly scheduleSummary: string;
  readonly scheduledForMs?: number;
} {
  if (typeof triggerValue === "string" && triggerValue.trim().length > 0) {
    const summary = clipText(triggerValue, 80);
    return { ...parseLegacyExternalSchedule(summary), scheduleSummary: summary };
  }
  const trigger = asRecord(triggerValue) ?? fallbackRecord;
  if (!trigger) {
    return {
      scheduleKind: "unknown",
      runAt: null,
      intervalSeconds: null,
      cronExpression: null,
      scheduleSummary: fallbackLabel,
    };
  }

  const cron =
    nonEmptyString(trigger.cron) ??
    nonEmptyString(trigger.cronExpression) ??
    nonEmptyString(trigger.CronExpression) ??
    nonEmptyString(trigger.expression) ??
    nonEmptyString(trigger.expr);
  if (cron) {
    return {
      scheduleKind: "cron",
      runAt: null,
      intervalSeconds: null,
      cronExpression: cron,
      scheduleSummary: `cron: ${cron}`,
    };
  }

  const everyMs = finiteNumber(trigger.everyMs) ?? finiteNumber(trigger.intervalMs);
  if (everyMs !== undefined && everyMs > 0) {
    const seconds = Math.max(1, Math.round(everyMs / 1000));
    return {
      scheduleKind: "interval",
      runAt: null,
      intervalSeconds: seconds,
      cronExpression: null,
      scheduleSummary: formatDurationSeconds(seconds),
    };
  }
  const everyMinutes = finiteNumber(trigger.everyMinutes) ?? finiteNumber(trigger.intervalMinutes);
  if (everyMinutes !== undefined && everyMinutes > 0) {
    const seconds = Math.max(1, Math.round(everyMinutes * 60));
    return {
      scheduleKind: "interval",
      runAt: null,
      intervalSeconds: seconds,
      cronExpression: null,
      scheduleSummary: formatDurationSeconds(seconds),
    };
  }
  const everySeconds =
    finiteNumber(trigger.everySeconds) ??
    finiteNumber(trigger.intervalSeconds) ??
    finiteNumber(trigger.intervalSec);
  if (everySeconds !== undefined && everySeconds > 0) {
    const seconds = Math.max(1, Math.round(everySeconds));
    return {
      scheduleKind: "interval",
      runAt: null,
      intervalSeconds: seconds,
      cronExpression: null,
      scheduleSummary: formatDurationSeconds(seconds),
    };
  }
  const runAt =
    nonEmptyString(trigger.runAt) ??
    nonEmptyString(trigger.scheduledAt) ??
    nonEmptyString(trigger.at);
  if (runAt) {
    const parsedMs = parseIsoMillis(runAt);
    const normalizedIso = parsedMs !== undefined ? toIsoString(parsedMs) : null;
    return {
      scheduleKind: "once",
      runAt: normalizedIso,
      intervalSeconds: null,
      cronExpression: null,
      scheduleSummary: normalizedIso ? `Once · ${normalizedIso}` : `Once · ${clipText(runAt, 48)}`,
      ...(parsedMs !== undefined ? { scheduledForMs: parsedMs } : {}),
    };
  }

  const scheduleText = nonEmptyString(trigger.schedule);
  if (scheduleText) {
    const summary = clipText(scheduleText, 80);
    return { ...parseLegacyExternalSchedule(summary), scheduleSummary: summary };
  }

  return {
    scheduleKind: "unknown",
    runAt: null,
    intervalSeconds: null,
    cronExpression: null,
    scheduleSummary: fallbackLabel,
  };
}

function extractIdFromText(text: string | undefined, pattern: RegExp): string | undefined {
  if (!text) return undefined;
  const match = pattern.exec(text);
  return match?.[1]?.trim() || undefined;
}

function extractClaudeAction(
  item: DynamicToolItem,
  fallbackId: string,
): ExternalScheduleAction | undefined {
  if (item.status !== "completed" || !item.toolName) return undefined;
  const tool = item.toolName.trim();
  const input = asRecord(item.input);
  const { record: output, text: outputText, isError } = unwrapOutputRecord(item.output);
  if (isError) return undefined;

  if (tool === "CronCreate") {
    const externalId =
      nonEmptyString(output?.id) ??
      nonEmptyString(output?.jobId) ??
      nonEmptyString(output?.cronId) ??
      extractIdFromText(outputText, /\b(?:id|job)\s*[:=]\s*([a-zA-Z0-9_-]{4,64})/iu) ??
      fallbackId;
    const rawPrompt = nonEmptyString(input?.prompt);
    const cronExpr = nonEmptyString(input?.cron) ?? nonEmptyString(input?.schedule);
    return {
      kind: "upsert",
      externalId,
      title: firstLineTitle(rawPrompt, "Claude session cron"),
      promptSummary: rawPrompt ? clipText(rawPrompt, PROMPT_SUMMARY_MAX_CHARS) : null,
      scheduleSummary: cronExpr ? `cron: ${cronExpr}` : "Claude session cron",
      scheduleKind: cronExpr ? "cron" : "unknown",
      runAt: null,
      intervalSeconds: null,
      cronExpression: cronExpr ?? null,
      lifetime: "session",
      status: "active",
      sourceToolName: tool,
    };
  }

  if (tool === "CronDelete") {
    const externalId =
      nonEmptyString(input?.id) ?? nonEmptyString(input?.jobId) ?? nonEmptyString(output?.id);
    if (!externalId) return undefined;
    return { kind: "set_status", externalId, status: "ended" };
  }

  if (tool === "CronList") {
    const rawList = Array.isArray(output?.jobs)
      ? output.jobs
      : Array.isArray(output?.crons)
        ? output.crons
        : Array.isArray(item.output)
          ? item.output
          : undefined;
    if (!rawList) return undefined;
    const items: ExternalScheduleReconcileItem[] = [];
    for (const entry of rawList) {
      const row = asRecord(entry);
      const externalId = nonEmptyString(row?.id) ?? nonEmptyString(row?.jobId);
      if (!externalId) continue;
      const prompt = nonEmptyString(row?.prompt);
      const cron = nonEmptyString(row?.cron) ?? nonEmptyString(row?.schedule);
      items.push({
        externalId,
        ...(prompt ? { title: firstLineTitle(prompt, "Claude session cron") } : {}),
        ...(prompt ? { promptSummary: clipText(prompt, PROMPT_SUMMARY_MAX_CHARS) } : {}),
        ...(cron
          ? {
              scheduleSummary: `cron: ${cron}`,
              scheduleKind: "cron",
              runAt: null,
              intervalSeconds: null,
              cronExpression: cron,
            }
          : {}),
        status: "active",
      });
    }
    return { kind: "reconcile", scope: "thread", sourceToolNames: ["CronCreate"], items };
  }

  if (tool === "ScheduleWakeup") {
    const externalId = `claude-scheduled-wakeup:${item.threadId}`;
    const scheduledFor = finiteNumber(output?.scheduledFor);
    if (input?.stop === true || scheduledFor === 0) {
      return { kind: "set_status", externalId, status: "ended" };
    }
    const delaySeconds = finiteNumber(input?.delaySeconds);
    if (
      delaySeconds === undefined ||
      delaySeconds < MIN_ONESHOT_TIMER_SECONDS ||
      (scheduledFor !== undefined && scheduledFor <= 0)
    ) {
      return undefined;
    }
    const rawPrompt = nonEmptyString(input?.prompt) ?? nonEmptyString(input?.reason);
    const runAt = scheduledFor !== undefined && scheduledFor > 0 ? toIsoString(scheduledFor) : null;
    return {
      kind: "upsert",
      externalId,
      title: firstLineTitle(rawPrompt, "Claude scheduled wakeup"),
      promptSummary: rawPrompt ? clipText(rawPrompt, PROMPT_SUMMARY_MAX_CHARS) : null,
      scheduleSummary: "Once",
      scheduleKind: "once",
      runAt,
      intervalSeconds: null,
      cronExpression: null,
      lifetime: "session",
      status: "active",
      sourceToolName: tool,
      ...(scheduledFor !== undefined && scheduledFor > 0 ? { scheduledForMs: scheduledFor } : {}),
      delaySeconds,
    };
  }

  return undefined;
}

function normalizeAntigravityToolName(toolName: string): string {
  return toolName
    .trim()
    .toLowerCase()
    .replace(/^(?:run(?:ning)?\s+)/u, "");
}

function extractAntigravityAction(
  item: DynamicToolItem,
  fallbackId: string,
): ExternalScheduleAction | undefined {
  if (!item.toolName) return undefined;
  const tool = normalizeAntigravityToolName(item.toolName);
  const input = asRecord(item.input);
  const { record: output, text: outputText, isError } = unwrapOutputRecord(item.output);
  if (isError) return undefined;

  if (tool === "schedule") {
    // Only record after Antigravity confirms the schedule call completed; avoids phantom active
    // rows on failure and duplicate rows when the completed output returns the real TaskId.
    if (item.status !== "completed") return undefined;
    // Never mirror Club's own `schedule_task` payload if a wrapper ever aliases its name.
    if (
      asRecord(input?.schedule) !== undefined ||
      nonEmptyString(input?.scheduledTaskId) !== undefined
    ) {
      return undefined;
    }
    const cron = nonEmptyString(input?.CronExpression);
    const isDaemon = input?.IsDaemon === true;
    const durationSeconds = finiteNumber(input?.DurationSeconds);
    const timerCondition = nonEmptyString(input?.TimerCondition);
    const isWakeupNoise =
      cron === undefined &&
      !isDaemon &&
      (durationSeconds === undefined ||
        durationSeconds < MIN_ONESHOT_TIMER_SECONDS ||
        (timerCondition !== undefined && timerCondition !== "never"));
    if (isWakeupNoise) return undefined;

    const externalId =
      nonEmptyString(output?.taskId) ??
      nonEmptyString(output?.TaskId) ??
      extractIdFromText(outputText, /task(?:\s+id)?\s*[:=]\s*["']?([^\s"',}]+)/iu) ??
      fallbackId;
    const rawPrompt = nonEmptyString(input?.Prompt);
    const explicitFireMs =
      parseIsoMillis(output?.scheduledFor) ??
      parseIsoMillis(output?.runAt) ??
      parseIsoMillis(output?.fireAt);

    if (cron) {
      return {
        kind: "upsert",
        externalId,
        title: firstLineTitle(rawPrompt, "Antigravity schedule"),
        promptSummary: rawPrompt ? clipText(rawPrompt, PROMPT_SUMMARY_MAX_CHARS) : null,
        scheduleSummary: `cron: ${cron}`,
        scheduleKind: "cron",
        runAt: null,
        intervalSeconds: null,
        cronExpression: cron,
        lifetime: isDaemon ? "persistent" : "session",
        status: "active",
        sourceToolName: "schedule",
      };
    }

    if (durationSeconds !== undefined) {
      const roundedSeconds = Math.max(1, Math.round(durationSeconds));
      return {
        kind: "upsert",
        externalId,
        title: firstLineTitle(rawPrompt, "Antigravity schedule"),
        promptSummary: rawPrompt ? clipText(rawPrompt, PROMPT_SUMMARY_MAX_CHARS) : null,
        scheduleSummary: "Once",
        scheduleKind: "once",
        runAt: explicitFireMs !== undefined ? toIsoString(explicitFireMs) : null,
        intervalSeconds: null,
        cronExpression: null,
        lifetime: isDaemon ? "persistent" : "session",
        status: "active",
        sourceToolName: "schedule",
        ...(explicitFireMs !== undefined ? { scheduledForMs: explicitFireMs } : {}),
        delaySeconds: roundedSeconds,
      };
    }

    return {
      kind: "upsert",
      externalId,
      title: firstLineTitle(rawPrompt, "Antigravity schedule"),
      promptSummary: rawPrompt ? clipText(rawPrompt, PROMPT_SUMMARY_MAX_CHARS) : null,
      scheduleSummary: "Managed by Antigravity",
      scheduleKind: "unknown",
      runAt: null,
      intervalSeconds: null,
      cronExpression: null,
      lifetime: isDaemon ? "persistent" : "session",
      status: "active",
      sourceToolName: "schedule",
    };
  }

  if (tool === "manage_task" && item.status === "completed") {
    const action = nonEmptyString(input?.Action)?.toLowerCase();
    const taskId = nonEmptyString(input?.TaskId);
    if (action === "kill" && taskId) {
      return { kind: "set_status", externalId: taskId, status: "ended" };
    }
  }

  return undefined;
}

export const SUPPORTED_EXTERNAL_SCHEDULE_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "antigravity",
]);

export function extractExternalScheduleAction(
  driver: ProviderDriverKind,
  item: DynamicToolItem,
): ExternalScheduleAction | undefined {
  if (item.status === "failed" || item.status === "cancelled") {
    return undefined;
  }
  const fallbackId = item.nativeItemRef?.nativeId?.trim() || String(item.id);
  switch (driver) {
    case "claudeAgent":
      return extractClaudeAction(item, fallbackId);
    case "antigravity":
      return extractAntigravityAction(item, fallbackId);
    default:
      return undefined;
  }
}
