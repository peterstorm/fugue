/**
 * Run authority (CT-1; AD-5, AD-9, AD-12, AD-13): the pure two-pass run-start
 * planner, the admission it composes, and the plan of a parked run's
 * re-authorization.
 *
 * Pass 1 (planRunAuthority) classifies first and decides every refusal that
 * needs no signature or claim check, in one total order:
 *
 *   capability-unknown → agent-client-unmapped (no agent for the DAG) →
 *   delegated-capability-requires-user → delegated-token-unexpected →
 *   delegation-unconfigured → agent-client-unmapped (an agent the directory
 *   does not hold) → delegated-token-required →
 *   delegated-token-invalid{malformed}
 *
 * delegated-token-unexpected refuses only a run that delegates nothing; the
 * four after it, only a user's delegating run. Its caller-independent half is
 * describeRunAuthority, which the manifest also publishes, so the two never
 * disagree.
 *
 * Only the verify-delegated step sends the shell to the signature check. Pass 2
 * (admitDelegatedPresentation) then decides the signature, the claims (AD-7's
 * order) and the binding. Every pass-1 refusal outranks every pass-2 one.
 *
 * INV-5: every delegated audience comes from delegatedAudienceFor, through the
 * one expectation builder pass 1 and planReauthorization share.
 */

import { err, ok } from "@fuguejs/framework";
import type { DagId, Result } from "@fuguejs/framework";
import { match, P } from "ts-pattern";
import { agentClientIdForDag } from "./auth.js";
import type { AgentClientId, AgentClientMap } from "./auth.js";
import { delegatedAudienceFor, delegationOf } from "./authority-legs.js";
import { boundFromAdmission, boundFromRecord } from "./bound-authority.js";
import { classifyCapabilities } from "./capability-catalog.js";
import type { AgentUnmapped } from "./delegated-custody-contract.js";
import { reauthorizationOpen } from "./delegated-custody.js";
import { validateEntraUserTokenClaims } from "./entra-user-token.js";
import type {
  AdmissionRefusal,
  AdmissionStep,
  AdmitDelegatedPresentationFn,
  AdmittedRun,
  AgentMapping,
  AppAccess,
  BindDelegatedPrincipalFn,
  BoundAuthority,
  BrokeringNow,
  CapabilityRequirement,
  DecidedPlan,
  DelegatedHeader,
  DelegatedPresentation,
  DelegatedTokenExpectation,
  DelegatingAccess,
  DelegatingEntraLeg,
  EntraLeg,
  Initiator,
  PendingPlan,
  PlanReauthorizationFn,
  PlanRefusal,
  PlanRunAuthorityFn,
  PresentationRefusal,
  RecordedRun,
  RedactedSecret,
  RequirementRef,
  RunAccess,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityInput,
  RunAuthorityPlan,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
  VerifyDelegatedStep,
} from "./run-authority-contract.js";
import type { EpochMs, NonEmptyArray } from "./primitives.js";
import { notBrokeredNames, resolveAccess, unbrokeredAccessOf } from "./run-access.js";

const initiatorOf = (identity: Extract<RunAuthorityIdentity, { readonly kind: "user" }>): Initiator => ({
  realmSub: identity.sub,
  entra: identity.entra,
});

// ── The delegated-token expectation (INV-5) ──────────────────────────────────

/** The one builder of a DelegatedTokenExpectation, shared by pass 1 and planReauthorization. */
const expectationFor = (leg: DelegatingEntraLeg, agent: AgentClientId): Result<DelegatedTokenExpectation, AgentUnmapped> => {
  const audience = delegatedAudienceFor(leg.directory, agent);
  if (!audience.ok) return audience;
  const { clients, scope } = leg.delegation;
  return ok({ tenant: leg.directory.tenant, audience: audience.value, clients, scope } as DelegatedTokenExpectation);
};

type MalformedHeader = { readonly kind: "delegated-token-invalid"; readonly reason: "malformed" };

/** The token a run needing delegation presents: `required` when absent, malformed when unparseable. */
const presentedToken = <R>(header: DelegatedHeader, required: R): Result<RedactedSecret, R | MalformedHeader> =>
  match<DelegatedHeader, Result<RedactedSecret, R | MalformedHeader>>(header)
    .with({ kind: "absent" }, () => err(required))
    .with({ kind: "malformed" }, () => err({ kind: "delegated-token-invalid", reason: "malformed" }))
    .with({ kind: "present" }, ({ token }) => ok(token))
    .exhaustive();

