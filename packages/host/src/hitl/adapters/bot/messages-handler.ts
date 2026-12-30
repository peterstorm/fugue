/**
 * Inbound Bot Framework activity handler (ADR-0060): the endpoint Teams POSTs
 * to on an Approve/Reject click or when the bot is added to a channel.
 * Transport-agnostic: parsed activity + auth header in, `{ status, body }` out.
 *
 * Security: every activity is verified via `VerifyBotToken` first (fail closed),
 * and a captured `serviceUrl` is allowlisted (`isTrustedBotServiceUrl`) so the
 * connector never sends its bearer token to a forged host. Two distinct layers
 * (FR-041, US5, SC-006):
 *
 *  (a) Authorization (the action-prevention control): the clicker's
 *      `from.aadObjectId` is resolved to the teams they approve for (a
 *      configured list or Entra groups, ADR-0128), and the service's
 *      `recordApproval` authorizes it against the run's persisted `ownerTeam`
 *      with the same `canAccessDag` predicate as the HTTP approve path. A non-member's or unknown user's click is audited and writes no
 *      decision, even if a card reached the wrong channel. When the groups
 *      cannot be read, the click decides nothing and its clicker is asked to
 *      try again.
 *
 *  (b) Per-team channel routing (confidentiality, not an action gate): when
 *      the bot is added, `channelData.team.aadGroupId` is resolved through
 *      `teamChannels`, and the first of the team's channels holds its reviews
 *      until the bot is removed from it. An unmapped team stores only the
 *      default reference; review delivery fails closed until an
 *      owner-specific reference exists.
 *
 * Activity types: the bot added or removed → claim or release the team's
 * review channel (other membership changes are ignored); invoke
 * adaptiveCard/action with our verb → one approval attempt (FR-028) keyed by
 * the activity id, always answered 200 so Teams does not retry, and a decision
 * edits the card for the whole channel; anything else → 200 no-op.
 */

import { match } from "ts-pattern";
import type { HumanAction, NodeId, Result, RunId } from "@fuguejs/framework";
import { ok, err, safeErrorMessage, tryRunId, tryNodeId } from "@fuguejs/framework";
import type { ApprovalAnswer } from "../../run-service-contract.js";
import type { HitlRunService } from "../../service.js";
import { parseTeamsActivityId } from "../../types.js";
import type { ApprovalRequest, RunView, TeamsActivityId, TeamsClicker } from "../../types.js";
import { logWithoutThrowing } from "../../../diagnostic-logging.js";
import type { LogPort } from "../../../ports.js";
import { parseEntraObjectId } from "../../../domain/entra-guid.js";
import type { EntraObjectId } from "../../../domain/run-authority-contract.js";
import { describeApproverUnchecked } from "../../identity.js";
import type { ApproverUnchecked, FindTeamsApprover } from "../../ports.js";
import { parseTeamsMessageId } from "./ports.js";
import type {
  BotRemoval,
  ConversationReference,
  ConversationStorePort,
  PostedMessage,
  TeamsMessageId,
  VerifyBotToken,
} from "./ports.js";
import { REVIEW_VERB, buildDecidedCard } from "./card.js";
import type { ShownDecision } from "./card.js";
import type { ReviewCards } from "./review-cards.js";
import { isTrustedBotServiceUrl } from "./trusted-host.js";
import { isJsonObject } from "../../json-object.js";

interface BotMessagesDeps {
  readonly verify: VerifyBotToken;
  readonly hitl: Pick<HitlRunService, "recordApproval">;
  readonly conversations: ConversationStorePort;
  readonly cards: Pick<ReviewCards, "showDecision">;
  /** Who approves for which teams (FR-041). An unknown id fails closed (SC-006). */
  readonly findApprover: FindTeamsApprover;
  /** `HITL_TEAM_CHANNELS` (FR-041): `aadGroupId → fugue team`. Own-property lookup only. */
  readonly teamChannels: Readonly<Record<string, string>>;
  readonly logger?: LogPort;
}

export interface BotResponse {
  readonly status: number;
  readonly body?: unknown;
}

