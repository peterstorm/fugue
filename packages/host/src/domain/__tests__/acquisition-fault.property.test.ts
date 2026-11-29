/**
 * Property tests for acquisition-fault.ts: the two total projections of the
 * acquisition-fault vocabulary (AD-8, IN-19).
 *
 * - frameworkErrorOf, row by row: grant-missing → federation-grant-missing,
 *   unconfigured → authority-unconfigured, federation-rejected,
 *   reauthorization-required, unreachable → infra-unreachable, not-admitted →
 *   capability-not-admitted; the scope is the faulting requirement's and the
 *   agent client is the one passed
 * - every fault of every path's subset projects (app, delegated, custody cell)
 * - unreachable is the only retriable projection
 * - a rendered infra-unreachable message is drawn only from the hop, the status
 *   digits and fixed words
 * - runAuthorityRefusalOf, row by row, with each reason's HTTP status (CT-1's
 *   table); window-closed is its own non-unreachable reason (IN-19)
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { formatFrameworkError } from "@fuguejs/framework";
import { frameworkErrorOf, runAuthorityRefusalOf } from "../acquisition-fault.js";
import type { AgentClientId } from "../auth.js";
import { admittedCapabilityOf, parseCapabilityCatalog } from "../capability-catalog.js";
import type {
  AadstsCode,
  AcquisitionFault,
  AppAcquisitionFault,
  ConfigKey,
  DelegatedGrantFault,
  EstablishmentFault,
  FederationGrant,
  FederationRejectionReason,
  Hop,
  IdentityLegKey,
  MintPathFault,
  ReauthorizationReason,
  TransientStatus,
  UnreachableCause,
} from "../capability-authority-contract.js";
import type {
  AdmittedCapability,
  DelegationNotEstablishedReason,
  NonEmptyArray,
  RunAuthorityRefusalHttpStatus,
} from "../run-authority-contract.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** An admitted capability built the way production builds one: through the parsed catalog. */
const admitted = (name: string): AdmittedCapability => {
  const catalog = parseCapabilityCatalog({ [name]: { authority: "delegated", resource: "graph" } });
  const scope = catalog.ok ? catalog.value.get(name) : undefined;
  if (scope === undefined) throw new Error(`fixture: '${name}' is not a catalog name`);
  return admittedCapabilityOf(scope);
};

const AGENT = "agent-SENTINEL-client" as AgentClientId;
const MAIL_SEND = admitted("msgraph:mail.send");
const SITES_READ = admitted("msgraph:sites.read");

/** CT-1's status table for delegation-not-established, checked against the contract type: a wrong literal fails to compile. */
const REFUSAL_STATUS: RunAuthorityRefusalHttpStatus["delegation-not-established"] = {
  refused: 403,
  "federation-rejected": 502,
  "grant-missing": 403,
  unreachable: 503,
  unconfigured: 503,
  defect: 500,
  "window-closed": 503,
};

// ── Arbitraries ──────────────────────────────────────────────────────────────

const capabilityArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}:[A-Za-z0-9][A-Za-z0-9._-]{0,10}$/).map(admitted);

const nonEmpty = <T>(item: fc.Arbitrary<T>): fc.Arbitrary<NonEmptyArray<T>> =>
  fc.tuple(item, fc.array(item, { maxLength: 3 })).map(([first, rest]): NonEmptyArray<T> => [first, ...rest]);

const grantArb: fc.Arbitrary<FederationGrant> = fc.oneof(
  fc.constant<FederationGrant>({ kind: "entra-exchange" }),
  capabilityArb.map((capability): FederationGrant => ({ kind: "capability", capability })),
);
const identityLegKey = fc.constantFrom<IdentityLegKey>(
  "KEYCLOAK_AGENT_CLIENT_CREDENTIALS",
  "ENTRA_TENANT_ID",
  "ENTRA_AGENT_IDENTITIES",
  "DELEGATED_CUSTODY_KEYS",
  "DELEGATED_CLIENT_APPS",
  "DELEGATED_SCOPE",
);
const configKey: fc.Arbitrary<ConfigKey> = fc.oneof(
  identityLegKey,
  fc.constantFrom<ConfigKey>("offline_access", "delegated-permission-consent"),
);
const rejectionReason = fc.constantFrom<FederationRejectionReason>("issuer", "subject", "audience", "unknown");
const transientStatus = fc
  .oneof(fc.constant(429), fc.integer({ min: 500, max: 599 }))
  .map((status) => status as TransientStatus);
