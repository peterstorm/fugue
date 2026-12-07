/**
 * The live check's verdict (src/verdict.ts) over generated observations, and
 * the observer that collects them (src/observer.ts):
 *
 *   - a clean run (both runs done, prompts only while signing in, no Entra
 *     page after sign-in, round trips within the allowance) passes, under
 *     either cookie setting
 *   - each broken criterion fails the check, named: an error, a run not done,
 *     a prompt outside the sign-in phases, an Entra page for an agent, round
 *     trips beyond the allowance
 *   - the allowance: none with third-party cookies allowed; with them blocked,
 *     one for the first agent and none for the second
 *   - re-authorization, when asked for: the run must be published in full,
 *     re-authorized and completed; when not asked for, it is not judged
 *   - publishedOf: the host's open block reads as every field named; a gap
 *     names its kind in the audience's place, with tenant and scope absent;
 *     anything else reads as unreadable or absent, never a throw
 *   - sign-in prompts and Entra pages while signing in never fail the check
 *   - the observer tags each observation with the phase it was in, and its
 *     snapshot does not change as it observes more
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createObserver } from "../observer.js";
import {
  AGENT_PHASES,
  allowedRoundTrips,
  ENTRA_HOST,
  PHASES,
  publishedOf,
  SIGN_IN_PHASES,
  verdictOf,
  type Observations,
  type Phase,
  type ReauthorizationSeen,
  type RunSeen,
  type ThirdPartyCookies,
} from "../verdict.js";

const SIGN_IN: readonly Phase[] = PHASES.filter((p) => SIGN_IN_PHASES.has(p));
const AFTER_SIGN_IN: readonly Phase[] = PHASES.filter((p) => !SIGN_IN_PHASES.has(p));

const DONE: RunSeen = { state: "done", tokenPath: "sso-iframe:ok", result: {} };
const REAUTHORIZED: ReauthorizationSeen = {
  state: "done",
  tokenPath: "cache:interaction_required sso-iframe:login_required cache:ok",
  result: { runId: "r" },
  reason: "refused",
  finalStatus: "completed",
  published: { window: "open", audience: "named", tenant: "named", scope: "named", header: "named", endpoint: "named" },
};

const cookiesArb = fc.constantFrom<ThirdPartyCookies>("allowed", "blocked");

/** Observations of a check that passed: sign-in pages and prompts, and round trips within the allowance. */
const cleanArb = (cookies: ThirdPartyCookies, reauthorizing: boolean): fc.Arbitrary<Observations> =>
  fc
    .record({
      signInPages: fc.array(fc.constantFrom(ENTRA_HOST, "kc.example", "mysignins.microsoft.com"), { maxLength: 6 }),
      prompts: fc.array(fc.record({ phase: fc.constantFrom(...SIGN_IN), prompt: fc.constantFrom("password", "mfa-code", "pick-account") }), { maxLength: 6 }),
      signInTrips: fc.nat({ max: 4 }),
      sitesTrips: fc.nat({ max: allowedRoundTrips(cookies, "e2e-sites") }),
    })
    .map(({ signInPages, prompts, signInTrips, sitesTrips }) => ({
      visits: signInPages.map((host) => ({ phase: "sign-in" as const, host })),
      prompts,
      roundTrips: [...Array<Phase>(signInTrips).fill("sign-in"), ...Array<Phase>(sitesTrips).fill("e2e-sites")],
      outcome: { kind: "ran", sites: DONE, mail: DONE, reauthorization: reauthorizing ? { kind: "asked", seen: REAUTHORIZED } : { kind: "not-asked" } },
    }));

/** A clean run under any cookie setting, without re-authorization. */
const cleanAnyArb = cookiesArb.chain((cookies) => cleanArb(cookies, false).map((observed) => ({ cookies, observed })));

const kinds = (observed: Observations, cookies: ThirdPartyCookies): readonly string[] => {
  const verdict = verdictOf(observed, cookies);
  return verdict.kind === "passed" ? [] : verdict.criteria.map((c) => c.kind);
};

