// runStateMachine — the durable state-machine kernel loop

import type { Machine, Executor, JobLike, KernelRunOpts, TraceEvent } from "./types.js";
import { nextTransitionOrdinal, transitionDedupPreimage } from "./transition-ordinal.js";
import { safeErrorMessage } from "../types/safe-error.js";

const defaultClassifyError = (error: unknown): { retriable: boolean; message: string } => ({
  retriable: true,
  message: safeErrorMessage(error),
});

/** Keep the executor failure authoritative when a caller classifier is broken. */
const classifyExecutorError = (
  error: unknown,
  classify: (error: unknown) => { retriable: boolean; message: string },
): { retriable: boolean; message: string } => {
  try {
    return classify(error);
  } catch (classificationError) {
    return {
      retriable: false,
      message:
        `executor failed: ${safeErrorMessage(error)}; ` +
        `error classifier also failed: ${safeErrorMessage(classificationError)}`,
    };
  }
};

/** Dedicated kernel control flow for a `beforeExecute` refusal. */
export class BeforeExecuteAbortError extends Error {
  constructor() {
    super("runStateMachine: aborted by beforeExecute hook");
    this.name = "BeforeExecuteAbortError";
  }
}

export const isBeforeExecuteAbortError = (
  value: unknown,
): value is BeforeExecuteAbortError => {
  try {
    return value instanceof BeforeExecuteAbortError;
  } catch {
    return false;
  }
};

/** A diagnostic sink is subordinate to the durable transition outcome. */
const reportWithoutThrowing = (report: () => void): void => {
  try {
    report();
  } catch {
    // The transition or callback failure being diagnosed remains authoritative.
  }
};

/**
 * Drive a machine to terminal state, checkpointing after every successful
 * transition (FR-005), wrapping executor errors via classifyError (FR-006),
 * throwing on terminal-failed so the queue layer can retry (FR-007). Resumes
 * from `job.data`, ordinal included. Retry caps are the machine's job; the
 * runner classifies retries for traces only.
 */
export const runStateMachine = async <S, E, C>(
  job: JobLike<S, E, C>,
  machine: Machine<S, E, C>,
  executor: Executor<S, E, C>,
  opts: KernelRunOpts<S, E, C>,
): Promise<{ state: S; context: C }> => {
  const classify = opts.classifyError ?? defaultClassifyError;
  const nowFn = opts.now ?? Date.now;
  // The unbounded, `|`-bearing preimage; adapters with a key grammar digest it.
  const dedupKeyFn = opts.computeDedupKey ?? transitionDedupPreimage;
  const log = opts.logger ?? { warn: () => {}, error: () => {} };
  const readTraceNow = (): number | undefined => {
    try {
      return nowFn();
    } catch (error) {
      reportWithoutThrowing(() =>
        log.error("[runStateMachine] trace clock threw — ignoring diagnostic timing failure:", error),
      );
      return undefined;
    }
  };

  // A throwing onTrace must never escape: traces follow durability, so the throw
  // would report a committed transition as a crash.
  const emitTrace = (trace: TraceEvent<S, E>): void => {
    if (opts.onTrace === undefined) return;
    try {
      opts.onTrace(trace);
    } catch (traceErr) {
      reportWithoutThrowing(() =>
        log.error("[runStateMachine] onTrace threw — ignoring to preserve durability:", traceErr),
      );
    }
  };

  let { state, context, transitions } = job.data;

  while (!machine.isTerminal(state)) {
    // FR-012: beforeExecute hook — abort if returns false
    if (opts.beforeExecute !== undefined) {
      const proceed = opts.beforeExecute(state, context);
      if (!proceed) {
        // AD-4: skipped trace before aborting. The clock goes through
        // `readTraceNow()` so a throwing clock cannot replace the abort reason.
        const abortAtMs = readTraceNow();
        if (abortAtMs !== undefined) {
          emitTrace({
            state,
            nextState: state,
            outcome: "skipped",
            durationMs: 0,
            timestamp: new Date(abortAtMs),
          });
        }
        throw new BeforeExecuteAbortError();
      }
    }

    const traceStartMs = opts.onTrace !== undefined ? readTraceNow() : undefined;
    let event: E;

    try {
      event = await executor(state, context);
    } catch (raw) {
      // FR-006: executor exceptions reach the machine as a typed error event.
      const classified = classifyExecutorError(raw, classify);
      try {
        event = opts.errorEventOf(classified);
      } catch (mappingError) {
        throw new AggregateError(
          [raw, mappingError],
          `Executor failed (${safeErrorMessage(raw)}), then errorEventOf failed ` +
            `(${safeErrorMessage(mappingError)})`,
          { cause: raw },
        );
      }
    }

    const prevState = state;
    const result = machine.transition(state, event, context);
    state = result.state;
    context = result.context;

    const isFailed = machine.isFailed(state);
    const isTerminal = machine.isTerminal(state);

    const keyer = machine.stateKey ?? ((s: S) => JSON.stringify(s));
    const stateKey = keyer(state);
    const prevStateKey = keyer(prevState);

    // Trace outcome classification (AD-4).
    const isRetry =
      !isFailed &&
      (machine.isRetryTransition !== undefined
        ? machine.isRetryTransition(prevState, state)
        : stateKey === prevStateKey);

    // FR-005: checkpoint after every successful transition; terminal-failed
    // states are never checkpointed. appendEvent goes first so the log never
    // misses a transition whose post-state is persisted. Its key derives from
    // the prior checkpoint's ordinal: a crash before `updateData` re-derives the
    // same key (the adapter dedups), and every commit advances the ordinal, so a
    // repeated (state, event) pair still gets a fresh key.
    if (!isFailed) {
      const dedupKey = dedupKeyFn(transitions, prevStateKey, event);
      const committed = nextTransitionOrdinal(transitions);
      await job.appendEvent(event, dedupKey);
      await job.updateData({ state, context, transitions: committed });
      transitions = committed;
      // ADR-0060: after durability. A crash before this leaves the effect
      // un-run (the safe direction); a throw is rethrown so the shell fails closed.
      if (opts.onCommitted !== undefined) {
        try {
          await opts.onCommitted({ prevState, event, state, context });
        } catch (commitErr) {
          try {
            log.error("[runStateMachine] onCommitted threw — failing closed after checkpoint:", commitErr);
          } catch {
            // The committed-callback failure remains authoritative.
          }
          throw commitErr;
        }
      }
      await job.updateProgress(machine.stateProgress(state));
    }

    if (opts.onTrace) {
      // Read after durability: a hostile clock can only suppress this trace.
      const traceEndMs = readTraceNow();
      if (traceEndMs !== undefined) {
        const outcome = isFailed ? "failed" : isRetry ? "retry" : "success";
        emitTrace({
          state: prevState,
          event,
          nextState: state,
          outcome,
          durationMs: traceStartMs === undefined ? 0 : traceEndMs - traceStartMs,
          timestamp: new Date(traceEndMs),
        });
      }
    }

    // FR-007: throw on terminal-failed so the queue layer retries;
    // handleKernelError() in run-dag-stateful.ts maps it back to Err (ADR-0005).
    if (isFailed) {
      throw new Error(
        `State machine reached failed terminal state: ${JSON.stringify(state)}`,
        { cause: { state, context } },
      );
    }

    // ADR-0060: durable halt, checked post-transition only — a resumed job that
    // starts halted re-runs the executor; the break fires when a transition
    // produces the halt.
    if (machine.isHalted?.(state)) break;
    if (isTerminal) break;
  }

  return { state, context };
};
