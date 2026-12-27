/**
 * Capability catalog (AD-2, INV-2 owner): property tests.
 *
 *   - Round trip: parse(serialize(c)) = c for every parsed catalog.
 *   - Any entry lacking an authority, or with one outside app | delegated, is
 *     refused, the fault naming that capability, whatever the other entries.
 *   - classifyCapability: brokered iff the name is a key; unknown iff it is in
 *     brokeredNamespacesOf(catalog) without a key; not-brokered otherwise. A
 *     catalog without any msgraph: (dynamics:) key still classifies msgraph:x
 *     (dynamics:x) unknown.
 *   - A case or whitespace variant of a brokered namespace classifies unknown,
 *     never not-brokered, whether or not the original spelling is a key; so
 *     does one with invisible (format, control, default-ignorable) characters
 *     anywhere in its namespace; and no name outside the catalog's keys ever
 *     classifies brokered.
 *   - authorityOf(scope) equals the parsed entry's mode for every minted scope.
 *   - A parsed catalog is immutable: no set, delete, clear or property write
 *     on the catalog, a scope or a definition changes any scope, its name, its
 *     mode or its resource (the statement of the rule; the example suite keeps
 *     only the edges this does not reach).
 *   - Only a plain object parses: an object source with any other prototype is
 *     refused catalog-not-a-record whatever entries it carries.
 *   - The catalog refuses a key scope-malformed exactly when parseCapabilityName
 *     refuses it, over any string.
 *   - uncataloguedAssignmentsOf is exactly the assigned (agent, scope) pairs the
 *     catalog lacks, in assignment order.
 *   - Delegated permissions (ADR-0106): parseDelegatedPermissions holds exactly
 *     the names it was given, strictly ascending; the order and repeats they were
 *     named in change nothing; parsing its own output is the identity; any list
 *     with a name outside the grammar is refused malformed, an empty or absent
 *     one missing. A delegated entry without permissions is permissions-missing,
 *     an app entry with any is permissions-not-delegated.
 *   - CAPABILITY_AUTHORITY (ADR-0108): overriding keeps every key and every
 *     resource, gives each named capability exactly the override's grant and
 *     leaves the rest as they were; applying the same overrides twice is
 *     applying them once; the order they are named in changes nothing; a
 *     well-formed name outside the catalog is refused override-uncatalogued,
 *     and any resource field override-field-forbidden, whatever else is named;
 *     delegatedOverridesOf is exactly the names overridden to delegated, in
 *     the order named.
 *   - Delegable permissions (ADR-0109): every code-catalog capability has a
 *     bound whose standard set lies within its permitted one; delegated with
 *     any non-empty selection of its permitted permissions, in any order and
 *     with repeats, it parses to exactly that set, as an entry and as an
 *     override; any list naming a permission outside them is refused
 *     permissions-beyond-capability, as an entry and as an override.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  BUILT_IN_BROKERED_NAMESPACES,
  CAPABILITY_CATALOG,
  DELEGABLE_PERMISSIONS,
  authorityOf,
  brokeredNamespacesOf,
  classifyCapability,
  delegableOf,
  delegatedOverridesOf,
  grantOf,
  overrideAuthority,
  parseCapabilityCatalog,
  parseDelegatedPermissions,
  parseCapabilityName,
  resourceOf,
  uncataloguedAssignmentsOf,
  type CapabilityClass,
} from "../capability-catalog.js";
import type { CapabilityCatalog, CapabilityResource } from "../run-authority-contract.js";
import { parsedCatalog, unwrap } from "./fixtures.js";
import { assignedScopesOf } from "./fixtures/capabilities.js";

// ── Arbitraries (valid domain values only, parsed through the production parser) ──

const resourceArb: fc.Arbitrary<CapabilityResource> = fc.constantFrom("graph", "dynamics");
const namespaceArb = fc.oneof(
  fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES),
  fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
);
const operationArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,10}$/);
/**
 * A name in the catalog grammar outside the code catalog: a code-catalog
 * capability's delegated permissions are bounded (ADR-0109), which the
 * properties over it below state, so the generic ones never draw one.
 */
const capabilityNameArb = fc
  .tuple(namespaceArb, operationArb)
  .map(([ns, op]) => `${ns}:${op}`)
  .filter((name) => delegableOf(name) === undefined);
