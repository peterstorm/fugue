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
import type { AuthIdentity, Team, TeamsApprover, TelegramApprover } from "../domain/auth.js";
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
  RefusedChannel,
  ResolvePendingResult,
  RunView,
  TeamsActivityId,
  TeamsApproverRef,
  UnauthorizedAttempt,
  UnknownApprover,
  UnknownRunAttempt,
} from "./types.js";
import { deciderDisplayOf } from "./approval-display.js";
import { httpApproverOf } from "./identity.js";

// ── Authorization ────────────────────────────────────────────────────────────

/** May `identity` decide a gate of a run its `ownerTeam` owns? Exactly `canAccessDag`. */
export const authorizeApproval = (identity: AuthIdentity | TeamsApprover | TelegramApprover, ownerTeam: Team): Result<void, "unauthorized"> =>
  canAccessDag(identity, ownerTeam) ? ok(undefined) : err("unauthorized");

/** The channel a request came in on and the approver it names. A click naming none is unauthorized wherever it lands, known run or not. */
const namedChannelOf = (request: ApprovalRequest): Result<ApprovalChannel, UnauthorizedAttempt> =>
  match(request)
    .returnType<Result<ApprovalChannel, UnauthorizedAttempt>>()
    .with({ channel: "http" }, ({ identity, actedBy }) =>
      ok({ channel: "http", approver: httpApproverOf(identity), ...(actedBy === undefined ? {} : { actedBy }) }))
    .with({ channel: "teams" }, ({ clicker, teamsActivityId }) =>
      clicker.kind === "unknown"
        ? err({ kind: "unauthorized", channel: "teams", approver: clicker, teamsActivityId })
        : ok({ channel: "teams", approver: { kind: "teams-user", aadObjectId: clicker.aadObjectId }, teamsActivityId }))
    .with({ channel: "telegram" }, ({ presser: { telegramUserId }, telegramPressId }) =>
      ok({ channel: "telegram", approver: { kind: "telegram-user", telegramUserId }, telegramPressId }))
    .exhaustive();

/** Whom `canAccessDag` can judge; `undefined` for a button pressed by somebody who approves for no team. */
const callerOf = (request: ApprovalRequest): AuthIdentity | TeamsApprover | TelegramApprover | undefined =>
  match(request)
    .returnType<AuthIdentity | TeamsApprover | TelegramApprover | undefined>()
    .with({ channel: "http" }, ({ identity }) => identity)
    .with({ channel: "teams" }, ({ clicker }) => (clicker.kind === "teams-approver" ? clicker : undefined))
    .with({ channel: "telegram" }, ({ presser }) => (presser.kind === "telegram-approver" ? presser : undefined))
    .exhaustive();

/** The approver a request names, whether or not it is authorized. */
export const requestApproverOf = (request: ApprovalRequest): ApproverRef | UnknownApprover => {
  const named = namedChannelOf(request);
  return named.ok ? named.value.approver : named.error.approver;
};

/** A request at a known run, authorized against the team that owns it. */
export const approvalAttemptOf = (request: ApprovalRequest, ownerTeam: Team): DecideAttempt | UnauthorizedAttempt => {
  const named = namedChannelOf(request);
  if (!named.ok) return named.error;
  const caller = callerOf(request);
  return caller !== undefined && authorizeApproval(caller, ownerTeam).ok
    ? decideAttempt({ kind: "decide", gate: request.gate, action: decidedActionOf(request.action), ...named.value })
    : { kind: "unauthorized", ...named.value };
};

/** A request at a run the store does not know: nothing to refuse it against, nothing pending to write. */
export const unknownRunAttemptOf = (request: ApprovalRequest): UnknownRunAttempt | UnauthorizedAttempt => {
  const named = namedChannelOf(request);
  return named.ok ? { kind: "unknown-run", ...named.value } : named.error;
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
  | Exclude<ApprovalChannel, { readonly channel: "teams" }>
  | { readonly channel: "teams"; readonly approver: A; readonly teamsActivityId: TeamsActivityId };

/** The channel fields an attempt or decision carries, and nothing else. */
const channelOf = <A extends TeamsApproverRef | UnknownApprover>(c: ChannelNaming<A>): ChannelNaming<A> =>
  match<ChannelNaming<A>, ChannelNaming<A>>(c)
    .with({ channel: "http" }, ({ channel, approver, actedBy }) => ({
      channel,
      approver,
      ...(actedBy === undefined ? {} : { actedBy }),
    }))
    .with({ channel: "teams" }, ({ channel, approver, teamsActivityId }) => ({ channel, approver, teamsActivityId }))
    .with({ channel: "telegram" }, ({ channel, approver, telegramPressId }) => ({ channel, approver, telegramPressId }))
    .exhaustive();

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

/** The outcome the kernel's gate resolves with: the decision's whole action, and its approver (or API attribution) as who decided. */
export const outcomeOf = (decision: HitlDecision): HumanReviewOutcome => ({ ...decision.action, actor: deciderDisplayOf(decision) });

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

/** A button press is identified by the id its redelivery carries; an HTTP approval by its approver and action. */
const isSameClick = (attempt: DecideAttempt, stored: HitlDecision): boolean =>
  match(attempt)
    .with({ channel: "http" }, ({ approver, action }) =>
      stored.channel === "http" && sameValue(stored.approver, approver) && sameValue(stored.action, action))
    .with({ channel: "teams" }, ({ teamsActivityId }) => stored.channel === "teams" && stored.teamsActivityId === teamsActivityId)
    .with({ channel: "telegram" }, ({ telegramPressId }) => stored.channel === "telegram" && stored.telegramPressId === telegramPressId)
    .exhaustive();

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