describe("verdictOf", () => {
  test("a clean run passes under either cookie setting, re-authorizing or not", () => {
    fc.assert(
      fc.property(
        cookiesArb.chain((cookies) => fc.boolean().chain((reauthorizing) => cleanArb(cookies, reauthorizing).map((observed) => ({ cookies, observed })))),
        ({ cookies, observed }) => {
          expect(verdictOf(observed, cookies)).toEqual({ kind: "passed" });
        },
      ),
    );
  });

  test("the allowance: none with third-party cookies allowed; blocked, one for the first agent only", () => {
    expect(AGENT_PHASES.map((a) => allowedRoundTrips("allowed", a))).toEqual([0, 0]);
    expect(AGENT_PHASES.map((a) => allowedRoundTrips("blocked", a))).toEqual([1, 0]);
  });

  test("round trips beyond the allowance for either agent fail, naming the agent and the count", () => {
    fc.assert(
      fc.property(cleanAnyArb, fc.constantFrom(...AGENT_PHASES), fc.integer({ min: 1, max: 3 }), ({ cookies, observed }, agent, extra) => {
        const trips = allowedRoundTrips(cookies, agent) + extra;
        const tripped: Observations = { ...observed, roundTrips: [...observed.roundTrips.filter((p) => p !== agent), ...Array<Phase>(trips).fill(agent)] };
        expect(verdictOf(tripped, cookies)).toEqual({ kind: "failed", criteria: [{ kind: "too-many-round-trips", phase: agent, roundTrips: trips, allowed: allowedRoundTrips(cookies, agent) }] });
      }),
    );
  });

  test("an Entra page for an agent fails; a page off Entra does not", () => {
    fc.assert(
      fc.property(cleanAnyArb, fc.constantFrom(...AGENT_PHASES), ({ cookies, observed }, agent) => {
        expect(kinds({ ...observed, visits: [...observed.visits, { phase: agent, host: ENTRA_HOST }] }, cookies)).toEqual(["entra-page-shown"]);
        expect(kinds({ ...observed, visits: [...observed.visits, { phase: agent, host: "kc.example" }] }, cookies)).toEqual([]);
      }),
    );
  });

  test("a prompt outside the sign-in phases fails, naming its phase and step", () => {
    fc.assert(
      fc.property(cleanAnyArb, fc.constantFrom(...AFTER_SIGN_IN), ({ cookies, observed }, phase) => {
        const verdict = verdictOf({ ...observed, prompts: [...observed.prompts, { phase, prompt: "password" }] }, cookies);
        expect(verdict).toEqual({ kind: "failed", criteria: [{ kind: "prompt-after-sign-in", phase, prompt: "password" }] });
      }),
    );
  });

  test("an error, or a run not done, fails", () => {
    fc.assert(
      fc.property(cleanAnyArb, ({ cookies, observed }) => {
        const failed: RunSeen = { ...DONE, state: "failed" };
        expect(kinds({ ...observed, outcome: { kind: "errored", error: "the app did not reach done" } }, cookies)).toEqual(["check-errored"]);
        expect(kinds({ ...observed, outcome: { kind: "ran", sites: failed, mail: DONE, reauthorization: { kind: "not-asked" } } }, cookies)).toEqual(["run-not-done"]);
        expect(kinds({ ...observed, outcome: { kind: "ran", sites: DONE, mail: failed, reauthorization: { kind: "not-asked" } } }, cookies)).toEqual(["run-not-done"]);
      }),
    );
  });

  test("re-authorization asked for: a run not published in full, not completed or not done fails", () => {
    const broken: readonly ReauthorizationSeen[] = [
      { ...REAUTHORIZED, state: "failed" },
      { ...REAUTHORIZED, finalStatus: "failed" },
      { ...REAUTHORIZED, finalStatus: undefined },
      { ...REAUTHORIZED, published: { ...REAUTHORIZED.published, window: "closed" } },
      { ...REAUTHORIZED, published: { ...REAUTHORIZED.published, tenant: "absent" } },
      { ...REAUTHORIZED, published: { ...REAUTHORIZED.published, audience: { gap: "agent-unmapped" } } },
    ];
    for (const seen of broken) {
      const observed: Observations = { visits: [], prompts: [], roundTrips: [], outcome: { kind: "ran", sites: DONE, mail: DONE, reauthorization: { kind: "asked", seen } } };
      expect(kinds(observed, "allowed")).toEqual(["not-reauthorized"]);
    }
  });
});

describe("publishedOf", () => {
  const OPEN = { window: "open", nodeId: "n", capability: "c", reason: "refused", until: 1, header: "X-Fugue-Delegated-Authorization", endpoint: "/runs/r/delegation" };

  test("the host's open block names every field; a gap names its kind, with no tenant or scope", () => {
    expect(publishedOf({ ...OPEN, audience: "a", tenant: "t", scope: "s" })).toEqual(REAUTHORIZED.published);
    expect(publishedOf({ ...OPEN, audience: { kind: "agent-unmapped" } })).toEqual({
      window: "open",
      audience: { gap: "agent-unmapped" },
      tenant: "absent",
      scope: "absent",
      header: "named",
      endpoint: "named",
    });
  });

  test("total: anything reads as presence, never a throw, and never echoes a value", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (block) => {
        const published = publishedOf(block);
        for (const field of [published.audience, published.tenant, published.scope, published.header, published.endpoint]) {
          if (typeof field === "string") expect(["named", "absent", "unreadable"]).toContain(field);
        }
        expect(["open", "closed", "unreadable"]).toContain(published.window);
      }),
    );
  });
});

describe("observer", () => {
  test("each observation carries the phase it was seen in; a snapshot is not changed by what is seen after", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.constantFrom(...PHASES), fc.constantFrom("visit", "prompt", "trip")), { maxLength: 20 }), (steps) => {
        const observer = createObserver();
        expect(observer.phase()).toBe("sign-in");
        for (const [phase, seen] of steps) {
          observer.enter(phase);
          if (seen === "visit") observer.visited(ENTRA_HOST);
          if (seen === "prompt") observer.prompted("password");
          if (seen === "trip") observer.trippedToEntra();
        }
        const outcome: Observations["outcome"] = { kind: "errored", error: "x" };
        const snapshot = observer.snapshot(outcome);
        expect(snapshot.visits).toEqual(steps.filter(([, s]) => s === "visit").map(([phase]) => ({ phase, host: ENTRA_HOST })));
        expect(snapshot.prompts).toEqual(steps.filter(([, s]) => s === "prompt").map(([phase]) => ({ phase, prompt: "password" })));
        expect(snapshot.roundTrips).toEqual(steps.filter(([, s]) => s === "trip").map(([phase]) => phase));
        const before = structuredClone(snapshot);
        observer.visited("kc.example");
        observer.prompted("mfa-code");
        observer.trippedToEntra();
        expect(snapshot).toEqual(before);
      }),
    );
  });
});
