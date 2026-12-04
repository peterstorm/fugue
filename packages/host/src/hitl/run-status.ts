/**
 * LC-2: the HITL run-status machine (a typed reducer).
 *
 * A run's lifecycle status, and the one function that decides every status
 * write: the lease-fenced settles a worker makes (`WorkerStatusUpdate`, never
 * `reauthorized`) and the re-authorization commit's unleased fenced mark (the
 * only writer of `reauthorized`) alike. The event is the requested update;
 * `queued` is create-only, so no update can name it.
 *
 *   | Update                   | From                                      |
 *   |--------------------------|-------------------------------------------|
 *   | running                  | queued, running, suspended, reauthorized  |
 *   | suspended                | running                                   |
 *   | awaiting-reauthorization | running                                   |
 *   | reauthorized             | awaiting-reauthorization                  |
 *   | completed                | running, completed                        |
 *   | failed                   | running, awaiting-reauthorization, failed |
 *
 * Terminal rows (`completed`, `failed`) accept only a byte-equal rewrite, so a
 * retried settle is idempotent and a terminal run is never resurrected or
 * rewritten. A parked run leaves `awaiting-reauthorization` by re-authorization,
 * by `failed` once its re-authorization window has closed, or by eviction (a
 * missing record, not a transition).
 */

import { isDeepStrictEqual } from "node:util";
import { ok, err } from "@fuguejs/framework";
import type { FrameworkError, NodeId, NonEmptyString, Result } from "@fuguejs/framework";
import type { AwaitingReauthorizationStatus } from "../domain/delegated-custody-contract.js";

/**
 * A run's lifecycle status (an ADT: illegal combinations are unrepresentable).
 *
 *   - suspended: parked at a human gate; carries the gate so a status poll or
 *     Teams card can render the prompt. It deliberately does NOT carry the
 *     output under review: a generic status poll must not re-expose it (the
 *     output reaches a reviewer once, through the review notification).
 *   - awaiting-reauthorization: parked at `nodeId` because the delegated
 *     credential `capability` needs is unavailable for `reason`; only the
 *     run's initiator re-authorizing it moves it on. The arm IS the domain's
 *     `AwaitingReauthorizationStatus` (CT-3), not a copy of its shape, so
 *     `Exclude<RunStatus, AwaitingReauthorizationStatus>` (the run view's
 *     not-awaiting record) always removes exactly this arm.
 *   - reauthorized: custody was re-established; the next slice resumes at
 *     `nodeId`.
 *   - completed / failed: the settled result.
 */
export type RunStatus =
  | { readonly kind: "queued" }
  | { readonly kind: "running" }
  | { readonly kind: "suspended"; readonly nodeId: NodeId; readonly prompt: NonEmptyString }
  | AwaitingReauthorizationStatus
  | { readonly kind: "reauthorized"; readonly nodeId: NodeId }
  | { readonly kind: "completed"; readonly output: unknown }
  | { readonly kind: "failed"; readonly error: FrameworkError };

/** A requested lifecycle update after durable creation; `queued` is create-only. */
export type RunStatusUpdate = Exclude<RunStatus, { readonly kind: "queued" }>;

/**
 * An update a lease-holding worker may request (`RunStorePort.setStatus`):
 * every update but `reauthorized`. That status states custody was
 * re-established, which only the fenced re-authorization commit
 * (`RunStorePort.markReauthorized`) writes, record and custody together; a
 * worker naming it would bypass that commit, so its type cannot.
 */
export type WorkerStatusUpdate = Exclude<RunStatusUpdate, { readonly kind: "reauthorized" }>;

/** The two states no update leaves. */
export type TerminalRunStatus = Extract<RunStatus, { readonly kind: "completed" | "failed" }>;

/**
 * Why LC-2 refused a requested update. A terminal status is entered only from
 * its own kind (`ENTERED_FROM`), so a refused terminal rewrite names one kind:
 * the terminal status a different value of that same kind tried to replace.
 */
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
  failed: ["running", "awaiting-reauthorization", "failed"],
};

export const isTerminalRunStatus = (status: RunStatus): status is TerminalRunStatus =>
  status.kind === "completed" || status.kind === "failed";

/**
 * Decide a requested update against the current durable status: the update
 * itself when LC-2 declares the transition, else the typed refusal. A
 * terminal status accepts only its own byte-equal rewrite.
 */
export const transitionRunStatus = (
  current: RunStatus,
  next: RunStatusUpdate,
): Result<RunStatusUpdate, RunStatusRefusal> => {
  if (!ENTERED_FROM[next.kind].includes(current.kind)) {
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
