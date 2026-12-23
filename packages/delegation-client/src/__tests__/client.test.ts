/**
 * The delegation client over a fake host and a fake token source:
 *
 *   - a delegating DAG: the manifest is read, one user token is asked for the
 *     presentation it names and the realm user's identity, and the run is
 *     posted with both tokens; a finished run answers completed, a HITL run
 *     queued
 *   - a DAG that delegates nothing: no user token is asked, no header sent
 *   - a manifest refusal, a realm token naming no Entra identity, or a token
 *     fault: nothing is posted
 *   - the host's error answer is reported with its kind, message and details
 *   - starting a run accepts a held token; re-authorizing asks for a fresh one
 *   - re-authorization: the run's open block is presented at its endpoint on
 *     the host's own origin; a run not open is never presented a token
 *   - every request omits credentials and refuses redirects, and no fault
 *     carries a token
 *   - the manifest and run-status reads carry the realm token
 *   - a realm token source that fails answers realm-token-unavailable, and
 *     nothing is sent
 *   - an empty, dot-segment or lone-surrogate DAG or run id answers id-invalid
 *     before any token is asked or request sent (`/dags/../manifest` would
 *     resolve elsewhere)
 *   - entraUserToken refuses a blank token
 *   - starting a run: a 200 that is not the host's answer, and a 202 without a
 *     queued run id, are unreadable
 *   - re-authorizing: a token fault posts nothing; a run status the host
 *     refuses is reported as it answered; a 202 without the reauthorized run is
 *     unreadable
 *   - step-up (ADR-0111): a refusal naming claims gets one more fresh token
 *     carrying them and one more post; the block's claims are asked for at
 *     once; a challenge the token already carried, a second refusal (at a run
 *     start or a re-authorization), a refusal naming none, a 403 whose error,
 *     refusal kind or reason is not the step-up's, and a token fault on the
 *     step-up end it
 */

import { describe, expect, test } from "bun:test";
import { createFugueDelegationClient } from "../client.js";
import { entraUserToken } from "../entra.js";
import { nextPresentation, runDelegationOf } from "../requirement.js";
import { err } from "../result.js";
import type { EntraUserTokens, UserTokenRequest } from "../user-tokens.js";
import { CONTEXT_CLAIMS, MFA_CLAIMS } from "./fixtures/claims-challenge.js";
import { awaitingBody, HEADER, jwtOf, manifestWith, refusalBody, STEP_UP_REFUSAL } from "./wire.js";

const TENANT = "3e98947b-7c20-4447-a594-3078a0b728c1";
const AUDIENCE = "e8755d58-c88b-4ecf-a759-50ee22ea3839";
const OID = "0b0e5f6a-1111-4222-8333-944455556666";
const REALM_TOKEN = jwtOf({ sub: "realm-user", entra_oid: OID, entra_tid: TENANT });
const USER_TOKEN = "entra.user.token";
/** The fresh token a step-up's second ask answers, so a test can tell which token a post presented. */
const STEPPED_UP_TOKEN = "entra.stepped-up.token";
const HOST = new URL("https://app.example");

const REQUIRED = { kind: "required", header: HEADER, tenant: TENANT, audience: { kind: "audience", audience: AUDIENCE }, scope: "access_agent" };

type Sent = { readonly url: string; readonly init: RequestInit };
type Reply = { readonly status: number; readonly body: unknown };

/** A host answering by `METHOD path`, a list of replies in turn, recording each request. */
const fakeHost = (replies: Readonly<Record<string, Reply | readonly Reply[]>>) => {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const route = `${init.method} ${new URL(url).pathname}`;
    const turn = sent.filter((s) => `${s.init.method} ${new URL(s.url).pathname}` === route).length;
    sent.push({ url, init });
    const listed = replies[route];
    const reply = Array.isArray(listed) ? (listed as readonly Reply[])[turn] : (listed as Reply | undefined);
    if (reply === undefined) throw new Error(`no reply for ${init.method} ${url}`);
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  return { fetch, sent };
};

type TokenAnswer = Awaited<ReturnType<EntraUserTokens>>;

/** A token source answering `answers` in turn, the last one from then on (USER_TOKEN when none is given), recording each request. */
const tokens = (...answers: readonly TokenAnswer[]) => {
  const asked: UserTokenRequest[] = [];
  const userTokens: EntraUserTokens = async (request) => {
    asked.push(request);
    return answers[Math.min(asked.length, answers.length) - 1] ?? entraUserToken(USER_TOKEN);
  };
  return { userTokens, asked };
};