/** A delegated permission as Entra names one: the grammar, OpenID Connect scopes aside. */
const permissionArb = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,12}$/)
  .filter((p) => !["openid", "profile", "email", "offline_access"].includes(p.toLowerCase()));

/** Permissions in their canonical form (sorted by code unit, no repeats): what serialize reads back. */
const canonicalPermissionsArb = fc
  .uniqueArray(permissionArb, { minLength: 1, maxLength: 4 })
  .map((names) => [...names].sort());

type RawDefinition =
  | { readonly authority: "app"; readonly resource: CapabilityResource }
  | { readonly authority: "delegated"; readonly resource: CapabilityResource; readonly permissions: readonly string[] };

const definitionArb: fc.Arbitrary<RawDefinition> = fc.oneof(
  fc.record({ authority: fc.constant("app" as const), resource: resourceArb }),
  fc.record({ authority: fc.constant("delegated" as const), resource: resourceArb, permissions: canonicalPermissionsArb }),
);

type RawCatalog = Readonly<Record<string, RawDefinition>>;

const rawCatalogArb: fc.Arbitrary<RawCatalog> = fc
  .uniqueArray(fc.tuple(capabilityNameArb, definitionArb), { selector: ([name]) => name, maxLength: 12 })
  .map((entries) => Object.fromEntries(entries));

/** The data form of a parsed catalog, read only through the owner's readers. */
const serialize = (catalog: CapabilityCatalog): RawCatalog =>
  Object.fromEntries(
    [...catalog].map(([name, scope]) => {
      const grant = grantOf(scope);
      const resource = resourceOf(scope);
      return [name, grant.mode === "app" ? { authority: "app", resource } : { authority: "delegated", resource, permissions: [...grant.permissions] }];
    }),
  );

// ── Properties ───────────────────────────────────────────────────────────────

