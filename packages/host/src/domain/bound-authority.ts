/**
 * The one minter of the BoundAuthority brand (IN-6): an authority paired with
 * its own run's id. There is one binder per place a pair comes from, and each
 * takes that source's own proof of the pairing, never a loose
 * `{ runId, authority }`, and never a delegation window built elsewhere:
 *
 *   - boundFromAdmission      a decided admission: the AdmittedRun's own run id
 *                             and its own plan, which is the authority;
 *   - boundFromEstablishment  a pending admission established: the AdmittedRun's
 *                             run id, its plan's agent, initiator and access,
 *                             and the window it opens itself at establishment's
 *                             clock read;
 *   - boundFromRenewal        a re-establishment: the bound it renews, every
 *                             field kept but the window, which it renews itself
 *                             from the bound's own;
 *   - boundFromRecord         a RecordedRun: a run record as a run store parsed
 *                             it, its own run id and authority.
 *
 * Neither window binder accepts a DelegationWindow (#73): each derives its
 * window through the INV-8 owner (delegated-custody.ts) from what only it
 * holds, so a window opened for another run cannot be bound to this one.
 *
 * All four end in `bind`, the module's one cast; the
 * contract-brand-single-minter-bound-authority lint rule refuses a
 * BoundAuthority cast anywhere else outside the tests (#73). A bound is narrowed
 * by matching `{ authority: { kind } }` (BoundAuthority is distributive), which
 * keeps the very pair it held, so no binder exists for narrowing. What proves
 * a run id is the run's own, and the limit no type closes, is the
 * BoundAuthority type's doc (run-authority-contract.ts).
 *
 * Above delegated-custody.ts, whose window rules it derives through, and below
 * run-authority.ts; delegated-custody.ts imports nothing from here, so neither
 * edge closes a cycle.
 */

import type { RunId } from "@fuguejs/framework";
import { openDelegationWindow, renewDelegationWindow } from "./delegated-custody.js";
import type {
  AdmittedRun,
  BoundAuthority,
  CustodySeconds,
  DecidedPlan,
  DurationMs,
  EpochMs,
  PendingPlan,
  RecordedRun,
  RunAuthority,
  UserDelegatedAuthority,
} from "./run-authority-contract.js";

/** The module's one cast: every binder below pairs a run id with an authority only through it. */
const bind = <A extends RunAuthority>(runId: RunId, authority: A): BoundAuthority<A> =>
  ({ runId, authority }) as BoundAuthority<A>;

/** A decided admission: its plan is the run's authority, bound to the admitted run's own id. */
export const boundFromAdmission = (admitted: AdmittedRun<DecidedPlan>): BoundAuthority<DecidedPlan> =>
  bind<DecidedPlan>(admitted.runId, admitted.plan);

/**
 * A pending admission established (AD-6) at `t`, establishment's one clock
 * read: the user-delegated authority its plan admitted (agent, initiator,
 * access) under the window opened here, openDelegationWindow(t, window, max),
 * bound to the admitted run's own id. The window's inputs are an instant, the
 * run's requested span and the leg's custody cap, none of them another run's;
 * the plan holds none of them, so they are taken, not derived from it. The
 * plan's grant is spent on establishment and is not part of the authority.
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
 * A re-establishment (AD-13) at `nowMs`: the same run and the same authority,
 * under the bound's own window renewed, renewDelegationWindow(delegation,
 * nowMs, max), so the run deadline is kept (INV-8) and only the custody expiry
 * is re-derived. The only builder of a re-established authority.
 */
export const boundFromRenewal = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  nowMs: EpochMs,
  max: CustodySeconds,
): BoundAuthority<UserDelegatedAuthority> =>
  bind<UserDelegatedAuthority>(bound.runId, { ...bound.authority, delegation: renewDelegationWindow(bound.authority.delegation, nowMs, max) });

/** A run record a run store parsed: its authority, bound to the record's own run id where it is used. */
export const boundFromRecord = <A extends RunAuthority>(record: RecordedRun<A>): BoundAuthority<A> =>
  bind(record.runId, record.authority);
