/**
 * The approval decisions (AD-9, FR-028, AS-043) — pure: no I/O, no clock.
 *
 * One gate takes one decision: ONE value, approver included, written whole by
 * one conditional create (SET NX guarded on the gate's pending marker, in one
 * optimistic transaction). This module decides everything about an attempt
 * that does not need the store:
 *
 *   authorizeApproval        — may this identity decide the run's gate? The
 *                              same `canAccessDag` predicate every DAG access
 *                              uses, for an HTTP caller and a Teams clicker.
 *   approvalAttemptOf        — a channel's request at a known run, authorized
 *                              against its owning team: a decide attempt or an
 *                              unauthorized one. The only issuer of the
 *                              `DecideAttempt` brand.
 *   unknownRunAttemptOf      — a channel's request at a run the store does not
 *                              know: an attempt at an unknown run, or an
 *                              unauthorized one (a click naming no approver).
 *   decisionOf              — the whole `HitlDecision` an authorized attempt
 *                              writes, stamped with its decision time.
 *   classifyDecisionAttempt  — what the one write came to (IN-20): accepted
 *                              iff it won; duplicate iff the stored decision is
 *                              the same click; not-pending otherwise.
 *   approvalRecordOf         — the `ApprovalRecord` a consumed decision becomes.
 *   approvalAuditOf          — the one hitl-decision audit payload per attempt.
 *
 * How an approver or acting principal reads is presentation, in
 * `approval-display.ts`.
 */

import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { HumanAction, NodeId, Result, RunId } from "@fuguejs/framework";
import { canAccessDag } from "../domain/auth.js";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import type { EpochMs, Initiator, RunAuthority } from "../domain/run-authority-contract.js";
import type {
  ActingPrincipal,
  ApprovalChannel,
  ApprovalRecord,
  ApprovalRequest,
  ApproverRef,
  DecideAttempt,
  DecideAttemptFields,
  DecidedAction,
  DecisionAttemptOutcome,
  HitlDecision,
  HttpApproverRef,
  RefusedChannel,
  ResolvePendingResult,
  RunView,
  TeamsActivityId,
  TeamsApproverRef,
  TeamsClicker,
  UnauthorizedAttempt,
  UnknownApprover,
  UnknownRunAttempt,
} from "./types.js";
import { httpApproverOf } from "./identity.js";

// ── Authorization ────────────────────────────────────────────────────────────

/** May `identity` decide a gate of a run its `ownerTeam` owns? Exactly `canAccessDag`. */
export const authorizeApproval = (identity: AuthIdentity | TeamsApprover, ownerTeam: Team): Result<void, "unauthorized"> =>
  canAccessDag(identity, ownerTeam) ? ok(undefined) : err("unauthorized");

const teamsApproverRefOf = (clicker: TeamsClicker): TeamsApproverRef | UnknownApprover =>
  clicker.kind === "unknown" ? clicker : { kind: "teams-user", aadObjectId: clicker.aadObjectId };

/**
 * The Teams approver a click names, or its refusal: a click naming no
 * approver is unauthorized wherever it lands, at a known run or an unknown one.
 */
const teamsApproverOrRefused = (clicker: TeamsClicker, teamsActivityId: TeamsActivityId): Result<TeamsApproverRef, UnauthorizedAttempt> => {
  const approver = teamsApproverRefOf(clicker);
  return approver.kind === "unknown" ? err({ kind: "unauthorized", channel: "teams", approver, teamsActivityId }) : ok(approver);
};

/**
 * The approver a request names, whether or not it is authorized: what its
 * channel verified of the caller (an HTTP identity's approver, a Teams
 * clicker's object id), or no approver for a click that carried none.
 */
export const requestApproverOf = (request: ApprovalRequest): ApproverRef | UnknownApprover =>
  request.channel === "http" ? httpApproverOf(request.identity) : teamsApproverRefOf(request.clicker);

/**
 * A request at a known run, authorized against the team that owns it. An
 * identity `authorizeApproval` refuses, a Teams object id the approver-team
 * map holds no approver for, and a click naming no approver are unauthorized
 * attempts; every other request is a decide attempt.
 */
export const approvalAttemptOf = (request: ApprovalRequest, ownerTeam: Team): DecideAttempt | UnauthorizedAttempt => {
  const { gate } = request;
  if (request.channel === "http") {
    const approver = httpApproverOf(request.identity);
    return authorizeApproval(request.identity, ownerTeam).ok
      ? decideAttempt({ kind: "decide", gate, action: decidedActionOf(request.action), channel: "http", approver })
      : { kind: "unauthorized", channel: "http", approver };
  }
  const { clicker, teamsActivityId } = request;
  const named = teamsApproverOrRefused(clicker, teamsActivityId);
  if (!named.ok) return named.error;
  const approver = named.value;
  return clicker.kind === "teams-approver" && authorizeApproval(clicker, ownerTeam).ok
    ? decideAttempt({ kind: "decide", gate, action: decidedActionOf(request.action), channel: "teams", approver, teamsActivityId })
    : { kind: "unauthorized", channel: "teams", approver, teamsActivityId };
};