describe("capability catalog properties", () => {
  it("round trip: parse(serialize(c)) = c", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, (raw) => {
        const catalog = parsedCatalog(raw);
        expect(parsedCatalog(serialize(catalog))).toEqual(catalog);
        expect(serialize(catalog)).toEqual(raw);
      }),
    );
  });

  it("authorityOf(scope) equals the parsed entry's mode for every minted scope", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, (raw) => {
        const catalog = parsedCatalog(raw);
        expect(catalog.size).toBe(Object.keys(raw).length);
        for (const [name, definition] of Object.entries(raw)) {
          const scope = catalog.get(name);
          expect<string | undefined>(scope?.name).toBe(name);
          expect(scope && authorityOf(scope)).toBe(definition.authority);
          expect(scope && resourceOf(scope)).toBe(definition.resource);
        }
      }),
    );
  });

  it("no mutation attempt on a parsed catalog, its scopes or their definitions changes any scope, its name, its mode or its resource", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, capabilityNameArb, definitionArb, (raw, name, definition) => {
        const catalog = parsedCatalog(raw);
        const before = [...catalog];
        const writable = catalog as unknown as Map<string, unknown>;
        // The map: no entry set (a new scope or an existing one, under any name), deleted or cleared.
        expect(() => writable.set(name, { name, definition })).toThrow(TypeError);
        for (const [, scope] of before) expect(() => writable.set(name, scope)).toThrow(TypeError);
        expect(() => writable.delete(name)).toThrow(TypeError);
        expect(() => writable.clear()).toThrow(TypeError);
        // The catalog object: no method replaced, no property added.
        for (const property of ["get", "set", "extra"]) expect([property, Reflect.set(catalog, property, () => undefined)]).toEqual([property, false]);
        // Each scope and its definition: no field rewritten.
        for (const [, scope] of before) {
          expect(Reflect.set(scope.definition, "authority", definition.authority === "app" ? "delegated" : "app")).toBe(false);
          expect(Reflect.set(scope.definition, "resource", definition.resource === "graph" ? "dynamics" : "graph")).toBe(false);
          expect(Reflect.set(scope.definition, "permissions", ["Everything.ReadWrite.All"])).toBe(false);
          const granted = grantOf(scope);
          if (granted.mode === "delegated") {
            const { permissions } = granted;
            expect(() => (permissions as unknown as string[]).push("Everything.ReadWrite.All")).toThrow(TypeError);
          }
          expect(Reflect.set(scope, "definition", definition)).toBe(false);
          expect(Reflect.set(scope, "name", name)).toBe(false);
        }
        expect([...catalog.keys()]).toEqual(Object.keys(raw));
        for (const [key, scope] of before) expect(catalog.get(key)).toBe(scope);
        expect(serialize(catalog)).toEqual(raw);
      }),
    );
  });

  it("an object source with a prototype other than Object.prototype or null is refused catalog-not-a-record", async () => {
    const foreignArb = fc.oneof(
      rawCatalogArb.map((raw) => new Map(Object.entries(raw))),
      rawCatalogArb.map((raw) => Object.create(raw)),
      rawCatalogArb.map((raw) => Object.assign(Object.create({ kind: "custom" }), raw)),
      fc.date().map((date) => Object.assign(date, {})),
    );
    await fc.assert(
      fc.property(foreignArb, (raw) => {
        expect(parseCapabilityCatalog(raw)).toEqual({ ok: false, error: [{ kind: "catalog-not-a-record" }] });
      }),
    );
  });

  it("any entry lacking an authority, or with an unknown one, is refused naming that capability", async () => {
    const badAuthorityArb = fc.oneof(
      fc.constant({ kind: "authority-missing" as const, entry: (resource: CapabilityResource) => ({ resource }) }),
      fc
        .oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null))
        .filter((value) => value !== "app" && value !== "delegated")
        .map((authority) => ({ kind: "authority-unknown" as const, entry: (resource: CapabilityResource) => ({ authority, resource }) })),
    );
    await fc.assert(
      fc.property(rawCatalogArb, capabilityNameArb, badAuthorityArb, resourceArb, (raw, name, bad, resource) => {
        const result = parseCapabilityCatalog({ ...raw, [name]: bad.entry(resource) });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toEqual([{ kind: bad.kind, capability: name }]);
      }),
    );
  });

  it("classifyCapability: brokered iff a key, unknown iff in a brokered namespace without the key, else not-brokered", async () => {
    // Grammar-valid and colon-free names: the spellings whose namespace reads as written.
    const probeArb = fc.oneof(capabilityNameArb, fc.stringMatching(/^[a-z]{1,8}$/), fc.string().filter((s) => !s.includes(":")));
    await fc.assert(
      fc.property(rawCatalogArb, fc.array(probeArb, { maxLength: 8 }), (raw, probes) => {
        const catalog = parsedCatalog(raw);
        const namespaces = [...brokeredNamespacesOf(catalog)];
        const keys = Object.keys(raw);
        for (const name of [...keys, ...probes]) {
          const inNamespace = namespaces.some((ns) => name.startsWith(`${ns}:`));
          const scope = catalog.get(name);
          const expected: CapabilityClass = keys.includes(name) && scope !== undefined
            ? { kind: "brokered", scope }
            : inNamespace
              ? { kind: "unknown", capability: name }
              : { kind: "not-brokered" };
          expect(keys.includes(name)).toBe(scope !== undefined);
          expect(classifyCapability(catalog, name)).toEqual(expected);
        }
      }),
    );
  });

  it("a case or whitespace variant of a brokered namespace classifies unknown, never not-brokered", async () => {
    const whitespaceArb = fc.stringMatching(/^[ \t\n 　]{0,2}$/);
    const variantArb = fc
      .tuple(rawCatalogArb, capabilityNameArb)
      .chain(([raw, name]) => {
        const catalog = parsedCatalog(raw);
        const colon = name.indexOf(":");
        const namespace = name.slice(0, colon);
        const operation = name.slice(colon + 1);
        return fc
          .tuple(whitespaceArb, fc.array(fc.boolean(), { minLength: namespace.length, maxLength: namespace.length }), whitespaceArb)
          .map(([before, upper, after]) => ({
            catalog,
            original: name,
            brokered: brokeredNamespacesOf(catalog).has(namespace),
            variant: `${before}${[...namespace].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join("")}${after}:${operation}`,
          }));
      })
      .filter(({ original, variant }) => original !== variant);
    await fc.assert(
      fc.property(variantArb, ({ catalog, brokered, variant }) => {
        expect(classifyCapability(catalog, variant)).toEqual(
          brokered ? { kind: "unknown", capability: variant } : { kind: "not-brokered" },
        );
      }),
    );
  });

  it("invisible characters anywhere in a namespace leave its classification as the visible spelling's", async () => {
    // Format (Cf), control (Cc) and default-ignorable code points: none renders, so none may move a name out of a brokered namespace.
    const invisibleArb = fc
      .oneof(
        fc.constantFrom(
          ...[0xad, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0x2061, 0x2064, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff], // format (Cf)
          ...[0x600, 0x61c, 0x180e], // format (Cf): Arabic number sign, Arabic letter mark, Mongolian vowel separator
          ...[0x34f, 0xfe00, 0xfe0f, 0x115f, 0x1160, 0x3164, 0xffa0], // default-ignorable marks and fillers
          ...[0x0, 0x7, 0x1f, 0x7f, 0x85, 0x9f], // control (Cc) outside \s
        ),
        fc.integer({ min: 0xe0000, max: 0xe007f }), // tags (Cf)
        fc.integer({ min: 0xe0100, max: 0xe01ef }), // variation selectors supplement
      )
      .map((point) => String.fromCodePoint(point));
    const variantArb = fc
      .tuple(rawCatalogArb, capabilityNameArb)
      .chain(([raw, name]) => {
        const colon = name.indexOf(":");
        const namespace = name.slice(0, colon);
        return fc
          .array(fc.array(invisibleArb, { maxLength: 2 }), { minLength: namespace.length + 1, maxLength: namespace.length + 1 })
          .filter((gaps) => gaps.some((gap) => gap.length > 0))
          .map((gaps) => ({
            catalog: parsedCatalog(raw),
            namespace,
            variant: `${[...namespace].map((c, i) => `${gaps[i]!.join("")}${c}`).join("")}${gaps[namespace.length]!.join("")}${name.slice(colon)}`,
          }));
      });
    await fc.assert(
      fc.property(variantArb, ({ catalog, namespace, variant }) => {
        expect(classifyCapability(catalog, variant)).toEqual(
          brokeredNamespacesOf(catalog).has(namespace) ? { kind: "unknown", capability: variant } : { kind: "not-brokered" },
        );
      }),
    );
  });

  it("no name outside the catalog's keys classifies brokered", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, fc.array(fc.oneof(fc.string(), capabilityNameArb), { maxLength: 8 }), (raw, probes) => {
        const catalog = parsedCatalog(raw);
        for (const name of probes) {
          expect([name, classifyCapability(catalog, name).kind === "brokered"]).toEqual([name, Object.hasOwn(raw, name)]);
        }
      }),
    );
  });

  it("brokeredNamespacesOf is the built-ins plus every key's prefix", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, (raw) => {
        const prefixes = Object.keys(raw).map((key) => key.split(":")[0]!);
        expect([...brokeredNamespacesOf(parsedCatalog(raw))].sort()).toEqual(
          [...new Set([...BUILT_IN_BROKERED_NAMESPACES, ...prefixes])].sort(),
        );
      }),
    );
  });

  it("a catalog without any msgraph: (dynamics:) key still classifies msgraph:x (dynamics:x) unknown", async () => {
    await fc.assert(
      fc.property(rawCatalogArb, fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES), operationArb, (raw, builtIn, op) => {
        const without = Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith(`${builtIn}:`)));
        const name = `${builtIn}:${op}`;
        expect(classifyCapability(parsedCatalog(without), name)).toEqual({ kind: "unknown", capability: name });
      }),
    );
  });
});

