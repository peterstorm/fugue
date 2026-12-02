/**
 * Capability catalog (AD-2, INV-2 owner): example tests.
 *
 * Decides the catalog's parse faults (each names the capability, every fault
 * reported, not the first), the boot entry point's capability-catalog-invalid
 * error, the code catalog's explicit `app` migration (AS-009), the brokered
 * namespace rule and the classification of raw requirement strings.
 *
 * FR-005's compile face is the `@ts-expect-error` pins below: this file is in
 * the host typecheck, so a CAPABILITY_CATALOG-shaped definition without an
 * authority mode, or with a mode outside `app | delegated`, fails the build.
 */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { err, nodeId, ok, type Capability, type CapabilityHandle, type Result } from "@fuguejs/framework";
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
  parseCapabilityName,
  resourceOf,
  uncataloguedAssignmentsOf,
  type CapabilityDefinitionInput,
  type CapabilityName,
  type CapabilityNameMalformed,
  type AssignedScopes,
  type CatalogFault,
  type ScopeAssignment,
} from "../capability-catalog.js";
import type { AgentClientId } from "../auth.js";
import { dependencyOrderOf } from "../capability-manager.js";
import { formatHostError, httpStatusFor, type HostError } from "../host-error.js";
import type { CapabilityCatalog } from "../run-authority-contract.js";

const parsed = (raw: unknown): CapabilityCatalog => {
  const result = parseCapabilityCatalog(raw);
  if (!result.ok) throw new Error(`expected a valid catalog, got ${JSON.stringify(result.error)}`);
  return result.value;
};

/** A string of code points: keeps invisible characters visible in this source. */
const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

const faultsOf = (raw: unknown): readonly CatalogFault[] => {
  const result = parseCapabilityCatalog(raw);
  if (result.ok) throw new Error("expected the catalog to be refused");
  return result.error;
};

// ── FR-005 compile face ──────────────────────────────────────────────────────

const definitionTypePins = (): void => {
  const missingAuthority = {
    // @ts-expect-error — FR-005: a capability without an authority mode does not compile.
    "msgraph:files.read": { resource: "graph" },
  } as const satisfies Record<string, CapabilityDefinitionInput>;
  const unknownAuthority = {
    // @ts-expect-error — FR-005: the mode is `app` or `delegated`, nothing else.
    "msgraph:files.read": { authority: "user", resource: "graph" },
  } as const satisfies Record<string, CapabilityDefinitionInput>;
  const missingResource = {
    // @ts-expect-error — the resource is required beside the mode.
    "msgraph:files.read": { authority: "app" },
  } as const satisfies Record<string, CapabilityDefinitionInput>;
  void [missingAuthority, unknownAuthority, missingResource];
};
void definitionTypePins;

// ── The code catalog ─────────────────────────────────────────────────────────

describe("CAPABILITY_CATALOG (AS-009 migration)", () => {
  it("AS-009: every existing capability declares app explicitly", () => {
    expect(CAPABILITY_CATALOG).toEqual({
      "msgraph:mail.send": { authority: "app", resource: "graph" },
      "msgraph:sites.read": { authority: "app", resource: "graph" },
      "dynamics:read": { authority: "app", resource: "dynamics" },
    });
  });

  it("parses ok: the code catalog is a valid catalog", () => {
    const result = parseCapabilityCatalog(CAPABILITY_CATALOG);
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.size).toBe(Object.keys(CAPABILITY_CATALOG).length);
  });

  it("passes the same parser a data catalog passes, every scope reading app", () => {
    const catalog = parsed(CAPABILITY_CATALOG);
    expect([...catalog.keys()]).toEqual(["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"]);
    expect([...catalog.values()].map(authorityOf)).toEqual(["app", "app", "app"]);
    expect([...catalog.values()].map(resourceOf)).toEqual(["graph", "graph", "dynamics"]);
  });
});

// ── parseCapabilityCatalog ───────────────────────────────────────────────────

