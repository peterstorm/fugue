import type { Observer } from "./observer.js";
import type { ObserverEvent } from "../types/events.js";
import { fwLogger } from "../logger.js";
import { safeErrorMessage, safeErrorStack } from "../types/safe-error.js";

/**
 * When `OBSERVER_STRICT=1` is set, dispatchEvent rethrows any synchronous observer
 * failure instead of absorbing it, so tests surface observer bugs. Read per call
 * so a test can toggle it around a single pin.
 */
const isStrictMode = (): boolean =>
  typeof process !== "undefined" && process.env?.OBSERVER_STRICT === "1";

/** Never throws: observer isolation must survive a broken logger. */
const logObserverFailureWithoutThrowing = (
  message: string,
  error: unknown,
): void => {
  const diagnostic = safeErrorStack(error) ?? safeErrorMessage(error);
  try {
    fwLogger().error(message, diagnostic);
  } catch {
    // Observer failures remain isolated even when the diagnostic transport fails.
  }
};

export type DispatchAttempt =
  | { readonly kind: "delivered" }
  | { readonly kind: "failed"; readonly error: unknown };

/**
 * Invoke a synchronous Observer and expose a synchronous throw as data. An async
 * rejection cannot be returned from this synchronous interface, so it is logged.
 */
export function attemptDispatchEvent(observer: Observer, event: ObserverEvent): DispatchAttempt {
  try {
    const result: unknown = observer.observe(event);
    // observe() may return a thenable despite its void signature; catch its rejection
    // so it cannot crash the process as an unhandled rejection.
    if (result !== null && result !== undefined && typeof (result as { catch?: unknown }).catch === "function") {
      (result as Promise<void>).catch((error: unknown) => {
        logObserverFailureWithoutThrowing(
          `[observer] async observe() rejected for ${event.type} — Observer.observe must be synchronous:`,
          error,
        );
      });
    }
    return { kind: "delivered" };
  } catch (error) {
    return { kind: "failed", error };
  }
}

/** Error-isolating dispatch: production observers must not stop a run. */
export function dispatchEvent(observer: Observer, event: ObserverEvent): void {
  const attempt = attemptDispatchEvent(observer, event);
  if (attempt.kind === "delivered") return;
  logObserverFailureWithoutThrowing(
    `[observer] dispatchEvent failed for ${event.type}:`,
    attempt.error,
  );
  if (isStrictMode()) throw attempt.error;
}
