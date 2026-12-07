/**
 * Custody records at rest, parsed once through the one stored custody shape
 * (credential-sentinel.ts's custodyAtRestSchema: a held record's sealed kid,
 * base64url iv and ciphertext, or the revoked marker). A value that is neither
 * fails the testcase, naming its key.
 */

import { custodyAtRestSchema } from "./credential-sentinel.js";
import type { CustodyAtRest, CustodyRecordAtRest } from "./credential-sentinel.js";
import { parseOrFail } from "./parse.js";

/** Each custody record at rest, parsed. */
export const custodyRecordsIn = (entries: readonly CustodyRecordAtRest[]): readonly CustodyAtRest[] =>
  entries.map((e) => {
    const raw: unknown = JSON.parse(e.value);
    return parseOrFail(custodyAtRestSchema, raw, `the custody record ${e.key}`);
  });

/** The kind of each custody record at rest, parsed: held or revoked. */
export const custodyKindsOf = (entries: readonly CustodyRecordAtRest[]): readonly CustodyAtRest["kind"][] =>
  custodyRecordsIn(entries).map((r) => r.kind);
