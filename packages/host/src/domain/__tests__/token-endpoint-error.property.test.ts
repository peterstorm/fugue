/**
 * Property tests for token-endpoint-error.ts: classifyTokenEndpointError, the
 * only reading of a realm or Entra token-endpoint error response (AD-8, IN-2).
 *
 * - total over hop × grant × status × OAuth error × AADSTS codes
 * - 429 and 5xx → unreachable{cause: status} for every hop and grant; a timeout
 *   or a network failure → unreachable with that cause
 * - no settled status (every 4xx included) ever classifies to unreachable (IN-2)
 * - the AD-8 table row by row: realm invalid_scope → grant-missing naming the
 *   requested grants; realm client-authentication refusals → unconfigured{rejected};
 *   AADSTS 70021/700211/700212/700213 → federation-rejected; AADSTS 65001/82014
 *   on on-behalf-of or refresh → unconfigured{delegated-permission-consent} whatever the
 *   error string (D8 b); AADSTS 7000110 on refresh →
 *   reauthorization-required{refused} whatever the error string (ADR-0133);
 *   invalid_grant, interaction_required, consent_required
 *   on on-behalf-of or refresh → reauthorization-required{refused};
 *   invalid_client, unauthorized_client, unsupported_grant_type, invalid_resource
 *   on on-behalf-of or refresh → client_credentials' Entra answer,
 *   federation-rejected{unknown}
 * - the explicit default row per hop × grant (IN-2)
 * - a client_credentials response never classifies to reauthorization-required
 * - no input reaches the fault but closed vocabulary, the requested grants and
 *   the copied status and AADSTS digits
 * - Entra's claims challenge (ADR-0111) reaches the fault on exactly the
 *   on-behalf-of and refresh reauthorization-required{refused} rows, as Entra
 *   gave it; every other row drops it, and a response naming none never
 *   carries one
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { admitted } from "./fixtures/capabilities.js";
import { CA_CLAIMS, claimsChallengeArb } from "./fixtures/claims-challenge.js";
import type {
  AppAcquisitionFault,
  DelegatedGrantFault,
  FederationGrant,
  OAuthErrorCode,
  TokenEndpointErrorResponse,
  TokenEndpointFailure,
} from "../capability-authority-contract.js";
import type { NonEmptyArray } from "../primitives.js";
import { classifyTokenEndpointError } from "../token-endpoint-error.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const MAIL_SEND = admitted("msgraph:mail.send");
const BOTH_GRANTS: NonEmptyArray<FederationGrant> = [{ kind: "entra-exchange" }, { kind: "capability", capability: MAIL_SEND }];

const OAUTH_ERRORS: readonly OAuthErrorCode[] = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_resource",
  "access_denied",
  "interaction_required",
  "consent_required",
  "login_required",
  "temporarily_unavailable",
  "server_error",
];

const FEDERATION_ROWS = [
  { code: 70021, reason: "unknown" },
  { code: 700211, reason: "issuer" },
  { code: 700212, reason: "audience" },
  { code: 700213, reason: "subject" },
] as const;
const FEDERATION_CODES: readonly number[] = FEDERATION_ROWS.map((row) => row.code);
const CONSENT_CODES = [65001, 82014] as const;
/** Entra refusing a refresh credential issued to another client: what a run gets after its agent's identity changed. */
const OTHER_CLIENT_CODE = 7000110;
const LISTED_CODES: readonly number[] = [...FEDERATION_CODES, ...CONSENT_CODES, OTHER_CLIENT_CODE];
const REAUTHORIZATION_ERRORS = ["invalid_grant", "interaction_required", "consent_required"] as const;
/**
 * Entra refusing the request itself (the client's assertion, its right to the
 * grant, the grant type, or the resource it named), which no re-authorization fixes.
 */
const CLIENT_FAULT_ERRORS = ["invalid_client", "unauthorized_client", "unsupported_grant_type", "invalid_resource"] as const;

// ── Arbitraries ──────────────────────────────────────────────────────────────

