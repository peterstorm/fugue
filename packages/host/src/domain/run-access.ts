/**
 * A run's access (AD-5): which capabilities it holds, each in its catalog mode.
 *
 * Built only here, from requirements or from the run store's wire form, and its
 * three name sets stay disjoint: the app map, the delegated map and the names
 * passed through. INV-2: every mode (and a delegated capability's permissions,
 * ADR-0106) comes from the catalog owner via grantOf.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import { admittedCapabilityFrom, admittedCapabilityOf, grantOf, parseCapabilityName, parseDelegatedPermissions } from "./capability-catalog.js";
import type { AuthorityGrant } from "./capability-catalog.js";
import { frozenMapOf, frozenSetOf } from "./frozen-collections.js";
import type { AccessEntry, AccessOfFn, AdmittedAccess, AdmittedCapability, AppAccess, AuthorityMode, CapabilityRequirement, DelegatedPermissions, DelegatingAccess, ParseRunAccessFn, RawCapabilityRequirement, RunAccess, UnbrokeredAccess, UnbrokeredAccessOfFn } from "./run-authority-contract.js";
import type { NonEmptyArray, NonEmptyReadonlyMap } from "./primitives.js";

/** `xs`, which its caller's type proves non-empty; an empty one is a defect. */
export const atLeastOne = <T>(xs: readonly T[]): NonEmptyArray<T> => {
  const [first, ...rest] = xs;
  if (first === undefined) throw new Error("invariant: a list its type proves non-empty is empty");
  return [first, ...rest];
};

/** Code-unit order: the same on every host, unlike a locale comparison. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const sortedNames = (entries: ReadonlyMap<string, unknown>): string[] => [...entries.keys()].sort(byCodeUnit);

// ── The run's access (built and read only here) ──────────────────────────────

type AppEntries = ReadonlyMap<string, AccessEntry<"app">>;
type DelegatedEntries = ReadonlyMap<string, AccessEntry<"delegated">>;
type NonEmptyDelegatedEntries = NonEmptyReadonlyMap<string, AccessEntry<"delegated">>;

const NO_DELEGATED: DelegatedEntries = frozenMapOf(new Map());

/** AD-12: no name twice across the app map, the delegated map and the names passed through. */
const namesDisjoint = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): boolean => {
  const names = [...app.keys(), ...delegated.keys(), ...passThrough];
  return new Set(names).size === names.length;
};

/** IN-4: every entry keyed by its own capability's name. */
const keyedByOwnName = (app: AppEntries, delegated: DelegatedEntries): boolean =>
  [...app, ...delegated].every(([name, entry]) => entry.capability.name === name);

/**
 * The RunAccess brand's invariant, held by its constructors: an inconsistent
 * access is a defect, never a value routeRequirement would resolve by map
 * precedence. parseRunAccess refuses an inconsistent record before building.
 */
const assertConsistentAccess = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): void => {
  if (!namesDisjoint(app, delegated, passThrough) || !keyedByOwnName(app, delegated)) {
    throw new Error("invariant: a run's access names a capability twice or under another capability's name");
  }
};

/** Frozen copies, so neither the builder's alias nor any holder can break the invariant after it was checked. */
const appAccessOf = (app: AppEntries, passThrough: ReadonlySet<string>): AppAccess => {
  assertConsistentAccess(app, NO_DELEGATED, passThrough);
  return Object.freeze({ kind: "app", app: frozenMapOf(app), passThrough: frozenSetOf(passThrough) }) as AppAccess;
};

const delegatingAccessOf = (app: AppEntries, delegated: NonEmptyDelegatedEntries, passThrough: ReadonlySet<string>): DelegatingAccess => {
  assertConsistentAccess(app, delegated, passThrough);
  const delegatedCopy = frozenMapOf(delegated) as NonEmptyDelegatedEntries;
  return Object.freeze({ kind: "delegating", delegated: delegatedCopy, app: frozenMapOf(app), passThrough: frozenSetOf(passThrough) }) as DelegatingAccess;
};

/** Delegating iff a delegated entry exists, so a delegating access's map is never empty. */
const runAccessOf = (app: AppEntries, delegated: DelegatedEntries, passThrough: ReadonlySet<string>): RunAccess =>
  delegated.size === 0 ? appAccessOf(app, passThrough) : delegatingAccessOf(app, delegated as NonEmptyDelegatedEntries, passThrough);

type DelegatedRequirement = { readonly requirement: CapabilityRequirement; readonly permissions: DelegatedPermissions };

/**
 * The requirements under each mode the owner answers (INV-2), in inventory
 * order. grantOf is read once per requirement, so a delegated requirement's
 * permissions come from the read that made it delegated.
 */
