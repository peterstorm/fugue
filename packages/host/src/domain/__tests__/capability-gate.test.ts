/**
 * Tests for the pure capability gate (domain/capability-gate.ts).
 *
 * gateAdmitted is the mint path's gate over an already admitted capability:
 * it classifies nothing and either refuses or builds the GatedCapability with
 * the audience its resource names. It is checked as properties over generated
 * admitted capabilities, assigned-scope sets and Dynamics org-host
 * configuration, then pinned by examples; audienceOfResource is pinned per
 * resource.
 */

import { describe, it, expect } from "bun:test";
import * as fc from "fast-check";
import { audienceOfResource, gateAdmitted } from "../capability-gate.js";
import { CAPABILITY_CATALOG, admittedCapabilityOf, parseCapabilityCatalog } from "../capability-catalog.js";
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

/** Catalog keys the admitted capabilities draw from: the code keys, a catalog-introduced namespace and a new msgraph key. */
const KEY_POOL = [
  "msgraph:mail.send",
  "msgraph:sites.read",
  "dynamics:read",
  "msgraph:calendar.read",
  "mycorp:widget",
  "acme:thing.read",
] as const;

const assignedArb = fc
  .array(fc.oneof(fc.constantFrom(...KEY_POOL), fc.string()), { maxLength: 6 })
  .map((names): ReadonlySet<string> => new Set(names));

const orgHostArb = fc.option(fc.domain(), { nil: undefined });

const admittedArb: fc.Arbitrary<AdmittedCapability> = fc
  .tuple(fc.constantFrom(...KEY_POOL), fc.constantFrom<CapabilityResource>("graph", "dynamics"))
  .map(([name, resource]) => admitted(name, parsed({ [name]: { authority: "app", resource } })));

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

  it("granting more scopes never turns a gated capability into a refusal (monotone)", () => {
    fc.assert(
      fc.property(admittedArb, assignedArb, assignedArb, orgHostArb, (capability, assigned, extra, host) => {
        if (gateAdmitted(capability, assigned, host).kind !== "gated") return;
        expect(gateAdmitted(capability, new Set([...assigned, ...extra]), host).kind).toBe("gated");
      }),
    );
  });

  it("a graph-resource capability never depends on the Dynamics org host", () => {
    fc.assert(
      fc.property(admittedArb, assignedArb, orgHostArb, (capability, assigned, host) => {
        if (capability.resource !== "graph") return;
        expect(gateAdmitted(capability, assigned, host)).toEqual(gateAdmitted(capability, assigned, undefined));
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

  it("the audience follows the catalog's resource, not the name's namespace", () => {
    const capability = admitted("msgraph:mail.send", parsed({ "msgraph:mail.send": { authority: "app", resource: "dynamics" } }));
    const decision = gateAdmitted(capability, new Set(["msgraph:mail.send"]), DYN_HOST);
    expect<string | false>(decision.kind === "gated" && decision.gated.audience).toBe(`https://${DYN_HOST}`);
  });
});

describe("audienceOfResource", () => {
  it("narrows graph to Microsoft Graph, whatever the org host", () => {
    expect(audienceOfResource("graph", undefined)).toBe("https://graph.microsoft.com");
    expect(audienceOfResource("graph", DYN_HOST)).toBe("https://graph.microsoft.com");
  });

  it("narrows dynamics to the configured Dataverse host, and has no audience without one (FR-042)", () => {
    expect(audienceOfResource("dynamics", DYN_HOST)).toBe(`https://${DYN_HOST}`);
    expect(audienceOfResource("dynamics", undefined)).toBeUndefined();
  });
});
