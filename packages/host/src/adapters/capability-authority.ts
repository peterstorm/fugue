/**
 * The capability authority (CT-2; Component Design › Capability Authority): the
 * mint path's boot-scoped core and the per-run broker `forRun` builds.
 *
 * Boot-scoped: one app access cell keyed (Entra identity, app, capability), so
 * concurrent callers and later runs of one agent share one acquisition and one
 * credential per capability (FR-014, NFR-012). `forRun(bound)` returns the run's
 * broker, closed over the bound authority, and its origin,
 * `originOf(bound.authority)`: the broker reads the agent client, the initiator
 * and the run id only from that closure, never from `inv.origin` (AD-1). A
 * user-delegated `forRun` creates the run's one custody cell and its run-scoped
 * delegated access cell, keyed (identity, delegated, oid, capability); both die
 * with the run. The capability stays in both keys, so the realm, the policy
 * decision point, is consulted per capability (AD-4).
 *
 * Per requirement, in the node's declared order, the first failure ending the
 * resolution:
 *   1. routeRequirement over the run's access chooses the path (AD-2); no mode
 *      and no catalog is read here. `pass-through`: another provider serves the
 *      name. `refused-not-admitted`: authority-unavailable{capability-not-admitted},
 *      zero egress. An app-access run's routing has no delegated arm at all.
 *   2. gateAdmitted refuses an unassigned scope, or a Dynamics capability with no
 *      org host, `policy-refusal` with zero egress (FR-013).
 *   3. identityOf: an Err (a dark Entra leg) ends the requirement
 *      authority-unconfigured, before any cell and with zero egress.
 *   4. A gated capability no narrowed handle serves at its audience is a
 *      `policy-refusal`, audited as `capability-without-handle`, with zero
 *      egress.
 *   5. The path's access cell: `app` is the federated grant (federated-grant.ts),
 *      the agent's realm assertion for exactly the capability, then acquireApp
 *      under the agent's own identity;
 *      `delegated` asks the run's custody cell (it holds every custody decision)
 *      for the permissions the route carries, the ones the run was admitted
 *      with (ADR-0106).
 *      One acquisition per key in flight, no internal retry (NFR-021), a failure
 *      never cached.
 *   6. A fault becomes the node's error through frameworkErrorOf, applied only
 *      here; a credential becomes the operation-narrowed handle.
 * Steps 2 to 4 are one pure decision, `decideAdmitted`; the shell only performs
 * the audit, warning or acquisition its outcome names.
 *
 * Every mint, reuse and refusal that has a federation subject (an Entra identity
 * and a gated capability) is one audit record on the audit channel
 * (brokerAuditPayload, FR-021). A refusal with none (not admitted, a dark leg, a
 * gate refusal with no audience or no identity) is one diagnostic warning naming
 * the run, node, requirement and reason. A port that throws across its boundary
 * is one error line naming the run, node, capability, agent client, Entra
 * identity and the thrown value's name, never its message. Every refusal
 * reason is a closed BrokerRefusalReason; a failed acquisition's record is
 * built from the fault by the audit itself, so an Entra rejection's AADSTS
 * code (digits only) reaches it. No credential reaches a record, a log or an
 * error (FR-022): the access token is revealed only into the narrowed handle's
 * closure.
 */