const requirementsByMode = (
  requirements: readonly CapabilityRequirement[],
): { readonly app: readonly CapabilityRequirement[]; readonly delegated: readonly DelegatedRequirement[] } => {
  const app: CapabilityRequirement[] = [];
  const delegated: DelegatedRequirement[] = [];
  for (const requirement of requirements) {
    match<AuthorityGrant, void>(grantOf(requirement.scope))
      .with({ mode: "app" }, () => app.push(requirement))
      .with({ mode: "delegated" }, ({ permissions }) => delegated.push({ requirement, permissions }))
      .exhaustive();
  }
  return { app, delegated };
};

const appEntriesOf = (requirements: readonly CapabilityRequirement[]): AppEntries =>
  new Map(requirements.map(({ scope }) => [scope.name, { mode: "app", capability: admittedCapabilityOf(scope) }] as const));

const delegatedEntriesOf = (delegated: NonEmptyArray<DelegatedRequirement>): NonEmptyDelegatedEntries => {
  const entries: ReadonlyMap<string, AccessEntry<"delegated">> = new Map(
    delegated.map(({ requirement: { scope }, permissions }) => [scope.name, { mode: "delegated", capability: admittedCapabilityOf(scope), permissions }]),
  );
  return entries as NonEmptyDelegatedEntries;
};

type ResolvedAccess =
  | { readonly kind: "app"; readonly access: AppAccess }
  | { readonly kind: "delegating"; readonly access: DelegatingAccess; readonly delegated: NonEmptyArray<CapabilityRequirement> };

export const resolveAccess = (requirements: readonly CapabilityRequirement[], passThrough: ReadonlySet<string>): ResolvedAccess => {
  const byMode = requirementsByMode(requirements);
  const app = appEntriesOf(byMode.app);
  const [first, ...rest] = byMode.delegated;
  if (first === undefined) return { kind: "app", access: appAccessOf(app, passThrough) };
  const delegated: NonEmptyArray<DelegatedRequirement> = [first, ...rest];
  return {
    kind: "delegating",
    access: delegatingAccessOf(app, delegatedEntriesOf(delegated), passThrough),
    delegated: [first.requirement, ...rest.map(({ requirement }) => requirement)],
  };
};

export const accessOf: AccessOfFn = (requirements) => resolveAccess(requirements, new Set()).access;

export const unbrokeredAccessOf: UnbrokeredAccessOfFn = (requirements) =>
  unbrokeredAccessWith(new Set(requirements.map(({ capability }) => capability)));

const unbrokeredAccessWith = (passThrough: ReadonlySet<string>): UnbrokeredAccess =>
  Object.freeze({ kind: "unbrokered", passThrough: frozenSetOf(passThrough) }) as UnbrokeredAccess;

export const notBrokeredNames = (
  requirements: readonly RawCapabilityRequirement[],
  brokered: readonly CapabilityRequirement[],
): ReadonlySet<string> => {
  const scoped: ReadonlySet<string> = new Set(brokered.map(({ scope }) => scope.name));
  return new Set(requirements.map(({ capability }) => capability).filter((name) => !scoped.has(name)));
};

export const admittedEntryOf = (access: AdmittedAccess, name: string): AccessEntry<AuthorityMode> | undefined => {
  if (access.kind === "unbrokered") return undefined;
  return access.app.get(name) ?? (access.kind === "delegating" ? access.delegated.get(name) : undefined);
};

// ── The run-store boundary: wire form and parsers ────────────────────────────

const capabilityWireSchema = z.strictObject({ name: z.string(), resource: z.enum(["graph", "dynamics"]) });

const appEntryWireSchema = z.strictObject({ mode: z.literal("app"), capability: capabilityWireSchema });
const delegatedEntryWireSchema = z.strictObject({
  mode: z.literal("delegated"),
  capability: capabilityWireSchema,
  permissions: z.array(z.string()),
});

const appEntriesSchema = z.array(z.tuple([z.string(), appEntryWireSchema]));
const delegatedEntriesSchema = z.array(z.tuple([z.string(), delegatedEntryWireSchema]));
const passThroughSchema = z.array(z.string());

const accessWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unbrokered"), passThrough: passThroughSchema }),
  z.strictObject({ kind: z.literal("app"), app: appEntriesSchema, passThrough: passThroughSchema }),
  z.strictObject({ kind: z.literal("delegating"), app: appEntriesSchema, delegated: delegatedEntriesSchema.min(1), passThrough: passThroughSchema }),
]);

export type RunAccessWire = z.input<typeof accessWireSchema>;
type CapabilityWire = z.output<typeof capabilityWireSchema>;
type AppEntryWire = z.output<typeof appEntryWireSchema>;
type DelegatedEntryWire = z.output<typeof delegatedEntryWireSchema>;

const capabilityWireOf = ({ name, resource }: AdmittedCapability): CapabilityWire => ({ name, resource });

const appEntriesWireOf = (entries: AppEntries): [string, AppEntryWire][] =>
  [...entries].map(([name, { capability }]) => [name, { mode: "app", capability: capabilityWireOf(capability) }]);

const delegatedEntriesWireOf = (entries: DelegatedEntries): [string, DelegatedEntryWire][] =>
  [...entries].map(([name, { capability, permissions }]) => [
    name,
    { mode: "delegated", capability: capabilityWireOf(capability), permissions: [...permissions] },
  ]);

