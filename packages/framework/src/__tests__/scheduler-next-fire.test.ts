import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { nextFireAfter } from "../scheduler/next-fire.js";

const fireOf = (cron: string, after: Date, taskId = "task"): string => {
  const next = nextFireAfter({ id: taskId, cron }, after);
  return next.ok ? next.value.toISOString() : next.error.kind;
};

// Local time, like the scheduler: a day field is about local days.
const NOON = new Date(2026, 6, 15, 12, 0, 0);
const localDate = (iso: string): number[] => {
  const d = new Date(iso);
  return [d.getMonth() + 1, d.getDate()];
};

/** Run `body` with the process in `zone`, then put the zone back. The zone is the whole process's: await one call before the next. */
const inZone = async <T>(zone: string, body: () => T | Promise<T>): Promise<T> => {
  const before = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = zone;
  try {
    return await body();
  } finally {
    process.env.TZ = before;
  }
};

const arbInstant = fc.date({ min: new Date(2026, 0, 1), max: new Date(2029, 0, 1), noInvalidDate: true });
const arbMinute = fc.integer({ min: 0, max: 59 });
const arbHour = fc.integer({ min: 0, max: 23 });
const arbDayOfMonth = fc.integer({ min: 1, max: 28 });
const arbDayOfWeek = fc.integer({ min: 0, max: 6 });

