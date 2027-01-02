/**
 * LC-2: the HITL run-status machine. `transitionRunStatus` decides every status
 * write; `queued` is create-only, and only the re-authorization commit writes
 * `reauthorized`.
 *
 *   | Update                   | From                                                 |
 *   |--------------------------|------------------------------------------------------|
 *   | running                  | queued, running, suspended, reauthorized             |
 *   | suspended                | running                                              |
 *   | awaiting-reauthorization | running                                              |
 *   | reauthorized             | awaiting-reauthorization                             |
 *   | completed                | running, completed                                   |
 *   | failed                   | running, suspended, awaiting-reauthorization, failed |
 *   | cancelled                | queued, running, suspended, awaiting-reauthorization, reauthorized, cancelled |
 *
 * Terminal rows (`completed`, `failed`, `cancelled`) accept only a byte-equal
 * rewrite, so a retried settle is idempotent and a terminal run is never
 * resurrected or rewritten. Cancellation is a rejected caller's own command,
 * not a worker settle; it enters from every non-terminal state and leaves the
 * run unable to resume. A parked run leaves `awaiting-reauthorization` by
 * re-authorization, by `failed` once its re-authorization window has closed,
 * by cancellation, or by eviction (a missing record, not a transition). A
 * suspended run fails without running again only as `review-expired`: nobody
 * decided its review in time (ADR-0137).
 */

import { isDeepStrictEqual } from "node:util";
import { ok, err } from "@fuguejs/framework";
import type { FrameworkError, NodeId, NonEmptyString, Result, ReviewWindowMs } from "@fuguejs/framework";
import type { AwaitingReauthorizationStatus } from "../domain/delegated-custody-contract.js";

/**
 * A run's lifecycle status.
 *
 *   - suspended: parked at a human gate. It deliberately does not carry the
 *     output under review: a generic status poll must not re-expose it (a
 *     reviewer gets it from the notification and, whole and audited, from
 *     `GET /runs/:runId/review`, ADR-0123).
 *   - awaiting-reauthorization: the domain's `AwaitingReauthorizationStatus`
 *     (CT-3) itself, so `Exclude<RunStatus, AwaitingReauthorizationStatus>`
 *     always removes exactly this arm; only the initiator re-authorizing moves it on.
 *   - reauthorized: custody was re-established; the next slice resumes at `nodeId`.
 */
export type RunStatus =
  | { readonly kind: "queued" }
  | { readonly kind: "running" }
  | {
      readonly kind: "suspended";
      readonly nodeId: NodeId;
      readonly prompt: NonEmptyString;
      /** The gate's own deadline (ADR-0144), stored because whoever closes the review may not have the DAG. Absent: the host's window. */
      readonly decideWithinMs?: ReviewWindowMs;
      /** The effective window this park got: the shorter of the worker's host window and the gate's. Absent on a record from an older host: the host's window. */
      readonly reviewWindowMs?: ReviewWindowMs;
    }
  | AwaitingReauthorizationStatus
  | { readonly kind: "reauthorized"; readonly nodeId: NodeId }
  | { readonly kind: "completed"; readonly output: unknown }
  | { readonly kind: "failed"; readonly error: FrameworkError }
  /** Withdrawn through the reviews API before it ended; terminal like completed and failed. */
  | { readonly kind: "cancelled" };

/** A run that waits at a human gate. */
export type SuspendedStatus = Extract<RunStatus, { readonly kind: "suspended" }>;

/** A requested lifecycle update after durable creation; `queued` is create-only. */
export type RunStatusUpdate = Exclude<RunStatus, { readonly kind: "queued" }>;

/**
 * An update a lease-holding worker may request (`RunStorePort.setStatus`).
 * `reauthorized` is excluded: only the fenced re-authorization commit
 * (`RunStorePort.markReauthorized`) writes it, record and custody together.
 */
export type WorkerStatusUpdate = Exclude<RunStatusUpdate, { readonly kind: "reauthorized" | "cancelled" }>;

/** The states no update leaves. */
export type TerminalRunStatus = Extract<RunStatus, { readonly kind: "completed" | "failed" | "cancelled" }>;

/** Why LC-2 refused a requested update. A terminal status is entered only from its own kind, so a terminal rewrite names one kind. */
export type RunStatusRefusal =
  | {
      readonly kind: "undeclared-transition";
      readonly from: RunStatus["kind"];
      readonly to: RunStatusUpdate["kind"];
    }
  | { readonly kind: "terminal-rewrite"; readonly status: TerminalRunStatus["kind"] };

/** LC-2's declared transitions: for each requested update, the states it may leave. */
const ENTERED_FROM: { readonly [K in RunStatusUpdate["kind"]]: readonly RunStatus["kind"][] } = {
  running: ["queued", "running", "suspended", "reauthorized"],
  suspended: ["running"],
  "awaiting-reauthorization": ["running"],
  reauthorized: ["awaiting-reauthorization"],
  completed: ["running", "completed"],
  failed: ["running", "suspended", "awaiting-reauthorization", "failed"],
  cancelled: ["queued", "running", "suspended", "awaiting-reauthorization", "reauthorized", "cancelled"],
};

/** A waiting run ends without running again for one reason only (ADR-0137); any other failure would end a review somebody may still decide. */
const isDeclared = (current: RunStatus, next: RunStatusUpdate): boolean =>
  current.kind === "suspended" && next.kind === "failed"
    ? next.error.kind === "review-expired"
    : ENTERED_FROM[next.kind].includes(current.kind);

export const isTerminalRunStatus = (status: RunStatus): status is TerminalRunStatus =>
  status.kind === "completed" || status.kind === "failed" || status.kind === "cancelled";

/** Decide a requested update against the current durable status. */
export const transitionRunStatus = (
  current: RunStatus,
  next: RunStatusUpdate,
): Result<RunStatusUpdate, RunStatusRefusal> => {
  if (!isDeclared(current, next)) {
    return err({ kind: "undeclared-transition", from: current.kind, to: next.kind });
  }
  if (isTerminalRunStatus(current) && !isDeepStrictEqual(current, next)) {
    // ENTERED_FROM admits a terminal current status only for its own kind,
    // so here `next.kind === current.kind`.
    return err({ kind: "terminal-rewrite", status: current.kind });
  }
  return ok(next);
};

/** The refusal as one diagnostic line (no field values: kinds only). */
export const describeRunStatusRefusal = (refusal: RunStatusRefusal): string =>
  refusal.kind === "terminal-rewrite"
    ? `cannot rewrite terminal '${refusal.status}' run with a different '${refusal.status}' status`
    : `cannot transition '${refusal.from}' run directly to '${refusal.to}'`;
