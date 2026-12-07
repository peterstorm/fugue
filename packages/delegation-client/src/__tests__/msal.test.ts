/**
 * The MSAL adapter over a fake MSAL client:
 *
 *   - the realm user's cached account answers silently, and nothing else runs
 *   - with no such account, or when its silent attempt needs the user,
 *     ssoSilent rides the Entra session
 *   - when Entra needs the user, the app's fallback decides: none answers
 *     interaction-required, popup and redirect run that one interaction
 *   - a fresh request (re-authorization) forces MSAL to redeem its refresh
 *     token instead of handing back the access token it holds
 *   - a token of another account than the realm user's is never returned, nor
 *     a blank one
 *   - an error code that is not "Entra needs the user" is reported as it is,
 *     with no fallback, at whichever step it happens (silent, ssoSilent,
 *     popup, redirect)
 *   - the app's login hint rides every interactive step too
 *   - a presentation's claims challenge (ADR-0111) rides every step, and a
 *     presentation without one sends no claims
 *   - model-based: for any outcome of each step and any fallback, the adapter
 *     returns only the realm user's token, never runs an interaction under
 *     `none`, runs at most one, and takes a later step only when the one
 *     before needed the user
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { BrowserAuthError, InteractionRequiredAuthError, type AccountInfo, type AuthenticationResult } from "@azure/msal-browser";
import { attemptFault, msalUserTokens, type InteractiveFallback, type MsalClient } from "../msal.js";
import { entraScopeOf, type DelegatedScopeName, type EntraClientId, type EntraTenantId } from "../entra.js";
import { claimsChallengeOf, type ClaimsChallenge } from "../claims-challenge.js";
import { realmIdentityOf } from "../realm-identity.js";
import type { UserTokenRequest } from "../user-tokens.js";
import { jwtOf } from "./wire.js";

const TENANT = "3e98947b-7c20-4447-a594-3078a0b728c1";
const OID = "0b0e5f6a-1111-4222-8333-944455556666";
const OTHER_OID = "9f9f9f9f-1111-4222-8333-944455556666";
const AUDIENCE = "e8755d58-c88b-4ecf-a759-50ee22ea3839" as EntraClientId;

const identity = (() => {
  const read = realmIdentityOf(jwtOf({ entra_oid: OID.toUpperCase(), entra_tid: TENANT }));
  if (!read.ok) throw new Error("identity expected");
  return read.value;
})();
const REQUEST: UserTokenRequest = {
  presentation: { tenant: TENANT as EntraTenantId, audience: AUDIENCE, scope: entraScopeOf(AUDIENCE, "access_agent" as DelegatedScopeName) },
  identity,
  freshness: "cached",
};

const account = (oid: string): AccountInfo => ({ homeAccountId: `${oid}.${TENANT}`, environment: "login.microsoftonline.com", tenantId: TENANT, username: "u", localAccountId: oid });
const MINE = account(OID);
const THEIRS = account(OTHER_OID);
const resultFor = (who: AccountInfo, token: string): AuthenticationResult => ({ accessToken: token, account: who }) as AuthenticationResult;

type Step = "silent" | "sso" | "popup" | "redirect";
/** What one step does: answer for an account, need the user, or fail with a code. */
type Outcome = { readonly kind: "token"; readonly who: AccountInfo } | { readonly kind: "needs-user" } | { readonly kind: "failed"; readonly code: string };

const fakeMsal = (accounts: readonly AccountInfo[], outcomes: Partial<Record<Step, Outcome>>) => {
  const calls: { readonly step: Step; readonly request: Record<string, unknown> }[] = [];
  const run = async (step: Step, request: object): Promise<AuthenticationResult> => {
    calls.push({ step, request: request as Record<string, unknown> });
    const outcome = outcomes[step] ?? { kind: "needs-user" };
    if (outcome.kind === "token") return resultFor(outcome.who, `${step}-token-for-${outcome.who.localAccountId}`);
    if (outcome.kind === "needs-user") throw new InteractionRequiredAuthError("login_required", "the user must sign in");
    throw new BrowserAuthError(outcome.code, "failed");
  };
  const msal: MsalClient = {
    getAllAccounts: () => [...accounts],
    acquireTokenSilent: (r) => run("silent", r),
    ssoSilent: (r) => run("sso", r),
    acquireTokenPopup: (r) => run("popup", r),
    acquireTokenRedirect: async (r) => {
      await run("redirect", r).catch((e: unknown) => {
        if (!(e instanceof InteractionRequiredAuthError)) throw e;
      });
    },
  };
  return { msal, calls };
};

