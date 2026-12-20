// retryAsync — generic async retry with linear backoff.

import { fwLogger } from "../logger.js";

/** Retry control flow must not depend on the diagnostic sink. */
const reportAttemptFailure = (message: string, error: unknown): void => {
  try {
    fwLogger().error(message, error);
  } catch {
    // The operation failure remains authoritative and retry continues.
  }
};

interface RetryOpts {
  /** Maximum number of attempts (including the first). */
  readonly maxAttempts: number;
  /** Base delay in ms — multiplied by (attempt index) for linear backoff. */
  readonly baseDelayMs: number;
  /** Label for log messages. */
  readonly label: string;
}

/**
 * Retry with delay `baseDelayMs * (i + 1)` after attempt `i`. On exhaustion the
 * last error is thrown, wrapped in an `Error` if it is not one.
 */
export const retryAsync = async <T>(
  fn: () => Promise<T>,
  opts: RetryOpts,
): Promise<T> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      reportAttemptFailure(
        `[${opts.label}] attempt ${attempt + 1}/${opts.maxAttempts} failed:`,
        e,
      );
      if (attempt < opts.maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, opts.baseDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`[${opts.label}] exhausted ${opts.maxAttempts} attempts: ${String(lastError)}`);
};