import {
  err,
  ok,
  type Capability,
  type CapabilityBroker,
  type FrameworkError,
  type NodeId,
  type Result,
  type RunId,
  type ScopedCapabilityHandle,
  type ScopedNonLlmCapability,
} from "@fuguejs/framework";
import { match, P } from "ts-pattern";
// Keeps the registry augmentation and its compile-time soundness assertion (C6)
// in this module's graph: they make the handle record's cast below sound.
import "../domain/capability-registry.js";
import { frameworkErrorOf } from "../domain/acquisition-fault.js";
import type { AgentClientId } from "../domain/auth.js";
import type {
  AcquiredCredential,
  AcquisitionFault,
  CapabilityAuthorityDeps,
  CreateCapabilityAuthorityFn,
  EntraIdentityRef,
  EntraIdentityResolver,
  GatedCapability,
  Hop,
  RunCustodyCell,
} from "../domain/capability-authority-contract.js";
import { gateAdmitted, type GateRefusalReason } from "../domain/capability-gate.js";
import type { DynamicsOrgHost } from "../domain/dynamics-org-host.js";
import { servingScopeOf, type DownstreamScope, type OperationNarrowedHandle } from "../domain/capability-scope.js";
import { revealSecret } from "../domain/redacted-secret.js";
import { originOf, routeRequirement } from "../domain/run-authority.js";
import type {
  AdmittedCapability,
  AppAccess,
  AuthorityMode,
  BoundAuthority,
  BrokeredRunAuthority,
  DelegatedPermissions,
  EntraObjectId,
  RequirementRoute,
  UserDelegatedAuthority,
} from "../domain/run-authority-contract.js";
import { cacheKeyOf } from "../domain/token-cache.js";
import {
  createBrokerAudit,
  mintFailedReasonOf,
  type BrokerAudit,
  type BrokerRefusalReason,
  type FederationAuditFields,
  type FederationRunOrigin,
} from "./broker-audit.js";
import { federatedGrant, NEVER_ABORTED } from "./federated-grant.js";
import { buildGraphHandle } from "./graph-capability.js";
import { createTokenCell, type FreshToken, type TokenAcquisition, type TokenCell } from "./token-cell.js";
import { thrownNameOf } from "./token-endpoint-call.js";

// ── The per-requirement decision (pure) ──────────────────────────────────────

/** The federation subject of an audited refusal or an acquisition: the agent's own Entra identity and the capability as gated. */
export type FederationSubject = { readonly identity: EntraIdentityRef; readonly gated: GatedCapability };

type IdentityResolution = ReturnType<EntraIdentityResolver>;
type IdentityFault = Extract<IdentityResolution, { readonly ok: false }>["error"];

/** What decides an admitted requirement before any egress: the agent's assignment, the org host and its identity resolution. */
export type MintFacts = {
  readonly assigned: ReadonlySet<string>;
  readonly dynamicsOrgHost: DynamicsOrgHost | undefined;
  readonly identity: IdentityResolution;
};

/** Each outcome names exactly the effect the shell performs; every refusal is decided with zero egress. */
export type AdmittedDecision =
  /** A refusal with a federation subject: one audit refusal record, then policy-refusal. */
  | { readonly kind: "audited-refusal"; readonly reason: GateRefusalReason | "capability-without-handle"; readonly subject: FederationSubject }
  /** A gate refusal with no federation subject (a dark leg, or no audience): one diagnostic warning, then policy-refusal. */
  | { readonly kind: "unaudited-refusal"; readonly reason: GateRefusalReason }
  /** A dark Entra leg: one diagnostic warning, then authority-unconfigured. */
  | { readonly kind: "identity-dark"; readonly fault: IdentityFault }
  /** Acquire on the requirement's path and serve the credential through the narrowed handle for `scope`. */
  | { readonly kind: "acquire"; readonly subject: FederationSubject; readonly scope: DownstreamScope };

/**
 * The capability a gate-refused one would have been narrowed to, as its audit
 * record names it (FederationAuditFields: "was, or would have been, narrowed
 * to"): gateAdmitted over the capability's own name as the assignment, so the
 * audience still derives only from the capability's resource. None when the
 * capability has no audience at all (a Dynamics resource with no org host).
 */
const wouldBeGated = (capability: AdmittedCapability, dynamicsOrgHost: DynamicsOrgHost | undefined): GatedCapability | undefined => {
  const decision = gateAdmitted(capability, new Set([capability.name]), dynamicsOrgHost);
  return decision.kind === "gated" ? decision.gated : undefined;
};

const gateRefusal = (capability: AdmittedCapability, reason: GateRefusalReason, facts: MintFacts): AdmittedDecision => {
  if (!facts.identity.ok) return { kind: "unaudited-refusal", reason };
  const gated = wouldBeGated(capability, facts.dynamicsOrgHost);
  return gated === undefined
    ? { kind: "unaudited-refusal", reason }
    : { kind: "audited-refusal", reason, subject: { identity: facts.identity.value, gated } };
};

/**
 * One admitted requirement's decision, in the order the module header gives:
 * the gate, then the identity, then the serving handle. Pure: it reads only
 * its arguments, so the ordering rule lives here once.
 */
