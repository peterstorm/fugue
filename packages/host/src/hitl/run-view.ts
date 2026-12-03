/**
 * The run view (AD-9, AD-13, AS-034): the functional core every reader of a
 * HITL run goes through. Pure: no I/O, no clock read (the instant arrives in
 * the presenter).
 *
 *   actingPrincipalOf       — the one acting principal a run's stored
 *                             authority states: the only `executesAsOf` call.
 *   runViewOf               — a run as every reader sees it: its metadata,
 *                             its acting principal and, parked awaiting
 *                             re-authorization, what to present and until
 *                             when. The only issuer of a `RunView`.
 *   reauthorizationViewOf   — a delegated run's awaiting view at an instant.
 *   reauthorizationWindowOpen — whether a parked run can still be
 *                             re-authorized at an instant (only a delegated
 *                             run, while ≥ 1 s of its run deadline is left).
 *
 * `RunView`'s brand is private to this module and issued only by its two
 * concrete issuers below, each taking its own variant's fields, so the
 * compiler checks the pairing of status and awaiting view, and nothing
 * outside `runViewOf` can mint a view.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result, RunId } from "@fuguejs/framework";
import type { AgentClientId } from "../domain/auth.js";
import type {
  AwaitingReauthorizationStatus,
  DelegatedAudienceAnswer,
  ReauthorizationView,
} from "../domain/delegated-custody-contract.js";
import { reauthorizationOpen } from "../domain/delegated-custody.js";
import type { DelegatedAuthorizationHeaderName, EpochMs, UserDelegatedAuthority } from "../domain/run-authority-contract.js";
import { executesAsOf } from "../domain/run-authority.js";
import type { RunStatus } from "./run-status.js";
import type { ActingPrincipal, RunMetadata } from "./types.js";

declare const runViewBrand: unique symbol;

/** A run whose status is any LC-2 state but awaiting re-authorization, with the principal it acts as. */
type NotAwaitingRunViewFields = Readonly<{
  executesAs: ActingPrincipal;
  record: RunMetadata & { readonly status: Exclude<RunStatus, AwaitingReauthorizationStatus> };
}>;

/** A run parked awaiting re-authorization, with the principal it acts as and what to present until when. */
type AwaitingRunViewFields = Readonly<{
  executesAs: ActingPrincipal;
  record: RunMetadata & { readonly status: AwaitingReauthorizationStatus };
  reauthorization: ReauthorizationView;
}>;

/**
 * A run as the service shows it: its record and the principal it acts as
 * (AD-9), and, for a run parked awaiting re-authorization, the awaiting view
 * `GET /runs/:runId` shows: what to present and until when (AD-13, AS-034).
 * `until` is the run deadline, open or closed. A union over `record.status`,
 * so the node and reason live once, in the status; the awaiting arm adds only
 * the view. Branded: only `runViewOf` issues one, so its `executesAs` is
 * always `executesAsOf(record.authority)` and its view the owner's.
 */
export type RunView = (NotAwaitingRunViewFields | AwaitingRunViewFields) & { readonly [runViewBrand]: "RunView" };

/** The brand on a not-awaiting view's fields: the one place it is asserted for that variant. */
const notAwaitingRunView = (fields: NotAwaitingRunViewFields): RunView => fields as NotAwaitingRunViewFields & { readonly [runViewBrand]: "RunView" };

/** The brand on an awaiting view's fields: the one place it is asserted for that variant. */
const awaitingRunView = (fields: AwaitingRunViewFields): RunView => fields as AwaitingRunViewFields & { readonly [runViewBrand]: "RunView" };

/** What a parked run's view is computed from: the owner's delegated audience for an agent, and the instant it is viewed at. */
export type ReauthorizationPresenter = {
  readonly audienceOf: (agent: AgentClientId) => DelegatedAudienceAnswer;
  readonly nowMs: EpochMs;
};

const DELEGATED_HEADER = "X-Fugue-Delegated-Authorization" satisfies DelegatedAuthorizationHeaderName;

/** A run under a user-delegated authority: the only one with a run deadline, and the only one re-authorization applies to. */
export type DelegatedRun = { readonly runId: RunId; readonly authority: UserDelegatedAuthority };

/**
 * The awaiting view of a delegated run (AD-13, AS-034): what its initiator
 * presents and until when. Open while ≥ 1 s of the run deadline is left,
 * `until` the run deadline, naming the agent's delegated audience, the header
 * and the endpoint; closed past it, `until` still the run deadline, naming
 * nothing. Total: only a delegated run has a run deadline to state.
 */
export const reauthorizationViewOf = ({ runId, authority }: DelegatedRun, presenter: ReauthorizationPresenter): ReauthorizationView => {
  const until = authority.delegation.runDeadlineMs;
  return reauthorizationOpen(authority.delegation, presenter.nowMs)
    ? {
        until,
        window: "open",
        audience: presenter.audienceOf(authority.agentClientId),
        header: DELEGATED_HEADER,
        endpoint: `/runs/${runId}/delegation`,
      }
    : { until, window: "closed" };
};

/** The run, when its authority is user-delegated: the one kind of run a re-authorization window belongs to. */
export const delegatedRunOf = (record: Pick<RunMetadata, "runId" | "authority">): DelegatedRun | undefined =>
  record.authority.kind === "user-delegated" ? { runId: record.runId, authority: record.authority } : undefined;

/**
 * Whether a parked run can still be re-authorized at `nowMs`: a delegated run
 * while ≥ 1 s of its run deadline is left. A run with no delegated authority
 * has no window at all, so it is never open.
 */
export const reauthorizationWindowOpen = (record: Pick<RunMetadata, "runId" | "authority">, nowMs: EpochMs): boolean => {
  const delegated = delegatedRunOf(record);
  return delegated !== undefined && reauthorizationOpen(delegated.authority.delegation, nowMs);
};

/**
 * Why a record has no view: parked awaiting re-authorization while holding no
 * delegated authority. No admission builds that record and no settle writes
 * it (a park without a delegated authority expires instead), so it can only
 * be a corrupt or hand-edited store; it has no run deadline to present.
 */
export type RunViewRefusal = { readonly kind: "awaiting-without-delegation"; readonly runId: RunId };

/**
 * The one acting principal a run's stored authority states (AD-9): the
 * module's only `executesAsOf` call, so the review notification, the
 * re-authorization notice, the status poll, the approve response and the
 * accepted audit record all state the same value.
 */
export const actingPrincipalOf = (record: Pick<RunMetadata, "authority">): ActingPrincipal => executesAsOf(record.authority);

/**
 * A run as every reader sees it: its metadata, its acting principal and,
 * parked awaiting re-authorization, its view at `presenter.nowMs`. The only
 * issuer of a `RunView`. A parked record holding no delegated authority is
 * refused, never given a stand-in deadline.
 */
export const runViewOf = (record: RunMetadata, presenter: ReauthorizationPresenter): Result<RunView, RunViewRefusal> => {
  const executesAs = actingPrincipalOf(record);
  const { status } = record;
  if (status.kind !== "awaiting-reauthorization") return ok(notAwaitingRunView({ executesAs, record: { ...record, status } }));
  const delegated = delegatedRunOf(record);
  if (delegated === undefined) return err({ kind: "awaiting-without-delegation", runId: record.runId });
  return ok(awaitingRunView({ executesAs, record: { ...record, status }, reauthorization: reauthorizationViewOf(delegated, presenter) }));
};