describe("parseCapabilityCatalog", () => {
  it("mints one scope per key carrying that key and that entry's mode and resource", () => {
    const catalog = parsed({
      "msgraph:calendar.read": { authority: "delegated", resource: "graph" },
      "crm:accounts.read": { authority: "app", resource: "dynamics" },
    });
    const calendar = catalog.get("msgraph:calendar.read");
    const accounts = catalog.get("crm:accounts.read");
    expect(calendar?.name).toBe("msgraph:calendar.read");
    expect(calendar && authorityOf(calendar)).toBe("delegated");
    expect(calendar && resourceOf(calendar)).toBe("graph");
    expect(accounts?.name).toBe("crm:accounts.read");
    expect(accounts && authorityOf(accounts)).toBe("app");
    expect(accounts && resourceOf(accounts)).toBe("dynamics");
  });

  it("accepts an empty catalog", () => {
    expect(parsed({}).size).toBe(0);
  });

  it("ignores fields beside authority and resource", () => {
    const scope = parsed({ "msgraph:x": { authority: "delegated", resource: "graph", note: "n" } }).get("msgraph:x");
    expect(scope && authorityOf(scope)).toBe("delegated");
  });

  it("AS-009: refuses an entry without an authority mode, naming the capability", () => {
    expect(faultsOf({ "msgraph:files.read": { resource: "graph" } })).toEqual([
      { kind: "authority-missing", capability: "msgraph:files.read" },
    ]);
    expect(faultsOf({ "msgraph:files.read": { authority: undefined, resource: "graph" } })).toEqual([
      { kind: "authority-missing", capability: "msgraph:files.read" },
    ]);
  });

  it("AS-009: refuses a mode outside app | delegated (no default, no fallback)", () => {
    for (const authority of ["user", "App", "", null, 1, true, {}]) {
      expect(faultsOf({ "msgraph:files.read": { authority, resource: "graph" } })).toEqual([
        { kind: "authority-unknown", capability: "msgraph:files.read" },
      ]);
    }
  });

  it("refuses a missing or unknown resource, naming the capability", () => {
    expect(faultsOf({ "msgraph:a": { authority: "app" } })).toEqual([{ kind: "resource-missing", capability: "msgraph:a" }]);
    expect(faultsOf({ "msgraph:a": { authority: "app", resource: "sharepoint" } })).toEqual([
      { kind: "resource-unknown", capability: "msgraph:a" },
    ]);
  });

  it("refuses a key that is not <namespace>:<operation>", () => {
    for (const key of ["mail.send", ":mail.send", "msgraph:", "MsGraph:mail.send", "msgraph:mail:send", "msgraph: mail", "__proto__"]) {
      expect(faultsOf({ [key]: { authority: "app", resource: "graph" } })).toEqual([{ kind: "scope-malformed", capability: key }]);
    }
  });

  it("accepts the operation spellings in use (dots, dashes, camelCase, digits)", () => {
    const keys = ["msgraph:mail.send", "freshness:recordWrite", "crm:accounts-v2.read", "a1-b:x_y"];
    expect([...parsed(Object.fromEntries(keys.map((k) => [k, { authority: "app", resource: "graph" }]))).keys()]).toEqual(keys);
  });

  it("refuses a non-object entry with both of its missing fields", () => {
    for (const entry of ["app", null, 3, ["app", "graph"]]) {
      expect(faultsOf({ "msgraph:a": entry })).toEqual([
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "resource-missing", capability: "msgraph:a" },
      ]);
    }
  });

  it("reports every fault of every entry, in entry order, not the first", () => {
    expect(
      faultsOf({
        "msgraph:ok": { authority: "app", resource: "graph" },
        bad: { authority: "root", resource: "files" },
        "dynamics:read": {},
      }),
    ).toEqual([
      { kind: "scope-malformed", capability: "bad" },
      { kind: "authority-unknown", capability: "bad" },
      { kind: "resource-unknown", capability: "bad" },
      { kind: "authority-missing", capability: "dynamics:read" },
      { kind: "resource-missing", capability: "dynamics:read" },
    ]);
  });

  it("refuses a source that is not a record", () => {
    for (const raw of [undefined, null, "msgraph:a", 7, [], [["msgraph:a", { authority: "app", resource: "graph" }]]]) {
      expect(faultsOf(raw)).toEqual([{ kind: "catalog-not-a-record" }]);
    }
  });

  it("refuses an object source that is not a plain object (a Map, a Date, a class instance, a foreign prototype)", () => {
    class Catalogue {
      readonly "msgraph:a" = { authority: "app", resource: "graph" };
    }
    for (const raw of [
      new Map([["msgraph:a", { authority: "app", resource: "graph" }]]),
      new Map(),
      new Date(0),
      new Catalogue(),
      Object.create({ "msgraph:a": { authority: "app", resource: "graph" } }),
    ]) {
      expect(faultsOf(raw)).toEqual([{ kind: "catalog-not-a-record" }]);
    }
  });

  it("accepts a null-prototype source", () => {
    const raw: Record<string, unknown> = Object.create(null);
    raw["msgraph:a"] = { authority: "delegated", resource: "graph" };
    const scope = parsed(raw).get("msgraph:a");
    expect(scope && authorityOf(scope)).toBe("delegated");
  });

  it("refuses an entry that is an object but not a plain one, with both of its missing fields", () => {
    class Entry {
      readonly authority = "app";
      readonly resource = "graph";
    }
    for (const entry of [new Map([["authority", "app"], ["resource", "graph"]]), new Date(0), new Entry()]) {
      expect(faultsOf({ "msgraph:a": entry })).toEqual([
        { kind: "authority-missing", capability: "msgraph:a" },
        { kind: "resource-missing", capability: "msgraph:a" },
      ]);
    }
  });
});

