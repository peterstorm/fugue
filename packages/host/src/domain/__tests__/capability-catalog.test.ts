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
import { err, nodeId, ok, type Result } from "@fuguejs/framework";
import {
  BUILT_IN_BROKERED_NAMESPACES,
  CAPABILITY_CATALOG,
  DELEGABLE_PERMISSIONS,
  admittedCapabilityOf,
  authorityOf,
  brokeredNamespacesOf,
  classifyCapabilities,
  classifyCapability,
  delegableOf,
  delegatedOverridesOf,
  grantOf,
  inBrokeredNamespace,
  loadCapabilityCatalog,
  overrideAuthority,
  parseCapabilityCatalog,
  parseCapabilityName,
  resourceOf,
  uncataloguedAssignmentsOf,
  type CapabilityDefinitionInput,
  type CapabilityName,
  type CapabilityNameMalformed,
  type CatalogFault,
  type ScopeAssignment,
} from "../capability-catalog.js";
import type { AgentClientId } from "../auth.js";
import { agentClientIdOf, parsedCatalog, unwrap } from "./fixtures.js";
import { assignedScopesOf as assignedOf } from "./fixtures/capabilities.js";
import { formatHostError, httpStatusFor, type HostError } from "../host-error.js";
import type { CapabilityCatalog } from "../run-authority-contract.js";

/** A string of code points: keeps invisible characters visible in this source. */
const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

/**
 * Names in a brokered namespace (msgraph, dynamics, crm) spelt with an
 * invisible format (Cf), control (Cc) or default-ignorable character, none
 * of them a catalog key: each stays in its namespace, so it classifies
 * unknown. One list for the inBrokeredNamespace and classifyCapability
 * examples; the property suite states the rule over generated names.
 */
const INVISIBLE_VARIANTS: readonly (readonly [string, string])[] = [
  ["zero-width space, Cf", `msgraph${cp(0x200b)}:mail.send`],
  ["soft hyphen, Cf", `ms${cp(0xad)}graph:mail.send`],
  ["zero-width joiner, Cf", `msg${cp(0x200d)}raph:x`],
  ["zero-width non-joiner, Cf", `${cp(0x200c)}msgraph:x`],
  ["word joiner, Cf", `msgraph${cp(0x2060)}:x`],
  ["leading word joiner, Cf", `${cp(0x2060)}dynamics:read`],
  ["left-to-right mark, Cf", `dyn${cp(0x200e)}amics:read`],
  ["right-to-left override, Cf", `msgraph${cp(0x202e)}:x`],
  ["tag letter, Cf, astral", `msgraph${cp(0xe0041)}:x`],
  ["tag space, Cf, astral", `crm${cp(0xe0020)}:read`],
  ["Arabic number sign, Cf, not default-ignorable", `msgraph${cp(0x600)}:x`],
  ["combining grapheme joiner, Mn, default-ignorable", `ms${cp(0x34f)}graph:x`],
  ["variation selector, Mn, default-ignorable", `msgraph${cp(0xfe0f)}:x`],
  ["Hangul filler, Lo, default-ignorable", `msgraph${cp(0x3164)}:x`],
  ["NUL, Cc", `msgraph${cp(0x0)}:x`],
  ["next line, Cc, outside \\s", `msgraph${cp(0x85)}:x`],
  ["zero-width space with a case and a whitespace variant", `MS${cp(0x200b)}GRAPH :x`],
  ["byte-order mark and zero-width joiner with a case variant", `MSGRAPH${cp(0xfeff, 0x200d)}:mail.send`],
  ["soft hyphen in a catalog-introduced namespace", `crm${cp(0xad)}:write`],
];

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
    const catalog = parsedCatalog(CAPABILITY_CATALOG);
    expect([...catalog.keys()]).toEqual(["msgraph:mail.send", "msgraph:sites.read", "dynamics:read"]);
    expect([...catalog.values()].map(authorityOf)).toEqual(["app", "app", "app"]);
    expect([...catalog.values()].map(resourceOf)).toEqual(["graph", "graph", "dynamics"]);
  });
});

// ── parseCapabilityCatalog ───────────────────────────────────────────────────

