/**
 * Capability catalog (AD-2): the single definition of every brokered capability, its
 * authority mode and its downstream resource. INV-2 owner: every module reads a mode through
 * `authorityOf`; none keeps a second table.
 *
 * Every entry declares `authority` and `resource`, with no default (FR-005). A catalog arriving
 * as data is parsed once at boot (`loadCapabilityCatalog`), refused naming every offending
 * capability. A parsed catalog is frozen and its set, delete and clear throw.
 *
 * This module is the one minter of the catalog brands CT-1 declares (`CapabilityScope`,
 * `CapabilityCatalog`, `AdmittedCapability`, `DelegatedPermissions`, `BrokeredNamespaces`),
 * each through one module-private cast; the contract-brand-single-minter-catalog lint rule
 * refuses `as <brand>` for them elsewhere.
 *
 * A delegated entry names the exact permissions its credential is requested with (ADR-0106);
 * an app entry names none (always `.default`). A built-in capability is delegated only with
 * permissions its handle can use (`DELEGABLE_PERMISSIONS`, ADR-0109); an embedder-only
 * capability has no bound here.
 *
 * CAPABILITY_AUTHORITY (ADR-0108) changes how a capability is authorized, never which exist:
 * each override replaces one entry's grant, keeping the catalog's resource.
 *
 * A raw requirement in a brokered namespace (built-in `msgraph`, `dynamics`, or any catalog
 * key's prefix) without a catalog key is `unknown`, refused at admission, never passed through
 * as unbrokered; case, whitespace and invisible-character variants count (`inBrokeredNamespace`).
 */

import type { Result } from "@fuguejs/framework";
import { err, mapErr, ok } from "@fuguejs/framework";
import { byCodeUnit } from "./code-unit-order.js";
import type { AgentClientId } from "./auth.js";
import type {
  AdmittedCapability,
  AuthorityMode,
  BrokeredNamespaces,
  CapabilityCatalog,
  CapabilityDefinition,
  CapabilityRequirement,
  CapabilityResource,
  CapabilityScope,
  DelegatedPermission,
  DelegatedPermissions,
  RawCapabilityRequirement,
  RequirementRef,
} from "./run-authority-contract.js";
import type { Brand, NonEmptyArray } from "./primitives.js";

// ── Definitions ──────────────────────────────────────────────────────────────

/** A code-catalog entry, before the parse; a delegated entry names permissions as Entra spells them. */
export type CapabilityDefinitionInput =
  | { readonly authority: "app"; readonly resource: CapabilityResource }
  | { readonly authority: "delegated"; readonly resource: CapabilityResource; readonly permissions: NonEmptyArray<string> };

/** The host's own catalog. Every existing capability declares `app` explicitly (AS-009). */
export const CAPABILITY_CATALOG = {
  "msgraph:mail.send": { authority: "app", resource: "graph" },
  "msgraph:sites.read": { authority: "app", resource: "graph" },
  "dynamics:read": { authority: "app", resource: "dynamics" },
} as const satisfies Record<string, CapabilityDefinitionInput>;

/** The code catalog's keys, known at compile time; types the handle registry augmentation. */
export type CatalogScope = keyof typeof CAPABILITY_CATALOG;

const AUTHORITY_MODES: readonly AuthorityMode[] = ["app", "delegated"];
const RESOURCES: readonly CapabilityResource[] = ["graph", "dynamics"];

// ── The capability name grammar ──────────────────────────────────────────────

/** `<namespace>:<operation>`, exactly one colon; the namespace is lowercase. */
const CAPABILITY_NAME = /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type CapabilityName = Brand<string, "CapabilityName">;

export type CapabilityNameMalformed = { readonly kind: "capability-name-malformed"; readonly raw: string };

/**
 * The one parser of the key grammar, for catalog keys and AGENT_CLIENT_SCOPES names alike, so
 * a name one accepts is a name the other could define.
 */
