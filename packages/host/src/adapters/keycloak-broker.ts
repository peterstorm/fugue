/**
 * Keycloak-backed CapabilityBroker — the live per-invocation authority adapter
 * (the flagship security feature). Given one node `Invocation` and the
 * `requires` it declares, it resolves a scoped, operation-narrowed handle per
 * capability, minting downstream authority through an INJECTED token endpoint.
 *
 * Authority: every origin presents ONLY the agent's own identity (INV-1, FR-002,
 * FR-003). The SA token is a `client_credentials` assertion minted AS the
 * invocation's agent Keycloak client (`origin.agentClientId`), requesting EXACTLY
 * the scopes `requires` names. A `user` origin's `sub` is attribution only: it is
 * written to the audit record and never presented to Keycloak or Entra. No token
 * exchange is performed for any origin.
 *
 * THE HEADLINE INVARIANT — fail closed BEFORE any Entra call. The pure capability
 * gate (`domain/capability-gate.ts`) classifies each requirement against the
 * boot-parsed capability catalog and refuses (`policy-refusal`) a name in a
 * brokered namespace without a catalog key (`capability-unknown`, never passed
 * through) and an unassigned scope, BEFORE the token endpoint is ever asked to
 * reach Entra, and before either cache is read. A catalog key no narrowed
 * handle serves as the catalog states it (no handle, or a handle calling
 * another resource) is refused the same way. The no-egress test proves the
 * endpoint's mint method was never called on a refusal (SC-006 / FR-303).
 *
 * Caching: two single-flight token cells (`token-cell.ts`), one per egress — the
 * Keycloak SA token and the Entra app-only token — both keyed on the
 * `(agent client, audience, scope)` triple, so at most one token request per
 * triple per TTL window, under concurrency too (SC-008 / US4). An app-only cache
 * HIT short-circuits BOTH egresses (no WIF exchange AND no SA mint) — the WIF
 * exchange is itself a token request, so caching only the SA token would leak a
 * fresh WIF egress on every resolution.
 *
 * Narrowing: on success the minted authority is wrapped in the operation-narrowed
 * handle types from `capability-scope.ts` (`MailSendHandle` / `SitesReadHandle` /
 * `DynamicsReadHandle`). The node sees ONLY the named operation — no raw client,
 * no token field is reachable from the handle (US4 / FR-304/305 / SC-007).
 *
 * @satisfies US4 US5 US6 US7 FR-302 FR-303 FR-309 FR-404
 *   FR-504 SC-006 SC-007 SC-009 SC-011
 */

import type { Result, FrameworkError, Capability } from "@fuguejs/framework";
import { ok, err, safeErrorMessage } from "@fuguejs/framework";
import type {
  CapabilityBroker,
  Invocation,
  ScopedCapabilityHandle,
  ScopedNonLlmCapability,
} from "@fuguejs/framework";
import type { Tracer } from "@fuguejs/framework";
import { match } from "ts-pattern";
import type { LogPort } from "../ports.js";
import {
  handleScopeOf,
  scopeName,
  type DownstreamScope,
  type OperationNarrowedHandle,
} from "../domain/capability-scope.js";
import { decideGate, type GateDecision, type GateRefusalReason } from "../domain/capability-gate.js";
import { CAPABILITY_CATALOG, classifyCapability, parseCapabilityCatalog } from "../domain/capability-catalog.js";
import type { CapabilityCatalog } from "../domain/run-authority-contract.js";
import { agentClientIdFromFrameworkOrigin, type AgentClientId } from "../domain/auth.js";
// Side-channel: importing the registry augmentation keeps it in this module's
// graph, so any consumer of the broker also sees the `"<provider>:<operation>"`
// scope keys on `CapabilityRegistry` AND the C6 soundness assertion that makes
// the `handleRecord as ScopedCapabilityHandle` cast below sound by construction.
// DO NOT REMOVE the exported reference: it pins the import, so no "remove unused
// import" cleanup can drop the assertion and leave that cast unchecked (a scope
// key augmented with the wrong handle type would then compile and crash a node).
import type { CapabilityRegistryWired } from "../domain/capability-registry.js";
export type _BrokerHandleCastSoundness = CapabilityRegistryWired;
import { cacheKey } from "../domain/token-cache.js";
import type { KeycloakTokenEndpoint } from "./keycloak-token-endpoint.js";
import type { EntraWifExchange } from "./entra-wif.js";
import { buildGraphHandle, type GraphHttp } from "./graph-capability.js";
import { createBrokerAudit, type BrokerAudit, type ClientCredentialsAuditFields } from "./broker-audit.js";
import { createTokenCell, type FreshToken, type TokenCell } from "./token-cell.js";

