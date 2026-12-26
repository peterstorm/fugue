/**
 * CT-2 — Capability authority mint path: the acquisition types. Declarations only;
 * every type is declared once here (CT-1's run-start types are imported, never redeclared).
 *
 * A branded type is minted only by its owning module's builder, so holding one proves how it
 * was built (the gate's two brands are enforced by the
 * contract-brand-single-minter-capability-gate lint rule):
 *
 *   - federated-assertion.ts   FederatedAssertion (inspectFederatedAssertion)
 *   - token-endpoint-error.ts  TransientStatus (classifyTokenEndpointError), reading AadstsCode
 *                              through the framework's parseAadstsCode
 *   - entra-token-endpoint.ts  AcquiredCredential, ExpiresInSec (the only reading of a 2xx)
 *   - capability-gate.ts       ResourceAudience (audienceOfResource), GatedCapability (gateAdmitted)
 *   - run-authority-wiring.ts  EntraIdentityRef (from mintLegsOf), AuditPort (from its audit channel)
 *   - acquisition-fault.ts     frameworkErrorOf and runAuthorityRefusalOf, the two total projections
 *   - capability-authority.ts  createCapabilityAuthority (forRun: the only RunMintingAuthority builder)
 *
 * One acquisition-fault vocabulary, typed per path (AD-8): each adapter returns only the subset
 * of `AcquisitionFaultOf<H, R>` it can produce. No fault carries free text, by type, so no
 * credential material or response text can ride along (FR-022, INV-3). INV-3's one bounded
 * exception (ADR-0111): a delegated grant's refusal may carry Entra's claims challenge, as
 * re-serialized by `parseClaimsChallenge`, never its text.
 */

