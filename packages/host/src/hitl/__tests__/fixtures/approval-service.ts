/**
 * The HITL run service over one stored run, for the suites of the channels an
 * approval arrives through (the runs routes, the Teams bot).
 *
 * The service is the production one (createHitlRunService) over the production
 * decision store on in-memory Redis, so an attempt is authorized, decided,
 * audited and answered by the code that does it in production, never by a copy
 * of its rules: a suite that wants `duplicate` sends the same attempt twice.
 * What a suite reads back is what the attempt left behind: the request the
 * channel handed over, the audit record, and the decision stored at the gate.
 */

import { err, nonEmptyString, ok } from "@fuguejs/framework";
import type { DagId, NodeId, RunId } from "@fuguejs/framework";
import { createRedisDecisionStore } from "../../adapters/decision-store.js";
import { createInMemoryHitlRedis } from "../../adapters/__tests__/fixtures/in-memory-hitl-redis.js";
import type { HitlDecisionAuditRecord } from "../../decision.js";
import type { CancelAuditRecord } from "../../cancel-run.js";
import { isTerminalRunStatus } from "../../run-status.js";
import { createHitlRunService } from "../../service.js";
import type { HitlRunService } from "../../service.js";
import type { DecisionStorePort, HumanReviewNotifierPort, RunStorePort } from "../../ports.js";
import { tryRunTimestampMs } from "../../types.js";
import type { ApprovalRequest, HitlDecision, ReviewOpening, RunMetadata } from "../../types.js";
import { recordedAs } from "../../../domain/__tests__/fixtures/admitted-run.js";
import { markTeam } from "../../../domain/auth.js";
import { durationOfSeconds } from "../../../domain/duration.js";
import { unbrokeredAccessOf } from "../../../domain/run-access.js";
import { tenantId } from "../../../domain/tenant.js";
import { BINDING_RUN_AUTHORITY } from "./run-authority-owner.js";
import type { HitlRunAuthority } from "./run-authority-owner.js";
import { unwrap } from "./identity-generators.js";

const TENANT = unwrap(tenantId("tenant-a"));

type ApprovalServiceOptions = {
  /** The gates awaiting a decision; the one the run is suspended at unless given. */
  readonly openGates?: readonly NodeId[] | undefined;
  /** What a parked run's view names as its audience; an unconfigured delegation leg unless given. */
  readonly delegatedAudience?: HitlRunAuthority["delegatedAudience"];
  /** The notifier the service gets: a test that reads "card closed" substitutes one. */
  readonly notifier?: HumanReviewNotifierPort;
};

export type ApprovalService = HitlRunService & {
  /** Every request the channel handed the service, in order. */
  readonly requests: readonly ApprovalRequest[];
  /** Every attempt's audit record, in order. */
  readonly audited: readonly HitlDecisionAuditRecord[];
  /** Every cancellation attempt's audit record, in order. */
  readonly cancelAudited: readonly CancelAuditRecord[];
  /** The decision stored at `nodeId`'s gate, or null. */
  readonly decisionAt: (nodeId: string) => Promise<HitlDecision | null>;
  /** The opening `nodeId`'s gate is in, for a review to ask about. */
  readonly openingAt: (nodeId: string) => Promise<ReviewOpening>;
  /** Consumes `nodeId`'s decision and opens its gate again, as a run sent back to it does. */
  readonly reopen: (nodeId: string) => Promise<void>;
};

const unreached = (port: string) => async (): Promise<never> => {
  throw new Error(`an approval never reaches ${port}`);
};

/** A run store holding one record, whose cancel moves it to `cancelled` once. */
const storeOf = (initial: RunMetadata | null): RunStorePort => {
  let record = initial;
  return {
    getMetadata: async (runId) => ok(record?.runId === runId ? record : null),
    create: unreached("create"),
    get: unreached("get"),
    async cancel(runId) {
      if (record?.runId !== runId) return err({ kind: "run-not-found", runId });
      if (record.status.kind === "cancelled") return ok({ kind: "already-cancelled", record });
      if (isTerminalRunStatus(record.status)) return ok({ kind: "already-ended", record });
      record = { ...record, status: { kind: "cancelled" }, updatedAtMs: record.updatedAtMs };
      return ok({ kind: "cancelled", record });
    },
    beginExecution: unreached("beginExecution"),
    saveCheckpoint: unreached("saveCheckpoint"),
    setStatus: unreached("setStatus"),
    countActiveRuns: async () => ok(record === null || isTerminalRunStatus(record.status) ? 0 : 1),
    listActiveRunIds: async () => ok(record === null || isTerminalRunStatus(record.status) ? [] : [record.runId]),
    getRunVersioned: unreached("getRunVersioned"),
    markReauthorized: unreached("markReauthorized"),
  };
};