// ───────────────────────────────────────────────────────────────────────────
// Broker dependencies
// ───────────────────────────────────────────────────────────────────────────

/**
 * Resolve the set of downstream scope STRINGS assigned to an agent client in the
 * Keycloak realm policy. This is the cheap, deterministic fail-closed gate: a
 * scope absent from this set is refused BEFORE any token endpoint call. Injected
 * (not hardcoded) so it can be wired from the realm config and faked in tests.
 *
 * Returns the assigned scope names (canonical `"<provider>:<operation>"`). A
 * client with no entry is treated as having NO scopes (fail closed).
 *
 * The parameter demands a branded `AgentClientId`, not a bare `string`: the
 * fail-closed gate is the most security-relevant consumer, and the brand makes
 * it a COMPILE error to call it with some other identity string in scope (the
 * user's `sub`, the frontend `azp`). The only `AgentClientId` the broker holds
 * comes from re-narrowing the framework origin at the call site below
 * (`agentClientIdFromFrameworkOrigin`).
 */
export type AssignedScopes = (agentClientId: AgentClientId) => ReadonlySet<string>;

interface KeycloakBrokerDeps {
  /**
   * The boot-parsed capability catalog the gate classifies every requirement
   * against: which names are brokered, which are unknown, and each brokered
   * capability's resource. Absent → the code catalog (`CAPABILITY_CATALOG`),
   * the same catalog the host boots with when it is handed none.
   */
  readonly catalog?: CapabilityCatalog;
  /** The injected Keycloak token endpoint — the FIRST egress (records calls in tests). */
  readonly endpoint: KeycloakTokenEndpoint;
  /**
   * The injected Entra Workload Identity Federation exchange — the SECOND egress.
   * The Keycloak SA token minted by `endpoint` is presented to this as the
   * `client_assertion` to obtain an app-only Graph/Dynamics token (FR-404).
   * Reached ONLY after the fail-closed gate AND a successful Keycloak mint, so a
   * refusal records zero calls here too (the no-egress guarantee extends to it).
   */
  readonly entraWif: EntraWifExchange;
  /**
   * The injected Graph HTTP transport the narrowed operation handles drive. Held
   * here (not stored on a handle) so the app-only token presented as a bearer is
   * never reachable from node code (SC-007).
   */
  readonly graphHttp: GraphHttp;
  /** Realm policy: which scopes each agent client is assigned (fail-closed gate). */
  readonly assignedScopes: AssignedScopes;
  /**
   * The configured per-org Dynamics/Dataverse host (`DYNAMICS_ORG_HOST`, FR-042)
   * the `dynamics:read` capability's token audience and read URL target
   * (`https://<host>/api/data/v9.2`). UNSET (`undefined`) → a `dynamics:read`
   * scope FAILS CLOSED with zero egress (the documented unset behaviour). `msgraph`
   * scopes never depend on it.
   */
  readonly dynamicsOrgHost?: string;
  /** Shared tracer for correlated audit spans. */
  readonly tracer: Tracer;
  /** Shared logger for correlated audit records. */
  readonly logger: LogPort;
  /** Injected clock (epoch millis) — no ambient `Date.now`; the cache freshness is pure. */
  readonly now: () => number;
}

// ───────────────────────────────────────────────────────────────────────────
// Egress hops and their failure attribution
// ───────────────────────────────────────────────────────────────────────────

/**
 * The hop a reach failure is attributed to. Each legal `operation`/`hop` pairing
 * is one variant, so an attribution such as `{ operation: "mint", hop:
 * "entra-wif" }` cannot be written.
 */
