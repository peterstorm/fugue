/**
 * The run's custody cell (CT-3, createRunCustodyCell): a stateless sequencer,
 * created only inside forRun, once per user-delegated run, over that run's
 * BoundAuthority.
 *
 * A redeem starts with beginRedeem. The cell performs the ONE effect the step
 * names and hands its outcome to decideRedeemStep, until the decision finishes.
 * The cell decides nothing: the outcome table is the pure protocol's in
 * domain/delegated-custody.ts.
 *
 *   - read    the store's get under custodyBindingOf(bound); a store failure is
 *             only ever unreachable{custody-store}
 *   - open    the cipher opens the held record under the binding it was read under
 *   - redeem  the realm mints the agent's assertion for the capability, then the
 *             agent identity redeems the opened refresh credential for the
 *             request's permissions at the gated audience (ADR-0106); no app
 *             fallback (FR-010)
 *   - revoke  the redeem's one write, guarded on the bytes read; skipped once
 *             the signal aborted
 *
 * Each effect is a module-level function of the Redemption in flight (the
 * cell's dependencies, the request and its signal) and the step it performs.
 * Plaintext credentials stay here, and each one goes only to the effect that
 * uses it: the open hands the refresh credential it opened to the redeem
 * performed next, as a parameter, and the redeem hands the access credential
 * it was granted to the grant that finishes the redeem. A redeem step without
 * an opened credential, or a grant without a redeemed one, therefore cannot be
 * written. Each effect matches only the successors decideRedeemStep's table
 * gives its outcome; the matches end in ts-pattern's `run()`, which throws its
 * own NonExhaustiveError if the protocol ever named another successor. No
 * credential reaches a step, a log or a fault (FR-022). Custody is written
 * once (D1), so concurrent redeems need no serialization: each reads the same
 * record and presents the same refresh credential.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { LogPort } from "../ports.js";
import type { AcquiredCredential, AcquisitionFault, DelegatedRedeem, UnreachableCause } from "../domain/capability-authority-contract.js";
import { beginRedeem, custodyBindingOf, decideRedeemStep } from "../domain/delegated-custody.js";
import type {
  CreateRunCustodyCellFn,
  CustodyLogEvent,
  RedeemOutcomeOf,
  RedeemPerform,
  RedeemProgress,
  RedeemStep,
  RunCustodyCellDeps,
} from "../domain/delegated-custody-contract.js";
import type { RedactedSecret } from "../domain/run-authority-contract.js";
import { federatedGrant } from "./federated-grant.js";

type Redeemed = Result<AcquiredCredential, AcquisitionFault>;

/** One redeem in flight: the cell's dependencies, the request it answers and the signal that bounds it. */
type Redemption = { readonly deps: RunCustodyCellDeps; readonly request: DelegatedRedeem; readonly signal: AbortSignal };

type PerformOf<K extends RedeemProgress["kind"]> = Extract<RedeemPerform, { readonly progress: { readonly kind: K } }>;

type Finish = Extract<RedeemStep, { readonly kind: "finish" }>;

type FaultFinish = Finish & { readonly result: { readonly kind: "fault" } };

const performs = <K extends RedeemProgress["kind"]>(kind: K) => ({ kind: "perform", progress: { kind } }) as const;
const GRANTED = { kind: "finish", result: { kind: "grant" } } as const;
const FAULTED = { kind: "finish", result: { kind: "fault" } } as const;

/** A store read that did not answer: the closed cause it becomes, never the store's own error text. */
const STORE_UNREACHABLE: UnreachableCause = { kind: "network" };

/** The custody diagnostics: run id, key id and error kind only. */
const logCustodyEvent =
  (logger: LogPort) =>
  (event: CustodyLogEvent): void =>
    match(event)
      .with({ kind: "custody-unopenable" }, ({ kind, runId, kid }) => logger.warn(kind, { runId, kid }))
      .with({ kind: "custody-revocation-write-failed" }, ({ kind, runId, error }) => logger.error(kind, { runId, error }))
      .exhaustive();

