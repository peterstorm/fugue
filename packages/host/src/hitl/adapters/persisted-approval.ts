/**
 * How a persisted approval reads (AD-9, FR-028): the Zod parsers both HITL
 * stores (run store, decision store) apply to approvals read back off the
 * wire, so the two cannot drift apart. Pure.
 */

import { z } from "zod";
import { tryNodeId, tryRunId } from "@fuguejs/framework";
import type { NodeId, Result, RunId } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { epochMsOf } from "../../domain/duration.js";
import { parseEntraObjectId, parseEntraPrincipal } from "../../domain/entra-guid.js";
import { parseRealmSubject } from "../../domain/jwt-validation.js";
import type { EpochMs } from "../../domain/primitives.js";
import { parseTelegramUserId } from "../../domain/telegram-id.js";
import { parseActedBy, parseTeamsActivityId, parseTelegramPressId } from "../types.js";
import type { ActedBy, ApprovalChannel, HttpApproverRef, TeamsActivityId, TeamsApproverRef, TelegramApproverRef, TelegramPressId } from "../types.js";

/** A persisted branded id, parsed through its smart constructor; never `as`-cast back in. */
export const brandedId = <T>(parse: (s: string) => Result<T, string>): z.ZodType<T> =>
  z.string().transform((value, context) => {
    const parsed = parse(value);
    if (parsed.ok) return parsed.value; // unread-failure: the issue must not echo stored data
    context.addIssue({ code: "custom", message: "value is not a valid branded id" });
    return z.NEVER;
  });

export const NodeIdSchema: z.ZodType<NodeId> = brandedId(tryNodeId);
export const RunIdSchema: z.ZodType<RunId> = brandedId(tryRunId);

/** Wire data parsed by its smart constructor; `what` names it when it is refused. */
export const parsedBy = <T>(parse: (raw: unknown) => Result<T, unknown>, what: string): z.ZodType<T> =>
  z.unknown().transform((raw, context) => {
    const parsed = parse(raw);
    if (parsed.ok) return parsed.value; // unread-failure: the issue must not echo stored data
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

const TelegramApproverSchema: z.ZodType<TelegramApproverRef> = z.strictObject({
  kind: z.literal("telegram-user"),
  telegramUserId: parsedBy(parseTelegramUserId, "Telegram user id"),
});

const TelegramPressIdSchema: z.ZodType<TelegramPressId> = parsedBy(parseTelegramPressId, "Telegram press id");

export const DecidedAtMsSchema: z.ZodType<EpochMs> = z.number().int().nonnegative().transform(epochMsOf);

const ActedBySchema: z.ZodType<ActedBy> = parsedBy(parseActedBy, "actedBy");

const approvalChannelShapes = {
  http: { channel: z.literal("http"), approver: HttpApproverSchema, actedBy: ActedBySchema.exactOptional() },
  teams: { channel: z.literal("teams"), approver: TeamsApproverSchema, teamsActivityId: TeamsActivityIdSchema },
  telegram: { channel: z.literal("telegram"), approver: TelegramApproverSchema, telegramPressId: TelegramPressIdSchema },
} as const satisfies Readonly<Record<ApprovalChannel["channel"], z.ZodRawShape>>;

/**
 * One strict object per `ApprovalChannel` variant, each with `fields` beside it,
 * so no persisted value pairs a channel with another's approver. The one place
 * that lists the channels.
 */
export const persistedPerChannel = <F extends z.ZodRawShape>(fields: F) =>
  z.discriminatedUnion("channel", [
    z.strictObject({ ...approvalChannelShapes.http, ...fields }),
    z.strictObject({ ...approvalChannelShapes.teams, ...fields }),
    z.strictObject({ ...approvalChannelShapes.telegram, ...fields }),
  ]);

/** Fails to compile while a channel is missing from the list above: a store would then refuse its own writes. */
type ListedChannel = z.output<ReturnType<typeof persistedPerChannel<Record<never, never>>>>["channel"];
const channelsListed: [Exclude<ApprovalChannel["channel"], ListedChannel>] extends [never] ? true : never = true;
void channelsListed;
