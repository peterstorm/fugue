/**
 * Run-start admission (CT-2): the two-pass admission the HTTP boundary calls
 * once per submission, and the re-authorization verifier that shares its
 * signing keys and pass 2 (AD-13, IN-15).
 *
 * admitRunStart (the functional core) runs pass 1 over the DAG's requirements,
 * its AGENT_CLIENT_MAP mapping and the boot BrokeringNow (IN-21) with zero
 * egress; only a verify-delegated step reaches the tenant's signing keys, then
 * pass 2. This module is AdmittedRun's only builder; nothing is established
 * here.
 *
 * A signing-key outage is not a verdict on the token: the call rejects, for
 * the shell to answer as an outage, never as a refusal of the user's token.
 */

import { ok } from "@fuguejs/framework";
import type { AgentClientMap } from "../domain/auth.js";
import type { VerifyReauthorizationFn } from "../domain/delegated-custody-contract.js";
import {
  admitPresentedStep,
  admitRunStart,
  agentMappingOf,
  planReauthorization,
  type PresentationVerifier,
} from "../domain/run-authority.js";
import { requirementsOf } from "../domain/run-authority-views.js";
import type {
  AdmitRunAuthorityFn,
  AdmittedRun,
  AdmittedRunFields,
  AuthorityLegs,
  BrokeringNow,
  EntraJwks,
} from "../domain/run-authority-contract.js";
import type { EpochMs } from "../domain/primitives.js";
import { verifyEntraUserToken } from "./entra-user-token-verifier.js";

const SIGNING_KEYS_TIMEOUT_MS = 5_000;

/** The one builder: the brand records that pass 1 (and pass 2, if delegated) admitted `plan` for this run. */
const admittedRunOf = (run: AdmittedRunFields): AdmittedRun => run as AdmittedRun;

const signingKeyVerifier =
  (jwks: EntraJwks): PresentationVerifier =>
  (step) =>
    verifyEntraUserToken(step, jwks, AbortSignal.timeout(SIGNING_KEYS_TIMEOUT_MS));

export type RunAuthorityAdmissionDeps = {
  /** The very value the lifecycle's drift check reads (IN-21). */
  readonly brokering: BrokeringNow;
  /** AGENT_CLIENT_MAP: a DAG with no own entry is agent-client-unmapped, never a default. */
  readonly agentClientMap: AgentClientMap;
  readonly jwks: EntraJwks;
  readonly now: () => EpochMs;
};

export const createRunAuthorityAdmission =
  ({ brokering, agentClientMap, jwks, now }: RunAuthorityAdmissionDeps): AdmitRunAuthorityFn =>
  async (identity, registered, header, runId) => {
    const agent = agentMappingOf(agentClientMap, registered.id);
    const input = { dagId: registered.id, identity, agent, requirements: requirementsOf(registered.dag), brokering, header };
    const plan = await admitRunStart(input, signingKeyVerifier(jwks), now);
    if (!plan.ok) return plan;
    return ok(admittedRunOf({ runId, dagId: registered.id, ownerTeam: registered.team, plan: plan.value }));
  };

export type ReauthorizationVerifierDeps = {
  readonly legs: AuthorityLegs;
  /** The same resolver admission reads, so both paths check one set of signing keys. */
  readonly jwks: EntraJwks;
  readonly now: () => EpochMs;
};

/**
 * AD-13: planReauthorization's static refusals before any key is fetched, then
 * the run-start verifier and pass 2 unchanged, answering the fresh grant.
 */
export const createReauthorizationVerifier =
  ({ legs, jwks, now }: ReauthorizationVerifierDeps): VerifyReauthorizationFn =>
  async (bound, identity, header) => {
    const plan = planReauthorization(bound, identity, header, legs, now());
    if (!plan.ok) return plan;
    const pending = await admitPresentedStep(plan.value.step, signingKeyVerifier(jwks), now);
    return pending.ok ? ok(pending.value.grant) : pending;
  };
