// When a cron expression fires next. Pure: the clock's reading is an argument.

import {
  CronDayOfMonth,
  CronDayOfWeek,
  CronExpression,
  CronExpressionParser,
  CronFieldCollection,
  CronMonth,
} from "cron-parser";
import { err, ok, type Result } from "../types/result.js";
import type { TaskConfig } from "./types.js";

/** An expression cron-parser refuses, or one that names a date that never comes. */
export type NextFireError = { readonly kind: "no-next-fire"; readonly cause: unknown };

/** 0 to 7: cron writes Sunday as either end. */
const EVERY_WEEKDAY = 8;
const LONGEST_MONTH = 31;

/** How many days a field must name to name them all: cron-parser drops days a single month lacks. */
const daysNameable = (month: CronMonth): number => {
  const [only, ...others] = month.values;
  return only === undefined || others.length > 0 ? LONGEST_MONTH : (CronMonth.daysInMonth[only - 1] ?? LONGEST_MONTH);
};

/**
 * Cron fires on either day field when both are restricted. cron-parser 5 counts
 * any spelling but `*` as restricted, so `0 5 1 * 1-7` would fire daily. A day
 * field that names every value is read as `*`, as cron-parser 4 did. `0-6` does
 * not name 7, so it stays a restriction (ADR-0125).
 */
const withEveryDayAsWildcard = (fields: CronFieldCollection): CronFieldCollection => {
  const { month, dayOfMonth, dayOfWeek } = fields;
  return CronFieldCollection.from(fields, {
    ...(dayOfMonth.values.length === daysNameable(month)
      ? { dayOfMonth: new CronDayOfMonth([...dayOfMonth.values], { wildcard: true }) }
      : {}),
    ...(dayOfWeek.values.length === EVERY_WEEKDAY
      ? { dayOfWeek: new CronDayOfWeek([...dayOfWeek.values], { wildcard: true }) }
      : {}),
  });
};

/** The task's first fire after `after`, in the process's time zone. */
export const nextFireAfter = (
  task: Pick<TaskConfig, "id" | "cron">,
  after: Date,
): Result<Date, NextFireError> => {
  // `H` is a random time unless seeded; the id gives every process the same one.
  const options = { currentDate: after, hashSeed: task.id };
  try {
    const { fields } = CronExpressionParser.parse(task.cron, options);
    return ok(new CronExpression(withEveryDayAsWildcard(fields), options).next().toDate());
  } catch (cause) {
    return err({ kind: "no-next-fire", cause });
  }
};