const causeArb: fc.Arbitrary<UnreachableCause> = fc.oneof(
  transientStatus.map((status): UnreachableCause => ({ kind: "status", status })),
  fc.constant<UnreachableCause>({ kind: "timeout" }),
  fc.constant<UnreachableCause>({ kind: "network" }),
);

/** Every acquisition fault over the given hops and re-authorization reasons. */
const faultOver = <H extends Hop, R extends ReauthorizationReason>(
  hops: readonly H[],
  reasons: readonly R[],
): fc.Arbitrary<AcquisitionFault> => {
  const settled: fc.Arbitrary<AcquisitionFault>[] = [
    nonEmpty(grantArb).map((grants): AcquisitionFault => ({ kind: "grant-missing", grants })),
    nonEmpty(identityLegKey).map((keys): AcquisitionFault => ({ kind: "unconfigured", why: "absent", keys })),
    nonEmpty(configKey).map((keys): AcquisitionFault => ({ kind: "unconfigured", why: "rejected", keys })),
    fc
      .record({ reason: rejectionReason, aadsts: fc.option(fc.nat(), { nil: undefined }) })
      .map(({ reason, aadsts }): AcquisitionFault =>
        aadsts === undefined
          ? { kind: "federation-rejected", reason }
          : { kind: "federation-rejected", reason, aadsts: aadsts as AadstsCode },
      ),
    fc
      .record({ hop: fc.constantFrom<Hop>(...hops), cause: causeArb })
      .map(({ hop, cause }): AcquisitionFault => ({ kind: "unreachable", hop, cause })),
  ];
  const reauthorization =
    reasons.length === 0
      ? []
      : [
          fc
            .constantFrom<ReauthorizationReason>(...reasons)
            .map((reason): AcquisitionFault => ({ kind: "reauthorization-required", reason })),
        ];
  return fc.oneof(...settled, ...reauthorization);
};

const appFault = faultOver(["realm", "entra"], []) as fc.Arbitrary<AppAcquisitionFault>;
const delegatedFault = faultOver(["realm", "entra"], ["refused"]) as fc.Arbitrary<DelegatedGrantFault>;
const anyAcquisitionFault = faultOver(["realm", "entra", "custody-store"], ["refused", "custody-expired", "custody-absent"]);

const mintPathFault: fc.Arbitrary<MintPathFault> = fc.oneof(
  fc
    .record({ capability: capabilityArb, fault: anyAcquisitionFault })
    .map(({ capability, fault }): MintPathFault => ({ kind: "acquisition-failed", capability, fault })),
  fc
    .string({ maxLength: 24 })
    .map((capability): MintPathFault => ({ kind: "not-admitted", route: { kind: "refused-not-admitted", capability } })),
);

const establishmentFault: fc.Arbitrary<EstablishmentFault> = fc.oneof(
  faultOver(["realm", "entra", "custody-store"], ["refused"]) as fc.Arbitrary<EstablishmentFault>,
  fc.constant<EstablishmentFault>({ kind: "window-closed" }),
  fc
    .constantFrom("cap-exceeded" as const, "undeclared" as const)
    .map((fault): EstablishmentFault => ({ kind: "custody-defect", fault })),
);

const failed = (fault: AcquisitionFault, capability: AdmittedCapability = MAIL_SEND): MintPathFault => ({
  kind: "acquisition-failed",
  capability,
  fault,
});

// ── frameworkErrorOf ─────────────────────────────────────────────────────────

