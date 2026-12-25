/**
 * Tests for realm-assertion-mint-http.ts: the agent's federation assertion
 * from the realm token endpoint (AD-4, SC-001, FR-001, FR-003, FR-015).
 *
 * - every realm request is client_credentials AS the agent client, with
 *   scope "entra-exchange <capability>" and no audience parameter (captured
 *   request bodies)
 * - a 2xx assertion is returned only after inspectFederatedAssertion proves
 *   both grants and the exchange audience; otherwise grant-missing
 * - every non-2xx answer and every transport rejection is handed to
 *   classifyTokenEndpointError: the adapter classifies nothing itself
 * - no KEYCLOAK_AGENT_CLIENT_CREDENTIALS entry → unconfigured{absent}, zero egress
 * - an aborted caller signal ends the mint as unreachable{timeout}
 * - the two network failures the classifier cannot tell from an outage (a
 *   non-deadline transport failure, an unreadable answer) are each logged
 *   first, naming the grant and the thrown value's name, never message text
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createAgentClientCredentials } from "../agent-client-credentials.js";
import type { HttpPostResponse } from "../fetch-http-post.js";
import { createHttpRealmAssertionMint } from "../realm-assertion-mint-http.js";
import type { AgentClientId } from "../../domain/auth.js";
import type {
  AppAcquisitionFault,
  FederationGrant,
  OAuthErrorCode,
  TokenEndpointFailure,
} from "../../domain/capability-authority-contract.js";
import { revealSecret } from "../../domain/redacted-secret.js";
import type { AdmittedCapability, TokenEndpointTransport } from "../../domain/run-authority-contract.js";
import type { NonEmptyArray } from "../../domain/primitives.js";
import { classifyTokenEndpointError } from "../../domain/token-endpoint-error.js";
import { hanging, lawlessTransport, liveSignal, rejecting, scriptedTransport, type ScriptedStep } from "./fixtures/scripted-transport.js";
import { ADMITTED_MAIL_SEND, admittedGraphCapability, EXCHANGE_AUDIENCE, jwtOf, realmJwtFor } from "./fixtures/token-request.js";
import { collectLogs } from "./fixtures/log-capture.js";
import type { LogPort } from "../../ports.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const TOKEN_URL = "https://realm.example/realms/fugue/protocol/openid-connect/token";
const AGENT = "fugue-agent-mail" as AgentClientId;
const UNKNOWN_AGENT = "fugue-agent-unknown" as AgentClientId;
/** The agent's realm client secret: it rides in the request body only, never in a log line or a fault. */
const CLIENT_SECRET = "mail-secret-sentinel-3e8b";
const CREDENTIALS = createAgentClientCredentials({
  "fugue-agent-mail": { clientId: "fugue-agent-mail-client", clientSecret: CLIENT_SECRET },
});

const ENTRA_EXCHANGE: FederationGrant = { kind: "entra-exchange" };
const capabilityGrant = (capability: AdmittedCapability): FederationGrant => ({ kind: "capability", capability });
const REQUESTED: NonEmptyArray<FederationGrant> = [ENTRA_EXCHANGE, capabilityGrant(ADMITTED_MAIL_SEND)];

/** The realm's assertion for ADMITTED_MAIL_SEND, in the wire shape the shared fixture builds every realm assertion in. */
const GRANTED = realmJwtFor(ADMITTED_MAIL_SEND);

const minted = (jwt: string): HttpPostResponse => ({
  status: 200,
  json: { access_token: jwt, token_type: "Bearer", expires_in: 300 },
});

/** A fake realm token endpoint: records every request, answers with the scripted step. */
const fakeRealm = (step: ScriptedStep) => scriptedTransport(step);

/** The one place the mint is wired: the realm's token URL and the agents' credentials, over `http`. */
const mintFor = (http: TokenEndpointTransport, logger: LogPort = collectLogs().logger) =>
  createHttpRealmAssertionMint({ tokenUrl: TOKEN_URL, credentials: CREDENTIALS, http, logger });

const mintOver = (http: TokenEndpointTransport, signal: AbortSignal = liveSignal(), logger?: LogPort) =>
  mintFor(http, logger).mintFederationAssertion(AGENT, ADMITTED_MAIL_SEND, signal);

