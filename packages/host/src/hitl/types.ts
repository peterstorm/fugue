/**
 * HITL run types (ADR-0060): a durable run parks at a `humanReview` gate with
 * no decision, freeing its worker; an approval re-enqueues it to resume from
 * the persisted checkpoint. Lifecycle status is LC-2's, in `run-status.ts`.
 */

import { ok, err } from "@fuguejs/framework";
import type { DagId, RunId, NodeId, NonEmptyString, Result, HumanAction } from "@fuguejs/framework";
import type { AuthIdentity, Team, TeamsApprover, TelegramApprover } from "../domain/auth.js";
import type {
  EntraObjectId,
  EntraPrincipal,
  ExecutesAs,
  RealmSubject,
  RecordedRun,
  RecordedRunFields,
} from "../domain/run-authority-contract.js";
import type { FailedRunAnswer } from "../domain/framework-error-http.js";
import type { DurationMs, EpochMs } from "../domain/primitives.js";
import type { TelegramUserId } from "../domain/telegram-id.js";
import type { NoticedReauthorizationStatus, ReauthorizationView } from "../domain/delegated-custody-contract.js";
import type { RunStatus } from "./run-status.js";

declare const runTimestampMsBrand: unique symbol;
export type RunTimestampMs = number & { readonly [runTimestampMsBrand]: "RunTimestampMs" };

export const tryRunTimestampMs = (value: unknown): Result<RunTimestampMs, string> =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? ok(value as RunTimestampMs)
    : err("expected a non-negative safe integer");

/**
 * The durable record of a run, as a run store read it. `authority` is decided
 * at run start (AD-9, IN-6) and checked against the host as it is now before
 * any node runs (AD-12). The CT-1 RecordedRun brand is minted only in
 * `adapters/run-record-codec.ts` (#73), so no run id is paired with an
 * authority from a hand-built literal. What a caller writes is RunRecordFields.
 */
export type RunRecord = RunRecordFields & RecordedRun;

/** A run record's fields, unbranded: what a store is handed to write, never what it hands back. */
export interface RunRecordFields extends RecordedRunFields {
  readonly input: unknown;
  readonly status: RunStatus;
  readonly checkpoint: string;
  /** Every decision consumed past a gate, in order, written with the checkpoint (FR-028, AD-9). */
  readonly approvals: readonly ApprovalRecord[];
  readonly createdAtMs: RunTimestampMs;
  readonly updatedAtMs: RunTimestampMs;
}

/** Readable without checkpoint bytes or approvals; branded like RunRecord. */
export type RunMetadata = RunMetadataFields & RecordedRun;

export type RunMetadataFields = Omit<RunRecordFields, "checkpoint" | "approvals">;

/** What `RunStorePort.create` accepts: a fresh run, which has consumed no decision. */
export type QueuedRunRecord = Omit<RunRecordFields, "status" | "approvals"> & {
  readonly status: Extract<RunStatus, { readonly kind: "queued" }>;
};

/** Written together, so an approval is recorded exactly when the checkpoint past its gate is (FR-028). */
export interface CheckpointEnvelope {
  readonly checkpoint: string;
  readonly approvals: readonly ApprovalRecord[];
}

// ── Approvals (AD-9, FR-028, CT-5) ───────────────────────────────────────────

declare const teamsActivityIdBrand: unique symbol;
/** The Bot Framework activity id of a Teams card click: a redelivery carries the same one. */
export type TeamsActivityId = string & { readonly [teamsActivityIdBrand]: "TeamsActivityId" };

export const parseTeamsActivityId = (raw: unknown): Result<TeamsActivityId, "teams-activity-id-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as TeamsActivityId) : err("teams-activity-id-invalid");

declare const telegramPressIdBrand: unique symbol;
/** Telegram's callback query id of one button press: a redelivery carries the same one. */
export type TelegramPressId = string & { readonly [telegramPressIdBrand]: "TelegramPressId" };

export const parseTelegramPressId = (raw: unknown): Result<TelegramPressId, "telegram-press-id-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as TelegramPressId) : err("telegram-press-id-invalid");

/** Who decided a gate; each variant carries only what its channel verified. */
export type ApproverRef =
  | { readonly kind: "realm-user"; readonly realmSub: RealmSubject; readonly entra: EntraPrincipal }
  | { readonly kind: "team"; readonly team: Team }
  | { readonly kind: "admin" }
  | { readonly kind: "teams-user"; readonly aadObjectId: EntraObjectId }
  | { readonly kind: "telegram-user"; readonly telegramUserId: TelegramUserId };

