/**
 * Tests for the pure capability gate (domain/capability-gate.ts).
 *
 * `decideGate` is the raw-requirement gate over the capability catalog: it
 * classifies a raw requirement (pass-through, unknown, refused, gated).
 * gateAdmitted is the mint path's gate over an already admitted capability:
 * it classifies nothing and either refuses or builds the GatedCapability with
 * the audience its resource names. Both are checked as properties over
 * generated catalogs, capability names, assigned-scope sets and Dynamics
 * org-host configuration, then pinned by examples.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { decideGate, gateAdmitted } from "../capability-gate.js";
import {
  CAPABILITY_CATALOG,
  admittedCapabilityOf,
  classifyCapability,
  parseCapabilityCatalog,
} from "../capability-catalog.js";
import type {
  AdmittedCapability,
  CapabilityCatalog,
  CapabilityResource,
  CapabilityScope,
} from "../run-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const parsed = (raw: unknown): CapabilityCatalog => {
  const result = parseCapabilityCatalog(raw);
  if (!result.ok) throw new Error(`fixture catalog refused: ${JSON.stringify(result.error)}`);
  return result.value;
};

const CODE_CATALOG = parsed(CAPABILITY_CATALOG);
const DYN_HOST = "org.crm4.dynamics.com";

const scopeIn = (catalog: CapabilityCatalog, name: string): CapabilityScope => {
  const scope = catalog.get(name);
  if (scope === undefined) throw new Error(`fixture: ${name} is not in the catalog`);
  return scope;
};

const admitted = (name: string, catalog: CapabilityCatalog = CODE_CATALOG): AdmittedCapability =>
  admittedCapabilityOf(scopeIn(catalog, name));

/** The audience a resource's credential is narrowed to, written out independently of the gate. */
const expectedAudience = (resource: CapabilityResource, host: string | undefined): string | undefined =>
  resource === "graph" ? "https://graph.microsoft.com" : host === undefined ? undefined : `https://${host}`;

// ── Arbitraries ──────────────────────────────────────────────────────────────

/** Catalog keys the generated catalogs draw from: the code keys, a catalog-introduced namespace and a new msgraph key. */
const KEY_POOL = [
  "msgraph:mail.send",
  "msgraph:sites.read",
  "dynamics:read",
  "msgraph:calendar.read",
  "mycorp:widget",
  "acme:thing.read",
] as const;

const definitionArb = fc.record({
  authority: fc.constantFrom("app", "delegated"),
  resource: fc.constantFrom("graph", "dynamics"),
});

const catalogArb: fc.Arbitrary<CapabilityCatalog> = fc
  .uniqueArray(fc.tuple(fc.constantFrom(...KEY_POOL), definitionArb), { selector: ([key]) => key, maxLength: KEY_POOL.length })
  .map((entries) => parsed(Object.fromEntries(entries)));

/** Pool names, their case and whitespace variants, namespaced arbitrary operations and arbitrary strings. */
const capabilityArb = fc.oneof(
  fc.constantFrom(...KEY_POOL),
  fc.constantFrom(...KEY_POOL).map((name) => name.toUpperCase()),
  fc.constantFrom(...KEY_POOL).map((name) => ` ${name}`),
  fc.tuple(fc.constantFrom("msgraph", "dynamics", "mycorp", "acme", "http"), fc.string()).map(([p, o]) => `${p}:${o}`),
  fc.constantFrom("http", "llm"),
  fc.string(),
);

const assignedArb = fc
  .array(fc.oneof(fc.constantFrom(...KEY_POOL), fc.string()), { maxLength: 6 })
  .map((names): ReadonlySet<string> => new Set(names));

const orgHostArb = fc.option(fc.domain(), { nil: undefined });

const admittedArb: fc.Arbitrary<AdmittedCapability> = fc
  .tuple(fc.constantFrom(...KEY_POOL), fc.constantFrom<CapabilityResource>("graph", "dynamics"))
  .map(([name, resource]) => admitted(name, parsed({ [name]: { authority: "app", resource } })));

// ── decideGate ───────────────────────────────────────────────────────────────