const verifyStepOf = (
  token: RedactedSecret,
  expect: DelegatedTokenExpectation,
  pending: VerifyDelegatedStep["pending"],
): VerifyDelegatedStep => ({ kind: "verify-delegated", token, expect, pending });

// ── Pass 1 ───────────────────────────────────────────────────────────────────

type Planned = Result<AdmissionStep, PlanRefusal>;

const decided = (plan: DecidedPlan): Planned => ok({ kind: "decided", plan });

/** A run needing no delegation: decided, or refused for carrying a delegated token anyway (FR-036). */
const decideWithoutDelegation = (header: DelegatedHeader, plan: DecidedPlan): Planned =>
  header.kind === "absent" ? decided(plan) : err({ kind: "delegated-token-unexpected" });

/** An unbrokered host (FR-018): no catalog, no agent, every requirement passed through. */
const planUnbrokered = ({ identity, requirements, header }: RunAuthorityInput): Planned =>
  decideWithoutDelegation(header, {
    kind: "unbrokered",
    principal: identity.kind === "user" ? { kind: "user", initiator: initiatorOf(identity) } : { kind: "agent" },
    access: unbrokeredAccessOf(requirements),
  });

/** An app-only run acts as the agent, attributed to its initiator when a user started it (FR-020). */
const planApp = ({ identity, header }: RunAuthorityInput, agentClientId: AgentClientId, access: AppAccess): Planned =>
  decideWithoutDelegation(
    header,
    identity.kind === "user"
      ? { kind: "user-app", agentClientId, initiator: initiatorOf(identity), access }
      : { kind: "agent", agentClientId, access },
  );

// ── What admission decides before it reads the caller ───────────────────────

type Brokered = Extract<BrokeringNow, { readonly kind: "brokered" }>;

/**
 * The agent a DAG runs as: mapped only by the DAG's own AGENT_CLIENT_MAP entry
 * (never an inherited prototype name), never a default. Admission and the
 * manifest both read it here, so they never disagree.
 */
export const agentMappingOf = (agentClientMap: AgentClientMap, dagId: DagId): AgentMapping => {
  const agentClientId = agentClientIdForDag(agentClientMap, dagId);
  return agentClientId === undefined ? { kind: "unmapped" } : { kind: "mapped", agentClientId };
};

/** The refusals pass 1 decides before the run's access, whoever calls: an unknown capability, then a DAG with no agent. */
export type DescribedRefusal = Extract<PlanRefusal, { readonly kind: "capability-unknown" | "agent-client-unmapped" }>;

/**
 * Whether a delegating run's token can be checked, in admission's order: the
 * delegation leg (D4), then the agent's audience (INV-5). An unready answer
 * carries the refusal admission returns a user for it.
 */
export type DelegationReadiness =
  | { readonly kind: "unconfigured"; readonly refusal: Extract<PlanRefusal, { readonly kind: "delegation-unconfigured" }> }
  | {
      readonly kind: "agent-unmapped";
      readonly leg: DelegatingEntraLeg;
      readonly refusal: Extract<PlanRefusal, { readonly kind: "agent-client-unmapped" }>;
    }
  | { readonly kind: "ready"; readonly leg: DelegatingEntraLeg; readonly expect: DelegatedTokenExpectation };

type DescribedRun<A extends RunAccess> = {
  readonly agentClientId: AgentClientId;
  /** The brokered requirements in inventory order, each under the scope the catalog minted. */
  readonly brokered: readonly CapabilityRequirement[];
  readonly access: A;
};

/** A brokered run as far as admission decides it before the caller. */
export type RunAuthorityDescription =
  | ({ readonly kind: "app" } & DescribedRun<AppAccess>)
  | ({
      readonly kind: "delegating";
      readonly delegated: NonEmptyArray<RequirementRef>;
      readonly delegation: DelegationReadiness;
    } & DescribedRun<DelegatingAccess>);

const requirementRefOf = ({ nodeId, scope }: CapabilityRequirement): RequirementRef => ({ nodeId, capability: scope.name });

