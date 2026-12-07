/**
 * The action a page was running when MSAL's redirect fallback took it to
 * Entra: kept in session storage before each action and finished when the
 * page is back, so the run starts with no second click. Pure: storage
 * contents are wire data, parsed on the way back.
 */

import { z } from "zod";

const PendingWire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start"), dagId: z.string().min(1), input: z.string() }),
  z.object({ kind: z.literal("reauthorize"), runId: z.string().min(1) }),
]);

export type PendingAction = z.infer<typeof PendingWire>;

export const PENDING_KEY = "fugue.pending-action";

export const encodePending = (action: PendingAction): string => JSON.stringify(action);

/** What storage holds, as an action; anything else (absent, stale shape, not JSON) is none. */
export const decodePending = (stored: string | null): PendingAction | undefined => {
  if (stored === null) return undefined;
  try {
    const parsed = PendingWire.safeParse(JSON.parse(stored) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined; // not JSON: nothing pending
  }
};
