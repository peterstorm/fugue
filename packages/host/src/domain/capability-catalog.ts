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
 * `parseCapabilityCatalog` is the only builder of `CapabilityCatalog` and the
 * module-private `scopeOf` the only minter of `CapabilityScope` by convention,
 * not by the compiler: both brand types are exported from
 * run-authority-contract.ts, so a cast elsewhere would compile until IN-7
 * moves the scope's brand into this module. Every scope minted here carries a
 * declared mode, so `authorityOf` is total. Every module needing a mode reads
 * it through `authorityOf`; none keeps a second table.
 * A parsed catalog is immutable at runtime: its scopes and their definitions
 * are frozen, and its set, delete and clear throw.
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
import type {
  AdmittedCapability,
  AuthorityMode,
  BrokeredNamespaces,
  CapabilityCatalog,
  CapabilityDefinition,
  CapabilityRequirement,
  CapabilityResource,
  CapabilityScope,
  NonEmptyArray,
  RawCapabilityRequirement,
  RequirementRef,
} from "./run-authority-contract.js";

// ── Definitions ──────────────────────────────────────────────────────────────

/** A code-catalog entry: the mode and the resource are both required (FR-005: no default). */
export type CapabilityDefinitionInput = CapabilityDefinition;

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

/**
 * A catalog key's grammar, `<namespace>:<operation>` with exactly one colon:
 * the namespace is lowercase alphanumerics and hyphens, starting with a
 * letter; the operation starts with an alphanumeric (either case) and
 * continues with alphanumerics, '.', '_' or '-'.
 */
const CAPABILITY_NAME = /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;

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
 */
export type CatalogFault =
  | { readonly kind: "catalog-not-a-record" }
  | {
      readonly kind:
        | "scope-malformed"
        | "authority-missing"
        | "authority-unknown"
        | "resource-missing"
        | "resource-unknown";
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

/** The only minter of a CapabilityScope: called on a parsed key and its parsed definition. Scope and definition are frozen. */
const scopeOf = (name: string, definition: CapabilityDefinition): CapabilityScope =>
  Object.freeze({ name, definition: Object.freeze(definition) }) as CapabilityScope;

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

const parseEntry = (name: string, entry: unknown): Result<CapabilityScope, readonly EntryFault[]> => {
  const fields = isRecord(entry) ? entry : {};
  const authority = fieldOf(name, fields["authority"], AUTHORITY_MODES, "authority-missing", "authority-unknown");
  const resource = fieldOf(name, fields["resource"], RESOURCES, "resource-missing", "resource-unknown");
  const wellFormed = CAPABILITY_NAME.test(name);
  if (wellFormed && authority.ok && resource.ok) {
    return ok(scopeOf(name, { authority: authority.value, resource: resource.value }));
  }
  const malformed: readonly EntryFault[] = wellFormed ? [] : [{ kind: "scope-malformed", capability: name }];
  return err([...malformed, ...[authority, resource].flatMap((field) => (field.ok ? [] : [field.error]))]);
};

/** Parse a catalog from any source, reporting every fault, not the first. */
export const parseCapabilityCatalog = (raw: unknown): Result<CapabilityCatalog, NonEmptyArray<CatalogFault>> => {
  if (!isRecord(raw)) return err([{ kind: "catalog-not-a-record" }]);
  const entries = Object.entries(raw).map(([name, entry]) => parseEntry(name, entry));
  const [first, ...rest] = entries.flatMap((entry) => (entry.ok ? [] : entry.error));
  if (first !== undefined) return err([first, ...rest]);
  const catalog: ReadonlyMap<string, CapabilityScope> = new FrozenCatalog(
    entries.flatMap((entry) => (entry.ok ? [entry.value] : [])),
  );
  return ok(catalog as CapabilityCatalog);
};

/** The boot entry: the catalog the host runs with, or capability-catalog-invalid naming every fault. */
export const loadCapabilityCatalog = (source: unknown): Result<CapabilityCatalog, CapabilityCatalogInvalid> =>
  mapErr(parseCapabilityCatalog(source), (faults) => ({ kind: "capability-catalog-invalid", faults }));

// ── Readers (INV-2) ──────────────────────────────────────────────────────────

/** INV-2 owner: the one source of a capability's authority mode. Total: no scope exists without one. */
export const authorityOf = (scope: CapabilityScope): AuthorityMode => scope.definition.authority;

/** The downstream resource a scope reaches. */
export const resourceOf = (scope: CapabilityScope): CapabilityResource => scope.definition.resource;

/** The capability a run admits for a scope: its name and resource, never its mode. */
export const admittedCapabilityOf = (scope: CapabilityScope): AdmittedCapability =>
  ({ name: scope.name, resource: resourceOf(scope) }) as AdmittedCapability;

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
