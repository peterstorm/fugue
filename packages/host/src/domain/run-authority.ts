/**
 * Run authority (CT-1; AD-5, AD-9, AD-12, AD-13): the pure two-pass run-start
 * planner and the run's access, the per-run mode resolution it admits.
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
 * Two rules are read here and never re-derived:
 *
 *   - INV-2: every mode (and a delegated capability's permissions, ADR-0106)
 *     comes from the catalog owner via grantOf; the mint path reads the
 *     admitted access only, through routeRequirement.
 *   - INV-5: every delegated audience comes from delegatedAudienceFor, through
 *     the one expectation builder pass 1 and planReauthorization share.
 *
 * The run's access is built only here and keeps its three name sets disjoint:
 * the app map, the delegated map and the names passed through.
 * parseRunAuthority refuses every stored record no admission could build.
 */

import { err, ok, runtimeNodeInventory, type DagDef, type DagId, type Result } from "@fuguejs/framework";
import { match, P } from "ts-pattern";
import { z } from "zod";
import { agentClientIdForDag, parseAgentClientId, type AgentClientId, type AgentClientMap } from "./auth.js";
import { delegatedAudienceFor, delegationOf } from "./authority-legs.js";
import { boundFromAdmission, boundFromRecord } from "./bound-authority.js";
import {
  admittedCapabilityFrom,
  admittedCapabilityOf,
  classifyCapabilities,
  classifyCapability,
  grantOf,
  inBrokeredNamespace,
  parseCapabilityName,
  parseDelegatedPermissions,
  resourceOf,
  type AuthorityGrant,
  type CapabilityClass,
} from "./capability-catalog.js";
import type { AgentUnmapped } from "./delegated-custody-contract.js";
import { parseDelegationWindow, reauthorizationOpen } from "./delegated-custody.js";
import { parseEntraPrincipal } from "./entra-guid.js";
import { validateEntraUserTokenClaims } from "./entra-user-token.js";
import { frozenMapOf, frozenSetOf } from "./frozen-collections.js";
import { parseRealmSubject } from "./jwt-validation.js";
import type {
  AccessEntry,
  AccessOfFn,
  AdmissionRefusal,
  AdmissionStep,
  AdmitDelegatedPresentationFn,
  AdmittedAccess,
  AdmittedCapability,
  AdmittedRun,
  AgentMapping,
  AppAccess,
  AuthorityChange,
  AuthorityMode,
  BindDelegatedPrincipalFn,
  BoundAuthority,
  Brand,
  BrokeredNamespaces,
  BrokeringNow,
  CapabilityRequirement,
  CapabilityScope,
  CheckAdmittedAuthorityFn,
  DecidedPlan,
  DelegatedHeader,
  DelegatedPermissions,
  DelegatedPresentation,
  DelegatedTokenExpectation,
  DelegatingAccess,
  DelegatingEntraLeg,
  EntraLeg,
  EpochMs,
  ExecutesAsOfFn,
  Initiator,
  NonEmptyArray,
  NonEmptyReadonlyMap,
  OriginOfFn,
  ParseRunAccessFn,
  PendingPlan,
  PlanReauthorizationFn,
  PlanRefusal,
  PlanRunAuthorityFn,
  PresentationRefusal,
  RawCapabilityRequirement,
  RecordedRun,
  RedactedSecret,
  RequirementRef,
  RequirementRoute,
  RouteRequirementFn,
  RunAccess,
  RunAuthority,
  RunAuthorityIdentity,
  RunAuthorityInput,
  RunAuthorityPlan,
  UnbrokeredAccess,
  UnbrokeredAccessOfFn,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
  VerifyDelegatedStep,
} from "./run-authority-contract.js";

// ── Small shared pieces ──────────────────────────────────────────────────────

/** A branded value minus its brand, arm by arm (a plain Omit over a union would merge the arms). */
export type Unbranded<T> = T extends unknown ? Omit<T, keyof Brand<object, string>> : never;

/** `xs`, which its caller's type proves non-empty; an empty one is a defect. */
const atLeastOne = <T>(xs: readonly T[]): NonEmptyArray<T> => {
  const [first, ...rest] = xs;
  if (first === undefined) throw new Error("invariant: a list its type proves non-empty is empty");
  return [first, ...rest];
};