const mintWith = (step: ScriptedStep, signal: AbortSignal = liveSignal()) => {
  const realm = fakeRealm(step);
  return { realm, result: mintOver(realm.http, signal) };
};

/** A transport that breaks its own contract: `post` does whatever `answer` does, typed or not. */
const lawlessRealm = (answer: () => unknown): TokenEndpointTransport => lawlessTransport(answer).http;

const failedOver = async (http: TokenEndpointTransport): Promise<AppAcquisitionFault> => {
  const r = await mintOver(http);
  if (r.ok) throw new Error("expected the mint to fail");
  return r.error;
};

const NETWORK: AppAcquisitionFault = { kind: "unreachable", hop: "realm", cause: { kind: "network" } };

const failedWith = (step: ScriptedStep): Promise<AppAcquisitionFault> => failedOver(fakeRealm(step).http);

const realmClassified = (failure: TokenEndpointFailure): AppAcquisitionFault =>
  classifyTokenEndpointError({ hop: "realm", grant: "client_credentials", requested: REQUESTED, failure });

// ── The request (SC-001, FR-001, FR-003) ─────────────────────────────────────

describe("createHttpRealmAssertionMint — the realm request", () => {
  test("FR-001: one client_credentials POST to the token URL, as the agent client, for entra-exchange and the capability, with no audience", async () => {
    const { realm, result } = mintWith(minted(GRANTED));
    await result;
    expect(realm.calls()).toEqual([
      {
        url: TOKEN_URL,
        form: {
          grant_type: "client_credentials",
          client_id: "fugue-agent-mail-client",
          client_secret: CLIENT_SECRET,
          scope: "entra-exchange msgraph:mail.send",
        },
      },
    ]);
  });

  test("FR-003: no realm request is a token exchange, whatever the capability (every body client_credentials, two grants, no subject)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^msgraph:[a-z]{1,8}\.[a-z]{1,8}$/), async (name) => {
        const realm = fakeRealm(minted(GRANTED));
        await mintFor(realm.http).mintFederationAssertion(AGENT, admittedGraphCapability(name), liveSignal());
        expect(realm.calls()).toHaveLength(1);
        const [post] = realm.calls();
        expect(post?.form.grant_type).toBe("client_credentials");
        expect(post?.form.scope).toBe(`entra-exchange ${name}`);
        expect(Object.keys(post?.form ?? {}).sort()).toEqual(["client_id", "client_secret", "grant_type", "scope"]);
      }),
      { numRuns: 50 },
    );
  });

  test("an agent with no KEYCLOAK_AGENT_CLIENT_CREDENTIALS entry is unconfigured{absent}, with zero egress", async () => {
    const realm = fakeRealm(minted(GRANTED));
    const r = await mintFor(realm.http).mintFederationAssertion(UNKNOWN_AGENT, ADMITTED_MAIL_SEND, liveSignal());
    expect(r).toEqual({
      ok: false,
      error: { kind: "unconfigured", why: "absent", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] },
    });
    expect(realm.calls()).toHaveLength(0);
  });
});

// ── The 2xx assertion (AD-4, AS-003) ─────────────────────────────────────────

