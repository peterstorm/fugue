/**
 * The one rendering of a refused run authority (`run-authority-refused{refusal}`)
 * on every HTTP surface:
 *
 *   - status: CT-1's refusal table, through `discloseHostError` (a refusal is
 *     `curated`: it names no claim or token, so it keeps its message and
 *     details at every status);
 *   - details: `{refusal}`;
 *   - IN-28: a refusal at 500 or above is the operator's to act on, so it
 *     leaves one server-side line naming its kind (and a non-establishment's
 *     reason) and the correlation ids.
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

export const RUN_AUTHORITY_REFUSED_AT_SERVER_STATUS = "run authority refused at a server status";

/** On the sync path, a server-status refusal is also a host malfunction the circuit counts. */
export const isServerStatusRefusal = (refusal: RunAuthorityRefusal): boolean => runAuthorityRefusalStatus(refusal) >= 500;

export const runAuthorityRefusalDetailsOf = (refusal: RunAuthorityRefusal): RunAuthorityRefusalDetails => ({ refusal });

export type RefusalCorrelation = { readonly dagId?: DagId; readonly runId?: RunId };

/** A server-status refusal is logged once first; a throwing logger does not change the answer. */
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