/** Code-unit order: the same on every host, unlike a locale comparison. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sortedNames = (entries: ReadonlyMap<string, unknown>): string[] => [...entries.keys()].sort(byCodeUnit);

const initiatorOf = (identity: Extract<RunAuthorityIdentity, { readonly kind: "user" }>): Initiator => ({
  realmSub: identity.sub,
  entra: identity.entra,
});

// ── The run's access (built and read only here) ──────────────────────────────

type AppEntries = ReadonlyMap<string, AccessEntry<"app">>;
type DelegatedEntries = ReadonlyMap<string, AccessEntry<"delegated">>;
type NonEmptyDelegatedEntries = NonEmptyReadonlyMap<string, AccessEntry<"delegated">>;

const NO_DELEGATED: DelegatedEntries = frozenMapOf(new Map());

/** AD-12: no name twice across the app map, the delegated map and the names passed through. */
const namesDisjoint = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): boolean => {
  const names = [...app.keys(), ...delegated.keys(), ...passThrough];
  return new Set(names).size === names.length;
};

/** IN-4: every entry keyed by its own capability's name. */
const keyedByOwnName = (app: AppEntries, delegated: DelegatedEntries): boolean =>
  [...app, ...delegated].every(([name, entry]) => entry.capability.name === name);

/**
 * The RunAccess brand's invariant, held by its constructors: an inconsistent
 * access is a defect, never a value routeRequirement would resolve by map
 * precedence. parseRunAccess refuses an inconsistent record before building.
 */
const assertConsistentAccess = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): void => {
  if (!namesDisjoint(app, delegated, passThrough) || !keyedByOwnName(app, delegated)) {
    throw new Error("invariant: a run's access names a capability twice or under another capability's name");
  }
};

/** Frozen copies, so neither the builder's alias nor any holder can break the invariant after it was checked. */
const appAccessOf = (app: AppEntries, passThrough: ReadonlySet<string>): AppAccess => {
  assertConsistentAccess(app, NO_DELEGATED, passThrough);
  return Object.freeze({ kind: "app", app: frozenMapOf(app), passThrough: frozenSetOf(passThrough) }) as AppAccess;
};

const delegatingAccessOf = (app: AppEntries, delegated: NonEmptyDelegatedEntries, passThrough: ReadonlySet<string>): DelegatingAccess => {
  assertConsistentAccess(app, delegated, passThrough);
  const delegatedCopy = frozenMapOf(delegated) as NonEmptyDelegatedEntries;
  return Object.freeze({ kind: "delegating", delegated: delegatedCopy, app: frozenMapOf(app), passThrough: frozenSetOf(passThrough) }) as DelegatingAccess;
};

/** Delegating iff a delegated entry exists, so a delegating access's map is never empty. */
const runAccessOf = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): RunAccess =>
  delegated.size === 0 ? appAccessOf(app, passThrough) : delegatingAccessOf(app, delegated as NonEmptyDelegatedEntries, passThrough);

type DelegatedRequirement = { readonly requirement: CapabilityRequirement; readonly permissions: DelegatedPermissions };

/**
 * The requirements under each mode the owner answers (INV-2), in inventory
 * order. grantOf is read once per requirement, so a delegated requirement's
 * permissions come from the read that made it delegated.
 */
const requirementsByMode = (
  requirements: readonly CapabilityRequirement[],
): { readonly app: readonly CapabilityRequirement[]; readonly delegated: readonly DelegatedRequirement[] } => {
  const app: CapabilityRequirement[] = [];
  const delegated: DelegatedRequirement[] = [];
  for (const requirement of requirements) {
    match<AuthorityGrant, void>(grantOf(requirement.scope))
      .with({ mode: "app" }, () => app.push(requirement))
      .with({ mode: "delegated" }, ({ permissions }) => delegated.push({ requirement, permissions }))
      .exhaustive();
  }
  return { app, delegated };
};

const appEntriesOf = (requirements: readonly CapabilityRequirement[]): AppEntries =>
  new Map(requirements.map(({ scope }) => [scope.name, { mode: "app", capability: admittedCapabilityOf(scope) }] as const));