type EgressHop =
  | { readonly operation: "mint"; readonly hop: "client-credentials" }
  | { readonly operation: "federation"; readonly hop: "entra-wif" }
  | { readonly operation: "mint"; readonly hop: "broker-internal" };

/** The SA hop every origin mints by: the agent's own `client_credentials` grant. */
const SA_HOP: EgressHop = { operation: "mint", hop: "client-credentials" };
const WIF_HOP: EgressHop = { operation: "federation", hop: "entra-wif" };
const BROKER_INTERNAL_HOP: EgressHop = { operation: "mint", hop: "broker-internal" };

const infraUnreachable = (hop: EgressHop, message: string): FrameworkError => ({
  kind: "infra-unreachable",
  operation: hop.operation,
  hop: hop.hop,
  message,
});

/**
 * Call an injected port whose contract is "errors on the Result channel, never
 * thrown". A throw anyway (a contract violation) becomes the retriable
 * `infra-unreachable`, attributed to the hop that threw — a thrown EntraWif
 * failure is `federation`/`entra-wif`, not the SA mint hop.
 */
const callPort = async <T>(
  hop: EgressHop,
  call: () => Promise<Result<T, FrameworkError>>,
): Promise<Result<T, FrameworkError>> => {
  try {
    return await call();
  } catch (e) {
    return err(infraUnreachable(hop, `capability port threw across the boundary: ${safeErrorMessage(e)}`));
  }
};

// ───────────────────────────────────────────────────────────────────────────
// Broker context
// ───────────────────────────────────────────────────────────────────────────

/**
 * The SA-mint strategy an audit record names. Every origin mints the agent's own
 * `client_credentials` assertion, so it is the one strategy there is.
 */
type MintVia = "client_credentials";
const MINT_VIA: MintVia = "client_credentials";

/** A token either egress returned (`access_token` + `expires_in`), as a cell acquisition. */
const freshToken = (t: { readonly accessToken: string; readonly expiresInSec: number }): FreshToken<MintVia> => ({
  token: t.accessToken,
  expiresInSec: t.expiresInSec,
  witness: MINT_VIA,
});

/**
 * Everything one broker instance threads through a resolution: its injected
 * dependencies, its audit emitter and its two token cells. Built once per
 * broker (the broker is long-lived across runs).
 *
 * BOTH cells are keyed on the SAME `(agent client, audience, scope)` triple: the
 * token is minted AS the agent client, so that client is "who the token is FOR"
 * (SC-008). A user origin's `sub` never enters the key — it is attribution, and
 * two initiators acting through one agent are served that agent's one token.
 * `audience` is the DOWNSTREAM resource (Graph/Dynamics). For the app-only token
 * that is its real audience. For the SA token it is NOT — the SA token's own
 * audience is the Entra exchange (`api://AzureADTokenExchange`); the downstream
 * audience is the right SA dedup key only by DELIBERATE COINCIDENCE: each
 * downstream scope maps 1:1 to one downstream audience (`audienceForScope`), so
 * the triple and the SA token's true dedup unit "(identity, scope)" partition
 * the cells identically today. If a future provider broke that 1:1 mapping the
 * SA cell would need its own key derivation — the cells are separate precisely
 * so that split can happen without touching the app-only path.
 */
interface BrokerContext {
  readonly deps: KeycloakBrokerDeps;
  readonly catalog: CapabilityCatalog;
  readonly audit: BrokerAudit;
  readonly saTokens: TokenCell<MintVia, FrameworkError>;
  readonly appOnlyTokens: TokenCell<MintVia, FrameworkError>;
}

/**
 * A token cell whose structural backstop maps any throw that escapes the
 * per-port fences (`callPort`) — the injected clock at lookup or store time —
 * onto a typed `infra-unreachable`, so `obtain` never throws and the in-flight
 * promise shared with waiters never rejects.
 */
const brokerTokenCell = (now: () => number, label: string): TokenCell<MintVia, FrameworkError> =>
  createTokenCell<MintVia, FrameworkError>({
    now,
    onThrow: (e) =>
      infraUnreachable(
        BROKER_INTERNAL_HOP,
        `${label} acquisition threw across the in-flight boundary: ${safeErrorMessage(e)}`,
      ),
  });

