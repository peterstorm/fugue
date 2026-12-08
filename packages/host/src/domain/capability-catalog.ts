/**
 * Capability catalog (AD-2): the single definition of every brokered
 * capability, its authority mode and its downstream resource. INV-2 owner.
 *
 * Every entry declares `authority` and `resource`; there is no default and no
 * fallback (FR-005). The code catalog is `CAPABILITY_CATALOG`, typed so an
 * entry without a mode does not compile; a catalog arriving as data goes
 * through `parseCapabilityCatalog`, which refuses it naming every offending
 * capability. Nothing is parsed at module load: the host parses its catalog
 * once at boot (`loadCapabilityCatalog`).
 *
 * This module is the one minter of the catalog brands CT-1 declares, each
 * through one module-private cast: `scopeOf` mints every `CapabilityScope`,
 * `catalogOf` every `CapabilityCatalog` (the parse and the overrides both end
 * there), `admittedCapabilityFrom` every `AdmittedCapability` (admission's
 * `admittedCapabilityOf` and the run store's access parse both call it),
 * `parseDelegatedPermissions` every `DelegatedPermissions` and
 * `brokeredNamespacesOf` every `BrokeredNamespaces`. TypeScript lets any module
 * cast an unbranded shape to a brand it can name, so the single minter is
 * enforced by lint, not by the type: the contract-brand-single-minter-catalog rule
 * refuses `as <brand>` for these five outside this file and the tests (#73).
 * Every scope minted here carries a declared mode, so `authorityOf` is total.
 * Every module needing a mode reads it through `authorityOf`; none keeps a
 * second table.
 * A parsed catalog is immutable at runtime: its scopes and their definitions
 * are frozen, and its set, delete and clear throw.
 *
 * A delegated entry names the exact delegated permissions its credential is
 * requested with (ADR-0106); `parseDelegatedPermissions` is their one parser,
 * which the run store's access parse calls too, and `grantOf` their reader.
 * An app entry names none: its credential is always `.default`.
 *
 * A built-in capability is delegated only with permissions its handle can
 * use (ADR-0109): `DELEGABLE_PERMISSIONS` names, per code-catalog key, the
 * standard set (the least the handle needs) and every permitted one, and the
 * grammar refuses any other (`permissions-beyond-capability`), from a catalog
 * entry and an override alike. A capability only an embedder's catalog
 * defines has no bound here: its permissions are the product's own.
 *
 * A deployment changes how a capability is authorized, never which
 * capabilities exist, through CAPABILITY_AUTHORITY (ADR-0108): each override
 * replaces one catalog entry's mode and, when delegated, names its
 * permissions; the resource stays the catalog's. `loadCapabilityCatalog`
 * parses the overrides with the catalog's own grammar (`grantFrom`) and
 * applies them (`overrideAuthority`), so the catalog the host boots with is
 * the one every reader sees, and INV-2 keeps one owner.
 *
 * The key grammar has one owner, `parseCapabilityName` (minting the
 * `CapabilityName` brand): the catalog parse reads every key through it, and
 * so does the host config for each AGENT_CLIENT_SCOPES name. Whether a
 * well-formed assigned name is defined is the catalog's answer too
 * (`uncataloguedAssignmentsOf`).
 *
 * The brokered-namespace rule lives here too: a raw requirement in a brokered
 * namespace (built-in `msgraph`, `dynamics`, or any catalog key's prefix)
 * without a catalog key is `unknown`, refused at admission, never passed
 * through as an unbrokered capability. A raw name is read against the catalog
 * grammar first, so a case, whitespace or invisible-character variant of a
 * brokered namespace is in it too (`inBrokeredNamespace`).
 */

