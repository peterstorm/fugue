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
import { CAPABILITY_CATALOG, admittedCapabilityOf } from "../capability-catalog.js";
import { orgHostOf, parsedCatalog } from "./fixtures.js";
import { admitted } from "./fixtures/capabilities.js";
import type { DynamicsOrgHost } from "../dynamics-org-host.js";
import type { AdmittedCapability, CapabilityResource } from "../run-authority-contract.js";
import type { GatedCapability } from "../capability-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const CODE_CATALOG = parsedCatalog(CAPABILITY_CATALOG);
const DYN_HOST = orgHostOf("org.crm4.dynamics.com");

/** `name` admitted as the code catalog states it; a name outside the code catalog is a fixture defect. */
const admittedFromCode = (name: string): AdmittedCapability => {
  const scope = CODE_CATALOG.get(name);
  if (scope === undefined) throw new Error(`fixture: ${name} is not in the code catalog`);
  return admittedCapabilityOf(scope);
};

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

const orgHostArb: fc.Arbitrary<DynamicsOrgHost | undefined> = fc.option(fc.domain().map(orgHostOf), { nil: undefined });

const admittedArb: fc.Arbitrary<AdmittedCapability> = fc
  .tuple(fc.constantFrom(...KEY_POOL), fc.constantFrom<CapabilityResource>("graph", "dynamics"))
  .map(([name, resource]) => admitted(name, "app", resource));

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
    const capability = admittedFromCode("msgraph:mail.send");
    expect(gateAdmitted(capability, new Set(["msgraph:sites.read"]), DYN_HOST)).toEqual({
      kind: "refused",
      capability,
      reason: "scope-not-assigned",
    });
  });

  it("refuses an assigned dynamics capability with no org host dynamics-org-host-unset (FR-042)", () => {
    const capability = admittedFromCode("dynamics:read");
    expect(gateAdmitted(capability, new Set(["dynamics:read"]), undefined)).toEqual({
      kind: "refused",
      capability,
      reason: "dynamics-org-host-unset",
    });
  });

  it("an unassigned dynamics capability with no org host reports scope-not-assigned: the assignment check comes first", () => {
    const decision = gateAdmitted(admittedFromCode("dynamics:read"), new Set<string>(), undefined);
    expect(decision.kind === "refused" && decision.reason).toBe("scope-not-assigned");
  });

  it("gates an assigned graph capability to Microsoft Graph", () => {
    const capability = admittedFromCode("msgraph:sites.read");
    expect<unknown>(gateAdmitted(capability, new Set(["msgraph:sites.read"]), undefined)).toEqual({
      kind: "gated",
      gated: { capability, audience: "https://graph.microsoft.com" },
    });
  });

  it("gates an assigned dynamics capability to the configured Dataverse host", () => {
    const capability = admittedFromCode("dynamics:read");
    expect<unknown>(gateAdmitted(capability, new Set(["dynamics:read"]), DYN_HOST)).toEqual({
      kind: "gated",
      gated: { capability, audience: `https://${DYN_HOST}` },
    });
  });

  it("the audience follows the catalog's resource, not the name's namespace", () => {
    const capability = admitted("msgraph:mail.send", "app", "dynamics");
    const decision = gateAdmitted(capability, new Set(["msgraph:mail.send"]), DYN_HOST);
    expect<string | false>(decision.kind === "gated" && decision.gated.audience).toBe(`https://${DYN_HOST}`);
  });
});

describe("audienceOfResource", () => {
  it("narrows graph to Microsoft Graph, whatever the org host", () => {
    expect<string | undefined>(audienceOfResource("graph", undefined)).toBe("https://graph.microsoft.com");
    expect<string | undefined>(audienceOfResource("graph", DYN_HOST)).toBe("https://graph.microsoft.com");
  });

  it("narrows dynamics to the configured Dataverse host, and has no audience without one (FR-042)", () => {
    expect<string | undefined>(audienceOfResource("dynamics", DYN_HOST)).toBe(`https://${DYN_HOST}`);
    expect(audienceOfResource("dynamics", undefined)).toBeUndefined();
  });
});

/**
 * ResourceAudience and GatedCapability have one minter each (#73): only
 * audienceOfResource brands an audience and only gateAdmitted a gated
 * capability. A cast elsewhere is refused by the
 * contract-brand-single-minter-capability-gate lint rule; these pins refuse the
 * forgeries that need no cast. The function is never called: it fails the
 * build if a pin starts compiling.
 */
const gateBrandPins = (capability: AdmittedCapability, gated: GatedCapability, host: DynamicsOrgHost): void => {
  // @ts-expect-error a string is not a ResourceAudience: only audienceOfResource builds one
  const audience: NonNullable<ReturnType<typeof audienceOfResource>> = "https://graph.microsoft.com";
  const decision = gateAdmitted(capability, new Set([capability.name]), undefined);
  if (decision.kind !== "gated") return;
  // @ts-expect-error an object literal is not a GatedCapability: only gateAdmitted pairs a capability with its audience
  const forged: typeof decision.gated = { capability, audience: decision.gated.audience };
  const dynamics = audienceOfResource("dynamics", host);
  if (dynamics === undefined) return;
  // @ts-expect-error a gated capability's audience is its own resource's: spreading a Dataverse audience into one that may be Graph's does not compile
  const crossed: GatedCapability = { ...gated, audience: dynamics };
  void [audience, forged, crossed];
};
void gateBrandPins;

/** Compile-time pins, never called: the gate reads only a parsed org host, so a blank or padded raw string cannot reach it (#73). */
const parsedHostPins = (): void => {
  // @ts-expect-error a raw string is no DynamicsOrgHost: only parseDynamicsOrgHost (via config) builds one
  const blank: Parameters<typeof audienceOfResource>[1] = "";
  // @ts-expect-error a raw string is no DynamicsOrgHost: only parseDynamicsOrgHost (via config) builds one
  const padded: Parameters<typeof gateAdmitted>[2] = " org.crm4.dynamics.com";
  void [blank, padded];
};
void parsedHostPins;