import type {
  AadstsCode,
  AuthorityUnavailableCause,
  ClaimsChallenge,
  FederationRejectedCause,
  FrameworkError,
  Result,
  Tracer,
} from "@fuguejs/framework";
import type { LogPort } from "../ports.js";
import type { AgentClientId } from "./auth.js";
import type { DynamicsOrgHost } from "./dynamics-org-host.js";
import type {
  AdmittedCapability,
  BoundAuthority,
  BrokeredNamespaces,
  BrokeredRunAuthority,
  CapabilityResource,
  DelegatedPermissions,
  DelegationLegKey,
  DelegationNotEstablishedReason,
  EntraClientId,
  EntraLegKey,
  EntraTenantId,
  EstablishmentRefusal,
  GraphTransport,
  KeycloakLegKey,
  RedactedSecret,
  RequirementRoute,
  RunMintingAuthority,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "./run-authority-contract.js";
import type { Brand, EpochMs, NonEmptyArray } from "./primitives.js";

// ── Entra identities ─────────────────────────────────────────────────────────

/**
 * The agent's own Entra identity, for exactly one identity model (AD-3). `identity` is the
 * application every downstream credential is issued to; agent-id also carries its blueprint so
 * the request, cache key and audit record name the same one. Built only by the wiring's
 * EntraIdentityResolver, so no capability or DAG definition sees the model.
 */
export type EntraIdentityRef = Brand<
  | {
      readonly model: "agent-id";
      readonly tenant: EntraTenantId;
      readonly blueprint: EntraClientId;
      readonly identity: EntraClientId;
    }
  | {
      readonly model: "app-registration";
      readonly tenant: EntraTenantId;
      readonly identity: EntraClientId;
    },
  "EntraIdentityRef"
>;

/**
 * An agent client's Entra identity, or why there is none: either leg dark →
 * `unconfigured{why: "absent"}` for every agent, so acquisition ends with zero realm and
 * Entra egress (FR-015, NFR-010).
 */
export type EntraIdentityResolver = (
  agent: AgentClientId,
) => Result<EntraIdentityRef, Extract<AppAcquisitionFault, { readonly kind: "unconfigured"; readonly why: "absent" }>>;

/** Phantom key: the resource an audience was derived for. */
declare const __audienceResource: unique symbol;

/**
 * The downstream resource a credential is narrowed to: Graph or the configured Dataverse host.
 * Requested at Entra as `<resource>/.default` (app) or `<resource>/<permission>` per delegated
 * permission (ADR-0106). Distributive over `R`, so an audience of one resource is not one of
 * another.
 */
export type ResourceAudience<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? Brand<string, "ResourceAudience"> & { readonly [__audienceResource]: R }
  : never;

/**
 * An admitted capability of resource `R` with an audience of that same resource: pairing a
 * capability with another resource's audience does not compile.
 */
export type GatedPairing<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? { readonly capability: AdmittedCapability & { readonly resource: R }; readonly audience: ResourceAudience<R> }
  : never;

/**
 * A GatedPairing the gate let through; the brand adds only that the gate passed. The access
 * cells key and request by this one value.
 */
export type GatedCapability<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? Brand<GatedPairing<R>, "GatedCapability">
  : never;

/**
 * What a delegated grant asks Entra for: the gated audience and the exact admitted permissions
 * (ADR-0106), each as `<audience>/<permission>`, never `.default`.
 */
export type DelegatedRequest = { readonly audience: ResourceAudience; readonly permissions: DelegatedPermissions };

// ── Federation ───────────────────────────────────────────────────────────────

/**
 * A grant a federation assertion must carry (AD-4): the Entra-exchange grant (which also
 * audiences it for `api://AzureADTokenExchange`) and the capability's own grant, which names an
 * admitted capability so no response text can stand in for it.
 */
export type FederationGrant =
  | { readonly kind: "entra-exchange" }
  | { readonly kind: "capability"; readonly capability: AdmittedCapability };

/**
 * An agent's realm assertion, proven to carry the Entra-exchange audience and both grants for
 * `capability`. Presented to Entra only as the agent identity's `client_assertion` (FR-002);
 * never a human-subject token (FR-003).
 */
export type FederatedAssertion = Brand<
  { readonly token: RedactedSecret; readonly capability: AdmittedCapability },
  "FederatedAssertion"
>;

// ── The acquisition-fault vocabulary (AD-8) ──────────────────────────────────

/** The hop an acquisition failed to reach. */
export type Hop = "realm" | "entra" | "custody-store";

/**
 * Why a delegated credential needs its initiator again (LC-1): Entra refused the grant, or the
 * run's custody is expired, absent or unopenable (unknown key or failed authentication under
 * the run's binding; ADR-0114). Derived from the framework's `reauthorization-required` cause,
 * the one owner of the set, so the two cannot drift.
 */
export type ReauthorizationReason = Extract<AuthorityUnavailableCause, { readonly kind: "reauthorization-required" }>["reason"];

/**
 * A re-authorization reason with what it may carry: a refusal may carry the claims challenge
 * the initiator's next token must satisfy (ADR-0111: Conditional Access step-up or CAE
 * revocation); a custody reason never does, by type.
 */
export type ReauthorizationNeed<R extends ReauthorizationReason = ReauthorizationReason> = R extends "refused"
  ? { readonly reason: R; readonly claims?: ClaimsChallenge }
  : { readonly reason: R };

/**
 * A transient HTTP status: 429 or 500–599. Minted only by classifyTokenEndpointError, so an
 * `unreachable` fault cannot carry a settled answer (NFR-021).
 */
export type TransientStatus = Brand<number, "TransientStatus">;

/** Closed: no response text. */
export type UnreachableCause =
  | { readonly kind: "status"; readonly status: TransientStatus }
  | { readonly kind: "timeout" }
  | { readonly kind: "network" };

/** An identity-leg configuration key: the only thing an `unconfigured{why: "absent"}` fault can name. */
export type IdentityLegKey = KeycloakLegKey | EntraLegKey | DelegationLegKey;

/**
 * What an `unconfigured{why: "rejected"}` fault names: a configuration key the identity
 * provider rejected, the `offline_access` consent an on-behalf-of response lacked (D8 a), or
 * the admin consent AADSTS 65001/82014 report missing (D8 b). The consents are Entra-side
 * grants, so they are never `absent`.
 */
export type ConfigKey = IdentityLegKey | "offline_access" | "delegated-permission-consent";

/** Derived from the framework's `federation-rejected` cause, the one owner of the set. */
export type FederationRejectionReason = FederationRejectedCause["reason"];

/** An AADSTS code copied from the response's error codes; never the description. */
export type { AadstsCode } from "@fuguejs/framework";

/**
 * The one acquisition-fault family. `H` is the hops a path can fail to reach and `R` the
 * re-authorization reasons it can produce; with `R = never` no `reauthorization-required`
 * variant is representable.
 *
 *   - grant-missing: the realm refused or omitted a grant, or the assertion lacks the
 *     Entra-exchange audience. Zero Entra egress.
 *   - unconfigured: `absent` keys the host's configuration lacks (zero egress); `rejected`
 *     keys or consents the identity provider refused.
 *   - federation-rejected: Entra refused the assertion (AADSTS 70021, 700211–700213).
 *   - reauthorization-required: never answered by falling back to `app` (FR-010).
 *   - unreachable: 429, 5xx, timeout or network, after exactly one transport call; never
 *     retried internally (NFR-021).
 */
export type AcquisitionFaultOf<H extends Hop, R extends ReauthorizationReason> =
  | { readonly kind: "grant-missing"; readonly grants: NonEmptyArray<FederationGrant> }
  | { readonly kind: "unconfigured"; readonly why: "absent"; readonly keys: NonEmptyArray<IdentityLegKey> }
  | { readonly kind: "unconfigured"; readonly why: "rejected"; readonly keys: NonEmptyArray<ConfigKey> }
  | { readonly kind: "federation-rejected"; readonly reason: FederationRejectionReason; readonly aadsts?: AadstsCode }
  | ([R] extends [never] ? never : { readonly kind: "reauthorization-required" } & ReauthorizationNeed<R>)
  | { readonly kind: "unreachable"; readonly hop: H; readonly cause: UnreachableCause };

/** The realm mint and acquireApp: no re-authorization fault is representable. */
export type AppAcquisitionFault = AcquisitionFaultOf<"realm" | "entra", never>;

/** On-behalf-of and refresh: Entra's refusal of the delegated grant is `refused`. */
export type DelegatedGrantFault = AcquisitionFaultOf<"realm" | "entra", "refused">;

/**
 * establishDelegation and reestablishDelegation: the realm mint, the on-behalf-of exchange,
 * the custody write and the LC-1 guards.
 *
 *   - window-closed (IN-19): the run window closed before custody could be written;
 *     non-retriable, never `unreachable`.
 *   - custody-defect: a guard fault only a code bug can cause; failed closed.
 */
export type EstablishmentFault =
  | AcquisitionFaultOf<Hop, "refused">
  | { readonly kind: "window-closed" }
  | { readonly kind: "custody-defect"; readonly fault: "cap-exceeded" | "undeclared" };

/** The run's custody cell's redeem: every hop and every re-authorization reason. */
export type AcquisitionFault = AcquisitionFaultOf<Hop, ReauthorizationReason>;

/** routeRequirement's refusal of a brokered-namespace name the run's access lacks. */
type RefusedNotAdmittedRoute = Extract<RequirementRoute, { readonly kind: "refused-not-admitted" }>;

/**
 * Everything the mint path can fail with. Each variant carries the requirement it is about, so
 * no caller can pair a fault with another requirement's name. `not-admitted` has no admitted
 * capability, so it carries the refused route, naming the requirement as the node declared it.
 */
export type MintPathFault =
  | { readonly kind: "acquisition-failed"; readonly capability: AdmittedCapability; readonly fault: AcquisitionFault }
  | { readonly kind: "not-admitted"; readonly route: RefusedNotAdmittedRoute };

// ── Token-endpoint error responses (the classifier's only input) ─────────────

/** The grants an identity token endpoint is asked for. The realm is asked only for client_credentials (FR-003). */
export type TokenEndpointGrant = "client_credentials" | "on-behalf-of" | "refresh";

/**
 * The OAuth error codes read from a token endpoint answer (RFC 6749 §5.2, OIDC Core §3.1.2.6,
 * plus realm/Entra server codes). Closed: any other `error` is dropped and the classifier
 * decides from status and AADSTS codes alone.
 */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "invalid_scope"
  | "invalid_resource"
  | "access_denied"
  | "interaction_required"
  | "consent_required"
  | "login_required"
  | "temporarily_unavailable"
  | "server_error";

/**
 * A non-2xx token endpoint answer, or no answer: status, OAuth error code, AADSTS codes and any
 * re-serialized claims challenge (ADR-0111), never response text. The HTTP adapters hand every
 * failure to the classifier and classify nothing themselves; `status` and `errorCodes` are raw
 * digits only the classifier brands.
 */
export type TokenEndpointFailure =
  | {
      readonly kind: "status";
      readonly status: number;
      readonly error?: OAuthErrorCode;
      readonly errorCodes: readonly number[];
      readonly claims?: ClaimsChallenge;
    }
  | { readonly kind: "timeout" }
  | { readonly kind: "network" };

/**
 * One failed token request, by grant. The realm answers only client_credentials and carries
 * the requested grants, so an invalid_scope refusal names them.
 */
export type TokenEndpointErrorResponse<G extends TokenEndpointGrant> = G extends "client_credentials"
  ?
      | {
          readonly hop: "realm";
          readonly grant: G;
          readonly requested: NonEmptyArray<FederationGrant>;
          readonly failure: TokenEndpointFailure;
        }
      | { readonly hop: "entra"; readonly grant: G; readonly failure: TokenEndpointFailure }
  : { readonly hop: "entra"; readonly grant: G; readonly failure: TokenEndpointFailure };

// ── Credentials ──────────────────────────────────────────────────────────────

/**
 * A resource access credential (app or delegated). The token is a RedactedSecret (FR-022); only
 * the narrowed handle's request builder reveals it, to set the downstream bearer. A refresh
 * credential in a refresh response never reaches it (D1).
 */
export type AcquiredCredential = Brand<
  { readonly accessToken: RedactedSecret; readonly expiresInSec: ExpiresInSec },
  "AcquiredCredential"
>;

/**
 * A credential's lifetime from `expires_in`: a positive integer of seconds, so no credential
 * is cached for a lifetime the endpoint did not grant.
 */
export type ExpiresInSec = Brand<number, "ExpiresInSec">;

/** The one on-behalf-of exchange of establishment: the first access credential and the refresh credential custody seals once (D1). */
export type DelegationEstablished = { readonly access: AcquiredCredential; readonly refresh: RedactedSecret };

// ── Ports (AD-11: each with an HTTP and an unwired adapter, selected together by mintLegsOf) ──

/**
 * The agent's realm assertion for one capability: client_credentials with
 * `scope="entra-exchange <capability>"` and no `audience` parameter (AD-4).
 */
export type RealmAssertionMint = {
  readonly mintFederationAssertion: (
    agent: AgentClientId,
    capability: AdmittedCapability,
    signal: AbortSignal,
  ) => Promise<Result<FederatedAssertion, AppAcquisitionFault>>;
};

/**
 * Turns a federated assertion into a resource credential under the agent's own Entra identity
 * (AD-3): agent-id (blueprint with fmi_path, then the agent identity with T1) or
 * app-registration. No client secret or certificate is ever presented (FR-012).
 */
export type EntraAgentAuthority = {
  readonly acquireApp: (
    identity: EntraIdentityRef,
    assertion: FederatedAssertion,
    resource: ResourceAudience,
    signal: AbortSignal,
  ) => Promise<Result<AcquiredCredential, AppAcquisitionFault>>;
  /**
   * On-behalf-of for the request's permissions with offline_access; a 2xx
   * without a refresh credential is unconfigured{keys: [offline_access], why:
   * rejected} (D8 a).
   */
  readonly establishDelegation: (
    identity: EntraIdentityRef,
    assertion: FederatedAssertion,
    user: VerifiedDelegationGrant,
    request: DelegatedRequest,
    signal: AbortSignal,
  ) => Promise<Result<DelegationEstablished, DelegatedGrantFault>>;
  /** A refresh for the request's permissions. Write-once custody (D1): a refresh credential in the response is dropped unread. */
  readonly redeemDelegation: (
    identity: EntraIdentityRef,
    assertion: FederatedAssertion,
    refresh: RedactedSecret,
    request: DelegatedRequest,
    signal: AbortSignal,
  ) => Promise<Result<AcquiredCredential, DelegatedGrantFault>>;
};

/**
 * One delegated access-cell miss: the capability and audience travel as one GatedCapability,
 * and the permissions are the ones it was admitted with (ADR-0106).
 */
export type DelegatedRedeem = {
  readonly identity: EntraIdentityRef;
  readonly gated: GatedCapability;
  readonly permissions: DelegatedPermissions;
};

/**
 * A user-delegated run's one custody cell, created once per forRun (CT-3) and dying with it.
 * Each redeem reads the write-once custody record, opens it under the run's binding, mints and
 * redeems; its only write is the revoke after Entra refuses (D1). The capability authority
 * holds no custody store, cipher or custody decision.
 */
export type RunCustodyCell = {
  readonly redeem: (request: DelegatedRedeem, signal: AbortSignal) => Promise<Result<AcquiredCredential, AcquisitionFault>>;
};

/** createRunCustodyCell partially applied by the wiring; called only inside forRun, once per user-delegated run. */
export type RunCustodyCellOf = (bound: BoundAuthority<UserDelegatedAuthority>) => RunCustodyCell;

// ── The capability authority ─────────────────────────────────────────────────

/**
 * Boot-scoped. `forRun` returns the run's broker closed over the bound authority, once per
 * bracket. The broker never reads `inv.origin` (AD-1) and routes only through routeRequirement
 * over the run's access (AD-2): an app-access run has no delegated path.
 */
export type CapabilityAuthority = {
  readonly forRun: (bound: BoundAuthority<BrokeredRunAuthority>) => RunMintingAuthority;
};

/**
 * The audit channel, nominally distinct from the diagnostic logger so a deps record that swaps
 * `logger` and `audit` does not compile (FR-021, FR-022).
 */
export type AuditPort = Brand<LogPort, "AuditPort">;

/**
 * The capability authority's dependencies: no catalog and no legs; `identityOf` carries the
 * one dark-leg decision.
 *
 *   - brokered: the catalog's namespaces without the catalog, because the mint path routes by
 *     the admitted access and must never read a mode (INV-2).
 *   - assignedScopes: AGENT_CLIENT_SCOPES; an unassigned scope is refused before egress (FR-013).
 *   - dynamicsOrgHost: absent, a `dynamics` capability is refused dynamics-org-host-unset (FR-042).
 *   - audit: every mint, reuse and refusal is one structured record with no credential
 *     material (FR-021, FR-022).
 */
export type CapabilityAuthorityDeps = {
  readonly identityOf: EntraIdentityResolver;
  readonly brokered: BrokeredNamespaces;
  readonly assignedScopes: (agent: AgentClientId) => ReadonlySet<string>;
  readonly dynamicsOrgHost?: DynamicsOrgHost;
  readonly mint: RealmAssertionMint;
  readonly entra: EntraAgentAuthority;
  readonly custodyCellOf: RunCustodyCellOf;
  readonly graph: GraphTransport;
  readonly tracer: Tracer;
  readonly logger: LogPort;
  readonly audit: AuditPort;
  readonly now: () => EpochMs;
};

// ── Projections ──────────────────────────────────────────────────────────────

/** What a mint-path fault becomes for the node: `infra-unreachable` (retriable) exactly for `unreachable`, else `authority-unavailable`. */
export type MintPathFrameworkError = Extract<
  FrameworkError,
  { readonly kind: "authority-unavailable" } | { readonly kind: "infra-unreachable" }
>;

/** `T` compiles only when it maps every member of `K` to a `V` and nothing else. */
type ExactRows<
  K extends PropertyKey,
  V,
  T extends { readonly [P in K]: V } & { readonly [P in Exclude<keyof T, K>]: never },
> = T;

/** runAuthorityRefusalOf's rows: each establishment fault's `delegation-not-established` reason (HTTP status: CT-1's table). */
export type EstablishmentRefusalReasonOf = ExactRows<
  EstablishmentFault["kind"],
  DelegationNotEstablishedReason,
  {
    readonly "grant-missing": "grant-missing";
    readonly unconfigured: "unconfigured";
    readonly "federation-rejected": "federation-rejected";
    readonly "reauthorization-required": "refused";
    readonly unreachable: "unreachable";
    readonly "window-closed": "window-closed";
    readonly "custody-defect": "defect";
  }
>;

// ── Function signatures ──

export type CreateCapabilityAuthorityFn = (deps: CapabilityAuthorityDeps) => CapabilityAuthority;

/**
 * Pure: decode the assertion payload (a sanity check on our own endpoint, not trust) and
 * require `aud` ∋ `api://AzureADTokenExchange` and `scope` ∋ both grants. Refused naming every
 * missing grant; an absent exchange audience is the missing `entra-exchange` grant.
 */
export type InspectFederatedAssertionFn = (
  jwt: string,
  capability: AdmittedCapability,
) => Result<FederatedAssertion, Extract<AppAcquisitionFault, { readonly kind: "grant-missing" }>>;

/**
 * The one classification table (AD-8, IN-2), overloaded by grant so a client_credentials
 * failure cannot classify to `reauthorization-required`. The rows live in
 * token-endpoint-error.ts. 429/5xx, timeout and network → unreachable; every other 4xx has an
 * explicit default row and is never `unreachable`. Only reauthorization-required{refused}
 * carries the claims challenge (ADR-0111).
 */
export type ClassifyTokenEndpointErrorFn = {
  (response: TokenEndpointErrorResponse<"client_credentials">): AppAcquisitionFault;
  (response: TokenEndpointErrorResponse<"on-behalf-of" | "refresh">): DelegatedGrantFault;
};

/**
 * Total over MintPathFault. The rendered `scope` is read from the fault itself; an
 * `unreachable` message is rendered from the hop, status digits and fixed words only.
 */
export type FrameworkErrorOfFn = (fault: MintPathFault, agent: AgentClientId) => MintPathFrameworkError;

/**
 * Total over EstablishmentFault by EstablishmentRefusalReasonOf's rows. Only a `refused`
 * refusal carries a claims challenge (ADR-0111).
 */
export type RunAuthorityRefusalOfFn = <F extends EstablishmentFault>(
  fault: F,
) => EstablishmentRefusal & { readonly reason: EstablishmentRefusalReasonOf[F["kind"]] };
