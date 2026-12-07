/**
 * The live check's verdict (src/verdict.ts), over generated observations:
 *
 *   - a clean run (both runs done, prompts only while signing in, no Entra
 *     page after sign-in, round trips within the allowance) passes, under
 *     either cookie setting
 *   - each broken criterion fails the check, named: an error, a run not done,
 *     a prompt outside the sign-in phases, an Entra page for an agent, round
 *     trips beyond the allowance
 *   - the allowance: none with third-party cookies allowed; with them blocked,
 *     one for the first agent and none for the second
 *   - re-authorizing, the run must be published in full, re-authorized and
 *     completed; not re-authorizing, it is not judged
 *   - sign-in prompts and Entra pages while signing in never fail the check
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { allowedRoundTrips, ENTRA_HOST, SIGN_IN_PHASES, verdictOf, type AgentPhase, type Observations, type Phase, type ThirdPartyCookies } from "../verdict.js";

const PHASES: readonly Phase[] = ["sign-in", "e2e-sites", "e2e-mail", "start-review", "revoke-and-approve", "reauthorize"];
const AGENTS: readonly AgentPhase[] = ["e2e-sites", "e2e-mail"];
const SIGN_IN: readonly Phase[] = PHASES.filter((p) => SIGN_IN_PHASES.has(p));
const AFTER_SIGN_IN: readonly Phase[] = PHASES.filter((p) => !SIGN_IN_PHASES.has(p));

const DONE = { state: "done", tokenPath: "sso-iframe:ok", result: {} };
const REAUTHORIZED = {
  state: "done",
  finalStatus: "completed",
  published: { window: "open", audience: "named", tenant: "named", scope: "named", header: "named", endpoint: "named" },
};

const cookiesArb = fc.constantFrom<ThirdPartyCookies>("allowed", "blocked");

/** Observations of a check that passed: sign-in pages and prompts, and round trips within the allowance. */
const cleanArb = (cookies: ThirdPartyCookies, reauthorizing: boolean): fc.Arbitrary<Observations> =>
  fc.record({
    signInPages: fc.array(fc.constantFrom(ENTRA_HOST, "kc.example", "mysignins.microsoft.com"), { maxLength: 6 }),
    prompts: fc.array(fc.record({ phase: fc.constantFrom(...SIGN_IN), prompt: fc.constantFrom("password", "mfa-code", "pick-account") }), { maxLength: 6 }),
    signInTrips: fc.nat({ max: 4 }),
    sitesTrips: fc.nat({ max: allowedRoundTrips(cookies, "e2e-sites") }),
  }).map(({ signInPages, prompts, signInTrips, sitesTrips }) => ({
    visits: signInPages.map((host) => ({ phase: "sign-in" as const, host })),
    prompts,
    roundTrips: [...Array<Phase>(signInTrips).fill("sign-in"), ...Array<Phase>(sitesTrips).fill("e2e-sites")],
    outcome: { kind: "ran", sites: DONE, mail: DONE, ...(reauthorizing ? { reauthorization: REAUTHORIZED } : {}) },
  }));

const kinds = (observed: Observations, cookies: ThirdPartyCookies, reauthorizing = false): readonly string[] => {
  const verdict = verdictOf(observed, { cookies, reauthorizing });
  return verdict.kind === "passed" ? [] : verdict.criteria.map((c) => c.kind);
};