describe("frameworkErrorOf — the projection table, row by row", () => {
  test("grant-missing → federation-grant-missing naming each grant as its realm scope token, in order", () => {
    expect<unknown>(
      frameworkErrorOf(
        failed({
          kind: "grant-missing",
          grants: [{ kind: "entra-exchange" }, { kind: "capability", capability: SITES_READ }],
        }),
        AGENT,
      ),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "federation-grant-missing", grants: ["entra-exchange", "msgraph:sites.read"] },
    });
  });

  test("unconfigured (absent and rejected) → authority-unconfigured naming the keys", () => {
    expect<unknown>(
      frameworkErrorOf(failed({ kind: "unconfigured", why: "absent", keys: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] }), AGENT),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "authority-unconfigured", missing: ["ENTRA_TENANT_ID", "ENTRA_AGENT_IDENTITIES"] },
    });
    expect<unknown>(
      frameworkErrorOf(failed({ kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] }), AGENT),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "authority-unconfigured", missing: ["delegated-permission-consent"] },
    });
  });

  test("federation-rejected → federation-rejected{reason}; the AADSTS code stays out of the framework error", () => {
    expect<unknown>(
      frameworkErrorOf(failed({ kind: "federation-rejected", reason: "audience", aadsts: 700212 as AadstsCode }), AGENT),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "federation-rejected", reason: "audience" },
    });
  });

  test("reauthorization-required → reauthorization-required{reason}, for every reason", () => {
    for (const reason of ["refused", "custody-expired", "custody-absent"] as const) {
      expect<unknown>(frameworkErrorOf(failed({ kind: "reauthorization-required", reason }), AGENT)).toEqual({
        kind: "authority-unavailable",
        scope: "msgraph:mail.send",
        agentClientId: AGENT,
        cause: { kind: "reauthorization-required", reason },
      });
    }
  });

  test.each([
    ["realm", { kind: "status", status: 503 as TransientStatus }, "mint", "503"],
    ["entra", { kind: "status", status: 429 as TransientStatus }, "federation", "429"],
    ["entra", { kind: "timeout" }, "federation", "timeout"],
    ["custody-store", { kind: "network" }, "exchange", "network"],
  ] as const)("unreachable at %s (%o) → infra-unreachable{operation: %s}", (hop, cause, operation, detail) => {
    const error = frameworkErrorOf(failed({ kind: "unreachable", hop, cause }), AGENT);
    expect(error).toMatchObject({ kind: "infra-unreachable", operation, hop });
    expect(error.kind === "infra-unreachable" && error.message).toContain(detail);
  });

  test("not-admitted → capability-not-admitted, scoped to the refused requirement as the node declared it", () => {
    expect<unknown>(
      frameworkErrorOf({ kind: "not-admitted", route: { kind: "refused-not-admitted", capability: "msgraph:calendar.read" } }, AGENT),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:calendar.read",
      agentClientId: AGENT,
      cause: { kind: "capability-not-admitted" },
    });
  });
});

describe("frameworkErrorOf — properties", () => {
  test("every fault of every path's subset projects: app, delegated and custody-cell faults alike", () => {
    for (const subset of [appFault, delegatedFault, anyAcquisitionFault]) {
      fc.assert(
        fc.property(subset, capabilityArb, (fault, capability) => {
          const error = frameworkErrorOf({ kind: "acquisition-failed", capability, fault }, AGENT);
          expect(["authority-unavailable", "infra-unreachable"]).toContain(error.kind);
        }),
      );
    }
  });

  test("the scope is the faulting requirement's and the agent client is the one passed", () => {
    fc.assert(
      fc.property(mintPathFault, (fault) => {
        const error = frameworkErrorOf(fault, AGENT);
        if (error.kind === "infra-unreachable") return;
        expect(error.agentClientId).toBe(AGENT);
        expect(error.scope).toBe(fault.kind === "acquisition-failed" ? fault.capability.name : fault.route.capability);
      }),
    );
  });

  // The framework retries infra-unreachable and never authority-unavailable (retriabilityOf, not exported).
  test("unreachable is the only retriable projection: infra-unreachable exactly for unreachable", () => {
    fc.assert(
      fc.property(mintPathFault, (fault) => {
        const unreachable = fault.kind === "acquisition-failed" && fault.fault.kind === "unreachable";
        expect(frameworkErrorOf(fault, AGENT).kind).toBe(unreachable ? "infra-unreachable" : "authority-unavailable");
      }),
      { numRuns: 500 },
    );
  });

  test("an infra-unreachable message is drawn only from the hop, the status digits and fixed lowercase words", () => {
    fc.assert(
      fc.property(capabilityArb, fc.constantFrom<Hop>("realm", "entra", "custody-store"), causeArb, (capability, hop, cause) => {
        const error = frameworkErrorOf(failed({ kind: "unreachable", hop, cause }, capability), AGENT);
        if (error.kind !== "infra-unreachable") throw new Error("unreachable must project to infra-unreachable");
        expect(error.hop).toBe(hop);
        expect(error.message.startsWith(hop)).toBe(true);
        if (cause.kind === "status") expect(error.message).toContain(String(cause.status));
        // Lowercase words, digits, spaces and the hop's hyphen only: no capability name (it holds a colon), no agent id.
        expect(error.message).toMatch(/^[a-z0-9 -]+$/);
        expect(error.message).not.toContain(capability.name);
      }),
    );
  });

  test("every projection renders through formatFrameworkError with no unrendered field", () => {
    fc.assert(
      fc.property(mintPathFault, (fault) => {
        const rendered = formatFrameworkError(frameworkErrorOf(fault, AGENT));
        expect(rendered.length).toBeGreaterThan(0);
        expect(rendered).not.toContain("[object Object]");
        expect(rendered).not.toContain("undefined");
      }),
    );
  });
});