// ── parseCapabilityName: the key grammar's one owner ─────────────────────────

/** Characters around every edge of the grammar: both cases, digits, each separator, whitespace and an invisible one. */
const NAME_ALPHABET = ["a", "z", "Q", "0", "9", ":", ".", "_", "-", " ", String.fromCodePoint(0x200b), "é"];
const nameLike = fc.oneof(fc.string({ unit: fc.constantFrom(...NAME_ALPHABET), maxLength: 12 }), fc.string());

describe("parseCapabilityName", () => {
  it("the catalog refuses a key scope-malformed exactly when parseCapabilityName refuses it", async () => {
    await fc.assert(
      fc.property(nameLike, (raw) => {
        const result = parseCapabilityCatalog(Object.fromEntries([[raw, { authority: "app", resource: "graph" }]]));
        const malformed = !result.ok && result.error.some((fault) => fault.kind === "scope-malformed");
        expect(malformed).toBe(!parseCapabilityName(raw).ok);
        if (result.ok) expect([...result.value.keys()]).toEqual([raw]);
      }),
    );
  });
});

// ── uncataloguedAssignmentsOf: catalog membership of assigned scopes ─────────

describe("uncataloguedAssignmentsOf", () => {
  const POOL = ["msgraph:mail.send", "msgraph:sites.read", "msgraph:calendar.read", "crm:contacts.read", "dynamics:accounts.read"] as const;
  const catalogOf = (names: readonly string[]): CapabilityCatalog =>
    parsedCatalog(Object.fromEntries(names.map((name) => [name, { authority: "app", resource: "graph" }])));

  it("is exactly the assigned (agent, scope) pairs the catalog lacks, in assignment order", async () => {
    await fc.assert(
      fc.property(
        fc.subarray([...POOL]),
        fc.dictionary(fc.constantFrom("agent-a", "agent-b", "agent-c"), fc.subarray([...POOL])),
        (catalogued, raw) => {
          const expected = Object.entries(raw).flatMap(([agent, scopes]) =>
            scopes.filter((scope) => !catalogued.includes(scope)).map((scope) => ({ agent, scope })),
          );
          const assigned = assignedScopesOf(raw);
          expect<unknown>(uncataloguedAssignmentsOf(assigned, catalogOf(catalogued))).toEqual(expected);
          // A catalog defining every assigned scope leaves nothing to name.
          expect(uncataloguedAssignmentsOf(assigned, catalogOf([...POOL]))).toEqual([]);
        },
      ),
    );
  });
});

