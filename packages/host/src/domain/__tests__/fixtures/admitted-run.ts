/**
 * The one test-side AdmittedRun producer, and the unbrokered authority most
 * rows admit under.
 *
 * It lives here, inside the host's type-checked project, rather than under
 * `src/__tests__/fixtures/` (which the project excludes), so suites in either
 * place reach the same producer: `src/__tests__/fixtures/run-authority-fakes.ts`
 * re-exports both names.
 */

import { dagId, type DagId, type RunId } from "@fuguejs/framework";
import { markTeam, type Team } from "../../auth.js";
import { boundFromRecord } from "../../bound-authority.js";
import type { RegisteredDag } from "../../registry.js";
import { unbrokeredAccessOf } from "../../run-authority.js";
import type { AdmittedRun, BoundAuthority, RunAuthority, RunAuthorityPlan } from "../../run-authority-contract.js";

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
 * that line's twin: its argument names AdmittedRun's fields, so a field the
 * contract retypes fails to compile here, and the plan is a RunAuthorityPlan,
 * never a partial one. Build the plan itself through the
 * planner (planRunAuthority) or src/__tests__/fixtures/delegation-fixtures.ts's
 * pendingPlanOf.
 */
export const admittedOf = (
  registered: Pick<RegisteredDag, "id" | "team">,
  runId: RunId,
  plan: RunAuthorityPlan = UNBROKERED_AUTHORITY,
): AdmittedRun => admittedWith(registered, runId, plan);

/** admittedOf, keeping the plan's own type: an AdmittedRun<PendingPlan> for a pending plan, as establishment takes it. */
export const admittedWith = <P extends RunAuthorityPlan>(registered: Pick<RegisteredDag, "id" | "team">, runId: RunId, plan: P): AdmittedRun<P> =>
  brandAdmitted({ runId, dagId: registered.id, ownerTeam: registered.team, plan });

const brandAdmitted = <P extends RunAuthorityPlan>(run: {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly plan: P;
}): AdmittedRun<P> => run as AdmittedRun<P>;

/** The DAG and team a bare test bound is recorded under: no row reads them, the record binder needs them. */
const RECORDED_UNDER = { dagId: dagId("bound-fixture-dag"), ownerTeam: markTeam("bound-fixture-team") };

/**
 * `authority` bound to `runId`, through the record binder (boundFromRecord) as
 * a persisted run record binds it: the test-side BoundAuthority producer for a
 * row that has no AdmittedRun or record in hand. Production pairs a run id
 * with an authority only through bound-authority.ts's binders.
 */
export const boundAs = <A extends RunAuthority>(runId: RunId, authority: A): BoundAuthority<A> =>
  boundFromRecord<A>({ runId, ...RECORDED_UNDER, authority });