const capabilityName = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}:[A-Za-z0-9][A-Za-z0-9._-]{0,10}$/);
const capabilityArb = capabilityName.map(admitted);
const requestedArb: fc.Arbitrary<NonEmptyArray<FederationGrant>> = capabilityArb.chain((capability) =>
  fc.constantFrom<NonEmptyArray<FederationGrant>>(
    [{ kind: "entra-exchange" }, { kind: "capability", capability }],
    [{ kind: "entra-exchange" }],
    [{ kind: "capability", capability }],
  ),
);

/** Every non-2xx status: the classifier's whole status domain, partitioned below into transient and settled. */
const nonSuccessStatus = fc.integer({ min: 100, max: 599 }).filter((status) => status < 200 || status > 299);
const transientStatus = fc.oneof(fc.constant(429), fc.integer({ min: 500, max: 599 }));
/** Every non-2xx status that is a settled answer: 1xx, 3xx and every 4xx but 429 (the non-2xx statuses that are not transient). */
const settledStatus = nonSuccessStatus.filter((status) => status !== 429 && status < 500);
const clientErrorStatus = fc.integer({ min: 400, max: 499 }).filter((status) => status !== 429);

const oauthError = fc.option(fc.constantFrom(...OAUTH_ERRORS), { nil: undefined });
const unlistedCode = fc.integer({ min: 1, max: 99_999_999 }).filter((code) => !LISTED_CODES.includes(code));
const anyCode = fc.oneof(fc.constantFrom(...LISTED_CODES), unlistedCode);
/** Up to three AADSTS codes, none of them listed: codes that leave a response on its error-string row. */
const unlistedCodes = fc.array(unlistedCode, { maxLength: 3 });
/** Up to three AADSTS codes, none of them a federation code (a consent code may be among them). */
const nonFederationCodes = fc.array(
  anyCode.filter((code) => !FEDERATION_CODES.includes(code)),
  { maxLength: 3 },
);
/** Raw `errorCodes` digits that are no AADSTS code: zero, negative, fractional, non-finite, beyond a safe integer. */
const notACode = fc.oneof(
  fc.integer({ min: -99_999_999, max: 0 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2),
);

type StatusFailure = Extract<TokenEndpointFailure, { readonly kind: "status" }>;

const statusFailure = (
  status: fc.Arbitrary<number>,
  error: fc.Arbitrary<OAuthErrorCode | undefined> = oauthError,
  errorCodes: fc.Arbitrary<readonly number[]> = fc.array(anyCode, { maxLength: 4 }),
): fc.Arbitrary<StatusFailure> =>
  fc.record({ status, error, errorCodes }).map(({ status, error, errorCodes }) =>
    error === undefined ? { kind: "status", status, errorCodes } : { kind: "status", status, error, errorCodes },
  );

const transportFailure: fc.Arbitrary<TokenEndpointFailure> = fc.constantFrom<TokenEndpointFailure>(
  { kind: "timeout" },
  { kind: "network" },
);
const anyFailure: fc.Arbitrary<TokenEndpointFailure> = fc.oneof(
  statusFailure(nonSuccessStatus),
  transportFailure,
);

type AppResponse = TokenEndpointErrorResponse<"client_credentials">;
type DelegatedResponse = TokenEndpointErrorResponse<"on-behalf-of" | "refresh">;

const realmResponse = (failure: fc.Arbitrary<TokenEndpointFailure>): fc.Arbitrary<AppResponse> =>
  fc.record({ requested: requestedArb, failure }).map(({ requested, failure }) => ({
    hop: "realm",
    grant: "client_credentials",
    requested,
    failure,
  }));
const entraAppResponse = (failure: fc.Arbitrary<TokenEndpointFailure>): fc.Arbitrary<AppResponse> =>
  failure.map((f) => ({ hop: "entra", grant: "client_credentials", failure: f }));
const delegatedResponse = (
  failure: fc.Arbitrary<TokenEndpointFailure>,
  grants: readonly ("on-behalf-of" | "refresh")[] = ["on-behalf-of", "refresh"],
): fc.Arbitrary<DelegatedResponse> =>
  fc.record({ grant: fc.constantFrom(...grants), failure }).map(({ grant, failure }) => ({ hop: "entra", grant, failure }));

type AnyResponse = { readonly app: AppResponse } | { readonly delegated: DelegatedResponse };
const anyResponse = (failure: fc.Arbitrary<TokenEndpointFailure>): fc.Arbitrary<AnyResponse> =>
  fc.oneof(
    realmResponse(failure).map((app) => ({ app })),
    entraAppResponse(failure).map((app) => ({ app })),
    delegatedResponse(failure).map((delegated) => ({ delegated })),
  );

/** Each overload called with its own grant, as the two HTTP adapters call it. */
const classify = (response: AnyResponse): AppAcquisitionFault | DelegatedGrantFault =>
  "app" in response ? classifyTokenEndpointError(response.app) : classifyTokenEndpointError(response.delegated);
const hopOf = (response: AnyResponse): "realm" | "entra" => ("app" in response ? response.app.hop : response.delegated.hop);

// ── Transient answers ────────────────────────────────────────────────────────

describe("classifyTokenEndpointError — transient answers", () => {
  test("429 and every 5xx classify to unreachable{cause: status} carrying that status, for every hop and grant, whatever the codes", async () => {
    await fc.assert(
      fc.property(transientStatus.chain((status) =>
        anyResponse(statusFailure(fc.constant(status))).map((response) => ({ status, response })),
      ), ({ status, response }) => {
        expect<unknown>(classify(response)).toEqual({
          kind: "unreachable",
          hop: hopOf(response),
          cause: { kind: "status", status },
        });
      }),
    );
  });

  test("a timeout and a network failure classify to unreachable with that cause, for every hop and grant", async () => {
    await fc.assert(
      fc.property(anyResponse(transportFailure), (response) => {
        const failure = "app" in response ? response.app.failure : response.delegated.failure;
        expect<unknown>(classify(response)).toEqual({ kind: "unreachable", hop: hopOf(response), cause: failure });
      }),
    );
  });

  test("IN-2: no settled status (every 4xx but 429 included) ever classifies to unreachable", async () => {
    await fc.assert(
      fc.property(anyResponse(statusFailure(settledStatus)), (response) => {
        expect<unknown>(classify(response).kind).not.toBe("unreachable");
      }),
      { numRuns: 500 },
    );
  });

  test("IN-2: a 4xx with an unlisted error and unlisted AADSTS codes is a settled answer at every hop and grant", async () => {
    await fc.assert(
      fc.property(
        anyResponse(statusFailure(clientErrorStatus, oauthError, unlistedCodes)),
        (response) => {
          expect<unknown>(classify(response).kind).not.toBe("unreachable");
        },
      ),
    );
  });
});

// ── The realm hop (client_credentials only) ──────────────────────────────────

describe("classifyTokenEndpointError — realm rows", () => {
  test("realm invalid_scope classifies to grant-missing naming exactly the requested grants, whatever the AADSTS codes", async () => {
    await fc.assert(
      fc.property(
        requestedArb,
        statusFailure(settledStatus, fc.constant("invalid_scope")),
        (requested, failure) => {
          expect<unknown>(classifyTokenEndpointError({ hop: "realm", grant: "client_credentials", requested, failure })).toEqual({
            kind: "grant-missing",
            grants: requested,
          });
        },
      ),
    );
  });

  test("every other settled realm answer (invalid_client, 401, unlisted) is unconfigured{KEYCLOAK_AGENT_CLIENT_CREDENTIALS, rejected}", async () => {
    await fc.assert(
      fc.property(
        requestedArb,
        statusFailure(settledStatus, oauthError.filter((e) => e !== "invalid_scope")),
        (requested, failure) => {
          expect<unknown>(classifyTokenEndpointError({ hop: "realm", grant: "client_credentials", requested, failure })).toEqual({
            kind: "unconfigured",
            why: "rejected",
            keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"],
          });
        },
      ),
    );
  });

  test.each([
    ["invalid_client 401", { kind: "status", status: 401, error: "invalid_client", errorCodes: [] }],
    ["unauthorized_client 400", { kind: "status", status: 400, error: "unauthorized_client", errorCodes: [] }],
    ["a bare 403", { kind: "status", status: 403, errorCodes: [] }],
    ["AADSTS700211 at the realm is not read", { kind: "status", status: 400, error: "invalid_request", errorCodes: [700211] }],
  ] as const)("realm %s → unconfigured{rejected}", (_label, failure) => {
    expect<unknown>(
      classifyTokenEndpointError({ hop: "realm", grant: "client_credentials", requested: BOTH_GRANTS, failure }),
    ).toEqual({ kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] });
  });
});

