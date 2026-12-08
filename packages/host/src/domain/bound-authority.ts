/**
 * The one minter of the BoundAuthority brand (IN-6): an authority paired with
 * its own run's id. There is one binder per place a pair comes from, and each
 * takes that source's own proof of the pairing, never a loose
 * `{ runId, authority }`:
 *
 *   - boundFromAdmission      a decided admission: the AdmittedRun's own run id
 *                             and its own plan, which is the authority;
 *   - boundFromEstablishment  a pending admission established: the AdmittedRun's
 *                             run id, its plan's agent, initiator and access,
 *                             and the window establishment opened;
 *   - boundFromRenewal        a re-establishment: the bound it renews, every
 *                             field kept but the window;
 *   - boundFromRecord         a RecordedRun: a run record as the run store read
 *                             it, its own run id and authority.
 *
 * All four end in `bind`, the module's one cast; the
 * contract-brand-single-minter-bound-authority lint rule refuses a
 * BoundAuthority cast anywhere else outside the tests (#73). A bound is narrowed
 * by matching `{ authority: { kind } }` (BoundAuthority is distributive), which
 * keeps the very pair it held, so no binder exists for narrowing.
 *
 * That the run id is the run's own rests on the brand each binder takes, since
 * a RunId carries nothing of its run: the AdmittedRun admission minted, the
 * BoundAuthority a binder minted, or the RecordedRun only the run store's read
 * mints (hitl/adapters/run-store.ts). None of them is a structural literal.
 * The limit the types cannot close: a holder of a branded value can spread it
 * and replace a field (`{ ...record, runId }`), and the spread keeps the
 * brand. The brands stop a pair being assembled from loose parts, not a
 * branded one being edited on purpose.
 *
 * A leaf module, below both run-authority.ts and delegated-custody.ts: the
 * former imports the latter, so the binders cannot live in either without an
 * import cycle.
 */

import type { RunId } from "@fuguejs/framework";
import type {
  AdmittedRun,
  BoundAuthority,
  DecidedPlan,
  DelegationWindow,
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
 * A pending admission established (AD-6): the user-delegated authority its
 * plan admitted (agent, initiator, access) under the window establishment
 * opened, bound to the admitted run's own id. The plan's grant is spent on
 * establishment and is not part of the authority.
 */
export const boundFromEstablishment = (
  admitted: AdmittedRun<PendingPlan>,
  delegation: DelegationWindow,
): BoundAuthority<UserDelegatedAuthority> => {
  const { agentClientId, initiator, access } = admitted.plan;
  return bind<UserDelegatedAuthority>(admitted.runId, { kind: "user-delegated", agentClientId, initiator, access, delegation });
};

/** A re-establishment (AD-13): the same run and the same authority, under the renewed window. */
export const boundFromRenewal = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  delegation: DelegationWindow,
): BoundAuthority<UserDelegatedAuthority> => bind<UserDelegatedAuthority>(bound.runId, { ...bound.authority, delegation });

/** A run record the run store read: its authority, bound to the record's own run id where it is used. */
export const boundFromRecord = <A extends RunAuthority>(record: RecordedRun<A>): BoundAuthority<A> =>
  bind(record.runId, record.authority);
