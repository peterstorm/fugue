/**
 * HITL approver identity (FR-041, US5, SC-006): the Teams button path's
 * resolution of a card clicker to the `TeamsApprover` it authorizes against.
 *
 * A run's own authority is not an identity projection: the run record stores
 * the bare `RunAuthority` decided at run start (AD-9, IN-6), and no execution
 * path reconstructs an `AuthIdentity` from it.
 */

import { match } from "ts-pattern";
import { markTeam } from "../domain/auth.js";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import { parseEntraObjectId } from "../domain/entra-guid.js";
import type { EntraObjectId } from "../domain/run-authority-contract.js";
import type { HttpApproverRef } from "./types.js";

/**
 * The approver an HTTP decision names (AD-9): what the auth middleware
 * verified of the caller, and nothing of its authorization policy or client.
 * A realm user is named by realm subject and Entra principal, a team
 * credential by its team (its label is a display name, not the approver),
 * the admin as itself.
 */
export const httpApproverOf = (identity: AuthIdentity): HttpApproverRef =>
  match(identity)
    .returnType<HttpApproverRef>()
    .with({ kind: "user" }, ({ sub, entra }) => ({ kind: "realm-user", realmSub: sub, entra }))
    .with({ kind: "team" }, ({ team }) => ({ kind: "team", team }))
    .with({ kind: "admin" }, () => ({ kind: "admin" }))
    .exhaustive();

/**
 * The config-sourced map from a Teams user's AAD object id to the team(s) they
 * approve for (FR-041). Keys are `aadObjectId`s (Entra object ids, GUIDs);
 * values are the team ids that user is a member of. An aadObjectId with no
 * matching key is an UNKNOWN approver — `teamsApproverIn` returns
 * `undefined` for it (fail-closed): a click from an unmapped Teams user can
 * authorize NOTHING.
 *
 * This is the Teams-button-path analogue of the realm JWT's `teams` claim: the
 * HTTP approve path derives the approver's team from a verified token, but a Bot
 * Framework card click carries only the clicker's `aadObjectId`, so the
 * membership must be resolved from configuration here.
 */
export type ApproverTeamMap = Readonly<Record<string, readonly string[]>>;

/**
 * The approver-team map, parsed (parse, don't validate): each approver by
 * Entra object id, with the teams they approve for. Built once from the
 * config map by `parseApproverTeams`; authorization reads it and never
 * re-parses the raw config per approval.
 */
export type ApproverTeams = ReadonlyMap<EntraObjectId, readonly Team[]>;

/**
 * A config key that names no approver, and why: it is not an Entra object id
 * (no click could ever match it), or it names an object id an earlier key
 * already maps (its teams are ignored).
 */
export type RejectedApproverKey =
  | { readonly kind: "not-an-entra-object-id"; readonly key: string }
  | { readonly kind: "duplicate-object-id"; readonly key: string; readonly objectId: EntraObjectId; readonly keptKey: string };

/**
 * The config map parsed: the approvers it names, and every own key that names
 * none. Each own key is in exactly one of the two, so a mistyped key reaches
 * the composition root as data instead of becoming an approver who silently
 * can never approve.
 */
export type ParsedApproverTeams = {
  readonly approvers: ApproverTeams;
  readonly rejected: readonly RejectedApproverKey[];
};

/**
 * Parse the config map: own keys only, each parsed as an Entra object id (the
 * case-insensitive GUID form Entra issues). A key that is not one is rejected,
 * since no click could ever match it. Of two keys for the same object id the
 * first, as the config lists them, is kept and the second rejected.
 */
export const parseApproverTeams = (raw: ApproverTeamMap): ParsedApproverTeams => {
  const approvers = new Map<EntraObjectId, readonly Team[]>();
  const keptKeys = new Map<EntraObjectId, string>();
  const rejected: RejectedApproverKey[] = [];
  for (const [key, teams] of Object.entries(raw)) {
    const oid = parseEntraObjectId(key);
    if (!oid.ok) {
      rejected.push({ kind: "not-an-entra-object-id", key });
      continue;
    }
    const keptKey = keptKeys.get(oid.value);
    if (keptKey !== undefined) {
      rejected.push({ kind: "duplicate-object-id", key, objectId: oid.value, keptKey });
      continue;
    }
    keptKeys.set(oid.value, key);
    approvers.set(oid.value, teams.map(markTeam));
  }
  return { approvers, rejected };
};

/** One rejected key as the boot log states it: the key, and why it authorizes no one. */
export const describeRejectedApproverKey = (rejected: RejectedApproverKey): string =>
  match(rejected)
    .with({ kind: "not-an-entra-object-id" }, ({ key }) =>
      `HITL_APPROVER_TEAMS key '${key}' is not an Entra object id (a GUID): it names no approver, so no click can match it`)
    .with({ kind: "duplicate-object-id" }, ({ key, objectId, keptKey }) =>
      `HITL_APPROVER_TEAMS key '${key}' names object id ${objectId} already mapped by key '${keptKey}': its teams are ignored`)
    .exhaustive();

/**
 * Resolve a Teams approver's parsed `aadObjectId` to the `TeamsApprover` the
 * HITL button path authorizes against — at PARITY with the HTTP approve path,
 * which feeds a resolved identity into `canAccessDag` (FR-041). The approver's
 * `canRunDag` tests the run's DAG-owning team against their mapped team set,
 * and `canAccessDag` delegates to it exactly as it does for a realm user — the
 * SAME authorization logic, no weaker parallel check. The approver is never a
 * realm principal: a card click has no realm subject or tenant, so none is
 * fabricated.
 *
 * FAIL CLOSED (SC-006): an `aadObjectId` the parsed map holds no approver for
 * returns `undefined` — the caller refuses the click and records no decision.
 * A mapped approver with an EMPTY team set authorizes no team
 * (`[].includes(t)` is always false).
 */
export const teamsApproverIn = (
  approvers: ApproverTeams,
  aadObjectId: EntraObjectId,
): TeamsApprover | undefined => {
  const teams = approvers.get(aadObjectId);
  if (teams === undefined) return undefined;
  return {
    kind: "teams-approver",
    aadObjectId,
    canRunDag: (dagTeam: Team) => teams.includes(dagTeam),
  };
};