describe("nextFireAfter", () => {
  it("a day of week that names every day does not make a monthly task daily", () => {
    expect(localDate(fireOf("0 5 1 * */1", NOON))).toEqual([8, 1]);
  });

  it("every spelling of 'any day of the week' means the same as *", async () => {
    await fc.assert(
      fc.property(
        arbMinute, arbHour, arbDayOfMonth, arbInstant,
        fc.constantFrom("*/1", "1-7", "0-7", "0/1", "1/1"),
        (minute, hour, day, after, anyDay) => {
          expect(fireOf(`${minute} ${hour} ${day} * ${anyDay}`, after)).toBe(
            fireOf(`${minute} ${hour} ${day} * *`, after),
          );
        },
      ),
    );
  });

  it("every spelling of 'any day of the month' means the same as *", async () => {
    await fc.assert(
      fc.property(
        arbMinute, arbHour, arbDayOfWeek, arbInstant, fc.constantFrom("*/1", "1-31", "1/1"),
        (minute, hour, day, after, anyDay) => {
          expect(fireOf(`${minute} ${hour} ${anyDay} * ${day}`, after)).toBe(
            fireOf(`${minute} ${hour} * * ${day}`, after),
          );
        },
      ),
    );
  });

  it("counts the days the chosen month has", () => {
    expect(fireOf("0 5 */1 2 4", NOON)).toBe(fireOf("0 5 * 2 4", NOON));
    expect(fireOf("0 5 1-30 4 4", NOON)).toBe(fireOf("0 5 * 4 4", NOON));
    expect(fireOf("0 5 1-30 4,6 4", NOON)).toBe(fireOf("0 5 * 4,6 4", NOON));
    // One chosen month has a day 31 the field does not name: a restriction, so daily.
    expect(localDate(fireOf("0 5 1-30 7,8 1", NOON))).toEqual([7, 16]);
    expect(localDate(fireOf("0 5 1-30 4,7 1", NOON))).toEqual([7, 16]);
  });

  it.each([
    ["the first of each weekday", "0 5 * * *#1", [8, 1]],
    ["the second Friday", "0 5 * * 5#2", [8, 14]],
    ["the last Friday", "0 5 * * 5L", [7, 31]],
    ["the last day of the month", "0 5 L * *", [7, 31]],
    // Day 1 is missing: as many entries as a full field, but not every day.
    ["a day list where L makes up the count", "0 5 2-31,L * 1", [7, 16]],
    ["a weekday list where L makes up the count", "0 5 20 * 0-5,1L,2L", [7, 16]],
  ])("keeps %s", (_name, cron, expected) => {
    expect(localDate(fireOf(cron, NOON))).toEqual(expected);
  });

  it("0-6 is a restriction, as in other crons: with a day of the month it fires daily", () => {
    expect(localDate(fireOf("0 5 1 * 0-6", NOON))).toEqual([7, 16]);
  });

  it("two restricted day fields fire when either matches", () => {
    // 15 July 2026 is a Wednesday; Friday the 17th comes before the 20th.
    expect(localDate(fireOf("0 5 20 * 5", NOON))).toEqual([7, 17]);
    expect(localDate(fireOf("0 5 16 * 5", NOON))).toEqual([7, 16]);
  });

  it("the next fire is always later than the instant it was asked for", async () => {
    await fc.assert(
      fc.property(arbMinute, arbDayOfMonth, arbDayOfWeek, arbInstant, (minute, dom, dow, after) => {
        const next = nextFireAfter({ id: "t", cron: `${minute} * ${dom} * ${dow}` }, after);
        expect(next.ok && next.value.getTime() > after.getTime()).toBe(true);
      }),
    );
  });

  it("the next fire is always later, also where the clock goes back by half an hour", async () => {
    // Lord Howe's clock goes from 02:00 to 01:30 at 15:00 UTC on 4 April 2026.
    const change = Date.UTC(2026, 3, 4, 15);
    const arbNearChange = fc.integer({ min: -48 * 3_600_000, max: 6 * 3_600_000 }).map((ms) => new Date(change + ms));
    await inZone("Australia/Lord_Howe", async () => {
      await fc.assert(
        fc.property(arbMinute, fc.oneof(arbHour.map(String), fc.constant("*")), arbNearChange, (minute, hour, after) => {
          const next = nextFireAfter({ id: "t", cron: `${minute} ${hour} * * *` }, after);
          expect(next.ok && next.value > after).toBe(true);
          // An hourly task waits at most the hour and the half hour given back, a daily one a day and that.
          const longestWait = (hour === "*" ? 1.5 : 24.5) * 3_600_000;
          expect(next.ok ? next.value.getTime() - after.getTime() : Infinity).toBeLessThanOrEqual(
            // A minute that falls in the repeated half hour has already run once.
            longestWait + (hour === "1" ? 24 : 0.5) * 3_600_000,
          );
        }),
        { numRuns: 500 },
      );
    });
  });

  it.each([
    ["hourly, asked at the hour before", "0 * * * *", "2026-04-04T14:00:00.000Z", "2026-04-04T15:30:00.000Z"],
    ["hourly, asked a moment later", "0 * * * *", "2026-04-04T14:00:00.012Z", "2026-04-04T15:30:00.000Z"],
    ["daily, asked the day before", "0 2 * * *", "2026-04-03T15:06:00.000Z", "2026-04-04T15:30:00.000Z"],
    ["yearly, asked months before", "0 2 5 4 *", "2026-01-01T00:00:00.000Z", "2026-04-04T15:30:00.000Z"],
    ["a minute before the change", "50 1 * * *", "2026-04-04T14:00:00.000Z", "2026-04-04T14:50:00.000Z"],
  ])("Lord Howe's half hour: %s", async (_name, cron, after, expected) => {
    expect(await inZone("Australia/Lord_Howe", () => fireOf(cron, new Date(after)))).toBe(expected);
  });

  it("a midnight task runs on the day whose clock skips midnight", async () => {
    // Santiago goes from 24:00 on 5 September 2026 to 01:00.
    expect(await inZone("America/Santiago", () => fireOf("0 0 * * *", new Date("2026-09-05T12:00:00Z")))).toBe(
      "2026-09-06T04:00:00.000Z",
    );
  });

  it("H picks one time per task and keeps it, so processes and re-arms agree", () => {
    const times = (id: string) => new Set(Array.from({ length: 20 }, () => fireOf("H H * * *", NOON, id)));
    expect(times("a").size).toBe(1);
    const spread = new Set(["a", "b", "c", "d", "e", "f"].flatMap((id) => [...times(id)]));
    expect(spread.size).toBeGreaterThan(1);
  });

  it.each([
    ["not a cron", "a b c d e"],
    ["a minute out of range", "60 * * * *"],
    ["a repeated value", "0 0 1,1 * *"],
    ["overlapping ranges", "0 0 * * 1-5,3"],
    ["Sunday as both 0 and 7", "0 0 * * 0,7"],
    ["blank", "   "],
    ["a date that never comes", "0 0 31 2 *"],
    ["a date that no chosen month has", "0 0 31 4,6 *"],
  ])("refuses %s as a value, not a throw", (_name, cron) => {
    const next = nextFireAfter({ id: "t", cron }, NOON);
    expect(next.ok ? next.value : next.error.kind).toBe("no-next-fire");
  });
});