export const decideAdmitted = (capability: AdmittedCapability, facts: MintFacts): AdmittedDecision => {
  const gate = gateAdmitted(capability, facts.assigned, facts.dynamicsOrgHost);
  if (gate.kind === "refused") return gateRefusal(capability, gate.reason, facts);
  if (!facts.identity.ok) return { kind: "identity-dark", fault: facts.identity.error };
  const subject: FederationSubject = { identity: facts.identity.value, gated: gate.gated };
  const scope = servingScopeOf(gate.gated);
  return scope === undefined ? { kind: "audited-refusal", reason: "capability-without-handle", subject } : { kind: "acquire", subject, scope };
};

// ── Access cells ─────────────────────────────────────────────────────────────

type Access = Result<TokenAcquisition<AuthorityMode>, AcquisitionFault>;
type AccessCell = TokenCell<AuthorityMode, AcquisitionFault>;
type Acquisition = () => Promise<Result<FreshToken<AuthorityMode>, AcquisitionFault>>;
/** A requirement's audit fields but their authority mode, which only the path it acquires on supplies. */
export type RequirementFields = Omit<FederationAuditFields, "authority">;

/**
 * One requirement's attempt on a path: its audit fields, their authority the
 * path's own mode, and the acquisition under exactly those fields. Building
 * one performs no egress; only an acquisition builds one.
 */
export type PathAttempt<M extends AuthorityMode> = {
  readonly fields: FederationAuditFields<M>;
  readonly acquire: () => Promise<Access>;
};

/**
 * One path's acquisition of the credential for an audited subject, under the
 * agent's own identity. The path is the one source of the mode its
 * requirement's audit records name (#73): it builds each attempt's fields and
 * its acquisition from its own `M`, and the acquisition takes no fields, so no
 * record can name one mode while its credential came from the other.
 */
export type AcquisitionPath<M extends AuthorityMode> = {
  /** The requirement's audit fields stamped with the path's mode: all a refusal records, with no acquisition reachable. */
  readonly fieldsFor: (requirement: RequirementFields) => FederationAuditFields<M>;
  /** The requirement's attempt: fieldsFor's fields and the acquisition under exactly those fields. */
  readonly attemptFor: (requirement: RequirementFields) => PathAttempt<M>;
};

/** The path acquiring under mode `mode`: attemptFor composes fieldsFor, so both read the one mode. */
const pathOn = <M extends AuthorityMode>(mode: M, acquire: (fields: FederationAuditFields<M>) => Promise<Access>): AcquisitionPath<M> => {
  const fieldsFor = (requirement: RequirementFields): FederationAuditFields<M> => ({ ...requirement, authority: mode });
  return {
    fieldsFor,
    attemptFor: (requirement) => {
      const fields = fieldsFor(requirement);
      return { fields, acquire: () => acquire(fields) };
    },
  };
};

/** The hop a broken port contract is reported at: where the path's egress starts. */
const ENTRY_HOP: { readonly [M in AuthorityMode]: Hop } = { app: "realm", delegated: "custody-store" };

const unreachableAt = (mode: AuthorityMode): AcquisitionFault => ({ kind: "unreachable", hop: ENTRY_HOP[mode], cause: { kind: "network" } });

const PORT_THREW = "capability acquisition threw across a port boundary";
const CLOCK_THREW = "capability token cell's clock threw";

/**
 * The cell itself throws only when its clock does, which belongs to no one run:
 * it is logged by mode and the thrown value's name alone.
 */
const accessCell = (deps: CapabilityAuthorityDeps, mode: AuthorityMode): AccessCell =>
  createTokenCell<AuthorityMode, AcquisitionFault>({
    now: deps.now,
    onThrow: (thrown) => {
      deps.logger.error(CLOCK_THREW, { authority: mode, cause: thrownNameOf(thrown) });
      return unreachableAt(mode);
    },
  });

/**
 * A port that throws breaks its never-throw contract: the acquisition reports
 * it unreachable at the path's entry hop, logged with the leading run's
 * context and the thrown value's name (TypeError, a cipher's own error class),
 * so an operator can tell a defect from an outage. Only the name is read,
 * never the message, so no credential a message carries can leak (FR-022).
 */
const guarded =
  (deps: CapabilityAuthorityDeps, fields: FederationAuditFields, acquisition: Acquisition): Acquisition =>
  async () => {
    try {
      return await acquisition();
    } catch (thrown) {
      deps.logger.error(PORT_THREW, {
        runId: fields.runId,
        nodeId: fields.nodeId,
        scope: fields.capability.capability.name,
        agentClientId: fields.agentClientId,
        entraIdentity: fields.entraIdentity,
        authority: fields.authority,
        cause: thrownNameOf(thrown),
      });
      return err(unreachableAt(fields.authority));
    }
  };