/** The code catalog, parsed once per broker. It always parses (capability-catalog.test.ts proves it). */
const codeCatalog = (): CapabilityCatalog => {
  const parsed = parseCapabilityCatalog(CAPABILITY_CATALOG);
  if (!parsed.ok) throw new Error("internal-invariant-violated: the code capability catalog does not parse");
  return parsed.value;
};

const createBrokerContext = (deps: KeycloakBrokerDeps): BrokerContext => ({
  deps,
  catalog: deps.catalog ?? codeCatalog(),
  audit: createBrokerAudit(deps.tracer, deps.logger),
  saTokens: brokerTokenCell(deps.now, "SA-token"),
  appOnlyTokens: brokerTokenCell(deps.now, "app-token"),
});

// ───────────────────────────────────────────────────────────────────────────
// Resolution
// ───────────────────────────────────────────────────────────────────────────

/** A resolved entry: the capability name the node declared + its narrowed handle. */
type ResolvedCapability = {
  readonly capability: Capability;
  readonly handle: OperationNarrowedHandle;
};

/**
 * What the broker mints for one gated capability: the parsed scope its narrowed
 * handle is built for, and the downstream audience the gate derived from the
 * capability's catalog resource.
 */
type MintTarget = {
  readonly scope: DownstreamScope;
  readonly audience: string;
};

/**
 * Build the audit correlation fields for one hop, on the client-credentials
 * path (the only path this broker takes). `sub` is present only for a
 * user-initiated origin (an agent hop has no end-user subject): it attributes the
 * run to its initiator and is the only place the broker uses it.
 */
const auditFields = (inv: Invocation, scopeStr: string): ClientCredentialsAuditFields => {
  const base = {
    path: MINT_VIA,
    azp: inv.origin.agentClientId,
    runId: inv.runId,
    nodeId: inv.nodeId,
    scope: scopeStr,
  } satisfies Omit<ClientCredentialsAuditFields, "sub">;
  return inv.origin.kind === "user" ? { ...base, sub: inv.origin.sub } : base;
};

/**
 * Mint the Keycloak SA token (the FIRST egress), fenced on the client-credentials
 * hop. Every origin presents ONLY the agent's own identity (INV-1, FR-002): the
 * request names the agent client and the narrowing, never a user origin's `sub`.
 */
const mintSaToken = (
  ctx: BrokerContext,
  inv: Invocation,
  target: MintTarget,
): Promise<Result<FreshToken<MintVia>, FrameworkError>> =>
  callPort(SA_HOP, async () => {
    const { scope, audience } = target;
    const minted = await ctx.deps.endpoint.mintClientCredentials({
      agentClientId: inv.origin.agentClientId,
      scope,
      audience,
    });
    if (!minted.ok) return minted;
    return ok(freshToken(minted.value));
  });

/**
 * Acquire the app-only token on an app-only-cache MISS: obtain the SA token (its
 * own cell — reused while fresh, its lifetime is independent of the WIF
 * token's), then present it to the WIF exchange (the SECOND egress, FR-404 —
 * no static Entra secret, SC-011). Reached only AFTER the fail-closed gate.
 */
const acquireAppOnlyToken = async (
  ctx: BrokerContext,
  inv: Invocation,
  target: MintTarget,
  key: string,
): Promise<Result<FreshToken<MintVia>, FrameworkError>> => {
  const sa = await ctx.saTokens.obtain(key, () => mintSaToken(ctx, inv, target));
  if (!sa.ok) return sa;
  const { scope, audience } = target;
  const wif = await callPort(WIF_HOP, () =>
    ctx.deps.entraWif.exchange({ clientAssertion: sa.value.token, scope, audience }),
  );
  if (!wif.ok) return wif;
  return ok(freshToken(wif.value));
};

/**
 * Mint one gated capability: obtain the app-only token (a fresh cached one
 * short-circuits BOTH egresses; concurrent resolutions of one triple share one
 * acquisition), audit the outcome, build the narrowed handle over the app-only
 * token. A denial (`downstream-denied`) or reach failure (`infra-unreachable`)
 * from either hop is surfaced verbatim AND audited as a `mint-failed:<kind>`
 * refusal, keeping SC-009 at 100% across BOTH hops.
 */
