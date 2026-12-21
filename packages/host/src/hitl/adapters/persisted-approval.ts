/**
 * How a persisted approval reads (AD-9, FR-028): the Zod parsers both HITL
 * stores (run store, decision store) apply to approvals read back off the
 * wire, so the two cannot drift apart. Pure.
 */

import { z } from "zod";
import { tryNodeId } from "@fuguejs/framework";
import type { NodeId, Result } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { parseEntraObjectId, parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import type { EpochMs } from "../../domain/run-authority-contract.js";
import { parseTeamsActivityId } from "../types.js";
import type { HttpApproverRef, TeamsActivityId, TeamsApproverRef } from "../types.js";

/** A persisted branded id, parsed through its smart constructor; never `as`-cast back in. */
export const brandedId = <T>(parse: (s: string) => Result<T, string>): z.ZodType<T> =>
  z.string().transform((value, context) => {
    const parsed = parse(value);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: "custom", message: "value is not a valid branded id" });
    return z.NEVER;
  });

export const NodeIdSchema: z.ZodType<NodeId> = brandedId(tryNodeId);

const parsedBy = <T>(parse: (raw: unknown) => Result<T, unknown>, what: string): z.ZodType<T> =>
  z.unknown().transform((raw, context) => {
    const parsed = parse(raw);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: "custom", message: `${what} is invalid` });
    return z.NEVER;
  });

/** An HTTP approver: a realm user (realm subject and Entra principal), a team, or the admin; nothing else. */
const HttpApproverSchema: z.ZodType<HttpApproverRef> = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("realm-user"),
    realmSub: parsedBy(parseRealmSubject, "realm subject"),
    entra: parsedBy(parseEntraPrincipal, "Entra principal"),
  }),
  z.strictObject({ kind: z.literal("team"), team: z.string().transform(markTeam) }),
  z.strictObject({ kind: z.literal("admin") }),
]);

const TeamsApproverSchema: z.ZodType<TeamsApproverRef> = z.strictObject({
  kind: z.literal("teams-user"),
  aadObjectId: parsedBy(parseEntraObjectId, "Entra object id"),
});

const TeamsActivityIdSchema: z.ZodType<TeamsActivityId> = parsedBy(parseTeamsActivityId, "Teams activity id");

export const DecidedAtMsSchema: z.ZodType<EpochMs> = z.number().int().nonnegative().transform(epochMsOf);

/**
 * The fields of each `ApprovalChannel` variant, spread into a strict object so
 * no persisted value pairs a channel with another's approver.
 */
export const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: HttpApproverSchema },
  teams: { channel: z.literal("teams"), approver: TeamsApproverSchema, teamsActivityId: TeamsActivityIdSchema },
} as const;
