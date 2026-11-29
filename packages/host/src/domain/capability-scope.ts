/**
 * Capability Scope — parse-don't-validate for downstream capability names and
 * the TYPE of the operation-narrowed handle a node receives, derived from the
 * code capability catalog (`CAPABILITY_CATALOG` in `capability-catalog.ts`).
 *
 * A node declares `requires: ["msgraph:mail.send"]`. Before any token is
 * minted, the broker must turn that raw string into a TYPED scope (so illegal /
 * unknown scopes are rejected once, at the edge) and hand the node a handle
 * that exposes ONLY the named operation — never a raw downstream client and
 * never a token/key field. This module owns both halves PURELY: the parser
 * (`parseScope`) and the narrowed-handle TYPES. Both are keyed by the code
 * catalog's keys (`CatalogScope`): the catalog is the one list of brokered
 * capabilities, and this module keeps no second one. The concrete
 * implementations live in `adapters/graph-capability.ts` (`buildGraphHandle`,
 * wired by the Keycloak broker) — here the handles are interfaces with
 * operation methods and structurally no `client`/`token`/`apiKey` slot.
 *
 * @satisfies US4 — a node declaring `requires:["msgraph:mail.send"]` receives a
 *   narrowed handle; the functional core can NEVER reach a raw downstream
 *   client or token (the handle types below expose neither).
 * @satisfies FR-304 — operation narrowing: the handle exposes only the named
 *   operation(s); the raw client is unreachable, enforced by the type with no
 *   escape hatch (no `client` member exists to widen to).
 * @satisfies FR-305 — no raw token or vendor API key is reachable from
 *   node-executed code: the handle interfaces declare no `token`/`apiKey` field.
 * @satisfies SC-007 — 0 raw-client and 0 token/key fields reachable from a
 *   node's capability handle (type-level test in capability-scope.test.ts).
 */

import { match } from "ts-pattern";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { CAPABILITY_CATALOG, resourceOf, type CatalogScope } from "./capability-catalog.js";
import { audienceOfResource } from "./capability-gate.js";
import type { CapabilityResource, CapabilityScope } from "./run-authority-contract.js";

// ───────────────────────────────────────────────────────────────────────────
// Parsed scope ADT, derived from the code catalog's keys
//
// A `DownstreamScope` is a discriminated union on `provider`, one variant per
// code-catalog key. There is no `DownstreamScope` for a name outside the code
// catalog and no way to pair `msgraph` with a Dynamics operation — the parser
// is the only constructor, so every value in the type came from a catalog
// key. Adding a catalog key without a handle is a COMPILE error at
// `CatalogHandles` and at the exhaustive `match` sites (`handleKindForScope`,
// `buildGraphHandle`).
// ───────────────────────────────────────────────────────────────────────────

/**
 * The scope a code-catalog key names: the namespace before the colon is the
 * provider, the rest the operation (every key matches the catalog grammar,
 * whose namespace holds no colon).
 */
export type ScopeOf<K extends CatalogScope> = K extends `${infer P}:${infer O}`
  ? { readonly provider: P; readonly operation: O }
  : never;

/**
 * A parsed, typed downstream scope: one variant per code-catalog key, so an
 * exhaustive `match` on `provider` and `operation` always knows the scope.
 */
export type DownstreamScope = ScopeOf<CatalogScope>;

// ───────────────────────────────────────────────────────────────────────────
// Operation-narrowed handle types (FR-304 / FR-305 / SC-007)
//
// Each handle interface carries ONLY operation methods. There is deliberately
// NO `client`, `token`, or `apiKey` member: a node holding one of these handles
// has no field to reach a raw vendor client or credential through. The concrete
// implementations (`adapters/graph-capability.ts`) supply the method bodies;
// they close over the app-only token privately, but the TYPE the node sees
// exposes only the operations.
// ───────────────────────────────────────────────────────────────────────────

/** Handle for `msgraph:mail.send` — exposes only `sendMail`, nothing else. */
export interface MailSendHandle {
  readonly sendMail: (message: MailMessage) => Promise<Result<MailSendReceipt, FrameworkError>>;
}