/**
 * A request at a run the store does not know. A click naming no approver is
 * unauthorized, as at a known run; any other request is an `UnknownRunAttempt`:
 * there is no team to refuse it against and nothing pending for it to write,
 * and since nothing was authorized it is no `DecideAttempt`.
 */
export const unknownRunAttemptOf = (request: ApprovalRequest): UnknownRunAttempt | UnauthorizedAttempt => {
  if (request.channel === "http") return { kind: "unknown-run", channel: "http", approver: httpApproverOf(request.identity) };
  const { teamsActivityId } = request;
  const named = teamsApproverOrRefused(request.clicker, teamsActivityId);
  return named.ok ? { kind: "unknown-run", channel: "teams", approver: named.value, teamsActivityId } : named.error;
};

/** The one issuer of the `DecideAttempt` brand: module-private, reached only from `approvalAttemptOf` above. */
const decideAttempt = (attempt: DecideAttemptFields): DecideAttempt => attempt as DecideAttempt;

/**
 * The action as a decide attempt carries it and its decision stores it: no
 * `actor` (`DecidedAction`). The decision names its approver, the one
 * statement of who decided; the action the run resumes with takes its actor
 * from that approver (`approverDisplayOf`). Applied once, where
 * `approvalAttemptOf` issues the attempt, so the decision an attempt writes
 * and the comparison of a retry against it (`isSameClick`) read the one
 * actor-free action.
 */
const decidedActionOf = (action: HumanAction): DecidedAction => {
  const { actor: _actor, ...decided } = action;
  return decided;
};

// ── The decision value ───────────────────────────────────────────────────────

/**
 * A channel whose Teams side names approver `A`: `ApprovalChannel` (a known
 * Teams user) or `RefusedChannel` (a known Teams user, or none).
 */
type ChannelNaming<A extends TeamsApproverRef | UnknownApprover> =
  | { readonly channel: "http"; readonly approver: HttpApproverRef }
  | { readonly channel: "teams"; readonly approver: A; readonly teamsActivityId: TeamsActivityId };

/** The channel, approver and (Teams) activity id an attempt or decision carries, and nothing else. */
const channelOf = <A extends TeamsApproverRef | UnknownApprover>(c: ChannelNaming<A>): ChannelNaming<A> =>
  c.channel === "teams"
    ? { channel: "teams", approver: c.approver, teamsActivityId: c.teamsActivityId }
    : { channel: "http", approver: c.approver };

/**
 * The whole decision an authorized attempt writes (FR-028): its channel,
 * approver, action (actor-free since the attempt was issued) and decision time.
 */
export const decisionOf = (attempt: DecideAttempt, decidedAtMs: EpochMs): HitlDecision => ({
  ...channelOf(attempt),
  action: attempt.action,
  decidedAtMs,
});

/** A consumed decision as the run record keeps it: who decided gate `nodeId`, which action kind, and when. */
export const approvalRecordOf = (nodeId: NodeId, decision: HitlDecision): ApprovalRecord => ({
  ...channelOf(decision),
  nodeId,
  action: decision.action.kind,
  decidedAtMs: decision.decidedAtMs,
});

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null;

/**
 * Are two decision values the same value? Equal primitives, or containers of
 * one kind (array or object) with the same own keys holding the same values,
 * whatever their prototype or key order: a decision read back from the store
 * is rebuilt, never the object the attempt carried.
 */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (!isObject(a) || !isObject(b)) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
};

/**
 * Is the stored decision this same click? A Teams click is identified by its
 * activity id (a redelivery carries the same one); an HTTP approval by its
 * approver and action, compared by value (both actor-free: the attempt's
 * action was normalized when it was issued). A decision stored from the other
 * channel never is.
 */
const isSameClick = (attempt: DecideAttempt, stored: HitlDecision): boolean =>
  attempt.channel === "teams"
    ? stored.channel === "teams" && stored.teamsActivityId === attempt.teamsActivityId
    : stored.channel === "http" && sameValue(stored.approver, attempt.approver) && sameValue(stored.action, attempt.action);

/**
 * What an authorized attempt's one `resolvePending` write came to (IN-20).
 * `unauthorized` is never produced here: only a refused attempt is one.
 */