// ── Delegated permissions (ADR-0106) ─────────────────────────────────────────

/** A list as an operator might write it: any order, repeats allowed. */
const namedPermissionsArb = fc.array(permissionArb, { minLength: 1, maxLength: 6 });

/** A name outside the grammar: whitespace, a leading `.`, `/`, empty, or an OpenID Connect scope in any case. */
const malformedPermissionArb = fc.oneof(
  fc.constantFrom("", " ", ".default", "Mail.Send ", " Mail.Send", "Mail Send", "https://graph.microsoft.com/Mail.Send", "a/b"),
  fc.constantFrom("openid", "profile", "email", "offline_access").chain((oidc) =>
    fc.constantFrom(oidc, oidc.toUpperCase(), oidc[0]!.toUpperCase() + oidc.slice(1)),
  ),
  permissionArb.map((p) => `.${p}`),
);

const permissionsOrThrow = (raw: unknown): readonly string[] => {
  const parsed = parseDelegatedPermissions(raw);
  if (!parsed.ok) throw new Error(`expected permissions, got ${parsed.error}`);
  return parsed.value;
};

describe("delegated permissions (ADR-0106)", () => {
  it("hold exactly the names given, strictly ascending by code unit", async () => {
    await fc.assert(
      fc.property(namedPermissionsArb, (named) => {
        const parsed = permissionsOrThrow(named);
        expect(new Set(parsed)).toEqual(new Set(named));
        for (let i = 1; i < parsed.length; i++) expect(parsed[i - 1]! < parsed[i]!).toBe(true);
      }),
    );
  });

  it("the order and repeats the names were given in change nothing", async () => {
    const pairArb = namedPermissionsArb.chain((named) =>
      fc.tuple(fc.constant(named), fc.shuffledSubarray([...named, ...named], { minLength: named.length * 2 })),
    );
    await fc.assert(fc.property(pairArb, ([named, renamed]) => expect(permissionsOrThrow(renamed)).toEqual(permissionsOrThrow(named))));
  });

  it("parsing its own output is the identity, and the output is frozen", async () => {
    await fc.assert(
      fc.property(namedPermissionsArb, (named) => {
        const once = permissionsOrThrow(named);
        expect(permissionsOrThrow(once)).toEqual(once);
        expect(Object.isFrozen(once)).toBe(true);
      }),
    );
  });

  it("any list with a name outside the grammar is refused malformed, wherever the name sits", async () => {
    await fc.assert(
      fc.property(namedPermissionsArb, malformedPermissionArb, fc.nat(), (named, bad, at) => {
        const list = [...named];
        list.splice(at % (list.length + 1), 0, bad);
        expect(parseDelegatedPermissions(list)).toEqual({ ok: false, error: "permissions-malformed" });
      }),
    );
  });

  it("an absent or empty list is missing; anything but a list of strings is malformed", () => {
    expect(parseDelegatedPermissions(undefined)).toEqual({ ok: false, error: "permissions-missing" });
    expect(parseDelegatedPermissions([])).toEqual({ ok: false, error: "permissions-missing" });
    for (const raw of ["Mail.Send", 1, null, { 0: "Mail.Send" }, [1], [null], ["Mail.Send", 2]]) {
      expect(parseDelegatedPermissions(raw)).toEqual({ ok: false, error: "permissions-malformed" });
    }
  });

  it("a delegated entry without permissions is refused permissions-missing; an app entry with any, permissions-not-delegated", async () => {
    await fc.assert(
      fc.property(capabilityNameArb, resourceArb, namedPermissionsArb, (name, resource, permissions) => {
        expect(parseCapabilityCatalog({ [name]: { authority: "delegated", resource } })).toEqual({
          ok: false,
          error: [{ kind: "permissions-missing", capability: name }],
        });
        expect(parseCapabilityCatalog({ [name]: { authority: "app", resource, permissions } })).toEqual({
          ok: false,
          error: [{ kind: "permissions-not-delegated", capability: name }],
        });
      }),
    );
  });
});