export type HttpApproverRef = Exclude<ApproverRef, { readonly kind: "teams-user" | "telegram-user" }>;
export type TeamsApproverRef = Extract<ApproverRef, { readonly kind: "teams-user" }>;
export type TelegramApproverRef = Extract<ApproverRef, { readonly kind: "telegram-user" }>;
/** An attempt no approver could be derived for (a click without an object id): only ever refused. */
export type UnknownApprover = { readonly kind: "unknown" };

declare const actedByBrand: unique symbol;
/** Attribution metadata from a trusted API caller (who acted in the bridge app), never an authenticating principal. */
export type ActedBy = string & { readonly [actedByBrand]: "ActedBy" };

const ACTED_BY_MAX_CHARS = 256;
/**
 * Parse optional caller-supplied attribution on an API decision: bounded, trimmed
 * and free of control characters, so it can sit beside the authenticated
 * approver without becoming one.
 */
export const parseActedBy = (raw: unknown): Result<ActedBy, string> => {
  if (typeof raw !== "string") return err("actedBy must be a string");
  const value = raw.trim();
  if (value.length === 0) return err("actedBy must be a non-empty string");
  if (value.length > ACTED_BY_MAX_CHARS) return err(`actedBy must be at most ${ACTED_BY_MAX_CHARS} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) return err("actedBy must not contain control characters");
  return ok(value as ActedBy);
};

/** The channel a decision came in on, tied to the approver it can carry; a button press also carries the id its redelivery would. */
export type ApprovalChannel =
  | { readonly channel: "http"; readonly approver: HttpApproverRef; readonly actedBy?: ActedBy }
  | { readonly channel: "teams"; readonly approver: TeamsApproverRef; readonly teamsActivityId: TeamsActivityId }
  | TelegramChannel;

type TelegramChannel = { readonly channel: "telegram"; readonly approver: TelegramApproverRef; readonly telegramPressId: TelegramPressId };

/**
 * A `HumanAction` as a decision stores it: no `actor`. The approver is the one
 * statement of who decided; the resumed action takes its actor from it.
 */
export type DecidedAction = ActionWithoutActor<HumanAction> & { readonly actor?: never };

/** `Omit<A, "actor">` of each variant of `A` (a plain `Omit` would collapse the union). */
type ActionWithoutActor<A extends HumanAction> = A extends HumanAction ? Omit<A, "actor"> : never;

/** A gate's one decision, written whole by one conditional create guarded on its pending marker. */
export type HitlDecision = ApprovalChannel & { readonly action: DecidedAction; readonly decidedAtMs: EpochMs };

declare const reviewOpeningBrand: unique symbol;
/**
 * One opening of a gate, by the random id its pending marker holds. A run sent
 * back to the same node opens the gate again, under another.
 */
export type ReviewOpening = string & { readonly [reviewOpeningBrand]: "ReviewOpening" };

export const parseReviewOpening = (raw: unknown): Result<ReviewOpening, "review-opening-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as ReviewOpening) : err("review-opening-invalid");

/**
 * The run's current gate, or the one the reviewer was shown. A review names its
 * opening, so its decision counts at no later one (ADR-0139). `named` is an API
 * caller that gives the node alone, or a Teams card posted before ADR-0139,
 * which carries no opening.
 */
export type DecisionGate =
  | { readonly kind: "current" }
  | { readonly kind: "named"; readonly nodeId: NodeId }
  | { readonly kind: "opening"; readonly nodeId: NodeId; readonly opening: ReviewOpening };

/** A gate somebody named, as opposed to whichever is current. */
export type NamedGate = Exclude<DecisionGate, { readonly kind: "current" }>;

/** The gate at `nodeId`, in the opening `raw` names, or in any when it is absent. */
export const parseNamedGate = (nodeId: NodeId, raw: unknown): Result<NamedGate, "review-opening-invalid"> => {
  if (raw === undefined) return ok({ kind: "named", nodeId });
  const opening = parseReviewOpening(raw);
  return opening.ok ? ok({ kind: "opening", nodeId, opening: opening.value }) : opening;
};

export type DecideAttemptFields = { readonly kind: "decide"; readonly gate: DecisionGate; readonly action: DecidedAction } & ApprovalChannel;

declare const decideAttemptBrand: unique symbol;
/**
 * An authorized attempt to decide a gate. Branded: only `approvalAttemptOf`
 * issues one, after authorization against a known run's owning team, so no
 * unauthorized attempt can reach `resolvePending`.
 */
export type DecideAttempt = DecideAttemptFields & { readonly [decideAttemptBrand]: "DecideAttempt" };

/** A Teams click may name no approver (no object id), and then is only ever refused. */
export type RefusedChannel =
  | { readonly channel: "http"; readonly approver: HttpApproverRef; readonly actedBy?: ActedBy }
  | { readonly channel: "teams"; readonly approver: TeamsApproverRef | UnknownApprover; readonly teamsActivityId: TeamsActivityId }
  | TelegramChannel;

/** Audited, the store untouched. */
export type UnauthorizedAttempt = { readonly kind: "unauthorized" } & RefusedChannel;

/**
 * An attempt at a run the store does not hold: no owning team to authorize it
 * against, so neither decided nor refused. Classified not-pending and audited.
 */
export type UnknownRunAttempt = { readonly kind: "unknown-run" } & ApprovalChannel;

export type ApprovalAttempt = DecideAttempt | UnknownRunAttempt | UnauthorizedAttempt;

/** A Teams card clicker as the bot verified them. */
export type TeamsClicker =
  | TeamsApprover
  | { readonly kind: "unmapped"; readonly aadObjectId: EntraObjectId }
  | UnknownApprover;

/** Who pressed a Telegram button. Telegram always says who, so there is no unknown one. */
export type TelegramPresser = TelegramApprover | { readonly kind: "unlisted"; readonly telegramUserId: TelegramUserId };

/**
 * What a channel hands the service (FR-028), not yet authorized: the service
 * authorizes it against the run view it loads, so no caller decides an attempt
 * is unauthorized.
 */
export type ApprovalRequest = { readonly gate: DecisionGate; readonly action: HumanAction } & (
  | { readonly channel: "http"; readonly identity: AuthIdentity; readonly actedBy?: ActedBy }
  | { readonly channel: "teams"; readonly clicker: TeamsClicker; readonly teamsActivityId: TeamsActivityId }
  | { readonly channel: "telegram"; readonly presser: TelegramPresser; readonly telegramPressId: TelegramPressId }
);

/** `not-pending` covers no open gate, an unknown run, or a later approver. */
export type DecisionAttemptOutcome = "accepted" | "duplicate" | "not-pending" | "unauthorized";

export type ResolvePendingResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "already-resolved"; readonly stored: HitlDecision }
  | { readonly kind: "not-pending" };

export type ApprovalRecord = ApprovalChannel & {
  readonly nodeId: NodeId;
  readonly action: HumanAction["kind"];
  readonly decidedAtMs: EpochMs;
};

/** The principal a run acts as, computed by `actingPrincipalOf`. */
export type ActingPrincipal = ExecutesAs | { readonly kind: "unbrokered" };

export type { RunView } from "./run-view.js";

/** What a reviewer is shown when a run parks at a human gate. */
export interface ReviewNotification {
  readonly kind: "review";
  readonly runId: RunId;
  readonly dagId: DagId;
  /** Immutable run owner; notification routing must never re-resolve live registry ownership. */
  readonly ownerTeam: Team;
  readonly nodeId: NodeId;
  /** What this notification asks to decide, and nothing later at the same gate. */
  readonly opening: ReviewOpening;
  readonly prompt: NonEmptyString;
  readonly output: unknown;
  /** The DAG-chosen review text, made once when the gate parked (ADR-0148); absent means the JSON output is shown. */
  readonly text?: string;
  /** What the approver is authorizing (AD-9). */
  readonly executesAs: ActingPrincipal;
  /** How long from now the review can be decided; then its run ends (ADR-0137). */
  readonly openFor: DurationMs;
}

/**
 * The owner team's notice that a run parked awaiting re-authorization (AD-13,
 * FR-017), sent only while the window is open. No credential material and no
 * claims challenge is representable (ADR-0111): a client reads the challenge
 * from the run's view.
 */
export type ReauthorizationNotice = {
  readonly kind: "reauthorization-required";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly status: NoticedReauthorizationStatus;
  readonly view: Extract<ReauthorizationView, { readonly window: "open" }>;
};

/**
 * The owner team's notice that a run which had reached a review has failed
 * (ADR-0131). `error` is what the run's status poll says, no more; a rejection
 * is no such failure.
 */
export type RunFailedNotice = {
  readonly kind: "run-failed";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly error: Pick<FailedRunAnswer, "message"> & { readonly kind: Exclude<FailedRunAnswer["kind"], "rejected"> };
};

export type RunNotification = ReviewNotification | ReauthorizationNotice | RunFailedNotice;
