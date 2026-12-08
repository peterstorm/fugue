/**
 * CT-2 — Capability authority mint path: the acquisition types.
 *
 * Declarations only: types, sealed unions and function signatures, no runtime
 * value. Every type here is declared once, in this file. The modules that build
 * or read these values import them from here and never redeclare them, the
 * realm-mint and Entra-authority ports included (AD-11's domain/port files
 * name these declarations; they do not restate them).
 *
 * What run start already needs of this contract is declared in CT-1 and
 * imported here, never redeclared: `RunMintingAuthority` (the one handle a
 * bracket mints through), `GraphTransport`, `AdmittedCapability` and
 * `BrokeredNamespaces`.
 *
 * A branded type is minted only by the builder its owning module exports, so
 * holding one is a proof of how it was built (for the gate's two brands the
 * contract-brand-single-minter-capability-gate lint rule refuses any other
 * cast, #73):
 *
 *   - federated-assertion.ts   FederatedAssertion (inspectFederatedAssertion: both grants
 *                              and the Entra-exchange audience proven before any Entra egress)
 *   - token-endpoint-error.ts  TransientStatus (classifyTokenEndpointError, the only reading
 *                              of an error response), and the AadstsCode it reads through the
 *                              framework's one builder, parseAadstsCode (#73)
 *   - entra-token-endpoint.ts  AcquiredCredential, ExpiresInSec (the only reading of a 2xx
 *                              Entra response)
 *   - capability-gate.ts       ResourceAudience (audienceOfResource) and GatedCapability
 *                              (gateAdmitted: a match on the admitted capability's resource
 *                              builds that resource's own GatedPairing, compiler-checked)
 *   - run-authority-wiring.ts  EntraIdentityRef (the EntraIdentityResolver it builds from
 *                              mintLegsOf: dark → unconfigured, wired → the directory's identity),
 *                              AuditPort (from its input's audit channel, never its logger)
 *   - acquisition-fault.ts     frameworkErrorOf and runAuthorityRefusalOf, the two total
 *                              projections, each applied in exactly one module
 *   - capability-authority.ts  createCapabilityAuthority (forRun: the only builder of a
 *                              RunMintingAuthority; the run-authority lifecycle its only caller)
 *
 * One acquisition-fault vocabulary, typed per path (AD-8): every acquisition
 * adapter returns only the subset of `AcquisitionFaultOf<H, R>` it can produce,
 * so the app path cannot receive a re-authorization fault and an unreachable
 * state is unrepresentable. No fault carries free text, by type: AADSTS codes,
 * closed configuration keys, admitted capabilities, a refused requirement's
 * name as the node declared it, closed reasons and classifier-minted transient
 * statuses only, so no credential material or response text can ride along
 * (FR-022, INV-3). INV-3's one bounded exception (ADR-0111): a delegated
 * grant's refusal may carry Entra's claims challenge, parsed and written out
 * again by `parseClaimsChallenge`, never its text.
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
  Brand,
  BrokeredNamespaces,
  BrokeredRunAuthority,
  CapabilityResource,
  DelegatedPermissions,
  DelegationLegKey,
  DelegationNotEstablishedReason,
  EntraClientId,
  EntraLegKey,
  EntraTenantId,
  EpochMs,
  EstablishmentRefusal,
  GraphTransport,
  KeycloakLegKey,
  NonEmptyArray,
  RedactedSecret,
  RequirementRoute,
  RunMintingAuthority,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "./run-authority-contract.js";

// ── Entra identities ─────────────────────────────────────────────────────────

/**
 * The agent's own Entra identity, for exactly one identity model (AD-3).
 * `identity` is the Entra application every downstream credential is issued to:
 * the agent identity (agent-id, reached through the agent's own blueprint,
 * which the ref carries so the request, the cache key and the audit record
 * name the same one) or the agent's own app registration. Cache keys and audit
 * records name it.
 * Built only by the wiring's EntraIdentityResolver, from the parsed
 * EntraDirectory, so no capability or DAG definition ever sees the model.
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
 * An agent client's Entra identity, or why there is none. Built by the wiring
 * from the one mintLegsOf decision: either leg dark → `unconfigured{keys:
 * every missing key, why: "absent"}` for every agent, so an acquisition ends
 * before any cell with zero realm and Entra egress (FR-015, NFR-010).
 */
