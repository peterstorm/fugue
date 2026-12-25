/**
 * The run view (AD-9, AD-13, AS-034): the pure core every reader of a HITL run
 * goes through (the instant arrives in the presenter). `RunView`'s brand is
 * private here and issued per variant, so the compiler checks the pairing of
 * status and awaiting view and nothing outside `runViewOf` can mint one.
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
import type { DelegatedAuthorizationHeaderName, UserDelegatedAuthority } from "../domain/run-authority-contract.js";
import type { EpochMs } from "../domain/primitives.js";
import { executesAsOf } from "../domain/run-authority-views.js";
import type { RunStatus } from "./run-status.js";
import type { ActingPrincipal, RunMetadata } from "./types.js";

declare const runViewBrand: unique symbol;

type NotAwaitingRunViewFields = Readonly<{
  executesAs: ActingPrincipal;
  record: RunMetadata & { readonly status: Exclude<RunStatus, AwaitingReauthorizationStatus> };
}>;

type AwaitingRunViewFields = Readonly<{
  executesAs: ActingPrincipal;
  record: RunMetadata & { readonly status: AwaitingReauthorizationStatus };
  reauthorization: ReauthorizationView;
}>;

/**
 * A run as the service shows it (AD-9), and, parked awaiting re-authorization,
 * what to present and until when (AD-13, AS-034). Branded: only `runViewOf`
 * issues one, so `executesAs` is always `executesAsOf(record.authority)`.
 */
export type RunView = (NotAwaitingRunViewFields | AwaitingRunViewFields) & { readonly [runViewBrand]: "RunView" };

const notAwaitingRunView = (fields: NotAwaitingRunViewFields): RunView => fields as NotAwaitingRunViewFields & { readonly [runViewBrand]: "RunView" };

const awaitingRunView = (fields: AwaitingRunViewFields): RunView => fields as AwaitingRunViewFields & { readonly [runViewBrand]: "RunView" };

export type ReauthorizationPresenter = {
  readonly audienceOf: (agent: AgentClientId) => DelegatedAudienceAnswer;
  readonly nowMs: EpochMs;
};

const DELEGATED_HEADER = "X-Fugue-Delegated-Authorization" satisfies DelegatedAuthorizationHeaderName;

/** The only kind of run with a run deadline, and the only one re-authorization applies to. */
export type DelegatedRun = { readonly runId: RunId; readonly authority: UserDelegatedAuthority };

/** Open while ≥ 1 s of the run deadline is left (AD-13, AS-034); `until` is the run deadline either way. */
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

export const delegatedRunOf = (record: Pick<RunMetadata, "runId" | "authority">): DelegatedRun | undefined =>
  record.authority.kind === "user-delegated" ? { runId: record.runId, authority: record.authority } : undefined;

/** A run with no delegated authority has no window, so it is never open. */
export const reauthorizationWindowOpen = (record: Pick<RunMetadata, "runId" | "authority">, nowMs: EpochMs): boolean => {
  const delegated = delegatedRunOf(record);
  return delegated !== undefined && reauthorizationOpen(delegated.authority.delegation, nowMs);
};

/**
 * Why a record has no view: parked while holding no delegated authority. No
 * admission or settle writes one, so it is a corrupt or hand-edited store.
 */
export type RunViewRefusal = { readonly kind: "awaiting-without-delegation"; readonly runId: RunId };

/** The one `executesAsOf` call (AD-9), so every reader states the same acting principal. */
export const actingPrincipalOf = (record: Pick<RunMetadata, "authority">): ActingPrincipal => executesAsOf(record.authority);

/** The only issuer of a `RunView`. A parked record holding no delegated authority is refused, never given a stand-in deadline. */
export const runViewOf = (record: RunMetadata, presenter: ReauthorizationPresenter): Result<RunView, RunViewRefusal> => {
  const executesAs = actingPrincipalOf(record);
  const { status } = record;
  if (status.kind !== "awaiting-reauthorization") return ok(notAwaitingRunView({ executesAs, record: { ...record, status } }));
  const delegated = delegatedRunOf(record);
  if (delegated === undefined) return err({ kind: "awaiting-without-delegation", runId: record.runId });
  return ok(awaitingRunView({ executesAs, record: { ...record, status }, reauthorization: reauthorizationViewOf(delegated, presenter) }));
};
