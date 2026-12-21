/**
 * Periodic Redis PING driving the `degraded:redis-disconnected` state after
 * startup's one-time check (FR-006). One PING in flight at a time; the timer is
 * unref'd.
 *
 * @satisfies NFR-012 — Redis loss degrades, it does not crash; recovers automatically.
 */

import { safeErrorMessage } from "@fuguejs/framework";
import type { RedisConnectivityPort, LogPort } from "../ports.js";

/** Fired on every tick, not only on edges, so they must be idempotent. */
interface RedisProbeCallbacks {
  readonly onAlive: () => void;
  readonly onDead: () => void;
}

export interface RedisProbeHandle {
  readonly stop: () => void;
}

/** Probe diagnostics are secondary and must never alter connectivity state. */
const warnWithoutThrowing = (
  logger: LogPort,
  message: string,
  data: Record<string, unknown>,
): void => {
  try {
    logger.warn(message, data);
  } catch {
    // A broken logger cannot suppress or reclassify the probe result.
  }
};

/** Callback faults are application faults, never evidence about Redis health. */
const invokeCallbackWithoutThrowing = (
  callback: () => void,
  callbackName: "onAlive" | "onDead",
  logger: LogPort,
): void => {
  try {
    callback();
  } catch (error) {
    warnWithoutThrowing(logger, `Redis liveness probe ${callbackName} callback threw`, {
      error: safeErrorMessage(error),
    });
  }
};

/** `stop()` is idempotent; an in-flight tick's result is discarded. */
export const startRedisProbe = (
  redis: RedisConnectivityPort,
  intervalMs: number,
  callbacks: RedisProbeCallbacks,
  logger: LogPort,
): RedisProbeHandle => {
  let stopped = false;
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      let result: Awaited<ReturnType<RedisConnectivityPort["ping"]>>;
      try {
        result = await redis.ping();
      } catch (error) {
        if (!stopped) {
          warnWithoutThrowing(
            logger,
            "Redis liveness probe threw unexpectedly — treating as disconnected",
            { error: safeErrorMessage(error) },
          );
          invokeCallbackWithoutThrowing(callbacks.onDead, "onDead", logger);
        }
        return;
      }

      if (stopped) return;
      if (result.ok) {
        invokeCallbackWithoutThrowing(callbacks.onAlive, "onAlive", logger);
      } else {
        warnWithoutThrowing(logger, "Redis liveness probe failed", { error: result.error.kind });
        invokeCallbackWithoutThrowing(callbacks.onDead, "onDead", logger);
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
};