describe("parseCapabilityCatalog", () => {
  it("mints one scope per key carrying that key and that entry's mode and resource", () => {
    const catalog = parsedCatalog({
      "msgraph:calendar.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
      "crm:accounts.read": { authority: "app", resource: "dynamics" },
    });
    const calendar = catalog.get("msgraph:calendar.read");
    const accounts = catalog.get("crm:accounts.read");
    expect<string | undefined>(calendar?.name).toBe("msgraph:calendar.read");
    expect(calendar && authorityOf(calendar)).toBe("delegated");
    expect(calendar && resourceOf(calendar)).toBe("graph");
    expect<string | undefined>(accounts?.name).toBe("crm:accounts.read");
    expect(accounts && authorityOf(accounts)).toBe("app");
    expect(accounts && resourceOf(accounts)).toBe("dynamics");
  });

  it("accepts an empty catalog", () => {
    expect(parsedCatalog({}).size).toBe(0);
  });

  it("ignores fields beside authority and resource", () => {
    const scope = parsedCatalog({ "msgraph:x": { authority: "delegated", resource: "graph", permissions: ["User.Read"], note: "n" } }).get("msgraph:x");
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

  it("ADR-0106: a delegated entry names its permissions; an app entry names none", () => {
    expect(faultsOf({ "msgraph:a": { authority: "delegated", resource: "graph" } })).toEqual([{ kind: "permissions-missing", capability: "msgraph:a" }]);
    expect(faultsOf({ "msgraph:a": { authority: "delegated", resource: "graph", permissions: [] } })).toEqual([
      { kind: "permissions-missing", capability: "msgraph:a" },
    ]);
    for (const permissions of ["Mail.Send", [".default"], ["Mail Send"], ["openid"], ["OFFLINE_ACCESS"], ["Mail.Send", 7], [""]]) {
      expect(faultsOf({ "msgraph:a": { authority: "delegated", resource: "graph", permissions } })).toEqual([
        { kind: "permissions-malformed", capability: "msgraph:a" },
      ]);
    }
    expect(faultsOf({ "msgraph:a": { authority: "app", resource: "graph", permissions: ["Mail.Send"] } })).toEqual([
      { kind: "permissions-not-delegated", capability: "msgraph:a" },
    ]);
  });

  it("ADR-0106: a delegated entry's permissions are held sorted and without repeats, and grantOf reads them with the mode", () => {
    const scope = parsedCatalog({
      "msgraph:a": { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All", "Mail.Send", "Sites.Read.All"] },
    }).get("msgraph:a")!;
    expect<unknown>(grantOf(scope)).toEqual({ mode: "delegated", permissions: ["Mail.Send", "Sites.Read.All"] });
    expect(grantOf(parsedCatalog({ "msgraph:b": { authority: "app", resource: "graph" } }).get("msgraph:b")!)).toEqual({ mode: "app" });
  });

  it("refuses a key that is not <namespace>:<operation>", () => {
    for (const key of ["mail.send", ":mail.send", "msgraph:", "MsGraph:mail.send", "msgraph:mail:send", "msgraph: mail", "__proto__"]) {
      expect(faultsOf({ [key]: { authority: "app", resource: "graph" } })).toEqual([{ kind: "scope-malformed", capability: key }]);
    }
  });

  it("accepts the operation spellings in use (dots, dashes, camelCase, digits)", () => {
    const keys = ["msgraph:mail.send", "freshness:recordWrite", "crm:accounts-v2.read", "a1-b:x_y"];
    expect([...parsedCatalog(Object.fromEntries(keys.map((k) => [k, { authority: "app", resource: "graph" }]))).keys()]).toEqual(keys);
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
    raw["msgraph:a"] = { authority: "delegated", resource: "graph", permissions: ["User.Read"] };
    const scope = parsedCatalog(raw).get("msgraph:a");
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

// The catalog's key check agreeing with parseCapabilityName over every string
// is the property in capability-catalog.property.test.ts; these pin examples.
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
});

// ── uncataloguedAssignmentsOf: catalog membership of assigned scopes ─────────

// The rule over generated assignments is the property in
// capability-catalog.property.test.ts; these pin its types and examples.
describe("uncataloguedAssignmentsOf", () => {
  const AGENT_A = agentClientIdOf("agent-a");
  const catalogOf = (names: readonly string[]): CapabilityCatalog =>
    parsedCatalog(Object.fromEntries(names.map((name) => [name, { authority: "app", resource: "graph" }])));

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
});

// ── Immutability of a parsed catalog ─────────────────────────────────────────

// The rule (no set, delete, clear or property write on the catalog, a scope or
// a definition changes anything) is the property in capability-catalog.property.test.ts;
// these pin the edges it does not reach.
describe("a parsed catalog is immutable", () => {
  const source = (): Record<string, { authority: string; resource: string; permissions?: string[] }> => ({
    "msgraph:a": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
    "crm:b": { authority: "app", resource: "dynamics" },
  });

  it("changing the source after the parse changes nothing in the catalog", () => {
    const raw = source();
    const catalog = parsedCatalog(raw);
    raw["msgraph:a"]!.authority = "app";
    delete raw["crm:b"];
    expect(authorityOf(catalog.get("msgraph:a")!)).toBe("delegated");
    expect([...catalog.keys()]).toEqual(["msgraph:a", "crm:b"]);
  });

  it("two parses of one source are equal catalogs", () => {
    expect(parsedCatalog(source())).toEqual(parsedCatalog(source()));
    expect(parsedCatalog(source())).not.toEqual(parsedCatalog({ "msgraph:a": { authority: "app", resource: "graph" } }));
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

// ── CAPABILITY_AUTHORITY (ADR-0108) ──────────────────────────────────────────

describe("overrideAuthority: CAPABILITY_AUTHORITY over the catalog (ADR-0108)", () => {
  const code = parsedCatalog(CAPABILITY_CATALOG);
  const faultsOf = (source: Readonly<Record<string, unknown>>, catalog: CapabilityCatalog = code): readonly CatalogFault[] => {
    const overridden = overrideAuthority(catalog, source);
    if (overridden.ok) throw new Error("expected the overrides to be refused");
    return overridden.error;
  };
  const scopeIn = (catalog: CapabilityCatalog, name: string) => {
    const scope = catalog.get(name);
    if (scope === undefined) throw new Error(`no '${name}'`);
    return scope;
  };

  it("marks an app capability delegated with exactly the permissions it names, keeping the catalog's resource", () => {
    const overridden = unwrap(overrideAuthority(code, {
      "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.Read.All"] },
    }));
    const sites = scopeIn(overridden, "msgraph:sites.read");
    expect<unknown>(grantOf(sites)).toEqual({ mode: "delegated", permissions: ["Sites.Read.All"] });
    expect(resourceOf(sites)).toBe("graph");
  });

  it("leaves every capability it does not name as the catalog defines it, in the catalog's order", () => {
    const overridden = unwrap(overrideAuthority(code, {
      "dynamics:read": { authority: "delegated", permissions: ["user_impersonation"] },
    }));
    expect([...overridden.keys()]).toEqual([...code.keys()]);
    expect(overridden.get("msgraph:mail.send")).toEqual(code.get("msgraph:mail.send"));
    expect(overridden.get("msgraph:sites.read")).toEqual(code.get("msgraph:sites.read"));
  });

  it("replaces a delegated capability's grant whole: overridden to app it keeps no permissions", () => {
    const embedded = parsedCatalog({ "dynamics:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] } });
    const overridden = unwrap(overrideAuthority(embedded, { "dynamics:read": { authority: "app" } }));
    expect(grantOf(scopeIn(overridden, "dynamics:read"))).toEqual({ mode: "app" });
    expect(resourceOf(scopeIn(overridden, "dynamics:read"))).toBe("dynamics");
  });

  it("never inherits the catalog's permissions: a delegated override without its own is permissions-missing", () => {
    const embedded = parsedCatalog({ "dynamics:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] } });
    expect(faultsOf({ "dynamics:read": { authority: "delegated" } }, embedded)).toEqual([
      { kind: "permissions-missing", capability: "dynamics:read" },
    ]);
  });

  it("reads the mode and permissions with the catalog's grammar", () => {
    expect(faultsOf({
      "msgraph:mail.send": { authority: "app", permissions: ["Mail.Send"] },
      "msgraph:sites.read": { authority: "delegated", permissions: [".default"] },
      "dynamics:read": { authority: "owner" },
    })).toEqual([
      { kind: "permissions-not-delegated", capability: "msgraph:mail.send" },
      { kind: "permissions-malformed", capability: "msgraph:sites.read" },
      { kind: "authority-unknown", capability: "dynamics:read" },
    ]);
    expect(faultsOf({ "msgraph:mail.send": "delegated" })).toEqual([{ kind: "authority-missing", capability: "msgraph:mail.send" }]);
  });

  it("never adds a capability: a well-formed name the catalog lacks is override-uncatalogued", () => {
    expect(faultsOf({ "msgraph:files.read": { authority: "app" } })).toEqual([
      { kind: "override-uncatalogued", capability: "msgraph:files.read" },
    ]);
  });

  it("names a key outside the grammar scope-malformed, never also uncatalogued", () => {
    expect(faultsOf({ "MSGraph:mail.send": { authority: "app" } })).toEqual([
      { kind: "scope-malformed", capability: "MSGraph:mail.send" },
    ]);
  });

  it("never changes a resource: any field but authority and permissions is override-field-forbidden, beside the entry's other faults", () => {
    expect(faultsOf({
      "msgraph:mail.send": { authority: "app", resource: "dynamics" },
      "msgraph:sites.read": { authority: "delegated", permisions: ["Sites.Read.All"] },
      "msgraph:files.read": { resource: "graph" },
    })).toEqual([
      { kind: "override-field-forbidden", capability: "msgraph:mail.send" },
      { kind: "override-field-forbidden", capability: "msgraph:sites.read" },
      { kind: "permissions-missing", capability: "msgraph:sites.read" },
      { kind: "override-uncatalogued", capability: "msgraph:files.read" },
      { kind: "override-field-forbidden", capability: "msgraph:files.read" },
      { kind: "authority-missing", capability: "msgraph:files.read" },
    ]);
  });

  it("an empty override changes nothing", () => {
    expect(overrideAuthority(code, {})).toEqual(ok(code));
  });

  it("the overridden catalog is as read-only as a parsed one", () => {
    const overridden = unwrap(overrideAuthority(code, { "msgraph:mail.send": { authority: "delegated", permissions: ["Mail.Send"] } }));
    const writable = overridden as unknown as Map<string, unknown>;
    expect(() => writable.set("msgraph:mail.send", undefined)).toThrow(TypeError);
    expect(() => writable.delete("msgraph:mail.send")).toThrow(TypeError);
    expect(Object.isFrozen(overridden.get("msgraph:mail.send"))).toBe(true);
  });

  it("loadCapabilityCatalog applies the overrides, and refuses them as capability-catalog-invalid", () => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG, { "msgraph:mail.send": { authority: "delegated", permissions: ["Mail.Send"] } });
    expect(loaded.ok && authorityOf(scopeIn(loaded.value, "msgraph:mail.send"))).toBe("delegated");
    expect(loadCapabilityCatalog(CAPABILITY_CATALOG, { "msgraph:files.read": { authority: "app" } })).toEqual(
      err({ kind: "capability-catalog-invalid", faults: [{ kind: "override-uncatalogued", capability: "msgraph:files.read" }] }),
    );
  });

  it("loadCapabilityCatalog refuses an invalid source on its own faults, before reading any override", () => {
    expect(loadCapabilityCatalog({ "msgraph:files.read": { resource: "graph" } }, { "msgraph:mail.send": { authority: "app" } })).toEqual(
      err({ kind: "capability-catalog-invalid", faults: [{ kind: "authority-missing", capability: "msgraph:files.read" }] }),
    );
  });

  it("renders both override faults naming the key and the capability, never a value", () => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG, {
      "msgraph:files.read": { authority: "app" },
      "dynamics:read": { authority: "app", resource: "secret-resource-value" },
    });
    if (loaded.ok) throw new Error("expected the overrides to be refused");
    const line = formatHostError(loaded.error);
    expect(line).toContain("CAPABILITY_AUTHORITY names 'msgraph:files.read'");
    expect(line).toContain("CAPABILITY_AUTHORITY sets a field other than authority and permissions for 'dynamics:read'");
    expect(line).not.toContain("secret-resource-value");
  });

  it("delegatedOverridesOf names the capabilities the overrides mark delegated, in the order they name them", () => {
    const source = {
      "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.Read.All"] },
      "msgraph:mail.send": { authority: "app" },
      "dynamics:read": { authority: "delegated", permissions: ["user_impersonation"] },
    };
    const overridden = unwrap(overrideAuthority(code, source));
    expect<readonly string[]>(delegatedOverridesOf(source, overridden)).toEqual(["msgraph:sites.read", "dynamics:read"]);
    expect<readonly string[]>(delegatedOverridesOf(undefined, overridden)).toEqual([]);
  });

  it("delegatedOverridesOf never names a capability the catalog delegates without an override", () => {
    const embedded = parsedCatalog({ "dynamics:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] } });
    expect<readonly string[]>(delegatedOverridesOf({}, embedded)).toEqual([]);
  });
});

describe("delegable permissions (ADR-0109)", () => {
  it("names the standard and every permitted delegated permission of each built-in capability", () => {
    expect(DELEGABLE_PERMISSIONS).toEqual({
      "msgraph:mail.send": { standard: ["Mail.Send"], permitted: ["Mail.Send", "Mail.Send.Shared"] },
      "msgraph:sites.read": { standard: ["Sites.Read.All"], permitted: ["Sites.Read.All", "Sites.Selected"] },
      "dynamics:read": { standard: ["user_impersonation"], permitted: ["user_impersonation"] },
    });
    expect(delegableOf("msgraph:files.read")).toBeUndefined();
    expect(delegableOf("toString")).toBeUndefined();
  });

  it("a built-in capability delegated within its bound parses, as an entry and as an override", () => {
    const entry = parsedCatalog({ "msgraph:mail.send": { authority: "delegated", resource: "graph", permissions: ["Mail.Send.Shared", "Mail.Send"] } });
    expect<unknown>(grantOf(entry.get("msgraph:mail.send")!)).toEqual({ mode: "delegated", permissions: ["Mail.Send", "Mail.Send.Shared"] });
    const overridden = unwrap(overrideAuthority(parsedCatalog(CAPABILITY_CATALOG), { "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.Selected"] } }));
    expect<unknown>(grantOf(overridden.get("msgraph:sites.read")!)).toEqual({ mode: "delegated", permissions: ["Sites.Selected"] });
  });

  it("a permission the handle cannot use is refused permissions-beyond-capability, as an entry and as an override, beside the other faults", () => {
    expect(parseCapabilityCatalog({
      "msgraph:sites.read": { authority: "delegated", resource: "graph", permissions: ["Sites.Read.All", "Sites.ReadWrite.All"] },
      "msgraph:mail.send": { authority: "delegated", resource: "graph", permissions: ["Mail.ReadWrite"] },
      "msgraph:calendar.read": { authority: "delegated", resource: "graph", permissions: ["Calendars.Read"] },
    })).toEqual({
      ok: false,
      error: [
        { kind: "permissions-beyond-capability", capability: "msgraph:sites.read" },
        { kind: "permissions-beyond-capability", capability: "msgraph:mail.send" },
      ],
    });
    expect(overrideAuthority(parsedCatalog(CAPABILITY_CATALOG), {
      "dynamics:read": { authority: "delegated", permissions: ["user_impersonation", "Accounts.Read"] },
      "msgraph:files.read": { authority: "delegated", permissions: ["Files.Read"] },
    })).toEqual({
      ok: false,
      error: [
        { kind: "permissions-beyond-capability", capability: "dynamics:read" },
        { kind: "override-uncatalogued", capability: "msgraph:files.read" },
      ],
    });
  });

  it("the bound is spelled as Entra spells each permission: another case is outside it", () => {
    expect(parseCapabilityCatalog({ "msgraph:mail.send": { authority: "delegated", resource: "graph", permissions: ["mail.send"] } })).toEqual({
      ok: false,
      error: [{ kind: "permissions-beyond-capability", capability: "msgraph:mail.send" }],
    });
  });

  it("the boot refusal names the permissions the capability may be delegated with", () => {
    const loaded = loadCapabilityCatalog(CAPABILITY_CATALOG, { "msgraph:sites.read": { authority: "delegated", permissions: ["Sites.ReadWrite.All"] } });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(formatHostError(loaded.error)).toContain(
        "'msgraph:sites.read' is delegated with a permission its handle cannot use (it may be delegated with: Sites.Read.All, Sites.Selected)",
      );
    }
  });
});

// ── The brokered-namespace rule ──────────────────────────────────────────────

describe("brokeredNamespacesOf / inBrokeredNamespace", () => {
  it("is the built-in providers whatever the catalog holds", () => {
    expect(BUILT_IN_BROKERED_NAMESPACES).toEqual(["msgraph", "dynamics"]);
    expect([...brokeredNamespacesOf(parsedCatalog({}))].sort()).toEqual(["dynamics", "msgraph"]);
  });

  it("adds every catalog key's prefix", () => {
    const namespaces = brokeredNamespacesOf(parsedCatalog({ "crm:read": { authority: "app", resource: "dynamics" } }));
    expect([...namespaces].sort()).toEqual(["crm", "dynamics", "msgraph"]);
  });

  it("matches a name exactly when its prefix before the colon is a namespace", () => {
    const namespaces = brokeredNamespacesOf(parsedCatalog({ "crm:read": { authority: "app", resource: "dynamics" } }));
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
    const namespaces = brokeredNamespacesOf(parsedCatalog({ "crm:read": { authority: "app", resource: "dynamics" } }));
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

  it.each(INVISIBLE_VARIANTS)("an invisible character (%s) does not take a name out of a brokered namespace", (_character, variant) => {
    const namespaces = brokeredNamespacesOf(parsedCatalog({ "crm:read": { authority: "app", resource: "dynamics" } }));
    expect(inBrokeredNamespace(namespaces, variant)).toBe(true);
  });

  it("a name with no colon claims no namespace, whatever its spelling", () => {
    const namespaces = brokeredNamespacesOf(parsedCatalog({}));
    for (const name of ["msgraph", "MSGRAPH", " msgraph ", "msgraphs", "dynamics1", ""]) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, false]);
    }
  });

  it("a variant of a namespace that is not brokered stays outside", () => {
    const namespaces = brokeredNamespacesOf(parsedCatalog({}));
    for (const name of ["MyCorp:Widget", " HTTP:get", "MSGRAPHX:y", "ms-graph:x", ":x", `my${cp(0x200b)}corp:widget`, `${cp(0x200b)}:x`, `ms${cp(0xad)}-graph:x`]) {
      expect([name, inBrokeredNamespace(namespaces, name)]).toEqual([name, false]);
    }
  });
});

// ── Classification ───────────────────────────────────────────────────────────

describe("classifyCapability", () => {
  const catalog = parsedCatalog({
    "msgraph:mail.send": { authority: "app", resource: "graph" },
    "crm:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] },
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

  it.each(INVISIBLE_VARIANTS)("classifies a variant with an invisible character (%s) unknown, never not-brokered", (_character, variant) => {
    expect(classifyCapability(catalog, variant)).toEqual({ kind: "unknown", capability: variant });
  });

  it("classifies any other name not-brokered", () => {
    for (const name of ["http", "llm", "mycorp:widget", "MyCorp:Widget", "msgraph", "MSGRAPH", "postgres:orders"]) {
      expect(classifyCapability(catalog, name)).toEqual({ kind: "not-brokered" });
    }
  });

  it("a catalog omitting every msgraph: key still classifies msgraph:x unknown, never not-brokered", () => {
    const crmOnly = parsedCatalog({ "crm:read": { authority: "app", resource: "dynamics" } });
    expect(classifyCapability(crmOnly, "msgraph:mail.send")).toEqual({ kind: "unknown", capability: "msgraph:mail.send" });
    expect(classifyCapability(parsedCatalog({}), "dynamics:read")).toEqual({ kind: "unknown", capability: "dynamics:read" });
  });
});

describe("classifyCapabilities", () => {
  const catalog = parsedCatalog({
    "msgraph:mail.send": { authority: "app", resource: "graph" },
    "msgraph:calendar.read": { authority: "delegated", resource: "graph", permissions: ["User.Read"] },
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
    const catalog = parsedCatalog({ "crm:read": { authority: "delegated", resource: "dynamics", permissions: ["user_impersonation"] } });
    const admitted = admittedCapabilityOf(catalog.get("crm:read")!);
    expect<readonly (readonly [string, string])[]>(Object.entries(admitted)).toEqual([
      ["name", "crm:read"],
      ["resource", "dynamics"],
    ]);
  });
});
