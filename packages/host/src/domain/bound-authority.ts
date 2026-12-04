/**
 * The one constructor of the BoundAuthority brand (IN-6): an authority paired
 * with its own run's id. Admission (bindAdmission, delegatedBoundOf),
 * establishment (establishDelegation), re-establishment (renewedAuthority) and
 * every record reader bind through it, so the brand is minted in one place.
 *
 * A leaf module, below both run-authority.ts and delegated-custody.ts: the
 * former imports the latter, so the constructor cannot live in either without
 * an import cycle.
 */

import type { RunId } from "@fuguejs/framework";
import type { BoundAuthority, RunAuthority } from "./run-authority-contract.js";

/** IN-6: the record's authority, bound to the record's own run id where it is used. */
export const boundAuthorityOf = <A extends RunAuthority>(record: {
  readonly runId: RunId;
  readonly authority: A;
}): BoundAuthority<A> => ({ runId: record.runId, authority: record.authority }) as BoundAuthority<A>;
