/**
 * Capability Scope — the types of the operation-narrowed handles a node receives, and the
 * parse of a capability name into the handle that serves it, both keyed by the code catalog's
 * keys (`CatalogScope`); this module keeps no second list. Classification and authority mode
 * are decided earlier (catalog, run-start admission). Implementations live in
 * `adapters/graph-capability.ts`; here the handles are interfaces with operation methods and
 * structurally no `client`/`token`/`apiKey` slot.
 *
 * @satisfies US4 — a node declaring `requires:["msgraph:mail.send"]` receives a narrowed handle.
 * @satisfies FR-304 — the handle exposes only the named operation(s); no `client` member exists.
 * @satisfies FR-305 — the handle interfaces declare no `token`/`apiKey` field.
 * @satisfies SC-007 — type-level test in capability-scope.test.ts.
 */

import { match } from "ts-pattern";
import type { Result, FrameworkError } from "@fuguejs/framework";
import { CAPABILITY_CATALOG, resourceOf, type CatalogScope } from "./capability-catalog.js";
import type { GatedCapability } from "./capability-authority-contract.js";
import type { CapabilityResource, CapabilityScope } from "./run-authority-contract.js";

// ── Parsed scope ADT: one variant per code-catalog key; parseScope is the only constructor.
// A catalog key without a handle is a compile error at `CatalogHandles` and the exhaustive matches.

/** The scope a code-catalog key names: provider before the colon, operation after. */
export type ScopeOf<K extends CatalogScope> = K extends `${infer P}:${infer O}`
  ? { readonly provider: P; readonly operation: O }
  : never;

export type DownstreamScope = ScopeOf<CatalogScope>;

// ── Operation-narrowed handle types (FR-304 / FR-305 / SC-007): operation methods only.
// Implementations close over the acquired token privately.

export interface MailSendHandle {
  readonly sendMail: (message: MailMessage) => Promise<Result<MailSendReceipt, FrameworkError>>;
}

export interface SitesReadHandle {
  readonly readSite: (siteId: string) => Promise<Result<SiteContent, FrameworkError>>;
}

export interface DynamicsReadHandle {
  readonly read: (query: DynamicsQuery) => Promise<Result<DynamicsResult, FrameworkError>>;
}

type HandleTable = {
  readonly "msgraph:mail.send": MailSendHandle;
  readonly "msgraph:sites.read": SitesReadHandle;
  readonly "dynamics:read": DynamicsReadHandle;
};

/** The narrowed handle of every code-catalog key; the `CapabilityRegistry` augmentation is this record. */
export type CatalogHandles = { readonly [K in CatalogScope]: HandleTable[K] };

export type OperationNarrowedHandle = CatalogHandles[CatalogScope];

// --- Operation payloads ---
/**
 * `from` is the sender mailbox (id or UPN), required: an app-mode token cannot use
 * `/me/sendMail` (Graph: "/me request is only valid with delegated authentication flow"), so
 * the send targets `/users/{from}/sendMail`. Graph still gates which mailboxes the agent may
 * send as (ApplicationAccessPolicy), so naming one here is not itself authority.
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

/** Type-level map from a parsed scope (or a union of them) to its narrowed handle type, for `buildGraphHandle`. */
export type HandleForScope<S extends DownstreamScope> = {
  readonly [K in CatalogScope]: S extends ScopeOf<K> ? CatalogHandles[K] : never;
}[CatalogScope];

// ───────────────────────────────────────────────────────────────────────────
// Parser
// ───────────────────────────────────────────────────────────────────────────

/** An own key of the code catalog; an inherited name (`__proto__`, `toString`) is not one. */
const isCatalogScope = (name: string): name is CatalogScope => Object.hasOwn(CAPABILITY_CATALOG, name);

/**
 * Parse a capability name into a `DownstreamScope`, defined exactly for the code catalog's
 * keys; any other name (including a data-catalog key with no handle) reads as `undefined`,
 * absence rather than an error. Whether a name is brokered is the catalog's classification,
 * never this parser's.
 */
export const parseScope = (name: string): DownstreamScope | undefined => {
  if (!isCatalogScope(name)) return undefined;
  const colon = name.indexOf(":");
  // Tautological: a catalog key split at its first colon is its `ScopeOf`.
  return { provider: name.slice(0, colon), operation: name.slice(colon + 1) } as DownstreamScope;
};

/** The inverse of `parseScope`: the catalog key the scope parsed from. */
export const scopeName = (scope: DownstreamScope): CatalogScope =>
  `${scope.provider}:${scope.operation}` as CatalogScope;

/**
 * The scope serving `name` stated against `resource`: only when `name` is a code-catalog key
 * and `resource` is the one its handle calls, so the token's audience matches the handle's calls.
 */
const scopeServingAt = (name: string, resource: CapabilityResource): DownstreamScope | undefined =>
  isCatalogScope(name) && CAPABILITY_CATALOG[name].resource === resource ? parseScope(name) : undefined;

export const handleScopeOf = (scope: CapabilityScope): DownstreamScope | undefined => scopeServingAt(scope.name, resourceOf(scope));

/** The scope serving a gated capability at the audience the gate derived, or `undefined`. */
export const servingScopeOf = (gated: GatedCapability): DownstreamScope | undefined =>
  scopeServingAt(gated.capability.name, gated.capability.resource);

/** Which concrete handle a scope yields, mirroring `buildGraphHandle`, testable without an implementation. */
export type HandleKind = "mail.send" | "sites.read" | "dynamics.read";

export const handleKindForScope = (scope: DownstreamScope): HandleKind =>
  match(scope)
    .with({ provider: "msgraph", operation: "mail.send" }, () => "mail.send" as const)
    .with({ provider: "msgraph", operation: "sites.read" }, () => "sites.read" as const)
    .with({ provider: "dynamics" }, () => "dynamics.read" as const)
    .exhaustive();
