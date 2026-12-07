/**
 * The page's load sequence (app.ts), over injected steps, so its order is
 * tested without a browser:
 *
 *   1. Sign in. Not signed in, the page is leaving for Keycloak: nothing else
 *      runs, and a pending action stays for the load after sign-in.
 *   2. Take the pending action, before MSAL or the client can fail: a load
 *      that fails from here on does not replay it on the next.
 *   3. Start the page (MSAL, the client, the controls).
 *   4. Finish the pending action once, or show the page ready.
 */

import type { PendingAction } from "./pending.js";

export type LoadSteps<Session> = {
  /** The signed-in session, or undefined when the page is leaving to sign in. */
  readonly signIn: () => Promise<Session | undefined>;
  readonly takePending: () => PendingAction | undefined;
  /** Starts the page for `session`; how it performs an action. */
  readonly start: (session: Session) => Promise<(action: PendingAction) => Promise<void>>;
  readonly ready: () => void;
};

export const loadPage = async <Session>(steps: LoadSteps<Session>): Promise<void> => {
  const session = await steps.signIn();
  if (session === undefined) return;
  const pending = steps.takePending();
  const perform = await steps.start(session);
  if (pending !== undefined) return perform(pending);
  steps.ready();
};