import type { Result } from "@fuguejs/framework";
import { err, mapErr, ok } from "@fuguejs/framework";
import type { AgentClientId } from "./auth.js";
import type {
  AdmittedCapability,
  AuthorityMode,
  Brand,
  BrokeredNamespaces,
  CapabilityCatalog,
  CapabilityDefinition,
  CapabilityRequirement,
  CapabilityResource,
  CapabilityScope,
  DelegatedPermission,
  DelegatedPermissions,
  NonEmptyArray,
  RawCapabilityRequirement,
  RequirementRef,
} from "./run-authority-contract.js";

// ── Definitions ──────────────────────────────────────────────────────────────

/**
 * A code-catalog entry, before the parse: the mode and the resource are both
 * required (FR-005: no default), and a delegated entry names its permissions
 * as Entra spells them (ADR-0106).
 */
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

/**
 * A catalog key's grammar, `<namespace>:<operation>` with exactly one colon:
 * the namespace is lowercase alphanumerics and hyphens, starting with a
 * letter; the operation starts with an alphanumeric (either case) and
 * continues with alphanumerics, '.', '_' or '-'.
 */
const CAPABILITY_NAME = /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A string in the catalog key grammar. Minted only by parseCapabilityName. */
export type CapabilityName = Brand<string, "CapabilityName">;

/** A name outside the catalog key grammar, given as it arrived. */
export type CapabilityNameMalformed = { readonly kind: "capability-name-malformed"; readonly raw: string };

/**
 * The one parser of the catalog key grammar: the catalog's keys and every
 * scope name assigned to an agent are read through it, so a name one accepts
 * is a name the other could define.
 */
export const parseCapabilityName = (raw: string): Result<CapabilityName, CapabilityNameMalformed> =>
  CAPABILITY_NAME.test(raw) ? ok(raw as CapabilityName) : err({ kind: "capability-name-malformed", raw });

// ── Parsing ──────────────────────────────────────────────────────────────────

/**
 * Why a catalog was refused. An entry fault names the capability (the key as
 * given), never a value:
 *
 *   - `catalog-not-a-record`: the source is not a plain object of entries: an
 *     array, a string, null, undefined, or an object whose prototype is
 *     neither `Object.prototype` nor null (a Map, a Date, a class instance);
 *     the only fault with no capability.
 *   - `scope-malformed`: the key does not match the catalog grammar.
 *   - `authority-missing`: the entry has no `authority`, or is not a plain object.
 *   - `authority-unknown`: `authority` is present but not `app` or `delegated`.
 *   - `resource-missing`: the entry has no `resource`, or is not a plain object.
 *   - `resource-unknown`: `resource` is present but not `graph` or `dynamics`.
 *   - `permissions-missing`: a delegated entry with no `permissions`, or an
 *     empty list.
 *   - `permissions-malformed`: `permissions` is not a list of strings, or names
 *     one outside the permission grammar (parseDelegatedPermissions).
 *   - `permissions-not-delegated`: an app entry naming `permissions`, which
 *     would narrow nothing: an app credential is always `.default`.
 *   - `permissions-beyond-capability`: a delegated built-in capability naming
 *     a permission outside its `DELEGABLE_PERMISSIONS` (ADR-0109).
 *   - `override-uncatalogued`: CAPABILITY_AUTHORITY names a capability the
 *     catalog does not define; an override never adds one.
 *   - `override-field-forbidden`: a CAPABILITY_AUTHORITY entry sets a field
 *     other than `authority` and `permissions`; the resource is the catalog's.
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

/** The boot refusal: every fault of the catalog the host was handed. */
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

/**
 * A delegated permission as Entra names it: an alphanumeric, then
 * alphanumerics, '.', '_' or '-'. No whitespace and no leading '.', so
 * `.default` is outside it.
 */
const DELEGATED_PERMISSION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** OpenID Connect scopes: not a resource's permission, and the host asks for `offline_access` itself. */
const OIDC_SCOPES: ReadonlySet<string> = new Set(["openid", "profile", "email", "offline_access"]);

/** Why a permission list was refused: absent or empty, or not every element a permission. */
export type PermissionsFault = "permissions-missing" | "permissions-malformed";