const delegatedEntriesOf = (delegated: NonEmptyArray<DelegatedRequirement>): NonEmptyDelegatedEntries => {
  const entries: ReadonlyMap<string, AccessEntry<"delegated">> = new Map(
    delegated.map(({ requirement: { scope }, permissions }) => [scope.name, { mode: "delegated", capability: admittedCapabilityOf(scope), permissions }]),
  );
  return entries as NonEmptyDelegatedEntries;
};

type ResolvedAccess =
  | { readonly kind: "app"; readonly access: AppAccess }
  | { readonly kind: "delegating"; readonly access: DelegatingAccess; readonly delegated: NonEmptyArray<CapabilityRequirement> };

const resolveAccess = (requirements: readonly CapabilityRequirement[], passThrough: ReadonlySet<string>): ResolvedAccess => {
  const byMode = requirementsByMode(requirements);
  const app = appEntriesOf(byMode.app);
  const [first, ...rest] = byMode.delegated;
  if (first === undefined) return { kind: "app", access: appAccessOf(app, passThrough) };
  const delegated: NonEmptyArray<DelegatedRequirement> = [first, ...rest];
  return {
    kind: "delegating",
    access: delegatingAccessOf(app, delegatedEntriesOf(delegated), passThrough),
    delegated: [first.requirement, ...rest.map(({ requirement }) => requirement)],
  };
};

export const accessOf: AccessOfFn = (requirements) => resolveAccess(requirements, new Set()).access;

export const unbrokeredAccessOf: UnbrokeredAccessOfFn = (requirements) =>
  unbrokeredAccessWith(new Set(requirements.map(({ capability }) => capability)));

const unbrokeredAccessWith = (passThrough: ReadonlySet<string>): UnbrokeredAccess =>
  Object.freeze({ kind: "unbrokered", passThrough: frozenSetOf(passThrough) }) as UnbrokeredAccess;

const notBrokeredNames = (
  requirements: readonly RawCapabilityRequirement[],
  brokered: readonly CapabilityRequirement[],
): ReadonlySet<string> => {
  const scoped: ReadonlySet<string> = new Set(brokered.map(({ scope }) => scope.name));
  return new Set(requirements.map(({ capability }) => capability).filter((name) => !scoped.has(name)));
};

const admittedEntryOf = (access: AdmittedAccess, name: string): AccessEntry<AuthorityMode> | undefined => {
  if (access.kind === "unbrokered") return undefined;
  return access.app.get(name) ?? (access.kind === "delegating" ? access.delegated.get(name) : undefined);
};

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

// ── Execution views ──────────────────────────────────────────────────────────

/** The only RunAuthority → InvocationOrigin derivation (CT-4). */
export const originOf: OriginOfFn = (run) =>
  run.kind === "agent"
    ? { kind: "agent", agentClientId: run.agentClientId }
    : { kind: "user", sub: run.initiator.realmSub, agentClientId: run.agentClientId };

/** AD-9: who a run acts as, per capability; delegating exactly when the access is. */
export const executesAsOf: ExecutesAsOfFn = (authority) => {
  if (authority.kind === "unbrokered") return { kind: "unbrokered" };
  const agent = authority.agentClientId;
  const asAgent = sortedNames(authority.access.app);
  if (authority.kind !== "user-delegated") return { kind: "app", agent, asAgent };
  const capabilities = atLeastOne(sortedNames(authority.access.delegated));
  return { kind: "delegating", agent, asAgent, onBehalfOf: { initiator: authority.initiator, capabilities } };
};

/** Outer nodes, then each map's children. */
export const requirementsOf = (dag: Pick<DagDef, "nodes">): readonly RawCapabilityRequirement[] =>
  runtimeNodeInventory(dag).nodes.flatMap((node) => node.requires.map((capability): RawCapabilityRequirement => ({ nodeId: node.id, capability })));

// ── The mint path's routing ──────────────────────────────────────────────────