describe("createHttpRealmAssertionMint — the minted assertion is inspected before it is returned", () => {
  test("an assertion carrying the exchange audience and both grants is the federated assertion for that capability", async () => {
    const r = await mintWith(minted(GRANTED)).result;
    if (!r.ok) throw new Error(`expected a federated assertion, got ${JSON.stringify(r.error)}`);
    expect(r.value.capability).toBe(ADMITTED_MAIL_SEND);
    expect(revealSecret(r.value.token)).toBe(GRANTED);
    expect(JSON.stringify(r)).not.toContain(GRANTED);
  });

  test("any 2xx status carries the assertion", async () => {
    const r = await mintWith({ status: 201, json: { access_token: GRANTED } }).result;
    expect(r.ok).toBe(true);
  });

  test("AS-003: an assertion without the capability grant is grant-missing naming it, before any Entra egress", async () => {
    const jwt = jwtOf({ aud: [EXCHANGE_AUDIENCE], scope: "entra-exchange" });
    expect(await failedWith(minted(jwt))).toEqual({ kind: "grant-missing", grants: [capabilityGrant(ADMITTED_MAIL_SEND)] });
  });

  test("AS-003: an assertion not audienced for Entra federation is grant-missing naming entra-exchange", async () => {
    const jwt = jwtOf({ aud: ["account"], scope: "entra-exchange msgraph:mail.send" });
    expect(await failedWith(minted(jwt))).toEqual({ kind: "grant-missing", grants: [ENTRA_EXCHANGE] });
  });

  test("AS-003: a 2xx without a usable access_token mints nothing, so it is grant-missing naming every requested grant", async () => {
    for (const json of [{}, { access_token: 42 }, { access_token: "" }, { access_token: null }, { error: "invalid_scope" }]) {
      expect(await failedWith({ status: 200, json })).toEqual({ kind: "grant-missing", grants: REQUESTED });
    }
  });

  test("AS-003: a 2xx whose body is no JSON object (null, an array, a scalar) mints nothing: grant-missing", async () => {
    for (const json of [null, [], [GRANTED], "token", 7, true, undefined]) {
      expect(await failedOver(lawlessRealm(async () => ({ status: 200, json })))).toEqual({ kind: "grant-missing", grants: REQUESTED });
    }
  });
});

// ── Non-2xx answers: the classifier decides (FR-015) ─────────────────────────

describe("createHttpRealmAssertionMint — every non-2xx is handed to classifyTokenEndpointError", () => {
  test.each([
    ["AS-003: 400 invalid_scope", { status: 400, json: { error: "invalid_scope", error_description: "Invalid scopes" } }, { kind: "grant-missing", grants: REQUESTED }],
    ["401 invalid_client", { status: 401, json: { error: "invalid_client" } }, { kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] }],
    ["403 with an unknown error string", { status: 403, json: { error: "too_many_requests" } }, { kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] }],
    ["400 with no body", { status: 400, json: {} }, { kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] }],
    ["302 redirect", { status: 302, json: {} }, { kind: "unconfigured", why: "rejected", keys: ["KEYCLOAK_AGENT_CLIENT_CREDENTIALS"] }],
    ["429", { status: 429, json: { error: "too_many_requests" } }, { kind: "unreachable", hop: "realm", cause: { kind: "status", status: 429 } }],
    ["503", { status: 503, json: { error: "temporarily_unavailable" } }, { kind: "unreachable", hop: "realm", cause: { kind: "status", status: 503 } }],
    ["502 with no body", { status: 502, json: {} }, { kind: "unreachable", hop: "realm", cause: { kind: "status", status: 502 } }],
  ] as const)("%s", async (_label, response, expected) => {
    // The expected rows hold raw status digits; the fault's are TransientStatus brands.
    expect<unknown>(await failedWith(response)).toEqual(expected);
  });

  test("for any non-2xx status and OAuth error, the fault is the classifier's answer for that status and code", async () => {
    const codes = [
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
    ] as const satisfies readonly OAuthErrorCode[];
    const nonSuccess = fc.oneof(fc.integer({ min: 100, max: 199 }), fc.integer({ min: 300, max: 599 }));
    await fc.assert(
      fc.asyncProperty(nonSuccess, fc.option(fc.constantFrom(...codes), { nil: undefined }), async (status, error) => {
        const json = error === undefined ? {} : { error, error_description: "ignored text" };
        const failure: TokenEndpointFailure =
          error === undefined ? { kind: "status", status, errorCodes: [] } : { kind: "status", status, error, errorCodes: [] };
        expect(await failedWith({ status, json })).toEqual(realmClassified(failure));
      }),
      { numRuns: 200 },
    );
  });

  test("a non-2xx whose body is no JSON object is classified by its status alone", async () => {
    for (const json of [null, [], ["invalid_scope"], "invalid_scope", 0, undefined]) {
      for (const status of [400, 401, 503]) {
        expect(await failedOver(lawlessRealm(async () => ({ status, json })))).toEqual(
          realmClassified({ kind: "status", status, errorCodes: [] }),
        );
      }
    }
  });

  test("an error that is no OAuth error code is carried as no code at all", async () => {
    for (const error of ["toString", "__proto__", "INVALID_SCOPE", 400, null, ["invalid_scope"]]) {
      expect(await failedWith({ status: 400, json: { error } })).toEqual(realmClassified({ kind: "status", status: 400, errorCodes: [] }));
    }
  });

  test("no fault carries response text or the agent's client secret", async () => {
    const fault = await failedWith({ status: 400, json: { error: "invalid_scope", error_description: "SECRET-DESCRIPTION" } });
    expect(JSON.stringify(fault)).not.toContain("SECRET-DESCRIPTION");
    expect(JSON.stringify(fault)).not.toContain(CLIENT_SECRET);
  });
});

