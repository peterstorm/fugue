// When a cron expression fires next. Pure: the clock's reading is an argument.

import {
  CronDayOfMonth,
  CronDayOfWeek,
  CronExpression,
  CronExpressionParser,
  type CronField,
  CronFieldCollection,
  CronMonth,
} from "cron-parser";
import { err, ok, type Result } from "../types/result.js";
import type { TaskConfig } from "./types.js";

/** An expression cron-parser refuses, or one that names a date that never comes. */
export type NextFireError = { readonly kind: "no-next-fire"; readonly cause: unknown };

const SUNDAY_TO_SUNDAY = 7; // cron writes Sunday as 0 and as 7
const LONGEST_MONTH = 31;

const namesEvery = (field: CronField, first: number, last: number): boolean => {
  const named = new Set<number | string>(field.values);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i).every((day) => named.has(day));
};

/**
 * Cron fires on either day field when both are restricted. cron-parser 5 counts
 * any spelling but `*` as restricted, so `0 5 1 * 1-7` would fire daily. A day
 * field that names every day of the chosen months is read as `*`, as cron-parser
 * 4 did. `0-6` does not name 7, so it stays a restriction (ADR-0125).
 */
const withEveryDayAsWildcard = (fields: CronFieldCollection): CronFieldCollection => {
  const { month, dayOfMonth, dayOfWeek } = fields;
  const longest = Math.max(...month.values.map((m) => CronMonth.daysInMonth[m - 1] ?? LONGEST_MONTH));
  return CronFieldCollection.from(fields, {
    ...(namesEvery(dayOfMonth, 1, longest)
      ? { dayOfMonth: new CronDayOfMonth([...dayOfMonth.values], { wildcard: true }) }
      : {}),
    // `*#1` names every weekday but only the first of each: a restriction.
    ...(dayOfWeek.nthDay === 0 && namesEvery(dayOfWeek, 0, SUNDAY_TO_SUNDAY)
      ? { dayOfWeek: new CronDayOfWeek([...dayOfWeek.values], { wildcard: true }) }
      : {}),
  });
};

const DAY_MS = 86_400_000;
const DAYS_AHEAD = 366;

/**
 * When, within a year, the process's clock next goes back by part of an hour
 * (Australia/Lord_Howe, 30 minutes). cron-parser 5 cannot step past that change:
 * it gives up, or answers with a time already gone.
 */
const nextPartHourRepeat = (after: Date): Date | undefined => {
  const offsetAt = (ms: number): number => new Date(ms).getTimezoneOffset();
  for (let day = 0; day < DAYS_AHEAD; day += 1) {
    let before = after.getTime() + day * DAY_MS;
    let past = before + DAY_MS;
    const minutesBack = offsetAt(past) - offsetAt(before);
    if (minutesBack <= 0 || minutesBack % 60 === 0) continue;
    const newOffset = offsetAt(past);
    while (past - before > 1) {
      const middle = Math.floor((before + past) / 2);
      if (offsetAt(middle) === newOffset) past = middle;
      else before = middle;
    }
    return new Date(past);
  }
  return undefined;
};

const search = (task: Pick<TaskConfig, "id" | "cron">, after: Date): Result<Date, NextFireError> => {
  // `H` is a random time unless seeded; the id gives every process the same one.
  const options = { currentDate: after, hashSeed: task.id };
  try {
    const { fields } = CronExpressionParser.parse(task.cron, options);
    const next = new CronExpression(withEveryDayAsWildcard(fields), options).next().toDate();
    return next > after
      ? ok(next)
      : err({ kind: "no-next-fire", cause: new Error(`cron-parser answered ${next.toISOString()}, which is not later`) });
  } catch (cause) {
    return err({ kind: "no-next-fire", cause });
  }
};

/** The task's first fire, always later than `after`, in the process's time zone. */
export const nextFireAfter = (
  task: Pick<TaskConfig, "id" | "cron">,
  after: Date,
): Result<Date, NextFireError> => {
  const found = search(task, after);
  if (found.ok) return found;
  // Nothing matched before the change, or the search would not have reached it.
  const repeat = nextPartHourRepeat(after);
  return repeat === undefined ? found : search(task, repeat);
};