/** The access token leaves its RedactedSecret here only, for the narrowed handle that presents it as its bearer. */
const freshOf = (credential: AcquiredCredential, mode: AuthorityMode): FreshToken<AuthorityMode> => ({
  token: revealSecret(credential.accessToken),
  expiresInSec: credential.expiresInSec,
  witness: mode,
});

/** The app path: the bound agent's realm assertion for exactly this capability, then its Entra identity's own credential. */
const appPath = (deps: CapabilityAuthorityDeps, cell: AccessCell): AcquisitionPath<"app"> =>
  pathOn("app", (fields) =>
    cell.obtain(
      cacheKeyOf({ mode: "app", identity: fields.entraIdentity, capability: fields.capability }),
      guarded(deps, fields, async () => {
        const credential = await federatedGrant(deps.mint, fields.agentClientId, fields.capability, NEVER_ABORTED, (assertion, audience, signal) =>
          deps.entra.acquireApp(fields.entraIdentity, assertion, audience, signal),
        );
        return credential.ok ? ok(freshOf(credential.value, "app")) : credential;
      }),
    ),
  );

/**
 * The delegated path of one admitted capability: the run's custody cell
 * redeems for the initiator, for exactly the permissions the capability was
 * admitted with; never an app fallback (FR-010). The run's routes share the
 * cell and the custody cell; only the permissions are the route's own. The
 * cache key needs no permissions: a run admits each capability with one list.
 */
const delegatedPath = (
  deps: CapabilityAuthorityDeps,
  cell: AccessCell,
  custody: RunCustodyCell,
  oid: EntraObjectId,
  permissions: DelegatedPermissions,
): AcquisitionPath<"delegated"> =>
  pathOn("delegated", (fields) =>
    cell.obtain(
      cacheKeyOf({ mode: "delegated", identity: fields.entraIdentity, oid, capability: fields.capability }),
      guarded(deps, fields, async () => {
        const credential = await custody.redeem({ identity: fields.entraIdentity, gated: fields.capability, permissions }, NEVER_ABORTED);
        return credential.ok ? ok(freshOf(credential.value, "delegated")) : credential;
      }),
    ),
  );

// ── Routing: the run's access only (AD-2) ────────────────────────────────────

type AdmittedRoute = Extract<RequirementRoute, { readonly kind: AuthorityMode }>;
type AppRoute = Extract<AdmittedRoute, { readonly kind: "app" }>;
type PassThroughRoute = Extract<RequirementRoute, { readonly kind: "pass-through" }>;
type RefusedNotAdmittedRoute = Extract<RequirementRoute, { readonly kind: "refused-not-admitted" }>;

/** What the run's routing makes of one requirement name. */
type Routed =
  | { readonly kind: "pass-through" }
  | { readonly kind: "not-admitted"; readonly route: RefusedNotAdmittedRoute }
  | Admitted;

/**
 * An admitted requirement and the path it acquires on, of either mode. Its
 * authority mode is that path's, never a field of its own: the dispatch asks
 * the path for a refusal's fields or an acquisition's attempt, both built
 * under the path's own mode, so the dispatch needs no mode and no continuation.
 */
type Admitted = {
  readonly kind: "admitted";
  readonly capability: AdmittedCapability;
  readonly path: AcquisitionPath<AuthorityMode>;
};

/** A run's routing: each requirement name to what its access makes of it. */
type Routing = (name: string) => Routed;

const PASS_THROUGH: Routed = { kind: "pass-through" };

/** `admit` takes only the routes the run's access can admit: an app-access run's never sees a delegated one. */
const routedOf = <R extends AdmittedRoute>(route: R | PassThroughRoute | RefusedNotAdmittedRoute, admit: (route: R) => Admitted): Routed => {
  if (route.kind === "pass-through") return PASS_THROUGH;
  if (route.kind === "refused-not-admitted") return { kind: "not-admitted", route };
  return admit(route);
};

/** A route admitted under mode `M` takes only the path that acquires under `M`. */
const admittedOf = <M extends AuthorityMode>(route: Extract<AdmittedRoute, { readonly kind: M }>, path: AcquisitionPath<M>): Admitted => ({
  kind: "admitted",
  capability: route.capability,
  path,
});

