// @effect-diagnostics globalDate:off -- Display times are calendar-relative wall-clock labels formatted in the viewer's local zone or explicit IANA zone.
import { msg } from "gt-i18n";

import { clubDisplayLanguage } from "./clubDisplayLanguage.ts";

export type ClubDisplayTimeStyle = "stamp" | "separator" | "day" | "clock" | "date";
export type ClubDateInput = string | number | Date | null | undefined;

const CLUB_CHAT_TIME_CLUSTER_MS = 5 * 60 * 1000;
const CLUB_WEEKDAYS = [
  "星期日",
  "星期一",
  "星期二",
  "星期三",
  "星期四",
  "星期五",
  "星期六",
] as const;
// Other UI languages: `msg()` text resolved when formatting, so a language switch applies.
const WEEKDAY_MESSAGES = [
  msg("Sunday", { $context: "weekday in a Club timestamp" }),
  msg("Monday", { $context: "weekday in a Club timestamp" }),
  msg("Tuesday", { $context: "weekday in a Club timestamp" }),
  msg("Wednesday", { $context: "weekday in a Club timestamp" }),
  msg("Thursday", { $context: "weekday in a Club timestamp" }),
  msg("Friday", { $context: "weekday in a Club timestamp" }),
  msg("Saturday", { $context: "weekday in a Club timestamp" }),
] as const;

interface ClubDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayIndex: number;
  readonly weekdayIndex: number;
  readonly hour: number;
  readonly minute: number;
}

const zonedPartsCache = new Map<string, Intl.DateTimeFormat>();

function getZonedPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = zonedPartsCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    zonedPartsCache.set(timeZone, formatter);
  }
  return formatter;
}

function parseClubDate(value: ClubDateInput): Date | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