const clientOver = (replies: Readonly<Record<string, Reply | readonly Reply[]>>, source = tokens(), realmToken = REALM_TOKEN) => {
  const host = fakeHost(replies);
  const client = createFugueDelegationClient({ host: HOST, realmToken: async () => realmToken, userTokens: source.userTokens, fetch: host.fetch });
  return { client, sent: host.sent, asked: source.asked };
};

const headersOf = (sent: Sent | undefined): Record<string, string> => (sent?.init.headers ?? {}) as Record<string, string>;

describe("startRun", () => {
  test("a delegating DAG: one user token for the manifest's presentation and the realm identity, posted beside the realm token", async () => {
    const { client, sent, asked } = clientOver({
      "GET /dags/e2e-sites/manifest": { status: 200, body: manifestWith(REQUIRED) },
      "POST /dags/e2e-sites/run": { status: 200, body: { ok: true, data: { title: "Communication site" }, runId: "run-1" } },
    });
    const started = await client.startRun("e2e-sites", { siteId: "s" });
    expect<unknown>(started).toEqual({ ok: true, value: { kind: "completed", output: { title: "Communication site" }, runId: "run-1" } });
    expect<unknown>(asked).toEqual([
      { presentation: { tenant: TENANT, audience: AUDIENCE, scope: `api://${AUDIENCE}/access_agent` }, identity: { oid: OID, tid: TENANT }, freshness: "cached" },
    ]);
    expect(sent.map((s) => `${s.init.method} ${s.url}`)).toEqual(["GET https://app.example/dags/e2e-sites/manifest", "POST https://app.example/dags/e2e-sites/run"]);
    expect(headersOf(sent[1])).toMatchObject({ Authorization: `Bearer ${REALM_TOKEN}`, [HEADER]: `Bearer ${USER_TOKEN}`, "Content-Type": "application/json" });
    expect(sent[1]?.init.body).toBe(JSON.stringify({ siteId: "s" }));
    expect(headersOf(sent[0])[HEADER]).toBeUndefined();
    expect(headersOf(sent[0])["Authorization"]).toBe(`Bearer ${REALM_TOKEN}`);
  });

  test("a HITL run answers queued with its run id", async () => {
    const { client } = clientOver({
      "GET /dags/review/manifest": { status: 200, body: manifestWith(REQUIRED) },
      "POST /dags/review/run": { status: 202, body: { ok: true, data: { runId: "run-9", status: "queued" }, runId: "run-9" } },
    });
    expect<unknown>(await client.startRun("review", {})).toEqual({ ok: true, value: { kind: "queued", runId: "run-9" } });
  });

  test("a finished run that returned nothing is completed: JSON leaves its `data` out", async () => {
    const { client } = clientOver({
      "GET /dags/quiet/manifest": { status: 200, body: manifestWith({ kind: "refused" }) },
      "POST /dags/quiet/run": { status: 200, body: { ok: true, runId: "run-1" } },
    });
    expect<unknown>(await client.startRun("quiet", {})).toEqual({ ok: true, value: { kind: "completed", output: undefined, runId: "run-1" } });
  });

  test("a DAG that delegates nothing: no user token is asked, no delegated header sent", async () => {
    const { client, sent, asked } = clientOver({
      "GET /dags/app-only/manifest": { status: 200, body: manifestWith({ kind: "refused" }) },
      "POST /dags/app-only/run": { status: 200, body: { ok: true, data: 1 } },
    });
    expect<unknown>(await client.startRun("app-only", {})).toEqual({ ok: true, value: { kind: "completed", output: 1 } });
    expect(asked).toEqual([]);
    expect(headersOf(sent[1])[HEADER]).toBeUndefined();
  });

  test("a manifest refusal, a realm token naming no identity, or a token fault posts nothing", async () => {
    const refused = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith({ kind: "delegation-unconfigured" }) } });
    expect<unknown>(await refused.client.startRun("d", {})).toEqual({ ok: false, error: { kind: "refused-before-run", refusal: { kind: "delegation-unconfigured" } } });
    expect(refused.asked).toEqual([]);

    const anonymous = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) } }, tokens(), jwtOf({ sub: "no-entra" }));
    expect<unknown>(await anonymous.client.startRun("d", {})).toEqual({ ok: false, error: { kind: "realm-token-unreadable", why: "no-entra-identity" } });
    expect(anonymous.asked).toEqual([]);

    const mismatch = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) } }, tokens(err({ kind: "account-mismatch" })));
    expect<unknown>(await mismatch.client.startRun("d", {})).toEqual({ ok: false, error: { kind: "user-token", fault: { kind: "account-mismatch" } } });
    for (const run of [refused, anonymous, mismatch]) expect(run.sent.filter((s) => s.init.method === "POST")).toEqual([]);
  });

  test("the host's refusal is reported with its kind, message and details, never a token", async () => {
    const details = { refusal: { kind: "delegated-token-invalid", check: "audience" } };
    const { client } = clientOver({
      "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) },
      "POST /dags/d/run": { status: 401, body: { ok: false, error: "run-authority-refused", message: "the delegated token was refused (audience)", details } },
    });
    const started = await client.startRun("d", {});
    expect<unknown>(started).toEqual({
      ok: false,
      error: { kind: "host-refused", status: 401, error: "run-authority-refused", message: "the delegated token was refused (audience)", details },
    });
    expect(JSON.stringify(started)).not.toContain(USER_TOKEN);
    expect(JSON.stringify(started)).not.toContain(REALM_TOKEN);
  });

  test("an unreachable host, an unreadable manifest and an answer without the host's error body are named as such", async () => {
    const down = createFugueDelegationClient({ host: HOST, realmToken: async () => REALM_TOKEN, userTokens: tokens().userTokens, fetch: async () => Promise.reject(new TypeError("Failed to fetch")) });
    expect<unknown>(await down.startRun("d", {})).toEqual({ ok: false, error: { kind: "host-unreachable", operation: "read the DAG's manifest", why: "Failed to fetch" } });

    const garbled = clientOver({ "GET /dags/d/manifest": { status: 200, body: { authority: { kind: "brokered" } } } });
    const read = await garbled.client.startRun("d", {});
    expect(read.ok === false && read.error.kind).toBe("answer-unreadable");

    const gateway = clientOver({ "GET /dags/d/manifest": { status: 502, body: "Bad Gateway" } });
    expect<unknown>(await gateway.client.startRun("d", {})).toEqual({
      ok: false,
      error: { kind: "answer-unreadable", operation: "read the DAG's manifest", why: "HTTP 502 without the host's error body" },
    });
  });

  test("ids are path-encoded, and every request omits credentials and refuses redirects", async () => {
    const { client, sent } = clientOver({ "GET /dags/a%2Fb/manifest": { status: 200, body: manifestWith({ kind: "refused" }) }, "POST /dags/a%2Fb/run": { status: 200, body: { ok: true, data: null } } });
    await client.startRun("a/b", {});
    expect(sent.map((s) => new URL(s.url).pathname)).toEqual(["/dags/a%2Fb/manifest", "/dags/a%2Fb/run"]);
    for (const s of sent) expect(s.init).toMatchObject({ credentials: "omit", redirect: "error" });
  });

  test("a realm token source that fails answers realm-token-unavailable, carrying none of its error, and sends nothing", async () => {
    const sent: string[] = [];
    const client = createFugueDelegationClient({
      host: HOST,
      realmToken: async () => Promise.reject(new Error(`refresh failed for ${REALM_TOKEN}`)),
      userTokens: tokens().userTokens,
      fetch: async (url) => {
        sent.push(url);
        return new Response("{}");
      },
    });
    for (const answer of [await client.startRun("d", {}), await client.reauthorize("r")]) {
      expect<unknown>(answer).toEqual({ ok: false, error: { kind: "realm-token-unavailable" } });
    }
    expect(sent).toEqual([]);
  });

  test("an empty or dot-segment id answers id-invalid, and nothing is asked or sent", async () => {
    for (const id of ["", ".", "..", "\uD800"]) {
      const { client, sent, asked } = clientOver({});
      expect<unknown>(await client.startRun(id, {})).toEqual({ ok: false, error: { kind: "id-invalid", which: "dag" } });
      expect<unknown>(await client.reauthorize(id)).toEqual({ ok: false, error: { kind: "id-invalid", which: "run" } });
      expect(sent).toEqual([]);
      expect(asked).toEqual([]);
    }
  });

  test("a 200 that is not the host's answer, and a 202 without a queued run id, are unreadable", async () => {
    for (const [status, body, why] of [
      [200, "<html>gateway page</html>", "200 without the run's output"],
      [202, { ok: true, data: { status: "queued" } }, "202 without a queued run id"],
    ] as const) {
      const { client } = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith({ kind: "refused" }) }, "POST /dags/d/run": { status, body } });
      expect<unknown>(await client.startRun("d", {})).toEqual({ ok: false, error: { kind: "answer-unreadable", operation: "start the run", why } });
    }
  });
});

