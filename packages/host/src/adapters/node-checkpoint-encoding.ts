/**
 * What a node output must be to survive a resume (ADR-0091, ADR-0126): a
 * human-review run and a partial fan are restored from `toJson` bytes, so an
 * output those bytes would change is refused when it is saved. Proved by an allocation-free walk
 * rather than a parsed second copy (an output can be the whole response).
 */

import { err, ok, safeErrorMessage, toJson } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { assertExactRoundTrip } from "@fuguejs/framework/file";

const LABELS = { operation: "encodeNodeCheckpoint", root: "nodeOutput" } as const;

/** Refuses an output `fromJson(toJson(output))` would change, naming the path. For server-side logs, never API callers. */
export const proveRestorable = (output: unknown): Result<void, string> => {
  try {
    assertExactRoundTrip(output, LABELS);
    return ok(undefined);
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};

/**
 * The output's bytes under the same rule. Exported so a DAG repository can test
 * that its outputs survive a resume.
 */
export const encodeNodeCheckpoint = (output: unknown): Result<string, string> => {
  const restorable = proveRestorable(output);
  if (!restorable.ok) return restorable;
  try {
    return ok(toJson(output));
  } catch (error) {
    return err(safeErrorMessage(error));
  }
};