/** Handle for `msgraph:sites.read` — exposes only `readSite`. */
export interface SitesReadHandle {
  readonly readSite: (siteId: string) => Promise<Result<SiteContent, FrameworkError>>;
}

/** Handle for `dynamics:read` — exposes only `read`. */
export interface DynamicsReadHandle {
  readonly read: (query: DynamicsQuery) => Promise<Result<DynamicsResult, FrameworkError>>;
}

/** Which handle each capability yields; `CatalogHandles` reads it once per catalog key. */
type HandleTable = {
  readonly "msgraph:mail.send": MailSendHandle;
  readonly "msgraph:sites.read": SitesReadHandle;
  readonly "dynamics:read": DynamicsReadHandle;
};

/**
 * The narrowed handle of every code-catalog key, keyed by exactly those keys:
 * a catalog key with no `HandleTable` entry fails to compile here. The
 * `CapabilityRegistry` augmentation (`capability-registry.ts`) is this record.
 */
export type CatalogHandles = { readonly [K in CatalogScope]: HandleTable[K] };

/**
 * The union of every operation-narrowed handle. A parsed scope maps to exactly
 * one member of this union (see `handleKindForScope`); no member exposes a raw
 * client or credential, so SC-007 holds for the whole union.
 */
export type OperationNarrowedHandle = CatalogHandles[CatalogScope];

// --- Operation payloads ---
/**
 * A mail to send through the `msgraph:mail.send` handle.
 *
 * `from` is the SENDER MAILBOX (an id or UPN, e.g. `agent@contoso.com`) the
 * message is sent AS — it is REQUIRED and load-bearing: the handle is
 * built over an APP-ONLY (client-credentials / WIF) token, and Microsoft Graph
 * rejects `/me/sendMail` unconditionally for application-permission tokens
 * ("/me request is only valid with delegated authentication flow"). An app-only
 * send MUST target `/users/{mailbox}/sendMail`, so the mailbox cannot be implicit
 * — modelling it as a required field makes "send with no sender mailbox"
 * unrepresentable rather than a guaranteed runtime Graph rejection. Graph still
 * gates which mailboxes the agent's app registration may send as
 * (ApplicationAccessPolicy), so naming a mailbox here is not itself authority.
 */
export type MailMessage = {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
};
export type MailSendReceipt = { readonly messageId: string };
export type SiteContent = { readonly siteId: string; readonly title: string };
export type DynamicsQuery = { readonly entity: string; readonly filter?: string };
export type DynamicsResult = { readonly rows: readonly Readonly<Record<string, unknown>>[] };

/**
 * Type-level map from a parsed scope to its narrowed-handle type. Lets the
 * broker side (`buildGraphHandle` in `adapters/graph-capability.ts`) say "a
 * `msgraph:mail.send` scope yields a `MailSendHandle`" in the types, so node
 * code that requested mail.send is handed exactly the sendMail-only handle.
 * Read per catalog key: a union of scopes maps to the union of their handles.
 */
export type HandleForScope<S extends DownstreamScope> = {
  readonly [K in CatalogScope]: S extends ScopeOf<K> ? CatalogHandles[K] : never;
}[CatalogScope];

// ───────────────────────────────────────────────────────────────────────────
// Parser
// ───────────────────────────────────────────────────────────────────────────

/** An own key of the code catalog; an inherited name (`__proto__`, `toString`) is not one. */
const isCatalogScope = (name: string): name is CatalogScope => Object.hasOwn(CAPABILITY_CATALOG, name);