describe("reauthorize", () => {
  const OPEN = { window: "open", header: HEADER, tenant: TENANT, audience: AUDIENCE, scope: "access_agent", endpoint: "/runs/run-7/delegation" };

  test("an open block's presentation is presented at its endpoint on the host's own origin", async () => {
    const { client, sent, asked } = clientOver({
      "GET /runs/run-7": { status: 200, body: awaitingBody(OPEN) },
      "POST /runs/run-7/delegation": { status: 202, body: { ok: true, data: { runId: "run-7", status: "reauthorized" }, runId: "run-7" } },
    });
    expect<unknown>(await client.reauthorize("run-7")).toEqual({ ok: true, value: { runId: "run-7" } });
    // Fresh: a token held from before the refusal would only be refused again.
    expect<unknown>(asked.map((a) => [a.presentation.scope, a.freshness])).toEqual([[`api://${AUDIENCE}/access_agent`, "fresh"]]);
    expect(sent[1]?.url).toBe("https://app.example/runs/run-7/delegation");
    expect(headersOf(sent[0])["Authorization"]).toBe(`Bearer ${REALM_TOKEN}`);
    expect(headersOf(sent[1])).toMatchObject({ Authorization: `Bearer ${REALM_TOKEN}`, [HEADER]: `Bearer ${USER_TOKEN}` });
  });

  test("a run not awaiting, or past its window, is never presented a token", async () => {
    const running = clientOver({ "GET /runs/r": { status: 200, body: { ok: true, data: { status: "running" } } } });
    expect<unknown>(await running.client.reauthorize("r")).toEqual({ ok: false, error: { kind: "not-reauthorizable", reauthorization: { kind: "not-awaiting", status: "running" } } });
    const closed = clientOver({ "GET /runs/r": { status: 200, body: awaitingBody({ window: "closed" }) } });
    const answer = await closed.client.reauthorize("r");
    expect(answer.ok === false && answer.error.kind).toBe("not-reauthorizable");
    for (const run of [running, closed]) {
      expect(run.asked).toEqual([]);
      expect(run.sent.filter((s) => s.init.method === "POST")).toEqual([]);
    }
  });

  test("a token fault posts nothing", async () => {
    const { client, sent } = clientOver({ "GET /runs/run-7": { status: 200, body: awaitingBody(OPEN) } }, tokens(err({ kind: "interaction-required" })));
    expect<unknown>(await client.reauthorize("run-7")).toEqual({ ok: false, error: { kind: "user-token", fault: { kind: "interaction-required" } } });
    expect(sent.filter((s) => s.init.method === "POST")).toEqual([]);
  });

  test("a run status the host refuses is reported as it answered, and no token is asked", async () => {
    const { client, asked } = clientOver({ "GET /runs/r": { status: 404, body: { ok: false, error: "not-found", message: "no such run" } } });
    expect<unknown>(await client.reauthorize("r")).toEqual({ ok: false, error: { kind: "host-refused", status: 404, error: "not-found", message: "no such run" } });
    expect(asked).toEqual([]);
  });

  test("a 202 without the reauthorized run is unreadable", async () => {
    const { client } = clientOver({
      "GET /runs/run-7": { status: 200, body: awaitingBody(OPEN) },
      "POST /runs/run-7/delegation": { status: 202, body: { ok: true, data: { status: "queued" } } },
    });
    expect<unknown>(await client.reauthorize("run-7")).toEqual({
      ok: false,
      error: { kind: "answer-unreadable", operation: "re-authorize the run", why: "202 without the reauthorized run" },
    });
  });

  test("the host refusing the presentation is reported as it answered", async () => {
    const { client } = clientOver({
      "GET /runs/run-7": { status: 200, body: awaitingBody(OPEN) },
      "POST /runs/run-7/delegation": { status: 403, body: { ok: false, error: "run-authority-refused", message: "not the run's initiator" } },
    });
    expect<unknown>(await client.reauthorize("run-7")).toEqual({
      ok: false,
      error: { kind: "host-refused", status: 403, error: "run-authority-refused", message: "not the run's initiator" },
    });
  });
});