export const parseCapabilityName = (raw: string): Result<CapabilityName, CapabilityNameMalformed> =>
  CAPABILITY_NAME.test(raw) ? ok(raw as CapabilityName) : err({ kind: "capability-name-malformed", raw });

// ── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Why a catalog was refused. An entry fault names the capability (the key as given), never a
 * value. `authority-missing` and `resource-missing` also cover an entry that is not a plain
 * object; `permissions-missing` is a delegated entry with no `permissions`, or an empty list;
 * `permissions-not-delegated` is an app entry naming permissions; `override-uncatalogued` is a
 * CAPABILITY_AUTHORITY key the catalog does not define; `override-field-forbidden` is an
 * override setting anything but `authority` and `permissions`.
 */
export type CatalogFault =
  | { readonly kind: "catalog-not-a-record" }
  | {
      readonly kind:
        | "scope-malformed"
        | "authority-missing"
        | "authority-unknown"
        | "resource-missing"
        | "resource-unknown"
        | "permissions-missing"
        | "permissions-malformed"
        | "permissions-not-delegated"
        | "permissions-beyond-capability"
        | "override-uncatalogued"
        | "override-field-forbidden";
      readonly capability: string;
    };

type EntryFault = Exclude<CatalogFault, { readonly kind: "catalog-not-a-record" }>;

export type CapabilityCatalogInvalid = {
  readonly kind: "capability-catalog-invalid";
  readonly faults: NonEmptyArray<CatalogFault>;
};

/** A plain object: prototype `Object.prototype` or null. An array, a Map, a Date or a class instance is not one. */
const isRecord = (raw: unknown): raw is Readonly<Record<string, unknown>> => {
  if (typeof raw !== "object" || raw === null) return false;
  const prototype: unknown = Object.getPrototypeOf(raw);
  return prototype === Object.prototype || prototype === null;
};

const fieldOf = <T extends string>(
  capability: string,
  value: unknown,
  members: readonly T[],
  missing: EntryFault["kind"],
  unknown: EntryFault["kind"],
): Result<T, EntryFault> => {
  const member = members.find((m) => m === value);
  if (member !== undefined) return ok(member);
  return err({ kind: value === undefined ? missing : unknown, capability });
};

// ── Delegated permissions ────────────────────────────────────────────────────

/** A delegated permission as Entra names it; no leading '.', so `.default` is outside it. */
const DELEGATED_PERMISSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Not a resource's permission; the host asks for `offline_access` itself. */
const OIDC_SCOPES: ReadonlySet<string> = new Set(["openid", "profile", "email", "offline_access"]);

export type PermissionsFault = "permissions-missing" | "permissions-malformed";

const isDelegatedPermission = (raw: unknown): raw is string =>
  typeof raw === "string" && DELEGATED_PERMISSION.test(raw) && !OIDC_SCOPES.has(raw.toLowerCase());

/**
 * The one parser of delegated permissions, for the catalog and the run store's persisted
 * access. The result is deduplicated, sorted by code unit (so equal sets compare element by
 * element) and frozen.
 */
export const parseDelegatedPermissions = (raw: unknown): Result<DelegatedPermissions, PermissionsFault> => {
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) return err("permissions-missing");
  if (!Array.isArray(raw)) return err("permissions-malformed");
  const elements: readonly unknown[] = raw;
  const permissions = elements.filter(isDelegatedPermission);
  if (permissions.length !== elements.length) return err("permissions-malformed");
  const canonical = [...new Set(permissions)].sort(byCodeUnit);
  return ok(Object.freeze(canonical as DelegatedPermission[]) as unknown as DelegatedPermissions);
};

/** Canonical permission lists (sorted, no repeat) name the same permissions iff equal element by element. */
export const samePermissions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((permission, i) => permission === b[i]);

// ── Delegable permissions (ADR-0109) ─────────────────────────────────────────

/** `standard`: the least the handle needs (onboarding proposes it); `permitted`: every one it can use. */
export type DelegablePermissions = {
  readonly standard: NonEmptyArray<string>;
  readonly permitted: NonEmptyArray<string>;
};

