/**
 * HITL run types (ADR-0060). The host runs human-in-the-loop DAGs through a
 * durable queue: `POST /dags/:id/run` enqueues a run and returns `202 + runId`;
 * a worker executes it via the framework's resumable kernel; when a node's
 * `humanReview` gate has no decision yet the run PARKS (`suspended`) and the
 * worker is freed; an approval (e.g. a Teams card action) re-enqueues the run to
 * resume from the durably-persisted checkpoint.
 *
 * These types are the host-side shape of "a parked-or-progressing run": the
 * persisted record and the notification a reviewer sees. Its lifecycle status
 * is LC-2's, in `run-status.ts`.
 */

import { ok, err } from "@fuguejs/framework";
import type { DagId, RunId, NodeId, NonEmptyString, Result, HumanAction } from "@fuguejs/framework";
import type { AuthIdentity, Team, TeamsApprover } from "../domain/auth.js";
import type {
  EntraObjectId,
  EntraPrincipal,
  EpochMs,
  ExecutesAs,
  RealmSubject,
  RecordedRun,
  RecordedRunFields,
} from "../domain/run-authority-contract.js";
import type { NoticedReauthorizationStatus, ReauthorizationView } from "../domain/delegated-custody-contract.js";
import type { RunStatus } from "./run-status.js";

/** A non-negative safe-integer epoch-millisecond timestamp. */
declare const runTimestampMsBrand: unique symbol;
export type RunTimestampMs = number & { readonly [runTimestampMsBrand]: "RunTimestampMs" };

/** Parse an untrusted clock reading into the timestamp domain. */
export const tryRunTimestampMs = (value: unknown): Result<RunTimestampMs, string> =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? ok(value as RunTimestampMs)
    : err("expected a non-negative safe integer");

/**
 * The durable record of a run. `checkpoint` is the framework's serialized
 * `{state, context}` envelope (via `toJson`) — the single source of truth for
 * resume, independent of any queue backend's job retention. `authority` is the
 * bare `RunAuthority` admission (and, for a delegated run, establishment)
 * decided at run start (AD-9, IN-6): every slice runs under it, bound to the
 * record's own `runId` where it is used (`boundFromRecord`), and checked
 * against the host as it is now before any node runs (AD-12).
 *
 * A RunRecord is a record a run store read: it carries CT-1's RecordedRun
 * brand, minted only in `adapters/run-record-codec.ts`, the codec both run
 * stores read through (#73), so the record binder never pairs a run id with an
 * authority from a hand-built literal. What a caller writes is a
 * RunRecordFields (QueuedRunRecord at create).
 */
export type RunRecord = RunRecordFields & RecordedRun;

/**
 * A run record's fields, unbranded: what a store is handed to write, never
 * what it hands back. Its identity and authority (runId, dagId, ownerTeam,
 * authority) are CT-1's RecordedRunFields, declared once there.
 */
export interface RunRecordFields extends RecordedRunFields {
  readonly input: unknown;
  readonly status: RunStatus;
  /** Serialized `{state, context}` checkpoint (framework `toJson`). */
  readonly checkpoint: string;
  /**
   * Every decision the run has consumed past a gate, in order (FR-028, AD-9):
   * written with the checkpoint, in the one lease-fenced checkpoint envelope.
   */
  readonly approvals: readonly ApprovalRecord[];
  readonly createdAtMs: RunTimestampMs;
  readonly updatedAtMs: RunTimestampMs;
}

/** Lifecycle/auth projection that remains readable without execution checkpoint bytes or approvals; a store's read, branded like RunRecord. */
export type RunMetadata = RunMetadataFields & RecordedRun;

/** RunMetadata's fields, unbranded: what a store encodes when it writes the metadata. */
export type RunMetadataFields = Omit<RunRecordFields, "checkpoint" | "approvals">;

/** The only lifecycle state accepted by `RunStorePort.create`: a fresh run, which has consumed no decision. Unbranded: the store reads it back. */
export type QueuedRunRecord = Omit<RunRecordFields, "status" | "approvals"> & {
  readonly status: Extract<RunStatus, { readonly kind: "queued" }>;
};

/**
 * What the checkpoint key holds (FR-028): the framework checkpoint and the
 * run's approvals, written together by one lease-fenced write, so an approval
 * is recorded exactly when the checkpoint past its gate is.
 */
export interface CheckpointEnvelope {
  readonly checkpoint: string;
  readonly approvals: readonly ApprovalRecord[];
}

// ── Approvals (AD-9, FR-028, CT-5) ───────────────────────────────────────────

