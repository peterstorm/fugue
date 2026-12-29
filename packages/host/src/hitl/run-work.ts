/**
 * Whether a run has something to do now: the one rule behind the worker's own
 * reconciliation (which run to wake) and the supervisor's (which tenant needs a
 * worker, ADR-0135). Two copies would leave a run that one side waits for and the
 * other never starts.
 */

import { match } from "ts-pattern";
import { ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { EpochMs } from "../domain/primitives.js";
import type { DecisionStorePort, RunStorePort } from "./ports.js";
import { reauthorizationWindowOpen } from "./run-view.js";
import type { RunMetadata } from "./types.js";

type Decisions = Pick<DecisionStorePort, "getDecision">;

export const runHasWork = (
  decisions: Decisions,
  record: RunMetadata,
  nowMs: EpochMs,
): Promise<Result<boolean, HostError>> =>
  match(record.status)
    .returnType<Promise<Result<boolean, HostError>>>()
    .with({ kind: "queued" }, { kind: "running" }, { kind: "reauthorized" }, async () => ok(true))
    // A parked gate has work only once a decision is durably recorded.
    .with({ kind: "suspended" }, async ({ nodeId }) => {
      const decision = await decisions.getDecision(record.runId, nodeId);
      return decision.ok ? ok(decision.value !== null) : decision;
    })
    // Parked until its initiator re-authorizes; once its window closed, the work is to expire it (AS-027).
    .with({ kind: "awaiting-reauthorization" }, async () => ok(!reauthorizationWindowOpen(record, nowMs)))
    .with({ kind: "completed" }, { kind: "failed" }, async () => ok(false))
    .exhaustive();

interface TenantRunStores {
  readonly runStore: Pick<RunStorePort, "listActiveRunIds" | "getMetadata">;
  readonly decisions: Decisions;
}

/**
 * Whether any run of the tenant has work, held or not. An Err means Redis could
 * not say. A record that cannot be read is no work: a worker could only report
 * it, and does whenever it runs.
 */
export const tenantHasWork = async (
  { runStore, decisions }: TenantRunStores,
  nowMs: EpochMs,
): Promise<Result<boolean, HostError>> => {
  const active = await runStore.listActiveRunIds();
  if (!active.ok) return active;
  for (const runId of active.value) {
    const record = await runStore.getMetadata(runId);
    const work = record.ok && record.value !== null ? await runHasWork(decisions, record.value, nowMs) : record;
    if (!work.ok) {
      if (work.error.kind === "redis-unavailable") return work;
      continue;
    }
    if (work.value === true) return ok(true);
  }
  return ok(false);
};