const readinessOf = (entra: EntraLeg, agentClientId: AgentClientId, dagId: DagId): DelegationReadiness => {
  const delegation = delegationOf(entra);
  if (delegation.kind === "unavailable") return { kind: "unconfigured", refusal: { kind: "delegation-unconfigured", missing: delegation.missing } };
  const { leg } = delegation;
  const expect = expectationFor(leg, agentClientId);
  return expect.ok
    ? { kind: "ready", leg, expect: expect.value }
    : { kind: "agent-unmapped", leg, refusal: { kind: "agent-client-unmapped", dagId } };
};

/**
 * Pass 1 on a brokered host up to the caller, in its one decision order:
 * classify (capability-unknown outranks all), the DAG's agent, the access,
 * then for a delegating access the leg and the audience.
 */
export const describeRunAuthority = (
  input: Pick<RunAuthorityInput, "dagId" | "agent" | "requirements">,
  brokering: Brokered,
): Result<RunAuthorityDescription, DescribedRefusal> => {
  const classified = classifyCapabilities(brokering.catalog, input.requirements);
  if (!classified.ok) return err({ kind: "capability-unknown", capabilities: classified.error });
  if (input.agent.kind === "unmapped") return err({ kind: "agent-client-unmapped", dagId: input.dagId });
  const { agentClientId } = input.agent;
  const brokered = classified.value;
  const resolved = resolveAccess(brokered, notBrokeredNames(input.requirements, brokered));
  if (resolved.kind === "app") return ok({ kind: "app", agentClientId, brokered, access: resolved.access });
  const [first, ...rest] = resolved.delegated;
  return ok({
    kind: "delegating",
    agentClientId,
    brokered,
    access: resolved.access,
    delegated: [requirementRefOf(first), ...rest.map(requirementRefOf)],
    delegation: readinessOf(brokering.entra, agentClientId, input.dagId),
  });
};

/** A run whose access delegates: only a user, only over a ready delegation, only with a token to verify. */
const planDelegating = (input: RunAuthorityInput, run: Extract<RunAuthorityDescription, { readonly kind: "delegating" }>): Planned => {
  const { identity, header } = input;
  const { agentClientId, access, delegated, delegation } = run;
  if (identity.kind !== "user") return err({ kind: "delegated-capability-requires-user", ...delegated[0] });
  if (delegation.kind !== "ready") return err(delegation.refusal);
  const { expect } = delegation;
  const token = presentedToken(header, { kind: "delegated-token-required", requirements: delegated, audience: expect.audience } as const);
  if (!token.ok) return token;
  return ok(verifyStepOf(token.value, expect, { agentClientId, initiator: initiatorOf(identity), access }));
};

const planBrokered = (input: RunAuthorityInput, brokering: Brokered): Planned => {
  const described = describeRunAuthority(input, brokering);
  if (!described.ok) return described;
  const run = described.value;
  return run.kind === "app" ? planApp(input, run.agentClientId, run.access) : planDelegating(input, run);
};

/** Pass 1 (AD-5): every static refusal, or the decided plan, or the one verify step. */
export const planRunAuthority: PlanRunAuthorityFn = (input) =>
  input.brokering.kind === "unbrokered" ? planUnbrokered(input) : planBrokered(input, input.brokering);

// ── Pass 2 ───────────────────────────────────────────────────────────────────

/** FR-009: the same person iff the realm token's Entra oid and tid equal the verified token's. */
export const bindDelegatedPrincipal: BindDelegatedPrincipalFn = (realm, verified) => {
  if (verified.principal.oid !== realm.oid) return err({ kind: "identity-binding-mismatch", field: "oid" });
  if (verified.principal.tid !== realm.tid) return err({ kind: "identity-binding-mismatch", field: "tid" });
  return ok(realm);
};

export const admitDelegatedPresentation: AdmitDelegatedPresentationFn = (step, presentation, nowMs) => {
  if (presentation.kind === "signature-rejected") return err({ kind: "delegated-token-invalid", reason: presentation.reason });
  const claims = validateEntraUserTokenClaims(presentation.claims, step.expect, nowMs);
  if (!claims.ok) return claims;
  const bound = bindDelegatedPrincipal(step.pending.initiator.entra, claims.value);
  if (!bound.ok) return bound;
  const grant = { token: step.token, claims: claims.value } as VerifiedDelegationGrant;
  return ok({ kind: "user-delegated-pending", ...step.pending, grant });
};

