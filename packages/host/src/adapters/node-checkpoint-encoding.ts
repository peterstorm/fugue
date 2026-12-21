/**
 * The bytes the host persists for one node output (ADR-0091): `fromJson(bytes)`
 * deep-equals the output, proved by an allocation-free walk rather than a
 * parsed second copy (an output can be the whole response). Exported so a DAG
 * repository can run its DAGs under the host's encoding.
 */

import { err, ok, safeErrorMessage, toJson } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { assertExactRoundTrip } from "@fuguejs/framework/file";

const LABELS = { operation: "checkpointWriter.write", root: "nodeOutput" } as const;

/** The refusal names the offending path: server-side logs only, never API callers. */
export const encodeNodeCheckpoint = (output: unknown): Result<string, string> => {
  try {
    assertExactRoundTrip(output, LABELS);
    return ok(toJson(output));
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};
