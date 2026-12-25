/**
 * The run-authority lifecycle (CT-3; AD-6, AD-12, AD-13): the one owner of a
 * run's authority from establishment to release.
 *
 *   - INV-4: it alone holds custody `delete` and `establish`, and releases
 *     custody at every run ending. Release is unconditional and idempotent (a
 *     run that never held custody costs one delete), its cause is
 *     releaseCauseOf of what the owner observed, and it never rejects: a failed
 *     delete is logged and answered `release-failed`; the ciphertext still
 *     expires at its TTL.
 *   - INV-6: it alone calls `capabilityAuthority.forRun`, exactly once per
 *     brokered bracket, never for an unbrokered run or after a failed drift
 *     check.
 *   - INV-7: it alone holds `reestablish`; reauthorize writes nothing and never
 *     releases.
 *
 * Every establishment fault is logged with the run id (IN-34); a fault names
 * hops, keys and capabilities only, never a credential.
 */

import { err, ok, type MintingAuthority, type Result, type RunId, type ScopedLlmMeter } from "@fuguejs/framework";
import { match, P } from "ts-pattern";
import { runAuthorityRefusalOf } from "../domain/acquisition-fault.js";
import type { CapabilityAuthority, EstablishmentFault } from "../domain/capability-authority-contract.js";
import { releaseCauseOf } from "../domain/custody-release.js";
import type {
  CreateRunAuthorityLifecycleFn,
  CustodyReleaseOutcome,
  RunAuthorityLifecycleDeps,
  RunBracketEnding,
} from "../domain/delegated-custody-contract.js";
import { addDuration } from "../domain/duration.js";
import type {
  AdmittedRun,
  AuthorizedRun,
  BoundAuthority,
  EstablishmentRefusal,
  RunAuthority,
} from "../domain/run-authority-contract.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import { bindAdmission } from "../domain/run-authority.js";
import { checkAdmittedAuthority } from "../domain/run-authority-drift.js";
import { type Unbranded } from "../domain/primitives.js";

/** IN-18: the module's one brand cast; its argument is checked arm by arm. */
const brandAuthorizedRun = (run: Unbranded<AuthorizedRun>): AuthorizedRun => run as AuthorizedRun;

/**
 * AuthorizedRun's one constructor (INV-6): forRun exactly once iff brokered.
 * BoundAuthority is distributive, so matching the authority's kind narrows the
 * bound itself, with no cast.
 */
const authorizedRunOf = (capabilityAuthority: CapabilityAuthority, bound: BoundAuthority): AuthorizedRun =>
  match(bound)
    .returnType<AuthorizedRun>()
    .with({ authority: { kind: "unbrokered" } }, ({ authority }) => brandAuthorizedRun({ kind: "unbrokered", authority }))
    .with({ authority: { kind: P.union("agent", "user-app", "user-delegated") } }, (brokered) =>
      brandAuthorizedRun({ kind: "brokered", authority: brokered.authority, minting: capabilityAuthority.forRun(brokered) }),
    )
    .exhaustive();

/** None for an unbrokered run. */
export const mintingAuthorityOf = (run: AuthorizedRun, meterLlm: ScopedLlmMeter): MintingAuthority | undefined =>
  match(run)
    .returnType<MintingAuthority | undefined>()
    .with({ kind: "brokered" }, ({ minting }) => ({ broker: minting.broker, origin: minting.origin, meterLlm }))
    .with({ kind: "unbrokered" }, () => undefined)
    .exhaustive();

/** IN-3: the one deadline point; a delegated run's deadline was fixed at establishment. */
const bracketDeadlineOf = (authority: RunAuthority, window: DurationMs, now: EpochMs): EpochMs =>
  authority.kind === "user-delegated" ? authority.delegation.runDeadlineMs : addDuration(now, window);

const RELEASED: CustodyReleaseOutcome = { kind: "released" };
const SYNC_REJECTED: RunBracketEnding = { kind: "sync-rejected" };
const SYNC_ESTABLISH_ABANDONED: RunBracketEnding = { kind: "abandoned", path: "sync", step: "establish" };
const HITL_ESTABLISH_ABANDONED: RunBracketEnding = { kind: "abandoned", path: "hitl", step: "establish" };
const HITL_PERSIST_ABANDONED: RunBracketEnding = { kind: "abandoned", path: "hitl", step: "persist" };

