/**
 * INV-2 matrix: a capability's authority mode has exactly one source.
 *
 * The owner is `domain/capability-catalog.ts`: `authorityOf` over a
 * `CapabilityScope` that only the catalog mints, from a key of a parsed
 * `CapabilityCatalog`. These are the owner rows (Phase 1). The siblings join
 * this file in the Wave that adds each one:
 *
 *   - the run-authority module: admission's access and the drift row (its
 *     admitted-authority check reports mode-changed for exactly the entries
 *     whose owner answer changed between two catalogs)
 *   - the capability-authority adapter: the mint path over a run the real
 *     admission admitted
 *   - `http/handlers/manifest.ts`: the published per-capability modes
 *
 * Every sibling row asserts the sibling reports the owner's answer for every
 * generated scope, so an owner that invents a mode (a mutant answering "app")
 * fails here. The owner rows pin the owner's own surface: the parse that mints
 * scopes, the classification that hands them out, and the namespace rule that
 * refuses a brokered-namespace requirement without a key, or one spelling a
 * brokered namespace in another case, with whitespace or with invisible
 * (format, control, default-ignorable) characters, `capability-unknown`
 * instead of passing it through.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { nodeId } from "@fuguejs/framework";
import {
  BUILT_IN_BROKERED_NAMESPACES,
  CAPABILITY_CATALOG,
  admittedCapabilityOf,
  authorityOf,
  brokeredNamespacesOf,
  classifyCapabilities,
  classifyCapability,
  inBrokeredNamespace,
  loadCapabilityCatalog,
  parseCapabilityCatalog,
  resourceOf,
} from "../domain/capability-catalog.js";
import type {
  AuthorityMode,
  CapabilityCatalog,
  CapabilityResource,
  RawCapabilityRequirement,
} from "../domain/run-authority-contract.js";

// ── Generated catalogs: delegated entries and catalogs omitting a built-in namespace ──

type RawEntry = { readonly authority: AuthorityMode; readonly resource: CapabilityResource };
type RawCatalog = Readonly<Record<string, RawEntry>>;

const modeArb: fc.Arbitrary<AuthorityMode> = fc.constantFrom("app", "delegated");
const resourceArb: fc.Arbitrary<CapabilityResource> = fc.constantFrom("graph", "dynamics");
const namespaceArb = fc.oneof(fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES), fc.constantFrom("crm", "erp-2", "x"));
const operationArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/);
const nameArb = fc.tuple(namespaceArb, operationArb).map(([ns, op]) => `${ns}:${op}`);

const catalogArb: fc.Arbitrary<RawCatalog> = fc
  .uniqueArray(fc.tuple(nameArb, fc.record({ authority: modeArb, resource: resourceArb })), {
    selector: ([name]) => name,
    maxLength: 10,
  })
  .map((entries) => Object.fromEntries(entries));

/** A generated catalog, then the same catalog with one built-in namespace's keys removed. */
const catalogOmittingArb = fc
  .tuple(catalogArb, fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES))
  .map(([raw, omitted]) => ({
    raw: Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith(`${omitted}:`))),
    omitted,
  }));

const parsed = (raw: unknown): CapabilityCatalog => {
  const result = parseCapabilityCatalog(raw);
  if (!result.ok) throw new Error(`expected a valid catalog: ${JSON.stringify(result.error)}`);
  return result.value;
};

const requirementsOf = (names: readonly string[]): RawCapabilityRequirement[] =>
  names.map((capability, i) => ({ nodeId: nodeId(`n${i}`), capability }));

/** A string of code points: keeps invisible characters visible in this source. */
const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

/** Each row classifies as stated, alone and in one inventory, which refuses exactly the unknown rows. */
const expectClassified = (
  catalog: CapabilityCatalog,
  rows: ReadonlyArray<readonly [string, "unknown" | "not-brokered"]>,
): void => {
  for (const [name, kind] of rows) {
    expect([name, classifyCapability(catalog, name).kind]).toEqual([name, kind]);
  }
  const requirements = requirementsOf(rows.map(([name]) => name));
  expect(classifyCapabilities(catalog, requirements)).toEqual({
    ok: false,
    error: requirements.filter((_, i) => rows[i]![1] === "unknown"),
  });
};

