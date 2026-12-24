import { describe, expect, it } from "bun:test";
import fc from "fast-check";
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

const arbInstant = fc.date({ min: new Date(2026, 0, 1), max: new Date(2029, 0, 1), noInvalidDate: true });
const arbMinute = fc.integer({ min: 0, max: 59 });
const arbHour = fc.integer({ min: 0, max: 23 });
const arbDayOfMonth = fc.integer({ min: 1, max: 28 });
const arbDayOfWeek = fc.integer({ min: 0, max: 6 });

describe("nextFireAfter", () => {
  it("a day of week that names every day does not make a monthly task daily", () => {
    expect(localDate(fireOf("0 5 1 * */1", NOON))).toEqual([8, 1]);
  });

  it("every spelling of 'any day of the week' means the same as *", () => {
    fc.assert(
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

  it("every spelling of 'any day of the month' means the same as *", () => {
    fc.assert(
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
    // Two months: day 31 is missing, so this is a restriction and fires daily.
    expect(localDate(fireOf("0 5 1-30 7,8 4", NOON))).toEqual([7, 16]);
    expect(localDate(fireOf("0 5 1-30 7,8 1", NOON))).toEqual([7, 16]);
  });

  it("0-6 is a restriction, as in other crons: with a day of the month it fires daily", () => {
    expect(localDate(fireOf("0 5 1 * 0-6", NOON))).toEqual([7, 16]);
  });

  it("two restricted day fields fire when either matches", () => {
    // 15 July 2026 is a Wednesday; Friday the 17th comes before the 20th.
    expect(localDate(fireOf("0 5 20 * 5", NOON))).toEqual([7, 17]);
    expect(localDate(fireOf("0 5 16 * 5", NOON))).toEqual([7, 16]);
  });

  it("the next fire is always later than the instant it was asked for", () => {
    fc.assert(
      fc.property(arbMinute, arbDayOfMonth, arbDayOfWeek, arbInstant, (minute, dom, dow, after) => {
        const next = nextFireAfter({ id: "t", cron: `${minute} * ${dom} * ${dow}` }, after);
        expect(next.ok && next.value.getTime() > after.getTime()).toBe(true);
      }),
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
    ["blank", "   "],
    ["a date that never comes", "0 0 31 2 *"],
  ])("refuses %s as a value, not a throw", (_name, cron) => {
    const next = nextFireAfter({ id: "t", cron }, NOON);
    expect(next.ok ? next.value : next.error.kind).toBe("no-next-fire");
  });
});
