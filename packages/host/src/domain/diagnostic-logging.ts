/**
 * The host's "emit a diagnostic without letting a broken logger replace the
 * modeled outcome" rule, as a pure function.
 *
 * A diagnostic is subordinate: a logger that throws must not strand the
 * caller's authoritative outcome (e.g. mid-shutdown, leaving a Redis connection
 * or listener behind). One last guarded attempt goes to `writeFallback`, a
 * channel independent of the logger, passed in so this module does no I/O;
 * `src/diagnostic-logging.ts` binds it to stderr.
 */

import { safeErrorMessage } from "@fuguejs/framework";

/** Every method is optional: call sites disagree about which they provide. */
export type DiagnosticLogger = {
  readonly info?: (msg: string, data?: Record<string, unknown>) => void;
  readonly warn?: (msg: string, data?: Record<string, unknown>) => void;
  readonly error?: (msg: string, data?: Record<string, unknown>) => void;
};

type DiagnosticFallback = (diagnostic: string) => unknown;

/** Render diagnostic data to a flat string, tolerating a hostile value. */
const renderDiagnosticData = (data: Record<string, unknown>): string => {
  try {
    return Object.entries(data)
      .map(([key, value]) => `${key}=${safeErrorMessage(value)}`)
      .join(" ");
  } catch {
    return safeErrorMessage(data);
  }
};

/** Log, and if the logger throws, say so on `writeFallback`. */
export const logWithoutThrowingTo = (
  logger: DiagnosticLogger | undefined,
  level: "info" | "warn" | "error",
  message: string,
  data: Record<string, unknown>,
  writeFallback: DiagnosticFallback,
): void => {
  try {
    logger?.[level]?.(message, data);
  } catch (loggerError) {
    try {
      writeFallback(
        `[host diagnostic fallback] ${level} ${message}; ${renderDiagnosticData(data)}; ` +
          `loggerError=${safeErrorMessage(loggerError)}\n`,
      );
    } catch {
      // The modeled outcome remains authoritative when every channel fails.
    }
  }
};