declare const teamsActivityIdBrand: unique symbol;
/** The Bot Framework activity id of a Teams card click: a redelivery carries the same one. */
export type TeamsActivityId = string & { readonly [teamsActivityIdBrand]: "TeamsActivityId" };

/** The one parser of a Teams activity id: a non-empty string. */
export const parseTeamsActivityId = (raw: unknown): Result<TeamsActivityId, "teams-activity-id-invalid"> =>
  typeof raw === "string" && raw.length > 0 ? ok(raw as TeamsActivityId) : err("teams-activity-id-invalid");

/**
 * Who decided a gate. Each variant carries only what its channel verified: a
 * realm user its realm subject and Entra principal, a team credential its
 * team, the admin nothing, a Teams clicker its Entra object id.
 */
export type ApproverRef =
  | { readonly kind: "realm-user"; readonly realmSub: RealmSubject; readonly entra: EntraPrincipal }
  | { readonly kind: "team"; readonly team: Team }
  | { readonly kind: "admin" }
  | { readonly kind: "teams-user"; readonly aadObjectId: EntraObjectId };

/** An approver on the HTTP approve route: never a Teams clicker. */
export type HttpApproverRef = Exclude<ApproverRef, { readonly kind: "teams-user" }>;
/** An approver on the Teams card: only a Teams clicker. */
export type TeamsApproverRef = Extract<ApproverRef, { readonly kind: "teams-user" }>;
/** An attempt no approver could be derived for (a click without an object id): only ever refused. */
export type UnknownApprover = { readonly kind: "unknown" };

/** The channel a decision came in on, tied to the approver it can carry; a Teams click also carries its activity id. */
export type ApprovalChannel =
  | { readonly channel: "http"; readonly approver: HttpApproverRef }
  | { readonly channel: "teams"; readonly approver: TeamsApproverRef; readonly teamsActivityId: TeamsActivityId };

/**
 * A `HumanAction` as a decision stores it: no `actor`. The decision names its
 * approver, the one statement of who decided; the action the run resumes with
 * takes its actor from that approver (`approverDisplayOf`). `actor?: never`
 * makes the rule a type error rather than a runtime strip: a `HumanAction`
 * that may carry an actor is not assignable here.
 */
export type DecidedAction = ActionWithoutActor<HumanAction> & { readonly actor?: never };

/** `Omit<A, "actor">` of each variant of `A` (a plain `Omit` would collapse the union). */
type ActionWithoutActor<A extends HumanAction> = A extends HumanAction ? Omit<A, "actor"> : never;

/**
 * A gate's one decision, written whole by one conditional create (SET NX
 * guarded on the gate's pending marker, in one optimistic transaction); the
 * persisted-decision parser refuses any other shape.
 */
export type HitlDecision = ApprovalChannel & { readonly action: DecidedAction; readonly decidedAtMs: EpochMs };

/**
 * The gate an attempt decides: the run's current one (the HTTP route, which
 * names none), or the one the card was issued for (a Teams click).
 */
export type DecisionGate = { readonly kind: "current" } | { readonly kind: "card"; readonly nodeId: NodeId };

/** What a decide attempt carries: the gate, the actor-free action, and the channel with its approver. */
export type DecideAttemptFields = { readonly kind: "decide"; readonly gate: DecisionGate; readonly action: DecidedAction } & ApprovalChannel;

declare const decideAttemptBrand: unique symbol;
/**
 * An authorized attempt to decide a gate; the service stamps its decision
 * time. Branded: only `approvalAttemptOf` issues one, after `authorizeApproval`
 * admitted its caller against a known run's owning team, so no unauthorized
 * attempt (nor one at an unknown run, which `unknownRunAttemptOf` issues as an
 * `UnknownRunAttempt`) can reach `resolvePending`.
 */
export type DecideAttempt = DecideAttemptFields & { readonly [decideAttemptBrand]: "DecideAttempt" };

/**
 * The channel of a refused attempt: an HTTP caller always names its approver;
 * a Teams click may name none (no object id), and then is only ever refused.
 */
export type RefusedChannel =
  | { readonly channel: "http"; readonly approver: HttpApproverRef }
  | { readonly channel: "teams"; readonly approver: TeamsApproverRef | UnknownApprover; readonly teamsActivityId: TeamsActivityId };

/** An attempt `authorizeApproval` refused, or one no approver could be derived for: audited, the store untouched. */
export type UnauthorizedAttempt = { readonly kind: "unauthorized" } & RefusedChannel;