describe("msalUserTokens", () => {
  test("a presentation's claims challenge rides every step it takes, and none rides without one", async () => {
    const claims = claimsChallengeOf('{"access_token":{"acrs":{"essential":true,"value":"c1"}}}') as ClaimsChallenge;
    for (const fallback of ["popup", "redirect"] as const) {
      const { msal, calls } = fakeMsal([MINE], {});
      await msalUserTokens(msal, { fallback })({ ...REQUEST, presentation: { ...REQUEST.presentation, claims }, freshness: "fresh" });
      expect(calls.map((c) => [c.step, c.request["claims"]])).toEqual([
        ["silent", claims],
        ["sso", claims],
        [fallback, claims],
      ]);
    }
    const plain = fakeMsal([MINE], {});
    await msalUserTokens(plain.msal, { fallback: "popup" })(REQUEST);
    expect(plain.calls.every((c) => !("claims" in c.request))).toBe(true);
  });

  test("the realm user's cached account answers silently for the presentation's scope and tenant; nothing else runs", async () => {
    const { msal, calls } = fakeMsal([THEIRS, MINE], { silent: { kind: "token", who: MINE } });
    expect<unknown>(await msalUserTokens(msal, { fallback: "redirect" })(REQUEST)).toEqual({ ok: true, value: `silent-token-for-${OID}` });
    expect(calls).toEqual([
      { step: "silent", request: { scopes: [`api://${AUDIENCE}/access_agent`], authority: `https://login.microsoftonline.com/${TENANT}`, account: MINE, forceRefresh: false } },
    ]);
  });

  test("a fresh request never takes the access token MSAL holds: it forces the refresh token's redemption", async () => {
    const { msal, calls } = fakeMsal([MINE], { silent: { kind: "token", who: MINE } });
    await msalUserTokens(msal, { fallback: "none" })({ ...REQUEST, freshness: "fresh" });
    expect(calls.map((c) => [c.step, c.request["forceRefresh"]])).toEqual([["silent", true]]);
  });

  test("with no account of the realm user's, ssoSilent rides the Entra session, with the login hint the app gives", async () => {
    const { msal, calls } = fakeMsal([THEIRS], { sso: { kind: "token", who: MINE } });
    const tokens = msalUserTokens(msal, { fallback: "none", loginHint: (who) => (who.oid === OID ? "employee@contoso.example" : undefined) });
    expect<unknown>(await tokens(REQUEST)).toEqual({ ok: true, value: `sso-token-for-${OID}` });
    expect(calls.map((c) => c.step)).toEqual(["sso"]);
    expect(calls[0]?.request["loginHint"]).toBe("employee@contoso.example");
  });

  test("when Entra needs the user: none answers interaction-required; popup and redirect run that one interaction", async () => {
    const none = fakeMsal([], {});
    expect<unknown>(await msalUserTokens(none.msal, { fallback: "none" })(REQUEST)).toEqual({ ok: false, error: { kind: "interaction-required" } });
    expect(none.calls.map((c) => c.step)).toEqual(["sso"]);

    const popup = fakeMsal([], { popup: { kind: "token", who: MINE } });
    expect<unknown>(await msalUserTokens(popup.msal, { fallback: "popup" })(REQUEST)).toEqual({ ok: true, value: `popup-token-for-${OID}` });
    expect(popup.calls.map((c) => c.step)).toEqual(["sso", "popup"]);

    const redirect = fakeMsal([], {});
    expect<unknown>(await msalUserTokens(redirect.msal, { fallback: "redirect" })(REQUEST)).toEqual({ ok: false, error: { kind: "redirecting" } });
    expect(redirect.calls.map((c) => c.step)).toEqual(["sso", "redirect"]);
  });

  test("a token issued to another account is never returned", async () => {
    for (const step of ["sso", "popup"] as const) {
      const { msal } = fakeMsal([], { [step]: { kind: "token", who: THEIRS } });
      expect<unknown>(await msalUserTokens(msal, { fallback: "popup" })(REQUEST)).toEqual({ ok: false, error: { kind: "account-mismatch" } });
    }
  });

  test("a blank token, even for the realm user's account, is refused as blank-token", async () => {
    const blank: MsalClient = { ...fakeMsal([MINE], {}).msal, acquireTokenSilent: async () => resultFor(MINE, "  ") };
    expect<unknown>(await msalUserTokens(blank, { fallback: "none" })(REQUEST)).toEqual({ ok: false, error: { kind: "acquisition-failed", code: "blank-token" } });
  });

  test("a failure that is not Entra needing the user is reported with its code, and no fallback runs", async () => {
    const { msal, calls } = fakeMsal([MINE], { silent: { kind: "failed", code: "network_error" } });
    expect<unknown>(await msalUserTokens(msal, { fallback: "popup" })(REQUEST)).toEqual({ ok: false, error: { kind: "acquisition-failed", code: "network_error" } });
    expect(calls.map((c) => c.step)).toEqual(["silent"]);
  });

  test("a failure at ssoSilent, the popup or the redirect is reported with its code, and nothing runs after it", async () => {
    const cases = [
      { fallback: "popup", outcomes: { sso: { kind: "failed", code: "network_error" } }, steps: ["sso"] },
      { fallback: "popup", outcomes: { popup: { kind: "failed", code: "popup_window_error" } }, steps: ["sso", "popup"] },
      { fallback: "redirect", outcomes: { redirect: { kind: "failed", code: "redirect_in_iframe" } }, steps: ["sso", "redirect"] },
    ] as const satisfies readonly { fallback: InteractiveFallback; outcomes: Partial<Record<Step, Outcome>>; steps: readonly Step[] }[];
    for (const { fallback, outcomes, steps } of cases) {
      const { msal, calls } = fakeMsal([], outcomes);
      const failed = Object.values(outcomes)[0];
      expect<unknown>(await msalUserTokens(msal, { fallback })(REQUEST)).toEqual({ ok: false, error: { kind: "acquisition-failed", code: failed?.code } });
      expect(calls.map((c) => c.step)).toEqual([...steps]);
    }
  });

  test("the login hint rides the popup and the redirect as it rides ssoSilent", async () => {
    for (const fallback of ["popup", "redirect"] as const) {
      const { msal, calls } = fakeMsal([], { popup: { kind: "token", who: MINE } });
      await msalUserTokens(msal, { fallback, loginHint: () => "employee@contoso.example" })(REQUEST);
      expect(calls.map((c) => [c.step, c.request["loginHint"]])).toEqual([
        ["sso", "employee@contoso.example"],
        [fallback, "employee@contoso.example"],
      ]);
    }
  });
});