/** Ends the redeem: emits the decision's custody log, then answers. */
const finish = ({ deps }: Redemption, { log }: Finish, answer: Redeemed): Redeemed => {
  log.forEach(logCustodyEvent(deps.logger));
  return answer;
};

const faulted =
  (redemption: Redemption) =>
  (step: FaultFinish): Redeemed =>
    finish(redemption, step, err(step.result.fault));

/** A step whose outcome the table answers only with a fault. */
const faultedOnly = (redemption: Redemption, step: RedeemStep): Redeemed => match(step).with(FAULTED, faulted(redemption)).run();

const revoke = async (redemption: Redemption, { context, progress }: PerformOf<"revoke">): Promise<Redeemed> => {
  if (redemption.signal.aborted) {
    return faultedOnly(redemption, decideRedeemStep({ context, progress, outcome: { kind: "skipped-aborted" } }));
  }
  const revoked = await redemption.deps.custody.revoke(progress.read, context.nowMs);
  const outcome: RedeemOutcomeOf["revoke"] = revoked.ok ? { kind: revoked.value } : { kind: "store-failed", error: revoked.error.kind };
  return faultedOnly(redemption, decideRedeemStep({ context, progress, outcome }));
};

const redeem = async (redemption: Redemption, { context, progress }: PerformOf<"redeem">, refresh: RedactedSecret): Promise<Redeemed> => {
  const { deps, request, signal } = redemption;
  const granted = await federatedGrant(deps.mint, progress.held.binding.agentClientId, request.gated, signal, (assertion, audience, bounded) =>
    deps.entra.redeemDelegation(request.identity, assertion, refresh, { audience, permissions: request.permissions }, bounded),
  );
  if (granted.ok) {
    return match(decideRedeemStep({ context, progress, outcome: { kind: "redeemed" } }))
      .with(GRANTED, (step) => finish(redemption, step, ok(granted.value)))
      .run();
  }
  return match(decideRedeemStep({ context, progress, outcome: { kind: "redeem-failed", fault: granted.error } }))
    .with(performs("revoke"), (step) => revoke(redemption, step))
    .with(FAULTED, faulted(redemption))
    .run();
};

const open = async (redemption: Redemption, { context, progress }: PerformOf<"open">): Promise<Redeemed> => {
  const opened = await redemption.deps.cipher.open(progress.held.binding, progress.held.sealed);
  if (!opened.ok) return faultedOnly(redemption, decideRedeemStep({ context, progress, outcome: { kind: "unopenable" } }));
  return match(decideRedeemStep({ context, progress, outcome: { kind: "opened" } }))
    .with(performs("redeem"), (step) => redeem(redemption, step, opened.value))
    .run();
};

const read = async (redemption: Redemption, { context, progress }: PerformOf<"read">): Promise<Redeemed> => {
  const { deps } = redemption;
  const got = await deps.custody.get(context.binding);
  if (!got.ok) deps.logger.warn("custody-read-failed", { runId: context.binding.runId, error: got.error.kind });
  const outcome: RedeemOutcomeOf["read"] = got.ok ? got.value : { kind: "store-failed", cause: STORE_UNREACHABLE };
  return match(decideRedeemStep({ context, progress, outcome }))
    .with(performs("open"), (step) => open(redemption, step))
    .with(FAULTED, faulted(redemption))
    .run();
};

export const createRunCustodyCell: CreateRunCustodyCellFn = (deps, bound) => {
  const binding = custodyBindingOf(bound);
  return {
    redeem: async (request, signal) => {
      const redemption: Redemption = { deps, request, signal };
      return match(beginRedeem({ binding, nowMs: deps.now() }))
        .with(performs("read"), (step) => read(redemption, step))
        .with(FAULTED, faulted(redemption))
        .run();
    },
  };
};
