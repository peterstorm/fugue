/**
 * Inbound Bot Framework activity handler (ADR-0060) — the endpoint Teams POSTs
 * to when a reviewer clicks Approve/Reject, or when the bot is added to a
 * channel. Transport-agnostic: it takes the parsed activity + auth header and
 * returns `{ status, body }`, so it is fully unit-testable without Hono and with
 * a fake token verifier.
 *
 * Security: EVERY activity is verified via `VerifyBotToken` first (fail closed),
 * and the captured `serviceUrl` is allowlisted (`isTrustedBotServiceUrl`) so the
 * connector never sends its bearer token to a forged host.
 *
 * SECURITY — two distinct layers (FR-041, US5, SC-006):
 *
 *  (a) AUTHORIZATION gate (the action-prevention control): the in-Teams button
 *      path authorizes the clicking user against the run's immutable owning team
 *      AT PARITY with the HTTP approve path (`http/handlers/runs.ts#createApproveRunHandler`). The card
 *      click carries the clicker's `from.aadObjectId`, parsed as an Entra object
 *      id (`parseEntraObjectId`); `teamsApproverIn` (`hitl/identity.ts`)
 *      resolves it through the approver-team map parsed once at boot
 *      to a `TeamsApprover` (an id the map does not hold stays `unmapped`,
 *      a click without one names no approver), and the service's
 *      `recordApproval` authorizes it with `authorizeApproval` (the SAME
 *      `canAccessDag` predicate the HTTP path uses) against the `ownerTeam`
 *      persisted at run acceptance. A non-member's (or unknown user's) click
 *      is an `unauthorized` attempt: audited, and NO decision is written (SC-006).
 *      THIS is what stops one team's members from acting on another team's
 *      runs — even if a card somehow reached the wrong channel.
 *
 *  (b) Per-team CHANNEL routing (a confidentiality measure, not an action gate):
 *      on `conversationUpdate` the activity's `channelData.team.aadGroupId` is
 *      resolved through `teamChannels` (`HITL_TEAM_CHANNELS`) to a fugue team and
 *      the conversation reference is stored PER TEAM (via
 *      `ConversationStorePort.saveTeamReference`), so the notifier delivers that
 *      team's review cards to that team's own channel. An unmapped team stores
 *      only the operational default reference; review delivery still fails
 *      closed until an owner-specific reference exists. Routing decides WHERE a
 *      card is delivered; it does NOT decide WHO may approve —
 *      that is the authz gate above.
 *
 * Behaviour by activity type:
 *   - conversationUpdate (bot added) → capture + persist the conversation
 *     reference (default, plus per-team when the team is mapped).
 *   - invoke adaptiveCard/action with our verb → one approval attempt
 *     (FR-028): `recordApproval` the clicker and the button's action at the
 *     card's gate under the activity id (a redelivery is the same click), and
 *     answer by the attempt's outcome. Always 200: Teams must not retry a
 *     decided click.
 *   - anything else → 200 no-op.
 */

import { match } from "ts-pattern";
import type { HumanAction, NodeId, Result, RunId } from "@fuguejs/framework";
import { ok, err, tryRunId, tryNodeId } from "@fuguejs/framework";
import type { ApprovalAnswer, HitlRunService } from "../../service.js";
import { parseTeamsActivityId } from "../../types.js";
import type { ApprovalRequest, RunView, TeamsActivityId, TeamsClicker } from "../../types.js";
import type { LogPort } from "../../../ports.js";
import { parseEntraObjectId } from "../../../domain/entra-guid.js";
import type { EntraObjectId } from "../../../domain/run-authority-contract.js";
import { teamsApproverIn } from "../../identity.js";
import type { ApproverTeams } from "../../identity.js";
import type { ConversationStorePort, VerifyBotToken, ConversationReference } from "./ports.js";
import { REVIEW_VERB, buildResolvedCard } from "./card.js";
import { isTrustedBotServiceUrl } from "./trusted-host.js";
import { isJsonObject } from "../../json-object.js";