export const classifyDecisionAttempt = (
  attempt: DecideAttempt,
  resolved: ResolvePendingResult,
): Exclude<DecisionAttemptOutcome, "unauthorized"> =>
  match(resolved)
    .returnType<Exclude<DecisionAttemptOutcome, "unauthorized">>()
    .with({ kind: "accepted" }, () => "accepted")
    .with({ kind: "not-pending" }, () => "not-pending")
    .with({ kind: "already-resolved" }, ({ stored }) => (isSameClick(attempt, stored) ? "duplicate" : "not-pending"))
    .exhaustive();

// ── The audit record ─────────────────────────────────────────────────────────

/** The run's initiator, when a user started it; an agent's run has none. */
const initiatorOf = (authority: RunAuthority): Initiator | undefined =>
  match(authority)
    .returnType<Initiator | undefined>()
    .with({ kind: "unbrokered" }, ({ principal }) => (principal.kind === "user" ? principal.initiator : undefined))
    .with({ kind: "agent" }, () => undefined)
    .with({ kind: "user-app" }, { kind: "user-delegated" }, ({ initiator }) => initiator)
    .exhaustive();

/**
 * What one attempt came to (IN-20), with what its audit record and answer
 * need: an accepted or duplicate attempt resolved a known run's gate. A
 * not-pending attempt is one of two exact cases: a decide attempt at a known
 * run with nothing pending to write (its gate named when one was), or an
 * attempt at an unknown run, which has no view and no gate. An unauthorized
 * attempt wrote nothing, and is likewise one of two: refused against a known
 * run's owning team, or (a click naming no approver) at an unknown run. `view`
 * is the run as the service viewed it, `undefined` exactly for an unknown run.
 */
export type AttemptResolution =
  | { readonly outcome: "accepted"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "duplicate"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "not-pending"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId?: NodeId }
  | { readonly outcome: "not-pending"; readonly attempt: UnknownRunAttempt; readonly view: undefined }
  | { readonly outcome: "unauthorized"; readonly attempt: UnauthorizedAttempt; readonly view: RunView }
  | { readonly outcome: "unauthorized"; readonly attempt: UnauthorizedAttempt; readonly view: undefined };

/** The outcome part of a decided attempt's audit record: the gate it was decided at, and the acting principal on an accepted one only (AS-043). */
type AuditedDecision =
  | { readonly outcome: "accepted"; readonly nodeId: NodeId; readonly executesAs: ActingPrincipal }
  | { readonly outcome: "duplicate"; readonly nodeId: NodeId }
  | { readonly outcome: "not-pending"; readonly nodeId?: NodeId };

/**
 * One hitl-decision audit payload (FR-028), keyed on outcome and channel: a
 * decided attempt names a known approver tied to its channel, an unauthorized
 * one may name none; the Teams activity id rides the Teams channel only, and
 * the acting principal the accepted outcome only.
 */
export type HitlDecisionAuditRecord = Readonly<{
  runId: RunId;
  /** The run's initiator, when a user started a known run. */
  initiator?: Initiator;
  atMs: EpochMs;
}> &
  ((ApprovalChannel & AuditedDecision) | (RefusedChannel & { readonly outcome: Extract<DecisionAttemptOutcome, "unauthorized"> }));

/** The hitl-decision audit payload of one attempt: the acting principal only when it was accepted. */
export const approvalAuditOf = (runId: RunId, atMs: EpochMs, resolution: AttemptResolution): HitlDecisionAuditRecord => {
  const initiator = resolution.view === undefined ? undefined : initiatorOf(resolution.view.record.authority);
  const run = { runId, ...(initiator !== undefined ? { initiator } : {}), atMs };
  return match(resolution)
    .returnType<HitlDecisionAuditRecord>()
    .with({ outcome: "accepted" }, ({ attempt, nodeId, view }) => ({
      ...run,
      ...channelOf(attempt),
      outcome: "accepted",
      nodeId,
      executesAs: view.executesAs,
    }))
    .with({ outcome: "duplicate" }, ({ attempt, nodeId }) => ({ ...run, ...channelOf(attempt), outcome: "duplicate", nodeId }))
    .with({ outcome: "not-pending", attempt: { kind: "decide" } }, ({ attempt, nodeId }) => ({
      ...run,
      ...channelOf(attempt),
      outcome: "not-pending",
      ...(nodeId !== undefined ? { nodeId } : {}),
    }))
    .with({ outcome: "not-pending", attempt: { kind: "unknown-run" } }, ({ attempt }) => ({ ...run, ...channelOf(attempt), outcome: "not-pending" }))
    .with({ outcome: "unauthorized" }, ({ attempt }) => ({ ...run, ...channelOf(attempt), outcome: "unauthorized" }))
    .exhaustive();
};
