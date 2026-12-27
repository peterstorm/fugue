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
 * - runAuthorityRefusalOf, row by row, and each fault's HTTP status through
 *   the production mapping (httpStatusFor, CT-1's table); window-closed is its
 *   own non-unreachable reason (IN-19)
 * - Entra's claims challenge (ADR-0111) rides a refused fault into its
 *   framework cause and its run-authority refusal, unchanged; no other fault
 *   and no other reason ever carries one, and no refusal has an own `claims`
 *   key it was not given
 * - reauthorizationNeedOf, the one projection onto ReauthorizationNeed: a
 *   refusal keeps its claims exactly when it names them, a custody reason
 *   never has an own `claims` key, nothing else rides along, and it is
 *   idempotent
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  CUSTODY_REAUTHORIZATION_REASONS,
  FEDERATION_REJECTION_REASONS,
  formatFrameworkError,
  isFrameworkError,
  parseAadstsCode,
  REAUTHORIZATION_REASONS,
} from "@fuguejs/framework";
import { admitted } from "./fixtures/capabilities.js";
import { CA_CLAIMS, claimsChallengeArb } from "./fixtures/claims-challenge.js";
import { frameworkErrorOf, reauthorizationNeedOf, runAuthorityRefusalOf } from "../acquisition-fault.js";
import type { AgentClientId } from "../auth.js";
import { httpStatusFor } from "../host-error.js";
import type {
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
  ReauthorizationNeed,
  ReauthorizationReason,
  TransientStatus,
  UnreachableCause,
} from "../capability-authority-contract.js";
import type { AdmittedCapability, DelegationNotEstablishedReason } from "../run-authority-contract.js";
import type { NonEmptyArray } from "../primitives.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const delegatedCapability = (name: string): AdmittedCapability => admitted(name, "delegated");

const AGENT = "agent-SENTINEL-client" as AgentClientId;
const AADSTS_700212 = parseAadstsCode(700212)!;
const MAIL_SEND = delegatedCapability("msgraph:mail.send");
const SITES_READ = delegatedCapability("msgraph:sites.read");

/**
 * The HTTP status a client must receive for each establishment fault, as CT-1
 * states it, keyed by FAULT kind: the expectation spans both production steps
 * (the fault's refusal reason, then the reason's status row), so a wrong row in
 * either fails. window-closed is a 503 outage, never a 504; a custody defect is
 * a 500.
 */
const EXPECTED_STATUS: { readonly [K in EstablishmentFault["kind"]]: number } = {
  "grant-missing": 403,
  unconfigured: 503,
  "federation-rejected": 502,
  "reauthorization-required": 403,
  unreachable: 503,
  "window-closed": 503,
  "custody-defect": 500,
};

/** The status production answers for a fault: the lifecycle's refusal, through the HostError status mapping. */
const statusOf = (fault: EstablishmentFault): number =>
  httpStatusFor({ kind: "run-authority-refused", refusal: runAuthorityRefusalOf(fault) });

// ── Arbitraries ──────────────────────────────────────────────────────────────

const capabilityArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}:[A-Za-z0-9][A-Za-z0-9._-]{0,10}$/).map(delegatedCapability);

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
const rejectionReason: fc.Arbitrary<FederationRejectionReason> = fc.constantFrom(...FEDERATION_REJECTION_REASONS);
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
      .record({ reason: rejectionReason, aadsts: fc.option(fc.integer({ min: 1, max: 9_999_999 }).map(parseAadstsCode), { nil: undefined }) })
      .map(({ reason, aadsts }): AcquisitionFault => ({ kind: "federation-rejected", reason, ...(aadsts === undefined ? {} : { aadsts }) })),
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
  // Entra's refusal may name a claims challenge (ADR-0111); only a refused fault can.
  const challenged = reasons.some((reason) => reason === "refused")
    ? [claimsChallengeArb.map((claims): AcquisitionFault => ({ kind: "reauthorization-required", reason: "refused", claims }))]
    : [];
  return fc.oneof(...settled, ...reauthorization, ...challenged);
};

/** The challenge a fault names: only a refused reauthorization-required names one. */
const claimsNamedBy = (fault: AcquisitionFault | EstablishmentFault) =>
  fault.kind === "reauthorization-required" && fault.reason === "refused" ? fault.claims : undefined;

