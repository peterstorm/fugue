/**
 * Run-start admission, composed (CT-2): the two-pass admission the HTTP
 * boundary calls once per submission, and the re-authorization verifier that
 * shares its signing keys and pass 2 (AD-13, IN-15).
 *
 * admitRunAuthority:
 *   1. pass 1 (planRunAuthority, pure) over the registered DAG's requirements,
 *      its agent mapping and the boot BrokeringNow (IN-21). A refusal is the
 *      answer, in pass 1's total order, with zero egress.
 *   2. Only a verify-delegated step reaches the tenant's signing keys:
 *      verifyEntraUserToken through the injected EntraJwks, then pass 2
 *      (admitDelegatedPresentation, pure) over the presentation.
 *   3. The plan is paired with the run id, the DAG and its owning team into
 *      the AdmittedRun: this module is its only builder. Nothing is
 *      established here; establishment is the lifecycle bracket's.
 *
 * A signing-key outage (transport failure, timeout, a non-200 key set) is not
 * a verdict on the token: the call rejects with it, for the shell to answer as
 * an outage, never as a refusal of the user's token.
 */

import { ok, type Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { agentClientIdForDag, type AgentClientMap } from "../domain/auth.js";
import type { VerifyReauthorizationFn } from "../domain/delegated-custody-contract.js";
import { admitDelegatedPresentation, planReauthorization, planRunAuthority, requirementsOf } from "../domain/run-authority.js";
import type {
  AdmitRunAuthorityFn,
  AdmittedRun,
  AgentMapping,
  AuthorityLegs,
  Brand,
  BrokeringNow,
  EntraJwks,
  EpochMs,
  PendingPlan,
  PresentationRefusal,
  RunAuthorityPlan,
  VerifyDelegatedStep,
} from "../domain/run-authority-contract.js";
import { verifyEntraUserToken } from "./entra-user-token-verifier.js";

/** How long one admission waits for the tenant's signing keys before answering an outage. */
const SIGNING_KEYS_TIMEOUT_MS = 5_000;

type Unbranded<T> = Omit<T, keyof Brand<object, string>>;

/** The one builder: the brand records that pass 1 (and pass 2, for a delegated plan) admitted `plan` for this run. */
const admittedRunOf = (run: Unbranded<AdmittedRun>): AdmittedRun => run as AdmittedRun;

/** The verify-delegated step's presentation, through the signing keys, then pass 2: the user-delegated-pending plan or its refusal. */
const pendingPlanOf = async (
  step: VerifyDelegatedStep,
  jwks: EntraJwks,
  now: () => EpochMs,
): Promise<Result<PendingPlan, PresentationRefusal>> => {
  const presentation = await verifyEntraUserToken(step, jwks, AbortSignal.timeout(SIGNING_KEYS_TIMEOUT_MS));
  return admitDelegatedPresentation(step, presentation, now());
};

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
    const agentClientId = agentClientIdForDag(agentClientMap, registered.id);
    const agent: AgentMapping = agentClientId === undefined ? { kind: "unmapped" } : { kind: "mapped", agentClientId };
    const step = planRunAuthority({ dagId: registered.id, identity, agent, requirements: requirementsOf(registered.dag), brokering, header });
    if (!step.ok) return step;
    const plan = await match(step.value)
      .with({ kind: "decided" }, async ({ plan: decided }): Promise<Result<RunAuthorityPlan, PresentationRefusal>> => ok(decided))
      .with({ kind: "verify-delegated" }, (verify) => pendingPlanOf(verify, jwks, now))
      .exhaustive();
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
    const pending = await pendingPlanOf(plan.value.step, jwks, now);
    return pending.ok ? ok(pending.value.grant) : pending;
  };