/** The boot-scoped half every run shares. */
type Boot = { readonly deps: CapabilityAuthorityDeps; readonly audit: BrokerAudit; readonly app: AcquisitionPath<"app"> };

const appRouting = (boot: Boot, access: AppAccess): Routing => (name) =>
  routedOf<AppRoute>(routeRequirement(access, boot.deps.brokered, name), (route) => admittedOf(route, boot.app));

/** The run's one custody cell and its delegated access cell are created here, once per forRun. */
const delegatingRouting = (boot: Boot, bound: BoundAuthority<UserDelegatedAuthority>): Routing => {
  const { initiator, access } = bound.authority;
  const cell = accessCell(boot.deps, "delegated");
  const custody = boot.deps.custodyCellOf(bound);
  return (name) =>
    routedOf<AdmittedRoute>(routeRequirement(access, boot.deps.brokered, name), (route) =>
      route.kind === "app"
        ? admittedOf(route, boot.app)
        : admittedOf(route, delegatedPath(boot.deps, cell, custody, initiator.entra.oid, route.permissions)),
    );
};

/** BoundAuthority is distributive over its authority: matching the kind narrows the run's own bound, never a re-paired one. */
const routingOf = (boot: Boot, bound: BoundAuthority<BrokeredRunAuthority>): Routing =>
  match<BoundAuthority<BrokeredRunAuthority>, Routing>(bound)
    .with({ authority: { kind: "user-delegated" } }, (delegated) => delegatingRouting(boot, delegated))
    .with({ authority: { kind: P.union("agent", "user-app") } }, ({ authority }) => appRouting(boot, authority.access))
    .exhaustive();

// ── One run ──────────────────────────────────────────────────────────────────

type Run = {
  readonly boot: Boot;
  readonly runId: RunId;
  readonly agent: AgentClientId;
  readonly origin: FederationRunOrigin;
  readonly route: Routing;
};

/** The initiator is attribution only: present exactly for a user-origin run. */
const federationOriginOf = (authority: BrokeredRunAuthority): FederationRunOrigin =>
  authority.kind === "agent" ? { kind: "agent" } : { kind: "user", initiator: authority.initiator };

const runOf = (boot: Boot, bound: BoundAuthority<BrokeredRunAuthority>): Run => ({
  boot,
  runId: bound.runId,
  agent: bound.authority.agentClientId,
  origin: federationOriginOf(bound.authority),
  route: routingOf(boot, bound),
});

// ── Effects of one requirement ───────────────────────────────────────────────

type Resolved = { readonly capability: Capability; readonly handle: OperationNarrowedHandle };
type Step = Result<Resolved | undefined, FrameworkError>;

const UNAUDITED_REFUSAL = "capability authority refused a requirement it has no federation subject to audit";

/** Why a refusal with no federation subject was made: an audit reason, or a name the run's access never admitted. */
type UnauditedReason = BrokerRefusalReason | "capability-not-admitted";

const warnUnaudited = (run: Run, nodeId: NodeId, scope: string, reason: UnauditedReason): void =>
  run.boot.deps.logger.warn(UNAUDITED_REFUSAL, { runId: run.runId, nodeId, scope, reason });

const policyRefusal = (scope: string, agent: AgentClientId): Step => err({ kind: "policy-refusal", scope, agentClientId: agent });

const notAdmitted = (run: Run, nodeId: NodeId, route: RefusedNotAdmittedRoute): Step => {
  warnUnaudited(run, nodeId, route.capability, "capability-not-admitted");
  return err(frameworkErrorOf({ kind: "not-admitted", route }, run.agent));
};

/** A requirement's audit fields but their mode, which the path it acquires on adds. */
const requirementFields = (run: Run, nodeId: NodeId, subject: FederationSubject): RequirementFields => ({
  runId: run.runId,
  nodeId,
  capability: subject.gated,
  agentClientId: run.agent,
  entraIdentity: subject.identity,
  origin: run.origin,
});

const acquireHandle = async (
  run: Run,
  { fields, acquire }: PathAttempt<AuthorityMode>,
  served: { readonly requirement: Capability; readonly scope: DownstreamScope },
): Promise<Step> => {
  const { deps, audit } = run.boot;
  const access = await acquire();
  if (!access.ok) {
    await audit.failedAcquisition(fields, access.error);
    return err(frameworkErrorOf({ kind: "acquisition-failed", capability: fields.capability.capability, fault: access.error }, run.agent));
  }
  await audit.mint(fields, access.value.acquisition);
  const handle = buildGraphHandle(served.scope, access.value.token, deps.graph, deps.dynamicsOrgHost);
  return ok({ capability: served.requirement, handle });
};