export type EntraIdentityResolver = (
  agent: AgentClientId,
) => Result<EntraIdentityRef, Extract<AppAcquisitionFault, { readonly kind: "unconfigured"; readonly why: "absent" }>>;

/** The resource an audience was derived for: a phantom key, never present at run time. */
declare const __audienceResource: unique symbol;

/**
 * The downstream resource a credential is narrowed to: `https://graph.microsoft.com`
 * or the configured Dataverse host. Built only by audienceOfResource, which
 * gateAdmitted calls with the admitted capability's resource. An app credential is requested at Entra as
 * `<resource>/.default`; a delegated one as `<resource>/<permission>` for each
 * of its DelegatedRequest's permissions (ADR-0106).
 *
 * Distributive over the resource `R` it was derived for (#73), which it
 * carries by type, so an audience of one resource is not one of another.
 */
export type ResourceAudience<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? Brand<string, "ResourceAudience"> & { readonly [__audienceResource]: R }
  : never;

/**
 * An admitted capability of resource `R` with an audience of that same
 * resource, distributive over it (#73): a value pairing one capability with
 * another resource's audience does not compile. What GatedCapability brands,
 * and what the gate builds per resource before branding it.
 */
export type GatedPairing<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? { readonly capability: AdmittedCapability & { readonly resource: R }; readonly audience: ResourceAudience<R> }
  : never;

/**
 * An admitted capability the gate let through, with the one audience derived
 * from its own resource: a branded GatedPairing, so a spread that replaces the
 * audience of a branded one with another resource's does not compile either.
 * Built only in capability-gate.ts, by gateAdmitted, which matches the
 * capability's resource and builds that resource's own pairing, so the
 * compiler checks it; the brand adds only that the gate passed. The access
 * cells key and request by this one value.
 */
export type GatedCapability<R extends CapabilityResource = CapabilityResource> = R extends CapabilityResource
  ? Brand<GatedPairing<R>, "GatedCapability">
  : never;

/**
 * What a delegated grant (on-behalf-of or refresh) asks Entra for: the audience
 * gateAdmitted derived, and the exact permissions the capability was admitted
 * with (ADR-0106), each requested as `<audience>/<permission>`, never
 * `.default`. The permission names carry no resource, so a request cannot ask
 * for another resource's permission.
 */
export type DelegatedRequest = { readonly audience: ResourceAudience; readonly permissions: DelegatedPermissions };

// ── Federation ───────────────────────────────────────────────────────────────

/**
 * A grant a federation assertion must carry (AD-4): the Entra-exchange grant,
 * which also audiences the assertion for `api://AzureADTokenExchange`, and the
 * capability's own grant. The capability grant names an admitted capability,
 * never a bare string, so no response text can stand in for it.
 * frameworkErrorOf renders each as its realm scope token: `entra-exchange`, or
 * the admitted capability's name.
 */
export type FederationGrant =
  | { readonly kind: "entra-exchange" }
  | { readonly kind: "capability"; readonly capability: AdmittedCapability };

/**
 * An agent's realm assertion, proven by inspectFederatedAssertion to carry the
 * Entra-exchange audience and both grants for `capability`, so it federates
 * only that capability. Its token is presented to Entra only as the
 * `client_assertion` of the agent's own identity (FR-002); it is never a
 * human-subject token (the realm mint is client_credentials only, FR-003).
 */
export type FederatedAssertion = Brand<
  { readonly token: RedactedSecret; readonly capability: AdmittedCapability },
  "FederatedAssertion"
>;

// ── The acquisition-fault vocabulary (AD-8) ──────────────────────────────────

/** The hop an acquisition failed to reach. */
export type Hop = "realm" | "entra" | "custody-store";