// ── The Entra hop ────────────────────────────────────────────────────────────

describe("classifyTokenEndpointError — Entra rows", () => {
  for (const row of FEDERATION_ROWS) {
    test(`AADSTS${row.code} classifies to federation-rejected{${row.reason}} carrying the code, for every Entra grant and error string`, async () => {
      const codes = fc
        .tuple(nonFederationCodes, fc.nat())
        .map(([others, at]) => {
          const position = at % (others.length + 1);
          return [...others.slice(0, position), row.code, ...others.slice(position)];
        });
      const failure = statusFailure(settledStatus, oauthError, codes);
      await fc.assert(
        fc.property(fc.oneof(entraAppResponse(failure).map((app) => ({ app })), delegatedResponse(failure).map((delegated) => ({ delegated }))), (response) => {
          expect<unknown>(classify(response)).toEqual({ kind: "federation-rejected", reason: row.reason, aadsts: row.code });
        }),
      );
    });
  }

  test("the first federation code in the response decides the reason", () => {
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "client_credentials",
        failure: { kind: "status", status: 400, error: "invalid_client", errorCodes: [700213, 700211] },
      }),
    ).toEqual({ kind: "federation-rejected", reason: "subject", aadsts: 700213 });
  });

  test("D8 b: AADSTS 65001 and 82014 on on-behalf-of or refresh classify to unconfigured{delegated-permission-consent, rejected} whatever the error string", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...CONSENT_CODES),
        fc.constantFrom<"on-behalf-of" | "refresh">("on-behalf-of", "refresh"),
        statusFailure(settledStatus, oauthError, nonFederationCodes),
        (consent, grant, failure) => {
          expect<unknown>(
            classifyTokenEndpointError({
              hop: "entra",
              grant,
              failure: { ...failure, errorCodes: [...failure.errorCodes, consent] },
            }),
          ).toEqual({ kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] });
        },
      ),
    );
  });

  test("the consent code row is matched before the error-string row: 65001 with invalid_grant on on-behalf-of is unconfigured, not refused", () => {
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "on-behalf-of",
        failure: { kind: "status", status: 400, error: "invalid_grant", errorCodes: [65001] },
      }),
    ).toEqual({ kind: "unconfigured", why: "rejected", keys: ["delegated-permission-consent"] });
  });

  test("the consent codes are delegated rows only: on refresh too they are the operator's consent, never a re-authorization; on client_credentials federation-rejected{unknown}", () => {
    for (const code of CONSENT_CODES) {
      const failure = { kind: "status", status: 400, error: "invalid_request", errorCodes: [code] } as const;
      expect<unknown>(classifyTokenEndpointError({ hop: "entra", grant: "refresh", failure })).toEqual({
        kind: "unconfigured",
        why: "rejected",
        keys: ["delegated-permission-consent"],
      });
      expect<unknown>(classifyTokenEndpointError({ hop: "entra", grant: "client_credentials", failure })).toEqual({
        kind: "federation-rejected",
        reason: "unknown",
        aadsts: code,
      });
    }
  });

  test("ADR-0133: AADSTS7000110 on refresh classifies to reauthorization-required{refused} whatever the error string, with the claims challenge if any", async () => {
    await fc.assert(
      fc.property(
        statusFailure(settledStatus, oauthError, unlistedCodes),
        fc.option(claimsChallengeArb, { nil: undefined }),
        (failure, claims) => {
          const challenge = claims === undefined ? {} : { claims };
          expect<unknown>(
            classifyTokenEndpointError({
              hop: "entra",
              grant: "refresh",
              failure: { ...failure, errorCodes: [...failure.errorCodes, OTHER_CLIENT_CODE], ...challenge },
            }),
          ).toEqual({ kind: "reauthorization-required", reason: "refused", ...challenge });
        },
      ),
    );
  });

  test("AADSTS7000110 on on-behalf-of or client_credentials stays the client's fault: neither spends a refresh credential", () => {
    const failure = { kind: "status", status: 401, error: "invalid_client", errorCodes: [OTHER_CLIENT_CODE] } as const;
    const clientFault = { kind: "federation-rejected", reason: "unknown", aadsts: OTHER_CLIENT_CODE };
    expect<unknown>(classifyTokenEndpointError({ hop: "entra", grant: "on-behalf-of", failure })).toEqual(clientFault);
    expect<unknown>(classifyTokenEndpointError({ hop: "entra", grant: "client_credentials", failure })).toEqual(clientFault);
  });

  test("invalid_grant, interaction_required and consent_required on on-behalf-of or refresh classify to reauthorization-required{refused}", async () => {
    await fc.assert(
      fc.property(
        delegatedResponse(
          statusFailure(
            settledStatus,
            fc.constantFrom(...REAUTHORIZATION_ERRORS),
            unlistedCodes,
          ),
        ),
        (response) => {
          expect<unknown>(classifyTokenEndpointError(response)).toEqual({ kind: "reauthorization-required", reason: "refused" });
        },
      ),
    );
  });

  test("IN-2 default rows: an unlisted settled Entra answer is federation-rejected{unknown} on client_credentials and refused on on-behalf-of and refresh", async () => {
    const unlisted = statusFailure(settledStatus, oauthError, unlistedCodes);
    await fc.assert(
      fc.property(unlisted, (failure) => {
        const app = classifyTokenEndpointError({ hop: "entra", grant: "client_credentials", failure });
        const [first] = failure.errorCodes;
        expect<unknown>(app).toEqual(
          first === undefined
            ? { kind: "federation-rejected", reason: "unknown" }
            : { kind: "federation-rejected", reason: "unknown", aadsts: first },
        );
      }),
    );
    await fc.assert(
      fc.property(
        delegatedResponse(
          statusFailure(
            settledStatus,
            oauthError.filter(
              (e) => e === undefined || ![...REAUTHORIZATION_ERRORS, ...CLIENT_FAULT_ERRORS].some((listed) => listed === e),
            ),
            unlistedCodes,
          ),
        ),
        (response) => {
          expect<unknown>(classifyTokenEndpointError(response)).toEqual({ kind: "reauthorization-required", reason: "refused" });
        },
      ),
    );
  });

  test("invalid_client, unauthorized_client, unsupported_grant_type and invalid_resource on on-behalf-of or refresh are the client_credentials Entra answer, federation-rejected{unknown} with the first AADSTS code, never refused", async () => {
    await fc.assert(
      fc.property(
        delegatedResponse(statusFailure(settledStatus, fc.constantFrom(...CLIENT_FAULT_ERRORS), unlistedCodes)),
        (response) => {
          const delegated = classifyTokenEndpointError(response);
          expect<unknown>(delegated).toEqual(classifyTokenEndpointError({ ...response, grant: "client_credentials" }));
          const failure = response.failure;
          const [first] = failure.kind === "status" ? failure.errorCodes : [];
          expect<unknown>(delegated).toEqual(
            first === undefined
              ? { kind: "federation-rejected", reason: "unknown" }
              : { kind: "federation-rejected", reason: "unknown", aadsts: first },
          );
        },
      ),
    );
    // AADSTS7000215, an invalid client secret, as Entra answers it: the code stays visible to the operator.
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "on-behalf-of",
        failure: { kind: "status", status: 401, error: "invalid_client", errorCodes: [7000215] },
      }),
    ).toEqual({ kind: "federation-rejected", reason: "unknown", aadsts: 7000215 });
    // AADSTS500011 (the resource principal is not in the tenant) and AADSTS70003 (the grant type
    // is not supported for the app): host configuration, which no user's re-authorization changes.
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "on-behalf-of",
        failure: { kind: "status", status: 400, error: "invalid_resource", errorCodes: [500011] },
      }),
    ).toEqual({ kind: "federation-rejected", reason: "unknown", aadsts: 500011 });
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "refresh",
        failure: { kind: "status", status: 400, error: "unsupported_grant_type", errorCodes: [70003] },
      }),
    ).toEqual({ kind: "federation-rejected", reason: "unknown", aadsts: 70003 });
  });

  test("AADSTS codes are parsed: an entry that is no positive safe integer is never copied, and the first code that is rides the default row", async () => {
    await fc.assert(
      fc.property(
        settledStatus,
        oauthError,
        fc.array(notACode, { minLength: 1, maxLength: 3 }),
        fc.option(unlistedCode, { nil: undefined }),
        (status, error, junk, code) => {
          const errorCodes = code === undefined ? junk : [...junk, code];
          const failure: StatusFailure =
            error === undefined ? { kind: "status", status, errorCodes } : { kind: "status", status, error, errorCodes };
          expect<unknown>(classifyTokenEndpointError({ hop: "entra", grant: "client_credentials", failure })).toEqual(
            code === undefined
              ? { kind: "federation-rejected", reason: "unknown" }
              : { kind: "federation-rejected", reason: "unknown", aadsts: code },
          );
        },
      ),
    );
  });

  test("a code that is not one does not hide the federation code after it", () => {
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "refresh",
        failure: { kind: "status", status: 400, error: "invalid_request", errorCodes: [-700211, 700211.5, Number.NaN, 700212] },
      }),
    ).toEqual({ kind: "federation-rejected", reason: "audience", aadsts: 700212 });
  });
});

