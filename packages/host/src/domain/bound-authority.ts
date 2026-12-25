/** The binders of BoundAuthority; what the brand proves is on the type in run-authority-contract.ts. */

import type { RunId } from "@fuguejs/framework";
import { openDelegationWindow, renewDelegationWindow } from "./delegated-custody.js";
import type {
  AdmittedRun,
  BoundAuthority,
  CustodySeconds,
  DecidedPlan,
  PendingPlan,
  RecordedRun,
  RunAuthority,
  UserDelegatedAuthority,
} from "./run-authority-contract.js";
import type { DurationMs, EpochMs } from "./primitives.js";

/** The module's one cast: every binder below pairs a run id with an authority only through it. */
const bind = <A extends RunAuthority>(runId: RunId, authority: A): BoundAuthority<A> =>
  ({ runId, authority }) as BoundAuthority<A>;

export const boundFromAdmission = (admitted: AdmittedRun<DecidedPlan>): BoundAuthority<DecidedPlan> =>
  bind<DecidedPlan>(admitted.runId, admitted.plan);

/**
 * A pending admission established (AD-6) at `t`, establishment's one clock
 * read: the user-delegated authority its plan admitted, under the window opened
 * here. The plan's grant is spent on establishment and is not part of the
 * authority.
 */
export const boundFromEstablishment = (
  admitted: AdmittedRun<PendingPlan>,
  t: EpochMs,
  window: DurationMs,
  max: CustodySeconds,
): BoundAuthority<UserDelegatedAuthority> => {
  const { agentClientId, initiator, access } = admitted.plan;
  const delegation = openDelegationWindow(t, window, max);
  return bind<UserDelegatedAuthority>(admitted.runId, { kind: "user-delegated", agentClientId, initiator, access, delegation });
};

/**
 * A re-establishment (AD-13) at `nowMs`: the same run and authority under its
 * window renewed, so the run deadline is kept (INV-8) and only the custody
 * expiry is re-derived.
 */
export const boundFromRenewal = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  nowMs: EpochMs,
  max: CustodySeconds,
): BoundAuthority<UserDelegatedAuthority> =>
  bind<UserDelegatedAuthority>(bound.runId, { ...bound.authority, delegation: renewDelegationWindow(bound.authority.delegation, nowMs, max) });

export const boundFromRecord = <A extends RunAuthority>(record: RecordedRun<A>): BoundAuthority<A> =>
  bind(record.runId, record.authority);
