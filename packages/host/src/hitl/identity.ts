/** HITL approver identity (FR-041, US5, SC-006): who an HTTP caller or Teams card clicker approves as. */

import { ok } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { markTeam } from "../domain/auth.js";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import { parseEntraObjectId } from "../domain/entra-guid.js";
import type { EntraObjectId } from "../domain/run-authority-contract.js";
import type { ApproverUnchecked, FindTeamsApprover } from "./ports.js";
import type { HttpApproverRef, TelegramPresser } from "./types.js";
import type { TelegramUserId } from "../domain/telegram-id.js";
import type { TelegramApprovers } from "../domain/telegram-settings.js";

/**
 * The approver an HTTP decision names (AD-9): what the auth middleware
 * verified of the caller. A team credential is named by its team (its label is
 * a display name, not the approver).
 */
export const httpApproverOf = (identity: AuthIdentity): HttpApproverRef =>
  match(identity)
    .returnType<HttpApproverRef>()
    .with({ kind: "user" }, ({ sub, entra }) => ({ kind: "realm-user", realmSub: sub, entra }))
    .with({ kind: "team" }, ({ team }) => ({ kind: "team", team }))
    .with({ kind: "admin" }, () => ({ kind: "admin" }))
    .exhaustive();

/**
 * The config map from a Teams user's AAD object id to the teams they approve
 * for (FR-041): the card path's analogue of the realm JWT's `teams` claim,
 * since a card click carries only the clicker's `aadObjectId`.
 */
export type ApproverTeamMap = Readonly<Record<string, readonly string[]>>;

/** The approver-team map, parsed once by `parseApproverTeams`. */
export type ApproverTeams = ReadonlyMap<EntraObjectId, readonly Team[]>;

export type RejectedApproverKey =
  | { readonly kind: "not-an-entra-object-id"; readonly key: string }
  | { readonly kind: "duplicate-object-id"; readonly key: string; readonly objectId: EntraObjectId; readonly keptKey: string };

/**
 * Each own key is in exactly one of the two, so a mistyped key reaches the
 * composition root as data instead of becoming an approver who silently can
 * never approve.
 */
export type ParsedApproverTeams = {
  readonly approvers: ApproverTeams;
  readonly rejected: readonly RejectedApproverKey[];
};

/** Own keys only, each an Entra object id; of two keys for the same object id the first is kept. */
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

export const describeRejectedApproverKey = (rejected: RejectedApproverKey): string =>
  match(rejected)
    .with({ kind: "not-an-entra-object-id" }, ({ key }) =>
      `HITL_APPROVER_TEAMS key '${key}' is not an Entra object id (a GUID): it names no approver, so no click can match it`)
    .with({ kind: "duplicate-object-id" }, ({ key, objectId, keptKey }) =>
      `HITL_APPROVER_TEAMS key '${key}' names object id ${objectId} already mapped by key '${keptKey}': its teams are ignored`)
    .exhaustive();

/**
 * The `TeamsApprover` a card click authorizes as, at parity with the HTTP path:
 * `canAccessDag` delegates to its `canRunDag` exactly as for a realm user
 * (FR-041). No realm subject or tenant is fabricated. A person with no team is
 * no approver.
 */
export const teamsApproverFor = (aadObjectId: EntraObjectId, teams: readonly Team[]): TeamsApprover | undefined =>
  teams.length === 0 ? undefined : { kind: "teams-approver", aadObjectId, canRunDag: (dagTeam: Team) => teams.includes(dagTeam) };

/** Fail closed (SC-006): an unmapped `aadObjectId` is `undefined`, and the caller refuses the click. */
export const teamsApproverIn = (
  approvers: ApproverTeams,
  aadObjectId: EntraObjectId,
): TeamsApprover | undefined => teamsApproverFor(aadObjectId, approvers.get(aadObjectId) ?? []);

/** Approvers from the configured list, which always answers. */
export const listedApprovers = (approvers: ApproverTeams): FindTeamsApprover =>
  async (aadObjectId) => ok(teamsApproverIn(approvers, aadObjectId));

/** Who pressed a Telegram button (ADR-0138). Fail closed: whoever the list does not hold is unlisted, and refused at every run. */
export const telegramPresserIn = (approvers: TelegramApprovers, telegramUserId: TelegramUserId): TelegramPresser => {
  const teams = approvers.get(telegramUserId);
  return teams === undefined
    ? { kind: "unlisted", telegramUserId }
    : { kind: "telegram-approver", telegramUserId, canRunDag: (dagTeam: Team) => teams.includes(dagTeam) };
};

/** For the operator's log: what to mend before anyone can approve. */
export const describeApproverUnchecked = (unchecked: ApproverUnchecked): string =>
  match(unchecked)
    .with({ kind: "bot-token-unavailable" }, ({ reason }) => reason)
    .with({ kind: "directory-timeout" }, () => "Microsoft Graph did not answer in time")
    .with({ kind: "directory-unreachable" }, ({ cause }) => `Microsoft Graph could not be reached (${cause})`)
    .with({ kind: "directory-refused", status: 403 }, ({ code }) =>
      `Microsoft Graph refused the bot's app: HTTP 403${code === undefined ? "" : ` (${code})`} — it needs the application permissions GroupMember.Read.All and User.ReadBasic.All with admin consent, which can take an hour to apply`)
    .with({ kind: "directory-refused" }, ({ status, code }) => `Microsoft Graph refused: HTTP ${status}${code === undefined ? "" : ` (${code})`}`)
    .with({ kind: "directory-unreadable" }, () => "Microsoft Graph's answer could not be read")
    .exhaustive();
