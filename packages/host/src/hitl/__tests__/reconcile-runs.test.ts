/** Reconciliation pipelines each active run's reads instead of inspecting one run at a time (#237). */

import { describe, expect, it } from "bun:test";
import { ok } from "@fuguejs/framework";
import type { DagId, RunId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { durationOfSeconds } from "../../domain/duration.js";
import { unbrokeredAccessOf } from "../../domain/run-access.js";
import { recordedAs } from "../../domain/__tests__/fixtures/admitted-run.js";
import { reconcileActiveRuns } from "../reconcile-runs.js";
import { tryRunTimestampMs } from "../types.js";
import { createConcurrencyProbe } from "./fixtures/pipeline-probe.js";
import type { RunRecord, RunTimestampMs } from "../types.js";

const timestamp = (value: number): RunTimestampMs => {
  const parsed = tryRunTimestampMs(value);
  if (!parsed.ok) throw new Error(`invalid test timestamp: ${parsed.error}`);
  return parsed.value;
};

const queuedRecord = (runId: string): RunRecord =>
  recordedAs({
    runId: runId as RunId,
    dagId: "dag-1" as DagId,
    ownerTeam: markTeam("sales"),
    input: {},
    authority: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) },
    status: { kind: "queued" },
    checkpoint: '{"state":{"kind":"pending"}}',
    approvals: [],
    createdAtMs: timestamp(100),
    updatedAtMs: timestamp(100),
  });

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe("reconcileActiveRuns pipelining (#237)", () => {
  it("issues every active run's isHeld and record reads concurrently, then wakes each run with work", async () => {
    const runs = new Map<string, RunRecord>([["a", queuedRecord("a")], ["b", queuedRecord("b")]]);
    const probe = createConcurrencyProbe();
    // The row reads only the four seams reconciliation uses; no other port method is reached.
    const ctx = {
      runStore: {
        listActiveRunIds: async () => ok(["a" as RunId, "b" as RunId]),
        get: (runId: RunId) => probe.measured("get", async () => ok(runs.get(String(runId)) ?? null)),
      },
      decisions: { getDecision: async () => ok(null) },
      runQueue: {
        isHeld: (_runId: RunId) => probe.measured("isHeld", async () => ok(false)),
        enqueue: async () => ok(undefined),
      },
      clock: () => 1,
      runTtl: durationOfSeconds(3_600),
      logger: silentLogger,
    } as unknown as Parameters<typeof reconcileActiveRuns>[0];

    expect(await reconcileActiveRuns(ctx)).toEqual(ok([
      { kind: "woken", runId: "a" as RunId },
      { kind: "woken", runId: "b" as RunId },
    ]));
    expect([probe.peak("isHeld"), probe.peak("get")]).toEqual([2, 2]);
  });
});