// ── parseCapabilityName: the key grammar's one owner ─────────────────────────

/** Characters around every edge of the grammar: both cases, digits, each separator, whitespace and an invisible one. */
const NAME_ALPHABET = ["a", "z", "Q", "0", "9", ":", ".", "_", "-", " ", cp(0x200b), "é"];
const nameLike = fc.oneof(fc.string({ unit: fc.constantFrom(...NAME_ALPHABET), maxLength: 12 }), fc.string());

describe("parseCapabilityName", () => {
  it("returns a well-formed name unchanged", () => {
    for (const raw of ["msgraph:mail.send", "freshness:recordWrite", "crm:accounts-v2.read", "a1-b:x_y", "a:0", "dynamics:Read"]) {
      const name: Result<string, CapabilityNameMalformed> = parseCapabilityName(raw);
      expect(name).toEqual(ok(raw));
    }
  });

  it("refuses a name outside <namespace>:<operation>, naming it", () => {
    for (const raw of [
      "",
      "mail.send",
      ":mail.send",
      "msgraph:",
      "MsGraph:mail.send",
      "1msgraph:mail.send",
      "-ms:a",
      "ms_graph:a",
      "msgraph:mail:send",
      "msgraph: mail",
      " msgraph:mail",
      "msgraph:mail ",
      "msgraph:.send",
      "msgraph:_send",
      "msgraph:-send",
      "msgraph:mail/send",
      `msgraph:mail${cp(0x200b)}send`,
      "__proto__",
    ]) {
      expect(parseCapabilityName(raw)).toEqual(err({ kind: "capability-name-malformed", raw }));
    }
  });

  it("the catalog refuses a key scope-malformed exactly when parseCapabilityName refuses it", () => {
    fc.assert(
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
  const AGENT_A = "agent-a" as AgentClientId;
  const POOL = ["msgraph:mail.send", "msgraph:sites.read", "msgraph:calendar.read", "crm:contacts.read", "dynamics:accounts.read"] as const;
  const catalogOf = (names: readonly string[]): CapabilityCatalog =>
    parsed(Object.fromEntries(names.map((name) => [name, { authority: "app", resource: "graph" }])));

  /** AGENT_CLIENT_SCOPES as the host config hands it over: every key an agent client id, every name through parseCapabilityName. */
  const assignedOf = (raw: Readonly<Record<string, readonly string[]>>): AssignedScopes =>
    Object.fromEntries(
      Object.entries(raw).map(([agent, names]) => [
        agent as AgentClientId,
        names.map((name) => {
          const scope = parseCapabilityName(name);
          if (!scope.ok) throw new Error(`fixture scope malformed: ${name}`);
          return scope.value;
        }),
      ]),
    );

  it("takes and names only parsed capability names: a raw string is no assignment", () => {
    const named: readonly ScopeAssignment[] = uncataloguedAssignmentsOf(assignedOf({ "agent-a": ["crm:contacts.read"] }), catalogOf([]));
    const scopes: readonly CapabilityName[] = named.map(({ scope }) => scope);
    expect<unknown>(named).toEqual([{ agent: "agent-a", scope: "crm:contacts.read" }]);
    expect(scopes).toEqual(assignedOf({ "agent-a": ["crm:contacts.read"] })[AGENT_A]!);
    // @ts-expect-error — an unparsed scope name is not an assignment.
    uncataloguedAssignmentsOf({ [AGENT_A]: ["crm:contacts.read"] }, catalogOf([]));
  });

  it("takes and names only agent client ids: a plain string keys no assignment", () => {
    const names = assignedOf({ "agent-a": ["crm:contacts.read"] })[AGENT_A]!;
    const named: readonly ScopeAssignment[] = uncataloguedAssignmentsOf({ [AGENT_A]: names }, catalogOf([]));
    const agents: readonly AgentClientId[] = named.map(({ agent }) => agent);
    expect(agents).toEqual([AGENT_A]);
    // @ts-expect-error — a key that is not an AgentClientId (a DAG id, say) is no agent.
    uncataloguedAssignmentsOf({ "lead-desk": names }, catalogOf([]));
  });

  it("names each (agent, scope) the catalog lacks, in assignment order", () => {
    const assigned = assignedOf({
      "agent-b": ["msgraph:calendar.read", "msgraph:mail.send", "crm:contacts.read"],
      "agent-a": [],
      "agent-c": ["dynamics:accounts.read"],
    });
    expect<unknown>(uncataloguedAssignmentsOf(assigned, catalogOf(["msgraph:mail.send"]))).toEqual([
      { agent: "agent-b", scope: "msgraph:calendar.read" },
      { agent: "agent-b", scope: "crm:contacts.read" },
      { agent: "agent-c", scope: "dynamics:accounts.read" },
    ]);
    expect(uncataloguedAssignmentsOf({}, catalogOf([]))).toEqual([]);
  });

  it("is exactly the assigned (agent, scope) pairs the catalog lacks, in assignment order", () => {
    fc.assert(
      fc.property(
        fc.subarray([...POOL]),
        fc.dictionary(fc.constantFrom("agent-a", "agent-b", "agent-c"), fc.subarray([...POOL])),
        (catalogued, raw) => {
          const expected = Object.entries(raw).flatMap(([agent, scopes]) =>
            scopes.filter((scope) => !catalogued.includes(scope)).map((scope) => ({ agent, scope })),
          );
          const assigned = assignedOf(raw);
          expect<unknown>(uncataloguedAssignmentsOf(assigned, catalogOf(catalogued))).toEqual(expected);
          // A catalog defining every assigned scope leaves nothing to name.
          expect(uncataloguedAssignmentsOf(assigned, catalogOf([...POOL]))).toEqual([]);
        },
      ),
    );
  });
});

// ── Immutability of a parsed catalog ─────────────────────────────────────────

describe("a parsed catalog is immutable", () => {
  const source = (): Record<string, { authority: string; resource: string }> => ({
    "msgraph:a": { authority: "delegated", resource: "graph" },
    "crm:b": { authority: "app", resource: "dynamics" },
  });

  it("set, delete and clear throw and leave every scope and its mode in place", () => {
    const catalog = parsed(source());
    const scope = catalog.get("msgraph:a")!;
    const writable = catalog as unknown as Map<string, unknown>;
    expect(() => writable.set("msgraph:a", { name: "msgraph:a", definition: { authority: "app", resource: "graph" } })).toThrow(TypeError);
    expect(() => writable.set("msgraph:c", scope)).toThrow(TypeError);
    expect(() => writable.delete("msgraph:a")).toThrow(TypeError);
    expect(() => writable.clear()).toThrow(TypeError);
    expect([...catalog.keys()]).toEqual(["msgraph:a", "crm:b"]);
    expect(catalog.get("msgraph:a")).toBe(scope);
    expect(authorityOf(scope)).toBe("delegated");
    expect(catalog.get("crm:b") && authorityOf(catalog.get("crm:b")!)).toBe("app");
  });

  it("no property can be added to or replaced on the catalog", () => {
    const catalog = parsed(source());
    expect(Reflect.set(catalog, "get", () => undefined)).toBe(false);
    expect(Reflect.set(catalog, "set", () => catalog)).toBe(false);
    expect(Reflect.set(catalog, "extra", 1)).toBe(false);
    expect(authorityOf(catalog.get("msgraph:a")!)).toBe("delegated");
  });

  it("a scope and its definition are frozen: neither its name nor its mode can be rewritten", () => {
    const scope = parsed(source()).get("msgraph:a")!;
    expect(Reflect.set(scope.definition, "authority", "app")).toBe(false);
    expect(Reflect.set(scope.definition, "resource", "dynamics")).toBe(false);
    expect(Reflect.set(scope, "definition", { authority: "app", resource: "graph" })).toBe(false);
    expect(Reflect.set(scope, "name", "msgraph:b")).toBe(false);
    expect(authorityOf(scope)).toBe("delegated");
    expect(resourceOf(scope)).toBe("graph");
    expect(scope.name).toBe("msgraph:a");
  });

  it("changing the source after the parse changes nothing in the catalog", () => {
    const raw = source();
    const catalog = parsed(raw);
    raw["msgraph:a"]!.authority = "app";
    delete raw["crm:b"];
    expect(authorityOf(catalog.get("msgraph:a")!)).toBe("delegated");
    expect([...catalog.keys()]).toEqual(["msgraph:a", "crm:b"]);
  });

  it("two parses of one source are equal catalogs", () => {
    expect(parsed(source())).toEqual(parsed(source()));
    expect(parsed(source())).not.toEqual(parsed({ "msgraph:a": { authority: "app", resource: "graph" } }));
  });
});

// ── loadCapabilityCatalog (the boot entry) ───────────────────────────────────

describe("loadCapabilityCatalog", () => {
  it("returns the parsed catalog for a valid source", () => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG);
    expect(loaded.ok && [...loaded.value.keys()]).toEqual(Object.keys(CAPABILITY_CATALOG));
  });

  it("AS-009: maps every parse fault to capability-catalog-invalid, naming each capability", () => {
    expect(
      loadCapabilityCatalog({
        "msgraph:files.read": { resource: "graph" },
        "msgraph:files.write": { authority: "owner", resource: "graph" },
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: "capability-catalog-invalid",
        faults: [
          { kind: "authority-missing", capability: "msgraph:files.read" },
          { kind: "authority-unknown", capability: "msgraph:files.write" },
        ],
      },
    });
  });

  it("AS-009: the refusal is the HostError the host returns, rendered naming every capability and never a value", () => {
    const loaded = loadCapabilityCatalog({
      "msgraph:files.read": { resource: "graph" },
      "msgraph:files.write": { authority: "owner", resource: "graph" },
    });
    if (loaded.ok) throw new Error("expected the catalog to be refused");
    // Compile face of the boot entry: its Err is a HostError createHost returns as is.
    const refusal: HostError = loaded.error;
    expect(httpStatusFor(refusal)).toBe(500);
    const line = formatHostError(refusal);
    expect(line).toContain("'msgraph:files.read'");
    expect(line).toContain("'msgraph:files.write'");
    expect(line).not.toContain("owner");
  });
});

// ── The brokered-namespace rule ──────────────────────────────────────────────

describe("brokeredNamespacesOf / inBrokeredNamespace", () => {
  it("is the built-in providers whatever the catalog holds", () => {
    expect(BUILT_IN_BROKERED_NAMESPACES).toEqual(["msgraph", "dynamics"]);
    expect([...brokeredNamespacesOf(parsed({}))].sort()).toEqual(["dynamics", "msgraph"]);
  });

  it("adds every catalog key's prefix", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    expect([...namespaces].sort()).toEqual(["crm", "dynamics", "msgraph"]);
  });

  it("matches a name exactly when its prefix before the colon is a namespace", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    expect(inBrokeredNamespace(namespaces, "msgraph:anything")).toBe(true);
    expect(inBrokeredNamespace(namespaces, "msgraph:")).toBe(true);
    expect(inBrokeredNamespace(namespaces, "dynamics:write")).toBe(true);
    expect(inBrokeredNamespace(namespaces, "crm:write")).toBe(true);
    expect(inBrokeredNamespace(namespaces, "msgraph")).toBe(false);
    expect(inBrokeredNamespace(namespaces, "msgraphx:mail.send")).toBe(false);
    expect(inBrokeredNamespace(namespaces, "http")).toBe(false);
    expect(inBrokeredNamespace(namespaces, "mycorp:widget")).toBe(false);
  });

  it("reads a raw name against the catalog grammar: a case or whitespace variant of a brokered namespace is in it", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    for (const variant of [
      "MSGRAPH:mail.send",
      "MsGraph:mail.send",
      " msgraph:x",
      "msgraph :x",
      "\t msgraph \n:x",
      "ms graph:x",
      " Dynamics:read",
      "CRM:write",
      "ＭＳＧＲＡＰＨ:mail.send",
      "msgraph：mail.send",
      "　dynamics:read",
    ]) {
      expect([variant, inBrokeredNamespace(namespaces, variant)]).toEqual([variant, true]);
    }
  });

  it("an invisible format, control or default-ignorable character does not take a name out of a brokered namespace", () => {
    const namespaces = brokeredNamespacesOf(parsed({ "crm:read": { authority: "app", resource: "dynamics" } }));
    for (const variant of [
      `msgraph${cp(0x200b)}:mail.send`, // zero-width space (Cf)
      `ms${cp(0xad)}graph:mail.send`, // soft hyphen (Cf)
      `msg${cp(0x200d)}raph:x`, // zero-width joiner (Cf)
      `${cp(0x200c)}msgraph:x`, // zero-width non-joiner (Cf)
      `msgraph${cp(0x2060)}:x`, // word joiner (Cf)
      `dyn${cp(0x200e)}amics:read`, // left-to-right mark (Cf)
      `msgraph${cp(0x202e)}:x`, // right-to-left override (Cf)
      `msgraph${cp(0xe0041)}:x`, // tag letter (Cf, astral)
      `msgraph${cp(0x600)}:x`, // Arabic number sign (Cf, not default-ignorable)
      `ms${cp(0x34f)}graph:x`, // combining grapheme joiner (Mn, default-ignorable)
      `msgraph${cp(0xfe0f)}:x`, // variation selector (Mn, default-ignorable)
      `msgraph${cp(0x3164)}:x`, // Hangul filler (Lo, default-ignorable)
      `msgraph${cp(0x0)}:x`, // NUL (Cc)
      `msgraph${cp(0x85)}:x`, // next line (Cc, outside \s)
      `MS${cp(0x200b)}GRAPH :x`, // with a case and a whitespace variant
      `crm${cp(0xad)}:write`,
    ]) {
      expect([variant, inBrokeredNamespace(namespaces, variant)]).toEqual([variant, true]);
    }
  });

  it("a name with no colon claims no namespace, whatever its spelling", () => {
    const namespaces = brokeredNamespacesOf(parsed({}));
    for (const name of ["msgraph", "MSGRAPH", " msgraph ", "msgraphs", "dynamics1", ""]) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, false]);
    }
  });

  it("a variant of a namespace that is not brokered stays outside", () => {
    const namespaces = brokeredNamespacesOf(parsed({}));
    for (const name of ["MyCorp:Widget", " HTTP:get", "MSGRAPHX:y", "ms-graph:x", ":x", `my${cp(0x200b)}corp:widget`, `${cp(0x200b)}:x`, `ms${cp(0xad)}-graph:x`]) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, false]);
    }
  });
});