const isDelegatedPermission = (raw: unknown): raw is string =>
  typeof raw === "string" && DELEGATED_PERMISSION.test(raw) && !OIDC_SCOPES.has(raw.toLowerCase());

/**
 * The one parser of a delegated capability's permissions, for the catalog and
 * for the run store's persisted access: at least one permission, each in the
 * grammar and none an OpenID Connect scope. The result is sorted by code unit
 * and holds no repeat, so two lists naming the same permissions are equal
 * element by element, and is frozen.
 */
export const parseDelegatedPermissions = (raw: unknown): Result<DelegatedPermissions, PermissionsFault> => {
  if (raw === undefined || (Array.isArray(raw) && raw.length === 0)) return err("permissions-missing");
  if (!Array.isArray(raw)) return err("permissions-malformed");
  const elements: readonly unknown[] = raw;
  const permissions = elements.filter(isDelegatedPermission);
  if (permissions.length !== elements.length) return err("permissions-malformed");
  const canonical = [...new Set(permissions)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ok(Object.freeze(canonical as DelegatedPermission[]) as unknown as DelegatedPermissions);
};

// ── Delegable permissions (ADR-0109) ─────────────────────────────────────────

/**
 * What a built-in capability may be delegated with: `standard`, the least its
 * handle needs, which onboarding proposes; and `permitted`, every delegated
 * permission that handle can use, the standard ones among them.
 */
export type DelegablePermissions = {
  readonly standard: NonEmptyArray<string>;
  readonly permitted: NonEmptyArray<string>;
};

/**
 * Every code-catalog capability's delegable permissions, typed over
 * `CatalogScope`, so a built-in capability without a bound does not compile:
 *
 *   - `msgraph:mail.send` posts `/users/{from}/sendMail`: Mail.Send sends as
 *     the signed-in user; Mail.Send.Shared also from a mailbox the user may
 *     send as.
 *   - `msgraph:sites.read` reads `/sites/{id}`: Sites.Read.All reaches every
 *     site the user can; Sites.Selected only those also granted to the agent.
 *   - `dynamics:read` reads the Dataverse Web API, whose one delegated
 *     permission is user_impersonation.
 *
 * Delegated, a permission never exceeds the user's own rights: "All" means
 * every site or record this user can already reach.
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

/** The only minter of a CapabilityScope: called on a parsed key and its parsed definition. Scope and definition are frozen. */
const scopeOf = (name: CapabilityName, definition: CapabilityDefinition): CapabilityScope => {
  const scope: { readonly name: CapabilityName; readonly definition: CapabilityDefinition } = { name, definition: Object.freeze(definition) };
  return Object.freeze(scope) as CapabilityScope;
};

const readOnly = (): never => {
  throw new TypeError("a parsed capability catalog is read-only");
};

/**
 * The parsed catalog's runtime form: a frozen Map whose set, delete and clear
 * throw, so no caller can add, replace or drop a scope after the parse.
 * (`Object.freeze` alone leaves a Map's entries writable.)
 */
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

/**
 * The only minter of a CapabilityCatalog, which parseCapabilityCatalog and
 * overrideAuthority both end in: each scope keyed by its own name, in a
 * FrozenCatalog no holder can change.
 */
const catalogOf = (scopes: readonly CapabilityScope[]): CapabilityCatalog => {
  const catalog: ReadonlyMap<string, CapabilityScope> = new FrozenCatalog(scopes);
  return catalog as CapabilityCatalog;
};

/**
 * A scope's authority with what its mode carries: app, or delegated with the
 * exact permissions its credential is requested with (ADR-0106). The reader
 * admission and the drift check take a delegated entry's permissions from, so
 * the mode and the permissions are read together, never paired by hand. It is
 * also what a CAPABILITY_AUTHORITY override replaces (ADR-0108).
 */
export type AuthorityGrant =
  | { readonly mode: "app" }
  | { readonly mode: "delegated"; readonly permissions: DelegatedPermissions };

const APP_GRANT: AuthorityGrant = Object.freeze({ mode: "app" });

/**
 * An entry's grant, from its parsed mode and its raw `permissions`: a
 * delegated entry's are parsed and held within the capability's delegable
 * permissions, an app entry may name none. The one reading of
 * mode and permissions, for catalog entries and overrides alike.
 */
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

/** The definition a grant gives a capability that reaches `resource`. */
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

/** CAPABILITY_AUTHORITY as the host config read it: a JSON object whose entries are not yet parsed. */
export type AuthorityOverridesSource = Readonly<Record<string, unknown>>;

/** The fields an override may set: the mode and, delegated, its permissions. The resource is the catalog's. */
const OVERRIDE_FIELDS: ReadonlySet<string> = new Set(["authority", "permissions"]);

type AuthorityOverride = { readonly name: CapabilityName; readonly grant: AuthorityGrant };

/** An override's name as a catalog key: refused outside the grammar, or when the catalog does not define it. */
const overriddenNameOf = (catalog: CapabilityCatalog, key: string): Result<CapabilityName, EntryFault> => {
  const name = parseCapabilityName(key);
  if (!name.ok) return err({ kind: "scope-malformed", capability: key });
  return catalog.has(name.value) ? name : err({ kind: "override-uncatalogued", capability: key });
};

/** One override against the catalog: its name and grant, or every fault, the name's definition included. */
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
 * The catalog with CAPABILITY_AUTHORITY applied: each named capability's grant
 * replaced and its resource kept, every other capability unchanged. An
 * override replaces the grant whole, so a capability overridden to delegated
 * names its permissions (never inherited, never `.default`) and one overridden
 * to app keeps none. Refused, naming every fault, when an entry is outside the
 * catalog grammar for a mode and its permissions, sets any other field, or
 * names a capability the catalog does not define: an override changes how a
 * capability is authorized, never which capabilities exist.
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
 * The capabilities CAPABILITY_AUTHORITY marks delegated, in the order it names
 * them: each key of `source` whose scope in `catalog` is delegated. `catalog`
 * is the one `loadCapabilityCatalog` built with `source`, so every key of it
 * is a catalog key and its scope carries the override's mode.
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
 * The boot entry: the catalog the host runs with (the source parsed, then
 * CAPABILITY_AUTHORITY applied when set), or capability-catalog-invalid naming
 * every fault. A source that does not parse is refused on its own faults, before
 * any override is read.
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

/** A scope's grant (AuthorityGrant). Total, and agrees with authorityOf: its `mode` is authorityOf(scope). */
export const grantOf = (scope: CapabilityScope): AuthorityGrant =>
  scope.definition.authority === "app" ? APP_GRANT : { mode: "delegated", permissions: scope.definition.permissions };

/** The downstream resource a scope reaches. */
export const resourceOf = (scope: CapabilityScope): CapabilityResource => scope.definition.resource;

/**
 * The only builder of an AdmittedCapability: a name in the catalog grammar
 * (the CapabilityName brand proves it) and the resource it was admitted
 * against, never its mode. Admission builds one from a scope
 * (admittedCapabilityOf), the run store's access parse from a persisted
 * name it read through parseCapabilityName, so the brand means the same on
 * both paths. Frozen.
 */
export const admittedCapabilityFrom = (name: CapabilityName, resource: CapabilityResource): AdmittedCapability => {
  // AdmittedCapability's name is a plain string: the CapabilityName brand is widened, so the one brand cast is AdmittedCapability's.
  const admitted: { readonly name: string; readonly resource: CapabilityResource } = { name, resource };
  return Object.freeze(admitted) as AdmittedCapability;
};

/** The capability a run admits for a scope: its name and resource, never its mode. */
export const admittedCapabilityOf = (scope: CapabilityScope): AdmittedCapability =>
  admittedCapabilityFrom(scope.name, resourceOf(scope));

// ── Assigned scopes against the catalog ──────────────────────────────────────

/**
 * AGENT_CLIENT_SCOPES as the host config parsed it: each agent client's
 * assigned names, keyed by the agent's client id (never a DAG id), every name
 * a `CapabilityName`.
 */
export type AssignedScopes = Readonly<Record<AgentClientId, readonly CapabilityName[]>>;

/** One AGENT_CLIENT_SCOPES assignment: an agent client and one scope it is assigned, a name in the key grammar. */
export type ScopeAssignment = { readonly agent: AgentClientId; readonly scope: CapabilityName };

/**
 * Every assignment naming a scope the catalog does not define, in assignment
 * order. It takes AGENT_CLIENT_SCOPES as the host config parsed it, every key
 * an `AgentClientId` and every name a `CapabilityName`, so only membership is
 * asked here. Such an assignment grants nothing: a DAG requiring the scope is
 * refused at run start. The run-authority wiring warns once at boot naming
 * each one.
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

/**
 * Characters that never render in a namespace: whitespace, controls (Cc),
 * format characters (Cf: zero-width space, soft hyphen, bidi marks, tags) and
 * the other default-ignorable code points (combining grapheme joiner,
 * variation selectors, Hangul fillers). None is in the catalog grammar.
 */
const INVISIBLE = /[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * True when the namespace a raw name claims is brokered. A raw name is read
 * against the catalog grammar, whose namespaces are lowercase and contain no
 * invisible character: the claimed namespace is the prefix before the first
 * colon after NFKC normalisation (so a full-width letter or colon reads as its
 * ASCII form), with every invisible character removed and lowercased. A case,
 * whitespace or invisible-character variant of a brokered namespace
 * (`MSGRAPH:mail.send`, ` msgraph:x`, `msgraph<U+200B>:mail.send`,
 * `ms<U+00AD>graph:x`) is therefore in it and classifies `unknown`, never
 * passing as another provider's capability. For a name in the grammar the fold
 * changes nothing. A name with no colon claims no namespace.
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

const classifyIn = (catalog: CapabilityCatalog, namespaces: BrokeredNamespaces, raw: string): CapabilityClass => {
  const scope = catalog.get(raw);
  if (scope !== undefined) return { kind: "brokered", scope };
  return inBrokeredNamespace(namespaces, raw) ? { kind: "unknown", capability: raw } : { kind: "not-brokered" };
};

/**
 * Classify one raw requirement name: `brokered` when it is an exact catalog
 * key, `unknown` when it is in a brokered namespace without that key, and
 * `not-brokered` otherwise. It recomputes the brokered namespaces on every
 * call, so a caller classifying a batch uses `classifyCapabilities`.
 */
export const classifyCapability = (catalog: CapabilityCatalog, raw: string): CapabilityClass =>
  classifyIn(catalog, brokeredNamespacesOf(catalog), raw);

/**
 * The brokered requirements in inventory order (not-brokered ones dropped), or
 * every unknown requirement as the inventory gave it. Unknown refuses first:
 * every later decision reads authorityOf on a scope this returned.
 */
export const classifyCapabilities = (
  catalog: CapabilityCatalog,
  requirements: readonly RawCapabilityRequirement[],
): Result<readonly CapabilityRequirement[], NonEmptyArray<RequirementRef>> => {
  const namespaces = brokeredNamespacesOf(catalog);
  const classified = requirements.map((requirement) => ({
    requirement,
    cls: classifyIn(catalog, namespaces, requirement.capability),
  }));
  const [first, ...rest] = classified.flatMap(({ requirement, cls }) => (cls.kind === "unknown" ? [requirement] : []));
  if (first !== undefined) return err([first, ...rest]);
  return ok(
    classified.flatMap(({ requirement, cls }) =>
      cls.kind === "brokered" ? [{ nodeId: requirement.nodeId, scope: cls.scope }] : [],
    ),
  );
};