function route(access: AppAccess, brokered: BrokeredNamespaces, name: string): Exclude<RequirementRoute, { readonly kind: "delegated" }>;
function route(access: RunAccess, brokered: BrokeredNamespaces, name: string): RequirementRoute;
function route(access: RunAccess, brokered: BrokeredNamespaces, name: string): RequirementRoute {
  const entry = admittedEntryOf(access, name);
  if (entry !== undefined) {
    return entry.mode === "app"
      ? { kind: "app", capability: entry.capability }
      : { kind: "delegated", capability: entry.capability, permissions: entry.permissions };
  }
  return inBrokeredNamespace(brokered, name) ? { kind: "refused-not-admitted", capability: name } : { kind: "pass-through" };
}

/** By the admitted access only, failing closed on a brokered name it lacks (NFR-010). */
export const routeRequirement: RouteRequirementFn = route;

// ── The resume-slice drift check (AD-12, IN-22) ──────────────────────────────

const NOT_BROKERED: CapabilityClass = { kind: "not-brokered" };

const classifiedNow = (now: BrokeringNow, name: string): CapabilityClass =>
  now.kind === "unbrokered" ? NOT_BROKERED : classifyCapability(now.catalog, name);

/** Canonical permission lists (sorted, no repeat) name the same permissions iff equal element by element. */
const samePermissions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((permission, i) => permission === b[i]);

const grantDriftOf = (name: string, entry: AccessEntry<AuthorityMode>, grant: AuthorityGrant): readonly AuthorityChange[] => {
  if (entry.mode !== grant.mode) return [{ capability: name, change: "mode-changed" }];
  if (entry.mode === "app" || grant.mode === "app" || samePermissions(entry.permissions, grant.permissions)) return [];
  return [{ capability: name, change: "permissions-changed", from: entry.permissions, to: grant.permissions }];
};

const driftOf = (name: string, entry: AccessEntry<AuthorityMode>, scope: CapabilityScope): readonly AuthorityChange[] => {
  const from = entry.capability.resource;
  const to = resourceOf(scope);
  return [
    ...grantDriftOf(name, entry, grantOf(scope)),
    ...(to === from ? [] : [{ capability: name, change: "resource-changed", from, to } as const]),
  ];
};

/** A name neither admitted nor passed through is routeRequirement's concern, not drift. */
const changesOf = (access: AdmittedAccess, now: BrokeringNow, name: string): readonly AuthorityChange[] => {
  const current = classifiedNow(now, name);
  const entry = admittedEntryOf(access, name);
  if (entry !== undefined) {
    return current.kind === "brokered" ? driftOf(name, entry, current.scope) : [{ capability: name, change: "removed" }];
  }
  return access.passThrough.has(name) && current.kind !== "not-brokered" ? [{ capability: name, change: "newly-brokered" }] : [];
};

export const checkAdmittedAuthority: CheckAdmittedAuthorityFn = (access, now, requirements) => {
  const names = [...new Set(requirements.map(({ capability }) => capability))].sort(byCodeUnit);
  const [first, ...rest] = names.flatMap((name) => changesOf(access, now, name));
  return first === undefined ? ok(undefined) : err({ kind: "authority-changed", changes: [first, ...rest] });
};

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

// ── The run-store boundary: wire form and parsers ────────────────────────────

const capabilityWireSchema = z.strictObject({ name: z.string(), resource: z.enum(["graph", "dynamics"]) });

const appEntryWireSchema = z.strictObject({ mode: z.literal("app"), capability: capabilityWireSchema });
const delegatedEntryWireSchema = z.strictObject({
  mode: z.literal("delegated"),
  capability: capabilityWireSchema,
  permissions: z.array(z.string()),
});

const appEntriesSchema = z.array(z.tuple([z.string(), appEntryWireSchema]));
const delegatedEntriesSchema = z.array(z.tuple([z.string(), delegatedEntryWireSchema]));
const passThroughSchema = z.array(z.string());

const accessWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unbrokered"), passThrough: passThroughSchema }),
  z.strictObject({ kind: z.literal("app"), app: appEntriesSchema, passThrough: passThroughSchema }),
  z.strictObject({ kind: z.literal("delegating"), app: appEntriesSchema, delegated: delegatedEntriesSchema.min(1), passThrough: passThroughSchema }),
]);