describe("attemptFault", () => {
  test("the interaction-required family and a silent iframe that never answered need the user; every other code is reported", () => {
    for (const code of [
      "interaction_required",
      "login_required",
      "consent_required",
      "no_tokens_found",
      "native_account_unavailable",
      "monitor_window_timeout",
      "timed_out",
      "silent_sso_error",
    ]) {
      expect(attemptFault(new BrowserAuthError(code, "failed"))).toEqual({ kind: "needs-user" });
    }
    expect(attemptFault(new InteractionRequiredAuthError("whatever", "needs the user"))).toEqual({ kind: "needs-user" });
    expect(attemptFault(new BrowserAuthError("popup_window_error", "failed"))).toEqual({ kind: "failed", code: "popup_window_error" });
    for (const thrown of [new Error("boom"), "boom", null, 42, { errorCode: 7 }]) expect(attemptFault(thrown)).toEqual({ kind: "failed", code: "unknown" });
  });
});

describe("msalUserTokens under any outcomes (model-based)", () => {
  const whoArb = fc.constantFrom(MINE, THEIRS);
  const outcomeArb: fc.Arbitrary<Outcome> = fc.oneof(
    whoArb.map((who) => ({ kind: "token" as const, who })),
    fc.constant({ kind: "needs-user" as const }),
    fc.constantFrom("network_error", "popup_window_error", "invalid_grant").map((code) => ({ kind: "failed" as const, code })),
  );
  const INTERACTIVE: readonly Step[] = ["popup", "redirect"];

  test("only the realm user's token; no interaction under none; at most one; a later step only after the one before needed the user", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray([MINE, THEIRS]),
        fc.record({ silent: outcomeArb, sso: outcomeArb, popup: outcomeArb, redirect: outcomeArb }),
        fc.constantFrom<InteractiveFallback>("none", "popup", "redirect"),
        async (accounts, outcomes, fallback) => {
          const { msal, calls } = fakeMsal(accounts, outcomes);
          const answer = await msalUserTokens(msal, { fallback })(REQUEST);
          if (answer.ok) expect(answer.value.endsWith(`-for-${OID}`)).toBe(true);
          const steps = calls.map((c) => c.step);
          const interactions = steps.filter((s) => INTERACTIVE.includes(s));
          if (fallback === "none") expect(interactions).toEqual([]);
          expect(interactions.length).toBeLessThanOrEqual(1);
          // silent runs only for the realm user's own cached account
          expect(steps.includes("silent")).toBe(accounts.includes(MINE));
          // each step after the first follows one that needed the user
          steps.slice(1).forEach((_, i) => expect(outcomes[steps[i] as Step].kind).toBe("needs-user"));
        },
      ),
      { numRuns: 300 },
    );
  });
});