describe("verdictOf", () => {
  test("a clean run passes under either cookie setting, re-authorizing or not", () => {
    fc.assert(
      fc.property(
        cookiesArb.chain((cookies) => fc.boolean().chain((reauthorizing) => cleanArb(cookies, reauthorizing).map((observed) => ({ cookies, reauthorizing, observed })))),
        ({ cookies, reauthorizing, observed }) => {
          expect(verdictOf(observed, { cookies, reauthorizing })).toEqual({ kind: "passed" });
        },
      ),
    );
  });

  test("the allowance: none with third-party cookies allowed; blocked, one for the first agent only", () => {
    expect(AGENTS.map((a) => allowedRoundTrips("allowed", a))).toEqual([0, 0]);
    expect(AGENTS.map((a) => allowedRoundTrips("blocked", a))).toEqual([1, 0]);
  });

  test("round trips beyond the allowance for either agent fail, naming the agent and the count", () => {
    fc.assert(
      fc.property(cookiesArb.chain((cookies) => cleanArb(cookies, false).map((observed) => ({ cookies, observed }))), fc.constantFrom(...AGENTS), fc.integer({ min: 1, max: 3 }), ({ cookies, observed }, agent, extra) => {
        const trips = allowedRoundTrips(cookies, agent) + extra;
        const tripped: Observations = { ...observed, roundTrips: [...observed.roundTrips.filter((p) => p !== agent), ...Array<Phase>(trips).fill(agent)] };
        const verdict = verdictOf(tripped, { cookies, reauthorizing: false });
        expect(verdict).toEqual({ kind: "failed", criteria: [{ kind: "too-many-round-trips", phase: agent, roundTrips: trips, allowed: allowedRoundTrips(cookies, agent) }] });
      }),
    );
  });

  test("an Entra page for an agent fails; a page off Entra does not", () => {
    fc.assert(
      fc.property(cookiesArb.chain((cookies) => cleanArb(cookies, false).map((observed) => ({ cookies, observed }))), fc.constantFrom(...AGENTS), ({ cookies, observed }, agent) => {
        expect(kinds({ ...observed, visits: [...observed.visits, { phase: agent, host: ENTRA_HOST }] }, cookies)).toEqual(["entra-page-shown"]);
        expect(kinds({ ...observed, visits: [...observed.visits, { phase: agent, host: "kc.example" }] }, cookies)).toEqual([]);
      }),
    );
  });

  test("a prompt outside the sign-in phases fails, naming its phase and step", () => {
    fc.assert(
      fc.property(cookiesArb.chain((cookies) => cleanArb(cookies, false).map((observed) => ({ cookies, observed }))), fc.constantFrom(...AFTER_SIGN_IN), ({ cookies, observed }, phase) => {
        const verdict = verdictOf({ ...observed, prompts: [...observed.prompts, { phase, prompt: "password" }] }, { cookies, reauthorizing: false });
        expect(verdict).toEqual({ kind: "failed", criteria: [{ kind: "prompt-after-sign-in", phase, prompt: "password" }] });
      }),
    );
  });

  test("an error, or a run not done, fails", () => {
    fc.assert(
      fc.property(cookiesArb.chain((cookies) => cleanArb(cookies, false).map((observed) => ({ cookies, observed }))), ({ cookies, observed }) => {
        expect(kinds({ ...observed, outcome: { kind: "errored", error: "the app did not reach done" } }, cookies)).toEqual(["check-errored"]);
        expect(kinds({ ...observed, outcome: { kind: "ran", sites: { state: "failed" }, mail: DONE } }, cookies)).toEqual(["run-not-done"]);
        expect(kinds({ ...observed, outcome: { kind: "ran", sites: DONE, mail: undefined } }, cookies)).toEqual(["run-not-done"]);
      }),
    );
  });

  test("re-authorizing, a run not published in full, not completed or not done fails; not re-authorizing, it is not judged", () => {
    const broken = [
      undefined,
      { ...REAUTHORIZED, state: "failed" },
      { ...REAUTHORIZED, finalStatus: "failed" },
      { ...REAUTHORIZED, published: { ...REAUTHORIZED.published, tenant: "absent" } },
      { ...REAUTHORIZED, published: { ...REAUTHORIZED.published, audience: { kind: "agent-unmapped" } } },
    ];
    for (const reauthorization of broken) {
      const observed: Observations = { visits: [], prompts: [], roundTrips: [], outcome: { kind: "ran", sites: DONE, mail: DONE, reauthorization } };
      expect(kinds(observed, "allowed", true)).toEqual(["not-reauthorized"]);
      expect(kinds(observed, "allowed", false)).toEqual([]);
    }
  });
});