describe("decideGate — properties over generated catalogs", () => {
  it("agrees with classifyCapability: not-brokered passes through, unknown names the capability, brokered is gated or refused for that scope", () => {
    fc.assert(
      fc.property(catalogArb, capabilityArb, assignedArb, orgHostArb, (catalog, capability, assigned, host) => {
        const cls = classifyCapability(catalog, capability);
        const decision = decideGate(catalog, capability, assigned, host);
        if (cls.kind === "not-brokered") expect(decision).toEqual({ kind: "pass-through" });
        if (cls.kind === "unknown") expect(decision).toEqual({ kind: "unknown", capability });
        if (cls.kind === "brokered") {
          expect(decision.kind === "gated" || decision.kind === "refused").toBe(true);
          expect((decision.kind === "gated" || decision.kind === "refused") && decision.scope).toBe(cls.scope);
        }
      }),
    );
  });

  it("fails closed: a catalog key missing from the assigned set is refused scope-not-assigned, whatever the host", () => {
    fc.assert(
      fc.property(catalogArb, assignedArb, orgHostArb, (catalog, assigned, host) => {
        for (const name of catalog.keys()) {
          const withoutIt = new Set([...assigned].filter((s) => s !== name));
          const decision = decideGate(catalog, name, withoutIt, host);
          expect(decision.kind === "refused" && decision.reason).toBe("scope-not-assigned");
          expect(decision.kind === "refused" && decision.scope.name).toBe(name);
        }
      }),
    );
  });

  it("a gated scope was assigned, is the capability's catalog scope and carries the audience its resource names", () => {
    fc.assert(
      fc.property(catalogArb, capabilityArb, assignedArb, orgHostArb, (catalog, capability, assigned, host) => {
        const decision = decideGate(catalog, capability, assigned, host);
        if (decision.kind !== "gated") return;
        expect(assigned.has(capability)).toBe(true);
        expect(decision.scope).toBe(scopeIn(catalog, capability));
        expect<string | undefined>(decision.audience).toBe(expectedAudience(decision.scope.definition.resource, host));
      }),
    );
  });

  it("granting more scopes never turns a gated capability into a refusal (monotone)", () => {
    fc.assert(
      fc.property(catalogArb, capabilityArb, assignedArb, assignedArb, orgHostArb, (catalog, capability, assigned, extra, host) => {
        if (decideGate(catalog, capability, assigned, host).kind !== "gated") return;
        expect(decideGate(catalog, capability, new Set([...assigned, ...extra]), host).kind).toBe("gated");
      }),
    );
  });

  it("a graph-resource scope never depends on the Dynamics org host", () => {
    fc.assert(
      fc.property(catalogArb, capabilityArb, assignedArb, orgHostArb, (catalog, capability, assigned, host) => {
        if (catalog.get(capability)?.definition.resource !== "graph") return;
        expect(decideGate(catalog, capability, assigned, host)).toEqual(decideGate(catalog, capability, assigned, undefined));
      }),
    );
  });
});

describe("decideGate — pass-through and unknown", () => {
  it.each(["http", "llm", "mycorp:widget", "ftp:read"])("passes %p through: no brokered namespace claims it", (name) => {
    expect(decideGate(CODE_CATALOG, name, new Set([name]), DYN_HOST)).toEqual({ kind: "pass-through" });
  });

  it.each(["msgraph:nonexistent", "dynamics:write", "MSGRAPH:mail.send", " msgraph:mail.send", "msgraph​:mail.send"])(
    "refuses %p as unknown: a brokered namespace without that exact catalog key, even when assigned",
    (name) => {
      expect(decideGate(CODE_CATALOG, name, new Set([name]), DYN_HOST)).toEqual({ kind: "unknown", capability: name });
    },
  );

  it("a data catalog omitting every msgraph key still refuses msgraph:mail.send as unknown, never passing it through", () => {
    const catalog = parsed({ "dynamics:read": { authority: "app", resource: "dynamics" } });
    expect(decideGate(catalog, "msgraph:mail.send", new Set(["msgraph:mail.send"]), DYN_HOST)).toEqual({
      kind: "unknown",
      capability: "msgraph:mail.send",
    });
  });

  it("a catalog-introduced namespace is brokered: its key is gated, any other name in it is unknown", () => {
    const catalog = parsed({ "mycorp:widget": { authority: "app", resource: "graph" } });
    const assigned = new Set(["mycorp:widget", "mycorp:gadget"]);
    expect(decideGate(catalog, "mycorp:widget", assigned, undefined)).toEqual({
      kind: "gated",
      scope: scopeIn(catalog, "mycorp:widget"),
      audience: "https://graph.microsoft.com",
    });
    expect(decideGate(catalog, "mycorp:gadget", assigned, undefined)).toEqual({ kind: "unknown", capability: "mycorp:gadget" });
  });
});

describe("decideGate — the refusal reasons and their order", () => {
  it("an assigned dynamics:read with no org host is refused dynamics-org-host-unset (FR-042)", () => {
    expect(decideGate(CODE_CATALOG, "dynamics:read", new Set(["dynamics:read"]), undefined)).toEqual({
      kind: "refused",
      scope: scopeIn(CODE_CATALOG, "dynamics:read"),
      reason: "dynamics-org-host-unset",
    });
  });

  it("an UNASSIGNED dynamics:read with no org host reports scope-not-assigned: the assignment check comes first", () => {
    expect(decideGate(CODE_CATALOG, "dynamics:read", new Set<string>(), undefined)).toEqual({
      kind: "refused",
      scope: scopeIn(CODE_CATALOG, "dynamics:read"),
      reason: "scope-not-assigned",
    });
  });

  it("an assigned dynamics:read with an org host is gated to that host", () => {
    expect(decideGate(CODE_CATALOG, "dynamics:read", new Set(["dynamics:read"]), DYN_HOST)).toEqual({
      kind: "gated",
      scope: scopeIn(CODE_CATALOG, "dynamics:read"),
      audience: `https://${DYN_HOST}`,
    });
  });

  it("an assigned msgraph scope is gated to Microsoft Graph with no org host", () => {
    expect(decideGate(CODE_CATALOG, "msgraph:mail.send", new Set(["msgraph:mail.send"]), undefined)).toEqual({
      kind: "gated",
      scope: scopeIn(CODE_CATALOG, "msgraph:mail.send"),
      audience: "https://graph.microsoft.com",
    });
  });

  it("the audience follows the catalog's resource, not the name's namespace", () => {
    const catalog = parsed({ "msgraph:mail.send": { authority: "app", resource: "dynamics" } });
    const decision = decideGate(catalog, "msgraph:mail.send", new Set(["msgraph:mail.send"]), DYN_HOST);
    expect(decision.kind === "gated" && decision.audience).toBe(`https://${DYN_HOST}`);
  });
});