// ── Classification ───────────────────────────────────────────────────────────

describe("classifyCapability", () => {
  const catalog = parsed({
    "msgraph:mail.send": { authority: "app", resource: "graph" },
    "crm:read": { authority: "delegated", resource: "dynamics" },
  });

  it("classifies a catalog key brokered, carrying its scope", () => {
    const mail = classifyCapability(catalog, "msgraph:mail.send");
    expect(mail).toEqual({ kind: "brokered", scope: catalog.get("msgraph:mail.send")! });
  });

  it("classifies a brokered-namespace name without a key unknown", () => {
    expect(classifyCapability(catalog, "msgraph:files.write")).toEqual({ kind: "unknown", capability: "msgraph:files.write" });
    expect(classifyCapability(catalog, "dynamics:read")).toEqual({ kind: "unknown", capability: "dynamics:read" });
    expect(classifyCapability(catalog, "crm:write")).toEqual({ kind: "unknown", capability: "crm:write" });
  });

  it("classifies a case or whitespace variant of a brokered namespace unknown, never not-brokered", () => {
    for (const variant of ["MSGRAPH:mail.send", " msgraph:mail.send", "msgraph :mail.send", "Msgraph:x", " CRM:read", "DYNAMICS:read"]) {
      expect(classifyCapability(catalog, variant)).toEqual({ kind: "unknown", capability: variant });
    }
  });

  it("classifies an invisible-character variant of a brokered namespace unknown, never not-brokered", () => {
    for (const variant of [
      `msgraph${cp(0x200b)}:mail.send`,
      `ms${cp(0xad)}graph:mail.send`,
      `${cp(0x2060)}dynamics:read`,
      `crm${cp(0xe0020)}:read`,
      `MSGRAPH${cp(0xfeff, 0x200d)}:mail.send`,
    ]) {
      expect(classifyCapability(catalog, variant)).toEqual({ kind: "unknown", capability: variant });
    }
  });

  it("classifies any other name not-brokered", () => {
    for (const name of ["http", "llm", "mycorp:widget", "MyCorp:Widget", "msgraph", "MSGRAPH", "postgres:orders"]) {
      expect(classifyCapability(catalog, name)).toEqual({ kind: "not-brokered" });
    }
  });

  it("a catalog omitting every msgraph: key still classifies msgraph:x unknown, never not-brokered", () => {
    const crmOnly = parsed({ "crm:read": { authority: "app", resource: "dynamics" } });
    expect(classifyCapability(crmOnly, "msgraph:mail.send")).toEqual({ kind: "unknown", capability: "msgraph:mail.send" });
    expect(classifyCapability(parsed({}), "dynamics:read")).toEqual({ kind: "unknown", capability: "dynamics:read" });
  });
});

