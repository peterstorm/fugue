/**
 * Durable run admission parity with the synchronous route (FR-050/FR-051,
 * ADR-0112): a HITL slice takes the same global/per-DAG concurrency slot and
 * circuit-breaker permit, defers with a delayed wakeup when either refuses, and
 * settles the permit by whether its failed outcome counts toward the breaker.
 */

import { describe, it, expect } from "bun:test";
import {
  EXECUTOR_NODE_ID,
  ok,
  runId as mkRunId,
  toJson,
} from "@fuguejs/framework";
import type { DagId, FrameworkError, Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { CircuitState } from "../../domain/circuit-breaker.js";
import type { CircuitConfig, CircuitPort } from "../../domain/circuit-guard.js";
import { acquire, initConcurrency, release, withDagLimit } from "../../domain/concurrency.js";
import type { ConcurrencyState } from "../../domain/concurrency.js";
import { durationOfSeconds } from "../../domain/duration.js";
import { markTeam } from "../../domain/auth.js";
import { tenantId } from "../../domain/tenant.js";
import { admittedOf } from "../../domain/__tests__/fixtures/admitted-run.js";
import { createInMemoryHitlRedis } from "../adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import { createInMemoryRunLeaseAuthority, createInMemoryRunStore } from "../adapters/run-store.js";
import { createRedisDecisionStore } from "../adapters/decision-store.js";
import type { RunExecutorPort, RunExecOutcome, RunLease, RunQueuePort } from "../ports.js";
import { createHitlRunService } from "../service.js";
import { checkpointAt } from "./fixtures/checkpoints.js";
import { unwrap } from "./fixtures/identity-generators.js";
import { BINDING_RUN_AUTHORITY } from "./fixtures/run-authority-owner.js";

const DAG_ID = "test-dag" as DagId;
const TENANT = unwrap(tenantId("tenant-a"));
const TEAM = markTeam("test-team");
const SILENT = { info: () => {}, warn: () => {}, error: () => {} };

const T0 = 1_000;

/** A mutable concurrency cell, as the host's `HostRuntime.concurrency` is. */
interface ConcurrencyCell {
  get: () => ConcurrencyState;
  set: (state: ConcurrencyState) => void;
}

const stateCell = (initial: ConcurrencyState): ConcurrencyCell => {
  let state = initial;
  return { get: () => state, set: (next) => { state = next; } };
};

const completed = (): Result<RunExecOutcome, HostError> =>
  ok({ kind: "completed", output: "ok" });

const failedAs = (error: FrameworkError): Result<RunExecOutcome, HostError> =>
  ok({ kind: "failed", error });

/** Circuit state keyed by DAG, as the host's `circuitBreakers` map. */
const circuitOf = (): CircuitPort & { readonly setDirect: (dagId: DagId, state: CircuitState) => void } => {
  const states = new Map<DagId, CircuitState>();
  return {
    get: (dagId) => states.get(dagId) ?? { state: "closed", failureCount: 0, windowStart: T0 },
    set: (dagId, state) => { states.set(dagId, state); },
    setDirect: (dagId, state) => { states.set(dagId, state); },
  };
};

interface HarnessOptions {
  readonly outcome?: () => Result<RunExecOutcome, HostError>;
  readonly concurrency?: ConcurrencyCell;
  readonly circuit?: CircuitPort;
  readonly circuitConfigOf?: (dagId: DagId) => CircuitConfig;
  readonly deferDelayMs?: number;
}

const harness = (options: HarnessOptions = {}) => {
  const leases = createInMemoryRunLeaseAuthority();
  const runStore = createInMemoryRunStore(leases, () => T0);
  const enqueued: { readonly runId: RunId; readonly delayMs?: number }[] = [];
  const runQueue: RunQueuePort = {
    enqueue: async (runId, opts) => {
      enqueued.push({ runId, ...(opts?.delayMs !== undefined ? { delayMs: opts.delayMs } : {}) });
      return ok(undefined);
    },
    isHeld: async () => ok(false),
  };
  const decisions = createRedisDecisionStore(createInMemoryHitlRedis().redis, TENANT, { ttlSec: 3_600 });
  let executed = 0;
  const executor: RunExecutorPort = {
    seedCheckpoint: async () => ok(toJson(checkpointAt("pending"))),
    run: async () => {
      executed++;
      return (options.outcome ?? completed)();
    },
  };
  const service = createHitlRunService({
    runStore,
    runQueue,
    decisions,
    notifier: { notify: async () => ok(undefined) },
    executor,
    clock: () => T0,
    runAuthority: BINDING_RUN_AUTHORITY,
    runTtl: durationOfSeconds(3_600),
    tenant: TENANT,
    audit: SILENT,
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options.circuit !== undefined ? { circuit: options.circuit } : {}),
    ...(options.circuitConfigOf !== undefined ? { circuitConfigOf: options.circuitConfigOf } : {}),
    ...(options.deferDelayMs !== undefined ? { deferDelayMs: options.deferDelayMs } : {}),
  });
  return {
    service,
    runStore,
    enqueued,
    executed: () => executed,
    leaseOf: (runId: RunId): RunLease => leases.acquire(runId, "worker"),
  };
};

