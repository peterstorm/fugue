/**
 * The host's `onHumanReview` hook (ADR-0060): the bridge between the kernel's
 * human gate and the durable decision/notification stores.
 *
 * A recorded decision is returned but not cleared: consumption waits for
 * `makeOnDecisionConsumed`, after the post-gate checkpoint is durable, so a
 * crash in between re-reads the decision instead of losing the approval.
 *
 * Fail-safe: every store or delivery failure throws into the kernel's
 * retriable hook path, an erroring lookup is never read as approval, and
 * `pending` is returned only once the gate is durably actionable and its
 * notification delivered.
 */

import { asNonEmptyString, ok, safeErrorMessage } from "@fuguejs/framework";
import type {
  RunId,
  DagId,
  NodeId,
  HumanReviewOutcome,
  ReviewWindowMs,
} from "@fuguejs/framework";
import type { DecidedGate, DecisionStorePort, HumanReviewNotifierPort } from "./ports.js";
import type { Team } from "../domain/auth.js";
import type { DurationMs } from "../domain/primitives.js";
import type { LogPort } from "../ports.js";
import type { ActingPrincipal, ReviewOpening } from "./types.js";
import type { RunStoreJob } from "./run-store-job.js";
import { reviewWindowOf } from "./review-window.js";
import { shownReviewTextOf } from "./review-text.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";

interface OnHumanReviewDeps {
  readonly decisions: DecisionStorePort;
  readonly notifier: HumanReviewNotifierPort;
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  /** Stated on every review notification (FR-028). */
  readonly executesAs: ActingPrincipal;
  /** The longest the host keeps a review open (ADR-0137); a gate can ask for less. */
  readonly hostWindow: DurationMs;
  /** Takes delivery of a decision, to record it as the run's `ApprovalRecord`, and answers the gate's outcome. */
  readonly job: Pick<RunStoreJob, "deliver">;
  readonly logger?: LogPort | undefined;
}

/** Log a hook failure (a broken logger cannot replace the throw), then throw it into the kernel's retry path. */
function logAndThrow(
  logger: LogPort | undefined,
  level: "warn" | "error",
  logMessage: string,
  throwMessage: string,
  context: { readonly runId: RunId; readonly nodeId: NodeId; readonly error?: string; readonly operation?: string },
): never {
  // A function declaration: TypeScript narrows on a `never` return only for
  // declarations, and callers rely on the code after the call being unreachable.
  logWithoutThrowing(logger, level, logMessage, context);
  throw new Error(throwMessage);
}

interface HumanReviewRequest {
  readonly nodeId: NodeId;
  readonly output: unknown;
  readonly prompt: string;
  readonly decideWithinMs?: ReviewWindowMs;
  /** The DAG-declared output-to-text function, when there is one (ADR-0148). */
  readonly show?: (output: unknown) => string;
}

/** A gate cannot outlast the host's window, since the host keeps no run longer. Whoever wrote the DAG asked for more, so it is said. */
const warnOfShorterWindow = ({ logger, hostWindow, runId, dagId }: OnHumanReviewDeps, { nodeId, decideWithinMs }: HumanReviewRequest): void => {
  if (decideWithinMs === undefined || decideWithinMs <= hostWindow) return;
  logWithoutThrowing(logger, "warn", "hitl: a review closes before its DAG's deadline: HITL_RUN_TTL_SEC is shorter", {
    runId,
    dagId,
    nodeId,
    decideWithinMs,
    hostWindowMs: hostWindow,
  });
};

/**
 * The gate's reviewer text, made once when it parks and stored under its opening
 * (ADR-0148). A stored text wins over running `show` again, so a re-park after a
 * failed send and a resume after a deploy both show the same words. A throwing
 * or non-string `show` yields no text, and every surface falls back to JSON.
 */
const reviewTextFor = async (
  deps: OnHumanReviewDeps,
  req: HumanReviewRequest,
  opening: ReviewOpening,
): Promise<string | undefined> => {
  if (req.show === undefined) return undefined;
  const { decisions, runId, logger } = deps;
  const stored = decisions.getReviewText === undefined ? ok(null) : await decisions.getReviewText(runId, req.nodeId, opening);
  if (!stored.ok) {
    logAndThrow(
      logger,
      "warn",
      "hitl: review text lookup failed — retrying hook",
      `hitl: review text lookup failed for ${runId}/${req.nodeId}: ${stored.error.kind}`,
      { runId, nodeId: req.nodeId, error: stored.error.kind },
    );
  }
  if (stored.value !== null) return stored.value;
  const text = shownReviewTextOf(req.show, req.output);
  if (text === undefined || decisions.putReviewText === undefined) return text;
  const saved = await decisions.putReviewText(runId, req.nodeId, opening, text);
  if (!saved.ok) {
    logAndThrow(
      logger,
      "error",
      "hitl: review text could not be stored — retrying hook",
      `hitl: review text store failed for ${runId}/${req.nodeId}: ${saved.error.kind}`,
      { runId, nodeId: req.nodeId, error: saved.error.kind },
    );
  }
  return text;
};