/**
 * Why a delegated credential needs its initiator again (LC-1): Entra refused
 * the grant (`refused`), or the run's custody is past its expiry
 * (`custody-expired`), absent (`custody-absent`), or present but unopenable
 * (`custody-unopenable`: sealed under a key the keyring no longer holds, or
 * bytes that fail authentication under the run's binding; #73, ADR-0114). Each
 * is the initiator's to answer by re-authorizing.
 *
 * Derived from the framework's `reauthorization-required` cause, the one owner
 * of the set: every reason here reaches that cause through frameworkErrorOf,
 * so the two cannot drift, and a reason the framework adds reaches every
 * exhaustive match on this type as a compile error.
 */
export type ReauthorizationReason = Extract<AuthorityUnavailableCause, { readonly kind: "reauthorization-required" }>["reason"];

/**
 * A re-authorization reason with what it may carry, distributive over `R`:
 * Entra's refusal of a delegated grant may carry the claims challenge the
 * initiator's next token must satisfy (ADR-0111: a Conditional Access step-up,
 * or a continuous-access-evaluation revocation); a custody reason never does,
 * by type. The acquisition fault, the parked status and the
 * framework cause all carry this one shape.
 */
export type ReauthorizationNeed<R extends ReauthorizationReason = ReauthorizationReason> = R extends "refused"
  ? { readonly reason: R; readonly claims?: ClaimsChallenge }
  : { readonly reason: R };

/**
 * A transient HTTP status: 429 or 500–599. Minted only by
 * classifyTokenEndpointError, so an `unreachable` fault cannot carry a status
 * that is a settled answer (a 400 or a 401), and the transient/settled
 * distinction (NFR-021) holds by type.
 */
export type TransientStatus = Brand<number, "TransientStatus">;

/** Closed: no response text. frameworkErrorOf renders it from the status digits and fixed words only. */
export type UnreachableCause =
  | { readonly kind: "status"; readonly status: TransientStatus }
  | { readonly kind: "timeout" }
  | { readonly kind: "network" };

/**
 * An identity-leg configuration key: the only thing an `unconfigured{why:
 * "absent"}` fault can name, since only configuration the host reads can be
 * absent from it.
 */
export type IdentityLegKey = KeycloakLegKey | EntraLegKey | DelegationLegKey;

/**
 * What an `unconfigured{why: "rejected"}` fault names, closed so it can never
 * carry response text: an identity-leg configuration key the identity provider
 * rejected (the realm refused the agent's client credentials), the
 * `offline_access` consent an on-behalf-of response lacked (D8 a), or the Entra
 * admin consent of the blueprint's delegated permissions that AADSTS 65001 and
 * 82014 report missing (D8 b). The two consents are Entra-side grants, never
 * host configuration, so they are never `absent`.
 */
export type ConfigKey = IdentityLegKey | "offline_access" | "delegated-permission-consent";

/**
 * Which part of the federated assertion Entra did not match. Derived from the
 * framework's `federation-rejected` cause, the one owner of the set (its
 * runtime list is FEDERATION_REJECTION_REASONS, #73), as ReauthorizationReason is.
 */
export type FederationRejectionReason = FederationRejectedCause["reason"];

/**
 * An Entra AADSTS error code, copied from the response's error codes; never
 * the description. The framework's brand (#73), so the code a fault carries is
 * the one its `federation-rejected` cause persists.
 */
export type { AadstsCode } from "@fuguejs/framework";

