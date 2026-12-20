/**
 * The run's custody cell (CT-3): a stateless sequencer, created in forRun once per
 * user-delegated run. It performs the one effect each step names and hands its
 * outcome to the pure decideRedeemStep (domain/delegated-custody.ts), which decides
 * everything:
 *
 *   - read    the store's get under custodyBindingOf(bound); a failure is only
 *             ever unreachable{custody-store}
 *   - open    the cipher opens the record under the binding it was read under
 *   - redeem  the realm mints the agent's assertion, then the agent identity
 *             redeems the refresh credential at the gated audience (ADR-0106);
 *             no app fallback (FR-010)
 *   - revoke  the one write, guarded on the bytes read; skipped once aborted
 *
 * Plaintext credentials pass only as parameters to the effect that uses them, so a
 * redeem without an opened credential cannot be written. Each effect handles the
 * successor RedeemSuccessorTable names by its type, so a changed table entry fails
 * to compile here. No credential reaches a step, log or fault (FR-022). Custody is
 * written once (D1), so concurrent redeems need no serialization.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { LogPort } from "../ports.js";
import type { AcquiredCredential, AcquisitionFault, DelegatedRedeem, UnreachableCause } from "../domain/capability-authority-contract.js";
import { beginRedeem, custodyBindingOf, decideRedeemStep } from "../domain/delegated-custody.js";
import type {
  CreateRunCustodyCellFn,
  CustodyLogEvent,
  RedeemFaulted,
  RedeemGranted,
  RedeemOutcomeOf,
  RedeemPerformStep,
  RedeemProgressKind,
  RunCustodyCellDeps,
} from "../domain/delegated-custody-contract.js";
import type { RedactedSecret } from "../domain/run-authority-contract.js";
import { federatedGrant } from "./federated-grant.js";

type Redeemed = Result<AcquiredCredential, AcquisitionFault>;

type Redemption = { readonly deps: RunCustodyCellDeps; readonly request: DelegatedRedeem; readonly signal: AbortSignal };

/** Never the store's own error text. */
const STORE_UNREACHABLE: UnreachableCause = { kind: "network" };

/** The custody diagnostics: run id, key id and error kind only. */
const logCustodyEvent =
  (logger: LogPort) =>
  (event: CustodyLogEvent): void =>
    match(event)
      .with({ kind: "custody-unopenable" }, ({ kind, runId, kid }) => logger.warn(kind, { runId, kid }))
      .with({ kind: "custody-revocation-write-failed" }, ({ kind, runId, error }) => logger.error(kind, { runId, error }))
      .exhaustive();

const finish = ({ deps }: Redemption, { log }: RedeemGranted | RedeemFaulted, answer: Redeemed): Redeemed => {
  log.forEach(logCustodyEvent(deps.logger));
  return answer;
};

const faulted = (redemption: Redemption, step: RedeemFaulted): Redeemed => finish(redemption, step, err(step.result.fault));

/** Follows a progress-or-fault successor: `next` performs `P`, a fault ends the redeem. */
const advance = async <P extends RedeemProgressKind>(
  redemption: Redemption,
  step: RedeemPerformStep<P> | RedeemFaulted,
  next: (redemption: Redemption, step: RedeemPerformStep<P>) => Promise<Redeemed>,
): Promise<Redeemed> => (step.kind === "perform" ? next(redemption, step) : faulted(redemption, step));

const revoke = async (redemption: Redemption, { context, progress }: RedeemPerformStep<"revoke">): Promise<Redeemed> => {
  if (redemption.signal.aborted) {
    return faulted(redemption, decideRedeemStep({ context, progress, outcome: { kind: "skipped-aborted" } }));
  }
  const revoked = await redemption.deps.custody.revoke(progress.read, context.nowMs);
  const outcome: RedeemOutcomeOf["revoke"] = revoked.ok ? { kind: revoked.value } : { kind: "store-failed", error: revoked.error.kind };
  return faulted(redemption, decideRedeemStep({ context, progress, outcome }));
};

const redeem = async (redemption: Redemption, { context, progress }: RedeemPerformStep<"redeem">, refresh: RedactedSecret): Promise<Redeemed> => {
  const { deps, request, signal } = redemption;
  const granted = await federatedGrant(deps.mint, progress.held.binding.agentClientId, request.gated, signal, (assertion, audience, bounded) =>
    deps.entra.redeemDelegation(request.identity, assertion, refresh, { audience, permissions: request.permissions }, bounded),
  );
  if (granted.ok) return finish(redemption, decideRedeemStep({ context, progress, outcome: { kind: "redeemed" } }), ok(granted.value));
  return advance(redemption, decideRedeemStep({ context, progress, outcome: { kind: "redeem-failed", fault: granted.error } }), revoke);
};

const open = async (redemption: Redemption, { context, progress }: RedeemPerformStep<"open">): Promise<Redeemed> => {
  const opened = await redemption.deps.cipher.open(progress.held.binding, progress.held.sealed);
  if (!opened.ok) return faulted(redemption, decideRedeemStep({ context, progress, outcome: { kind: "unopenable" } }));
  return redeem(redemption, decideRedeemStep({ context, progress, outcome: { kind: "opened" } }), opened.value);
};

const read = async (redemption: Redemption, { context, progress }: RedeemPerformStep<"read">): Promise<Redeemed> => {
  const { deps } = redemption;
  const got = await deps.custody.get(context.binding);
  if (!got.ok) deps.logger.warn("custody-read-failed", { runId: context.binding.runId, error: got.error.kind });
  const outcome: RedeemOutcomeOf["read"] = got.ok ? got.value : { kind: "store-failed", cause: STORE_UNREACHABLE };
  return advance(redemption, decideRedeemStep({ context, progress, outcome }), open);
};

export const createRunCustodyCell: CreateRunCustodyCellFn = (deps, bound) => {
  const binding = custodyBindingOf(bound);
  return {
    redeem: (request, signal) => advance({ deps, request, signal }, beginRedeem({ binding, nowMs: deps.now() }), read),
  };
};
