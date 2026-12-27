import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { authorizationUrl, newSignInAttempt, parseSignInAttempt, realmCallbackOf, realmSessionOf, tokenRequestOf } from "../sign-in.js";

const CLIENT = { issuer: "https://kc.example/realms/fugue/", clientId: "review-page" };
const REDIRECT = "https://fugue.example/review";

describe("authorizationUrl", () => {
  it("asks the realm for a code bound to the verifier, as RFC 7636 appendix B computes it", async () => {
    const attempt = { state: "s", verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", runId: "run-1" };
    const url = new URL(await authorizationUrl(CLIENT, attempt, REDIRECT, "realm-session"));
    expect(`${url.origin}${url.pathname}`).toBe("https://kc.example/realms/fugue/protocol/openid-connect/auth");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      response_mode: "fragment",
      client_id: "review-page",
      redirect_uri: REDIRECT,
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
  });

  it("never carries the verifier, and asks who is signing in only to switch account", async () => {
    const attempt = newSignInAttempt("run-1", (n) => crypto.getRandomValues(new Uint8Array(n)));
    const url = await authorizationUrl(CLIENT, attempt, REDIRECT, "switch-account");
    expect(url).not.toContain(attempt.verifier);
    expect(new URL(url).searchParams.get("prompt")).toBe("login");
  });
});

describe("newSignInAttempt and parseSignInAttempt", () => {
  const bytesArb = fc.uint8Array({ minLength: 32, maxLength: 32 });

  it("property: an attempt survives the tab's storage, and its verifier is one RFC 7636 allows", async () => {
    await fc.assert(fc.property(bytesArb, fc.string(), (bytes, runId) => {
      const attempt = newSignInAttempt(runId, () => bytes);
      expect(attempt.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
      expect(parseSignInAttempt(JSON.stringify(attempt))).toEqual(attempt);
    }));
  });

  it.each([null, "", "{", "[]", "null", '{"state":"s","verifier":"v"}', '{"state":1,"verifier":"v","runId":"r"}'])("%j holds no attempt", (stored) => {
    expect(parseSignInAttempt(stored)).toBeUndefined();
  });
});

describe("realmCallbackOf", () => {
  it("property: any state and code come back as they were sent", async () => {
    await fc.assert(fc.property(fc.string(), fc.string(), (state, code) => {
      expect(realmCallbackOf(`#${new URLSearchParams({ state, code, session_state: "x" })}`)).toEqual({ kind: "code", state, code });
    }));
  });

  it("an error wins over a code; a fragment without state, or with nothing in it, is no answer", () => {
    expect(realmCallbackOf("#state=s&error=access_denied&code=c")).toEqual({ kind: "refused", state: "s", error: "access_denied" });
    for (const fragment of ["", "#", "#section", "#code=c", "#state=s"]) expect(realmCallbackOf(fragment)).toEqual({ kind: "none" });
  });
});

describe("tokenRequestOf", () => {
  it("proves the code with its verifier, and holds no client secret", () => {
    const { url, form } = tokenRequestOf(CLIENT, { kind: "code", code: "c", verifier: "v", redirectUri: REDIRECT });
    expect(url).toBe("https://kc.example/realms/fugue/protocol/openid-connect/token");
    expect(Object.fromEntries(form)).toEqual({ client_id: "review-page", grant_type: "authorization_code", code: "c", code_verifier: "v", redirect_uri: REDIRECT });
    expect(Object.fromEntries(tokenRequestOf(CLIENT, { kind: "refresh", refreshToken: "r" }).form)).toEqual({
      client_id: "review-page", grant_type: "refresh_token", refresh_token: "r",
    });
  });
});

describe("realmSessionOf", () => {
  it("renews before the token expires; without a lifetime, never of its own accord", () => {
    expect(realmSessionOf({ access_token: "a", refresh_token: "r", expires_in: 300 }, 1_000)).toEqual({ accessToken: "a", refreshToken: "r", renewAtMs: 286_000 });
    expect(realmSessionOf({ access_token: "a" }, 1_000)).toEqual({ accessToken: "a", refreshToken: undefined, renewAtMs: Number.POSITIVE_INFINITY });
  });

  it.each([[undefined], [null], [[]], ["a"], [{}], [{ access_token: "" }], [{ access_token: 1 }]])("%j is no session", (body) => {
    expect(realmSessionOf(body, 0)).toBeUndefined();
  });
});