/**
 * The one acquisition-fault family. `H` is the set of hops a path can fail to
 * reach and `R` the re-authorization reasons it can produce; with `R = never`
 * no `reauthorization-required` variant is representable.
 *
 *   - grant-missing: the realm refused (invalid_scope) or omitted a grant, or
 *     the minted assertion lacks the Entra-exchange audience. Zero Entra egress.
 *   - unconfigured: `absent` names the identity-leg keys the host's configuration
 *     lacks (zero egress); `rejected` names the configuration key or Entra-side
 *     consent (offline_access, delegated-permission-consent) the identity
 *     provider refused. A consent is never `absent`, by type.
 *   - federation-rejected: Entra refused the federated assertion (AADSTS 70021,
 *     700211, 700212, 700213), a settled answer distinct from `unreachable`.
 *   - reauthorization-required: Entra refused a delegated grant, or custody is
 *     expired, absent or unopenable; never answered by falling back to `app` (FR-010). A
 *     refusal may carry Entra's claims challenge (ReauthorizationNeed,
 *     ADR-0111); a custody reason never does.
 *   - unreachable: 429, 5xx, a timeout or a network failure, after exactly one
 *     transport call; never retried internally (NFR-021).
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
 * establishDelegation and reestablishDelegation: the realm mint, the
 * on-behalf-of exchange, the custody write and the LC-1 guards.
 *
 *   - window-closed (IN-19): LC-1's past-expiry guard, the run window closed
 *     before custody could be written; non-retriable, never `unreachable`.
 *   - custody-defect: a guard fault that cannot occur unless the code is wrong;
 *     failed closed.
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
 * Everything the mint path can fail with. Each variant carries the requirement
 * it is about, so frameworkErrorOf renders the scope of the capability that
 * faulted and no caller can pair a fault with another requirement's name:
 *
 *   - acquisition-failed: the admitted capability the path was acquiring and
 *     its acquisition fault (every path's subset is assignable to AcquisitionFault).
 *   - not-admitted: routeRequirement's refused-not-admitted. There is no admitted
 *     capability to carry, and the broker holds no catalog, so the fault carries
 *     the refused route, which names the requirement as the node declared it.
 */
export type MintPathFault =
  | { readonly kind: "acquisition-failed"; readonly capability: AdmittedCapability; readonly fault: AcquisitionFault }
  | { readonly kind: "not-admitted"; readonly route: RefusedNotAdmittedRoute };

// ── Token-endpoint error responses (the classifier's only input) ─────────────

/** The grants an identity token endpoint is asked for. The realm is asked only for client_credentials (FR-003). */
export type TokenEndpointGrant = "client_credentials" | "on-behalf-of" | "refresh";

/**
 * The OAuth error codes a token endpoint answer is read for (RFC 6749 §5.2,
 * OpenID Connect Core §3.1.2.6, and the server-side codes the realm and Entra
 * return). Closed: an `error` outside it is never carried, so the classifier
 * decides that answer from its status and AADSTS codes alone.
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
 * What a token endpoint answered other than a 2xx, or that it did not answer:
 * the status, the OAuth error code, Entra's AADSTS codes and, when Entra named
 * one, its claims challenge as `parseClaimsChallenge` wrote it out again
 * (ADR-0111), never the description or any other response text. A transport
 * rejection is `timeout` (the request deadline elapsed) or `network`, so the
 * HTTP adapters hand every failure to the classifier and classify nothing
 * themselves. `status` and `errorCodes` are raw digits: only the classifier
 * mints a TransientStatus or an AadstsCode from them, and only the classifier
 * decides which fault, if any, carries `claims`.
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
 * One failed token request, by grant. The realm answers only client_credentials,
 * and its failure carries the grants the mint requested, so a realm refusal of
 * the scope (invalid_scope) names them; Entra answers every grant.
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
 * A resource access credential issued to the agent's Entra identity (app) or
 * on behalf of the initiator by it (delegated). The access token is a
 * RedactedSecret, so serializing, stringifying or inspecting a credential
 * renders `[redacted]` (FR-022); only the narrowed handle's request builder
 * reveals it, to set the downstream bearer. Built only by
 * entra-token-endpoint.ts; a refresh credential in a refresh response never
 * reaches it (D1).
 */
export type AcquiredCredential = Brand<
  { readonly accessToken: RedactedSecret; readonly expiresInSec: ExpiresInSec },
  "AcquiredCredential"
>;

/**
 * A credential's lifetime in whole seconds, from a 2xx response's `expires_in`:
 * a positive integer. Minted only by entra-token-endpoint.ts's response parser,
 * which refuses a zero, negative, fractional, non-finite or absent `expires_in`,
 * so no credential is cached for a lifetime the endpoint did not grant.
 */
export type ExpiresInSec = Brand<number, "ExpiresInSec">;

/** The one on-behalf-of exchange of establishment: the first access credential and the refresh credential custody seals once (D1). */
export type DelegationEstablished = { readonly access: AcquiredCredential; readonly refresh: RedactedSecret };