// ── Owner rows ───────────────────────────────────────────────────────────────

describe("INV-2 owner: authorityOf is the one source of a capability's mode", () => {
  it("every scope classification hands out reports its parsed entry's mode and resource", () => {
    fc.assert(
      fc.property(catalogArb, (raw) => {
        const catalog = parsed(raw);
        for (const [name, entry] of Object.entries(raw)) {
          const cls = classifyCapability(catalog, name);
          expect(cls.kind).toBe("brokered");
          if (cls.kind !== "brokered") return;
          expect(cls.scope.name).toBe(name);
          expect(authorityOf(cls.scope)).toBe(entry.authority);
          expect(resourceOf(cls.scope)).toBe(entry.resource);
          const admitted = admittedCapabilityOf(cls.scope);
          expect({ name: admitted.name, resource: admitted.resource }).toEqual({ name, resource: entry.resource });
          expect(Object.keys(admitted).sort()).toEqual(["name", "resource"]);
        }
      }),
    );
  });

  it("classifyCapabilities admits exactly the catalog's keys, each under the owner's mode", () => {
    fc.assert(
      fc.property(catalogArb, (raw) => {
        const catalog = parsed(raw);
        const names = [...Object.keys(raw), "http", "llm", "mycorp:widget"];
        const result = classifyCapabilities(catalog, requirementsOf(names));
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.map((r) => r.scope.name)).toEqual(Object.keys(raw));
        expect(result.value.map((r) => r.nodeId)).toEqual(Object.keys(raw).map((_, i) => nodeId(`n${i}`)));
        expect(result.value.map((r) => authorityOf(r.scope))).toEqual(Object.values(raw).map((e) => e.authority));
      }),
    );
  });

  it("a catalog omitting a built-in namespace refuses that namespace's requirements capability-unknown, never passes them through", () => {
    fc.assert(
      fc.property(catalogOmittingArb, operationArb, ({ raw, omitted }, op) => {
        const catalog = parsed(raw);
        const missing = `${omitted}:${op}`;
        expect(classifyCapability(catalog, missing)).toEqual({ kind: "unknown", capability: missing });
        const requirements = requirementsOf([...Object.keys(raw), missing, "http"]);
        expect(classifyCapabilities(catalog, requirements)).toEqual({
          ok: false,
          error: [requirements[Object.keys(raw).length]!],
        });
      }),
    );
  });

  it("every existing capability is app, through the same parser", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expect(Object.fromEntries([...catalog].map(([name, scope]) => [name, [authorityOf(scope), resourceOf(scope)]]))).toEqual({
      "msgraph:mail.send": ["app", "graph"],
      "msgraph:sites.read": ["app", "graph"],
      "dynamics:read": ["app", "dynamics"],
    });
  });
});