/**
 * Every code-catalog capability's delegable permissions; a built-in without a bound does not
 * compile.
 *
 *   - `msgraph:mail.send`: Mail.Send sends as the user; Mail.Send.Shared also from a mailbox
 *     the user may send as.
 *   - `msgraph:sites.read`: Sites.Read.All reaches every site the user can; Sites.Selected only
 *     those also granted to the agent.
 *   - `dynamics:read`: Dataverse's one delegated permission is user_impersonation.
 *
 * Delegated, "All" never exceeds what this user can already reach.
 */
export const DELEGABLE_PERMISSIONS = {
  "msgraph:mail.send": { standard: ["Mail.Send"], permitted: ["Mail.Send", "Mail.Send.Shared"] },
  "msgraph:sites.read": { standard: ["Sites.Read.All"], permitted: ["Sites.Read.All", "Sites.Selected"] },
  "dynamics:read": { standard: ["user_impersonation"], permitted: ["user_impersonation"] },
} as const satisfies Record<CatalogScope, DelegablePermissions>;

/** A capability's delegable permissions, or `undefined` for one the code catalog does not define. */
export const delegableOf = (capability: string): DelegablePermissions | undefined =>
  Object.hasOwn(DELEGABLE_PERMISSIONS, capability) ? DELEGABLE_PERMISSIONS[capability as CatalogScope] : undefined;

/** True when every permission is one the capability's handle can use, or the capability has no bound. */
const withinDelegable = (capability: string, permissions: DelegatedPermissions): boolean => {
  const permitted: readonly string[] | undefined = delegableOf(capability)?.permitted;
  return permitted === undefined || permissions.every((permission) => permitted.includes(permission));
};

/** The only minter of a CapabilityScope. Scope and definition are frozen. */
const scopeOf = (name: CapabilityName, definition: CapabilityDefinition): CapabilityScope => {
  const scope: { readonly name: CapabilityName; readonly definition: CapabilityDefinition } = { name, definition: Object.freeze(definition) };
  return Object.freeze(scope) as CapabilityScope;
};

const readOnly = (): never => {
  throw new TypeError("a parsed capability catalog is read-only");
};

/** A frozen Map whose set, delete and clear throw (`Object.freeze` alone leaves a Map's entries writable). */
class FrozenCatalog extends Map<string, CapabilityScope> {
  constructor(scopes: readonly CapabilityScope[]) {
    super();
    for (const scope of scopes) super.set(scope.name, scope);
    Object.freeze(this);
  }
  override set(): never {
    return readOnly();
  }
  override delete(): never {
    return readOnly();
  }
  override clear(): never {
    return readOnly();
  }
}

/** The only minter of a CapabilityCatalog: each scope keyed by its own name. */
const catalogOf = (scopes: readonly CapabilityScope[]): CapabilityCatalog => {
  const catalog: ReadonlyMap<string, CapabilityScope> = new FrozenCatalog(scopes);
  return catalog as CapabilityCatalog;
};

/**
 * A scope's authority with what its mode carries (ADR-0106), so mode and permissions are read
 * together, never paired by hand. What a CAPABILITY_AUTHORITY override replaces (ADR-0108).
 */
export type AuthorityGrant =
  | { readonly mode: "app" }
  | { readonly mode: "delegated"; readonly permissions: DelegatedPermissions };

const APP_GRANT: AuthorityGrant = Object.freeze({ mode: "app" });

/** The one reading of mode and raw `permissions`, for catalog entries and overrides alike. */
const grantFrom = (capability: string, authority: AuthorityMode, permissions: unknown): Result<AuthorityGrant, EntryFault> => {
  if (authority === "app") {
    return permissions === undefined ? ok(APP_GRANT) : err({ kind: "permissions-not-delegated", capability });
  }
  const parsed = parseDelegatedPermissions(permissions);
  if (!parsed.ok) return err({ kind: parsed.error, capability });
  return withinDelegable(capability, parsed.value)
    ? ok({ mode: "delegated", permissions: parsed.value })
    : err({ kind: "permissions-beyond-capability", capability });
};