/**
 * Parse a capability `requires` name into a typed `DownstreamScope`: defined
 * exactly for the code catalog's keys. Parse-don't-validate: the ONLY way to
 * obtain a `DownstreamScope` is through this function, so every downstream
 * scope in the system is a catalog key.
 *
 * A name that is not a code-catalog key reads as `undefined` — first-class
 * ABSENCE, not an error (the same FR-503 shape as `token-cache.ts`'s
 * `lookup`). Both callers, `handleScopeOf` (which the broker's mint path and
 * `provides` call, and which also checks the catalog resource) and the
 * `AGENT_CLIENT_SCOPES` validation in `config.ts`, ask "is this a downstream
 * scope?", a classification with a routine negative case: plain capability
 * names (`http`, `llm`) and ADR-0051 custom names flow through here on every
 * validation and are simply not scopes. Whether a non-scope name is refused
 * (`unknown`, a brokered namespace without the key) or passed through is the
 * catalog's classification (`classifyCapability`), read by the capability
 * gate, not this parser's.
 */
export const parseScope = (name: string): DownstreamScope | undefined => {
  if (!isCatalogScope(name)) return undefined;
  const colon = name.indexOf(":");
  // Tautological: a catalog key split at its first colon is its `ScopeOf`.
  return { provider: name.slice(0, colon), operation: name.slice(colon + 1) } as DownstreamScope;
};

/**
 * Canonical `"<provider>:<operation>"` name for a parsed scope — the inverse of
 * `parseScope` (`parseScope(scopeName(s))` is `s`), so it is the catalog key the
 * scope parsed from. The single source for the scope string the policy gate,
 * the token-cache key, the audit record and the Keycloak `scope` form parameter
 * all use.
 */
export const scopeName = (scope: DownstreamScope): CatalogScope =>
  `${scope.provider}:${scope.operation}` as CatalogScope;

/**
 * Downstream resource/audience a scope's token is narrowed to: the audience of
 * the scope's catalog resource (`audienceOfResource`, `capability-gate.ts`).
 * Graph operations target the Microsoft Graph resource; Dynamics targets the
 * configured per-org Dataverse host (FR-042), `https://<DYNAMICS_ORG_HOST>`.
 *
 * FAIL CLOSED (FR-042): when `dynamicsOrgHost` is UNSET a `dynamics` scope
 * resolves to `undefined`, and the capability gate refuses it with zero egress
 * rather than minting against a placeholder audience. A `graph` scope never
 * depends on the org host, so it always resolves.
 */
export const audienceForScope = (
  scope: DownstreamScope,
  dynamicsOrgHost: string | undefined,
): string | undefined => audienceOfResource(handleResourceOf(scope), dynamicsOrgHost);

/** The resource a scope's narrowed handle calls: its code-catalog resource. */
const handleResourceOf = (scope: DownstreamScope): CapabilityResource => CAPABILITY_CATALOG[scopeName(scope)].resource;

/**
 * The narrowed-handle scope a catalog scope is served by: its parsed scope when
 * its name is a code-catalog key AND its catalog resource is the one that key's
 * handle calls. `undefined` otherwise: a key with no handle
 * (`msgraph:calendar.read`), or a code key a data catalog states against the
 * other resource, whose token audience the handle's calls would not match.
 */
export const handleScopeOf = (scope: CapabilityScope): DownstreamScope | undefined => {
  const parsed = parseScope(scope.name);
  return parsed !== undefined && handleResourceOf(parsed) === resourceOf(scope) ? parsed : undefined;
};

/**
 * The narrowed-handle KIND a parsed scope resolves to, as a stable string tag.
 * Pure mapping naming which concrete handle a scope yields — the same
 * scope→handle selection `buildGraphHandle` (`adapters/graph-capability.ts`)
 * performs when the broker builds the real handle; exposed here so the
 * correspondence is testable without any concrete implementation. Exhaustive
 * over the scope ADT.
 */
export type HandleKind = "mail.send" | "sites.read" | "dynamics.read";

export const handleKindForScope = (scope: DownstreamScope): HandleKind =>
  match(scope)
    .with({ provider: "msgraph", operation: "mail.send" }, () => "mail.send" as const)
    .with({ provider: "msgraph", operation: "sites.read" }, () => "sites.read" as const)
    .with({ provider: "dynamics" }, () => "dynamics.read" as const)
    .exhaustive();
