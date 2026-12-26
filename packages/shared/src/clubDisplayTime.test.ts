// @effect-diagnostics globalDate:off -- Verifies local wall-clock calendar day clustering via Date.
import { describe, expect, it } from "vite-plus/test";

import {
  formatClubClock,
  formatClubDisplayTime,
  formatClubDuration,
  formatClubDurationMs,
  formatClubFullTimestamp,
  formatClubUpcomingTime,
  startsClubTimeCluster,
} from "./clubDisplayTime.ts";

describe("原 Club 统一时间与时长口径（边界用例）", () => {
  const tz = "Asia/Shanghai";

  it.each([
    ["2026-03-18T04:00:00.000Z", "2026-03-17T16:05:00.000Z", "00:05", "00:05", "00:05", "今天"],
    ["2026-03-18T04:00:00.000Z", "2026-03-17T15:59:00.000Z", "23:59", "昨天", "昨天 23:59", "昨天"],
    [
      "2026-03-18T04:00:00.000Z",
      "2026-03-16T05:05:00.000Z",
      "13:05",
      "星期一",
      "星期一 13:05",
      "星期一",
    ],
    [
      "2026-03-18T04:00:00.000Z",
      "2026-03-11T01:00:00.000Z",
      "09:00",
      "3月11日",
      "3月11日 09:00",
      "3月11日",
    ],
    ["2026-01-01T01:00:00.000Z", "2025-12-31T13:00:00.000Z", "21:00", "昨天", "昨天 21:00", "昨天"],
    [
      "2026-01-01T01:00:00.000Z",
      "2025-12-20T00:00:00.000Z",
      "08:00",
      "2025年12月20日",
      "2025年12月20日 08:00",
      "2025年12月20日",
    ],
  ])(
    "now=%s date=%s -> clock=%s stamp=%s separator=%s day=%s",
    (nowIso, dateIso, clock, stamp, separator, day) => {
      const nowMs = Date.parse(nowIso);
      expect(formatClubClock(dateIso, tz)).toBe(clock);
      expect(formatClubDisplayTime(dateIso, nowMs, "clock", tz)).toBe(clock);
      expect(formatClubDisplayTime(dateIso, nowMs, "stamp", tz)).toBe(stamp);
      expect(formatClubDisplayTime(dateIso, nowMs, "separator", tz)).toBe(separator);
      expect(formatClubDisplayTime(dateIso, nowMs, "day", tz)).toBe(day);
    },
  );

  it("完整时间戳输出中文 24 小时制年月日与时钟", () => {
    expect(formatClubFullTimestamp("2026-03-17T15:59:00.000Z", tz)).toBe("2026年3月17日 23:59");
  });

  it("未来时刻（配额恢复）按 24 小时制区分同日、明天、同年日期与过去回落", () => {
    const nowMs = Date.parse("2026-07-01T23:00:00.000Z");
    const zone = "America/New_York";
    expect(formatClubUpcomingTime("2026-07-02T00:30:00.000Z", nowMs, zone)).toBe("20:30");
    expect(formatClubUpcomingTime("2026-07-02T05:30:00.000Z", nowMs, zone)).toBe("明天 01:30");
    expect(formatClubUpcomingTime("2026-07-05T15:30:00.000Z", nowMs, zone)).toBe("7月5日 11:30");
    expect(formatClubUpcomingTime("2026-07-01T03:30:00.000Z", nowMs, zone)).toBe("昨天 23:30");
  });

  it.each([
    [-5, "0 秒"],
    [59, "59 秒"],
    [60, "1 分钟"],
    [3599, "59 分钟"],
    [3600, "1 小时"],
    [3660, "1 小时 1 分"],
    [86400, "1 天"],
    [90000, "1 天 1 小时"],
  ])("时长 %s 秒 -> %s", (seconds, expected) => {
    expect(formatClubDuration(seconds)).toBe(expected);
    expect(formatClubDurationMs(seconds * 1000)).toBe(expected);
  });

  it("聊天流按 5 分钟间隔与跨本地自然日聚类时间分隔条", () => {
    const t0 = new Date(2026, 10, 22, 23, 58, 0).getTime();
    const t1 = new Date(2026, 10, 22, 23, 59, 30).getTime();
    const t2 = new Date(2026, 10, 23, 0, 0, 30).getTime();
    const t3 = new Date(2026, 10, 23, 0, 5, 29).getTime();
    const t4 = new Date(2026, 10, 23, 0, 5, 30).getTime();

    expect(startsClubTimeCluster(t0, undefined)).toBe(true);
    expect(startsClubTimeCluster(t1, t0)).toBe(false);
    expect(startsClubTimeCluster(t2, t1)).toBe(true);
    expect(startsClubTimeCluster(t3, t2)).toBe(false);
    expect(startsClubTimeCluster(t4, t2)).toBe(true);
  });
});
