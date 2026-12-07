/**
 * The page's load sequence (src/load.ts) over recorded steps:
 *
 *   - not signed in: nothing else runs, and the pending action is left for
 *     the load after sign-in
 *   - the pending action is taken before the page starts, so a start that
 *     fails (MSAL, the client) cannot replay it: the failure reaches the caller
 *   - a pending action is performed once and the page is not shown ready;
 *     with none, the page is shown ready and nothing is performed
 */

import { describe, expect, test } from "bun:test";
import { loadPage, type LoadSteps } from "../load.js";
import type { PendingAction } from "../pending.js";

const PENDING: PendingAction = { kind: "reauthorize", runId: "run-7" };

/** Steps that record their order: signed in or not, a pending action or none, a start that succeeds or throws. */
const stepsOf = (options: { readonly signedIn: boolean; readonly pending?: PendingAction; readonly startFails?: boolean }) => {
  const order: string[] = [];
  const steps: LoadSteps<"session"> = {
    signIn: async () => {
      order.push("sign-in");
      return options.signedIn ? "session" : undefined;
    },
    takePending: () => {
      order.push("take-pending");
      return options.pending;
    },
    start: async () => {
      order.push("start");
      if (options.startFails === true) throw new Error("msal failed");
      return async (action) => {
        order.push(`perform ${action.kind}`);
      };
    },
    ready: () => {
      order.push("ready");
    },
  };
  return { steps, order };
};

describe("loadPage", () => {
  test("not signed in: nothing else runs, so a pending action waits for the load after sign-in", async () => {
    const { steps, order } = stepsOf({ signedIn: false, pending: PENDING });
    await loadPage(steps);
    expect(order).toEqual(["sign-in"]);
  });

  test("the pending action is taken before the page starts; a start that fails reaches the caller", async () => {
    const { steps, order } = stepsOf({ signedIn: true, pending: PENDING, startFails: true });
    await expect(loadPage(steps)).rejects.toThrow("msal failed");
    expect(order).toEqual(["sign-in", "take-pending", "start"]);
  });

  test("a pending action is performed once, and the page not shown ready; with none, it is ready", async () => {
    const pending = stepsOf({ signedIn: true, pending: PENDING });
    await loadPage(pending.steps);
    expect(pending.order).toEqual(["sign-in", "take-pending", "start", "perform reauthorize"]);
    const none = stepsOf({ signedIn: true });
    await loadPage(none.steps);
    expect(none.order).toEqual(["sign-in", "take-pending", "start", "ready"]);
  });
});
