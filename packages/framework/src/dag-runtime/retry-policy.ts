// Retry-policy helpers — retry budget, exponential backoff, hook-crash retry. Pure.

import type { DagMachineContextPersisted } from "./types.js";
import type { FrameworkError } from "../types/errors.js";
import { messageOf, retriabilityOf } from "../types/errors.js";
import type { NodeId } from "../types/ids.js";
import type { WaveDoneResult } from "./wave-resolution.js";
import { withPartialOutputs } from "./partial-outputs.js";
import type { NonEmptyString } from "../types/non-empty-string.js";

const DEFAULT_BACKOFF_MS = [1000, 2000, 4000] as const;

/** Per-node retry config (plain data, serializable). */
export type RetryConfigs = ReadonlyMap<NodeId, { readonly backoffMs: readonly number[]; readonly jitterRatio: number }>;

/**
 * Returns the base delay (FR-026, FR-027); the DAG executor applies symmetric
 * jitter via `applyJitter`: `baseDelay * (1 + (2·random()-1) * jitterRatio)`.
 */
export const computeBackoffMs = (
  nodeId: NodeId,
  attempt: number,
  retryConfigs: RetryConfigs,
): number => {
  const backoffMs = retryConfigs.get(nodeId)?.backoffMs ?? DEFAULT_BACKOFF_MS;
  return backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? backoffMs[backoffMs.length - 1] ?? 1000;
};

/** Per-node override > DAG default > 0. */
export const getRetryLimit = (nodeId: NodeId, ctx: DagMachineContextPersisted): number =>
  ctx.retryLimits?.[nodeId] ?? ctx.defaultRetryLimit ?? 0;

const withRetryCount = (ctx: DagMachineContextPersisted, nodeId: NodeId, count: number): DagMachineContextPersisted =>
  ({ ...ctx, retries: new Map(ctx.retries).set(nodeId, count) });

/**
 * Spend one retry of `nodeId`'s budget: the next attempt and its delay, or —
 * once exhausted — terminal `retry-exhausted`, the one discriminant for every
 * budget exhaustion. `rootErrorKind` keeps the underlying kind so consumers can
 * tell a rate-limit storm from a deterministic failure without parsing `lastError`.
 */
const spendRetry = (
  nodeId: NodeId,
  error: FrameworkError,
  ctx: DagMachineContextPersisted,
  retrying: (attempt: number, nextDelayMs: number) => WaveDoneResult["state"],
): WaveDoneResult => {
  const currentAttempts = ctx.retries.get(nodeId) ?? 0;
  const attempt = currentAttempts + 1;
  const context = withRetryCount(ctx, nodeId, attempt);
  if (currentAttempts < getRetryLimit(nodeId, ctx)) {
    return { state: retrying(attempt, computeBackoffMs(nodeId, currentAttempts, ctx.retryConfigs)), context };
  }
  return {
    state: {
      kind: "failed",
      error: {
        kind: "retry-exhausted",
        nodeId,
        attempts: attempt,
        lastError: messageOf(error),
        rootErrorKind: error.kind === "retry-exhausted" ? error.rootErrorKind : error.kind,
      },
    },
    context,
  };
};

/** The error for a co-failed sibling with no retry left: the wave cannot run again without re-executing it. */
const exhaustedCoFailedError = (
  nodeId: NodeId,
  attempts: number,
  primaryError: FrameworkError,
  siblingError: FrameworkError | undefined,
): FrameworkError => {
  const source = siblingError ?? primaryError;
  return {
    kind: "retry-exhausted",
    nodeId,
    attempts,
    lastError: siblingError === undefined
      ? `co-failed sibling '${nodeId}' exhausted its retry budget`
      : messageOf(siblingError),
    rootErrorKind: source.kind === "retry-exhausted" ? source.rootErrorKind : source.kind,
  };
};

/** FR-026: retry within budget, else exhausted. */
export const handleNodeFailed = (
  currentWave: number,
  nodeId: NodeId,
  error: FrameworkError,
  ctx: DagMachineContextPersisted,
  partialOutputs?: ReadonlyMap<NodeId, unknown>,
  coFailedNodeIds?: ReadonlyArray<NodeId>,
  coFailedFailures?: ReadonlyArray<{ readonly nodeId: NodeId; readonly error: FrameworkError }>,
): WaveDoneResult => {
  // Deterministic failures (validation, aborted, settled authorization refusals
  // per ADR-0059, budget exhaustion, broker contract violations, ...) fail
  // straight away with the original error: a retry cannot succeed and would
  // re-fire mints and duplicate audit records (SC-009). The per-kind
  // classification is single-sourced in `retriabilityOf`.
  if (retriabilityOf(error) === "non-retriable") return { state: { kind: "failed", error }, context: ctx };

  // Completed siblings are kept so a retry does not re-run them.
  const ctxWithPartials = withPartialOutputs(ctx, partialOutputs);

  // Co-failed siblings consume the same retry slot as the primary failure;
  // otherwise they would get retryLimit+1 total executions. A sibling with no
  // slot left makes the retry impossible: fail now, never run it once more.
  const primaryHasBudget = (ctxWithPartials.retries.get(nodeId) ?? 0) < getRetryLimit(nodeId, ctxWithPartials);
  let ctxWithCoFailed = ctxWithPartials;
  if (coFailedNodeIds && coFailedNodeIds.length > 0) {
    const siblingErrors = new Map((coFailedFailures ?? []).map((failure) => [failure.nodeId, failure.error]));
    const newRetries = new Map(ctxWithPartials.retries);
    for (const sibId of coFailedNodeIds) {
      const current = newRetries.get(sibId) ?? 0;
      const limit = getRetryLimit(sibId, ctxWithPartials);
      if (primaryHasBudget && current >= limit) {
        return {
          state: {
            kind: "failed",
            error: exhaustedCoFailedError(sibId, current + 1, error, siblingErrors.get(sibId)),
          },
          context: { ...ctxWithPartials, retries: newRetries },
        };
      }
      newRetries.set(sibId, Math.min(current + 1, limit));
    }
    ctxWithCoFailed = { ...ctxWithPartials, retries: newRetries };
  }

  return spendRetry(nodeId, error, ctxWithCoFailed, (attempt, nextDelayMs) => ({
    kind: "retrying",
    wave: currentWave,
    nodeId,
    attempt,
    nextDelayMs,
  }));
};

/**
 * FR-084: an `onHumanReview` hook that throws is a hook crash, not a node
 * failure. The hook is retried within the node's (shared) retry budget, with the
 * output and prompt preserved and without re-executing the node.
 */
export const handleHookCrash = (
  nodeId: NodeId,
  output: unknown,
  prompt: NonEmptyString,
  error: FrameworkError,
  ctx: DagMachineContextPersisted,
  pendingReviews: readonly NodeId[] = [],
  wave: number = 0,
): WaveDoneResult => {
  // Deterministic gate refusals (invalid edit, unknown reroute target, stale
  // output) fail with the original error; retrying the hook can never clear them.
  if (retriabilityOf(error) === "non-retriable") return { state: { kind: "failed", error }, context: ctx };
  return spendRetry(nodeId, error, ctx, (attempt, nextDelayMs) => ({
    kind: "retrying-hook",
    nodeId,
    output,
    prompt,
    attempt,
    nextDelayMs,
    pendingReviews,
    wave,
  }));
};
