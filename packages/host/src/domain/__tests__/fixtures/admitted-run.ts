/**
 * The test-side producers of CT-1's run brands (AdmittedRun, BoundAuthority,
 * RecordedRun), and the unbrokered authority most rows admit under.
 *
 * It lives here, inside the host's type-checked project, rather than under
 * `src/__tests__/fixtures/` (which the project excludes), so suites in either
 * place reach the same producers: `src/__tests__/fixtures/run-authority-fakes.ts`
 * re-exports them.
 *
 * Each producer is a brand cast, the twin of its production minter's one line,
 * and none goes through production code: a test that needs a branded value
 * without the path that mints it names that here, not by calling a binder
 * with a pair it assembled. adapters/__tests__/brand-producer-parity.test.ts
 * pins each to its twin: given the same inputs, the value a real admission,
 * binder or run-store read builds.
 */

import type { RunId } from "@fuguejs/framework";
import { isMatching } from "ts-pattern";
import type { RegisteredDag } from "../../registry.js";
import { unbrokeredAccessOf } from "../../run-authority.js";
import type {
  AdmittedRun,
  AdmittedRunFields,
  BoundAuthority,
  RecordedRun,
  RecordedRunFields,
  RunAuthority,
  RunAuthorityPlan,
  UserDelegatedAuthority,
} from "../../run-authority-contract.js";

/** The run authority of an admin's run on an unbrokered host: the agent principal and access to nothing brokered. */
export const UNBROKERED_AUTHORITY: Extract<RunAuthority, { readonly kind: "unbrokered" }> = {
  kind: "unbrokered",
  principal: { kind: "agent" },
  access: unbrokeredAccessOf([]),
};

/**
 * `plan` admitted for `registered`'s DAG and owning team under `runId`.
 *
 * Production builds an AdmittedRun in exactly one place, run-authority-
 * admission.ts's admittedRunOf, at the end of the async two-pass admission
 * over the tenant's signing keys; no pure path reaches it. This brand cast is
 * that line's twin: its argument is AdmittedRunFields, the same alias
 * admittedRunOf takes, so a field the contract retypes fails to compile here,
 * and the plan is a RunAuthorityPlan, never a partial one. Build the plan
 * itself through the planner (planRunAuthority) or
 * src/__tests__/fixtures/delegation-fixtures.ts's pendingPlanOf.
 */
export const admittedOf = (
  registered: Pick<RegisteredDag, "id" | "team">,
  runId: RunId,
  plan: RunAuthorityPlan = UNBROKERED_AUTHORITY,
): AdmittedRun => admittedWith(registered, runId, plan);

/** admittedOf, keeping the plan's own type: an AdmittedRun<PendingPlan> for a pending plan, as establishment takes it. */
export const admittedWith = <P extends RunAuthorityPlan>(registered: Pick<RegisteredDag, "id" | "team">, runId: RunId, plan: P): AdmittedRun<P> =>
  brandAdmitted({ runId, dagId: registered.id, ownerTeam: registered.team, plan });

const brandAdmitted = <P extends RunAuthorityPlan>(run: AdmittedRunFields<P>): AdmittedRun<P> => run as AdmittedRun<P>;

/**
 * `authority` bound to `runId`: the test-side BoundAuthority producer for a
 * row that has no AdmittedRun or record in hand. Production pairs a run id
 * with an authority only through bound-authority.ts's four binders; this cast
 * stands in for them and calls none.
 */
export const boundAs = <A extends RunAuthority>(runId: RunId, authority: A): BoundAuthority<A> =>
  ({ runId, authority }) as BoundAuthority<A>;

/**
 * Asserts `bound` is a user-delegated run's, narrowing it with no cast (the
 * distributive BoundAuthority is matched on its authority's kind), and throws
 * naming the kind it holds otherwise: the one check a row makes before handing
 * a bound to a delegated-only port (custodyBindingOf, reauthorize).
 */
export function expectDelegatedBound(bound: BoundAuthority): asserts bound is BoundAuthority<UserDelegatedAuthority> {
  if (!isMatching({ authority: { kind: "user-delegated" } } as const, bound)) {
    throw new Error(`fixture: expected a user-delegated run, got ${bound.authority.kind}`);
  }
}

/**
 * `fields` as a run store's read of a record: the test-side RecordedRun
 * producer, the twin of run-record-codec.ts's module-private parseRecordedMeta. A
 * row that needs the record binder (boundFromRecord) or delegatedBoundOf
 * without a store read names it here; a structural literal is refused at the
 * type (#73).
 */
export const recordedAs = <R extends RecordedRunFields>(fields: R): RecordedRun<R["authority"]> & R =>
  fields as RecordedRun<R["authority"]> & R;