export type RunAccessWire = z.input<typeof accessWireSchema>;
type CapabilityWire = z.output<typeof capabilityWireSchema>;
type AppEntryWire = z.output<typeof appEntryWireSchema>;
type DelegatedEntryWire = z.output<typeof delegatedEntryWireSchema>;

const capabilityWireOf = ({ name, resource }: AdmittedCapability): CapabilityWire => ({ name, resource });

const appEntriesWireOf = (entries: AppEntries): [string, AppEntryWire][] =>
  [...entries].map(([name, { capability }]) => [name, { mode: "app", capability: capabilityWireOf(capability) }]);

const delegatedEntriesWireOf = (entries: DelegatedEntries): [string, DelegatedEntryWire][] =>
  [...entries].map(([name, { capability, permissions }]) => [
    name,
    { mode: "delegated", capability: capabilityWireOf(capability), permissions: [...permissions] },
  ]);

export const serializeRunAccess = (access: AdmittedAccess): RunAccessWire => {
  const passThrough = [...access.passThrough];
  if (access.kind === "unbrokered") return { kind: "unbrokered", passThrough };
  const app = appEntriesWireOf(access.app);
  return access.kind === "app"
    ? { kind: "app", app, passThrough }
    : { kind: "delegating", app, delegated: delegatedEntriesWireOf(access.delegated), passThrough };
};

/** The name is read back through the catalog grammar, so the brand means the same as on admission's path. */
const admittedFromWire = ({ name, resource }: CapabilityWire): AdmittedCapability | undefined => {
  const parsed = parseCapabilityName(name);
  return parsed.ok ? admittedCapabilityFrom(parsed.value, resource) : undefined;
};

/**
 * Which check refused a stored access (IN-30): a check, never a value.
 *
 *   - access-shape: not an access record (an unknown kind, mode or resource, a
 *     missing or extra field, an empty delegated map);
 *   - access-capability-name: a capability name outside the catalog grammar;
 *   - access-permissions: a delegated entry's permissions no admission could
 *     have written: empty, outside the permission grammar, or not in the
 *     canonical order without repeats parseDelegatedPermissions gives (ADR-0106);
 *   - access-name-repeated: a name twice, in one map, across the maps or with
 *     the names passed through (AD-12);
 *   - access-key-mismatch: an entry keyed by another capability's name (IN-4).
 */
export type AccessCorruptReason =
  | "access-shape"
  | "access-capability-name"
  | "access-permissions"
  | "access-name-repeated"
  | "access-key-mismatch";

type EntryCorruptReason = Extract<AccessCorruptReason, "access-capability-name" | "access-permissions">;

/** A stored permission list, only as admission wrote it: already in canonical form. */
const permissionsFromWire = (wire: readonly string[]): DelegatedPermissions | undefined => {
  const parsed = parseDelegatedPermissions(wire);
  return parsed.ok && samePermissions(parsed.value, wire) ? parsed.value : undefined;
};

const appEntryFromWire = ({ capability }: AppEntryWire): Result<AccessEntry<"app">, EntryCorruptReason> => {
  const admitted = admittedFromWire(capability);
  return admitted === undefined ? err("access-capability-name") : ok({ mode: "app", capability: admitted });
};

const delegatedEntryFromWire = ({ capability, permissions }: DelegatedEntryWire): Result<AccessEntry<"delegated">, EntryCorruptReason> => {
  const admitted = admittedFromWire(capability);
  if (admitted === undefined) return err("access-capability-name");
  const parsed = permissionsFromWire(permissions);
  return parsed === undefined ? err("access-permissions") : ok({ mode: "delegated", capability: admitted, permissions: parsed });
};

const entriesFromWire = <W, E>(
  entries: readonly (readonly [string, W])[],
  entryOf: (wire: W) => Result<E, EntryCorruptReason>,
): Result<ReadonlyMap<string, E>, EntryCorruptReason | "access-name-repeated"> => {
  const parsed: (readonly [string, E])[] = [];
  for (const [name, wire] of entries) {
    const entry = entryOf(wire);
    if (!entry.ok) return entry;
    parsed.push([name, entry.value]);
  }
  const map = new Map(parsed);
  return map.size === entries.length ? ok(map) : err("access-name-repeated");
};