// ── Ports (AD-11: each with an HTTP and an unwired adapter, selected together by mintLegsOf) ──

/**
 * The agent's realm assertion for one capability: client_credentials with
 * `scope="entra-exchange <capability>"` and no `audience` parameter (AD-4).
 * Every non-2xx answer goes through classifyTokenEndpointError; the 2xx
 * assertion goes through inspectFederatedAssertion before it is returned.
 */
export type RealmAssertionMint = {
  readonly mintFederationAssertion: (
    agent: AgentClientId,
    capability: AdmittedCapability,
    signal: AbortSignal,
  ) => Promise<Result<FederatedAssertion, AppAcquisitionFault>>;
};

/**
 * Turns a federated assertion into a resource credential under the agent's own
 * Entra identity, for exactly one identity model (AD-3): agent-id (blueprint
 * with fmi_path, then the agent identity with T1) or app-registration (the
 * agent's app with the realm assertion). No client secret or certificate is
 * ever presented (FR-012).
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
 * One delegated access-cell miss, as the run's custody cell redeems it: the
 * capability and its audience travel as the one GatedCapability gateAdmitted
 * built, so a redeem cannot pair one capability with another's resource, and
 * the permissions as the run's delegated route for that capability carried
 * them, the ones it was admitted with (ADR-0106).
 */
export type DelegatedRedeem = {
  readonly identity: EntraIdentityRef;
  readonly gated: GatedCapability;
  readonly permissions: DelegatedPermissions;
};

/**
 * A user-delegated run's one custody cell, created once per forRun over that
 * run's BoundAuthority (createRunCustodyCell, CT-3) and dying with it. Each
 * redeem reads the write-once custody record, opens it under the run's own
 * binding, mints, and redeems through the agent identity; its only write is
 * the revoke after Entra refuses (D1). The capability authority holds no
 * custody store, cipher or custody decision: it only asks.
 */
export type RunCustodyCell = {
  readonly redeem: (request: DelegatedRedeem, signal: AbortSignal) => Promise<Result<AcquiredCredential, AcquisitionFault>>;
};

/** createRunCustodyCell partially applied by the wiring; called only inside forRun, once per user-delegated run. */
export type RunCustodyCellOf = (bound: BoundAuthority<UserDelegatedAuthority>) => RunCustodyCell;

// ── The capability authority ─────────────────────────────────────────────────

/**
 * Boot-scoped. `forRun` returns the run's broker, closed over the bound
 * authority, and its origin (`originOf(bound.authority)`): the only builder of
 * that pair, called only by the run-authority lifecycle, once per bracket.
 * The broker never reads `inv.origin` (AD-1) and routes each requirement only
 * through routeRequirement over the run's access (AD-2): an app-access run has
 * no delegated path.
 */
export type CapabilityAuthority = {
  readonly forRun: (bound: BoundAuthority<BrokeredRunAuthority>) => RunMintingAuthority;
};

/**
 * The wiring's audit channel, nominally distinct from the diagnostic logger, so
 * a deps record that swaps `logger` and `audit` does not compile: audit
 * records never land in diagnostics and diagnostics never land in the audit
 * trail (FR-021, FR-022). Built only by composeRunAuthorityWiring, from its
 * input's `audit` channel, never from its `logger`.
 */
export type AuditPort = Brand<LogPort, "AuditPort">;

/**
 * The capability authority's dependencies: no catalog and no legs. The run's
 * access and the boot namespace set carry every fact the mint path needs, and
 * `identityOf` carries the one dark-leg decision.
 *
 *   - assignedScopes: the realm-side assignment (AGENT_CLIENT_SCOPES) gateAdmitted
 *     reads; an unassigned scope is refused before any egress (FR-013).
 *   - dynamicsOrgHost: the DYNAMICS_ORG_HOST config parsed at boot (#73), from
 *     which gateAdmitted builds a `dynamics` audience; absent, such a capability
 *     is refused dynamics-org-host-unset (FR-042).
 *   - logger: diagnostics only; no audit record is written to it.
 *   - audit: the wiring's audit channel; every mint, reuse and refusal is one
 *     structured record (brokerAuditPayload) carrying run, node, agent client,
 *     Entra identity, scope, authority mode and, for user-origin runs, the
 *     initiator, and no credential material (FR-021, FR-022).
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

/**
 * A table keyed by exactly `K` with `V` values: `T` compiles only when it maps
 * every member of `K` and nothing else.
 */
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