/**
 * An attempt at a run the store does not hold, by a caller naming a known
 * approver (`unknownRunAttemptOf`): there is no owning team to authorize it
 * against, so it is neither a `DecideAttempt` (nothing was authorized) nor
 * refused. It is classified not-pending, audited, and never reaches
 * `resolvePending`.
 */
export type UnknownRunAttempt = { readonly kind: "unknown-run" } & ApprovalChannel;

/**
 * An attempt as the service classified it: against a known run's owning team
 * (`approvalAttemptOf`), or at a run the store does not hold
 * (`unknownRunAttemptOf`).
 */
export type ApprovalAttempt = DecideAttempt | UnknownRunAttempt | UnauthorizedAttempt;

/**
 * A Teams card clicker as the bot verified them: the approver the
 * approver-team map resolved their object id to, an object id the map holds
 * no approver for, or a click carrying no object id at all.
 */
export type TeamsClicker =
  | TeamsApprover
  | { readonly kind: "unmapped"; readonly aadObjectId: EntraObjectId }
  | UnknownApprover;

/**
 * What a channel hands the service (FR-028): the gate and action, and who is
 * asking as the channel verified them, not yet authorized. The service
 * authorizes it against the one run view it loads (`approvalAttemptOf`), or
 * classifies it at an unknown run when it loads none (`unknownRunAttemptOf`),
 * so no caller decides an attempt is unauthorized.
 */
export type ApprovalRequest = { readonly gate: DecisionGate; readonly action: HumanAction } & (
  | { readonly channel: "http"; readonly identity: AuthIdentity }
  | { readonly channel: "teams"; readonly clicker: TeamsClicker; readonly teamsActivityId: TeamsActivityId }
);

/**
 * What one attempt came to: `accepted` (its write won), `duplicate` (the same
 * click again), `not-pending` (no open gate, an unknown run, or a later
 * approver), `unauthorized` (refused before any write).
 */
export type DecisionAttemptOutcome = "accepted" | "duplicate" | "not-pending" | "unauthorized";

/** The decision store's answer to a decision's one conditional create. */
export type ResolvePendingResult =
  | { readonly kind: "accepted" }
  | { readonly kind: "already-resolved"; readonly stored: HitlDecision }
  | { readonly kind: "not-pending" };

/** A consumed decision as the run record keeps it: who decided which gate, how, and when. */
export type ApprovalRecord = ApprovalChannel & {
  readonly nodeId: NodeId;
  readonly action: HumanAction["kind"];
  readonly decidedAtMs: EpochMs;
};

/** The principal a run acts as: `executesAsOf`'s result, computed by the run view core's `actingPrincipalOf`. */
export type ActingPrincipal = ExecutesAs | { readonly kind: "unbrokered" };

/** A run as the service shows it; declared, branded and issued by the run view core (run-view.ts). */
export type { RunView } from "./run-view.js";

/**
 * What a reviewer is shown when a run parks at a human gate. The notifier
 * adapter (Teams webhook / Bot Framework / …) turns this into a message; the
 * `runId`/`nodeId` are what an approval posts back to resume the run. Tagged
 * `review`, so a `RunNotification` is a discriminated union every consumer
 * can match exhaustively on `kind`.
 */
export interface ReviewNotification {
  readonly kind: "review";
  readonly runId: RunId;
  readonly dagId: DagId;
  /** Immutable run owner; notification routing must never re-resolve live registry ownership. */
  readonly ownerTeam: Team;
  readonly nodeId: NodeId;
  readonly prompt: NonEmptyString;
  readonly output: unknown;
  /** The principal the run acts as, from the run's view: what the approver is authorizing (AD-9). */
  readonly executesAs: ActingPrincipal;
}

/**
 * The owner team's notice that a run parked awaiting its initiator's
 * re-authorization (AD-13, FR-017): the parked status and the open view from
 * the run's `RunView`, what to present and until when. Sent only while the
 * window is open; no credential material is representable, and no claims
 * challenge: the status is the noticed one (ADR-0111), and a client reads the
 * challenge from the run's view, which the notice links.
 */
export type ReauthorizationNotice = {
  readonly kind: "reauthorization-required";
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly ownerTeam: Team;
  readonly status: NoticedReauthorizationStatus;
  readonly view: Extract<ReauthorizationView, { readonly window: "open" }>;
};

/** Everything the notifier port delivers to a run's owner team: a review request, or a re-authorization notice. */
export type RunNotification = ReviewNotification | ReauthorizationNotice;
