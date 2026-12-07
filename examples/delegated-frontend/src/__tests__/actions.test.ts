/**
 * The page's actions over a fake client, storage and page (src/actions.ts),
 * and the token path (src/token-path.ts):
 *
 *   - input that is not JSON fails before anything is stored or asked
 *   - while the client runs the action, it is pending; the redirect fallback
 *     leaving for Entra keeps it; any other answer clears it and shows it
 *   - a client that throws leaves nothing pending, so the next load cannot
 *     replay it
 *   - takePending reads the action once: a second read finds nothing
 *   - the token path appends each step in order, an error as its code
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { DelegationClientFault, FugueDelegationClient } from "@fuguejs/delegation-client";
import { performAction, takePending, type ActionStorage, type PageState } from "../actions.js";
import { encodePending, PENDING_KEY, type PendingAction } from "../pending.js";
import { appendStep, outcomeOf } from "../token-path.js";

const memoryStorage = (seed: Readonly<Record<string, string>> = {}): ActionStorage & { readonly items: Map<string, string> } => {
  const items = new Map(Object.entries(seed));
  return {
    items,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
};

/** How the fake client answers either action: its success, a fault, or a throw. */
type Outcome = { readonly kind: "ok" } | { readonly kind: "fault"; readonly fault: DelegationClientFault } | { readonly kind: "throws" };

const STARTED = { kind: "queued", runId: "run-9" } as const;
const REAUTHORIZED = { runId: "run-9" } as const;

/** A client answering `outcome` to either action, noting what it was asked and whether the action was pending meanwhile. */
const fakeClient = (outcome: Outcome, storage: ActionStorage) => {
  const asked: { readonly call: string; readonly pendingMeanwhile: boolean }[] = [];
  const respond = async <T>(call: string, value: T) => {
    asked.push({ call, pendingMeanwhile: storage.getItem(PENDING_KEY) !== null });
    if (outcome.kind === "throws") throw new Error("boom");
    return outcome.kind === "ok" ? ({ ok: true, value } as const) : ({ ok: false, error: outcome.fault } as const);
  };
  const client: FugueDelegationClient = { startRun: (dagId) => respond(`start ${dagId}`, STARTED), reauthorize: (runId) => respond(`reauthorize ${runId}`, REAUTHORIZED) };
  return { client, asked };
};

const pageOf = () => {
  const shown: { readonly state: PageState; readonly result?: unknown }[] = [];
  return { shown, show: (state: PageState, result?: unknown) => void shown.push(result === undefined ? { state } : { state, result }) };
};

const START: PendingAction = { kind: "start", dagId: "e2e-sites", input: '{"siteId":"s"}' };
const REAUTHORIZE: PendingAction = { kind: "reauthorize", runId: "run-7" };


describe("performAction", () => {
  test("input that is not JSON fails before anything is stored or asked", async () => {
    const storage = memoryStorage();
    const { client, asked } = fakeClient({ kind: "ok" }, storage);
    const page = pageOf();
    await performAction({ client, storage, show: page.show }, { kind: "start", dagId: "d", input: "{not json" });
    expect(page.shown.map((s) => s.state)).toEqual(["failed"]);
    expect(page.shown[0]?.result).toMatchObject({ kind: "input-not-json" });
    expect(asked).toEqual([]);
    expect(storage.items.has(PENDING_KEY)).toBe(false);
  });

  test("pending while the client runs; leaving for Entra keeps it; any other answer clears it and is shown", async () => {
    const faults: readonly DelegationClientFault[] = [{ kind: "user-token", fault: { kind: "interaction-required" } }, { kind: "realm-token-unavailable" }];
    for (const action of [START, REAUTHORIZE]) {
      const cases: readonly { readonly outcome: Outcome; readonly ended: PageState; readonly result?: unknown }[] = [
        { outcome: { kind: "fault", fault: { kind: "user-token", fault: { kind: "redirecting" } } }, ended: "redirecting" },
        { outcome: { kind: "ok" }, ended: "done", result: action.kind === "start" ? STARTED : REAUTHORIZED },
        ...faults.map((fault) => ({ outcome: { kind: "fault", fault } as const, ended: "failed" as const, result: fault })),
      ];
      for (const { outcome, ended, result } of cases) {
        const storage = memoryStorage();
        const { client, asked } = fakeClient(outcome, storage);
        const page = pageOf();
        await performAction({ client, storage, show: page.show }, action);
        expect(asked.map((a) => a.pendingMeanwhile)).toEqual([true]);
        expect(page.shown).toEqual([{ state: "running" }, result === undefined ? { state: ended } : { state: ended, result }]);
        expect(storage.items.get(PENDING_KEY)).toBe(ended === "redirecting" ? encodePending(action) : undefined);
      }
    }
  });

  test("a client that throws leaves nothing pending, and the throw reaches the caller", async () => {
    const storage = memoryStorage();
    const { client } = fakeClient({ kind: "throws" }, storage);
    await expect(performAction({ client, storage, show: pageOf().show }, START)).rejects.toThrow("boom");
    expect(storage.items.has(PENDING_KEY)).toBe(false);
  });
});

describe("takePending", () => {
  test("reads the stored action once; anything unreadable is nothing, and is cleared too", () => {
    for (const action of [START, REAUTHORIZE]) {
      const storage = memoryStorage({ [PENDING_KEY]: encodePending(action) });
      expect(takePending(storage)).toEqual(action);
      expect(takePending(storage)).toBeUndefined();
    }
    const stale = memoryStorage({ [PENDING_KEY]: '{"kind":"old-shape"}' });
    expect(takePending(stale)).toBeUndefined();
    expect(stale.items.has(PENDING_KEY)).toBe(false);
    expect(takePending(memoryStorage())).toBeUndefined();
  });
});

describe("token path", () => {
  const stepArb = fc.stringMatching(/^[a-z-]{1,10}$/);
  const outcomeArb = fc.stringMatching(/^[a-z_]{1,16}$/);

  test("steps append in order, space-separated, from an absent or empty path", () => {
    fc.assert(
      fc.property(fc.constantFrom(null, ""), fc.array(fc.tuple(stepArb, outcomeArb), { minLength: 1, maxLength: 6 }), (start, steps) => {
        const path = steps.reduce<string | null>((sofar, [step, outcome]) => appendStep(sofar, step, outcome), start);
        expect(path).toBe(steps.map(([step, outcome]) => `${step}:${outcome}`).join(" "));
      }),
    );
  });

  test("a failed attempt is its error code, or error when it carries none", () => {
    expect(outcomeOf({ errorCode: "no_tokens_found", message: "x" })).toBe("no_tokens_found");
    for (const thrown of [new Error("x"), "x", null, undefined, 42]) expect(outcomeOf(thrown)).toBe("error");
  });
});