// ── Transport rejections and the caller's signal ─────────────────────────────

describe("createHttpRealmAssertionMint — transport rejections and the caller's signal", () => {
  test("a request deadline (TimeoutError) is unreachable{realm, timeout}", async () => {
    const reject = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(await failedWith(rejecting(reject))).toEqual({ kind: "unreachable", hop: "realm", cause: { kind: "timeout" } });
  });

  test("an aborted request (AbortError) is unreachable{realm, timeout}", async () => {
    const reject = new DOMException("This operation was aborted", "AbortError");
    expect(await failedWith(rejecting(reject))).toEqual({ kind: "unreachable", hop: "realm", cause: { kind: "timeout" } });
  });

  test("a network failure is unreachable{realm, network}", async () => {
    expect(await failedWith(rejecting(new TypeError("fetch failed")))).toEqual({
      kind: "unreachable",
      hop: "realm",
      cause: { kind: "network" },
    });
  });

  test("a signal aborted before the mint makes zero egress and is unreachable{realm, timeout}", async () => {
    const controller = new AbortController();
    controller.abort();
    const { realm, result } = mintWith(minted(GRANTED), controller.signal);
    expect(await result).toEqual({ ok: false, error: { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } } });
    expect(realm.calls()).toHaveLength(0);
  });

  test("a signal aborted while the realm has not answered ends the mint as unreachable{realm, timeout}", async () => {
    const controller = new AbortController();
    const { realm, result } = mintWith(hanging, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect(await result).toEqual({ ok: false, error: { kind: "unreachable", hop: "realm", cause: { kind: "timeout" } } });
    expect(realm.calls()).toHaveLength(1);
  });

  test("a post that throws synchronously is a transport failure: network, or timeout for a deadline", async () => {
    const throwing = (error: unknown) =>
      lawlessRealm(() => {
        throw error;
      });
    expect(await failedOver(throwing(new TypeError("boom")))).toEqual(NETWORK);
    expect(await failedOver(throwing("not even an error"))).toEqual(NETWORK);
    expect(await failedOver(throwing(new DOMException("deadline", "TimeoutError")))).toEqual({
      kind: "unreachable",
      hop: "realm",
      cause: { kind: "timeout" },
    });
  });

  test("an answer that cannot be read (a throwing status, body or token, no numeric status) is unreachable{realm, network}", async () => {
    const throwingStatus = {
      get status(): number {
        throw new TypeError("status unreadable");
      },
      json: {},
    };
    const throwingBody = {
      status: 200,
      get json(): unknown {
        throw new SyntaxError("body unreadable");
      },
    };
    const throwingToken = {
      status: 200,
      json: {
        get access_token(): string {
          throw new Error("token unreadable");
        },
      },
    };
    const unreadable = [throwingStatus, throwingBody, throwingToken, null, undefined, "200", {}, { status: "200", json: {} }, { status: Number.NaN, json: {} }];
    for (const answer of unreadable) {
      expect(await failedOver(lawlessRealm(async () => answer))).toEqual(NETWORK);
    }
  });

  test("the mint never rejects: whatever the transport resolves, rejects or throws, it settles to a Result", async () => {
    const behaviour = fc.oneof(
      fc.anything().map((value) => () => Promise.resolve(value)),
      fc
        .record({ status: fc.oneof(fc.integer({ min: 100, max: 599 }), fc.anything()), json: fc.anything() })
        .map((value) => () => Promise.resolve(value)),
      fc.anything().map((value) => () => Promise.reject(value)),
      fc.anything().map((value) => (): never => {
        throw value;
      }),
    );
    await fc.assert(
      fc.asyncProperty(behaviour, async (answer) => {
        const r = await mintOver(lawlessRealm(answer));
        expect(typeof r.ok).toBe("boolean");
      }),
      { numRuns: 300 },
    );
  });

  test("an answer that arrives first is kept, and a later abort changes nothing", async () => {
    const controller = new AbortController();
    const { result } = mintWith(minted(GRANTED), controller.signal);
    const r = await result;
    controller.abort();
    expect(r.ok).toBe(true);
  });
});

