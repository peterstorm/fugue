/**
 * Self-test of the identity fakes every acceptance world shares: the one Entra
 * token endpoint (its grant classification, what each issue records, its
 * refusal of a refresh credential it never issued, tagged and bare values), the
 * observed Redis seam with its one-shot fault, and the tagged audit locator.
 */

import { describe, expect, test } from "bun:test";
import { SignJWT } from "jose";
import {
  ON_BEHALF_OF_GRANT,
  auditPayloadTagged,
  classifyEntraGrant,
  createInMemoryRedis,
  createIssuedTokens,
  entraTokenAnswer,
  issuedOfKind,
  observeRedis,
  oneShotFault,
} from "./identity-fakes.js";
import type { CapturedFormPost, RedisCall } from "./identity-fakes.js";
import { createCredentialLedger } from "./credential-sentinel.js";
import { isRecord, unwrap } from "./parse.js";

const ENDPOINT = "https://login.microsoftonline.com/tenant/oauth2/v2.0/token";

const post = (form: Readonly<Record<string, string>>): CapturedFormPost => ({ url: ENDPOINT, form });

/** An unsigned JWT-shaped user assertion naming `oid`: the endpoint reads its oid claim and never verifies it. */
const userAssertion = (oid: string): Promise<string> =>
  new SignJWT({ oid }).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("self-test-key-of-thirty-two-bytes"));

const issuedValue = (json: unknown, field: "access_token" | "refresh_token"): string => {
  const value = isRecord(json) ? json[field] : undefined;
  if (typeof value !== "string") throw new Error(`the answer carries no ${field}`);
  return value;
};

describe("entraTokenAnswer", () => {
  test("classifies each grant once: T1 with fmi_path, app without, on-behalf-of, refresh; anything else is not a grant", () => {
    expect(classifyEntraGrant({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).toEqual({ grant: "t1", client: "bp", fmiPath: "agent" });
    expect(classifyEntraGrant({ grant_type: "client_credentials", client_id: "agent", scope: "s" })).toEqual({ grant: "app", client: "agent", scope: "s" });
    expect(classifyEntraGrant({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion: "a" })).toEqual({
      grant: "on-behalf-of",
      client: "agent",
      scope: undefined,
      assertion: "a",
    });
    expect(classifyEntraGrant({ grant_type: "refresh_token", client_id: "agent", refresh_token: "r" })).toEqual({
      grant: "refresh",
      client: "agent",
      scope: undefined,
      refreshToken: "r",
    });
    expect(classifyEntraGrant({ grant_type: ON_BEHALF_OF_GRANT, client_id: "agent" })).toBeUndefined();
    expect(classifyEntraGrant({ grant_type: "password" })).toBeUndefined();
  });

  test("tagged (the default): each issue a distinct value recorded in the ledger and the issued store under exactly what it was issued for", async () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued);
    const assertion = await userAssertion("user-oid");

    const t1 = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).json, "access_token");
    const app = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "agent", scope: "graph" })).json, "access_token");
    const obo = answer(post({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion, scope: "graph" })).json;
    const refresh = issuedValue(obo, "refresh_token");
    const redeemed = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: refresh, scope: "graph" })).json;

    expect(issued.get(t1)).toEqual({ grant: "client_credentials", kind: "t1-token", value: t1, client: "bp", fmiPath: "agent" });
    expect(issued.get(app)).toEqual({ grant: "client_credentials", kind: "entra-app-access-token", value: app, client: "agent", scope: "graph" });
    expect(issued.get(issuedValue(obo, "access_token"))).toMatchObject({ grant: "on-behalf-of", kind: "obo-access-token", oid: "user-oid", assertion });
    expect(issued.get(refresh)).toMatchObject({ grant: "on-behalf-of", kind: "refresh-token", oid: "user-oid", assertion });
    expect(issued.get(issuedValue(redeemed, "access_token"))).toMatchObject({ grant: "refresh", kind: "obo-access-token", oid: "user-oid" });
    expect(issued.get(issuedValue(redeemed, "refresh_token"))).toMatchObject({ grant: "refresh", kind: "redeem-refresh-token", oid: "user-oid" });

    const values = [...issued.keys()];
    expect(new Set(values).size).toBe(6);
    for (const token of issued.values()) {
      expect(token.value).not.toBe(ledger.sentinels[token.kind]);
      expect(token.value.startsWith(`${ledger.sentinels[token.kind]}.`)).toBe(true);
      expect(ledger.needles()).toContainEqual({ kind: token.kind, value: token.value });
    }
    expect(issuedOfKind({ issued }, "refresh-token").map((t) => t.value)).toEqual([refresh]);
  });

  test("a refresh presenting anything but a refresh credential this endpoint issued is refused invalid_grant (AADSTS70000) and issues nothing", () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued);
    const app = issuedValue(answer(post({ grant_type: "client_credentials", client_id: "agent" })).json, "access_token");
    const before = issued.size;

    for (const presented of ["never-issued", ledger.sentinels["refresh-token"], app]) {
      const refused = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: presented }));
      expect(refused.status).toBe(400);
      expect(refused.json).toMatchObject({ error: "invalid_grant", error_codes: [70000] });
    }
    expect(issued.size).toBe(before);
  });

  test("bare (opt-in): the same grants and contract, each issue the kind's bare sentinel", async () => {
    const ledger = createCredentialLedger();
    const issued = createIssuedTokens();
    const answer = entraTokenAnswer(ledger, issued, "bare");
    const assertion = await userAssertion("user-oid");

    expect(issuedValue(answer(post({ grant_type: "client_credentials", client_id: "bp", fmi_path: "agent" })).json, "access_token")).toBe(
      ledger.sentinels["t1-token"],
    );
    const obo = answer(post({ grant_type: ON_BEHALF_OF_GRANT, requested_token_use: "on_behalf_of", client_id: "agent", assertion })).json;
    expect(issuedValue(obo, "refresh_token")).toBe(ledger.sentinels["refresh-token"]);
    const redeemed = answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: ledger.sentinels["refresh-token"] })).json;
    expect(issuedValue(redeemed, "refresh_token")).toBe(ledger.sentinels["redeem-refresh-token"]);
    expect(answer(post({ grant_type: "refresh_token", client_id: "agent", refresh_token: "never-issued" })).status).toBe(400);
    // Bare values are the sentinels themselves: the ledger scans for nothing beyond them.
    expect(ledger.needles()).toHaveLength(Object.keys(ledger.sentinels).length);
  });
});