const mintCapabilityHandle = async (
  ctx: BrokerContext,
  inv: Invocation,
  capability: Capability,
  target: MintTarget,
): Promise<Result<ResolvedCapability, FrameworkError>> => {
  const scopeStr = scopeName(target.scope);
  const key = cacheKey(inv.origin.agentClientId, target.audience, scopeStr);
  const acquired = await ctx.appOnlyTokens.obtain(key, () => acquireAppOnlyToken(ctx, inv, target, key));
  if (!acquired.ok) {
    await ctx.audit.refusal(auditFields(inv, scopeStr), `mint-failed:${acquired.error.kind}`);
    return err(acquired.error);
  }
  await ctx.audit.mint(auditFields(inv, scopeStr), acquired.value.acquisition);
  return ok({
    capability,
    handle: buildGraphHandle(target.scope, acquired.value.token, ctx.deps.graphHttp, ctx.deps.dynamicsOrgHost),
  });
};

/**
 * Why the broker refused a capability with zero egress: a gate refusal, a
 * brokered-namespace name without a catalog key, or a catalog key no narrowed
 * handle serves (`handleScopeOf`). Each is one audit refusal reason.
 */
type BrokerRefusalReason = GateRefusalReason | "capability-unknown" | "capability-without-handle";

/** Audit a refusal of `capability` and return it as the `policy-refusal` it is. */
const refuse = async (
  ctx: BrokerContext,
  inv: Invocation,
  capability: string,
  reason: BrokerRefusalReason,
): Promise<Result<never, FrameworkError>> => {
  await ctx.audit.refusal(auditFields(inv, capability), reason);
  return err({ kind: "policy-refusal", scope: capability, agentClientId: inv.origin.agentClientId });
};

/**
 * Assemble the scoped handle record. Each capability name maps to its
 * operation-narrowed handle (no raw client/token reachable). The cast widens
 * the dynamically-keyed record to the registry-shaped `ScopedCapabilityHandle`;
 * it is SOUND by construction (C6): `buildGraphHandle` returns exactly
 * `HandleForScope<scope>` — its `HANDLE_BUILDERS` mapped record pins each
 * scope key's builder to that scope's handle type at compile time (a
 * swapped builder fails compilation there) — and the single mapped-record
 * `_Equal` assertion in `capability-registry.ts` (witnessed by the
 * `CapabilityRegistryWired` marker imported above) pins every catalog key's
 * registry entry to that same handle type — so a scope key can never be
 * augmented with a mismatched client without failing compilation there. It is
 * one of exactly two trust-boundary casts on the broker side; the other is
 * `extractClients`.
 */
const buildHandleRecord = (resolved: readonly ResolvedCapability[]): ScopedCapabilityHandle => {
  const handleRecord: Record<string, ScopedNonLlmCapability<OperationNarrowedHandle>> = Object.fromEntries(
    resolved.map((r) => [r.capability, { clientKind: "non-llm", client: r.handle }]),
  );
  return handleRecord as ScopedCapabilityHandle;
};

/**
 * Resolve `requires` in order: the pure gate decides each capability against
 * the catalog (pass through, refuse an unknown or ungranted one, or mint), and
 * the first refusal or mint failure ends the resolution. The gate runs before
 * any cache read or egress for its capability.
 */
const doMintFor = async (
  ctx: BrokerContext,
  inv: Invocation,
  requires: readonly Capability[],
): Promise<Result<ScopedCapabilityHandle, FrameworkError>> => {
  const resolved: ResolvedCapability[] = [];
  // Re-narrow the framework-erased brand at this single host re-entry point so
  // the fail-closed gate is keyed on a typed `AgentClientId`, never an
  // arbitrary identity string (the user `sub`, the frontend `azp`).
  const assigned = ctx.deps.assignedScopes(agentClientIdFromFrameworkOrigin(inv.origin.agentClientId));

  for (const capability of requires) {
    const step = await resolveCapability(ctx, inv, capability, assigned);
    if (!step.ok) return step;
    if (step.value !== undefined) resolved.push(step.value);
  }

  return ok(buildHandleRecord(resolved));
};

