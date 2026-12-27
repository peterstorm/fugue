/**
 * The page's actions over a fake client, storage and page (src/actions.ts),
 * the token path (src/token-path.ts), and MSAL traced into it (src/traced.ts):
 *
 *   - input that is not JSON fails before anything is stored or asked
 *   - while the client runs the action, it is pending; the redirect fallback
 *     leaving for Entra keeps it; any other answer clears it and shows it
 *   - a client that throws leaves nothing pending, so the next load cannot
 *     replay it
 *   - takePending reads the action once: a second read finds nothing
 *   - the token path appends each step in order, an error as its code
 *   - traced MSAL records each step under its name and how it ended, and
 *     hands back every answer and every throw unchanged, even when the store
 *     it records into fails
 */

import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { DelegationClientFault, FugueDelegationClient } from "@fuguejs/delegation-client";
import type { AuthenticationResult } from "@azure/msal-browser";
import type { MsalClient } from "@fuguejs/delegation-client/msal";
import { performAction, takePending, type ActionStorage, type PageView } from "../actions.js";
import { encodePending, PENDING_KEY, type PendingAction } from "../pending.js";
import { appendStep, outcomeOf } from "../token-path.js";
import { STEP_OF, traced } from "../traced.js";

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
  const shown: PageView[] = [];
  return { shown, show: (view: PageView) => void shown.push(view) };
};

const START: PendingAction = { kind: "start", dagId: "e2e-sites", input: '{"siteId":"s"}' };
const REAUTHORIZE: PendingAction = { kind: "reauthorize", runId: "run-7" };


describe("performAction", () => {
  test("input that is not JSON fails before anything is stored or asked", async () => {
    const storage = memoryStorage();
    const { client, asked } = fakeClient({ kind: "ok" }, storage);
    const page = pageOf();
    await performAction({ client, storage, show: page.show }, { kind: "start", dagId: "d", input: "{not json" });
    expect(page.shown).toEqual([{ state: "failed", error: expect.objectContaining({ kind: "input-not-json" }) }]);
    expect(asked).toEqual([]);
    expect(storage.items.has(PENDING_KEY)).toBe(false);
  });

  test("pending while the client runs; leaving for Entra keeps it; any other answer clears it and is shown", async () => {
    const faults: readonly DelegationClientFault[] = [{ kind: "user-token", fault: { kind: "interaction-required" } }, { kind: "realm-token-unavailable" }];
    for (const action of [START, REAUTHORIZE]) {
      const cases: readonly { readonly outcome: Outcome; readonly ended: PageView }[] = [
        { outcome: { kind: "fault", fault: { kind: "user-token", fault: { kind: "redirecting" } } }, ended: { state: "redirecting" } },
        { outcome: { kind: "ok" }, ended: { state: "done", value: action.kind === "start" ? STARTED : REAUTHORIZED } },
        ...faults.map((fault) => ({ outcome: { kind: "fault", fault } as const, ended: { state: "failed", error: fault } as const })),
      ];
      for (const { outcome, ended } of cases) {
        const storage = memoryStorage();
        const { client, asked } = fakeClient(outcome, storage);
        const page = pageOf();
        await performAction({ client, storage, show: page.show }, action);
        expect(asked.map((a) => a.pendingMeanwhile)).toEqual([true]);
        expect(page.shown).toEqual([{ state: "running" }, ended]);
        expect(storage.items.get(PENDING_KEY)).toBe(ended.state === "redirecting" ? encodePending(action) : undefined);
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

  test("steps append in order, space-separated, from an absent or empty path", async () => {
    await fc.assert(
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

describe("traced", () => {
  type Name = keyof typeof STEP_OF;
  const NAMES = Object.keys(STEP_OF) as readonly Name[];
  const ACCOUNT = { homeAccountId: "", environment: "", tenantId: "", username: "", localAccountId: "" };
  const RESULT = { accessToken: "t" } as AuthenticationResult;

  /** An MSAL whose every step ends as `end`: resolves (with RESULT), rejects, or throws before returning a promise. */
  const fakeMsal = (end: "resolves" | "rejects" | "throws", thrown?: unknown): MsalClient => {
    const step = (): Promise<AuthenticationResult> => {
      if (end === "throws") throw thrown;
      return end === "rejects" ? Promise.reject(thrown) : Promise.resolve(RESULT);
    };
    return { getAllAccounts: () => [], acquireTokenSilent: step, ssoSilent: step, acquireTokenPopup: step, acquireTokenRedirect: async () => void (await step()) };
  };
  const call = (msal: MsalClient, name: Name): Promise<unknown> => {
    const callers: Readonly<Record<Name, () => Promise<unknown>>> = {
      acquireTokenSilent: () => msal.acquireTokenSilent({ scopes: [], account: ACCOUNT }),
      ssoSilent: () => msal.ssoSilent({ scopes: [] }),
      acquireTokenPopup: () => msal.acquireTokenPopup({ scopes: [] }),
      acquireTokenRedirect: () => msal.acquireTokenRedirect({ scopes: [] }),
    };
    return callers[name]();
  };
  const storeOf = (start: string | null) => {
    const kept = { path: start, writes: 0 };
    const store = { read: () => kept.path, write: (path: string) => void Object.assign(kept, { path, writes: kept.writes + 1 }) };
    return { kept, store };
  };

  test("each step is appended to the path under its name with ok, and its answer is handed back unchanged", async () => {
    for (const name of NAMES) {
      const { kept, store } = storeOf("sso-iframe:login_required");
      const answer = await call(traced(fakeMsal("resolves"), store), name);
      if (name !== "acquireTokenRedirect") expect(answer).toBe(RESULT);
      expect(kept).toEqual({ path: `sso-iframe:login_required ${STEP_OF[name]}:ok`, writes: 1 });
    }
  });

  test("a store that fails never changes the answer or the throw", async () => {
    const broken = { read: () => null, write: () => {
      throw new Error("storage full");
    } };
    const thrown = Object.assign(new Error("needs user"), { errorCode: "interaction_required" });
    for (const name of NAMES) {
      if (name !== "acquireTokenRedirect") expect(await call(traced(fakeMsal("resolves"), broken), name)).toBe(RESULT);
      await expect(call(traced(fakeMsal("rejects", thrown), broken), name)).rejects.toBe(thrown);
    }
  });

  test("a failed step is recorded with its error code, and the same error goes on, whether rejected or thrown at once", async () => {
    const thrown = Object.assign(new Error("no tokens"), { errorCode: "no_tokens_found" });
    for (const end of ["rejects", "throws"] as const) {
      for (const name of NAMES) {
        const { kept, store } = storeOf(null);
        await expect(call(traced(fakeMsal(end, thrown), store), name)).rejects.toBe(thrown);
        expect(kept).toEqual({ path: `${STEP_OF[name]}:no_tokens_found`, writes: 1 });
      }
    }
  });
});