const definitionOf = (grant: AuthorityGrant, resource: CapabilityResource): CapabilityDefinition =>
  grant.mode === "app" ? { authority: "app", resource } : { authority: "delegated", resource, permissions: grant.permissions };

const parseEntry = (key: string, entry: unknown): Result<CapabilityScope, readonly EntryFault[]> => {
  const fields = isRecord(entry) ? entry : {};
  const name = parseCapabilityName(key);
  const authority = fieldOf(key, fields["authority"], AUTHORITY_MODES, "authority-missing", "authority-unknown");
  const resource = fieldOf(key, fields["resource"], RESOURCES, "resource-missing", "resource-unknown");
  const grant = authority.ok && resource.ok ? grantFrom(key, authority.value, fields["permissions"]) : undefined;
  if (name.ok && resource.ok && grant?.ok === true) return ok(scopeOf(name.value, definitionOf(grant.value, resource.value)));
  const malformed: readonly EntryFault[] = name.ok ? [] : [{ kind: "scope-malformed", capability: key }];
  const checked: readonly Result<unknown, EntryFault>[] = grant === undefined ? [authority, resource] : [grant];
  return err([...malformed, ...checked.flatMap((field) => (field.ok ? [] : [field.error]))]);
};

/** Parse a catalog from any source, reporting every fault, not the first. */
export const parseCapabilityCatalog = (raw: unknown): Result<CapabilityCatalog, NonEmptyArray<CatalogFault>> => {
  if (!isRecord(raw)) return err([{ kind: "catalog-not-a-record" }]);
  const entries = Object.entries(raw).map(([name, entry]) => parseEntry(name, entry));
  const [first, ...rest] = entries.flatMap((entry) => (entry.ok ? [] : entry.error));
  if (first !== undefined) return err([first, ...rest]);
  return ok(catalogOf(entries.flatMap((entry) => (entry.ok ? [entry.value] : []))));
};

// ── Authority overrides (CAPABILITY_AUTHORITY, ADR-0108) ─────────────────────

/** CAPABILITY_AUTHORITY as the host config read it, entries not yet parsed. */
export type AuthorityOverridesSource = Readonly<Record<string, unknown>>;

const OVERRIDE_FIELDS: ReadonlySet<string> = new Set(["authority", "permissions"]);

type AuthorityOverride = { readonly name: CapabilityName; readonly grant: AuthorityGrant };

const overriddenNameOf = (catalog: CapabilityCatalog, key: string): Result<CapabilityName, EntryFault> => {
  const name = parseCapabilityName(key);
  if (!name.ok) return err({ kind: "scope-malformed", capability: key });
  return catalog.has(name.value) ? name : err({ kind: "override-uncatalogued", capability: key });
};

const parseOverride = (catalog: CapabilityCatalog, key: string, entry: unknown): Result<AuthorityOverride, readonly EntryFault[]> => {
  const fields = isRecord(entry) ? entry : {};
  const name = overriddenNameOf(catalog, key);
  const authority = fieldOf(key, fields["authority"], AUTHORITY_MODES, "authority-missing", "authority-unknown");
  const grant = authority.ok ? grantFrom(key, authority.value, fields["permissions"]) : authority;
  const forbidden = Object.keys(fields).some((field) => !OVERRIDE_FIELDS.has(field));
  if (name.ok && grant.ok && !forbidden) return ok({ name: name.value, grant: grant.value });
  const faults: readonly (EntryFault | undefined)[] = [
    name.ok ? undefined : name.error,
    forbidden ? { kind: "override-field-forbidden", capability: key } : undefined,
    grant.ok ? undefined : grant.error,
  ];
  return err(faults.filter((fault) => fault !== undefined));
};

/**
 * The catalog with CAPABILITY_AUTHORITY applied: each named capability's grant replaced whole
 * (permissions never inherited), its resource kept. Refused naming every fault.
 */