describe("observeRedis", () => {
  test("every method call passes through the interceptor in order with the inner port's own result; a one-shot fault fires once, on its first match", async () => {
    const storage = createInMemoryRedis();
    const calls: RedisCall[] = [];
    const eviction = oneShotFault<string>();
    const redis = observeRedis(storage.redis, async (call, proceed) => {
      calls.push(call);
      const target = call.method === "get" ? eviction.fire((key) => call.args[0] === key) : undefined;
      if (target !== undefined) unwrap(await storage.redis.del(target), "evict");
      return proceed();
    });

    unwrap(await redis.set("k", "v"), "set");
    eviction.arm("k");
    expect(unwrap(await redis.get("other"), "get other")).toBeNull();
    expect(unwrap(await redis.get("k"), "get k")).toBeNull();
    unwrap(await redis.set("k", "v2"), "set again");
    expect(unwrap(await redis.get("k"), "get k again")).toBe("v2");
    expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
      ["set", "k"],
      ["get", "other"],
      ["get", "k"],
      ["set", "k"],
      ["get", "k"],
    ]);
  });
});

describe("auditPayloadTagged", () => {
  const TAG = "hitl-decision";
  const payload = { runId: "run-1", outcome: "accepted" };

  test("finds a call tagged by its method, its camelCase method, a string argument or a top-level payload value, and returns the payload with an outcome", () => {
    expect(auditPayloadTagged({ method: TAG, args: [payload] }, TAG)).toBe(payload);
    expect(auditPayloadTagged({ method: "hitlDecision", args: [payload] }, TAG)).toBe(payload);
    expect(auditPayloadTagged({ method: "info", args: [TAG, { note: "first" }, payload] }, TAG)).toBe(payload);
    const inPayload = { event: TAG, runId: "run-1" };
    expect(auditPayloadTagged({ method: "info", args: ["message", inPayload] }, TAG)).toBe(inPayload);
    expect(auditPayloadTagged({ method: TAG, args: [] }, TAG)).toEqual({});
  });

  test("any other call is not tagged, including a tag nested below the payload's top level", () => {
    expect(auditPayloadTagged({ method: "info", args: ["delegation-reauthorization", payload] }, TAG)).toBeUndefined();
    expect(auditPayloadTagged({ method: "info", args: [{ nested: { event: TAG } }] }, TAG)).toBeUndefined();
  });
});