/** A record that passes holds the constructors' invariant, so their defect check never fires here. */
const accessFromWire = (raw: unknown): Result<AdmittedAccess, AccessCorruptReason> => {
  const parsed = accessWireSchema.safeParse(raw);
  if (!parsed.success) return err("access-shape");
  const wire = parsed.data;
  const passThrough = new Set(wire.passThrough);
  if (passThrough.size !== wire.passThrough.length) return err("access-name-repeated");
  if (wire.kind === "unbrokered") return ok(unbrokeredAccessWith(passThrough));
  const app = entriesFromWire(wire.app, appEntryFromWire);
  if (!app.ok) return app;
  const delegated = wire.kind === "delegating" ? entriesFromWire(wire.delegated, delegatedEntryFromWire) : ok(NO_DELEGATED);
  if (!delegated.ok) return delegated;
  if (!namesDisjoint(app.value, delegated.value, passThrough)) return err("access-name-repeated");
  if (!keyedByOwnName(app.value, delegated.value)) return err("access-key-mismatch");
  return ok(runAccessOf(app.value, delegated.value, passThrough));
};

/** The contract's answer is the closed `access-corrupt`; parseRunAuthority names the check. */
export const parseRunAccess: ParseRunAccessFn = (raw) => {
  const access = accessFromWire(raw);
  return access.ok ? access : err("access-corrupt");
};

const initiatorWireSchema = z.strictObject({
  realmSub: z.string(),
  entra: z.strictObject({ oid: z.string(), tid: z.string() }),
});

const authorityWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("unbrokered"),
    principal: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("agent") }),
      z.strictObject({ kind: z.literal("user"), initiator: initiatorWireSchema }),
    ]),
    access: z.unknown(),
  }),
  z.strictObject({ kind: z.literal("agent"), agentClientId: z.string(), access: z.unknown() }),
  z.strictObject({ kind: z.literal("user-app"), agentClientId: z.string(), initiator: initiatorWireSchema, access: z.unknown() }),
  z.strictObject({
    kind: z.literal("user-delegated"),
    agentClientId: z.string(),
    initiator: initiatorWireSchema,
    access: z.unknown(),
    delegation: z.unknown(),
  }),
]);

export type RunAuthorityWire = z.input<typeof authorityWireSchema>;
type AuthorityWire = z.output<typeof authorityWireSchema>;
type InitiatorWire = z.output<typeof initiatorWireSchema>;

const initiatorWireOf = ({ realmSub, entra }: Initiator): InitiatorWire => ({ realmSub, entra: { oid: entra.oid, tid: entra.tid } });

export const serializeRunAuthority = (authority: RunAuthority): RunAuthorityWire => {
  const access = serializeRunAccess(authority.access);
  return match<RunAuthority, RunAuthorityWire>(authority)
    .with({ kind: "unbrokered" }, ({ principal }) => ({
      kind: "unbrokered",
      principal: principal.kind === "user" ? { kind: "user", initiator: initiatorWireOf(principal.initiator) } : { kind: "agent" },
      access,
    }))
    .with({ kind: "agent" }, ({ agentClientId }) => ({ kind: "agent", agentClientId, access }))
    .with({ kind: "user-app" }, ({ agentClientId, initiator }) => ({ kind: "user-app", agentClientId, initiator: initiatorWireOf(initiator), access }))
    .with({ kind: "user-delegated" }, ({ agentClientId, initiator, delegation }) => ({
      kind: "user-delegated",
      agentClientId,
      initiator: initiatorWireOf(initiator),
      access,
      delegation: { runDeadlineMs: delegation.runDeadlineMs, custodyExpiresAtMs: delegation.custodyExpiresAtMs },
    }))
    .exhaustive();
};

/**
 * Which check refused a stored authority (IN-30), closed, naming a check and
 * never a value: the access's own (AccessCorruptReason), or
 *
 *   - authority-shape: not an authority record of a known kind with exactly its fields;
 *   - access-kind-mismatch: an authority kind over an access kind it cannot hold;
 *   - agent-client-id: an agent client id parseAgentClientId refuses;
 *   - initiator: a realm subject or an Entra principal its parser refuses;
 *   - delegation-window: a window parseDelegationWindow refuses (INV-8 included).
 */