interface BotMessagesDeps {
  readonly verify: VerifyBotToken;
  readonly hitl: Pick<HitlRunService, "recordApproval">;
  readonly conversations: ConversationStorePort;
  /**
   * The approvers of the config-sourced `aadObjectId → teams` map (FR-041,
   * `HITL_APPROVER_TEAMS`), parsed once at the composition root
   * (`parseApproverTeams`), never per approval. The clicker's
   * `from.aadObjectId` is resolved through it to the approver identity the
   * service authorizes the decision with. An unknown id fails closed (SC-006).
   */
  readonly approverTeams: ApproverTeams;
  /**
   * Config-sourced `aadGroupId → fugue team` map (FR-041, `HITL_TEAM_CHANNELS`).
   * On `conversationUpdate` the inbound activity's `channelData.team.aadGroupId`
   * is resolved through it to the owning fugue team, and the conversation
   * reference is stored PER TEAM so that team's cards route to its own channel
   * (a confidentiality measure — not the action-prevention gate). An aadGroupId
   * ABSENT from this map is an unmapped team: only the default reference is
   * stored. Own-property lookup only (no prototype-pollution resolution).
   */
  readonly teamChannels: Readonly<Record<string, string>>;
  readonly logger?: LogPort;
}

export interface BotResponse {
  readonly status: number;
  readonly body?: unknown;
}

