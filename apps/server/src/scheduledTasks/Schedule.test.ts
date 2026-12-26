import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it.each([
    // Friday 23:30. Saturday has no 23:30, but its 09:00 still exists.
    ["America/Nuuk", "2026-03-28T01:30:00Z", 6, "09:00", "2026-03-28T11:00:00.000Z"],
    // Saturday 23:30 itself shifts to Sunday 00:30. It still belongs to Saturday.
    ["America/Nuuk", "2026-03-29T01:05:00Z", 6, "23:30", "2026-03-29T01:30:00.000Z"],
    // The second 01:30 on the same Sunday does not count as a new run.
    ["America/New_York", "2026-11-01T06:00:00Z", 0, "01:30", "2026-11-08T06:30:00.000Z"],
  ] as const)(
    "keeps the scheduled weekday in %s from %s",
    (timeZone, from, day, timeOfDay, expected) => {
      const next = nextScheduledRunAt(
        { type: "fixed_time", timeOfDay, weekdays: [day] },
        DateTime.makeZonedUnsafe(from, { timeZone }),
      );
      expect(next && DateTime.formatIso(next)).toBe(expected);
    },
  );

  it("skips missed interval slots and retains an edited future slot", () => {
    const schedule = { type: "interval", everyMs: 60_000 } as const;
    const due = DateTime.makeUnsafe("2026-07-01T09:01:00.000Z");
    expect(nextScheduledRunAt(schedule, DateTime.makeUnsafe("2026-07-01T09:04:50Z"), due)).toEqual(
      DateTime.makeUnsafe("2026-07-01T09:05:00Z"),
    );
    expect(nextScheduledRunAt(schedule, DateTime.makeUnsafe("2026-07-01T09:00:58Z"), due)).toEqual(
      due,
    );
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });
});