export type AuthorityCorruptReason =
  | AccessCorruptReason
  | "authority-shape"
  | "access-kind-mismatch"
  | "agent-client-id"
  | "initiator"
  | "delegation-window";

export type AuthorityCorruption = { readonly kind: "authority-corrupt"; readonly reason: AuthorityCorruptReason };

type FromWire<T> = Result<T, AuthorityCorruption>;

const corrupt = (reason: AuthorityCorruptReason): FromWire<never> => err({ kind: "authority-corrupt", reason });

/** The realm subject was verified at admission; here it is only parsed back, never re-verified. */
const initiatorFromWire = ({ realmSub, entra }: InitiatorWire): FromWire<Initiator> => {
  const sub = parseRealmSubject(realmSub);
  const principal = parseEntraPrincipal(entra);
  return sub.ok && principal.ok ? ok({ realmSub: sub.value, entra: principal.value }) : corrupt("initiator");
};

const agentClientIdFromWire = (agentClientId: string): FromWire<AgentClientId> => {
  const parsed = parseAgentClientId(agentClientId);
  return parsed.ok ? parsed : corrupt("agent-client-id");
};

const unbrokeredFromWire = (wire: Extract<AuthorityWire, { readonly kind: "unbrokered" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "unbrokered") return corrupt("access-kind-mismatch");
  if (wire.principal.kind === "agent") return ok({ kind: "unbrokered", principal: { kind: "agent" }, access });
  const initiator = initiatorFromWire(wire.principal.initiator);
  return initiator.ok ? ok({ kind: "unbrokered", principal: { kind: "user", initiator: initiator.value }, access }) : initiator;
};

const agentFromWire = (wire: Extract<AuthorityWire, { readonly kind: "agent" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "app") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  return agentClientId.ok ? ok({ kind: "agent", agentClientId: agentClientId.value, access }) : agentClientId;
};

const userAppFromWire = (wire: Extract<AuthorityWire, { readonly kind: "user-app" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "app") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  if (!agentClientId.ok) return agentClientId;
  const initiator = initiatorFromWire(wire.initiator);
  if (!initiator.ok) return initiator;
  return ok({ kind: "user-app", agentClientId: agentClientId.value, initiator: initiator.value, access });
};

const userDelegatedFromWire = (wire: Extract<AuthorityWire, { readonly kind: "user-delegated" }>, access: AdmittedAccess): FromWire<RunAuthority> => {
  if (access.kind !== "delegating") return corrupt("access-kind-mismatch");
  const agentClientId = agentClientIdFromWire(wire.agentClientId);
  if (!agentClientId.ok) return agentClientId;
  const initiator = initiatorFromWire(wire.initiator);
  if (!initiator.ok) return initiator;
  const delegation = parseDelegationWindow(wire.delegation);
  if (!delegation.ok) return corrupt("delegation-window");
  return ok({ kind: "user-delegated", agentClientId: agentClientId.value, initiator: initiator.value, access, delegation: delegation.value });
};

/** Each authority kind over exactly its access kind: no agent over delegating access, no unbrokered over a RunAccess. */
const authorityFromWire = (wire: AuthorityWire, access: AdmittedAccess): FromWire<RunAuthority> =>
  match<AuthorityWire, FromWire<RunAuthority>>(wire)
    .with({ kind: "unbrokered" }, (w) => unbrokeredFromWire(w, access))
    .with({ kind: "agent" }, (w) => agentFromWire(w, access))
    .with({ kind: "user-app" }, (w) => userAppFromWire(w, access))
    .with({ kind: "user-delegated" }, (w) => userDelegatedFromWire(w, access))
    .exhaustive();

/**
 * The run store's one parser of a run's authority: refuses every record no
 * admission could build, naming the check (never a value), so a schema drift
 * reads apart from a forged principal.
 */
export const parseRunAuthority = (raw: unknown): FromWire<RunAuthority> => {
  const wire = authorityWireSchema.safeParse(raw);
  if (!wire.success) return corrupt("authority-shape");
  const access = accessFromWire(wire.data.access);
  return access.ok ? authorityFromWire(wire.data, access.value) : corrupt(access.error);
};
