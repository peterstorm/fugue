/**
 * Capability Scope — the TYPE of the operation-narrowed handle a node
 * receives, and the parse of a capability name into the handle that serves
 * it, both derived from the code capability catalog (`CAPABILITY_CATALOG` in
 * `capability-catalog.ts`).
 *
 * A node declares `requires: ["msgraph:mail.send"]`. Whether that name is
 * brokered, unknown or passed through, and under which authority mode, is
 * decided before any mint: the catalog classifies it (`classifyCapability`)
 * and run-start admission resolves its mode into the run's access
 * (`run-authority.ts`). For a requirement admission admitted, the capability
 * authority (`adapters/capability-authority.ts`) acquires the credential and
 * hands the node a handle that exposes ONLY the named operation, never a raw
 * downstream client and never a token/key field. This module owns that half
 * PURELY: the narrowed-handle TYPES and the parser (`parseScope`) that names
 * which handle serves a capability. Both are keyed by the code catalog's keys
 * (`CatalogScope`): the catalog is the one list of brokered capabilities, and
 * this module keeps no second one. The concrete implementations live in
 * `adapters/graph-capability.ts` (`buildGraphHandle`, called by the capability
 * authority); here the handles are interfaces with operation methods and
 * structurally no `client`/`token`/`apiKey` slot.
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
import type { GatedCapability } from "./capability-authority-contract.js";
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
// they close over the acquired token privately, but the TYPE the node sees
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
 * message is sent AS — it is REQUIRED and load-bearing: under the code
 * catalog's `app` mode the handle is built over an application-permission
 * token, and Microsoft Graph rejects `/me/sendMail` unconditionally for those
 * ("/me request is only valid with delegated authentication flow"). An app-mode
 * send MUST target `/users/{mailbox}/sendMail`, so the mailbox cannot be implicit
 * — modelling it as a required field makes "send with no sender mailbox"
 * unrepresentable rather than a guaranteed runtime Graph rejection. Graph still
 * gates which mailboxes the agent's own Entra identity may send as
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
 * handle builder (`buildGraphHandle` in `adapters/graph-capability.ts`) say "a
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
 * Parse a capability name into a typed `DownstreamScope`: defined exactly for
 * the code catalog's keys. Parse-don't-validate: the ONLY way to obtain a
 * `DownstreamScope` is through this function, so every downstream scope in the
 * system is a catalog key.
 *
 * A name that is not a code-catalog key reads as `undefined` — first-class
 * ABSENCE, not an error (the same FR-503 shape as `token-cache.ts`'s
 * `lookup`). Its callers ask "which narrowed handle serves this capability?":
 * the capability authority, for a capability admission admitted and the scope
 * gate passed, asks it of the gated capability (`servingScopeOf`), and
 * `handleScopeOf` of a catalog scope; both check the answer's handle against
 * the capability's resource. A data-catalog key with no handle (`msgraph:calendar.read`) is
 * simply not a scope here. Whether a name is brokered, refused (`unknown`, a
 * brokered namespace without the key) or passed through is never this
 * parser's answer: it is the catalog's classification (`classifyCapability`),
 * which run-start admission reads (`run-authority.ts`).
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
 * scope parsed from, the key its handle's catalog resource is read under.
 */
export const scopeName = (scope: DownstreamScope): CatalogScope =>
  `${scope.provider}:${scope.operation}` as CatalogScope;

/** The resource a scope's narrowed handle calls: its code-catalog resource. */
const handleResourceOf = (scope: DownstreamScope): CapabilityResource => CAPABILITY_CATALOG[scopeName(scope)].resource;

/**
 * The narrowed-handle scope serving the capability `name` stated against
 * `resource`: its parsed scope when the name is a code-catalog key AND the
 * resource is the one that key's handle calls. `undefined` otherwise: a key
 * with no handle (`msgraph:calendar.read`), or a code key stated against the
 * other resource, whose token audience the handle's calls would not match.
 */
const scopeServingAt = (name: string, resource: CapabilityResource): DownstreamScope | undefined => {
  const parsed = parseScope(name);
  return parsed !== undefined && handleResourceOf(parsed) === resource ? parsed : undefined;
};

/** The narrowed-handle scope a catalog scope is served by, as the catalog states its resource (`scopeServingAt`). */
export const handleScopeOf = (scope: CapabilityScope): DownstreamScope | undefined => scopeServingAt(scope.name, resourceOf(scope));

/**
 * The narrowed-handle scope serving a gated capability, or `undefined` when no
 * handle serves it at its audience (`scopeServingAt`). The gate derived that
 * audience once, from the resource the capability was admitted against
 * (`gateAdmitted`); the handle calls its code-catalog resource. Serving exactly
 * when the two resources agree means the token's audience is the one the
 * handle's calls need, with no second derivation of it to reconcile.
 */
export const servingScopeOf = (gated: GatedCapability): DownstreamScope | undefined =>
  scopeServingAt(gated.capability.name, gated.capability.resource);

/**
 * The narrowed-handle KIND a parsed scope resolves to, as a stable string tag.
 * Pure mapping naming which concrete handle a scope yields — the same
 * scope→handle selection `buildGraphHandle` (`adapters/graph-capability.ts`)
 * performs when the capability authority builds the real handle; exposed here so the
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