// ── The composed admission ───────────────────────────────────────────────────

/** The signature check a verify-delegated step goes to. A signing-key outage rejects; it is never a verdict on the token. */
export type PresentationVerifier = (step: VerifyDelegatedStep) => Promise<DelegatedPresentation>;

/** The verifier on one verify-delegated step, then pass 2 at the instant the verifier answered. */
export const admitPresentedStep = async (
  step: VerifyDelegatedStep,
  verify: PresentationVerifier,
  now: () => EpochMs,
): Promise<Result<PendingPlan, PresentationRefusal>> => {
  const presentation = await verify(step);
  return admitDelegatedPresentation(step, presentation, now());
};

/** Run-start admission composed (AD-5, FR-007): only the verify-delegated step reaches `verify`. */
export const admitRunStart = async (
  input: RunAuthorityInput,
  verify: PresentationVerifier,
  now: () => EpochMs,
): Promise<Result<RunAuthorityPlan, AdmissionRefusal>> => {
  const step = planRunAuthority(input);
  if (!step.ok) return step;
  return step.value.kind === "decided" ? ok(step.value.plan) : admitPresentedStep(step.value, verify, now);
};

// ── Binding a run id ─────────────────────────────────────────────────────────

export type AdmissionBinding =
  | { readonly kind: "bound"; readonly bound: BoundAuthority<Exclude<RunAuthority, { readonly kind: "user-delegated" }>> }
  | { readonly kind: "pending"; readonly admitted: AdmittedRun<PendingPlan> };

/** A decided plan is its own authority; a pending one awaits establishment. */
export const bindAdmission = (admitted: AdmittedRun): AdmissionBinding =>
  match<AdmittedRun, AdmissionBinding>(admitted)
    .with({ plan: { kind: "user-delegated-pending" } }, (pending) => ({ kind: "pending", admitted: pending }))
    .with({ plan: { kind: P.union("unbrokered", "agent", "user-app") } }, (decided) => ({ kind: "bound", bound: boundFromAdmission(decided) }))
    .exhaustive();

type DelegatedRecordBound = Result<BoundAuthority<UserDelegatedAuthority>, { readonly kind: "record-not-delegated" }>;

/** An awaiting record's narrowing: Err is a corrupt record, never a cast. */
export const delegatedBoundOf = (record: RecordedRun): DelegatedRecordBound =>
  match<BoundAuthority, DelegatedRecordBound>(boundFromRecord(record))
    .with({ authority: { kind: "user-delegated" } }, (delegated) => ok(delegated))
    .with({ authority: { kind: P.union("unbrokered", "agent", "user-app") } }, () => err({ kind: "record-not-delegated" }))
    .exhaustive();

// ── Re-authorization (AD-13) ─────────────────────────────────────────────────

/** The recorded initiator must present again: the same realm user, with the same Entra oid and tid. */
const initiatorMismatchOf = (initiator: Initiator, identity: RunAuthorityIdentity): "identity" | "oid" | "tid" | undefined => {
  if (identity.kind !== "user" || identity.sub !== initiator.realmSub) return "identity";
  if (identity.entra.oid !== initiator.entra.oid) return "oid";
  return identity.entra.tid === initiator.entra.tid ? undefined : "tid";
};

export const planReauthorization: PlanReauthorizationFn = (bound, identity, header, legs, nowMs) => {
  const { agentClientId, initiator, access, delegation: window } = bound.authority;
  const mismatch = initiatorMismatchOf(initiator, identity);
  if (mismatch !== undefined) return err({ kind: "reauthorization-initiator-mismatch", field: mismatch });
  if (!reauthorizationOpen(window, nowMs)) return err({ kind: "reauthorization-window-closed" });
  const delegation = delegationOf(legs.entra);
  if (delegation.kind === "unavailable") return err({ kind: "delegation-unconfigured", missing: delegation.missing });
  const expect = expectationFor(delegation.leg, agentClientId);
  if (!expect.ok) return err({ kind: "reauthorization-agent-unmapped" });
  const token = presentedToken(header, { kind: "reauthorization-token-required", audience: expect.value.audience } as const);
  if (!token.ok) return token;
  return ok({ kind: "verify", step: verifyStepOf(token.value, expect.value, { agentClientId, initiator, access }) });
};
