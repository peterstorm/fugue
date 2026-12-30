/**
 * Receives button presses by long polling (ADR-0138), so the host needs no
 * public address. Telegram keeps an update until a later one is asked for: that
 * is the only acknowledgement, and it is sent once every press before it was
 * decided or refused. So a host that stops, or cannot reach Redis, loses none;
 * it is sent again, up to 24 hours.
 */

import type { Result } from "@fuguejs/framework";
import { safeErrorMessage } from "@fuguejs/framework";
import { formatHostError } from "../../../domain/host-error.js";
import type { HostError } from "../../../domain/host-error.js";
import { settleBeforeDeadline } from "../../../domain/settle-before-deadline.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";
import { describeTelegramFailure } from "./api.js";
import type { PollLeasePort, TelegramApi, TelegramFailure, TelegramUpdate } from "./ports.js";
import type { HandlePress } from "./press-handler.js";

export interface TelegramPoller {
  /** Ends the open poll and lets a press at work finish; rejects when that takes over `STOP_MS`. Idempotent. */
  readonly stop: () => Promise<void>;
}

interface PollerDeps {
  readonly api: Pick<TelegramApi, "getUpdates">;
  readonly lease: PollLeasePort;
  readonly handle: HandlePress;
  readonly logger?: LogPort | undefined;
  /** Resolves after `ms`, or at once when `stop` fires. */
  readonly pause?: (ms: number, stop: AbortSignal) => Promise<void>;
}

const FIRST_BACKOFF_MS = 1_000;
const LONGEST_BACKOFF_MS = 60_000;
/** How soon a host that stands by takes over once the polling one has let go. */
const STAND_BY_MS = 5_000;
/** A press's own calls are bounded, and nothing is lost when this is too short: the press is sent again. */
const STOP_MS = 5_000;

/** Doubling from one second to one minute, and never sooner than Telegram asks. */
export const backoffMsOf = (failures: number, askedMs = 0): number =>
  Math.max(askedMs, Math.min(LONGEST_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.max(0, failures - 1)));

const pauseUnlessStopped = (ms: number, stop: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (stop.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done);
  });

/** Where the polling stands: what to ask Telegram for next, and how often in a row it has gone wrong. */
interface Position {
  readonly from: number | undefined;
  readonly failures: number;
}

type Turn = { readonly next: Position; readonly pauseMs: number };

const START: Position = { from: undefined, failures: 0 };

const failed = (from: number | undefined, failures: number, askedMs?: number): Turn => ({
  next: { from, failures: failures + 1 },
  pauseMs: backoffMsOf(failures + 1, askedMs),
});

/** In order, up to the first to be sent again. `lost`: another host has the lease now. */
const handleInOrder = async (
  { handle, lease }: PollerDeps,
  updates: readonly TelegramUpdate[],
  from: number | undefined,
  stop: AbortSignal,
): Promise<{ readonly from: number | undefined; readonly ended: "all" | "retry" | "lost" }> => {
  let next = from;
  for (const update of updates) {
    if (stop.aborted) break;
    const held = await lease.hold();
    if (!held.ok) return { from: next, ended: "retry" }; // unread-failure: the next turn asks for the lease again and reports it
    if (!held.value) return { from: next, ended: "lost" };
    if ((await handle(update)) === "retry") return { from: next, ended: "retry" };
    next = update.updateId + 1;
  }
  return { from: next, ended: "all" };
};

const askedMsOf = (failure: TelegramFailure): number | undefined => (failure.kind === "refused" ? failure.retryAfter : undefined);

/** One poll and what it brought. */
const takeTurn = async (deps: PollerDeps, { from, failures }: Position, stop: AbortSignal): Promise<Turn> => {
  const held: Result<boolean, HostError> = await deps.lease.hold();
  if (!held.ok) {
    logWithoutThrowing(deps.logger, "error", "hitl/telegram: presses are not being received — the polling lease could not be read", { error: formatHostError(held.error) });
    return failed(from, failures);
  }
  // Whoever polled in between acknowledged what it handled, so this host's place is out of date.
  if (!held.value) return { next: START, pauseMs: STAND_BY_MS };
  const got = await deps.api.getUpdates(from, stop);
  if (stop.aborted) return { next: { from, failures }, pauseMs: 0 };
  if (!got.ok) {
    logWithoutThrowing(deps.logger, "error", "hitl/telegram: presses are not being received", { error: describeTelegramFailure(got.error) });
    return failed(from, failures, askedMsOf(got.error));
  }
  const handled = await handleInOrder(deps, got.value, from, stop);
  if (handled.ended === "retry") return failed(handled.from, failures);
  return { next: handled.ended === "lost" ? START : { from: handled.from, failures: 0 }, pauseMs: 0 };
};

/** The ports do not throw, but polling stays total if one does: ended, it would come back only with the host. */
const takeTurnSafely = async (deps: PollerDeps, position: Position, stop: AbortSignal): Promise<Turn> => {
  try {
    return await takeTurn(deps, position, stop);
  } catch (e) {
    logWithoutThrowing(deps.logger, "error", "hitl/telegram: polling failed", { error: safeErrorMessage(e) });
    return failed(position.from, position.failures);
  }
};

const pollUntilStopped = async (deps: PollerDeps, stop: AbortSignal): Promise<void> => {
  const { pause = pauseUnlessStopped } = deps;
  let position = START;
  while (!stop.aborted) {
    const { next, pauseMs } = await takeTurnSafely(deps, position, stop);
    position = next;
    if (pauseMs > 0) await pause(pauseMs, stop);
  }
  const released = await deps.lease.release();
  if (!released.ok) {
    logWithoutThrowing(deps.logger, "warn", "hitl/telegram: the polling lease was not given up — another host takes over once it expires", { error: formatHostError(released.error) });
  }
};

export const startTelegramPoller = (deps: PollerDeps): TelegramPoller => {
  const stopping = new AbortController();
  const polling = pollUntilStopped(deps, stopping.signal);
  return {
    stop: async () => {
      stopping.abort();
      const ended = await settleBeforeDeadline(polling, STOP_MS, () => {});
      if (ended.kind === "timed-out") throw new Error(`a button press did not finish within ${STOP_MS} ms`);
    },
  };
};