const gatesOf = (record: RunMetadata | null): readonly NodeId[] => (record?.status.kind === "suspended" ? [record.status.nodeId] : []);

/** `store`, each of `gates` marked pending for `record`'s run before anything else reaches it. */
const withOpenGates = (store: DecisionStorePort, record: RunMetadata | null, gates: readonly NodeId[]): DecisionStorePort => {
  const opened = Promise.all(record === null ? [] : gates.map(async (gate) => unwrap(await store.preparePending(record.runId, gate))));
  return {
    ...store,
    resolvePending: async (runId, nodeId, decision, opening) => {
      await opened;
      return store.resolvePending(runId, nodeId, decision, opening);
    },
  };
};

/** The service holding `record` (`null`: no run), its clock at 1 ms, the instant the suites' records were last updated. */
export const approvalServiceOver = (record: RunMetadata | null, options: ApprovalServiceOptions = {}): ApprovalService => {
  const requests: ApprovalRequest[] = [];
  const audited: HitlDecisionAuditRecord[] = [];
  const cancelAudited: CancelAuditRecord[] = [];
  const decisions = createRedisDecisionStore(createInMemoryHitlRedis().redis, TENANT, { ttlSec: 3_600 });
  const silent = () => {};
  const openGates = options.openGates ?? gatesOf(record);
  const openingAt = async (nodeId: string): Promise<ReviewOpening> =>
    unwrap(await decisions.preparePending(record?.runId ?? ("run-1" as RunId), nodeId as NodeId)).opening;
  const service = createHitlRunService({
    runStore: storeOf(record),
    runQueue: { enqueue: async () => ok(undefined), isHeld: async () => ok(false) },
    decisions: withOpenGates(decisions, record, openGates),
    notifier: options.notifier ?? { notify: unreached("the notifier") },
    executor: { seedCheckpoint: unreached("the executor"), run: unreached("the executor") },
    clock: () => 1,
    runAuthority: { ...BINDING_RUN_AUTHORITY, delegatedAudience: options.delegatedAudience ?? BINDING_RUN_AUTHORITY.delegatedAudience },
    runTtl: durationOfSeconds(3_600),
    tenant: TENANT,
    audit: {
      info: (message, data) => {
        // approve-run.ts writes its approvalAuditOf record, and nothing else, under this message.
        if (message === "hitl-decision") audited.push(data as unknown as HitlDecisionAuditRecord);
        // The LogPort carries the record as plain fields; the caller's type states their shape.
        if (message === "hitl-cancel") cancelAudited.push(data as unknown as CancelAuditRecord);
      },
      warn: silent,
      error: silent,
    },
  });
  return {
    ...service,
    requests,
    audited,
    cancelAudited,
    recordApproval: (runId, request) => {
      requests.push(request);
      return service.recordApproval(runId, request);
    },
    decisionAt: async (nodeId) => (record === null ? null : unwrap(await decisions.getDecision(record.runId, nodeId as NodeId))),
    openingAt,
    reopen: async (nodeId) => {
      if (record !== null) unwrap(await decisions.clear(record.runId, nodeId as NodeId));
      await openingAt(nodeId);
    },
  };
};

/** run-1 of the lead-desk DAG, owned by sales, parked at its `review` gate. */
export const suspendedRecord = (overrides: Partial<RunMetadata> = {}): RunMetadata =>
  recordedAs({
    runId: "run-1" as RunId,
    dagId: "lead-desk" as DagId,
    ownerTeam: markTeam("sales"),
    input: {},
    authority: { kind: "unbrokered", principal: { kind: "agent" }, access: unbrokeredAccessOf([]) },
    status: { kind: "suspended", nodeId: "review" as NodeId, prompt: nonEmptyString("ok?") },
    createdAtMs: unwrap(tryRunTimestampMs(1)),
    updatedAtMs: unwrap(tryRunTimestampMs(1)),
    ...overrides,
  });
