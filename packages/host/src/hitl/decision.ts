/**
 * The approval decisions (AD-9, FR-028, AS-043) — pure: everything about an
 * attempt that does not need the store: authorization, the decision value,
 * outcome classification (IN-20), the approval record and the audit payload.
 * Presentation is in `approval-display.ts`.
 */

import { match } from "ts-pattern";
import { ok, err } from "@fuguejs/framework";
import type { HumanAction, HumanReviewOutcome, NodeId, Result, RunId } from "@fuguejs/framework";
import { canAccessDag } from "../domain/auth.js";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import type { EpochMs } from "../domain/primitives.js";
import type { Initiator, RunAuthority } from "../domain/run-authority-contract.js";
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
import { approverDisplayOf } from "./approval-display.js";
import { httpApproverOf } from "./identity.js";

// ── Authorization ────────────────────────────────────────────────────────────

/** May `identity` decide a gate of a run its `ownerTeam` owns? Exactly `canAccessDag`. */
export const authorizeApproval = (identity: AuthIdentity | TeamsApprover, ownerTeam: Team): Result<void, "unauthorized"> =>
  canAccessDag(identity, ownerTeam) ? ok(undefined) : err("unauthorized");

const teamsApproverRefOf = (clicker: TeamsClicker): TeamsApproverRef | UnknownApprover =>
  clicker.kind === "unknown" ? clicker : { kind: "teams-user", aadObjectId: clicker.aadObjectId };

/** A click naming no approver is unauthorized wherever it lands, known run or not. */
const teamsApproverOrRefused = (clicker: TeamsClicker, teamsActivityId: TeamsActivityId): Result<TeamsApproverRef, UnauthorizedAttempt> => {
  const approver = teamsApproverRefOf(clicker);
  return approver.kind === "unknown" ? err({ kind: "unauthorized", channel: "teams", approver, teamsActivityId }) : ok(approver);
};

/** The approver a request names, whether or not it is authorized. */
export const requestApproverOf = (request: ApprovalRequest): ApproverRef | UnknownApprover =>
  request.channel === "http" ? httpApproverOf(request.identity) : teamsApproverRefOf(request.clicker);

/** A request at a known run, authorized against the team that owns it; an unmapped Teams object id is refused. */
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

/** A request at a run the store does not know: nothing to refuse it against, nothing pending to write. */
export const unknownRunAttemptOf = (request: ApprovalRequest): UnknownRunAttempt | UnauthorizedAttempt => {
  if (request.channel === "http") return { kind: "unknown-run", channel: "http", approver: httpApproverOf(request.identity) };
  const { teamsActivityId } = request;
  const named = teamsApproverOrRefused(request.clicker, teamsActivityId);
  return named.ok ? { kind: "unknown-run", channel: "teams", approver: named.value, teamsActivityId } : named.error;
};

/** The one issuer of the `DecideAttempt` brand, reached only from `approvalAttemptOf`. */
const decideAttempt = (attempt: DecideAttemptFields): DecideAttempt => attempt as DecideAttempt;

/**
 * Applied once, where the attempt is issued, so the decision written and the
 * retry comparison (`isSameClick`) read the one actor-free action.
 */
const decidedActionOf = (action: HumanAction): DecidedAction => {
  const { actor: _actor, ...decided } = action;
  return decided;
};

// ── The decision value ───────────────────────────────────────────────────────

/** `ApprovalChannel` or `RefusedChannel`, by the Teams approver `A`. */
type ChannelNaming<A extends TeamsApproverRef | UnknownApprover> =
  | { readonly channel: "http"; readonly approver: HttpApproverRef }
  | { readonly channel: "teams"; readonly approver: A; readonly teamsActivityId: TeamsActivityId };

/** The channel fields an attempt or decision carries, and nothing else. */
const channelOf = <A extends TeamsApproverRef | UnknownApprover>(c: ChannelNaming<A>): ChannelNaming<A> =>
  c.channel === "teams"
    ? { channel: "teams", approver: c.approver, teamsActivityId: c.teamsActivityId }
    : { channel: "http", approver: c.approver };

export const decisionOf = (attempt: DecideAttempt, decidedAtMs: EpochMs): HitlDecision => ({
  ...channelOf(attempt),
  action: attempt.action,
  decidedAtMs,
});

export const approvalRecordOf = (nodeId: NodeId, decision: HitlDecision): ApprovalRecord => ({
  ...channelOf(decision),
  nodeId,
  action: decision.action.kind,
  decidedAtMs: decision.decidedAtMs,
});

/** The outcome the kernel's gate resolves with: the decision's whole action, and its approver as who decided. */
export const outcomeOf = (decision: HitlDecision): HumanReviewOutcome => ({ ...decision.action, actor: approverDisplayOf(decision.approver) });

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === "object" && v !== null;

/**
 * Structural equality ignoring prototype and key order: a decision read back
 * from the store is rebuilt, never the object the attempt carried.
 */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (!isObject(a) || !isObject(b)) return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
};

/** A Teams click is identified by its activity id; an HTTP approval by its approver and action. */
const isSameClick = (attempt: DecideAttempt, stored: HitlDecision): boolean =>
  attempt.channel === "teams"
    ? stored.channel === "teams" && stored.teamsActivityId === attempt.teamsActivityId
    : stored.channel === "http" && sameValue(stored.approver, attempt.approver) && sameValue(stored.action, attempt.action);

/** What an authorized attempt's one `resolvePending` write came to (IN-20). */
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

const initiatorOf = (authority: RunAuthority): Initiator | undefined =>
  match(authority)
    .returnType<Initiator | undefined>()
    .with({ kind: "unbrokered" }, ({ principal }) => (principal.kind === "user" ? principal.initiator : undefined))
    .with({ kind: "agent" }, () => undefined)
    .with({ kind: "user-app" }, { kind: "user-delegated" }, ({ initiator }) => initiator)
    .exhaustive();

/** What one attempt came to (IN-20); `view` is `undefined` exactly for an unknown run. */
export type AttemptResolution =
  | { readonly outcome: "accepted"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "duplicate"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId: NodeId }
  | { readonly outcome: "not-pending"; readonly attempt: DecideAttempt; readonly view: RunView; readonly nodeId?: NodeId }
  | { readonly outcome: "not-pending"; readonly attempt: UnknownRunAttempt; readonly view: undefined }
  | { readonly outcome: "unauthorized"; readonly attempt: UnauthorizedAttempt; readonly view: RunView }
  | { readonly outcome: "unauthorized"; readonly attempt: UnauthorizedAttempt; readonly view: undefined };

/** The acting principal is audited on an accepted attempt only (AS-043). */
type AuditedDecision =
  | { readonly outcome: "accepted"; readonly nodeId: NodeId; readonly executesAs: ActingPrincipal }
  | { readonly outcome: "duplicate"; readonly nodeId: NodeId }
  | { readonly outcome: "not-pending"; readonly nodeId?: NodeId };

/** One hitl-decision audit payload (FR-028); only an unauthorized attempt may name no approver. */
export type HitlDecisionAuditRecord = Readonly<{
  runId: RunId;
  initiator?: Initiator;
  atMs: EpochMs;
}> &
  ((ApprovalChannel & AuditedDecision) | (RefusedChannel & { readonly outcome: Extract<DecisionAttemptOutcome, "unauthorized"> }));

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