// Total readers over the untrusted activity: a missing or wrongly-typed field is absent, never a throw.
const obj = (v: unknown): Readonly<Record<string, unknown>> => (isJsonObject(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const idsOf = (members: unknown): readonly string[] =>
  Array.isArray(members) ? members.flatMap((member: unknown) => str(obj(member).id) ?? []) : [];

/**
 * The inbound activity, parsed once at the entry point. A plain parse rather
 * than a Result: each branch rejects an activity missing what it needs with
 * its own diagnostic. The card's `runId`/`nodeId` are parsed by their smart
 * constructors at the point of use.
 */
interface ParsedActivity {
  /** A redelivered click carries the same id. */
  readonly activityId: TeamsActivityId | undefined;
  /** The message a clicked card is in. */
  readonly messageId: TeamsMessageId | undefined;
  readonly type: string | undefined;
  readonly name: string | undefined;
  /** What an `installationUpdate` did. */
  readonly action: string | undefined;
  readonly membersAdded: readonly string[];
  readonly membersRemoved: readonly string[];
  readonly serviceUrl: string | undefined;
  readonly channelId: string | undefined;
  readonly conversationId: string | undefined;
  readonly recipientId: string | undefined;
  readonly aadGroupId: string | undefined;
  readonly fromAadObjectId: ClickerObjectId;
  readonly fromName: string | undefined;
  /** `value.action.data`, POSTed back by the client. */
  readonly cardData: Readonly<Record<string, unknown>>;
}

/**
 * Absent and malformed both name no approver and are refused alike, but are
 * kept apart so an operator can tell a client that sent a malformed id from
 * one that sent none.
 */
type ClickerObjectId =
  | { readonly kind: "present"; readonly aadObjectId: EntraObjectId }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" };

const parseClickerObjectId = (raw: unknown): ClickerObjectId => {
  if (raw === undefined) return { kind: "absent" };
  const parsed = parseEntraObjectId(raw);
  // unread-failure: the malformed kind says it, and the id must not be logged
  return parsed.ok ? { kind: "present", aadObjectId: parsed.value } : { kind: "malformed" };
};

const parseActivity = (raw: unknown): ParsedActivity => {
  const activity = obj(raw);
  const activityId = parseTeamsActivityId(activity.id);
  const messageId = parseTeamsMessageId(activity.replyToId);
  return {
    // unread-failure: a click without a usable id is refused and logged
    activityId: activityId.ok ? activityId.value : undefined,
    // unread-failure: the card is then found by its gate
    messageId: messageId.ok ? messageId.value : undefined,
    type: str(activity.type),
    name: str(activity.name),
    action: str(activity.action),
    membersAdded: idsOf(activity.membersAdded),
    membersRemoved: idsOf(activity.membersRemoved),
    serviceUrl: str(activity.serviceUrl),
    channelId: str(activity.channelId),
    conversationId: str(obj(activity.conversation).id),
    recipientId: str(obj(activity.recipient).id),
    aadGroupId: str(obj(obj(activity.channelData).team).aadGroupId),
    fromAadObjectId: parseClickerObjectId(obj(activity.from).aadObjectId),
    fromName: str(obj(activity.from).name),
    cardData: obj(obj(obj(activity.value).action).data),
  };
};

const cardInvokeResponse = (card: unknown): BotResponse => ({
  status: 200,
  body: { statusCode: 200, type: "application/vnd.microsoft.card.adaptive", value: card },
});

const messageInvokeResponse = (text: string): BotResponse => ({
  status: 200,
  body: { statusCode: 200, type: "application/vnd.microsoft.activity.message", value: text },
});

/** No `actor`: the human-review hook sets it from the decision's approver (`approverDisplayOf`). */
const toAction = (decision: string, reason: string | undefined): HumanAction | null =>
  match(decision)
    .with("approve", (): HumanAction => ({ kind: "approve" }))
    .with("reject", (): HumanAction => ({ kind: "reject", reason: reason && reason.trim() !== "" ? reason : "(no reason provided)" }))
    .otherwise(() => null);

const captureReference = (activity: ParsedActivity): ConversationReference | null => {
  const { serviceUrl, conversationId, channelId, recipientId } = activity;
  // Both are required to post proactively later.
  if (serviceUrl === undefined || conversationId === undefined) return null;
  return {
    serviceUrl,
    conversationId,
    ...(channelId !== undefined ? { channelId } : {}),
    ...(recipientId !== undefined ? { botId: recipientId } : {}),
  };
};

export const handleBotActivity = async (
  deps: BotMessagesDeps,
  input: { authHeader: string | undefined; activity: unknown },
): Promise<BotResponse> => {
  const verified = await deps.verify(input.authHeader);
  if (!verified.ok) {
    deps.logger?.warn?.("hitl/bot: inbound token rejected", { reason: verified.error.reason });
    return { status: verified.error.kind === "unavailable" ? 503 : 401 };
  }

  const activity = parseActivity(input.activity);
  const membership = botMembershipOf(activity);
  if (membership.kind === "added") return handleBotAdded(deps, activity);
  if (membership.kind === "removed") return handleBotRemoved(deps, activity, membership.from);

  const click = parseReviewClick(activity);
  if (!click.ok) return refuseClick(deps, click.error);
  return attemptReviewClick(deps, click.value);
};

type BotMembership =
  | { readonly kind: "added" }
  | { readonly kind: "removed"; readonly from: BotRemoval }
  | { readonly kind: "unchanged" };

/**
 * What an activity says about the bot's own membership. Teams reports people
 * joining and channels changing in the same `conversationUpdate`, and an app
 * taken out of a whole team only as an `installationUpdate` (seen live,
 * 2026-12-25).
 */
const botMembershipOf = ({ type, action, recipientId, conversationId, membersAdded, membersRemoved }: ParsedActivity): BotMembership => {
  if (type === "installationUpdate" && action === "remove") return { kind: "removed", from: { kind: "team" } };
  if (type !== "conversationUpdate" || recipientId === undefined) return { kind: "unchanged" };
  if (membersAdded.includes(recipientId)) return { kind: "added" };
  return membersRemoved.includes(recipientId) && conversationId !== undefined
    ? { kind: "removed", from: { kind: "channel", conversationId } }
    : { kind: "unchanged" };
};

/** Own-property lookup only: an inherited key (`constructor`, …) must never resolve a team. */
const mappedTeamOf = (deps: BotMessagesDeps, aadGroupId: string | undefined): string | undefined =>
  aadGroupId !== undefined && Object.hasOwn(deps.teamChannels, aadGroupId) ? deps.teamChannels[aadGroupId] : undefined;

const handleBotRemoved = async (
  deps: BotMessagesDeps,
  { aadGroupId, conversationId }: ParsedActivity,
  from: BotRemoval,
): Promise<BotResponse> => {
  if (aadGroupId === undefined) {
    deps.logger?.warn?.("hitl/bot: the bot was removed, but the activity names no team — no review channel given up", { conversationId });
    return { status: 200 };
  }
  const team = mappedTeamOf(deps, aadGroupId);
  if (team === undefined) return { status: 200 };
  const released = await deps.conversations.releaseTeamReference(team, from);
  if (!released.ok) {
    deps.logger?.error?.("hitl/bot: failed to release the team's review channel", { team, error: released.error.kind });
    return { status: 503 };
  }
  if (released.value) {
    deps.logger?.warn?.("hitl/bot: the bot was removed from the team's review channel — its reviews cannot be delivered until the bot is added again", { team });
  }
  return { status: 200 };
};

const handleBotAdded = async (deps: BotMessagesDeps, activity: ParsedActivity): Promise<BotResponse> => {
  const ref = captureReference(activity);
  if (ref === null) {
    // Logged so a later "no conversation reference for owning team" has a
    // trail back; 200 because Bot Framework must not retry an unusable activity.
    deps.logger?.warn?.("hitl/bot: the bot was added with no usable conversation reference — nothing persisted", {
      conversationId: activity.conversationId,
    });
    return { status: 200 };
  }
  if (!isTrustedBotServiceUrl(ref.serviceUrl)) {
    // Persisting it would later send an app-only bearer token there (SSRF / credential leak).
    deps.logger?.warn?.("hitl/bot: refusing untrusted serviceUrl on conversationUpdate", { serviceUrl: ref.serviceUrl });
    return { status: 200 };
  }
  return persistConversationReference(deps, activity.aadGroupId, ref);
};

/**
 * Claim the mapped team's review channel (FR-041), then store the default.
 * Review delivery never falls back to the default: an unmapped owner fails closed.
 */
const persistConversationReference = async (
  deps: BotMessagesDeps,
  aadGroupId: string | undefined,
  ref: ConversationReference,
): Promise<BotResponse> => {
  const mappedTeam = mappedTeamOf(deps, aadGroupId);
  if (mappedTeam !== undefined) {
    const claim = await deps.conversations.claimTeamReference(mappedTeam, ref);
    if (!claim.ok) {
      deps.logger?.error?.("hitl/bot: failed to persist team conversation reference", { team: mappedTeam, error: claim.error.kind });
      return { status: 503 };
    }
    if (claim.value === "held-elsewhere") {
      deps.logger?.warn?.("hitl/bot: the bot was added to another channel of the team — reviews stay in the first; remove the bot there to move them", {
        team: mappedTeam,
      });
    } else {
      deps.logger?.info?.("hitl/bot: captured per-team conversation reference", { team: mappedTeam });
    }
  } else {
    deps.logger?.info?.("hitl/bot: conversationUpdate with no mapped team — default reference only", { aadGroupId });
  }
  const saved = await deps.conversations.saveDefaultReference(ref);
  if (!saved.ok) {
    deps.logger?.error?.("hitl/bot: failed to persist conversation reference", { error: saved.error.kind });
    return { status: 503 };
  }
  deps.logger?.info?.("hitl/bot: captured default conversation reference for proactive reviews");
  return { status: 200 };
};

interface ReviewClick {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly teamsActivityId: TeamsActivityId;
  /** The message its card is in; absent when the click does not say. */
  readonly message: PostedMessage | undefined;
  readonly clickerId: ClickerObjectId;
  /** Who the resolved card says decided: the clicker's display name, else their object id. */
  readonly displayName: string;
  readonly action: HumanAction;
}

/** Carries exactly the ids that parsed before the click was refused. */
type MalformedClick =
  | { readonly kind: "malformed"; readonly reason: "missing-run-or-node-id" | "invalid-run-id" }
  | { readonly kind: "malformed"; readonly reason: "invalid-node-id"; readonly runId: RunId }
  | { readonly kind: "malformed"; readonly reason: "missing-activity-id"; readonly runId: RunId; readonly nodeId: NodeId };

type ClickRejection =
  | { readonly kind: "not-a-review-click" }
  | MalformedClick
  | { readonly kind: "unknown-decision"; readonly decision: string; readonly runId: RunId; readonly nodeId: NodeId };

const clickedMessageOf = ({ serviceUrl, conversationId, messageId }: ParsedActivity): PostedMessage | undefined =>
  serviceUrl === undefined || conversationId === undefined || messageId === undefined
    ? undefined
    : { serviceUrl, conversationId, messageId };

const parseReviewClick = (activity: ParsedActivity): Result<ReviewClick, ClickRejection> => {
  const isCardAction = activity.type === "invoke" && activity.name === "adaptiveCard/action";
  if (!isCardAction) return err({ kind: "not-a-review-click" });

  const data = activity.cardData;
  if (data.verb !== REVIEW_VERB) return err({ kind: "not-a-review-click" }); // not ours

  const runIdRaw = str(data.runId);
  const nodeIdRaw = str(data.nodeId);
  const decision = str(data.decision) ?? "";
  if (runIdRaw === undefined || nodeIdRaw === undefined) return err({ kind: "malformed", reason: "missing-run-or-node-id" });
  // The card `data` is client-supplied: both ids go through their smart constructors.
  const runIdParsed = tryRunId(runIdRaw);
  if (!runIdParsed.ok) return err({ kind: "malformed", reason: "invalid-run-id" });
  const runId = runIdParsed.value;
  const nodeIdParsed = tryNodeId(nodeIdRaw);
  if (!nodeIdParsed.ok) return err({ kind: "malformed", reason: "invalid-node-id", runId });
  const nodeId = nodeIdParsed.value;
  // The activity id makes a redelivery the same click (FR-028); without one it is no attempt.
  const teamsActivityId = activity.activityId;
  if (teamsActivityId === undefined) return err({ kind: "malformed", reason: "missing-activity-id", runId, nodeId });
  const clickerId = activity.fromAadObjectId;
  const displayName = activity.fromName ?? (clickerId.kind === "present" ? clickerId.aadObjectId : "teams-user");
  const action = toAction(decision, str(data.reason));
  if (action === null) return err({ kind: "unknown-decision", decision, runId, nodeId });
  return ok({ runId, nodeId, teamsActivityId, message: clickedMessageOf(activity), clickerId, displayName, action });
};

/** A refused click is logged with why and the ids that parsed; its clicker sees only the reply. */
const refuseClick = (deps: BotMessagesDeps, rejection: ClickRejection): BotResponse =>
  match(rejection)
    .returnType<BotResponse>()
    .with({ kind: "not-a-review-click" }, () => ({ status: 200 }))
    .with({ kind: "malformed" }, ({ kind: _kind, ...refused }) => {
      deps.logger?.warn?.("hitl/bot: malformed review action refused", refused);
      return messageInvokeResponse("Malformed review action.");
    })
    .with({ kind: "unknown-decision" }, ({ decision, runId, nodeId }) => {
      deps.logger?.warn?.("hitl/bot: review action with an unknown decision refused", { runId, nodeId, decision });
      return messageInvokeResponse(`Unknown decision '${decision}'.`);
    })
    .exhaustive();

const NOT_AUTHORIZED = "You are not authorized to act on this review.";

/**
 * The clicker the service authorizes (FR-041, US5, SC-006). A Bot Framework
 * token proves only that the request came from Bot Framework, not that this
 * clicker may act on this run's team.
 */
const clickerOf = async (findApprover: FindTeamsApprover, clickerId: ClickerObjectId): Promise<Result<TeamsClicker, ApproverUnchecked>> => {
  if (clickerId.kind !== "present") return ok({ kind: "unknown" });
  const { aadObjectId } = clickerId;
  const found = await findApprover(aadObjectId);
  return found.ok ? ok(found.value ?? { kind: "unmapped", aadObjectId }) : found;
};

/** Says nothing of the run: nobody has established that the clicker may know of it. */
const answerUnchecked = (deps: BotMessagesDeps, { runId }: ReviewClick, unchecked: ApproverUnchecked): BotResponse => {
  deps.logger?.error?.("hitl/bot: decision not taken — whether the clicker may approve could not be checked", {
    runId,
    error: describeApproverUnchecked(unchecked),
  });
  return messageInvokeResponse("Whether you may act on this review could not be checked, so nothing was recorded. Please try again in a moment, and tell whoever runs this service if it keeps happening.");
};

/** Why a clicker was refused, as its warning names it; never the id itself. */
type RefusalCause = "mapped-approver-not-admitted" | "object-id-unmapped" | "object-id-absent" | "object-id-malformed";

const refusalCauseOf = (clickerId: ClickerObjectId, clicker: TeamsClicker): RefusalCause =>
  match(clickerId)
    .returnType<RefusalCause>()
    .with({ kind: "absent" }, () => "object-id-absent")
    .with({ kind: "malformed" }, () => "object-id-malformed")
    .with({ kind: "present" }, () => (clicker.kind === "unmapped" ? "object-id-unmapped" : "mapped-approver-not-admitted"))
    .exhaustive();

const requestOf = (clicker: TeamsClicker, click: ReviewClick): ApprovalRequest => ({
  channel: "teams",
  clicker,
  teamsActivityId: click.teamsActivityId,
  gate: { kind: "named", nodeId: click.nodeId },
  action: click.action,
});

/**
 * The pending marker, not the status, decided the click; the status only words
 * the reply. Always a message: a card in the answer would replace, for this
 * clicker, the one that says who decided. `queued`/`running` are transient: the
 * notify fires from inside the slice before its gate is folded back into the
 * store, so the reviewer is asked to retry.
 */
const notPendingReply = ({ nodeId }: ReviewClick, view: RunView): BotResponse => {
  const { status } = view.record;
  if (status.kind === "queued" || status.kind === "running") {
    return messageInvokeResponse("This review is still being prepared; please try again in a moment.");
  }
  if (status.kind === "suspended") {
    // A run re-parked at a later gate makes this card stale. At the same gate either another decision won,
    // or the host is closing the review undecided (ADR-0137): the reply is true of both.
    return messageInvokeResponse(
      status.nodeId === nodeId
        ? "This review is no longer open."
        : "This review has moved on to a later step; use the current review card.",
    );
  }
  if (status.kind === "failed" && status.error.kind === "review-expired") {
    return messageInvokeResponse("Nobody decided this review in time, so the run has ended.");
  }
  return messageInvokeResponse(`This review is already ${status.kind}.`);
};

/** The decision this click made, as its card states it. */
const decisionShownBy = ({ runId, nodeId, action, displayName }: ReviewClick): ShownDecision => ({ runId, nodeId, action, by: displayName });

/**
 * Always 200. A redelivery answers the same resolved card. A refused click and
 * a click on an unknown run get the same generic refusal, so neither membership
 * nor run existence leaks.
 */
const replyOf = (click: ReviewClick, answer: ApprovalAnswer): BotResponse =>
  match(answer)
    .returnType<BotResponse>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, () => cardInvokeResponse(buildDecidedCard(decisionShownBy(click))))
    .with({ outcome: "not-pending" }, ({ view }) => notPendingReply(click, view))
    .with({ outcome: "unauthorized" }, { outcome: "run-unknown" }, () => messageInvokeResponse(NOT_AUTHORIZED))
    .exhaustive();

/** The only place an unauthorized clicker and an unknown run are told apart; never logs the object id. */
const warnRefused = (deps: BotMessagesDeps, click: ReviewClick, clicker: TeamsClicker, answer: ApprovalAnswer): void =>
  match(answer)
    .returnType<void>()
    .with({ outcome: "unauthorized" }, () => {
      deps.logger?.warn?.("hitl/bot: decision refused — approver not authorized for the run's team", {
        runId: click.runId,
        cause: refusalCauseOf(click.clickerId, clicker),
      });
    })
    .with({ outcome: "run-unknown" }, () => {
      deps.logger?.warn?.("hitl/bot: decision refused — the run is unknown", { runId: click.runId, cause: "run-unknown" });
    })
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, { outcome: "not-pending" }, () => undefined)
    .exhaustive();