/**
 * Act on the gate's verdict for one capability: nothing to mint for a
 * pass-through (`undefined`), an audited refusal for an unknown or ungranted
 * one or for a gated scope no narrowed handle serves, else the minted handle.
 */
const resolveCapability = (
  ctx: BrokerContext,
  inv: Invocation,
  capability: Capability,
  assigned: ReadonlySet<string>,
): Promise<Result<ResolvedCapability | undefined, FrameworkError>> =>
  match<GateDecision, Promise<Result<ResolvedCapability | undefined, FrameworkError>>>(
    decideGate(ctx.catalog, capability, assigned, ctx.deps.dynamicsOrgHost),
  )
    .with({ kind: "pass-through" }, () => Promise.resolve(ok(undefined)))
    .with({ kind: "unknown" }, (d) => refuse(ctx, inv, d.capability, "capability-unknown"))
    .with({ kind: "refused" }, (d) => refuse(ctx, inv, d.scope.name, d.reason))
    .with({ kind: "gated" }, (d) => {
      const scope = handleScopeOf(d.scope);
      return scope === undefined
        ? refuse(ctx, inv, d.scope.name, "capability-without-handle")
        : mintCapabilityHandle(ctx, inv, capability, { scope, audience: d.audience });
    })
    .exhaustive();

/**
 * The port contract is "errors flow on the Result channel, never thrown". The
 * egress hops are fenced by `callPort`, but the injected `AssignedScopes`
 * (called in `doMintFor`) is equally a port — a throwing implementation would
 * reject the promise, violating the contract AND exiting before any audit record
 * fires (an SC-009 coverage gap). Fence the whole body: a throw becomes
 * `infra-unreachable` WITH a correlated `mint-failed:…` refusal record. The
 * audit emitter itself never throws (documented contract with a last-resort
 * sink), so this fence cannot recurse.
 */
const mintForFenced = async (
  ctx: BrokerContext,
  inv: Invocation,
  requires: readonly Capability[],
): Promise<Result<ScopedCapabilityHandle, FrameworkError>> => {
  try {
    return await doMintFor(ctx, inv, requires);
  } catch (e) {
    const infraErr = infraUnreachable(
      BROKER_INTERNAL_HOP,
      `broker dependency threw across the boundary: ${safeErrorMessage(e)}`,
    );
    // The scope is unknown at this fence (the throw may precede scope
    // parsing); `"*"` keeps the SC-009 record correlated without inventing
    // a scope name the resolution never reached.
    await ctx.audit.refusal(auditFields(inv, "*"), `mint-failed:${infraErr.kind}`);
    return err(infraErr);
  }
};

/**
 * Create the live Keycloak-backed broker. The returned `mintFor` resolves the
 * `requires` set into a scoped handle, fail-closed BEFORE any egress on an
 * unassigned scope, with a correlated audit record for every mint and refusal.
 */
export const createKeycloakBroker = (deps: KeycloakBrokerDeps): CapabilityBroker => {
  const ctx = createBrokerContext(deps);

  // `provides` tells run-start validation which capabilities the broker mints
  // per-node (so they are NOT demanded on the boot-scoped base context). Exactly
  // the catalog keys a narrowed handle serves as the catalog states them — what
  // `mintFor` mints once the scope is assigned: a plain capability (`http`) is
  // `false` → still validated against the base context; a brokered-namespace
  // name without a catalog key (`msgraph:bogus`), or a key no handle serves (no
  // handle at all, or one calling another resource), is also `false` → caught
  // at run-start as `missing-capability` rather than deferred to the dispatch
  // refusal `mintFor` would give it.
  const provides = (cap: Capability): boolean => {
    const cls = classifyCapability(ctx.catalog, cap);
    return cls.kind === "brokered" && handleScopeOf(cls.scope) !== undefined;
  };

  return { mintFor: (inv, requires) => mintForFenced(ctx, inv, requires), provides };
};