// ── The two logged network failures (the Entra hop's diagnostics, on the realm hop) ──

describe("createHttpRealmAssertionMint — a network failure the classifier cannot tell from an outage is logged first", () => {
  const loggedMint = async (http: TokenEndpointTransport) => {
    const { logger, logs } = collectLogs();
    const result = await mintOver(http, liveSignal(), logger);
    return { result, logs };
  };

  test("a non-deadline transport failure warns naming the grant and the thrown value's name, never its message", async () => {
    const { result, logs } = await loggedMint(fakeRealm(rejecting(new TypeError("message-sentinel-5e0c"))).http);
    expect(result).toEqual({ ok: false, error: NETWORK });
    expect(logs).toEqual([{ level: "warn", msg: "realm-token-transport-failed", data: { grant: "client_credentials", cause: "TypeError" } }]);
    expect(JSON.stringify(logs)).not.toContain("message-sentinel-5e0c");
    expect(JSON.stringify([logs, result])).not.toContain(CLIENT_SECRET);
  });

  test("a post that throws synchronously is logged like a rejection", async () => {
    const { result, logs } = await loggedMint(
      lawlessRealm(() => {
        throw new RangeError("message-sentinel-0a91");
      }),
    );
    expect(logs).toEqual([{ level: "warn", msg: "realm-token-transport-failed", data: { grant: "client_credentials", cause: "RangeError" } }]);
    expect(JSON.stringify([logs, result])).not.toContain(CLIENT_SECRET);
  });

  test("an answer with no readable status warns naming the grant, never body text", async () => {
    const { result, logs } = await loggedMint(lawlessRealm(async () => ({ status: "200", json: { access_token: "body-sentinel-77aa" } })));
    expect(result).toEqual({ ok: false, error: NETWORK });
    expect(logs).toEqual([{ level: "warn", msg: "realm-token-answer-unreadable", data: { grant: "client_credentials" } }]);
    expect(JSON.stringify(logs)).not.toContain("body-sentinel-77aa");
    expect(JSON.stringify([logs, result])).not.toContain(CLIENT_SECRET);
  });

  test("a 2xx without a usable access_token warns naming the grant and status, never body text, and is still grant-missing", async () => {
    for (const json of [{}, { access_token: "" }, { access_token: 7, error_description: "body-sentinel-3c1d" }]) {
      const { result, logs } = await loggedMint(fakeRealm({ status: 200, json }).http);
      expect(result).toEqual({ ok: false, error: { kind: "grant-missing", grants: REQUESTED } });
      expect(logs).toEqual([{ level: "warn", msg: "realm-token-answer-unminted", data: { grant: "client_credentials", status: 200 } }]);
      expect(JSON.stringify(logs)).not.toContain("body-sentinel-3c1d");
      expect(JSON.stringify(logs)).not.toContain(CLIENT_SECRET);
    }
  });

  test("a deadline, a status failure and a minted assertion log nothing", async () => {
    for (const step of [
      rejecting(new DOMException("deadline", "TimeoutError")),
      { status: 503, json: { error: "temporarily_unavailable" } },
      minted(GRANTED),
    ]) {
      expect((await loggedMint(fakeRealm(step).http)).logs).toEqual([]);
    }
  });

  test("a throwing logger never makes the mint reject", async () => {
    const down = (): never => {
      throw new Error("log down");
    };
    const throwing: LogPort = { info: down, warn: down, error: down };
    expect(await mintOver(fakeRealm(rejecting(new TypeError("x"))).http, liveSignal(), throwing)).toEqual({ ok: false, error: NETWORK });
  });
});
