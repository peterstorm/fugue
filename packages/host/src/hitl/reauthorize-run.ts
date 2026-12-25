/** One re-authorization presentation for a parked run (AD-13): verified, re-established, committed in one fenced write, audited once. */

import { match } from "ts-pattern";
import { err, ok, safeErrorMessage } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";
import type { DelegationReauthorizationOutcome } from "../domain/delegated-custody-contract.js";
import type { DelegatedHeader, RunAuthorityIdentity } from "../domain/run-authority-contract.js";
import { delegatedBoundOf } from "../domain/run-authority.js";
import type { ReauthorizationMark } from "./ports.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { auditReauthorization, awaitingWithoutDelegation, requestDirectWakeup } from "./run-service-context.js";
import type { HitlRunContext } from "./run-service-context.js";

type ReauthorizeCtx = Pick<HitlRunContext, "runStore" | "runQueue" | "runAuthority" | "verifyReauthorization" | "audit" | "logger">;

/** Who presents for a parked run, and the delegated header they present (parsed, never verified). */
export type ReauthorizationPresentation = { readonly identity: RunAuthorityIdentity; readonly header: DelegatedHeader };

type PresentationOutcome = Exclude<DelegationReauthorizationOutcome, { readonly outcome: "expired" }>;

const NOT_AWAITING: PresentationOutcome = { outcome: "refused", refusal: { kind: "run-not-awaiting-reauthorization" } };

/**
 * Decide one presentation (AD-13): only a run read as awaiting is considered,
 * before any verification; then verify, re-establish (nothing written), and
 * commit record and custody in one write fenced on the bytes read.
 */
const decideReauthorization = async (
  ctx: ReauthorizeCtx,
  runId: RunId,
  { identity, header }: ReauthorizationPresentation,
): Promise<Result<PresentationOutcome, HostError>> => {
  const read = await ctx.runStore.getRunVersioned(runId);
  if (!read.ok) return read;
  if (read.value === undefined || read.value.record.status.kind !== "awaiting-reauthorization") return ok(NOT_AWAITING);
  const { record, version } = read.value;
  const bound = delegatedBoundOf(record);
  if (!bound.ok) return err(awaitingWithoutDelegation(runId));
  const verified = await ctx.verifyReauthorization(bound.value, identity, header);
  if (!verified.ok) return ok({ outcome: "refused", refusal: verified.error });
  const reestablished = await ctx.runAuthority.reauthorize(bound.value, verified.value);
  if (!reestablished.ok) return ok({ outcome: "refused", refusal: reestablished.error });
  const marked = await ctx.runStore.markReauthorized(version, reestablished.value);
  return marked.ok ? ok(presentationOutcomeOf(marked.value)) : marked;
};

/** `not-current`: a concurrent presentation won, or the record ended or was evicted (409). */
const presentationOutcomeOf = (mark: ReauthorizationMark): PresentationOutcome =>
  match(mark)
    .with("marked", (): PresentationOutcome => ({ outcome: "accepted" }))
    .with("not-current", () => NOT_AWAITING)
    .with("window-closed", (): PresentationOutcome => ({ outcome: "refused", refusal: { kind: "reauthorization-window-closed" } }))
    .exhaustive();

const presentationAnswer = (runId: RunId, decided: PresentationOutcome): Result<void, HostError> => {
  if (decided.outcome === "accepted") return ok(undefined);
  const { refusal } = decided;
  return refusal.kind === "run-not-awaiting-reauthorization"
    ? err({ kind: "run-not-awaiting-reauthorization", runId })
    : err({ kind: "run-authority-refused", refusal });
};

export const reauthorizeRun = async (
  ctx: ReauthorizeCtx,
  runId: RunId,
  presentation: ReauthorizationPresentation,
): Promise<Result<void, HostError>> => {
  const decided = await decideReauthorization(ctx, runId, presentation).catch(
    (thrown: unknown): Result<never, HostError> =>
      err(internalInvariantViolated("re-authorization threw outside its ports' contracts", { runId, error: safeErrorMessage(thrown) })),
  );
  if (!decided.ok) {
    // No outcome was decided, so no audit record names this call: leave its trace here.
    logWithoutThrowing(ctx.logger, "error", "hitl: re-authorization failed before its outcome was decided — not audited", {
      runId,
      error: decided.error.kind,
    });
    return decided;
  }
  auditReauthorization(ctx, runId, decided.value);
  if (decided.value.outcome === "accepted") {
    await requestDirectWakeup(ctx, runId, "hitl: run re-authorized but its resume wakeup failed — reconciliation will retry");
  }
  return presentationAnswer(runId, decided.value);
};

/**
 * One process's presentations for a run, one at a time, so a double click's
 * second presentation reads the first's commit and is refused before any
 * verification or on-behalf-of exchange. Across processes the fenced commit
 * alone decides the race.
 */
export const createPerRunSequencer = (): (<T>(runId: RunId, task: () => Promise<T>) => Promise<T>) => {
  const tails = new Map<RunId, Promise<void>>();
  return (runId, task) => {
    const next = (tails.get(runId) ?? Promise.resolve()).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    tails.set(runId, tail);
    void tail.then(() => {
      if (tails.get(runId) === tail) tails.delete(runId);
    });
    return next;
  };
};