// ── safe nested readers (activity is `unknown` off the wire) ──────────────────
/** The field's JSON object, or none (`{}`): an array, `null` or a scalar is not one. */
const obj = (v: unknown): Readonly<Record<string, unknown>> => (isJsonObject(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * The inbound Bot Framework activity, parsed ONCE at the entry point.
 *
 * This is the highest-stakes untrusted input in the HITL surface, so this is the
 * one place that states what an activity is. The safe readers above
 * are total (a missing or wrongly-typed field becomes `undefined`, never a
 * throw), which is what lets this be a plain parse rather than a Result: an
 * activity that is missing what a branch needs is REJECTED by that branch's own
 * guard, with the diagnostic that branch can give.
 *
 * Deliberately NOT parsed here: `runId` / `nodeId` from the card payload. Those
 * go through their smart constructors (`tryRunId` / `tryNodeId`) at the point of
 * use, so a malformed id is a branded-type failure rather than a string that
 * merely looks present.
 */
interface ParsedActivity {
  /** The activity's own id, parsed: a redelivered click carries the same one. */
  readonly activityId: TeamsActivityId | undefined;
  readonly type: string | undefined;
  readonly name: string | undefined;
  readonly serviceUrl: string | undefined;
  readonly channelId: string | undefined;
  readonly conversationId: string | undefined;
  readonly recipientId: string | undefined;
  /** The Teams team `aadGroupId`, used to route cards to the owning team's channel. */
  readonly aadGroupId: string | undefined;
  /** The clicker's `from.aadObjectId`, parsed: present, absent, or malformed (each refused-for reason kept apart). */
  readonly fromAadObjectId: ClickerObjectId;
  readonly fromName: string | undefined;
  /** The adaptive-card action payload the client POSTs back (`value.action.data`). */
  readonly cardData: Readonly<Record<string, unknown>>;
}

/**
 * The clicker's object id as the click carried it: an Entra object id
 * (`parseEntraObjectId`), none at all, or a value that is not one. Absent and
 * malformed both name no approver and are refused alike, but an operator
 * tracing a refusal must be able to tell a client that sent a malformed id
 * from one that sent none.
 */
type ClickerObjectId =
  | { readonly kind: "present"; readonly aadObjectId: EntraObjectId }
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" };

const parseClickerObjectId = (raw: unknown): ClickerObjectId => {
  if (raw === undefined) return { kind: "absent" };
  const parsed = parseEntraObjectId(raw);
  return parsed.ok ? { kind: "present", aadObjectId: parsed.value } : { kind: "malformed" };
};

const parseActivity = (raw: unknown): ParsedActivity => {
  const activity = obj(raw);
  const activityId = parseTeamsActivityId(activity.id);
  return {
    activityId: activityId.ok ? activityId.value : undefined,
    type: str(activity.type),
    name: str(activity.name),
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

/** A Teams adaptiveCard/action invoke response carrying a refreshed card. */
const cardInvokeResponse = (card: unknown): BotResponse => ({
  status: 200,
  body: { statusCode: 200, type: "application/vnd.microsoft.card.adaptive", value: card },
});

const messageInvokeResponse = (text: string): BotResponse => ({
  status: 200,
  body: { statusCode: 200, type: "application/vnd.microsoft.activity.message", value: text },
});

/**
 * Map the button payload to a HumanAction. Reject carries the card's reason
 * input. No `actor`: the decision names its approver, and the human-review
 * hook gives the action the run resumes with its actor from that approver
 * (`approverDisplayOf`).
 */
const toAction = (decision: string, reason: string | undefined): HumanAction | null =>
  match(decision)
    .with("approve", (): HumanAction => ({ kind: "approve" }))
    .with("reject", (): HumanAction => ({ kind: "reject", reason: reason && reason.trim() !== "" ? reason : "(no reason provided)" }))
    .otherwise(() => null);

const captureReference = (activity: ParsedActivity): ConversationReference | null => {
  const { serviceUrl, conversationId, channelId, recipientId } = activity;
  // Both are REQUIRED to post proactively later; without either there is nothing
  // usable to persist.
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
  // 1. Verify the caller is the Bot Framework service (fail closed).
  const verified = await deps.verify(input.authHeader);
  if (!verified.ok) {
    deps.logger?.warn?.("hitl/bot: inbound token rejected", { reason: verified.error.reason });
    return { status: verified.error.kind === "unavailable" ? 503 : 401 };
  }

  const activity = parseActivity(input.activity);

  // 2. Bot added to a channel → remember where to post reviews.
  if (activity.type === "conversationUpdate") return handleConversationUpdate(deps, activity);

  // 3. Card button click.
  const click = parseReviewClick(activity);
  if (!click.ok) return refuseClick(deps, click.error);

  // 4. One approval attempt at the card's gate, authorized and decided by the service.
  return attemptReviewClick(deps, click.value);
};

/** Step 2: capture the conversation reference a proactive review post needs. */
const handleConversationUpdate = async (deps: BotMessagesDeps, activity: ParsedActivity): Promise<BotResponse> => {
  const ref = captureReference(activity);
  if (ref === null) {
    // `captureReference` returned nothing: the activity is missing the fields
    // a proactive post needs (conversation id / serviceUrl). Every other branch
    // in this handler logs; without this line a malformed or truncated
    // conversationUpdate silently persists NO reference for the team, and the
    // eventual "notification-failed: no conversation reference for owning
    // team" has no trail back to the activity that caused it. 200 is still
    // correct — Bot Framework must not retry an unusable activity.
    deps.logger?.warn?.("hitl/bot: conversationUpdate carried no usable conversation reference — nothing persisted", {
      conversationId: activity.conversationId,
    });
    return { status: 200 };
  }
  if (!isTrustedBotServiceUrl(ref.serviceUrl)) {
    // Reject an untrusted serviceUrl: persisting it would later send an
    // app-only bearer token there (SSRF / credential leak).
    deps.logger?.warn?.("hitl/bot: refusing untrusted serviceUrl on conversationUpdate", { serviceUrl: ref.serviceUrl });
    return { status: 200 };
  }
  return persistConversationReference(deps, activity.aadGroupId, ref);
};

/** Store a trusted reference per mapped team, then as the default. */
const persistConversationReference = async (
  deps: BotMessagesDeps,
  aadGroupId: string | undefined,
  ref: ConversationReference,
): Promise<BotResponse> => {
  // Per-team routing (FR-041, confidentiality): if the activity carries a
  // Teams team `aadGroupId` that maps to a fugue team, ALSO store the
  // reference under that team so its cards route to its own channel. We
  // still store the default for back-compat and operational reference, but
  // review delivery never falls back to it: an unmapped owner fails closed.
  // Own-property lookup only — an inherited key (`constructor`, …) must
  // never resolve a team (mirrors identity.ts, fail-closed).
  const mappedTeam =
    aadGroupId !== undefined && Object.hasOwn(deps.teamChannels, aadGroupId)
      ? deps.teamChannels[aadGroupId]
      : undefined;
  if (mappedTeam !== undefined) {
    const savedTeam = await deps.conversations.saveTeamReference(mappedTeam, ref);
    if (!savedTeam.ok) {
      deps.logger?.error?.("hitl/bot: failed to persist team conversation reference", { team: mappedTeam, error: savedTeam.error.kind });
      return { status: 503 };
    }
    deps.logger?.info?.("hitl/bot: captured per-team conversation reference", { team: mappedTeam });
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

/** A review-card click of ours, its ids parsed and its button mapped to a decision. */
interface ReviewClick {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly teamsActivityId: TeamsActivityId;
  /** The clicker's object id as the click carried it; only a present one can name an approver. */
  readonly clickerId: ClickerObjectId;
  /** Who the resolved card says decided: the clicker's display name, else their object id. */
  readonly displayName: string;
  readonly action: HumanAction;
}

/**
 * Why a review-card click of ours makes no approval attempt, with exactly the
 * ids that parsed before it was refused: none before the run id parses, the
 * run once it does, the run and node once both do.
 */
type MalformedClick =
  | { readonly kind: "malformed"; readonly reason: "missing-run-or-node-id" | "invalid-run-id" }
  | { readonly kind: "malformed"; readonly reason: "invalid-node-id"; readonly runId: RunId }
  | { readonly kind: "malformed"; readonly reason: "missing-activity-id"; readonly runId: RunId; readonly nodeId: NodeId };

/**
 * An activity that ends at step 3: not a click on one of our cards, a click
 * whose payload or activity id is malformed, or a well-formed click on a
 * run's gate naming a decision the card never offers.
 */
type ClickRejection =
  | { readonly kind: "not-a-review-click" }
  | MalformedClick
  | { readonly kind: "unknown-decision"; readonly decision: string; readonly runId: RunId; readonly nodeId: NodeId };

/** Step 3: parse a card click, or why the activity ends here. */
const parseReviewClick = (activity: ParsedActivity): Result<ReviewClick, ClickRejection> => {
  const isCardAction = activity.type === "invoke" && activity.name === "adaptiveCard/action";
  if (!isCardAction) return err({ kind: "not-a-review-click" });

  const data = activity.cardData;
  if (data.verb !== REVIEW_VERB) return err({ kind: "not-a-review-click" }); // not ours

  const runIdRaw = str(data.runId);
  const nodeIdRaw = str(data.nodeId);
  const decision = str(data.decision) ?? "";
  if (runIdRaw === undefined || nodeIdRaw === undefined) return err({ kind: "malformed", reason: "missing-run-or-node-id" });
  // Parse BOTH off-the-wire ids through their smart constructors rather than
  // `as`-casting: the card `data` is POSTed back by a client and is not trusted
  // (parse-don't-validate at the boundary). Parsing nodeId too keeps the
  // staleness guard in `notPendingReply` a brand-correct NodeId-vs-NodeId comparison.
  const runIdParsed = tryRunId(runIdRaw);
  if (!runIdParsed.ok) return err({ kind: "malformed", reason: "invalid-run-id" });
  const runId = runIdParsed.value;
  const nodeIdParsed = tryNodeId(nodeIdRaw);
  if (!nodeIdParsed.ok) return err({ kind: "malformed", reason: "invalid-node-id", runId });
  const nodeId = nodeIdParsed.value;
  // The activity id is what makes a redelivery the same click (FR-028); an
  // invoke without one cannot be told apart from a new click, so it is not
  // an attempt at all.
  const teamsActivityId = activity.activityId;
  if (teamsActivityId === undefined) return err({ kind: "malformed", reason: "missing-activity-id", runId, nodeId });
  const clickerId = activity.fromAadObjectId;
  const displayName = activity.fromName ?? (clickerId.kind === "present" ? clickerId.aadObjectId : "teams-user");
  const action = toAction(decision, str(data.reason));
  if (action === null) return err({ kind: "unknown-decision", decision, runId, nodeId });
  return ok({ runId, nodeId, teamsActivityId, clickerId, displayName, action });
};

/**
 * The response to an activity that is no approval attempt. A refused click is
 * logged with why and the run and node that parsed, so an operator can trace
 * refused approvals from a client (e.g. invokes delivered without an activity
 * id, or a stale or tampered card naming a decision it never offers); its
 * clicker sees only the reply.
 */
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
 * The clicker as the bot verified them (FR-041, US5, SC-006): the approver
 * the approver-team map resolves their object id to, an object id it holds no
 * approver for, or no object id at all. The card `data` (runId/nodeId) is
 * client-supplied, and a Bot Framework token proves only that the request
 * came from Bot Framework, not that this clicker may act on this run's team:
 * the service authorizes the clicker against the run's owning team — PARITY
 * with the HTTP approve path (`http/handlers/runs.ts#createApproveRunHandler`)
 * — before anything is written or any run state is disclosed.
 */
const clickerOf = (approvers: ApproverTeams, clickerId: ClickerObjectId): TeamsClicker => {
  if (clickerId.kind !== "present") return { kind: "unknown" };
  const { aadObjectId } = clickerId;
  return teamsApproverIn(approvers, aadObjectId) ?? { kind: "unmapped", aadObjectId };
};

/**
 * Why a refused click's clicker was refused, as its warning names it: a
 * mapped approver the run's owning team does not admit, an object id the
 * approver-team map does not hold, or no usable object id (none, or a
 * malformed one). Never the id itself.
 */
type RefusalCause = "mapped-approver-not-admitted" | "object-id-unmapped" | "object-id-absent" | "object-id-malformed";

const refusalCauseOf = (clickerId: ClickerObjectId, clicker: TeamsClicker): RefusalCause =>
  match(clickerId)
    .returnType<RefusalCause>()
    .with({ kind: "absent" }, () => "object-id-absent")
    .with({ kind: "malformed" }, () => "object-id-malformed")
    .with({ kind: "present" }, () => (clicker.kind === "unmapped" ? "object-id-unmapped" : "mapped-approver-not-admitted"))
    .exhaustive();

/** The one approval request a click makes: its clicker, the card's gate and action, under its activity id. */
const requestOf = (clicker: TeamsClicker, click: ReviewClick): ApprovalRequest => ({
  channel: "teams",
  clicker,
  teamsActivityId: click.teamsActivityId,
  gate: { kind: "card", nodeId: click.nodeId },
  action: click.action,
});

/**
 * Why a click found no pending gate, as only an authorized clicker of a known
 * run is told. The pending marker, not the status, decided the click; the
 * status only words the reply. `queued`/`running` are TRANSIENT: the notify
 * that produced this card fires from inside the slice before its gate is
 * folded back into the store, so the card is kept and the reviewer asked to
 * retry, rather than replaced with a resolved card for a gate still open.
 */
const notPendingReply = (click: ReviewClick, view: RunView): BotResponse => {
  const { runId, nodeId } = click;
  const { status } = view.record;
  if (status.kind === "queued" || status.kind === "running") {
    return messageInvokeResponse("This review is still being prepared; please try again in a moment.");
  }
  if (status.kind === "suspended") {
    // The card embeds the gate it was issued for: a run re-parked at a later
    // gate makes this card stale (sequential gates A→B: a click on card A
    // never decides gate B); at the same gate, another decision won.
    const outcome = status.nodeId === nodeId
      ? "This review was already decided."
      : "This review has moved on to a later step; use the current review card.";
    return cardInvokeResponse(buildResolvedCard({ runId, nodeId, outcome }));
  }
  return cardInvokeResponse(buildResolvedCard({ runId, nodeId, outcome: `This review is already ${status.kind}.` }));
};

/**
 * The reply to a click by its attempt's outcome, always 200. An accepted
 * click and its redelivery (duplicate) answer the same resolved card, so a
 * retried delivery is answered idempotently. A refused click and a click on a
 * run the store does not hold get the same generic refusal, so neither
 * membership nor run existence leaks.
 */
const replyOf = (click: ReviewClick, answer: ApprovalAnswer): BotResponse =>
  match(answer)
    .returnType<BotResponse>()
    .with({ outcome: "accepted" }, { outcome: "duplicate" }, () => {
      const verdict = click.action.kind === "approve" ? "Approved" : "Rejected";
      const outcome = `${verdict} by ${click.displayName}.`;
      return cardInvokeResponse(buildResolvedCard({ runId: click.runId, nodeId: click.nodeId, outcome }));
    })
    .with({ outcome: "not-pending" }, ({ view }) => notPendingReply(click, view))
    .with({ outcome: "unauthorized" }, { outcome: "run-unknown" }, () => messageInvokeResponse(NOT_AUTHORIZED))
    .exhaustive();

/**
 * The operator's trail of a refused click: one warning naming the run and why
 * it was refused, never the clicker's object id. Its clicker sees only the
 * generic refusal (`replyOf`), so this line is the only place an unauthorized
 * clicker and a click on a run the store does not hold are told apart. A
 * click that decided or found no pending gate leaves no warning.
 */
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

/** Step 4: the click's one approval attempt, authorized, decided and audited by the service, answered by its outcome. */
const attemptReviewClick = async (deps: BotMessagesDeps, click: ReviewClick): Promise<BotResponse> => {
  const clicker = clickerOf(deps.approverTeams, click.clickerId);
  const recorded = await deps.hitl.recordApproval(click.runId, requestOf(clicker, click));
  if (!recorded.ok) {
    deps.logger?.error?.("hitl/bot: recordApproval failed", { runId: click.runId, error: recorded.error.kind });
    return messageInvokeResponse("Failed to record the decision; please retry.");
  }
  warnRefused(deps, click, clicker, recorded.value);
  return replyOf(click, recorded.value);
};
