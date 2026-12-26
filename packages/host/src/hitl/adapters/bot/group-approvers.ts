/**
 * Approvers by Entra group (ADR-0128): each click asks Microsoft Graph, as the
 * bot's own app, which of the approver groups the clicker is in, nested groups
 * included. No answer is kept: a person taken out of a group loses the right
 * once Graph's copies agree, seen to take about six seconds. Needs the
 * application permissions `GroupMember.Read.All` and `User.ReadBasic.All`.
 */

import { err, ok } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import { z } from "zod";
import { jsonOf } from "../../../adapters/json-text.js";
import { unansweredOf } from "../../../adapters/token-endpoint-call.js";
import { teamsOfGroups } from "../../../domain/approver-groups.js";
import type { ApproverSource } from "../../../domain/approver-source.js";
import { parseEntraGroupId } from "../../../domain/entra-guid.js";
import type { EntraGroupId, EntraObjectId } from "../../../domain/run-authority-contract.js";
import type { LogPort } from "../../../ports.js";
import { teamsApproverFor } from "../../identity.js";
import type { ApproverUnchecked, FindTeamsApprover } from "../../ports.js";
import { createBotTokenSource } from "./bot-token.js";
import type { BotSignIn } from "./bot-token.js";

const GRAPH_ORIGIN = "https://graph.microsoft.com";
/** Graph's limit for one `checkMemberGroups` call. */
const MAX_GROUPS_PER_CALL = 20;
/** For the sign-in and again for Graph: Teams gives a click's answer about ten seconds. */
const STEP_TIMEOUT_MS = 4_000;

const memberGroupsSchema = z.object({ value: z.array(z.string()) });
/** Graph's own error code, repeated only when it reads as one. */
const refusalSchema = z.object({ error: z.object({ code: z.string().regex(/^[A-Za-z0-9_.]{1,64}$/) }) });

/** Graph's code for a user the tenant does not hold: a deleted one, or one of another organisation. */
const NO_SUCH_USER = "Request_ResourceNotFound";

const callsOf = (groups: readonly EntraGroupId[]): readonly (readonly EntraGroupId[])[] =>
  Array.from({ length: Math.ceil(groups.length / MAX_GROUPS_PER_CALL) }, (_, i) => groups.slice(i * MAX_GROUPS_PER_CALL, (i + 1) * MAX_GROUPS_PER_CALL));

const refusalOf = (status: number, body: unknown): Result<readonly EntraGroupId[], ApproverUnchecked> => {
  const parsed = refusalSchema.safeParse(body);
  const code = parsed.success ? parsed.data.error.code : undefined;
  if (status === 404 && code === NO_SUCH_USER) return ok([]);
  return err({ kind: "directory-refused", status, ...(code === undefined ? {} : { code }) });
};

/** The runtime's own code for a failed connection (`ENOTFOUND`, `ECONNREFUSED`), which the error's name does not tell apart. */
const connectionFaultSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9_]{1,64}$/) });

/** No answer, told without the error's message, which may repeat the request. */
const unansweredFault = (thrown: unknown): ApproverUnchecked => {
  const why = unansweredOf(thrown);
  if (why.kind === "timeout") return { kind: "directory-timeout" };
  const fault = connectionFaultSchema.safeParse(thrown);
  return { kind: "directory-unreachable", cause: fault.success ? `${why.cause} ${fault.data.code}` : why.cause };
};

/** Which of `groupIds` the user is in. */
const askGraph = async (user: EntraObjectId, groupIds: readonly EntraGroupId[], token: string): Promise<Result<readonly EntraGroupId[], ApproverUnchecked>> => {
  let status: number;
  let text: string;
  try {
    const res = await fetch(`${GRAPH_ORIGIN}/v1.0/users/${user}/checkMemberGroups`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ groupIds }),
      // A redirect must not carry the token anywhere.
      redirect: "error",
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch (e) {
    return err(unansweredFault(e));
  }
  const body = jsonOf(text);
  if (status !== 200) return refusalOf(status, body);
  const answer = memberGroupsSchema.safeParse(body);
  if (!answer.success) return err({ kind: "directory-unreadable" });
  return ok(answer.data.value.flatMap((id) => {
    const group = parseEntraGroupId(id);
    return group.ok ? [group.value] : [];
  }));
};

/** The token itself may be at fault: one issued before an administrator's consent lacks the permission until it is replaced. */
const refusesToken = (unchecked: ApproverUnchecked): boolean =>
  unchecked.kind === "directory-refused" && (unchecked.status === 401 || unchecked.status === 403);

/** Approvers are the members of the groups; one unanswered call leaves the clicker unchecked, whatever the others said. */
export const createGroupApprovers = (
  { groups, tokenUrl }: Extract<ApproverSource, { readonly kind: "groups" }>,
  { appId, credential }: Pick<BotSignIn, "appId" | "credential">,
  logger?: LogPort,
): FindTeamsApprover => {
  const tokens = createBotTokenSource({ appId, credential, tokenUrl, scope: `${GRAPH_ORIGIN}/.default`, timeoutMs: STEP_TIMEOUT_MS }, logger);
  const calls = callsOf([...groups.keys()]);
  return async (user) => {
    const bearer = await tokens.read();
    if (!bearer.ok) return bearer;
    const answers = await Promise.all(calls.map((groupIds) => askGraph(user, groupIds, bearer.value)));
    const memberOf = new Set<EntraGroupId>();
    for (const answer of answers) {
      if (!answer.ok) {
        if (refusesToken(answer.error)) tokens.drop(bearer.value);
        return answer;
      }
      for (const group of answer.value) memberOf.add(group);
    }
    return ok(teamsApproverFor(user, teamsOfGroups(groups, memberOf)));
  };
};