export const overrideAuthority = (
  catalog: CapabilityCatalog,
  source: AuthorityOverridesSource,
): Result<CapabilityCatalog, NonEmptyArray<CatalogFault>> => {
  const parsed = Object.entries(source).map(([key, entry]) => parseOverride(catalog, key, entry));
  const [first, ...rest] = parsed.flatMap((override) => (override.ok ? [] : override.error));
  if (first !== undefined) return err([first, ...rest]);
  const overrides: ReadonlyMap<string, AuthorityOverride> = new Map(
    parsed.flatMap((override) => (override.ok ? [[override.value.name, override.value] as const] : [])),
  );
  const scopes = [...catalog.values()].map((scope) => {
    const override = overrides.get(scope.name);
    return override === undefined ? scope : scopeOf(override.name, definitionOf(override.grant, resourceOf(scope)));
  });
  return ok(catalogOf(scopes));
};

/**
 * The capabilities CAPABILITY_AUTHORITY marks delegated, in source order. `catalog` must be the
 * one `loadCapabilityCatalog` built with `source`.
 */
export const delegatedOverridesOf = (
  source: AuthorityOverridesSource | undefined,
  catalog: CapabilityCatalog,
): readonly CapabilityName[] =>
  Object.keys(source ?? {}).flatMap((key) => {
    const name = parseCapabilityName(key);
    const scope = catalog.get(key);
    return name.ok && scope !== undefined && authorityOf(scope) === "delegated" ? [name.value] : [];
  });

/**
 * The boot entry: the source parsed, then CAPABILITY_AUTHORITY applied when set. A source that
 * does not parse is refused on its own faults, before any override is read.
 */
export const loadCapabilityCatalog = (
  source: unknown,
  overrides?: AuthorityOverridesSource,
): Result<CapabilityCatalog, CapabilityCatalogInvalid> => {
  const catalog = parseCapabilityCatalog(source);
  const overridden = catalog.ok && overrides !== undefined ? overrideAuthority(catalog.value, overrides) : catalog;
  return mapErr(overridden, (faults) => ({ kind: "capability-catalog-invalid", faults }));
};

// ── Readers (INV-2) ──────────────────────────────────────────────────────────

/** INV-2 owner: the one source of a capability's authority mode. Total: no scope exists without one. */
export const authorityOf = (scope: CapabilityScope): AuthorityMode => scope.definition.authority;

/** Total; its `mode` is authorityOf(scope). */
export const grantOf = (scope: CapabilityScope): AuthorityGrant =>
  scope.definition.authority === "app" ? APP_GRANT : { mode: "delegated", permissions: scope.definition.permissions };

export const resourceOf = (scope: CapabilityScope): CapabilityResource => scope.definition.resource;

/**
 * The only builder of an AdmittedCapability (name and resource, never mode), for admission
 * and the run store's access parse alike, so the brand means the same on both paths. Frozen.
 */
export const admittedCapabilityFrom = (name: CapabilityName, resource: CapabilityResource): AdmittedCapability =>
  Object.freeze({ name, resource }) as AdmittedCapability;

export const admittedCapabilityOf = (scope: CapabilityScope): AdmittedCapability =>
  admittedCapabilityFrom(scope.name, resourceOf(scope));

// ── Assigned scopes against the catalog ──────────────────────────────────────

/** AGENT_CLIENT_SCOPES as the host config parsed it, keyed by agent client id (never a DAG id). */
export type AssignedScopes = Readonly<Record<AgentClientId, readonly CapabilityName[]>>;

export type ScopeAssignment = { readonly agent: AgentClientId; readonly scope: CapabilityName };

/**
 * Every assignment naming a scope the catalog does not define, in assignment order. Such an
 * assignment grants nothing (a DAG requiring it is refused at run start); the wiring warns at boot.
 */
