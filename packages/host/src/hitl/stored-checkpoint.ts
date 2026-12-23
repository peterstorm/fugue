/** The one parser of a run's stored checkpoint, for the worker that resumes it and the reviewer who reads it. */

import { err, tryFromJson } from "@fuguejs/framework";
import type { DagMachineContextPersisted, DagPhase, KernelCheckpoint, Result, RunId } from "@fuguejs/framework";
import { parseDagCheckpoint } from "@fuguejs/framework/advanced";
import { internalInvariantViolated } from "../domain/host-error.js";
import type { HostError } from "../domain/host-error.js";

export type StoredCheckpoint = KernelCheckpoint<DagPhase, DagMachineContextPersisted>;

/** `err(internal-invariant-violated)` when it is corrupt. */
export const parseStoredCheckpoint = (runId: RunId, stored: string): Result<StoredCheckpoint, HostError> => {
  const parsed = tryFromJson(stored);
  if (!parsed.ok) {
    return err(internalInvariantViolated(`corrupt checkpoint for run '${runId}' (malformed JSON)`, { runId, error: parsed.error.message }));
  }
  const checkpoint = parseDagCheckpoint(parsed.value);
  return checkpoint.ok
    ? checkpoint
    : err(internalInvariantViolated(`corrupt checkpoint for run '${runId}' (invalid envelope shape)`, { runId }));
};