/** Deliver the review notification, then atomically commit the delivery state. */
const deliverAndCommitNotification = async (
  deps: OnHumanReviewDeps,
  req: HumanReviewRequest,
  opening: ReviewOpening,
  text: string | undefined,
): Promise<void> => {
  const { decisions, notifier, runId, dagId, ownerTeam, executesAs, hostWindow, logger } = deps;
  const prompt = asNonEmptyString(req.prompt);
  if (prompt === undefined) {
    logAndThrow(
      logger,
      "error",
      "hitl: blank review prompt — refusing invalid notification",
      `hitl: blank review prompt for ${runId}/${req.nodeId}`,
      { runId, nodeId: req.nodeId },
    );
  }
  const delivered = await notifier.notify({
    kind: "review",
    runId,
    dagId,
    ownerTeam,
    nodeId: req.nodeId,
    opening,
    prompt,
    output: req.output,
    ...(text === undefined ? {} : { text }),
    executesAs,
    openFor: reviewWindowOf(hostWindow, req.decideWithinMs),
  });
  if (!delivered.ok) {
    const operation = delivered.error.kind === "notification-failed" ? delivered.error.operation : undefined;
    logAndThrow(
      logger,
      "error",
      "hitl: review notification failed — retrying hook",
      `hitl: review notification failed for ${runId}/${req.nodeId}: ${delivered.error.kind}`,
      { runId, nodeId: req.nodeId, error: delivered.error.kind, ...(operation !== undefined ? { operation } : {}) },
    );
  }

  const committed = await decisions.markNotified(runId, req.nodeId, opening);
  if (!committed.ok || !committed.value) {
    const detail = committed.ok ? "pending marker changed" : committed.error.kind;
    logAndThrow(
      logger,
      "error",
      "hitl: notification delivered but delivery state was not committed — retrying hook",
      `hitl: notification state commit failed for ${runId}/${req.nodeId}: ${detail}`,
      { runId, nodeId: req.nodeId, error: detail },
    );
  }
  warnOfShorterWindow(deps, req);
};

/**
 * Shown from the resumed slice, whichever channel decided: it holds the run's
 * lease, so the slice that delivered the review has finished with it.
 */
const showDecision = async ({ notifier, logger }: Pick<OnHumanReviewDeps, "notifier" | "logger">, decided: DecidedGate): Promise<void> => {
  try {
    await notifier.showDecision?.(decided);
  } catch (e) {
    logWithoutThrowing(logger, "warn", "hitl: a recorded decision could not be shown where its review was delivered", {
      runId: decided.runId,
      nodeId: decided.nodeId,
      error: safeErrorMessage(e),
    });
  }
};

/** The per-run hook; it returns a recorded decision without consuming it. */
export const makeOnHumanReview = (deps: OnHumanReviewDeps) =>
  async (req: HumanReviewRequest): Promise<HumanReviewOutcome> => {
    const { decisions, runId, job, logger } = deps;

    const decision = await decisions.getDecision(runId, req.nodeId);
    if (!decision.ok) {
      logAndThrow(
        logger,
        "warn",
        "hitl: decision lookup failed — retrying hook",
        `hitl: decision lookup failed for ${runId}/${req.nodeId}: ${decision.error.kind}`,
        { runId, nodeId: req.nodeId, error: decision.error.kind },
      );
    }

    if (decision.value !== null) {
      // Not awaited: the run does not wait for a transport.
      void showDecision(deps, { runId, nodeId: req.nodeId, decision: decision.value });
      return job.deliver(req.nodeId, decision.value);
    }

    const pending = await decisions.preparePending(runId, req.nodeId);
    if (!pending.ok) {
      logAndThrow(
        logger,
        "error",
        "hitl: preparePending failed — refusing unresolvable notification",
        `hitl: preparePending failed for ${runId}/${req.nodeId}: ${pending.error.kind}`,
        { runId, nodeId: req.nodeId, error: pending.error.kind },
      );
    }
    if (pending.value.kind === "notification-required") {
      const text = await reviewTextFor(deps, req, pending.value.opening);
      await deliverAndCommitNotification(deps, req, pending.value.opening, text);
    }
    return { kind: "pending" };
  };

interface OnDecisionConsumedDeps {
  readonly decisions: DecisionStorePort;
  readonly runId: RunId;
  readonly logger?: LogPort | undefined;
}

/**
 * Clears a consumed decision once the post-gate checkpoint is durable (ADR-0060).
 * A clear failure fails the run closed: a reroute may revisit the same gate
 * before TTL, and a stale decision would auto-resolve the new gate instance.
 */
export const makeOnDecisionConsumed = (deps: OnDecisionConsumedDeps) =>
  async (nodeId: NodeId): Promise<void> => {
    const { decisions, runId, logger } = deps;
    const cleared = await decisions.clear(runId, nodeId);
    if (!cleared.ok) {
      logAndThrow(
        logger,
        "error",
        "hitl: failed to clear consumed decision — failing run closed",
        `hitl: consumed decision cleanup failed for ${runId}/${nodeId}: ${cleared.error.kind}`,
        { runId, nodeId, error: cleared.error.kind },
      );
    }
  };