type Harness = ReturnType<typeof harness>;

const startQueuedRun = async (h: Harness, runId: RunId): Promise<void> => {
  const started = await h.service.startRun(admittedOf({ id: DAG_ID, team: TEAM }, runId), null);
  if (!started.ok) throw new Error(`fixture: startRun failed: ${started.error.kind}`);
  h.enqueued.length = 0;
};

const statusKindOf = async (h: Harness, runId: RunId): Promise<string> => {
  const meta = await h.runStore.getMetadata(runId);
  if (!meta.ok || meta.value === null) throw new Error("fixture: run metadata missing");
  return meta.value.status.kind;
};

describe("HITL durable slice admission", () => {
  it("defers a slice when its DAG is at maxConcurrent, then runs once a slot frees", async () => {
    const limited = withDagLimit(initConcurrency(50, 10), DAG_ID, 1);
    const held = acquire(limited, DAG_ID, T0);
    if (!held.ok) throw new Error("fixture: acquire failed");
    const cell = stateCell(held.value.state);
    const h = harness({ concurrency: cell, deferDelayMs: 250 });
    const runId = mkRunId("run-dag-cap");

    await startQueuedRun(h, runId);
    const deferred = await h.service.processRun(h.leaseOf(runId));
    expect(deferred.ok).toBe(true);
    expect(h.executed()).toBe(0);
    expect(await statusKindOf(h, runId)).toBe("queued");
    expect(h.enqueued).toEqual([{ runId, delayMs: 250 }]);
    expect(cell.get().global.current).toBe(1);

    cell.set(release(cell.get(), held.value.token));
    const ran = await h.service.processRun(h.leaseOf(runId));
    expect(ran.ok).toBe(true);
    expect(h.executed()).toBe(1);
    expect(await statusKindOf(h, runId)).toBe("completed");
    expect(cell.get().global.current).toBe(0);
  });

  it("defers a slice when the global limit is full", async () => {
    const cell = stateCell(initConcurrency(1, 10));
    const other = "other-dag" as DagId;
    const held = acquire(cell.get(), other, T0);
    if (!held.ok) throw new Error("fixture: acquire failed");
    cell.set(held.value.state);
    const h = harness({ concurrency: cell, deferDelayMs: 125 });
    const runId = mkRunId("run-global-cap");

    await startQueuedRun(h, runId);
    const deferred = await h.service.processRun(h.leaseOf(runId));
    expect(deferred.ok).toBe(true);
    expect(h.executed()).toBe(0);
    expect(await statusKindOf(h, runId)).toBe("queued");
    expect(h.enqueued).toEqual([{ runId, delayMs: 125 }]);
    expect(cell.get().global.current).toBe(1);
  });

  it("defers an open circuit without executing and frees the concurrency slot", async () => {
    const circuit = circuitOf();
    circuit.setDirect(DAG_ID, {
      state: "open",
      openedAt: T0,
      reason: { kind: "threshold-exceeded", threshold: 1, windowMs: 1_000 },
    });
    const config: CircuitConfig = { threshold: 1, windowMs: 1_000, cooldownMs: 500 };
    const cell = stateCell(initConcurrency(50, 10));
    const h = harness({ concurrency: cell, circuit, circuitConfigOf: () => config, deferDelayMs: 999 });
    const runId = mkRunId("run-open-circuit");

    await startQueuedRun(h, runId);
    const deferred = await h.service.processRun(h.leaseOf(runId));
    expect(deferred.ok).toBe(true);
    expect(h.executed()).toBe(0);
    expect(await statusKindOf(h, runId)).toBe("queued");
    expect(h.enqueued).toEqual([{ runId, delayMs: 500 }]);
    expect(cell.get().global.current).toBe(0);
  });

  it("counts a failed slice toward the breaker and defers the next run once it opens", async () => {
    const circuit = circuitOf();
    const config: CircuitConfig = { threshold: 1, windowMs: 1_000, cooldownMs: 400 };
    const cell = stateCell(initConcurrency(50, 10));
    const crash: FrameworkError = {
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId: EXECUTOR_NODE_ID,
      message: "boom",
    };
    const h = harness({
      outcome: () => failedAs(crash),
      concurrency: cell,
      circuit,
      circuitConfigOf: () => config,
      deferDelayMs: 999,
    });

    const first = mkRunId("run-fail-1");
    await startQueuedRun(h, first);
    expect((await h.service.processRun(h.leaseOf(first))).ok).toBe(true);
    expect(await statusKindOf(h, first)).toBe("failed");
    expect(circuit.get(DAG_ID)).toMatchObject({ state: "closed", failureCount: 1 });
    expect(cell.get().global.current).toBe(0);

    const second = mkRunId("run-fail-2");
    await startQueuedRun(h, second);
    expect((await h.service.processRun(h.leaseOf(second))).ok).toBe(true);
    expect(await statusKindOf(h, second)).toBe("failed");
    expect(circuit.get(DAG_ID).state).toBe("open");

    const third = mkRunId("run-fail-3");
    await startQueuedRun(h, third);
    expect((await h.service.processRun(h.leaseOf(third))).ok).toBe(true);
    expect(h.executed()).toBe(2);
    expect(await statusKindOf(h, third)).toBe("queued");
    expect(h.enqueued).toEqual([{ runId: third, delayMs: 400 }]);
    expect(cell.get().global.current).toBe(0);
  });

  it("does not count a settled refusal toward the breaker", async () => {
    const circuit = circuitOf();
    const config: CircuitConfig = { threshold: 1, windowMs: 1_000, cooldownMs: 400 };
    const cell = stateCell(initConcurrency(50, 10));
    const refusal: FrameworkError = { kind: "policy-refusal", scope: "test", agentClientId: "agent" };
    let nextOutcome = (): Result<RunExecOutcome, HostError> => failedAs(refusal);
    const h = harness({
      outcome: () => nextOutcome(),
      concurrency: cell,
      circuit,
      circuitConfigOf: () => config,
    });

    const first = mkRunId("run-refusal");
    await startQueuedRun(h, first);
    expect((await h.service.processRun(h.leaseOf(first))).ok).toBe(true);
    expect(await statusKindOf(h, first)).toBe("failed");
    expect(circuit.get(DAG_ID)).toMatchObject({ state: "closed", failureCount: 0 });

    nextOutcome = completed;
    const second = mkRunId("run-after-refusal");
    await startQueuedRun(h, second);
    expect((await h.service.processRun(h.leaseOf(second))).ok).toBe(true);
    expect(h.executed()).toBe(2);
    expect(await statusKindOf(h, second)).toBe("completed");
    expect(cell.get().global.current).toBe(0);
  });
});