// ── gateAdmitted ─────────────────────────────────────────────────────────────

describe("gateAdmitted — properties", () => {
  it("gates exactly an assigned capability whose resource has an audience", () => {
    fc.assert(
      fc.property(admittedArb, assignedArb, orgHostArb, (capability, assigned, host) => {
        const gated = gateAdmitted(capability, assigned, host).kind === "gated";
        expect(gated).toBe(assigned.has(capability.name) && expectedAudience(capability.resource, host) !== undefined);
      }),
    );
  });

  it("a gated capability is the admitted one, narrowed to the audience its resource names", () => {
    fc.assert(
      fc.property(admittedArb, assignedArb, orgHostArb, (capability, assigned, host) => {
        const decision = gateAdmitted(capability, assigned, host);
        if (decision.kind !== "gated") return;
        expect(decision.gated.capability).toBe(capability);
        expect<string | undefined>(decision.gated.audience).toBe(expectedAudience(capability.resource, host));
      }),
    );
  });

  it("a refusal names the admitted capability, and scope-not-assigned outranks dynamics-org-host-unset", () => {
    fc.assert(
      fc.property(admittedArb, assignedArb, orgHostArb, (capability, assigned, host) => {
        const decision = gateAdmitted(capability, assigned, host);
        if (decision.kind !== "refused") return;
        expect(decision.capability).toBe(capability);
        expect(decision.reason).toBe(assigned.has(capability.name) ? "dynamics-org-host-unset" : "scope-not-assigned");
      }),
    );
  });

  it("agrees with decideGate on every catalog scope: the same verdict, reason and audience", () => {
    fc.assert(
      fc.property(catalogArb, assignedArb, orgHostArb, (catalog, assigned, host) => {
        for (const scope of catalog.values()) {
          const raw = decideGate(catalog, scope.name, assigned, host);
          const minted = gateAdmitted(admittedCapabilityOf(scope), assigned, host);
          expect<string>(minted.kind).toBe(raw.kind);
          if (raw.kind === "refused") expect(minted.kind === "refused" && minted.reason).toBe(raw.reason);
          if (raw.kind === "gated") expect<string | false>(minted.kind === "gated" && minted.gated.audience).toBe(raw.audience);
        }
      }),
    );
  });
});

describe("gateAdmitted — examples", () => {
  it("refuses an unassigned capability scope-not-assigned, even with every audience available", () => {
    const capability = admitted("msgraph:mail.send");
    expect(gateAdmitted(capability, new Set(["msgraph:sites.read"]), DYN_HOST)).toEqual({
      kind: "refused",
      capability,
      reason: "scope-not-assigned",
    });
  });

  it("refuses an assigned dynamics capability with no org host dynamics-org-host-unset (FR-042)", () => {
    const capability = admitted("dynamics:read");
    expect(gateAdmitted(capability, new Set(["dynamics:read"]), undefined)).toEqual({
      kind: "refused",
      capability,
      reason: "dynamics-org-host-unset",
    });
  });

  it("an unassigned dynamics capability with no org host reports scope-not-assigned: the assignment check comes first", () => {
    const decision = gateAdmitted(admitted("dynamics:read"), new Set<string>(), undefined);
    expect(decision.kind === "refused" && decision.reason).toBe("scope-not-assigned");
  });

  it("gates an assigned graph capability to Microsoft Graph", () => {
    const capability = admitted("msgraph:sites.read");
    expect<unknown>(gateAdmitted(capability, new Set(["msgraph:sites.read"]), undefined)).toEqual({
      kind: "gated",
      gated: { capability, audience: "https://graph.microsoft.com" },
    });
  });

  it("gates an assigned dynamics capability to the configured Dataverse host", () => {
    const capability = admitted("dynamics:read");
    expect<unknown>(gateAdmitted(capability, new Set(["dynamics:read"]), DYN_HOST)).toEqual({
      kind: "gated",
      gated: { capability, audience: `https://${DYN_HOST}` },
    });
  });
});
