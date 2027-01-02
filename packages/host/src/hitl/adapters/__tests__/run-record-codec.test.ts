/**
 * The run record codec (run-record-codec.ts), directly: one case per export.
 * Both stores' behaviour over it is proved where they are (redis-stores,
 * brand-producer-parity); here each function's own contract is pinned:
 *   - parseStoredMeta reads a store's bytes, and names the stage that refused;
 *   - parseRunCreationIntent reads a frame, then its metadata;
 *   - encodeReadable writes only what its reader reads back exactly;
 *   - serializeRunMeta and serializeRunCreationIntent write the authority in
 *     its stored form and refuse metadata the parse would refuse or alter.
 */

import { describe, expect, it } from "bun:test";
import { asReviewWindowMs, err, fromJson, nonEmptyString, ok } from "@fuguejs/framework";
import type { DagId, NonEmptyString, NodeId, RunId } from "@fuguejs/framework";
import { markTeam } from "../../../domain/auth.js";
import { serializeRunAuthority } from "../../../domain/run-authority-wire.js";
import { unbrokeredAccessOf } from "../../../domain/run-access.js";
import type { RunAuthority } from "../../../domain/run-authority-contract.js";
import { recordedAs } from "../../../domain/__tests__/fixtures/admitted-run.js";
import { tryRunTimestampMs, type RunMetadataFields, type RunTimestampMs } from "../../types.js";
import {
  encodeReadable,
  parseRunCreationIntent,
  parseStoredMeta,
  serializeRunCreationIntent,
  serializeRunMeta,
} from "../run-record-codec.js";

const timestamp = (value: number): RunTimestampMs => {
  const parsed = tryRunTimestampMs(value);
  if (!parsed.ok) throw new Error(`invalid test timestamp: ${parsed.error}`);
  return parsed.value;
};

const UNBROKERED: RunAuthority = { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) };

const FIELDS: RunMetadataFields = {
  runId: "run-1" as RunId,
  dagId: "dag-1" as DagId,
  ownerTeam: markTeam("sales"),
  input: { x: 1 },
  authority: UNBROKERED,
  status: { kind: "queued" },
  createdAtMs: timestamp(100),
  updatedAtMs: timestamp(100),
};

/** Metadata the encoding writes but the parse would refuse: a suspended status with an empty prompt. */
const UNREADABLE_BACK: RunMetadataFields = { ...FIELDS, status: { kind: "suspended", nodeId: "review" as NodeId, prompt: "" as NonEmptyString } };

const encoded = (fields: RunMetadataFields): string => {
  const bytes = serializeRunMeta(fields);
  if (!bytes.ok) throw new Error(`fixture: ${bytes.error.kind}`);
  return bytes.value;
};

const SUBJECT = { operation: "test", root: "value", subject: "test value" } as const;

describe("parseStoredMeta", () => {
  it("reads the encoding's bytes back as the record, the RecordedRun brand's one parse", () => {
    expect<unknown>(parseStoredMeta(encoded(FIELDS))).toEqual(ok(recordedAs(FIELDS)));
  });

  it("refuses bytes that are not the encoding's JSON at the unreadable stage", () => {
    const parsed = parseStoredMeta("{not json");
    expect(parsed.ok ? undefined : parsed.error.kind).toBe("unreadable");
  });

  it("refuses JSON that is not run metadata at the invalid-shape stage, naming the part and never the value", () => {
    const stored = JSON.stringify({ ...JSON.parse(encoded(FIELDS)), authority: { kind: "unbrokered", secret: "s3cr3t-value" } });
    const parsed = parseStoredMeta(stored);
    if (parsed.ok) throw new Error("expected a refusal");
    expect(parsed.error.kind).toBe("invalid-shape");
    expect(parsed.error.error).toContain("authority-corrupt at authority.access");
    expect(parsed.error.error).not.toContain("s3cr3t-value");
  });

  it("keeps a review's own deadline and its stored effective window; a record from before ADR-0144 has neither, and one that is no window is refused", () => {
    const status = { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("ok?") } as const;
    const withDeadline: RunMetadataFields = { ...FIELDS, status: { ...status, decideWithinMs: asReviewWindowMs(60_000)! } };
    expect<unknown>(parseStoredMeta(encoded(withDeadline))).toEqual(ok(recordedAs(withDeadline)));
    const withWindow: RunMetadataFields = { ...FIELDS, status: { ...status, decideWithinMs: asReviewWindowMs(60_000)!, reviewWindowMs: asReviewWindowMs(30_000)! } };
    expect<unknown>(parseStoredMeta(encoded(withWindow))).toEqual(ok(recordedAs(withWindow)));
    expect(encoded({ ...FIELDS, status })).not.toContain("decideWithinMs");
    expect(encoded({ ...FIELDS, status })).not.toContain("reviewWindowMs");
    expect<unknown>(parseStoredMeta(encoded({ ...FIELDS, status }))).toEqual(ok(recordedAs({ ...FIELDS, status })));
    for (const field of ["decideWithinMs", "reviewWindowMs"] as const) {
      for (const value of [0, 1.5, "60000", null]) {
        const stored = JSON.stringify({ ...JSON.parse(encoded(FIELDS)), status: { ...status, [field]: value } });
        const parsed = parseStoredMeta(stored);
        expect(parsed.ok ? undefined : parsed.error.kind).toBe("invalid-shape");
      }
    }
  });

  it("refuses an unknown status kind", () => {
    const stored = JSON.stringify({ ...JSON.parse(encoded(FIELDS)), status: { kind: "paused" } });
    const parsed = parseStoredMeta(stored);
    expect(parsed.ok ? undefined : parsed.error.kind).toBe("invalid-shape");
  });

  it("round-trips the cancelled terminal status (#237)", () => {
    const cancelled: RunMetadataFields = { ...FIELDS, status: { kind: "cancelled" } };
    expect<unknown>(parseStoredMeta(encoded(cancelled))).toEqual(ok(recordedAs(cancelled)));
  });
});

