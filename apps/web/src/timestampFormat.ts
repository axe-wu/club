import { type TimestampFormat } from "@t3tools/contracts/settings";
import {
  formatClubClock,
  formatClubDisplayTime,
  formatClubFullTimestamp,
  formatClubUpcomingTime,
} from "@t3tools/shared/clubDisplayTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "./i18n/messages";

function resolveTimestampLocale(systemLocale: string | null | undefined): string | undefined {
  const tag = systemLocale?.trim();
  if (!tag) return undefined;

  try {
    // Reject structurally invalid tags; let ICU fall back for valid tags it lacks data for.
    Intl.DateTimeFormat.supportedLocalesOf([tag]);
    return tag;
  } catch {
    return undefined;
  }
}

function readHostSystemLocale(): string | null {
  if (typeof window === "undefined") return null;
  return window.desktopBridge?.getSystemLocale() ?? null;
}

const timestampLocale = resolveTimestampLocale(readHostSystemLocale());

const WEEKDAY_INDEXES = [0, 1, 2, 3, 4, 5, 6] as const;
type WeekdayIndex = (typeof WEEKDAY_INDEXES)[number];

type LocaleWithWeekInfo = Intl.Locale & {
  readonly weekInfo?: { readonly firstDay: number };
  getWeekInfo?: () => { readonly firstDay: number };
};

/**
 * First weekday of a locale as a `Date#getDay` index (0 is Sunday), or
 * `undefined` when the runtime has no week data, so callers keep their own
 * default.
 */
function resolveWeekStartsOn(locale: string | undefined): WeekdayIndex | undefined {
  try {
    const resolved: LocaleWithWeekInfo = new Intl.Locale(
      locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    );
    // Week info counts Monday as 1 and Sunday as 7.
    const firstDay = resolved.getWeekInfo?.().firstDay ?? resolved.weekInfo?.firstDay;
    return firstDay === undefined ? undefined : WEEKDAY_INDEXES[firstDay % 7];
  } catch {
    return undefined;
  }
}

export const weekStartsOn = resolveWeekStartsOn(timestampLocale);

/** Club 3.0 遵循原 Club 统一 24 小时制口径。 */
export function resolveHour12(_timestampFormat: TimestampFormat): boolean {
  return false;
}

export function parseTimestampDate(isoDate: string): Date | null {
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatChatTimestampTooltip(
  isoDate: string,
  _timestampFormat: TimestampFormat,
  _resolve: MessageResolver = m,
): string {
  return formatClubFullTimestamp(isoDate);
}

export { formatChatTimestampTooltip as formatFullTimestamp };

export function formatShortTimestamp(isoDate: string, _timestampFormat: TimestampFormat): string {
  return formatClubClock(isoDate);
}

export function formatDayAwareTimestamp(
  isoDate: string,
  _timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone?: string,
  _resolve: MessageResolver = m,
): string {
  return formatClubDisplayTime(isoDate, nowMs, "separator", timeZone);
}

/** `timeZone` overrides the viewer's local zone. */
export function formatUpcomingTimestamp(
  isoDate: string,
  _timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone?: string,
  _resolve: MessageResolver = m,
): string {
  return formatClubUpcomingTime(isoDate, nowMs, timeZone);
}

/** `label` is the whole phrase ("5m ago"); `value` and `suffix` split it for styled layouts. */
type RelativeTimeParts = { value: string; suffix: string | null; label: string };
export type RelativeTimeState =
  | { status: "missing" }
  | { status: "invalid" }
  | ({ status: "relative" } & RelativeTimeParts);

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function relativeTimeUnitMs(elapsedMs: number): number {
  if (elapsedMs < HOUR_MS) return MINUTE_MS;
  if (elapsedMs < DAY_MS) return HOUR_MS;
  return DAY_MS;
}

/** Elapsed time floored to formatRelativeTime precision; equal labels yield equal values. */
export function relativeTimeElapsedMs(isoDate: string, nowMs: number = Date.now()): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  return Math.floor(elapsedMs / unitMs) * unitMs;
}

export function msUntilRelativeTimeChange(
  isoDate: string,
  nowMs: number = Date.now(),
): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  const nextChangeMs = date.getTime() + (Math.floor(elapsedMs / unitMs) + 1) * unitMs;
  // Delays above 2^31-1 fire immediately; cap safely and let callers reschedule.
  return Math.min(nextChangeMs - nowMs, DAY_MS);
}

const minutesLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}m", { count, $context: "minutes, abbreviated" }));
const hoursLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}h", { count, $context: "hours, abbreviated" }));
const daysLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}d", { count, $context: "days, abbreviated" }));

function relativeElapsedLabel(elapsedMs: number, resolve: MessageResolver): string {
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return resolve(msg("just now"));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return resolve(msg("{count}m ago", { count: minutes }));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg("{count}h ago", { count: hours }));
  return resolve(msg("{count}d ago", { count: Math.floor(hours / 24) }));
}

export function formatRelativeElapsed(
  elapsedMs: number,
  resolve: MessageResolver = m,
): RelativeTimeParts {
  const label = relativeElapsedLabel(elapsedMs, resolve);
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return { value: label, suffix: null, label };
  const ago = resolve(msg("ago", { $context: "follows an elapsed time such as 5m" }));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: minutesLabel(minutes, resolve), suffix: ago, label };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hoursLabel(hours, resolve), suffix: ago, label };
  const days = Math.floor(hours / 24);
  return { value: daysLabel(days, resolve), suffix: ago, label };
}

export function formatRelativeTime(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): RelativeTimeParts | null {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? null : formatRelativeElapsed(elapsedMs, resolve);
}

export function formatRelativeTimeLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
) {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : relativeElapsedLabel(elapsedMs, resolve);
}