// ── CAPABILITY_AUTHORITY (ADR-0108) ──────────────────────────────────────────

type RawGrant =
  | { readonly authority: "app" }
  | { readonly authority: "delegated"; readonly permissions: readonly string[] };

const grantArb: fc.Arbitrary<RawGrant> = fc.oneof(
  fc.record({ authority: fc.constant("app" as const) }),
  fc.record({ authority: fc.constant("delegated" as const), permissions: canonicalPermissionsArb }),
);

/** A catalog and overrides for a subset of its capabilities, in a random order. */
const overriddenArb = rawCatalogArb.chain((raw) =>
  fc
    .shuffledSubarray(Object.keys(raw))
    .chain((names) => fc.tuple(...names.map((name) => grantArb.map((grant) => [name, grant] as const))))
    .map((entries) => ({ raw, overrides: Object.fromEntries(entries) as Readonly<Record<string, RawGrant>> })),
);

const applied = (catalog: CapabilityCatalog, overrides: Readonly<Record<string, unknown>>): CapabilityCatalog =>
  unwrap(overrideAuthority(catalog, overrides));

describe("CAPABILITY_AUTHORITY properties (ADR-0108)", () => {
  it("keeps every key and resource, gives each named capability the override's grant and leaves the rest unchanged", async () => {
    await fc.assert(
      fc.property(overriddenArb, ({ raw, overrides }) => {
        const overridden = serialize(applied(parsedCatalog(raw), overrides));
        expect(Object.keys(overridden)).toEqual(Object.keys(raw));
        for (const [name, before] of Object.entries(raw)) {
          const override = overrides[name];
          expect(overridden[name]).toEqual(override === undefined ? before : { ...override, resource: before.resource });
        }
      }),
    );
  });

  it("applying the same overrides twice is applying them once", async () => {
    await fc.assert(
      fc.property(overriddenArb, ({ raw, overrides }) => {
        const once = applied(parsedCatalog(raw), overrides);
        expect(applied(once, overrides)).toEqual(once);
      }),
    );
  });

  it("the order the overrides are named in changes nothing", async () => {
    await fc.assert(
      fc.property(overriddenArb, ({ raw, overrides }) => {
        const catalog = parsedCatalog(raw);
        const reversed = Object.fromEntries(Object.entries(overrides).reverse());
        expect(serialize(applied(catalog, reversed))).toEqual(serialize(applied(catalog, overrides)));
      }),
    );
  });

  it("a well-formed name outside the catalog is refused override-uncatalogued, whatever else is overridden", async () => {
    await fc.assert(
      fc.property(overriddenArb, capabilityNameArb, grantArb, ({ raw, overrides }, name, grant) => {
        fc.pre(!Object.hasOwn(raw, name));
        const result = overrideAuthority(parsedCatalog(raw), { ...overrides, [name]: grant });
        expect(result.ok).toBe(false);
        expect(!result.ok && result.error).toContainEqual({ kind: "override-uncatalogued", capability: name });
      }),
    );
  });

  it("any override setting a resource is refused override-field-forbidden", async () => {
    await fc.assert(
      fc.property(overriddenArb, grantArb, resourceArb, ({ raw, overrides }, grant, resource) => {
        const [name] = Object.keys(raw);
        fc.pre(name !== undefined);
        const result = overrideAuthority(parsedCatalog(raw), { ...overrides, [name as string]: { ...grant, resource } });
        expect(!result.ok && result.error).toContainEqual({ kind: "override-field-forbidden", capability: name });
      }),
    );
  });

  it("delegatedOverridesOf is exactly the names overridden to delegated, in the order named", async () => {
    await fc.assert(
      fc.property(overriddenArb, ({ raw, overrides }) => {
        const overridden = applied(parsedCatalog(raw), overrides);
        expect<readonly string[]>(delegatedOverridesOf(overrides, overridden)).toEqual(
          Object.entries(overrides).flatMap(([name, grant]) => (grant.authority === "delegated" ? [name] : [])),
        );
      }),
    );
  });
});