const appFault = faultOver(["realm", "entra"], []) as fc.Arbitrary<AppAcquisitionFault>;
const delegatedFault = faultOver(["realm", "entra"], ["refused"]) as fc.Arbitrary<DelegatedGrantFault>;
const anyAcquisitionFault = faultOver(["realm", "entra", "custody-store"], REAUTHORIZATION_REASONS);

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

  test("federation-rejected → federation-rejected{reason, aadsts}: Entra's code rides onto the framework cause (#73)", () => {
    expect<unknown>(
      frameworkErrorOf(failed({ kind: "federation-rejected", reason: "audience", aadsts: AADSTS_700212 }), AGENT),
    ).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "federation-rejected", reason: "audience", aadsts: 700212 },
    });
  });

  test("federation-rejected with no code → federation-rejected{reason}, no own aadsts key, even from a fault holding an own undefined", () => {
    for (const fault of [
      { kind: "federation-rejected", reason: "unknown" },
      { kind: "federation-rejected", reason: "unknown", aadsts: undefined } as unknown as AcquisitionFault,
    ] as const) {
      const projected = frameworkErrorOf(failed(fault), AGENT);
      expect(projected.kind === "authority-unavailable" ? Object.keys(projected.cause).sort() : []).toEqual(["kind", "reason"]);
      expect(isFrameworkError(projected)).toBe(true);
    }
  });

  test("reauthorization-required → reauthorization-required{reason}, for every reason (custody-unopenable included, #73)", () => {
    for (const reason of REAUTHORIZATION_REASONS) {
      expect<unknown>(frameworkErrorOf(failed({ kind: "reauthorization-required", reason }), AGENT)).toEqual({
        kind: "authority-unavailable",
        scope: "msgraph:mail.send",
        agentClientId: AGENT,
        cause: { kind: "reauthorization-required", reason },
      });
    }
  });

  test("reauthorization-required{refused} naming a claims challenge → the cause carries it unchanged (ADR-0111)", () => {
    expect<unknown>(frameworkErrorOf(failed({ kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS }), AGENT)).toEqual({
      kind: "authority-unavailable",
      scope: "msgraph:mail.send",
      agentClientId: AGENT,
      cause: { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS },
    });
  });

  test("a refused fault naming no challenge projects a cause with no own claims key", () => {
    const error = frameworkErrorOf(failed({ kind: "reauthorization-required", reason: "refused" }), AGENT);
    if (error.kind !== "authority-unavailable") throw new Error("refused must project to authority-unavailable");
    expect(Object.keys(error.cause)).toEqual(["kind", "reason"]);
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
  test("every fault of every path's subset projects: app, delegated and custody-cell faults alike", async () => {
    for (const subset of [appFault, delegatedFault, anyAcquisitionFault]) {
      await fc.assert(
        fc.property(subset, capabilityArb, (fault, capability) => {
          const error = frameworkErrorOf({ kind: "acquisition-failed", capability, fault }, AGENT);
          expect(["authority-unavailable", "infra-unreachable"]).toContain(error.kind);
        }),
      );
    }
  });

  test("the scope is the faulting requirement's and the agent client is the one passed", async () => {
    await fc.assert(
      fc.property(mintPathFault, (fault) => {
        const error = frameworkErrorOf(fault, AGENT);
        if (error.kind === "infra-unreachable") return;
        expect(error.agentClientId).toBe(AGENT);
        expect(error.scope).toBe(fault.kind === "acquisition-failed" ? fault.capability.name : fault.route.capability);
      }),
    );
  });

  // The framework retries infra-unreachable and never authority-unavailable (retriabilityOf, not exported).
  test("unreachable is the only retriable projection: infra-unreachable exactly for unreachable", async () => {
    await fc.assert(
      fc.property(mintPathFault, (fault) => {
        const unreachable = fault.kind === "acquisition-failed" && fault.fault.kind === "unreachable";
        expect(frameworkErrorOf(fault, AGENT).kind).toBe(unreachable ? "infra-unreachable" : "authority-unavailable");
      }),
      { numRuns: 500 },
    );
  });

  test("an infra-unreachable message is drawn only from the hop, the status digits and fixed lowercase words", async () => {
    await fc.assert(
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

  test("the cause names a claims challenge exactly when the fault did, the same challenge (ADR-0111)", async () => {
    await fc.assert(
      fc.property(mintPathFault, (fault) => {
        const error = frameworkErrorOf(fault, AGENT);
        const named = fault.kind === "acquisition-failed" ? claimsNamedBy(fault.fault) : undefined;
        const carried =
          error.kind === "authority-unavailable" && error.cause.kind === "reauthorization-required" && error.cause.reason === "refused"
            ? error.cause.claims
            : undefined;
        expect(carried).toEqual(named);
        if (named === undefined && error.kind === "authority-unavailable") expect(Object.keys(error.cause)).not.toContain("claims");
      }),
      { numRuns: 500 },
    );
  });

  test("every projection renders through formatFrameworkError with no unrendered field", async () => {
    await fc.assert(
      fc.property(mintPathFault, (fault) => {
        const rendered = formatFrameworkError(frameworkErrorOf(fault, AGENT));
        expect(rendered.length).toBeGreaterThan(0);
        expect(rendered).not.toContain("[object Object]");
        expect(rendered).not.toContain("undefined");
      }),
    );
  });
});

// ── reauthorizationNeedOf ────────────────────────────────────────────────────

describe("reauthorizationNeedOf — the one projection onto ReauthorizationNeed (ADR-0111)", () => {
  const custodyNeedArb: fc.Arbitrary<ReauthorizationNeed> = fc
    .constantFrom(...CUSTODY_REAUTHORIZATION_REASONS)
    .map((reason): ReauthorizationNeed => ({ reason }));
  const needArb: fc.Arbitrary<ReauthorizationNeed> = fc.oneof(
    fc.constant<ReauthorizationNeed>({ reason: "refused" }),
    claimsChallengeArb.map((claims): ReauthorizationNeed => ({ reason: "refused", claims })),
    custodyNeedArb,
  );
  /** A need as its carriers hold it: bare, or under an acquisition fault's or a framework cause's `kind`. */
  const carriedArb = fc.tuple(needArb, fc.boolean()).map(([need, kinded]) => (kinded ? { kind: "reauthorization-required" as const, ...need } : need));
  const claimsOf = (need: ReauthorizationNeed) => (need.reason === "refused" ? need.claims : undefined);

  test("refused with claims keeps them, refused without has no own claims key, and nothing else rides along", async () => {
    await fc.assert(
      fc.property(carriedArb, (carried) => {
        const need = reauthorizationNeedOf(carried);
        expect(need.reason).toBe(carried.reason);
        expect(claimsOf(need)).toBe(claimsOf(carried));
        expect(Object.keys(need).sort()).toEqual(claimsOf(carried) === undefined ? ["reason"] : ["claims", "reason"]);
      }),
    );
  });

  test("a custody reason never carries an own claims key, even from a source that holds one", async () => {
    await fc.assert(
      fc.property(custodyNeedArb, claimsChallengeArb, ({ reason }, claims) => {
        const smuggled = { reason, claims };
        expect(Object.keys(reauthorizationNeedOf(smuggled))).toEqual(["reason"]);
      }),
    );
  });

  test("idempotent: a projected need projects to itself", async () => {
    await fc.assert(
      fc.property(carriedArb, (carried) => {
        const need = reauthorizationNeedOf(carried);
        expect(reauthorizationNeedOf(need)).toEqual(need);
      }),
    );
  });

  test("the framework cause frameworkErrorOf builds is the fault's need under its kind, so a parked status and the cause agree", async () => {
    await fc.assert(
      fc.property(needArb, (need) => {
        const error = frameworkErrorOf(failed({ kind: "reauthorization-required", ...need }), AGENT);
        if (error.kind !== "authority-unavailable" || error.cause.kind !== "reauthorization-required") throw new Error("a re-authorization fault projects to its cause");
        expect(reauthorizationNeedOf(error.cause)).toEqual(reauthorizationNeedOf(need));
        expect(Object.keys(error.cause).sort()).toEqual(["kind", ...Object.keys(reauthorizationNeedOf(need))].sort());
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

  test.each(rows)("%s answers the client its CT-1 HTTP status through the production status mapping", (_label, fault) => {
    expect(statusOf(fault)).toBe(EXPECTED_STATUS[fault.kind]);
  });

  test("reauthorization-required naming a claims challenge → delegation-not-established{refused, claims}, a 403 like any refusal", () => {
    const fault: EstablishmentFault = { kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS };
    expect(runAuthorityRefusalOf(fault)).toEqual({ kind: "delegation-not-established", reason: "refused", claims: CA_CLAIMS });
    expect(statusOf(fault)).toBe(403);
  });

  test("the type keeps the reason per fault kind: a window-closed fault's refusal reason is window-closed", () => {
    const refusal = runAuthorityRefusalOf({ kind: "window-closed" });
    const reason: "window-closed" = refusal.reason;
    expect(reason).toBe("window-closed");
  });
});

describe("runAuthorityRefusalOf — properties", () => {
  test("every establishment fault refuses delegation-not-established and answers its fault kind's CT-1 status", async () => {
    await fc.assert(
      fc.property(establishmentFault, (fault) => {
        expect(runAuthorityRefusalOf(fault).kind).toBe("delegation-not-established");
        expect(statusOf(fault)).toBe(EXPECTED_STATUS[fault.kind]);
      }),
    );
  });

  test("unreachable is the only fault refused as unreachable: window-closed and custody-defect never are (IN-19)", async () => {
    await fc.assert(
      fc.property(establishmentFault, (fault) => {
        expect(runAuthorityRefusalOf(fault).reason === "unreachable").toBe(fault.kind === "unreachable");
      }),
    );
  });

  test("a refusal is one closed reason: no fault field (keys, grants, codes, hops) rides along, only Entra's claims challenge", async () => {
    await fc.assert(
      fc.property(establishmentFault, (fault) => {
        const named = claimsNamedBy(fault);
        expect(Object.keys(runAuthorityRefusalOf(fault)).sort()).toEqual(named === undefined ? ["kind", "reason"] : ["claims", "kind", "reason"]);
      }),
    );
  });

  test("the refusal names the challenge exactly when the fault did, on the refused reason only (ADR-0111)", async () => {
    await fc.assert(
      fc.property(establishmentFault, (fault) => {
        const refusal = runAuthorityRefusalOf(fault);
        const carried = refusal.reason === "refused" ? refusal.claims : undefined;
        expect(carried).toEqual(claimsNamedBy(fault));
      }),
      { numRuns: 500 },
    );
  });
});