type ReleaseDeps = Pick<RunAuthorityLifecycleDeps, "custody" | "logger">;

/** INV-4: the one release. */
const release = async (deps: ReleaseDeps, runId: RunId, ending: RunBracketEnding): Promise<CustodyReleaseOutcome> => {
  const cause = releaseCauseOf(ending);
  const deleted = await deps.custody.delete(runId);
  if (deleted.ok) {
    deps.logger.info("run custody released", { runId, cause });
    return RELEASED;
  }
  deps.logger.error("run custody release failed", { runId, cause, error: deleted.error.kind });
  return { kind: "release-failed", error: deleted.error };
};

/** Runs `work`; if it rejects, custody is released as `ending` and the rejection propagates. */
const releasingOnRejection = async <T>(deps: ReleaseDeps, runId: RunId, ending: RunBracketEnding, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (rejection) {
    await release(deps, runId, ending);
    throw rejection;
  }
};

/** An establishment step: custody is released as `ending` if `work` rejects or answers Err. */
const releasingOnFailure = async <T, E>(
  deps: ReleaseDeps,
  runId: RunId,
  ending: RunBracketEnding,
  work: () => Promise<Result<T, E>>,
): Promise<Result<T, E>> => {
  const result = await releasingOnRejection(deps, runId, ending, work);
  if (!result.ok) await release(deps, runId, ending);
  return result;
};

/** IN-34: every establishment fault is logged with its run id; a custody defect at error. */
const refusalOf = (deps: Pick<RunAuthorityLifecycleDeps, "logger">, runId: RunId, fault: EstablishmentFault): EstablishmentRefusal => {
  if (fault.kind === "custody-defect") deps.logger.error("delegation custody defect", { runId, fault });
  else deps.logger.warn("delegation not established", { runId, fault });
  return runAuthorityRefusalOf(fault);
};

/** A decided plan is bound as it stands; a pending one is established, and released as `abandoned` if that fails. */
const boundFor = async (
  deps: RunAuthorityLifecycleDeps,
  run: AdmittedRun,
  window: DurationMs,
  abandoned: RunBracketEnding,
): Promise<Result<BoundAuthority, EstablishmentRefusal>> => {
  const binding = bindAdmission(run);
  if (binding.kind === "bound") return ok(binding.bound);
  const established = await releasingOnFailure(deps, run.runId, abandoned, () => deps.establish(binding.admitted, window));
  return established.ok ? established : err(refusalOf(deps, run.runId, established.error));
};

export const createRunAuthorityLifecycle: CreateRunAuthorityLifecycleFn = (deps) => ({
  withEstablishedAuthority: async (run, window, body) => {
    const bound = await boundFor(deps, run, window, SYNC_ESTABLISH_ABANDONED);
    if (!bound.ok) return bound;
    const deadlineMs = bracketDeadlineOf(bound.value.authority, window, deps.now());
    const settled = await releasingOnRejection(deps, run.runId, SYNC_REJECTED, () =>
      body(authorizedRunOf(deps.capabilityAuthority, bound.value), deadlineMs),
    );
    await release(deps, run.runId, { kind: "sync-settled", ending: settled.ending });
    return ok(settled.value);
  },

  establishForRecord: async (run, window, persist) => {
    const bound = await boundFor(deps, run, window, HITL_ESTABLISH_ABANDONED);
    if (!bound.ok) return err({ kind: "refused", refusal: bound.error });
    const persisted = await releasingOnFailure(deps, run.runId, HITL_PERSIST_ABANDONED, () => persist(bound.value));
    return persisted.ok ? persisted : err({ kind: "persist-failed", error: persisted.error });
  },

  withRecordedAuthority: async (bound, requirements, body) => {
    const unchanged = checkAdmittedAuthority(bound.authority.access, deps.brokering, requirements);
    return unchanged.ok ? ok(await body(authorizedRunOf(deps.capabilityAuthority, bound))) : unchanged;
  },

  reauthorize: async (bound, grant) => {
    const reestablished = await deps.reestablish(bound, grant);
    return reestablished.ok ? reestablished : err(refusalOf(deps, bound.runId, reestablished.error));
  },

  endRun: (runId, ending) => release(deps, runId, { kind: "hitl-ended", ending }),
});
