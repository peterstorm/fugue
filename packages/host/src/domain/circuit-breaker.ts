/**
 * Pure circuit breaker state machine — closed/open/half-open. Time is injected as `now`.
 *
 * FR-090: Host MUST track failure count per DAG within a sliding time window
 * FR-091: Host MUST auto-disable a DAG when failures exceed threshold (default: >5 in 1 minute)
 * FR-092: Disabled DAGs MUST be re-enabled automatically when a new version is synced from git
 */

import { match } from "ts-pattern";

type OpenReason =
  | { readonly kind: "threshold-exceeded"; readonly threshold: number; readonly windowMs: number }
  | { readonly kind: "half-open-test-failed" };

export type CircuitState =
  | { readonly state: "closed"; readonly failureCount: number; readonly windowStart: number }
  | { readonly state: "open"; readonly openedAt: number; readonly reason: OpenReason }
  | { readonly state: "half-open"; readonly testRequestAllowed: boolean };

export const DEFAULTS = {
  /** Maximum failures allowed before the next failure opens the circuit. */
  threshold: 5,
  windowMs: 60_000,
  /** Cooldown before attempting the half-open transition. */
  cooldownMs: 30_000,
} as const;

export const initCircuit = (now: number = 0): CircuitState => ({
  state: "closed",
  failureCount: 0,
  windowStart: now,
});

/** closed/half-open → closed with a fresh window; open stays open. */
export const recordSuccess = (s: CircuitState, now: number): CircuitState =>
  match(s)
    .with(
      { state: "closed" },
      { state: "half-open" },
      () => ({ state: "closed" as const, failureCount: 0, windowStart: now }),
    )
    .with({ state: "open" }, (current) => current)
    .exhaustive();

/** closed → count within the window, opening past `threshold`; half-open → open; open stays open. */
export const recordFailure = (
  s: CircuitState,
  now: number,
  threshold: number = DEFAULTS.threshold,
  windowMs: number = DEFAULTS.windowMs,
): CircuitState =>
  match(s)
    .with({ state: "closed" }, (current) => {
      const windowExpired = now - current.windowStart > windowMs;
      // Clamp: bad external state must not propagate a negative count.
      const baseCount = Math.max(0, current.failureCount);
      const effectiveCount = windowExpired ? 1 : baseCount + 1;
      const effectiveWindowStart = windowExpired ? now : current.windowStart;

      // threshold=5 means the 6th failure opens.
      if (effectiveCount > threshold) {
        return {
          state: "open" as const,
          openedAt: now,
          reason: { kind: "threshold-exceeded" as const, threshold, windowMs },
        };
      }

      return {
        state: "closed" as const,
        failureCount: effectiveCount,
        windowStart: effectiveWindowStart,
      };
    })
    .with({ state: "half-open" }, () => ({
      state: "open" as const,
      openedAt: now,
      reason: { kind: "half-open-test-failed" as const },
    }))
    .with({ state: "open" }, (current) => current)
    .exhaustive();

/** open + cooldown elapsed → half-open with one test request; otherwise unchanged. */
export const attemptReset = (
  s: CircuitState,
  now: number,
  cooldownMs: number = DEFAULTS.cooldownMs,
): CircuitState =>
  match(s)
    .with({ state: "open" }, (current) =>
      now - current.openedAt >= cooldownMs
        ? { state: "half-open" as const, testRequestAllowed: true }
        : current,
    )
    .with(
      { state: "closed" },
      { state: "half-open" },
      (current) => current,
    )
    .exhaustive();

/** Reset to closed when a new git version is synced (FR-092). */
export const forceReset = (now: number = 0): CircuitState => initCircuit(now);

export const isAllowed = (s: CircuitState): boolean =>
  match(s)
    .with({ state: "closed" }, () => true)
    .with({ state: "open" }, () => false)
    .with({ state: "half-open" }, (current) => current.testRequestAllowed)
    .exhaustive();

/** Consume the half-open test request; nothing else passes until it succeeds or fails. */
export const consumeTestRequest = (s: CircuitState): CircuitState => {
  if (s.state === "half-open" && s.testRequestAllowed) {
    return { state: "half-open", testRequestAllowed: false };
  }
  return s;
};