describe("INV-2 owner: no scope exists without a declared mode", () => {
  it("refuses every entry without a mode or with a mode outside app | delegated, naming it", () => {
    expect(
      parseCapabilityCatalog({
        "msgraph:a": { resource: "graph" },
        "msgraph:b": { authority: "user", resource: "graph" },
        "msgraph:c": { authority: "delegated", resource: "graph" },
      }),
    ).toEqual({
      ok: false,
      error: [
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "authority-unknown", capability: "msgraph:b" },
      ],
    });
  });

  it("refuses a missing or unknown resource and a malformed key, every fault reported", () => {
    expect(
      parseCapabilityCatalog({
        "msgraph:a": { authority: "app" },
        "msgraph:b": { authority: "app", resource: "files" },
        "no-colon": { authority: "app", resource: "graph" },
        "dynamics:c": "app",
      }),
    ).toEqual({
      ok: false,
      error: [
        { kind: "resource-missing", capability: "msgraph:a" },
        { kind: "resource-unknown", capability: "msgraph:b" },
        { kind: "scope-malformed", capability: "no-colon" },
        { kind: "authority-missing", capability: "dynamics:c" },
        { kind: "resource-missing", capability: "dynamics:c" },
      ],
    });
  });

  it("refuses a source that is not a record", () => {
    for (const raw of [null, undefined, [], "x"]) {
      expect(parseCapabilityCatalog(raw)).toEqual({ ok: false, error: [{ kind: "catalog-not-a-record" }] });
    }
  });

  it("refuses an object source that is not a plain object, whatever entries it carries", () => {
    const entries = { "msgraph:a": { authority: "delegated", resource: "graph" } } as const;
    for (const raw of [new Map(Object.entries(entries)), new Date(0), Object.create(entries), Object.assign(Object.create({}), entries)]) {
      expect(parseCapabilityCatalog(raw)).toEqual({ ok: false, error: [{ kind: "catalog-not-a-record" }] });
    }
    const bare: Record<string, unknown> = Object.assign(Object.create(null), entries);
    const scope = parsed(bare).get("msgraph:a");
    expect(scope && authorityOf(scope)).toBe("delegated");
    expect(parseCapabilityCatalog({ "msgraph:a": new Map(Object.entries(entries["msgraph:a"])) })).toEqual({
      ok: false,
      error: [
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "resource-missing", capability: "msgraph:a" },
      ],
    });
  });

  it("the boot entry reports the faults as capability-catalog-invalid", () => {
    expect(loadCapabilityCatalog({ "msgraph:a": { resource: "graph" } })).toEqual({
      ok: false,
      error: { kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing", capability: "msgraph:a" }] },
    });
    const loaded = loadCapabilityCatalog({ "msgraph:a": { authority: "delegated", resource: "graph" } });
    expect(loaded.ok && authorityOf(loaded.value.get("msgraph:a")!)).toBe("delegated");
  });
});

describe("INV-2 owner: a parsed catalog's modes cannot be rewritten", () => {
  it("set, delete and clear throw, nothing can be written on the catalog, a scope or a definition, and authorityOf is unchanged", () => {
    fc.assert(
      fc.property(catalogArb, nameArb, modeArb, (raw, name, mode) => {
        const catalog = parsed(raw);
        const writable = catalog as unknown as Map<string, unknown>;
        const scope = { name, definition: { authority: mode, resource: "graph" } };
        expect(() => writable.set(name, scope)).toThrow(TypeError);
        expect(() => writable.delete(name)).toThrow(TypeError);
        expect(() => writable.clear()).toThrow(TypeError);
        expect(Reflect.set(catalog, "get", () => scope)).toBe(false);
        for (const owned of catalog.values()) {
          expect(Reflect.set(owned.definition, "authority", mode)).toBe(false);
          expect(Reflect.set(owned, "definition", scope.definition)).toBe(false);
          expect(Reflect.set(owned, "name", name)).toBe(false);
        }
        expect(catalog.size).toBe(Object.keys(raw).length);
        for (const [key, entry] of Object.entries(raw)) {
          expect(catalog.get(key)?.name).toBe(key);
          expect(authorityOf(catalog.get(key)!)).toBe(entry.authority);
        }
      }),
    );
  });
});

