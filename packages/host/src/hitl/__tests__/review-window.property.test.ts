/** When a review closes, and that its run is kept past it (ADR-0137). */

import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { asReviewWindowMs, nonEmptyString } from "@fuguejs/framework";
import type { NodeId } from "@fuguejs/framework";
import { durationOfSeconds, epochMsOf } from "../../domain/duration.js";
import { reviewClosesAt, reviewWindowClosed, reviewWindowOf, runRetentionSecOf, sameSuspension } from "../review-window.js";
import type { RunStatus, SuspendedStatus } from "../run-status.js";
import { tryRunTimestampMs } from "../types.js";
import { unwrap } from "./fixtures/identity-generators.js";

const SUSPENDED: SuspendedStatus = { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("ok?") };
const parkedAt = fc.integer({ min: 0, max: 4_000_000_000_000 }).map((ms) => unwrap(tryRunTimestampMs(ms)));
const windowSec = fc.integer({ min: 60, max: 31_536_000 });
const HOUR_SEC = 3_600;
const gateWindow = fc.integer({ min: 1_000, max: 100_000_000_000 }).map((ms) => asReviewWindowMs(ms)!);

describe("the review window (ADR-0137)", () => {
  it("is open for exactly its length, and once closed never opens again", async () => {
    await fc.assert(fc.property(parkedAt, windowSec, fc.nat(1e12), (updatedAtMs, sec, later) => {
      const closed = (elapsedMs: number) => reviewWindowClosed({ status: SUSPENDED, updatedAtMs }, durationOfSeconds(sec), epochMsOf(updatedAtMs + elapsedMs));
      expect(closed(later % (sec * 1000))).toBe(false);
      expect(closed(sec * 1000 + later)).toBe(true);
    }));
  });

  it("a gate's own deadline can only bring the end forward, never past the host's, and one of the two is always the end (ADR-0144)", async () => {
    await fc.assert(fc.property(parkedAt, windowSec, gateWindow, (updatedAtMs, sec, decideWithinMs) => {
      const host = durationOfSeconds(sec);
      const own = reviewClosesAt({ status: { ...SUSPENDED, decideWithinMs }, updatedAtMs }, host) - updatedAtMs;
      expect(own).toBeLessThanOrEqual(host);
      expect(own).toBeLessThanOrEqual(decideWithinMs);
      expect([host, decideWithinMs] as readonly number[]).toContain(own);
      // What the reviewer is told is what is enforced.
      expect(reviewWindowOf(host, decideWithinMs) as number).toBe(own);
    }));
  });

  it("a stored effective window is the one enforced, whatever host window is configured now (ADR-0144, amended)", async () => {
    await fc.assert(fc.property(parkedAt, windowSec, gateWindow, (updatedAtMs, sec, reviewWindowMs) => {
      const status = { ...SUSPENDED, reviewWindowMs };
      const host = durationOfSeconds(sec);
      expect<number>(reviewClosesAt({ status, updatedAtMs }, host)).toBe(updatedAtMs + reviewWindowMs);
      expect(reviewWindowClosed({ status, updatedAtMs }, host, epochMsOf(updatedAtMs + reviewWindowMs - 1))).toBe(false);
      expect(reviewWindowClosed({ status, updatedAtMs }, host, epochMsOf(updatedAtMs + reviewWindowMs))).toBe(true);
    }));
  });

  it("concerns only a run waiting for a review", async () => {
    const others: readonly RunStatus[] = [
      { kind: "queued" }, { kind: "running" }, { kind: "completed", output: null },
      { kind: "reauthorized", nodeId: "review" as NodeId },
      { kind: "awaiting-reauthorization", nodeId: "review" as NodeId, capability: "c", reason: "refused" },
    ];
    await fc.assert(fc.property(fc.constantFrom(...others), parkedAt, windowSec, (status, updatedAtMs, sec) => {
      expect(reviewWindowClosed({ status, updatedAtMs }, durationOfSeconds(sec), epochMsOf(updatedAtMs + sec * 2_000))).toBe(false);
    }));
  });

  it("a run is in the same suspension only at the same gate since the same write", async () => {
    const suspension = fc.record({ nodeId: fc.constantFrom("review" as NodeId, "send" as NodeId), at: parkedAt })
      .map(({ nodeId, at }) => ({ nodeId, record: { status: { ...SUSPENDED, nodeId } satisfies RunStatus, updatedAtMs: at } }));
    await fc.assert(fc.property(suspension, suspension, (a, b) => {
      expect(sameSuspension(a.record, { ...a.record })).toBe(true);
      expect(sameSuspension(a.record, { ...a.record, status: b.record.status })).toBe(a.nodeId === b.nodeId);
      expect(sameSuspension(a.record, { ...a.record, updatedAtMs: b.record.updatedAtMs })).toBe(a.record.updatedAtMs === b.record.updatedAtMs);
    }));
  });

  it("the run outlives its review by hours, so a host that was down can still end it", async () => {
    await fc.assert(fc.property(windowSec, (sec) => {
      expect(runRetentionSecOf(sec) - sec).toBeGreaterThanOrEqual(12 * HOUR_SEC);
    }));
  });
});