// ── Function signatures (each bound to its module by the plan's export bindings) ──

/** capability-authority.ts. */
export type CreateCapabilityAuthorityFn = (deps: CapabilityAuthorityDeps) => CapabilityAuthority;

/**
 * Pure: decode the minted assertion's payload (our own token endpoint over
 * TLS: a sanity check, not trust) and require `aud` ∋ `api://AzureADTokenExchange`
 * and `scope` ∋ both grants. Refused naming every missing grant; an absent
 * exchange audience is the missing `entra-exchange` grant; an undecodable
 * payload proves neither.
 */
export type InspectFederatedAssertionFn = (
  jwt: string,
  capability: AdmittedCapability,
) => Result<FederatedAssertion, Extract<AppAcquisitionFault, { readonly kind: "grant-missing" }>>;

/**
 * The one table (AD-8, IN-2), overloaded by grant, so a client_credentials
 * failure cannot classify to `reauthorization-required`. Realm invalid_scope
 * → grant-missing naming the requested grants; realm client-authentication 4xx
 * → unconfigured{keys: [KEYCLOAK_AGENT_CLIENT_CREDENTIALS], why: rejected};
 * AADSTS 700211 → federation-rejected{issuer}, 700212 → {audience}, 700213 →
 * {subject}, 70021 → {unknown}; AADSTS 65001 and 82014 on on-behalf-of →
 * unconfigured{keys: [delegated-permission-consent], why: rejected}, matched
 * before the error codes; invalid_grant, interaction_required and
 * consent_required on on-behalf-of or refresh → reauthorization-required{refused};
 * invalid_client, unauthorized_client, unsupported_grant_type and
 * invalid_resource on on-behalf-of or refresh → client_credentials' Entra
 * answer, federation-rejected{unknown};
 * 429 and 5xx → unreachable{cause: status, the TransientStatus it mints};
 * timeout, network → unreachable; every other 4xx has its hop and grant's
 * explicit default row and is never `unreachable`. Copies codes only, and the
 * failure's parsed claims challenge onto reauthorization-required{refused}
 * alone (ADR-0111): no other row, and no client_credentials row, carries it.
 */
export type ClassifyTokenEndpointErrorFn = {
  (response: TokenEndpointErrorResponse<"client_credentials">): AppAcquisitionFault;
  (response: TokenEndpointErrorResponse<"on-behalf-of" | "refresh">): DelegatedGrantFault;
};

/**
 * Total over MintPathFault, applied only in capability-authority.ts. The
 * rendered `scope` is the faulting requirement's, read from the fault itself:
 * an acquisition-failed fault's admitted capability name, or a not-admitted
 * fault's refused route name. `agentClientId` is `agent`. By the acquisition
 * fault's kind: grant-missing → federation-grant-missing{grants};
 * unconfigured → authority-unconfigured{missing: keys}; federation-rejected →
 * federation-rejected{reason}; reauthorization-required →
 * reauthorization-required{reason}, a refusal's claims challenge kept;
 * unreachable → infra-unreachable, its
 * message rendered from the hop, the status digits and fixed words only.
 * not-admitted → capability-not-admitted.
 */
export type FrameworkErrorOfFn = (fault: MintPathFault, agent: AgentClientId) => MintPathFrameworkError;

/**
 * Total over EstablishmentFault by EstablishmentRefusalReasonOf's rows, applied
 * only in run-authority-lifecycle.ts. A re-authorization fault's claims
 * challenge rides onto its `refused` refusal (ADR-0111); no other reason
 * carries one.
 */
export type RunAuthorityRefusalOfFn = <F extends EstablishmentFault>(
  fault: F,
) => EstablishmentRefusal & { readonly reason: EstablishmentRefusalReasonOf[F["kind"]] };