describe("INV-2 owner: the one brokered-namespace rule", () => {
  it("brokered namespaces are the built-ins plus every catalog key's prefix", () => {
    expect([...brokeredNamespacesOf(parsed({}))].sort()).toEqual(["dynamics", "msgraph"]);
    const catalog = parsed({ "crm:read": { authority: "delegated", resource: "dynamics" } });
    expect([...brokeredNamespacesOf(catalog)].sort()).toEqual(["crm", "dynamics", "msgraph"]);
    expect(classifyCapability(catalog, "crm:write")).toEqual({ kind: "unknown", capability: "crm:write" });
  });

  it("a name is in a brokered namespace exactly when its prefix before the colon is one", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    const rows: ReadonlyArray<readonly [string, boolean]> = [
      ["msgraph:x", true],
      ["dynamics:x", true],
      ["crm:x", true],
      ["msgraph:", true],
      ["msgraph", false],
      ["msgraphx:y", false],
      ["crmx:y", false],
      ["http", false],
      ["mycorp:widget", false],
    ];
    for (const [name, expected] of rows) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, expected]);
      expect(classifyCapability(parsed({}), name).kind).toBe(name.startsWith("msgraph:") || name.startsWith("dynamics:") ? "unknown" : "not-brokered");
    }
  });

  it("a case or whitespace variant of a brokered namespace is refused capability-unknown, never passed through", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expectClassified(catalog, [
      ["MSGRAPH:mail.send", "unknown"],
      ["Dynamics:read", "unknown"],
      [" msgraph:mail.send", "unknown"],
      ["msgraph\t:mail.send", "unknown"],
      ["\n msgraph  :sites.read", "unknown"],
      ["ms graph:x", "unknown"],
      ["ＭＳＧＲＡＰＨ:mail.send", "unknown"],
      ["dynamics：read", "unknown"],
      ["MSGRAPH", "not-brokered"],
      ["msgraphs", "not-brokered"],
      ["dynamics1", "not-brokered"],
      ["MyCorp:Widget", "not-brokered"],
      [":mail.send", "not-brokered"],
    ]);
  });

  it("an invisible format, control or default-ignorable character in a brokered namespace is refused capability-unknown, never passed through", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expectClassified(catalog, [
      [`msgraph${cp(0x200b)}:mail.send`, "unknown"], // zero-width space (Cf)
      [`ms${cp(0xad)}graph:mail.send`, "unknown"], // soft hyphen (Cf)
      [`${cp(0x2060)}dynamics:read`, "unknown"], // word joiner (Cf)
      [`msgraph${cp(0xe0041)}:sites.read`, "unknown"], // tag letter (Cf, astral)
      [`msgraph${cp(0x600)}:x`, "unknown"], // Arabic number sign (Cf, not default-ignorable)
      [`ms${cp(0x34f)}graph:x`, "unknown"], // combining grapheme joiner (Mn, default-ignorable)
      [`msgraph${cp(0x3164)}:x`, "unknown"], // Hangul filler (Lo, default-ignorable)
      [`msgraph${cp(0x85)}:x`, "unknown"], // next line (Cc, outside \s)
      [`MSGRAPH${cp(0x200d)} :mail.send`, "unknown"],
      [`my${cp(0x200b)}corp:widget`, "not-brokered"],
      [`${cp(0x200b)}:x`, "not-brokered"],
      [`msgraph${cp(0x200b)}`, "not-brokered"],
    ]);
  });

  it("over generated catalogs, a built-in namespace carrying invisible characters is refused capability-unknown", () => {
    const invisibleArb = fc
      .constantFrom(0xad, 0x200b, 0x200d, 0x2060, 0x202e, 0xfeff, 0x600, 0x34f, 0xfe0f, 0x3164, 0x0, 0x85, 0xe0041)
      .map((point) => cp(point));
    fc.assert(
      fc.property(
        catalogOmittingArb,
        fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES),
        operationArb,
        fc.nat(),
        invisibleArb,
        ({ raw }, builtIn, op, at, invisible) => {
          const cut = at % (builtIn.length + 1);
          const variant = `${builtIn.slice(0, cut)}${invisible}${builtIn.slice(cut)}:${op}`;
          expect(classifyCapability(parsed(raw), variant)).toEqual({ kind: "unknown", capability: variant });
        },
      ),
    );
  });

  it("over generated catalogs, an upper-cased or padded brokered namespace never classifies brokered or not-brokered", () => {
    const paddingArb = fc.constantFrom("", " ", "\t", "  ", "　");
    fc.assert(
      fc.property(catalogOmittingArb, fc.constantFrom(...BUILT_IN_BROKERED_NAMESPACES), operationArb, paddingArb, paddingArb, ({ raw }, builtIn, op, before, after) => {
        const catalog = parsed(raw);
        for (const variant of [`${before}${builtIn.toUpperCase()}${after}:${op}`, `${before} ${builtIn}${after}:${op}`]) {
          expect(classifyCapability(catalog, variant)).toEqual({ kind: "unknown", capability: variant });
        }
      }),
    );
  });
});