// ── runAuthorityRefusalOf ────────────────────────────────────────────────────

describe("runAuthorityRefusalOf — the refusal table, row by row", () => {
  const rows: readonly (readonly [string, EstablishmentFault, DelegationNotEstablishedReason])[] = [
    ["grant-missing", { kind: "grant-missing", grants: [{ kind: "entra-exchange" }] }, "grant-missing"],
    ["unconfigured absent", { kind: "unconfigured", why: "absent", keys: ["DELEGATED_CUSTODY_KEYS"] }, "unconfigured"],
    ["unconfigured rejected", { kind: "unconfigured", why: "rejected", keys: ["offline_access"] }, "unconfigured"],
    ["federation-rejected", { kind: "federation-rejected", reason: "issuer" }, "federation-rejected"],
    ["reauthorization-required", { kind: "reauthorization-required", reason: "refused" }, "refused"],
    ["unreachable", { kind: "unreachable", hop: "custody-store", cause: { kind: "network" } }, "unreachable"],
    ["window-closed (IN-19)", { kind: "window-closed" }, "window-closed"],
    ["custody-defect", { kind: "custody-defect", fault: "cap-exceeded" }, "defect"],
  ];

  test.each(rows)("%s → delegation-not-established{%s}", (_label, fault, reason) => {
    expect(runAuthorityRefusalOf(fault)).toEqual({ kind: "delegation-not-established", reason });
  });

  test.each([
    ["grant-missing", 403],
    ["unconfigured", 503],
    ["federation-rejected", 502],
    ["refused", 403],
    ["unreachable", 503],
    ["window-closed", 503],
    ["defect", 500],
  ] as const)("a %s refusal answers HTTP %d", (reason, status) => {
    expect(REFUSAL_STATUS[reason]).toBe(status);
  });

  test("the type keeps the reason per fault kind: a window-closed fault's refusal reason is window-closed", () => {
    const refusal = runAuthorityRefusalOf({ kind: "window-closed" });
    const reason: "window-closed" = refusal.reason;
    expect(reason).toBe("window-closed");
  });
});

describe("runAuthorityRefusalOf — properties", () => {
  test("every establishment fault refuses delegation-not-established with a reason CT-1's status table answers", () => {
    fc.assert(
      fc.property(establishmentFault, (fault) => {
        const refusal = runAuthorityRefusalOf(fault);
        expect(refusal.kind).toBe("delegation-not-established");
        expect(Object.keys(REFUSAL_STATUS)).toContain(refusal.reason);
      }),
    );
  });

  test("unreachable is the only fault refused as unreachable: window-closed and custody-defect never are (IN-19)", () => {
    fc.assert(
      fc.property(establishmentFault, (fault) => {
        expect(runAuthorityRefusalOf(fault).reason === "unreachable").toBe(fault.kind === "unreachable");
      }),
    );
  });

  test("a refusal is one closed reason: no fault field (keys, grants, codes, hops) rides along", () => {
    fc.assert(
      fc.property(establishmentFault, (fault) => {
        expect(Object.keys(runAuthorityRefusalOf(fault)).sort()).toEqual(["kind", "reason"]);
      }),
    );
  });
});
