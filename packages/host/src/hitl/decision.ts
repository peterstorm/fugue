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
 *   approvalAttemptOf        — a channel's request, authorized against the
 *                              run's owning team: a decide attempt, or an
 *                              unauthorized one. The only producer of either,
 *                              and the only issuer of the `DecideAttempt` brand.
 *   decisionOf              — the whole `HitlDecision` an authorized attempt
 *                              writes, stamped with its decision time.
 *   classifyDecisionAttempt  — what the one write came to (IN-20): accepted
 *                              iff it won; duplicate iff the stored decision is
 *                              the same click; not-pending otherwise.
 *   approvalRecordOf         — the `ApprovalRecord` a consumed decision becomes.
 *   approvalAuditOf          — the one hitl-decision audit payload per attempt.
 *   approverDisplayOf        — the approver as the framework's `actor` shows it.
 *   describeActingPrincipal  — the principal a gated step acts as, as the
 *                              approver reads it on the review card.
 */

import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { HumanAction, NodeId, Result, RunId } from "@fuguejs/framework";
import { canAccessDag } from "../domain/auth.js";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import type { EpochMs, Initiator, RunAuthority } from "../domain/run-authority-contract.js";
import type {
  ActingPrincipal,
  ApprovalAttempt,
  ApprovalChannel,
  ApprovalRecord,
  ApprovalRequest,
  ApproverRef,
  DecideAttempt,
  DecideAttemptFields,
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
} from "./types.js";
import { httpApproverOf } from "./identity.js";

// ── Authorization ────────────────────────────────────────────────────────────

/** May `identity` decide a gate of a run its `ownerTeam` owns? Exactly `canAccessDag`. */
export const authorizeApproval = (identity: AuthIdentity | TeamsApprover, ownerTeam: Team): Result<void, "unauthorized"> =>
  canAccessDag(identity, ownerTeam) ? ok(undefined) : err("unauthorized");

const teamsApproverRefOf = (clicker: TeamsClicker): TeamsApproverRef | UnknownApprover =>
  clicker.kind === "unknown" ? clicker : { kind: "teams-user", aadObjectId: clicker.aadObjectId };

/**
 * The approver a request names, whether or not it is authorized: what its
 * channel verified of the caller (an HTTP identity's approver, a Teams
 * clicker's object id), or no approver for a click that carried none.
 */
export const requestApproverOf = (request: ApprovalRequest): ApproverRef | UnknownApprover =>
  request.channel === "http" ? httpApproverOf(request.identity) : teamsApproverRefOf(request.clicker);

/**
 * A request authorized against the owning team of the run it names
 * (`undefined`: the run is unknown). An identity `authorizeApproval` refuses,
 * a Teams object id the approver-team map holds no approver for, and a click
 * naming no approver are unauthorized attempts. A request for an unknown run
 * that names an approver is a decide attempt: there is no team to refuse it
 * against, and nothing pending for it to write.
 */
export const approvalAttemptOf = (request: ApprovalRequest, ownerTeam: Team | undefined): ApprovalAttempt => {
  const { gate } = request;
  const action = decidedActionOf(request.action);
  if (request.channel === "http") {
    const approver = httpApproverOf(request.identity);
    return ownerTeam !== undefined && !authorizeApproval(request.identity, ownerTeam).ok
      ? { kind: "unauthorized", channel: "http", approver }
      : decideAttempt({ kind: "decide", gate, action, channel: "http", approver });
  }
  const { clicker, teamsActivityId } = request;
  if (clicker.kind === "unknown") return { kind: "unauthorized", channel: "teams", approver: clicker, teamsActivityId };
  const approver: TeamsApproverRef = { kind: "teams-user", aadObjectId: clicker.aadObjectId };
  const admitted = ownerTeam === undefined || (clicker.kind === "teams-approver" && authorizeApproval(clicker, ownerTeam).ok);
  return admitted
    ? decideAttempt({ kind: "decide", gate, action, channel: "teams", approver, teamsActivityId })
    : { kind: "unauthorized", channel: "teams", approver, teamsActivityId };
};

/** The one issuer of the `DecideAttempt` brand: module-private, reached only from `approvalAttemptOf` above. */
const decideAttempt = (attempt: DecideAttemptFields): DecideAttempt => attempt as DecideAttempt;

/**
 * The action as a decide attempt carries it and its decision stores it: no
 * `actor`. The decision names its approver, the one statement of who decided;
 * the action the run resumes with takes its actor from that approver
 * (`approverDisplayOf`). Applied once, where `approvalAttemptOf` issues the
 * attempt, so the decision an attempt writes and the comparison of a retry
 * against it (`isSameClick`) read the one actor-free action.
 */
const decidedActionOf = (action: HumanAction): HumanAction => {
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
 * need: an accepted or duplicate attempt resolved a known run's gate; a
 * not-pending one may name no run or gate; an unauthorized one wrote nothing.
 * `view` is the run as the service viewed it, `undefined` for an unknown run.
 */
export type AttemptResolution =
  | { readonly outcome: "accepted"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "duplicate"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "not-pending"; readonly attempt: DecideAttempt; readonly view: RunView | undefined; readonly nodeId?: NodeId }
  | { readonly outcome: "unauthorized"; readonly attempt: UnauthorizedAttempt; readonly view: RunView | undefined };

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
    .with({ outcome: "not-pending" }, ({ attempt, nodeId }) => ({
      ...run,
      ...channelOf(attempt),
      outcome: "not-pending",
      ...(nodeId !== undefined ? { nodeId } : {}),
    }))
    .with({ outcome: "unauthorized" }, ({ attempt }) => ({ ...run, ...channelOf(attempt), outcome: "unauthorized" }))
    .exhaustive();
};

// ── Display ──────────────────────────────────────────────────────────────────

/**
 * The approver as the framework's `actor` shows it. A realm user is shown by
 * realm subject (never its Entra object id or tenant), a Teams clicker by the
 * object id it was verified by; nothing renders an id the approver does not carry.
 */
export const approverDisplayOf = (approver: ApproverRef | UnknownApprover): string =>
  match(approver)
    .with({ kind: "realm-user" }, ({ realmSub }) => `realm user ${realmSub}`)
    .with({ kind: "team" }, ({ team }) => `team ${team}`)
    .with({ kind: "admin" }, () => "admin")
    .with({ kind: "teams-user" }, ({ aadObjectId }) => `teams user ${aadObjectId}`)
    .with({ kind: "unknown" }, () => "unknown approver")
    .exhaustive();

const ownPermissions = (asAgent: readonly string[]): string =>
  asAgent.length === 0 ? "with no permissions of its own" : `with its own permissions: ${asAgent.join(", ")}`;

/**
 * The principal the gated step acts as, as the approver reads it (FR-028): the
 * agent client and what it acts on as itself, and for a delegating run the
 * initiator it acts on behalf of and for exactly which capabilities.
 */
export const describeActingPrincipal = (executesAs: ActingPrincipal): string =>
  match(executesAs)
    .with({ kind: "unbrokered" }, () => "Acts under no brokered identity (an unbrokered run).")
    .with({ kind: "app" }, ({ agent, asAgent }) => `Acts as agent ${agent} ${ownPermissions(asAgent)}.`)
    .with({ kind: "delegating" }, ({ agent, asAgent, onBehalfOf: { initiator, capabilities } }) =>
      `Acts as agent ${agent} ${ownPermissions(asAgent)}, and on behalf of ${initiator.realmSub} ` +
      `(Entra object ${initiator.entra.oid}) for: ${capabilities.join(", ")}.`)
    .exhaustive();
