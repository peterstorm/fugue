/**
 * Self-test of the LogPort audit sink and its tagged-record reader.
 */

import { describe, expect, test } from "bun:test";
import { auditPayloadTagged, createCapturingAuditSink } from "./capturing-sinks.js";

describe("createCapturingAuditSink", () => {
  test("records each call on the LogPort audit channel with its level, message and payload, in call order", () => {
    const audit = createCapturingAuditSink();
    const payload = { runId: "run-1", outcome: "accepted" };
    audit.sink.info("hitl-decision", payload);
    audit.sink.warn("capability broker refused authority");
    audit.sink.error("capability broker audit emission failed — record may be lost", { runId: "run-2" });
    expect(audit.records).toEqual([
      { method: "info", args: ["hitl-decision", payload] },
      { method: "warn", args: ["capability broker refused authority"] },
      { method: "error", args: ["capability broker audit emission failed — record may be lost", { runId: "run-2" }] },
    ]);
  });
});

describe("auditPayloadTagged", () => {
  const TAG = "hitl-decision";
  const payload = { runId: "run-1", outcome: "accepted" };

  test("a record whose message is the tag answers its payload, at any level", () => {
    expect(auditPayloadTagged({ method: "info", args: [TAG, payload] }, TAG)).toBe(payload);
    expect(auditPayloadTagged({ method: "warn", args: [TAG, payload] }, TAG)).toBe(payload);
  });

  test("a tagged record without a payload answers {}, which no audit record schema accepts", () => {
    expect(auditPayloadTagged({ method: "info", args: [TAG] }, TAG)).toEqual({});
  });

  test("a record under any other message is not tagged, even when its payload carries the tag as a value", () => {
    expect(auditPayloadTagged({ method: "info", args: ["delegation-reauthorization", payload] }, TAG)).toBeUndefined();
    expect(auditPayloadTagged({ method: "info", args: ["capability broker minted authority", { event: TAG, outcome: "accepted" }] }, TAG)).toBeUndefined();
    expect(auditPayloadTagged({ method: "info", args: [`${TAG}-extra`, payload] }, TAG)).toBeUndefined();
  });

  test("reads exactly what production's audit channel writes through the capturing sink", () => {
    const audit = createCapturingAuditSink();
    audit.sink.info("capability broker minted authority", { runId: "run-1", outcome: TAG });
    audit.sink.info(TAG, payload);
    expect(audit.records.map((call) => auditPayloadTagged(call, TAG))).toEqual([undefined, payload]);
  });
});