describe("parseRunCreationIntent", () => {
  const frame = (kind: string, metadata: unknown): unknown => ({ kind, metadata, checkpoint: "ckpt" });

  it("parses each frame kind, its metadata through the brand's parse", () => {
    const metadata = fromJson(encoded(FIELDS));
    for (const kind of ["run-creation-preparation", "run-creation-intent"] as const) {
      expect<unknown>(parseRunCreationIntent(frame(kind, metadata))).toEqual(ok({ kind, metadata: recordedAs(FIELDS), checkpoint: "ckpt" }));
    }
  });

  it("refuses an unknown frame kind, and a frame whose metadata the parse refuses", () => {
    expect(parseRunCreationIntent(frame("run-creation-draft", fromJson(encoded(FIELDS)))).ok).toBe(false);
    expect(parseRunCreationIntent(frame("run-creation-intent", { runId: "run-1" })).ok).toBe(false);
  });
});

describe("encodeReadable", () => {
  it("answers the lossless encoding when the reader reads back exactly what was written", () => {
    expect(encodeReadable({ a: 1 }, { a: 1 }, (raw) => ok(raw), SUBJECT)).toEqual(ok('{"a":1}'));
  });

  it("refuses, naming the subject, when the reader alters or refuses what was written", () => {
    const refused = err({ kind: "internal-invariant-violated", message: "test value does not read back as written", context: {} } as const);
    expect(encodeReadable({ a: 1 }, { a: 1 }, () => ok({ a: 2 }), SUBJECT)).toEqual(refused);
    expect(encodeReadable({ a: 1 }, { a: 1 }, () => err("no"), SUBJECT)).toEqual(refused);
  });

  it("refuses a value the lossless encoding cannot hold, before any read", () => {
    let read = false;
    const encodedBig = encodeReadable({ a: 1n }, { a: 1n }, (raw) => {
      read = true;
      return ok(raw);
    }, SUBJECT);
    expect({ ok: encodedBig.ok, read }).toEqual({ ok: false, read: false });
  });
});

describe("serializeRunMeta", () => {
  it("writes the authority in its stored form, and the bytes parse back to the fields", () => {
    const bytes = encoded(FIELDS);
    expect(JSON.parse(bytes).authority).toEqual(JSON.parse(JSON.stringify(serializeRunAuthority(UNBROKERED))));
    expect<unknown>(parseStoredMeta(bytes)).toEqual(ok(recordedAs(FIELDS)));
  });

  it("refuses metadata the parse would refuse, so it is never written", () => {
    expect(serializeRunMeta(UNREADABLE_BACK)).toEqual(
      err({ kind: "internal-invariant-violated", message: "run metadata does not read back as written", context: {} }),
    );
  });
});

describe("serializeRunCreationIntent", () => {
  it("writes a frame whose metadata is in stored form and which parses back to the intent", () => {
    const bytes = serializeRunCreationIntent("run-creation-intent", FIELDS, "ckpt");
    if (!bytes.ok) throw new Error(bytes.error.kind);
    expect(JSON.parse(bytes.value).metadata).toEqual(JSON.parse(encoded(FIELDS)));
    expect<unknown>(parseRunCreationIntent(fromJson(bytes.value))).toEqual(
      ok({ kind: "run-creation-intent", metadata: recordedAs(FIELDS), checkpoint: "ckpt" }),
    );
  });

  it("refuses an intent whose metadata the parse would refuse", () => {
    expect(serializeRunCreationIntent("run-creation-preparation", UNREADABLE_BACK, "ckpt")).toEqual(
      err({ kind: "internal-invariant-violated", message: "run creation intent does not read back as written", context: {} }),
    );
  });
});
