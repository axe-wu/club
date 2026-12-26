type ParsedExternalScheduleKind = "once" | "interval" | "cron" | "unknown";

interface ParsedExternalSchedule {
  readonly scheduleKind: ParsedExternalScheduleKind;
  readonly runAtMs: number | null;
  readonly intervalSeconds: number | null;
  readonly cronExpression: string | null;
}

/**
 * Parses legacy `schedule_summary` strings stored before structured schedule columns existed
 * (e.g. `"Once · in 3m"`, `"Once · 2026-12-25T10:00:00Z"`, `"Every hour"`, `"cron: 0 9 * * *"`).
 * Shared between server ledger/extractor and client display formatters.
 */
export function parseLegacyExternalSchedule(
  scheduleSummary: string,
  anchorIso?: string,
): ParsedExternalSchedule {
  const trimmed = scheduleSummary.trim();

  const relOnce = /^Once\s*·\s*in\s*(\d+)\s*([smhd])$/iu.exec(trimmed);
  if (relOnce) {
    const amount = Number(relOnce[1]);
    const unit = relOnce[2]!.toLowerCase();
    const unitSeconds = unit === "d" ? 86_400 : unit === "h" ? 3600 : unit === "m" ? 60 : 1;
    const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN;
    return {
      scheduleKind: "once",
      runAtMs:
        Number.isFinite(anchorMs) && Number.isFinite(amount)
          ? anchorMs + amount * unitSeconds * 1000
          : null,
      intervalSeconds: null,
      cronExpression: null,
    };
  }

  const onceAt = /^Once\s*·\s*(.+)$/iu.exec(trimmed);
  if (onceAt) {
    const parsedMs = Date.parse(onceAt[1]!.trim());
    return {
      scheduleKind: "once",
      runAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
      intervalSeconds: null,
      cronExpression: null,
    };
  }

  if (/^Once$/iu.test(trimmed)) {
    return { scheduleKind: "once", runAtMs: null, intervalSeconds: null, cronExpression: null };
  }

  const cronMatch = /^cron:\s*(.+)$/iu.exec(trimmed);
  if (cronMatch && cronMatch[1]!.trim().length > 0) {
    return {
      scheduleKind: "cron",
      runAtMs: null,
      intervalSeconds: null,
      cronExpression: cronMatch[1]!.trim(),
    };
  }

  if (/^Every\s+hour$/iu.test(trimmed)) {
    return { scheduleKind: "interval", runAtMs: null, intervalSeconds: 3600, cronExpression: null };
  }
  const everyHours = /^Every\s+(\d+)\s+hours?$/iu.exec(trimmed);
  if (everyHours) {
    const hours = Number(everyHours[1]);
    if (Number.isInteger(hours) && hours > 0) {
      return {
        scheduleKind: "interval",
        runAtMs: null,
        intervalSeconds: hours * 3600,
        cronExpression: null,
      };
    }
  }
  if (/^Every\s+minute$/iu.test(trimmed)) {
    return { scheduleKind: "interval", runAtMs: null, intervalSeconds: 60, cronExpression: null };
  }
  const everyMinutes = /^Every\s+(\d+)\s+minutes?$/iu.exec(trimmed);
  if (everyMinutes) {
    const minutes = Number(everyMinutes[1]);
    if (Number.isInteger(minutes) && minutes > 0) {
      return {
        scheduleKind: "interval",
        runAtMs: null,
        intervalSeconds: minutes * 60,
        cronExpression: null,
      };
    }
  }
  const everySeconds = /^Every\s+(\d+)s$/iu.exec(trimmed);
  if (everySeconds) {
    const seconds = Number(everySeconds[1]);
    if (Number.isInteger(seconds) && seconds > 0) {
      return {
        scheduleKind: "interval",
        runAtMs: null,
        intervalSeconds: seconds,
        cronExpression: null,
      };
    }
  }

  return { scheduleKind: "unknown", runAtMs: null, intervalSeconds: null, cronExpression: null };
}
