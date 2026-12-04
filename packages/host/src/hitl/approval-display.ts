/**
 * How the approval's principals read (FR-028) — pure presentation, no I/O.
 *
 *   approverDisplayOf        — an approver as the framework's `actor` shows it
 *                              (the human-review hook's resumed action, the
 *                              service's diagnostics).
 *   describeActingPrincipal  — the principal a gated step acts as, as the
 *                              approver reads it on the review card
 *                              (`notification-content.ts`).
 *
 * Kept apart from the approval-attempt core (`decision.ts`: authorization,
 * the decision value, outcome classification, the audit record), so wording
 * and authorization policy change independently and a renderer's callers do
 * not depend on authorization.
 */

import { match } from "ts-pattern";
import type { ActingPrincipal, ApproverRef, UnknownApprover } from "./types.js";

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
