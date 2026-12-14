/**
 * THE rendering of a refused run authority (`run-authority-refused{refusal}`)
 * on every HTTP surface: POST /dags/:id/run (admission, HITL start and the
 * sync bracket's establishment), POST /runs/:runId/delegation, the run routes'
 * refused re-authorization (runs.ts), and the error-handler middleware for a
 * thrown one. One place decides the three things the answer is made of:
 *
 *   - its status: CT-1's refusal table, through `discloseHostError`, the one
 *     disclosure authority (a refusal is `curated`: it names only checks, keys,
 *     fields, nodes, capabilities and the audience, so it keeps its message
 *     and details at every status);
 *   - its details: `{refusal}` (`RunAuthorityRefusalDetails`);
 *   - IN-28: a refusal at 500 or above (a custody defect, a rejected
 *     federation, an unreachable or unconfigured leg, an unknown capability)
 *     is the operator's to act on, so it leaves one server-side line naming its
 *     kind (and a non-establishment's reason) and the correlation ids, never a
 *     claim or token: the refusal carries none.
 */

import type { DagId, RunId } from "@fuguejs/framework";
import type { Context } from "hono";
import type { HostError } from "../domain/host-error.js";
import { discloseHostError } from "../domain/host-error.js";
import type { DiagnosticLogger } from "../domain/diagnostic-logging.js";
import type { RunAuthorityRefusal, RunAuthorityRefusalDetails } from "../domain/run-authority-contract.js";
import { runAuthorityRefusalStatus } from "../domain/run-authority-refusal.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { errorResponse } from "./response.js";

/** The operator line a refusal at a server status leaves (IN-28). */
export const RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS = "run authority refused at a server status";

/**
 * Whether a refusal answers at a server status (500 or above): the operator's
 * to act on, and, on the sync path, a host malfunction the circuit counts.
 */
export const isServerStatusRefusal = (refusal: RunAuthorityRefusal): boolean => runAuthorityRefusalStatus(refusal) >= 500;

/** The details a refused run's answer carries, at every status. */
export const runAuthorityRefusalDetailsOf = (refusal: RunAuthorityRefusal): RunAuthorityRefusalDetails => ({ refusal });

/** The correlation ids a refusal's answer and operator line carry, when the surface knows them. */
export type RefusalCorrelation = { readonly dagId?: DagId; readonly runId?: RunId };

/**
 * Answer a refused run authority: the table's status, the curated message,
 * `details: {refusal}` and the surface's correlation ids; a refusal at a
 * server status is logged once first (the logger may throw: the answer stands).
 */
export const runAuthorityRefusedResponse = (
  c: Context,
  refusal: RunAuthorityRefusal,
  correlation: RefusalCorrelation,
  logger: DiagnosticLogger | undefined,
): Response => {
  const error: HostError = { kind: "run-authority-refused", refusal };
  const { status, message } = discloseHostError(error);
  if (isServerStatusRefusal(refusal)) {
    logWithoutThrowing(
      logger,
      "error",
      RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS,
      {
        kind: error.kind,
        refusal: refusal.kind,
        ...(refusal.kind === "delegation-not-established" ? { reason: refusal.reason } : {}),
        status,
        ...correlation,
      },
    );
  }
  return errorResponse(c, status, error.kind, message, { details: runAuthorityRefusalDetailsOf(refusal), ...correlation });
};
