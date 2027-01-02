/**
 * Whether a run has something to do now: the one rule behind the worker's own
 * reconciliation (which run to wake), its handling of a wake at a review, and the
 * supervisor's (which tenant needs a worker, ADR-0135). Two copies would leave a run that one side waits for and the
 * other never starts.
 */

import { match } from "ts-pattern";
import { ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import type { HostError } from "../domain/host-error.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { DecisionStorePort, RunStorePort } from "./ports.js";
import { reviewWindowClosed } from "./review-window.js";
import { reauthorizationWindowOpen } from "./run-view.js";
import type { RunMetadata } from "./types.js";

type Decisions = Pick<DecisionStorePort, "getDecision">;

/** When the question is asked, and the longest the host keeps a review open. */
export type RunWorkClock = { readonly nowMs: EpochMs; readonly hostWindow: DurationMs };

export const runHasWork = (
  decisions: Decisions,
  record: RunMetadata,
  { nowMs, hostWindow }: RunWorkClock,
): Promise<Result<boolean, HostError>> =>
  match(record.status)
    .returnType<Promise<Result<boolean, HostError>>>()
    .with({ kind: "queued" }, { kind: "running" }, { kind: "reauthorized" }, async () => ok(true))
    // A parked gate has work once a decision is durably recorded, or once its window closed: then it is to be ended.
    .with({ kind: "suspended" }, async ({ nodeId }) => {
      if (reviewWindowClosed(record, hostWindow, nowMs)) return ok(true);
      const decision = await decisions.getDecision(record.runId, nodeId);
      return decision.ok ? ok(decision.value !== null) : decision;
    })
    // Parked until its initiator re-authorizes; once its window closed, the work is to expire it (AS-027).
    .with({ kind: "awaiting-reauthorization" }, async () => ok(!reauthorizationWindowOpen(record, nowMs)))
    .with({ kind: "completed" }, { kind: "failed" }, { kind: "cancelled" }, async () => ok(false))
    .exhaustive();

interface TenantRunStores {
  readonly runStore: Pick<RunStorePort, "listActiveRunIds" | "getMetadata">;
  readonly decisions: Decisions;
}

const workOf = async (
  { runStore, decisions }: TenantRunStores,
  runId: RunId,
  clock: RunWorkClock,
): Promise<Result<boolean, HostError>> => {
  const record = await runStore.getMetadata(runId);
  if (!record.ok) return record;
  return record.value === null ? ok(false) : runHasWork(decisions, record.value, clock);
};

/**
 * Whether any run of the tenant has work, held or not. An Err means the stores
 * could not say. A stored value they refuse to parse (`internal-invariant-violated`)
 * is no work: a worker could only report it, as the store does here.
 */
export const tenantHasWork = async (stores: TenantRunStores, clock: RunWorkClock): Promise<Result<boolean, HostError>> => {
  const active = await stores.runStore.listActiveRunIds();
  if (!active.ok) return active;
  for (const runId of active.value) {
    const work = await workOf(stores, runId, clock);
    if (work.ok && work.value) return work;
    if (!work.ok && work.error.kind !== "internal-invariant-violated") return work;
  }
  return ok(false);
};