/** Whether the click's gate now stands decided as this click says. */
const decidedByClick = ({ outcome }: ApprovalAnswer): boolean =>
  match(outcome)
    .with("accepted", "duplicate", () => true)
    .with("not-pending", "unauthorized", "run-unknown", () => false)
    .exhaustive();

/** Never rejects: nothing awaits it. */
const showClick = async ({ cards, logger }: BotMessagesDeps, click: ReviewClick): Promise<void> => {
  try {
    await cards.showDecision(decisionShownBy(click), click.message);
  } catch (e) {
    logWithoutThrowing(logger, "warn", "hitl/bot: a click's decision could not be shown on its review cards", {
      runId: click.runId,
      nodeId: click.nodeId,
      error: safeErrorMessage(e),
    });
  }
};

const attemptReviewClick = async (deps: BotMessagesDeps, click: ReviewClick): Promise<BotResponse> => {
  const found = await clickerOf(deps.findApprover, click.clickerId);
  if (!found.ok) return answerUnchecked(deps, click, found.error);
  const clicker = found.value;
  const recorded = await deps.hitl.recordApproval(click.runId, requestOf(clicker, click));
  if (!recorded.ok) {
    deps.logger?.error?.("hitl/bot: recordApproval failed", { runId: click.runId, error: recorded.error.kind });
    return messageInvokeResponse("Failed to record the decision; please retry.");
  }
  warnRefused(deps, click, clicker, recorded.value);
  // The answer changes the card for its clicker alone; this changes it for everyone, again on a redelivery.
  // Not awaited: the decision stands, and Teams reports an error to a clicker it answers late.
  if (decidedByClick(recorded.value)) void showClick(deps, click);
  return replyOf(click, recorded.value);
};
