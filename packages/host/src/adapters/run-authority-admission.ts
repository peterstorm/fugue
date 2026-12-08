/**
 * Run-start admission, composed (CT-2): the two-pass admission the HTTP
 * boundary calls once per submission, and the re-authorization verifier that
 * shares its signing keys and pass 2 (AD-13, IN-15).
 *
 * admitRunAuthority:
 *   1. The DAG's agent from AGENT_CLIENT_MAP through agentMappingOf, the one
 *      mapping builder the manifest also reads.
 *   2. admitRunStart (the functional core's one composition): pass 1 over the
 *      registered DAG's requirements, that mapping and the boot BrokeringNow
 *      (IN-21), a refusal answered in pass 1's total order with zero egress;
 *      only a verify-delegated step reaches the tenant's signing keys
 *      (verifyEntraUserToken through the injected EntraJwks), then pass 2.
 *      This shell supplies only the JWKS-backed verifier and the clock.
 *   3. The plan is paired with the run id, the DAG and its owning team into
 *      the AdmittedRun: this module is its only builder. Nothing is
 *      established here; establishment is the lifecycle bracket's.
 *
 * A signing-key outage (transport failure, timeout, a non-200 key set) is not
 * a verdict on the token: the call rejects with it, for the shell to answer as
 * an outage, never as a refusal of the user's token.
 */

import { ok, type DagId, type RunId } from "@fuguejs/framework";
import type { AgentClientMap, Team } from "../domain/auth.js";
import type { VerifyReauthorizationFn } from "../domain/delegated-custody-contract.js";
import {
  admitPresentedStep,
  admitRunStart,
  agentMappingOf,
  planReauthorization,
  requirementsOf,
  type PresentationVerifier,
} from "../domain/run-authority.js";
import type {
  AdmitRunAuthorityFn,
  AdmittedRun,
  AuthorityLegs,
  BrokeringNow,
  EntraJwks,
  EpochMs,
  RunAuthorityPlan,
} from "../domain/run-authority-contract.js";
import { verifyEntraUserToken } from "./entra-user-token-verifier.js";

/** How long one admission waits for the tenant's signing keys before answering an outage. */
const SIGNING_KEYS_TIMEOUT_MS = 5_000;

/**
 * The one builder: the brand records that pass 1 (and pass 2, for a delegated
 * plan) admitted `plan` for this run. AdmittedRun is distributive over its
 * plan, so the one run built here is the arm its plan's kind names.
 */
const admittedRunOf = (run: {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly plan: RunAuthorityPlan;
}): AdmittedRun => run as AdmittedRun;

/** The verify-delegated step's signature check through the tenant's signing keys, bounded by the timeout. */
const signingKeyVerifier =
  (jwks: EntraJwks): PresentationVerifier =>
  (step) =>
    verifyEntraUserToken(step, jwks, AbortSignal.timeout(SIGNING_KEYS_TIMEOUT_MS));

export type RunAuthorityAdmissionDeps = {
  /** The boot BrokeringNow (brokeringOf), the very value the lifecycle's drift check reads (IN-21). */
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
  /** The boot legs: the delegation leg and directory the run-start expectation was built from. */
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