export const uncataloguedAssignmentsOf = (
  assigned: AssignedScopes,
  catalog: CapabilityCatalog,
): readonly ScopeAssignment[] =>
  // Object.entries widens a key to string; every key of AssignedScopes is an AgentClientId.
  (Object.entries(assigned) as [AgentClientId, readonly CapabilityName[]][]).flatMap(([agent, scopes]) =>
    scopes.filter((scope) => !catalog.has(scope)).map((scope) => ({ agent, scope })),
  );

// ── The brokered-namespace rule ──────────────────────────────────────────────

/** The providers this host brokers, whether or not the catalog has a key there. */
export const BUILT_IN_BROKERED_NAMESPACES = ["msgraph", "dynamics"] as const;

/** The built-in namespaces and every catalog key's prefix (each key holds a colon after a non-empty prefix). */
export const brokeredNamespacesOf = (catalog: CapabilityCatalog): BrokeredNamespaces => {
  const namespaces: ReadonlySet<string> = new Set([
    ...BUILT_IN_BROKERED_NAMESPACES,
    ...[...catalog.keys()].map((name) => name.slice(0, name.indexOf(":"))),
  ]);
  return namespaces as BrokeredNamespaces;
};

/** Whitespace, controls, format characters and other default-ignorables; none is in the grammar. */
const INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * True when the namespace a raw name claims is brokered: the prefix before the first colon
 * after NFKC (full-width forms read as ASCII), invisibles removed, lowercased. So
 * `MSGRAPH:mail.send`, ` msgraph:x` or `ms<U+00AD>graph:x` classify `unknown`, never as another
 * provider's capability. A name with no colon claims no namespace.
 */
export const inBrokeredNamespace = (namespaces: BrokeredNamespaces, name: string): boolean => {
  const normalised = name.normalize("NFKC");
  const colon = normalised.indexOf(":");
  return colon !== -1 && namespaces.has(normalised.slice(0, colon).replace(INVISIBLE, "").toLowerCase());
};

// ── Classification ───────────────────────────────────────────────────────────

/** The boundary parse of one raw requirement string. */
export type CapabilityClass =
  /** A catalog key. */
  | { readonly kind: "brokered"; readonly scope: CapabilityScope }
  /** A namespace this host does not broker (`http`, ADR-0051 custom names): other providers serve it. */
  | { readonly kind: "not-brokered" }
  /** A brokered namespace (or a case, whitespace or invisible-character variant of one) without the exact key: refused capability-unknown. */
  | { readonly kind: "unknown"; readonly capability: string };

/** The one classification over `catalog`, its namespaces derived once, so a catalog is never read against another's. */
const classifierOf = (catalog: CapabilityCatalog): ((raw: string) => CapabilityClass) => {
  const namespaces = brokeredNamespacesOf(catalog);
  return (raw) => {
    const scope = catalog.get(raw);
    if (scope !== undefined) return { kind: "brokered", scope };
    return inBrokeredNamespace(namespaces, raw) ? { kind: "unknown", capability: raw } : { kind: "not-brokered" };
  };
};

/** Classify one raw requirement name. Recomputes the namespaces per call; batches use `classifyCapabilities`. */
export const classifyCapability = (catalog: CapabilityCatalog, raw: string): CapabilityClass => classifierOf(catalog)(raw);

/** The brokered requirements in inventory order (not-brokered dropped), or every unknown one. */
export const classifyCapabilities = (
  catalog: CapabilityCatalog,
  requirements: readonly RawCapabilityRequirement[],
): Result<readonly CapabilityRequirement[], NonEmptyArray<RequirementRef>> => {
  const classify = classifierOf(catalog);
  const classified = requirements.map((requirement) => ({
    requirement,
    cls: classify(requirement.capability),
  }));
  const [first, ...rest] = classified.flatMap(({ requirement, cls }) => (cls.kind === "unknown" ? [requirement] : []));
  if (first !== undefined) return err([first, ...rest]);
  return ok(
    classified.flatMap(({ requirement, cls }) =>
      cls.kind === "brokered" ? [{ nodeId: requirement.nodeId, scope: cls.scope }] : [],
    ),
  );
};