export const serializeRunAccess = (access: AdmittedAccess): RunAccessWire => {
  const passThrough = [...access.passThrough];
  if (access.kind === "unbrokered") return { kind: "unbrokered", passThrough };
  const app = appEntriesWireOf(access.app);
  return access.kind === "app"
    ? { kind: "app", app, passThrough }
    : { kind: "delegating", app, delegated: delegatedEntriesWireOf(access.delegated), passThrough };
};

/** The name is read back through the catalog grammar, so the brand means the same as on admission's path. */
const admittedFromWire = ({ name, resource }: CapabilityWire): AdmittedCapability | undefined => {
  const parsed = parseCapabilityName(name);
  return parsed.ok ? admittedCapabilityFrom(parsed.value, resource) : undefined;
};

/**
 * Which check refused a stored access (IN-30): a check, never a value.
 *
 *   - access-shape: not an access record (an unknown kind, mode or resource, a
 *     missing or extra field, an empty delegated map);
 *   - access-capability-name: a capability name outside the catalog grammar;
 *   - access-permissions: a delegated entry's permissions no admission could
 *     have written: empty, outside the permission grammar, or not in the
 *     canonical order without repeats parseDelegatedPermissions gives (ADR-0106);
 *   - access-name-repeated: a name twice, in one map, across the maps or with
 *     the names passed through (AD-12);
 *   - access-key-mismatch: an entry keyed by another capability's name (IN-4).
 */
export type AccessCorruptReason =
  | "access-shape"
  | "access-capability-name"
  | "access-permissions"
  | "access-name-repeated"
  | "access-key-mismatch";

type EntryCorruptReason = Extract<AccessCorruptReason, "access-capability-name" | "access-permissions">;

/** A stored permission list, only as admission wrote it: already in canonical form. */
const permissionsFromWire = (wire: readonly string[]): DelegatedPermissions | undefined => {
  const parsed = parseDelegatedPermissions(wire);
  return parsed.ok && samePermissions(parsed.value, wire) ? parsed.value : undefined;
};

const appEntryFromWire = ({ capability }: AppEntryWire): Result<AccessEntry<"app">, EntryCorruptReason> => {
  const admitted = admittedFromWire(capability);
  return admitted === undefined ? err("access-capability-name") : ok({ mode: "app", capability: admitted });
};

const delegatedEntryFromWire = ({ capability, permissions }: DelegatedEntryWire): Result<AccessEntry<"delegated">, EntryCorruptReason> => {
  const admitted = admittedFromWire(capability);
  if (admitted === undefined) return err("access-capability-name");
  const parsed = permissionsFromWire(permissions);
  return parsed === undefined ? err("access-permissions") : ok({ mode: "delegated", capability: admitted, permissions: parsed });
};

const entriesFromWire = <W, E>(
  entries: readonly (readonly [string, W])[],
  entryOf: (wire: W) => Result<E, EntryCorruptReason>,
): Result<ReadonlyMap<string, E>, EntryCorruptReason | "access-name-repeated"> => {
  const parsed: (readonly [string, E])[] = [];
  for (const [name, wire] of entries) {
    const entry = entryOf(wire);
    if (!entry.ok) return entry;
    parsed.push([name, entry.value]);
  }
  const map = new Map(parsed);
  return map.size === entries.length ? ok(map) : err("access-name-repeated");
};

/** A record that passes holds the constructors' invariant, so their defect check never fires here. */
export const accessFromWire = (raw: unknown): Result<AdmittedAccess, AccessCorruptReason> => {
  const parsed = accessWireSchema.safeParse(raw);
  if (!parsed.success) return err("access-shape");
  const wire = parsed.data;
  const passThrough = new Set(wire.passThrough);
  if (passThrough.size !== wire.passThrough.length) return err("access-name-repeated");
  if (wire.kind === "unbrokered") return ok(unbrokeredAccessWith(passThrough));
  const app = entriesFromWire(wire.app, appEntryFromWire);
  if (!app.ok) return app;
  const delegated = wire.kind === "delegating" ? entriesFromWire(wire.delegated, delegatedEntryFromWire) : ok(NO_DELEGATED);
  if (!delegated.ok) return delegated;
  if (!namesDisjoint(app.value, delegated.value, passThrough)) return err("access-name-repeated");
  if (!keyedByOwnName(app.value, delegated.value)) return err("access-key-mismatch");
  return ok(runAccessOf(app.value, delegated.value, passThrough));
};

/** The contract's answer is the closed `access-corrupt`; parseRunAuthority names the check. */
export const parseRunAccess: ParseRunAccessFn = (raw) => {
  const access = accessFromWire(raw);
  return access.ok ? access : err("access-corrupt");
};

/** Canonical permission lists (sorted, no repeat) name the same permissions iff equal element by element. */
export const samePermissions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((permission, i) => permission === b[i]);
