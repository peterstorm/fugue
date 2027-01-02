/**
 * How the approval's principals read (FR-028) — pure presentation, kept apart
 * from the authorization core (`decision.ts`) so wording and policy change
 * independently.
 */

import { match } from "ts-pattern";
import type { ActingPrincipal, ApprovalChannel, ApproverRef, UnknownApprover } from "./types.js";

/**
 * The approver as the framework's `actor` shows it. A realm user is shown by
 * realm subject (never its Entra object id or tenant), a Teams clicker by the
 * object id and a Telegram presser by the user id it was verified by; nothing renders an id the approver does not carry.
 */
export const approverDisplayOf = (approver: ApproverRef | UnknownApprover): string =>
  match(approver)
    .with({ kind: "realm-user" }, ({ realmSub }) => `realm user ${realmSub}`)
    .with({ kind: "team" }, ({ team }) => `team ${team}`)
    .with({ kind: "admin" }, () => "admin")
    .with({ kind: "teams-user" }, ({ aadObjectId }) => `teams user ${aadObjectId}`)
    .with({ kind: "telegram-user" }, ({ telegramUserId }) => `telegram user ${telegramUserId}`)
    .with({ kind: "unknown" }, () => "unknown approver")
    .exhaustive();

/** Who the reader should see as deciding: API attribution when the trusted bridge named one, else the verified approver. */
export const deciderDisplayOf = (decided: ApprovalChannel): string =>
  decided.channel === "http" && decided.actedBy !== undefined
    ? decided.actedBy
    : approverDisplayOf(decided.approver);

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