// ── Claims challenge (ADR-0111) ──────────────────────────────────────────────

/** A settled status failure naming a claims challenge, on any row of the table. */
const challengedFailure = (error: fc.Arbitrary<OAuthErrorCode | undefined> = oauthError) =>
  fc
    .record({ failure: statusFailure(settledStatus, error), claims: claimsChallengeArb })
    .map(({ failure, claims }) => ({ failure: { ...failure, claims }, claims }));

/** The challenge a fault carries: only a refused reauthorization-required can carry one. */
const claimsOfFault = (fault: AppAcquisitionFault | DelegatedGrantFault) =>
  fault.kind === "reauthorization-required" && fault.reason === "refused" ? fault.claims : undefined;

describe("classifyTokenEndpointError — claims challenge (ADR-0111)", () => {
  test("on on-behalf-of and refresh, the challenge reaches the fault exactly when the row is reauthorization-required{refused}, as Entra gave it", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<"on-behalf-of" | "refresh">("on-behalf-of", "refresh"),
        challengedFailure(),
        (grant, { failure, claims }) => {
          const fault = classifyTokenEndpointError({ hop: "entra", grant, failure });
          const { claims: _named, ...unchallenged } = failure;
          const withoutClaims = classifyTokenEndpointError({ hop: "entra", grant, failure: unchallenged });
          if (fault.kind === "reauthorization-required") {
            expect<unknown>(fault).toEqual({ kind: "reauthorization-required", reason: "refused", claims });
          } else {
            expect(Object.keys(fault)).not.toContain("claims");
            expect<unknown>(fault).toEqual(withoutClaims);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  test("the challenge never rides a federation, consent or client-fault row on a delegated grant", async () => {
    const federation = fc
      .record({ code: fc.constantFrom(...FEDERATION_CODES), challenged: challengedFailure() })
      .map(({ code, challenged }) => ({ ...challenged.failure, errorCodes: [code] }));
    const consent = fc
      .record({ code: fc.constantFrom(...CONSENT_CODES), challenged: challengedFailure(fc.constantFrom(...REAUTHORIZATION_ERRORS)) })
      .map(({ code, challenged }) => ({ ...challenged.failure, errorCodes: [code] }));
    const clientFault = challengedFailure(fc.constantFrom(...CLIENT_FAULT_ERRORS)).map(({ failure }) => ({ ...failure, errorCodes: [] }));
    await fc.assert(
      fc.property(
        fc.constantFrom<"on-behalf-of" | "refresh">("on-behalf-of", "refresh"),
        fc.oneof(federation, consent, clientFault),
        (grant, failure) => {
          const fault = classifyTokenEndpointError({ hop: "entra", grant, failure });
          expect(fault.kind).not.toBe("reauthorization-required");
          expect(Object.keys(fault)).not.toContain("claims");
        },
      ),
    );
  });

  test("a client_credentials response drops the challenge at either hop", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          challengedFailure().chain(({ failure }) => realmResponse(fc.constant(failure))),
          challengedFailure().chain(({ failure }) => entraAppResponse(fc.constant(failure))),
        ),
        (response) => {
          expect(Object.keys(classifyTokenEndpointError(response))).not.toContain("claims");
        },
      ),
    );
  });

  test("a response naming no challenge never classifies to a fault carrying one, nor an own claims key", async () => {
    await fc.assert(
      fc.property(anyResponse(anyFailure), (response) => {
        const fault = classify(response);
        expect(claimsOfFault(fault)).toBeUndefined();
        expect(Object.keys(fault)).not.toContain("claims");
      }),
      { numRuns: 500 },
    );
  });

  test("Entra's step-up answer to an on-behalf-of exchange: interaction_required, AADSTS50076, the policy's claims", () => {
    expect<unknown>(
      classifyTokenEndpointError({
        hop: "entra",
        grant: "on-behalf-of",
        failure: { kind: "status", status: 400, error: "interaction_required", errorCodes: [50076], claims: CA_CLAIMS },
      }),
    ).toEqual({ kind: "reauthorization-required", reason: "refused", claims: CA_CLAIMS });
  });
});