describe("classifyCapabilities", () => {
  const catalog = parsed({
    "msgraph:mail.send": { authority: "app", resource: "graph" },
    "msgraph:calendar.read": { authority: "delegated", resource: "graph" },
  });
  const a = nodeId("a");
  const b = nodeId("b");

  it("returns the brokered requirements in order, dropping not-brokered ones", () => {
    const result = classifyCapabilities(catalog, [
      { nodeId: a, capability: "http" },
      { nodeId: a, capability: "msgraph:calendar.read" },
      { nodeId: b, capability: "msgraph:mail.send" },
    ]);
    expect(result).toEqual({
      ok: true,
      value: [
        { nodeId: a, scope: catalog.get("msgraph:calendar.read")! },
        { nodeId: b, scope: catalog.get("msgraph:mail.send")! },
      ],
    });
  });

  it("refuses with every unknown requirement as the inventory gave it", () => {
    const result = classifyCapabilities(catalog, [
      { nodeId: a, capability: "msgraph:files.write" },
      { nodeId: a, capability: "msgraph:mail.send" },
      { nodeId: b, capability: "dynamics:read" },
      { nodeId: b, capability: "http" },
    ]);
    expect(result).toEqual({
      ok: false,
      error: [
        { nodeId: a, capability: "msgraph:files.write" },
        { nodeId: b, capability: "dynamics:read" },
      ],
    });
  });

  it("refuses a case or whitespace variant of a key, never dropping it as not-brokered", () => {
    const result = classifyCapabilities(catalog, [
      { nodeId: a, capability: "msgraph:mail.send" },
      { nodeId: a, capability: "MSGRAPH:mail.send" },
      { nodeId: b, capability: " msgraph:calendar.read" },
      { nodeId: b, capability: `msgraph${cp(0x200b)}:mail.send` },
      { nodeId: b, capability: `ms${cp(0xad)}graph:calendar.read` },
    ]);
    expect(result).toEqual({
      ok: false,
      error: [
        { nodeId: a, capability: "MSGRAPH:mail.send" },
        { nodeId: b, capability: " msgraph:calendar.read" },
        { nodeId: b, capability: `msgraph${cp(0x200b)}:mail.send` },
        { nodeId: b, capability: `ms${cp(0xad)}graph:calendar.read` },
      ],
    });
  });

  it("accepts no requirements", () => {
    expect(classifyCapabilities(catalog, [])).toEqual({ ok: true, value: [] });
  });
});

