/**
 * Running what the employee asked for (start a run, re-authorize one) and the
 * page states it passes through, over an injected client, session storage and
 * page. The one rule beyond the client's: the action is saved while the client
 * runs it, so the redirect fallback's reload finishes it on return with no
 * second click.
 *
 *   - performAction saves the action before the client runs, and clears it on
 *     any answer but `redirecting`, and when the client throws. It therefore
 *     survives only the redirect fallback, or a page that unloads mid-call
 *   - takePending removes what it reads, so the next load finishes it at most
 *     once, and a load that fails on the way never replays it
 */

import type { FugueDelegationClient } from "@fuguejs/delegation-client";
import { messageOf } from "./message.js";
import { decodePending, encodePending, PENDING_KEY, type PendingAction } from "./pending.js";

/** What the page is doing, shown in the body's state data attribute. */
export type PageState = "loading" | "signing-in" | "ready" | "running" | "redirecting" | "done" | "failed";

/** What the page shows: a state, and for an ended action its answer (`done`) or its fault (`failed`). */
export type PageView =
  | { readonly state: Exclude<PageState, "done" | "failed"> }
  | { readonly state: "done"; readonly value: unknown }
  | { readonly state: "failed"; readonly error: unknown };

export type Show = (view: PageView) => void;

/** The session storage a pending action is kept in. */
export type ActionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The action pending from before the redirect fallback's reload, removed as it is read. */
export const takePending = (storage: ActionStorage): PendingAction | undefined => {
  const pending = decodePending(storage.getItem(PENDING_KEY));
  storage.removeItem(PENDING_KEY);
  return pending;
};

/** The form's input as JSON, or why not. */
const inputOf = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly why: string } => {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (e) {
    return { ok: false, why: messageOf(e) };
  }
};

export type ActionDeps = { readonly client: FugueDelegationClient; readonly storage: ActionStorage; readonly show: Show };

/** Runs `action`, showing each state it passes through; a client that throws leaves nothing pending and rethrows. */
export const performAction = async ({ client, storage, show }: ActionDeps, action: PendingAction): Promise<void> => {
  const input = action.kind === "start" ? inputOf(action.input) : { ok: true as const, value: undefined };
  if (!input.ok) return show({ state: "failed", error: { kind: "input-not-json", why: input.why } });
  storage.setItem(PENDING_KEY, encodePending(action));
  show({ state: "running" });
  const answer = await (action.kind === "start" ? client.startRun(action.dagId, input.value) : client.reauthorize(action.runId)).catch((e: unknown) => {
    storage.removeItem(PENDING_KEY);
    throw e;
  });
  if (!answer.ok && answer.error.kind === "user-token" && answer.error.fault.kind === "redirecting") return show({ state: "redirecting" }); // the page is leaving for Entra; the action finishes on return
  storage.removeItem(PENDING_KEY);
  show(answer.ok ? { state: "done", value: answer.value } : { state: "failed", error: answer.error });
};