/** Performs exactly the effect decideAdmitted names; no decision is taken here. */
const mintAdmitted = (run: Run, nodeId: NodeId, requirement: Capability, admitted: Admitted): Step | Promise<Step> => {
  const { deps, audit } = run.boot;
  const scope = admitted.capability.name;
  const decision = decideAdmitted(admitted.capability, {
    assigned: deps.assignedScopes(run.agent),
    dynamicsOrgHost: deps.dynamicsOrgHost,
    identity: deps.identityOf(run.agent),
  });
  return match<AdmittedDecision, Step | Promise<Step>>(decision)
    .with({ kind: "audited-refusal" }, async ({ reason, subject }) => {
      await audit.refusal(admitted.path.fieldsFor(requirementFields(run, nodeId, subject)), reason);
      return policyRefusal(scope, run.agent);
    })
    .with({ kind: "unaudited-refusal" }, ({ reason }) => {
      warnUnaudited(run, nodeId, scope, reason);
      return policyRefusal(scope, run.agent);
    })
    .with({ kind: "identity-dark" }, ({ fault }) => {
      warnUnaudited(run, nodeId, scope, mintFailedReasonOf(fault));
      return err(frameworkErrorOf({ kind: "acquisition-failed", capability: admitted.capability, fault }, run.agent));
    })
    .with({ kind: "acquire" }, ({ subject, scope: served }) =>
      acquireHandle(run, admitted.path.attemptFor(requirementFields(run, nodeId, subject)), { requirement, scope: served }),
    )
    .exhaustive();
};

const mintRequirement = (run: Run, nodeId: NodeId, requirement: Capability): Step | Promise<Step> =>
  match<Routed, Step | Promise<Step>>(run.route(requirement))
    .with({ kind: "pass-through" }, () => ok(undefined))
    .with({ kind: "not-admitted" }, ({ route }) => notAdmitted(run, nodeId, route))
    .with({ kind: "admitted" }, (admitted) => mintAdmitted(run, nodeId, requirement, admitted))
    .exhaustive();

/**
 * The scoped handle record: each requirement → its operation-narrowed handle,
 * no raw client or token reachable. The cast widens the dynamically keyed
 * record to the registry-shaped ScopedCapabilityHandle; it is sound by
 * construction (C6): buildGraphHandle returns exactly HandleForScope<scope>,
 * and capability-registry.ts (imported above) asserts every catalog key's
 * registry entry is that same handle type.
 */
const handleRecordOf = (resolved: readonly Resolved[]): ScopedCapabilityHandle => {
  const record: Record<string, ScopedNonLlmCapability<OperationNarrowedHandle>> = Object.fromEntries(
    resolved.map((r) => [r.capability, { clientKind: "non-llm", client: r.handle }]),
  );
  return record as ScopedCapabilityHandle;
};

const mintFor = async (run: Run, nodeId: NodeId, requires: readonly Capability[]): Promise<Result<ScopedCapabilityHandle, FrameworkError>> => {
  const resolved: Resolved[] = [];
  for (const requirement of requires) {
    const step = await mintRequirement(run, nodeId, requirement);
    if (!step.ok) return step;
    if (step.value !== undefined) resolved.push(step.value);
  }
  return ok(handleRecordOf(resolved));
};

/**
 * The run's broker. `provides` claims every name the run's routing does not
 * pass through, so run-start validation leaves each brokered-namespace name to
 * the broker, which mints it or refuses it with its typed error at dispatch.
 */
const brokerOf = (run: Run): CapabilityBroker => ({
  mintFor: (inv, requires) => mintFor(run, inv.nodeId, requires),
  provides: (capability) => run.route(capability).kind !== "pass-through",
});

export const createCapabilityAuthority: CreateCapabilityAuthorityFn = (deps) => {
  const boot: Boot = { deps, audit: createBrokerAudit(deps.tracer, deps.audit), app: appPath(deps, accessCell(deps, "app")) };
  return {
    forRun: (bound) => ({ broker: brokerOf(runOf(boot, bound)), origin: originOf(bound.authority) }),
  };
};