describe("step-up (ADR-0111)", () => {
  const PRESENTATION = { tenant: TENANT, audience: AUDIENCE, scope: `api://${AUDIENCE}/access_agent` };
  const refusedWith = (claims?: string, status = 403): Reply => ({
    status,
    body: refusalBody({ ...STEP_UP_REFUSAL, ...(claims === undefined ? {} : { claims }) }),
  });
  const COMPLETED: Reply = { status: 200, body: { ok: true, data: "done", runId: "run-1" } };
  const REAUTHORIZED: Reply = { status: 202, body: { ok: true, data: { runId: "run-7", status: "reauthorized" } } };
  const OPEN = { window: "open", header: HEADER, tenant: TENANT, audience: AUDIENCE, scope: "access_agent", endpoint: "/runs/run-7/delegation" };
  const posts = (sent: readonly Sent[]) => sent.filter((s) => s.init.method === "POST");

  test("a run start refused with claims asks once for a fresh token carrying them, and starts again presenting that token", async () => {
    const { client, sent, asked } = clientOver(
      { "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) }, "POST /dags/d/run": [refusedWith(MFA_CLAIMS), COMPLETED] },
      tokens(entraUserToken(USER_TOKEN), entraUserToken(STEPPED_UP_TOKEN)),
    );
    expect<unknown>(await client.startRun("d", { a: 1 })).toEqual({ ok: true, value: { kind: "completed", output: "done", runId: "run-1" } });
    expect<unknown>(asked.map((a) => [a.presentation, a.freshness])).toEqual([
      [PRESENTATION, "cached"],
      [{ ...PRESENTATION, claims: MFA_CLAIMS }, "fresh"],
    ]);
    expect(posts(sent).map((s) => s.init.body)).toEqual([JSON.stringify({ a: 1 }), JSON.stringify({ a: 1 })]);
    expect(posts(sent).map((s) => headersOf(s)[HEADER])).toEqual([`Bearer ${USER_TOKEN}`, `Bearer ${STEPPED_UP_TOKEN}`]);
    expect(headersOf(posts(sent)[1])["Authorization"]).toBe(`Bearer ${REALM_TOKEN}`);
  });

  test("a second refusal is the answer: one step-up, never a loop", async () => {
    const { client, sent } = clientOver({
      "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) },
      "POST /dags/d/run": [refusedWith(MFA_CLAIMS), refusedWith(CONTEXT_CLAIMS), COMPLETED],
    });
    const answer = await client.startRun("d", {});
    expect(answer.ok === false && answer.error.kind === "host-refused" && answer.error.status).toBe(403);
    expect(posts(sent)).toHaveLength(2);
  });

  test("a refusal naming no claims, another status, or claims that are not a challenge is reported as it answered", async () => {
    for (const reply of [refusedWith(), refusedWith(MFA_CLAIMS, 401), refusedWith('{"access_token":{"nbf":{"description":"text"}}}')]) {
      const { client, sent, asked } = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) }, "POST /dags/d/run": [reply, COMPLETED] });
      const answer = await client.startRun("d", {});
      expect(answer.ok === false && answer.error.kind).toBe("host-refused");
      expect(posts(sent)).toHaveLength(1);
      expect(asked).toHaveLength(1);
    }
  });

  test.each([
    ["an error that is not run-authority-refused", refusalBody({ ...STEP_UP_REFUSAL, claims: MFA_CLAIMS }, "delegated-token-invalid")],
    ["a refusal of another kind", refusalBody({ ...STEP_UP_REFUSAL, kind: "identity-binding-mismatch", claims: MFA_CLAIMS })],
    ["a refusal for another reason", refusalBody({ ...STEP_UP_REFUSAL, reason: "unreachable", claims: MFA_CLAIMS })],
  ])("a 403 carrying valid claims but %s is no step-up: one post, one token, reported as the host answered", async (_label, body) => {
    const { client, sent, asked } = clientOver({ "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) }, "POST /dags/d/run": [{ status: 403, body }, COMPLETED] });
    const answer = await client.startRun("d", {});
    expect(answer.ok === false && answer.error.kind).toBe("host-refused");
    expect(posts(sent)).toHaveLength(1);
    expect(asked).toHaveLength(1);
    const delegation = runDelegationOf(manifestWith(REQUIRED));
    if (!delegation.ok || delegation.value.kind !== "delegated") throw new Error("the required manifest reads as delegated");
    expect(nextPresentation(delegation.value.presentation, 403, body)).toBeUndefined();
  });

  test("a token fault on the step-up posts nothing more", async () => {
    const { client, sent } = clientOver(
      { "GET /dags/d/manifest": { status: 200, body: manifestWith(REQUIRED) }, "POST /dags/d/run": [refusedWith(MFA_CLAIMS), COMPLETED] },
      tokens(entraUserToken(USER_TOKEN), err({ kind: "redirecting" })),
    );
    expect<unknown>(await client.startRun("d", {})).toEqual({ ok: false, error: { kind: "user-token", fault: { kind: "redirecting" } } });
    expect(posts(sent)).toHaveLength(1);
  });

  test("re-authorization asks at once for the claims the parked run's block names", async () => {
    const { client, asked } = clientOver({ "GET /runs/run-7": { status: 200, body: awaitingBody({ ...OPEN, claims: MFA_CLAIMS }) }, "POST /runs/run-7/delegation": REAUTHORIZED });
    expect<unknown>(await client.reauthorize("run-7")).toEqual({ ok: true, value: { runId: "run-7" } });
    expect<unknown>(asked.map((a) => [a.presentation, a.freshness])).toEqual([[{ ...PRESENTATION, claims: MFA_CLAIMS }, "fresh"]]);
  });

  test("re-authorization refused with the claims it carried ends there; with new claims it steps up once", async () => {
    const same = clientOver({ "GET /runs/run-7": { status: 200, body: awaitingBody({ ...OPEN, claims: MFA_CLAIMS }) }, "POST /runs/run-7/delegation": [refusedWith(MFA_CLAIMS), REAUTHORIZED] });
    const refused = await same.client.reauthorize("run-7");
    expect(refused.ok === false && refused.error.kind).toBe("host-refused");
    expect(posts(same.sent)).toHaveLength(1);

    const other = clientOver(
      { "GET /runs/run-7": { status: 200, body: awaitingBody({ ...OPEN, claims: MFA_CLAIMS }) }, "POST /runs/run-7/delegation": [refusedWith(CONTEXT_CLAIMS), REAUTHORIZED] },
      tokens(entraUserToken(USER_TOKEN), entraUserToken(STEPPED_UP_TOKEN)),
    );
    expect<unknown>(await other.client.reauthorize("run-7")).toEqual({ ok: true, value: { runId: "run-7" } });
    expect<unknown>(other.asked.map((a) => a.presentation.claims)).toEqual([MFA_CLAIMS, CONTEXT_CLAIMS]);
    expect(posts(other.sent).map((s) => headersOf(s)[HEADER])).toEqual([`Bearer ${USER_TOKEN}`, `Bearer ${STEPPED_UP_TOKEN}`]);
    expect(headersOf(posts(other.sent)[1])["Authorization"]).toBe(`Bearer ${REALM_TOKEN}`);
  });

  test("re-authorization refused again after its step-up is the answer: two posts, two tokens, never a third", async () => {
    const { client, sent, asked } = clientOver({
      "GET /runs/run-7": { status: 200, body: awaitingBody(OPEN) },
      "POST /runs/run-7/delegation": [refusedWith(CONTEXT_CLAIMS), refusedWith(MFA_CLAIMS), REAUTHORIZED],
    });
    const answer = await client.reauthorize("run-7");
    expect(answer.ok === false && answer.error.kind === "host-refused" && answer.error.status).toBe(403);
    expect(posts(sent)).toHaveLength(2);
    expect<unknown>(asked.map((a) => [a.presentation.claims, a.freshness])).toEqual([
      [undefined, "fresh"],
      [CONTEXT_CLAIMS, "fresh"],
    ]);
  });
});

describe("entraUserToken", () => {
  test("refuses an empty or whitespace token, keeps any other as it is", () => {
    for (const blank of ["", " ", "\t\n"]) expect<unknown>(entraUserToken(blank)).toEqual({ ok: false, error: { kind: "acquisition-failed", code: "blank-token" } });
    expect<unknown>(entraUserToken(USER_TOKEN)).toEqual({ ok: true, value: USER_TOKEN });
  });
});