function clubDateParts(date: Date, timeZone?: string): ClubDateParts {
  if (!timeZone) {
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const day = date.getDate();
    return {
      year,
      month,
      day,
      dayIndex: Math.round(Date.UTC(year, month - 1, day) / 86_400_000),
      weekdayIndex: date.getDay(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    };
  }
  const parts = getZonedPartsFormatter(timeZone).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const year = part("year");
  const month = part("month");
  const day = part("day");
  const utcDay = new Date(Date.UTC(year, month - 1, day));
  return {
    year,
    month,
    day,
    dayIndex: Math.round(utcDay.getTime() / 86_400_000),
    weekdayIndex: utcDay.getUTCDay(),
    hour: part("hour") % 24,
    minute: part("minute"),
  };
}

function clubCalendarDate(parts: ClubDateParts, nowParts: ClubDateParts): string {
  const { chinese, resolve } = clubDisplayLanguage();
  if (!chinese) {
    const month = String(parts.month);
    const day = String(parts.day);
    return parts.year === nowParts.year
      ? resolve(msg("{month}/{day}", { month, day }))
      : resolve(msg("{month}/{day}/{year}", { month, day, year: String(parts.year) }));
  }
  const monthDay = `${parts.month}月${parts.day}日`;
  return parts.year === nowParts.year ? monthDay : `${parts.year}年${monthDay}`;
}

function clubRelativeDay(
  parts: ClubDateParts,
  nowParts: ClubDateParts,
  withToday: boolean,
): string {
  const { chinese, resolve } = clubDisplayLanguage();
  const diff = nowParts.dayIndex - parts.dayIndex;
  if (diff <= 0) return withToday ? (chinese ? "今天" : resolve(msg("Today"))) : "";
  if (diff === 1) return chinese ? "昨天" : resolve(msg("Yesterday"));
  if (diff <= 6) {
    if (chinese) return CLUB_WEEKDAYS[parts.weekdayIndex] ?? "";
    const weekday = WEEKDAY_MESSAGES[parts.weekdayIndex];
    return weekday === undefined ? "" : resolve(weekday);
  }
  return clubCalendarDate(parts, nowParts);
}

/** 原 Club 24 小时制补零时钟（对齐 web/src/displayTime.ts 的 displayClock）：09:05。 */
export function formatClubClock(value: ClubDateInput, timeZone?: string): string {
  const date = parseClubDate(value);
  if (!date) return "";
  const parts = clubDateParts(date, timeZone);
  return `${padTwo(parts.hour)}:${padTwo(parts.minute)}`;
}

/**
 * 原 Club 统一中文时间口径（对齐 web/src/displayTime.ts、DisplayFormat.swift 与 display-format.json）：
 * 24 小时制补零时钟，同日写时钟，昨天，2–6 天前写星期，更早写月日，跨年才带年份。
 * 非中文界面改用 `clubDisplayLanguage()` 的语言输出同样口径的文案。
 */
export function formatClubDisplayTime(
  value: ClubDateInput,
  nowMs: number = Date.now(),
  style: ClubDisplayTimeStyle = "separator",
  timeZone?: string,
): string {
  const date = parseClubDate(value);
  if (!date) return "";
  const parts = clubDateParts(date, timeZone);
  const clock = `${padTwo(parts.hour)}:${padTwo(parts.minute)}`;
  if (style === "clock") return clock;
  const nowParts = clubDateParts(new Date(nowMs), timeZone);
  if (style === "date") return clubCalendarDate(parts, nowParts);
  if (style === "day") return clubRelativeDay(parts, nowParts, true);
  if (nowParts.dayIndex - parts.dayIndex <= 0) return clock;
  const day = clubRelativeDay(parts, nowParts, false);
  return style === "separator" ? `${day} ${clock}` : day;
}

/** 未来时刻（配额恢复/定时预告等）：同日写 24 小时时钟，明天写「明天 HH:mm」，更远写日期加时钟，已过回落 separator。 */
export function formatClubUpcomingTime(
  value: ClubDateInput,
  nowMs: number = Date.now(),
  timeZone?: string,
): string {
  const date = parseClubDate(value);
  if (!date) return "";
  const parts = clubDateParts(date, timeZone);
  const nowParts = clubDateParts(new Date(nowMs), timeZone);
  const dayDiff = parts.dayIndex - nowParts.dayIndex;
  if (dayDiff < 0) return formatClubDisplayTime(date, nowMs, "separator", timeZone);
  const clock = `${padTwo(parts.hour)}:${padTwo(parts.minute)}`;
  if (dayDiff === 0) return clock;
  if (dayDiff === 1) {
    const { chinese, resolve } = clubDisplayLanguage();
    return chinese ? `明天 ${clock}` : resolve(msg("Tomorrow {clock}", { clock }));
  }
  return `${clubCalendarDate(parts, nowParts)} ${clock}`;
}

/** 完整中文 24 小时制日期时间（用于 Tooltip 等需要精确年月日的悬停提示）。 */
export function formatClubFullTimestamp(value: ClubDateInput, timeZone?: string): string {
  const date = parseClubDate(value);
  if (!date) return "";
  const parts = clubDateParts(date, timeZone);
  const clock = `${padTwo(parts.hour)}:${padTwo(parts.minute)}`;
  const { chinese, resolve } = clubDisplayLanguage();
  if (!chinese) {
    return resolve(
      msg("{month}/{day}/{year} {clock}", {
        month: String(parts.month),
        day: String(parts.day),
        year: String(parts.year),
        clock,
      }),
    );
  }
  return `${parts.year}年${parts.month}月${parts.day}日 ${clock}`;
}

/** 原 Club 聊天流 5 分钟时间聚类规则（对齐 web/src/chatTime.ts）：首条、跨本地自然日或间隔满 5 分钟。 */
export function startsClubTimeCluster(currentMs: number, previousMs: number | undefined): boolean {
  if (previousMs === undefined || currentMs - previousMs >= CLUB_CHAT_TIME_CLUSTER_MS) return true;
  const current = new Date(currentMs);
  const previous = new Date(previousMs);
  return (
    current.getFullYear() !== previous.getFullYear() ||
    current.getMonth() !== previous.getMonth() ||
    current.getDate() !== previous.getDate()
  );
}

/** 原 Club 时长口径（对齐 web/src/displayTime.ts）：45 秒、6 分钟、1 小时 50 分、2 小时、1 天 3 小时。 */
export function formatClubDuration(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const { chinese, resolve } = clubDisplayLanguage();
  if (!chinese) return localizedClubDuration(whole, resolve);
  if (whole < 60) return `${whole} 秒`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return minutes % 60 === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes % 60} 分`;
  }
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} 天` : `${days} 天 ${hours % 24} 小时`;
}

function localizedClubDuration(
  whole: number,
  resolve: ReturnType<typeof clubDisplayLanguage>["resolve"],
): string {
  if (whole < 60) return resolve(msg("{count} sec", { count: String(whole) }));
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return resolve(msg("{count} min", { count: String(minutes) }));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return minutes % 60 === 0
      ? resolve(msg("{count} hr", { count: String(hours) }))
      : resolve(
          msg("{hours} hr {minutes} min", {
            hours: String(hours),
            minutes: String(minutes % 60),
          }),
        );
  }
  const days = Math.floor(hours / 24);
  return hours % 24 === 0
    ? resolve(msg("{count} d", { count: String(days) }))
    : resolve(msg("{days} d {hours} hr", { days: String(days), hours: String(hours % 24) }));
}

export function formatClubDurationMs(elapsedMs: number): string {
  return formatClubDuration(elapsedMs / 1000);
}
