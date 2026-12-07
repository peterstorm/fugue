/**
 * Raw seconds into a CustodySeconds, for tests: the run TTL through
 * `parseRecordTtlSeconds`, a set max through `parseCustodyMaxSeconds`, then
 * `custodySecondsOf`, the same three production parsers config's parse and the
 * leg planner compose (ADR-0095). Production never holds raw custody seconds,
 * so this composition lives with the tests that start from them.
 */

import type { Result } from "@fuguejs/framework";
import {
  custodySecondsOf,
  parseCustodyMaxSeconds,
  parseRecordTtlSeconds,
  type CustodyMaxInvalid,
  type RecordTtlSecondsFault,
} from "../../delegated-custody.js";
import type { IdentityConfigFault } from "../../run-authority-contract.js";
import type { CustodySeconds } from "../../run-authority-contract.js";

/** Why raw seconds cannot be a custody cap: the max is invalid or above the run TTL, or the run TTL itself is invalid. */
export type CustodySecondsFault =
  | Extract<IdentityConfigFault, { readonly kind: "custody-max-exceeds-run-ttl" }>
  | CustodyMaxInvalid
  | RecordTtlSecondsFault;

/** A run TTL that is not whole seconds > 0 is refused, so no NaN or fractional bound can admit an unbounded max. */
export const parseCustodySeconds = (raw: number | undefined, runTtlSec: number): Result<CustodySeconds, CustodySecondsFault> => {
  const runTtl = parseRecordTtlSeconds(runTtlSec);
  if (!runTtl.ok) return runTtl;
  if (raw === undefined) return custodySecondsOf(undefined, runTtl.value);
  const max = parseCustodyMaxSeconds(raw);
  return max.ok ? custodySecondsOf(max.value, runTtl.value) : max;
};