describe("admittedCapabilityOf", () => {
  it("carries the scope's name and resource, never its mode", () => {
    const catalog = parsed({ "crm:read": { authority: "delegated", resource: "dynamics" } });
    const admitted = admittedCapabilityOf(catalog.get("crm:read")!);
    expect(Object.entries(admitted)).toEqual([
      ["name", "crm:read"],
      ["resource", "dynamics"],
    ]);
  });
});

// ── Boot connect order (capability-manager) ──────────────────────────────────
// The catalog names what a run may hold; the boot handles behind those names
// connect in dependency order. `dependencyOrderOf` is that order's pure core,
// over handles already indexed by name (duplicates and null clients refused).

// The order reads only `name` and `dependsOn`; the client is an opaque placeholder.
const bootHandle = (name: Capability, dependsOn: readonly Capability[] = []): CapabilityHandle =>
  ({ name, client: Object.freeze({}), ...(dependsOn.length === 0 ? {} : { dependsOn }) }) as unknown as CapabilityHandle;

const indexOf = (...handles: readonly CapabilityHandle[]): ReadonlyMap<Capability, CapabilityHandle> =>
  new Map(handles.map((h) => [h.name, h]));

describe("capability-manager dependencyOrderOf", () => {
  it("orders every dependency before its dependents, keeping index order otherwise", () => {
    const result = dependencyOrderOf(
      indexOf(bootHandle("cache", ["http", "clock"]), bootHandle("budget"), bootHandle("clock", ["http"]), bootHandle("http")),
    );
    expect(result.ok && result.value.map((h) => h.name)).toEqual(["http", "clock", "cache", "budget"]);
  });

  it("refuses a dependency cycle, naming the capability that closes it", () => {
    const result = dependencyOrderOf(indexOf(bootHandle("llm", ["cache"]), bootHandle("cache", ["clock"]), bootHandle("clock", ["llm"])));
    expect(result).toEqual(
      err({
        kind: "internal-invariant-violated",
        message: "Capability dependency cycle detected involving 'llm'",
        context: { capability: "llm" },
      }),
    );
  });

  it("refuses a dependsOn naming no indexed handle", () => {
    const result = dependencyOrderOf(indexOf(bootHandle("cache", ["http"])));
    expect(result).toEqual(
      err({
        kind: "internal-invariant-violated",
        message: "Capability 'cache' depends on 'http', but no 'http' handle is registered",
        context: { capability: "cache", missingDependency: "http" },
      }),
    );
  });

  it("orders an empty index as no handles", () => {
    expect(dependencyOrderOf(indexOf())).toEqual(ok([]));
  });
});
