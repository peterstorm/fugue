// The closed factory-options grammar shared by `createFileJournal` and
// `createFileFreshnessIndex`: a plain object with an optional `now` function
// plus any test-only keys the caller declares. Pass the raw options object,
// never a copy (its prototype is checked). Throws plain `Error`s that each
// factory wraps. `parseFileCheckpointerClock` (`checkpointer.ts`) is a
// stricter descriptor-isolated variant.

import { findUnsupportedKey } from "./layout.js";
import { safeDiagnosticRender } from "../types/safe-error.js";

export const parseFileFactoryClock = (
  opts: unknown,
  extraOptionKeys: readonly string[] = [],
): (() => number) => {
  if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
    throw new Error(`options must be a plain object, got ${safeDiagnosticRender(opts)}`);
  }
  const prototype = Object.getPrototypeOf(opts);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("options must be a plain object");
  }
  const keys = Reflect.ownKeys(opts);
  const supportedOptionKeys = ["now", ...extraOptionKeys];
  const unsupported = findUnsupportedKey(keys, supportedOptionKeys);
  if (unsupported !== undefined) {
    throw new Error(
      `unsupported option ${safeDiagnosticRender(unsupported)}; supported options are ${supportedOptionKeys.join(" / ")}`,
    );
  }
  const configuredNow = keys.includes("now")
    ? (opts as Record<string, unknown>).now
    : undefined;
  if (configuredNow !== undefined && typeof configuredNow !== "function") {
    throw new Error(`options.now must be a function, got ${safeDiagnosticRender(configuredNow)}`);
  }
  if (configuredNow === undefined) return Date.now;
  // FR-040: being callable proves nothing about the return value. Check every
  // call, so a drifting clock fails closed instead of poisoning a record.
  const supplied = configuredNow as () => unknown;
  return (): number => {
    const value = supplied();
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(
        `options.now must return a finite number, got ${safeDiagnosticRender(value)}`,
      );
    }
    return value;
  };
};
