// resumeFileJob — strict filesystem acquisition + delegation to the pure ADR-0077
// agreement proof (`@fuguejs/framework/file`).
//
// The thin filesystem shell around `proveResumeAgreement` (`resume-proof.ts`,
// which owns the ADR-0077 algorithm). This module owns acquisition order, the
// FR-014 gate and the ADR-0080 failure mapping:
//
//   0. Re-validate `runId` (ID_PATTERN) and `directory`
//      (`isFileBackendPathString`) before any I/O: a bypassed brand must not
//      address a path outside `directory`, and `""` must not read the CWD.
//   1. Read the checkpoint projection (raw; `null` when absent). A typed
//      `cache-error` from `readCheckpointFile` is propagated unchanged; any
//      untyped throw is re-tagged `checkpoint-corrupt` (a totality fence).
//   2. Read the event log through `readFileEvents` (FR-009). Every reader
//      failure is re-tagged `checkpoint-corrupt`: a log that cannot be read
//      proves nothing.
//
// The order is part of the contract (ADR-0077, amended 2026-08-18): the kernel
// renames the log record first, then the checkpoint (FR-005). Reading the log
// first could see a live writer's checkpoint ahead of its log snapshot, which
// the proof rejects as corrupt; checkpoint-first makes the pair monotone, so a
// concurrent reader only sees an agreeing or lagging checkpoint. When both
// seams are broken, the checkpoint's `cache-error` therefore surfaces first
// (pinned in `file-resume.test.ts`).
//
//   3. No events and no checkpoint ⇒ `checkpoint-missing`, never a silent
//      fresh start (FR-014). Either alone is recoverable state.
//   4. Delegate to `proveResumeAgreement`; the resumed state is always the
//      replay of the log (FR-010).
//
// Any residual throw is mapped through `fileOperationError`; nothing untyped
// crosses the port (FR-040). Resume never writes.
//
// INV-1: no node built-ins.

import { readFileEvents, readCheckpointFile } from "./event-log.js";
import type { RawCheckpointJson } from "./event-log.js";
import { proveResumeAgreement } from "./resume-proof.js";
import { isBoundaryId } from "./layout.js";
import type { KernelCheckpoint, Machine } from "../state-machine/types.js";
import type { RunId } from "../types/ids.js";
import { ID_PATTERN } from "../types/ids.js";
import type { Result } from "../types/result.js";
import { err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { isFrameworkError, messageOf } from "../types/errors.js";
import { frameworkError } from "../types/error-factories.js";
import { safeDiagnosticRender, safeErrorMessage } from "../types/safe-error.js";
import { fileCacheError, fileOperationError, isFileBackendPathString } from "./boundary-error.js";

export interface ResumeFileJobArgs<S, E, C> {
  readonly runId: RunId;
  /** Run directory holding the journal (ADR-0078 single-writer contract). */
  readonly directory: string;
  /** The pure machine the log is folded through; the executor is never consulted. */
  readonly machine: Machine<S, E, C>;
  /** The empty-prefix state of the proof (ADR-0077 step 7). */
  readonly genesis: { state: S; context: C };
  /** See `ResumeProofArgs.parseCheckpoint`. */
  readonly parseCheckpoint: (data: unknown) => Result<{ state: S; context: C }, string>;
}

/**
 * Reconstruct the state a run must resume from (ADR-0077): the replay of the
 * log, with the log's length as its ordinal, ready to seed `createFileJob` as
 * `{ resumed: checkpoint }`. Errors: `checkpoint-missing` (FR-014),
 * `checkpoint-corrupt` (FR-009/FR-010), or the checkpoint read's own
 * `cache-error` (ADR-0080). No side effects (FR-011).
 */
const resumeFileJobUnchecked = async <S, E, C>(
  args: ResumeFileJobArgs<S, E, C>,
): Promise<Result<KernelCheckpoint<S, C>, FrameworkError>> => {
  const { runId, directory, machine, genesis, parseCheckpoint } = args;

  // 0. There is no run to call missing or corrupt, so `cache-error` (SC-006).
  if (!isBoundaryId(runId)) {
    return err(
      fileCacheError(
        "resumeFileJob",
        `resumeFileJob rejected: runId ${safeDiagnosticRender(runId)} does not match ${ID_PATTERN.source} — refusing to address a path outside ${safeDiagnosticRender(directory)}`,
      ),
    );
  }

  if (!isFileBackendPathString(directory)) {
    return err(
      fileCacheError(
        "resumeFileJob",
        `resumeFileJob rejected: directory ${safeDiagnosticRender(directory)} must be a non-empty NUL-free string — refusing to address a run directory outside the file-backend domain`,
      ),
    );
  }

  // 1. The projection first (see the module header for why).
  let checkpointJson: RawCheckpointJson | null;
  try {
    checkpointJson = readCheckpointFile(directory);
  } catch (error) {
    if (isFrameworkError(error)) return err(error);
    return err(
      frameworkError.checkpointCorrupt(
        runId,
        `readCheckpointFile threw a non-FrameworkError: ${safeErrorMessage(error)}`,
      ),
    );
  }

  // 2. The authoritative log.
  const events = readFileEvents(directory);
  if (!events.ok) {
    return err(frameworkError.checkpointCorrupt(runId, messageOf(events.error)));
  }

  // 3. No recoverable state (FR-014).
  if (events.value.length === 0 && checkpointJson === null) {
    return err(frameworkError.checkpointMissing(runId));
  }

  // 4. The pure agreement proof.
  return proveResumeAgreement({
    runId,
    directory,
    events: events.value,
    checkpointJson,
    machine,
    genesis,
    parseCheckpoint,
  });
};

/** Result-bearing public shell: no hostile argument or runtime throw rejects. */
export const resumeFileJob = async <S, E, C>(
  args: ResumeFileJobArgs<S, E, C>,
): Promise<Result<KernelCheckpoint<S, C>, FrameworkError>> => {
  try {
    return await resumeFileJobUnchecked(args);
  } catch (error) {
    return err(fileOperationError("resumeFileJob", "resume boundary", error));
  }
};
