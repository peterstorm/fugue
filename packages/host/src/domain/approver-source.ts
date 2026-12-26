/** Where the approvers of Teams clicks come from (ADR-0128): Entra groups or the configured list, never both. */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { ApproverGroups } from "./approver-groups.js";
import { parseTenantTokenUrl } from "./tenant-token-url.js";
import type { TenantTokenUrl } from "./tenant-token-url.js";

export type ApproverSource =
  /** Read as the bot's app, which signs in at `tokenUrl`. */
  | { readonly kind: "groups"; readonly groups: ApproverGroups; readonly tokenUrl: TenantTokenUrl }
  /** Object id → teams, as configured; empty when neither setting is made. */
  | { readonly kind: "list"; readonly teams: Readonly<Record<string, readonly string[]>> };

export type ApproverSettings = Readonly<{
  HITL_APPROVER_GROUPS?: ApproverGroups | undefined;
  HITL_APPROVER_TEAMS: Readonly<Record<string, readonly string[]>>;
  BOT_TOKEN_URL?: string | undefined;
}>;

type ApproverIssue = { readonly field: "HITL_APPROVER_GROUPS" | "BOT_TOKEN_URL"; readonly message: string };

const BESIDE_THE_LIST: ApproverIssue = {
  field: "HITL_APPROVER_GROUPS",
  message: "Must not be set together with HITL_APPROVER_TEAMS: a person taken out of a group would keep the right the list gives",
};

const NO_TENANT_SIGN_IN: ApproverIssue = {
  field: "BOT_TOKEN_URL",
  message: "must be the tenant's own token endpoint (https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token) when HITL_APPROVER_GROUPS is set: the groups are read as the bot's app in that tenant",
};

export const approverSourceOf = (settings: ApproverSettings): Result<ApproverSource, readonly ApproverIssue[]> => {
  const { HITL_APPROVER_GROUPS: groups, HITL_APPROVER_TEAMS: teams, BOT_TOKEN_URL } = settings;
  if (groups === undefined) return ok({ kind: "list", teams });
  const tokenUrl = parseTenantTokenUrl(BOT_TOKEN_URL ?? "");
  const listed = Object.keys(teams).length > 0;
  return tokenUrl.ok && !listed
    ? ok({ kind: "groups", groups, tokenUrl: tokenUrl.value })
    : err([...(listed ? [BESIDE_THE_LIST] : []), ...(tokenUrl.ok ? [] : [NO_TENANT_SIGN_IN])]);
};