// ── Totality and closure ─────────────────────────────────────────────────────

/** Every leaf of a value that the predicate selects, depth first: one walk for every leaf type. */
const leavesOf = <T>(value: unknown, isLeaf: (v: unknown) => v is T): readonly T[] => {
  if (isLeaf(value)) return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap((child) => leavesOf(child, isLeaf));
};
const isStringLeaf = (v: unknown): v is string => typeof v === "string";
const isNumberLeaf = (v: unknown): v is number => typeof v === "number";

/** The fault vocabulary: kinds, whys, reasons, hops, closed keys and grant kinds. */
const CLOSED_WORDS: ReadonlySet<string> = new Set([
  "grant-missing",
  "unconfigured",
  "federation-rejected",
  "reauthorization-required",
  "unreachable",
  "absent",
  "rejected",
  "issuer",
  "subject",
  "audience",
  "unknown",
  "refused",
  "realm",
  "entra",
  "status",
  "timeout",
  "network",
  "KEYCLOAK_AGENT_CLIENT_CREDENTIALS",
  "delegated-permission-consent",
  "entra-exchange",
  "capability",
  "graph",
]);

describe("classifyTokenEndpointError — totality and closure", () => {
  test("a client_credentials response never classifies to reauthorization-required, at either hop", async () => {
    await fc.assert(
      fc.property(fc.oneof(realmResponse(anyFailure), entraAppResponse(anyFailure)), (response) => {
        expect<unknown>(classifyTokenEndpointError(response).kind).not.toBe("reauthorization-required");
      }),
      { numRuns: 500 },
    );
  });

  test("total: every response classifies to a fault of its grant's subset, at the response's hop when unreachable", async () => {
    await fc.assert(
      fc.property(anyResponse(anyFailure), (response) => {
        const fault = classify(response);
        expect(["grant-missing", "unconfigured", "federation-rejected", "reauthorization-required", "unreachable"]).toContain(fault.kind);
        if (fault.kind === "unreachable") expect(fault.hop).toBe(hopOf(response));
        if (fault.kind === "grant-missing") expect(hopOf(response)).toBe("realm");
      }),
      { numRuns: 500 },
    );
  });

  test("no input reaches the fault but closed vocabulary, the requested capability names, the status and the AADSTS codes", async () => {
    await fc.assert(
      fc.property(anyResponse(anyFailure), (response) => {
        const fault = classify(response);
        const requestedNames: readonly string[] =
          "app" in response && response.app.hop === "realm"
            ? response.app.requested.flatMap((grant) => (grant.kind === "capability" ? [grant.capability.name] : []))
            : [];
        for (const leaf of leavesOf(fault, isStringLeaf)) {
          expect(CLOSED_WORDS.has(leaf) || requestedNames.includes(leaf)).toBe(true);
        }
        const failure = "app" in response ? response.app.failure : response.delegated.failure;
        const copied = failure.kind === "status" ? [failure.status, ...failure.errorCodes] : [];
        for (const leaf of leavesOf(fault, isNumberLeaf)) expect(copied).toContain(leaf);
      }),
      { numRuns: 500 },
    );
  });
});
