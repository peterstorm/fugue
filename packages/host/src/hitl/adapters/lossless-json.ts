/**
 * Lossless JSON serialization for HITL durable records. A run resumes from
 * what is written here, so a value that silently loses a field, a `Date` or a
 * `Map` would resume as a different run. Each write proves losslessness before
 * it reaches Redis:
 *
 *   1. `assertLosslessEvent` rejects shapes JSON cannot represent faithfully.
 *   2. Encode.
 *   3. Decode and compare against the original, through the reader's schema
 *      where one exists, so the bytes satisfy what the reader will apply.
 *   4. Any failure becomes a typed `internal-invariant-violated`, never a throw.
 */

import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { fromJson, ok, err, safeErrorMessage, toJson } from "@fuguejs/framework";
import { assertLosslessEvent } from "@fuguejs/framework/file";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";

export interface LosslessEncodeOpts<T> {
  /** `assertLosslessEvent` diagnostics labels. */
  readonly operation: string;
  readonly root: string;
  /** Domain noun used in failure messages, e.g. `"run metadata"`. */
  readonly subject: string;
  /** The reader's schema: the decoded value must also parse through it. */
  readonly schema?: z.ZodType<T>;
}

export const serializeLossless = <T>(
  value: T,
  opts: LosslessEncodeOpts<T>,
): Result<string, HostError> => {
  try {
    assertLosslessEvent(value, { operation: opts.operation, root: opts.root });
    const encoded = toJson(value);
    const decoded = fromJson(encoded);
    // `undefined` marks a schema rejection (a failed safeParse has no data); no
    // legitimate record is undefined (every subject is an object).
    const restored: unknown = opts.schema === undefined ? decoded : opts.schema.safeParse(decoded).data;
    if (restored === undefined || !isDeepStrictEqual(restored, value)) {
      throw new Error(`${opts.subject} failed losslessness round-trip verification`);
    }
    return ok(encoded);
  } catch (error) {
    return err({
      kind: "internal-invariant-violated",
      message: `${opts.subject} is not losslessly serializable: ${safeErrorMessage(error)}`,
      context: {},
    });
  }
};
