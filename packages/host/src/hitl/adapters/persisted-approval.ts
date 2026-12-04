/**
 * How a persisted approval reads (AD-9, FR-028): the parsers every approval
 * value the HITL stores read back off the wire goes through. Pure: Zod schemas
 * over the domain parsers, no I/O.
 *
 *   brandedId             — a branded id through its smart constructor.
 *   NodeIdSchema          — a persisted gate (node) id.
 *   DecidedAtMsSchema     — a decision time.
 *   approvalChannelShapes — each `ApprovalChannel` variant's fields: its
 *                           approver (and, on Teams, its activity id).
 *
 * Two adapters read approvals: the run store (the run's approvals in its
 * checkpoint envelope, `run-store.ts`) and the decision store (a gate's one
 * stored decision, `decision-store.ts`). Both import these, so the two cannot
 * drift apart on what a persisted approver, channel or decision time is.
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

/**
 * THE one branded-id Zod transform for persisted HITL records: parse through
 * the smart constructor, reject anything it refuses. Both stores persist
 * branded ids on the resume path and apply this one gate, so neither can drift
 * into `as`-casting a corrupt id back in.
 */
export const brandedId = <T>(parse: (s: string) => Result<T, string>): z.ZodType<T> =>
  z.string().transform((value, context) => {
    const parsed = parse(value);
    if (parsed.ok) return parsed.value;
    context.addIssue({ code: "custom", message: "value is not a valid branded id" });
    return z.NEVER;
  });

/** A persisted gate (node) id: the run store's statuses and approvals and the decision store's reroute target. */
export const NodeIdSchema: z.ZodType<NodeId> = brandedId(tryNodeId);

/** A Zod transform through a domain parser: the parsed value, or an issue naming `what`. */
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

/** A Teams approver: the clicker's Entra object id, parsed. */
const TeamsApproverSchema: z.ZodType<TeamsApproverRef> = z.strictObject({
  kind: z.literal("teams-user"),
  aadObjectId: parsedBy(parseEntraObjectId, "Entra object id"),
});

const TeamsActivityIdSchema: z.ZodType<TeamsActivityId> = parsedBy(parseTeamsActivityId, "Teams activity id");

/** A decision time: a non-negative integer epoch millisecond. */
export const DecidedAtMsSchema: z.ZodType<EpochMs> = z.number().int().nonnegative().transform(epochMsOf);

/**
 * The fields of each `ApprovalChannel` variant: the HTTP approvers only on
 * `http`, a Teams user only on `teams` with its activity id. Spread into a
 * strict object, so no persisted value pairs a channel with another's approver
 * or carries an activity id it should not.
 */
export const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: HttpApproverSchema },
  teams: { channel: z.literal("teams"), approver: TeamsApproverSchema, teamsActivityId: TeamsActivityIdSchema },
} as const;