// ── Delegable permissions (ADR-0109) ─────────────────────────────────────────

const builtInNameArb = fc.constantFrom(...(Object.keys(DELEGABLE_PERMISSIONS) as (keyof typeof DELEGABLE_PERMISSIONS)[]));

/** A built-in capability and a non-empty selection of its permitted permissions, in any order, with repeats. */
const withinBoundArb = builtInNameArb.chain((name) =>
  fc
    .array(fc.constantFrom(...DELEGABLE_PERMISSIONS[name].permitted), { minLength: 1, maxLength: 4 })
    .map((permissions) => ({ name, permissions })),
);

/** A built-in capability and a list holding at least one grammar-valid permission outside its permitted ones. */
const beyondBoundArb = builtInNameArb.chain((name) => {
  const permitted: readonly string[] = DELEGABLE_PERMISSIONS[name].permitted;
  return fc
    .tuple(
      permissionArb.filter((permission) => !permitted.includes(permission)),
      fc.array(fc.constantFrom(...permitted), { maxLength: 2 }),
    )
    .chain(([outside, inside]) => fc.shuffledSubarray([outside, ...inside], { minLength: inside.length + 1 }))
    .map((permissions) => ({ name, permissions }));
});

describe("delegable permissions (ADR-0109)", () => {
  it("every code-catalog capability has a bound, its standard permissions within its permitted ones", () => {
    expect(Object.keys(DELEGABLE_PERMISSIONS).sort()).toEqual(Object.keys(CAPABILITY_CATALOG).sort());
    for (const { standard, permitted } of Object.values(DELEGABLE_PERMISSIONS)) {
      const allowed: readonly string[] = permitted;
      expect(standard.every((permission) => allowed.includes(permission))).toBe(true);
    }
  });

  it("delegated with any selection of its permitted permissions, a built-in capability parses to exactly that set, as an entry and as an override", async () => {
    await fc.assert(
      fc.property(withinBoundArb, ({ name, permissions }) => {
        const expected = [...new Set(permissions)].sort();
        const entry = parsedCatalog({ [name]: { authority: "delegated", resource: CAPABILITY_CATALOG[name].resource, permissions } });
        const overridden = unwrap(overrideAuthority(parsedCatalog(CAPABILITY_CATALOG), { [name]: { authority: "delegated", permissions } }));
        for (const catalog of [entry, overridden]) {
          expect<unknown>(grantOf(catalog.get(name)!)).toEqual({ mode: "delegated", permissions: expected });
        }
      }),
    );
  });

  it("any list naming a permission outside a built-in capability's permitted ones is refused permissions-beyond-capability, as an entry and as an override", async () => {
    await fc.assert(
      fc.property(beyondBoundArb, ({ name, permissions }) => {
        const refusal = { ok: false, error: [{ kind: "permissions-beyond-capability", capability: name }] } as const;
        expect(parseCapabilityCatalog({ [name]: { authority: "delegated", resource: CAPABILITY_CATALOG[name].resource, permissions } })).toEqual(refusal);
        expect(overrideAuthority(parsedCatalog(CAPABILITY_CATALOG), { [name]: { authority: "delegated", permissions } })).toEqual(refusal);
      }),
    );
  });
});
