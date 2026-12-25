/** Reads of the authoritative records a world holds, and of every surface a credential could leak to. */

import type { CapturingAuditSink } from "./capturing-sinks.js";
import { capturedSurfaces } from "./credential-sentinel.js";
import type { CapturedSurfaces } from "./credential-sentinel.js";
import { parseOrFail } from "./parse.js";
import { checkpointEnvelopeSchema } from "./hitl-wire-schemas.js";
import type { ApprovalRecord } from "./hitl-wire-schemas.js";
import { CUSTODY_KEYSPACE, custodyKeyOf } from "./acceptance-world.js";
import type { NodeObservation } from "./hitl-dags.js";
import { checkpointKeyOf, decodeStored, HITL_KEYSPACE, runKeyOf } from "./hitl-fixtures.js";
import type { HitlWorld } from "./hitl-world.js";
import type { GraphCall } from "./hitl-edges.js";

type StoredEntry = { readonly key: string; readonly value: string };

/** The run record's stored value, decoded. */
export const storedRunRecord = (world: Pick<HitlWorld, "storage">, runId: string): unknown => {
  const stored = exactEntry(world, runKeyOf(runId));
  if (stored === undefined) throw new Error(`no run record is stored for ${runId}`);
  return decodeStored(stored.value);
};

/** The persisted approvals of the run's checkpoint envelope, or undefined while no checkpoint is stored for it. */
export const storedApprovals = (world: Pick<HitlWorld, "storage">, runId: string): readonly ApprovalRecord[] | undefined => {
  const stored = exactEntry(world, checkpointKeyOf(runId));
  return stored === undefined ? undefined : parseOrFail(checkpointEnvelopeSchema, decodeStored(stored.value), "the checkpoint envelope").approvals;
};

/** The persisted approvals of the run's checkpoint envelope; no checkpoint stored fails the testcase. */
export const approvalsOf = (world: Pick<HitlWorld, "storage">, runId: string): readonly ApprovalRecord[] => {
  const approvals = storedApprovals(world, runId);
  if (approvals === undefined) throw new Error(`no checkpoint is stored for ${runId}`);
  return approvals;
};

export const siteReads = (world: Pick<HitlWorld, "graph">): readonly GraphCall[] =>
  world.graph.filter((g) => g.method === "GET" && g.url.includes("/sites/"));

/** Every source surfacesOf reads: the world's capturing edges, the wiring's audit channel and what its capability nodes saw. */
type SurfaceSources = Pick<HitlWorld, "logger" | "proxyLogger" | "tracer" | "responses" | "errors" | "storage" | "bot" | "webhook"> &
  Pick<NodeObservation, "handles" | "origins" | "handleFailures"> & {
    readonly audit: CapturingAuditSink;
    /** Every notification handed to the notifiers; the scan reads each as it was handed over, whatever its shape. */
    readonly notifications: readonly unknown[];
  };

/**
 * Every surface FR-022 names, each from where the HITL world captures it:
 * logs (the worker's and proxyToWorker's), audit, spans, HTTP responses, errors (proxy failures and failures a
 * handle answered), the handles the capability nodes were handed, the rest of
 * each node context (origins), the HITL and custody keyspaces, and everything
 * the notifiers and their transports received.
 */
export const surfacesOf = (world: SurfaceSources): CapturedSurfaces =>
  capturedSurfaces({
    logs: [...world.logger.lines, ...world.proxyLogger.lines],
    audit: world.audit.records,
    spans: world.tracer.spans,
    httpResponses: world.responses.flatMap((r) => [r.text, r.json]),
    errors: [...world.errors, ...world.handleFailures],
    handles: world.handles,
    origins: world.origins,
    runRecords: world.storage.entries(HITL_KEYSPACE),
    custodyAtRest: world.storage.entries(CUSTODY_KEYSPACE),
    notifications: [...world.notifications, ...world.bot.sent, ...world.bot.edited, ...world.webhook.posted],
  });

/** The live entry stored under exactly `key` (entries reads by prefix, so a longer key sharing it is not this one), or undefined. */
export const exactEntry = (world: Pick<HitlWorld, "storage">, key: string): StoredEntry | undefined =>
  world.storage.entries(key).find((e) => e.key === key);

/** The run's custody record at rest: its key and stored bytes, or nothing. */
export const custodyAtRest = (world: Pick<HitlWorld, "storage">, runId: string): readonly StoredEntry[] => {
  const stored = exactEntry(world, custodyKeyOf(runId));
  return stored === undefined ? [] : [stored];
};
