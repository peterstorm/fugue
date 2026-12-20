// Timeout/signal management shared by the LLM clients.

interface TimeoutHandle {
  /** The composite signal to pass to fetch / SDK calls. */
  readonly signal: AbortSignal;
  /** True when the timeout (not the caller) triggered the abort. */
  readonly timedOut: () => boolean;
  readonly cleanup: () => void;
}

/**
 * A timeout-managed AbortSignal that also forwards the caller's abort, and
 * reports whether the timeout (not the caller) fired. Call `cleanup` in a
 * `finally`.
 */
export const createTimeoutSignal = (
  timeoutMs: number,
  callerSignal?: AbortSignal,
): TimeoutHandle => {
  const controller = new AbortController();
  let didTimeout = false;

  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
};
