/**
 * CT-3 — Run authority continuity across suspension: the custody, redeem,
 * re-authorization and run-authority-lifecycle types. Declarations only; pure
 * functions declare their signatures in their own modules (delegated-custody.ts,
 * custody-release.ts). Run-start types (`SyncRunEnding`, `AuthorizedRun`,
 * `SyncRunBracket`, `CustodySeconds`, `DelegationWindow`) are CT-1's.
 *
 * A branded type is minted only by its owning module, so holding one proves how
 * it was built:
 *
 *   - delegated-custody.ts          CustodyBinding, HeldFor, DelegationWindow, CustodySeconds, Reestablished
 *   - custody-cipher.ts             SealedFor (AAD = the binding)
 *   - delegated-custody-store-redis.ts  CustodyVersion, CommitReauthorization
 *   - hitl/adapters/run-store.ts    RecordVersion, ReauthorizedRecord
 *
 * Custody is written once (D1): establishment (`put`) and re-establishment (the
 * fenced commit, record and custody together) are the only credential writes,
 * both reached only through the lifecycle; a redeem's one write is the revoke
 * after Entra refuses. The run deadline is fixed at establishment (INV-8). No
 * credential material is representable except as a `RedactedSecret` or
 * ciphertext (FR-022, INV-3).
 */

import type { NodeId, Result, RunId } from "@fuguejs/framework";
import type { HitlRedisPort, LogPort } from "../ports.js";
import type { AgentClientId } from "./auth.js";
import type {
  AcquisitionFault,
  CapabilityAuthority,
  DelegatedGrantFault,
  EntraAgentAuthority,
  EntraIdentityResolver,
  EstablishmentFault,
  RealmAssertionMint,
  ReauthorizationNeed,
  ReauthorizationReason,
  RunCustodyCell,
  UnreachableCause,
} from "./capability-authority-contract.js";
import type { DynamicsOrgHost } from "./dynamics-org-host.js";
import type { HostError } from "./host-error.js";
import type {
  AdmittedRun,
  AuthorityChanged,
  AuthorizedRun,
  BoundAuthority,
  BrokeringNow,
  ComposeRunAuthorityWiringFn,
  CustodySeconds,
  DelegatedAuthorizationHeaderName,
  DelegatedHeader,
  DelegatedScope,
  DelegatingEntraLeg,
  EntraClientId,
  EntraPrincipal,
  EntraTenantId,
  EstablishmentRefusal,
  IdentityConfigFault,
  PendingPlan,
  PresentationRefusal,
  RawCapabilityRequirement,
  ReauthorizationRefusal,
  RedactedSecret,
  RunAuthorityIdentity,
  RunStartWiring,
  SyncRunBracket,
  SyncRunEnding,
  UserDelegatedAuthority,
  VerifiedDelegationGrant,
} from "./run-authority-contract.js";
import type { Brand, DurationMs, EpochMs } from "./primitives.js";
import type { TenantId } from "./tenant-id.js";

// ── The custody binding and its sealing ──────────────────────────────────────

/**
 * What a sealed refresh credential is bound to: the AAD of its seal and the
 * source of its store key and TTL. Derived, never stored, from the
 * BoundAuthority, so a record replayed under another run, agent or user fails
 * to open.
 */
export type CustodyBinding = Brand<
  {
    readonly runId: RunId;
    readonly agentClientId: AgentClientId;
    readonly entra: EntraPrincipal;
    readonly expiresAtMs: EpochMs;
  },
  "CustodyBinding"
>;

/** What custody stores: AES-256-GCM ciphertext under the keyring's `kid`, each field base64url. */
export type SealedRefreshCredential = { readonly kid: string; readonly iv: string; readonly ciphertext: string };

export type SealedFor = Brand<
  { readonly binding: CustodyBinding; readonly credential: SealedRefreshCredential },
  "SealedFor"
>;

/**
 * Seals under the keyring's active kid, opens under the record's kid. `open`
 * answers `unopenable` for an AAD mismatch and for a kid the keyring no longer
 * holds.
 */
export type CustodyCipher = {
  readonly seal: (binding: CustodyBinding, plaintext: RedactedSecret) => Promise<SealedFor>;
  readonly open: (binding: CustodyBinding, sealed: SealedRefreshCredential) => Promise<Result<RedactedSecret, "unopenable">>;
};

// ── LC-1: the custody lifecycle ──────────────────────────────────────────────

/** LC-1's states: what the store's get returns. No state carries a binding or an expiry. */
export type CustodyState =
  | { readonly kind: "absent" }
  | { readonly kind: "held"; readonly sealed: SealedRefreshCredential }
  /** The sealed bytes are dropped: Entra refused the refresh. */
  | { readonly kind: "revoked"; readonly reason: "refused" };

export type HeldCustody = Extract<CustodyState, { readonly kind: "held" }>;
export type RevokedCustody = Extract<CustodyState, { readonly kind: "revoked" }>;
/** Every state a redeem cannot open: the input of reauthorizationReasonOf. */
export type UnheldCustody = Exclude<CustodyState, { readonly kind: "held" }>;

/**
 * An establish or reestablish successor, guard-checked by transitionCustody
 * (TTL ≥ 1 s, expiry ≤ now + cap), so a write can take nothing that skipped the
 * guards. A write stores only `sealed.credential` and derives key and TTL from
 * `sealed.binding`.
 */
export type HeldFor = Brand<{ readonly kind: "held"; readonly sealed: SealedFor }, "HeldFor">;

export type CustodySuccessor = HeldFor | RevokedCustody;

/** LC-1's events. */
export type CustodyEvent =
  /** absent → held. */
  | { readonly kind: "establish"; readonly sealed: SealedFor; readonly nowMs: EpochMs; readonly cap: CustodySeconds }
  /** held → revoked. */
  | { readonly kind: "refuse" }
  /** absent | held | revoked → held (AD-13); sealed under the fresh binding. */
  | { readonly kind: "reestablish"; readonly sealed: SealedFor; readonly nowMs: EpochMs; readonly cap: CustodySeconds };

export type CustodyTransitionFault =
  /** Every (state, event) pair LC-1 does not declare. */
  | { readonly kind: "undeclared"; readonly from: CustodyState["kind"]; readonly event: CustodyEvent["kind"] }
  /** establish or reestablish with custodyTtlSecOf(sealed.binding.expiresAtMs, nowMs) < 1. */
  | { readonly kind: "past-expiry" }
  /** establish or reestablish with an expiry beyond nowMs + cap. */
  | { readonly kind: "cap-exceeded" };

export type SuccessorOf<E extends CustodyEvent> = E extends { readonly kind: "refuse" } ? RevokedCustody : HeldFor;

// ── The custody store (key fugue:<tenant>:authority:custody:<runId>; ciphertext only) ──

/** The custody bytes a get read. Built only by the store's get; revoke guards on `raw`, never a re-encoding. */
export type CustodyVersion = Brand<{ readonly runId: RunId; readonly raw: string }, "CustodyVersion">;

/**
 * A held record as read, with its version and the binding it was read under
 * (IN-17). Built only by the store's get, so no revoke can pair one run's read
 * with another run's key.
 */
export type HeldRead = Brand<
  HeldCustody & { readonly version: CustodyVersion; readonly binding: CustodyBinding },
  "HeldRead"
>;

/** What the store's get answers: a missing key or one past its TTL is absent. */
export type CustodyRead = UnheldCustody | HeldRead;

export type DelegatedCustodyStore = {
  /**
   * Establishment only: SET NX under held.sealed.binding's key with TTL
   * custodyTtlSecOf(binding.expiresAtMs, nowMs). An existing key is an Err,
   * nothing written.
   */
  readonly put: (held: HeldFor, nowMs: EpochMs) => Promise<Result<void, HostError>>;
  /**
   * The redeem's one write: `revoked{refused}` guarded on read.version.raw,
   * expiring at the binding's expiry; never creates. A record replaced since
   * the read (a re-authorization committed) → not-current, and it stays.
   */
  readonly revoke: (read: HeldRead, nowMs: EpochMs) => Promise<Result<"revoked" | "not-current", HostError>>;
  readonly get: (binding: CustodyBinding) => Promise<Result<CustodyRead, HostError>>;
  /** Idempotent; held only by the lifecycle owner (INV-4). */
  readonly delete: (runId: RunId) => Promise<Result<void, HostError>>;
};

// ── The redeem protocol (pure: delegated-custody.ts; performed by the run's custody cell) ──

/** One redeem's fixed inputs; only the `read` progress's context carries a binding. */
export type RedeemContext = { readonly binding: CustodyBinding; readonly nowMs: EpochMs };

/** The one effect the cell performs next. */
export type RedeemProgress =
  | { readonly kind: "read" }
  | { readonly kind: "open"; readonly held: HeldRead }
  /** Mint, then redeemDelegation with the opened credential. */
  | { readonly kind: "redeem"; readonly held: HeldRead }
  /**
   * After Entra refused the redeem; skipped if the signal aborted. Carries the
   * refusal as Entra gave it, so the redeem finishes with it whatever the
   * revoke answers, its claims challenge included (ADR-0111).
   */
  | { readonly kind: "revoke"; readonly read: HeldRead; readonly refusal: DelegatedGrantRefusal };

export type RedeemProgressKind = RedeemProgress["kind"];

export type DelegatedGrantRefusal = Extract<DelegatedGrantFault, { readonly kind: "reauthorization-required" }>;

/**
 * Each progress's context. Every progress after `read` carries the HeldRead,
 * which holds its binding (IN-17), so its context is the instant alone: a held
 * progress has exactly one binding source.
 */
export type RedeemContextOf = {
  readonly read: RedeemContext;
  readonly open: { readonly nowMs: EpochMs };
  readonly redeem: { readonly nowMs: EpochMs };
  readonly revoke: { readonly nowMs: EpochMs };
};

/**
 * Each progress's own outcomes. A failed revoke write carries only its
 * HostError kind, for the log; the opened plaintext and the redeemed credential
 * stay in the cell.
 */
export type RedeemOutcomeOf = {
  readonly read: CustodyRead | { readonly kind: "store-failed"; readonly cause: UnreachableCause };
  readonly open: { readonly kind: "opened" } | { readonly kind: "unopenable" };
  readonly redeem: { readonly kind: "redeemed" } | { readonly kind: "redeem-failed"; readonly fault: DelegatedGrantFault };
  readonly revoke:
    | { readonly kind: "revoked" }
    | { readonly kind: "not-current" }
    | { readonly kind: "store-failed"; readonly error: HostError["kind"] }
    | { readonly kind: "skipped-aborted" };
};

/** A progress to perform, with exactly its own context. */
export type RedeemPerform = {
  readonly [P in RedeemProgressKind]: {
    readonly context: RedeemContextOf[P];
    readonly progress: Extract<RedeemProgress, { readonly kind: P }>;
  };
}[RedeemProgressKind];

/** A performed progress with its own context and outcome: decideRedeemStep's input. */
export type RedeemAwaiting = {
  readonly [P in RedeemProgressKind]: {
    readonly context: RedeemContextOf[P];
    readonly progress: Extract<RedeemProgress, { readonly kind: P }>;
    readonly outcome: RedeemOutcomeOf[P];
  };
}[RedeemProgressKind];

export type RedeemPerformOf<P extends RedeemProgressKind> = Extract<RedeemPerform, { readonly progress: { readonly kind: P } }>;

export type RedeemAwaitingOf<P extends RedeemProgressKind> = Extract<RedeemAwaiting, { readonly progress: { readonly kind: P } }>;

/** The custody diagnostics a redeem emits: run id, key id and error kind only, never a credential. */
export type CustodyLogEvent =
  | { readonly kind: "custody-unopenable"; readonly runId: RunId; readonly kid: string }
  | { readonly kind: "custody-revocation-write-failed"; readonly runId: RunId; readonly error: HostError["kind"] };

/** How a redeem ends: the cell returns its access credential on `grant`. */
export type RedeemResult = { readonly kind: "grant" } | { readonly kind: "fault"; readonly fault: AcquisitionFault };

type RedeemFinish<R extends RedeemResult> = { readonly kind: "finish"; readonly result: R; readonly log: readonly CustodyLogEvent[] };

export type RedeemGranted = RedeemFinish<Extract<RedeemResult, { readonly kind: "grant" }>>;

export type RedeemFaulted = RedeemFinish<Extract<RedeemResult, { readonly kind: "fault" }>>;

export type RedeemPerformStep<P extends RedeemProgressKind> = { readonly kind: "perform" } & RedeemPerformOf<P>;

export type RedeemStep = RedeemPerformStep<RedeemProgressKind> | RedeemFinish<RedeemResult>;

/** Past the binding expiry the redeem ends custody-expired, with no effect; otherwise the store read. */
export type RedeemBegun = RedeemPerformStep<"read"> | RedeemFaulted;

type RedeemOutcomeKind<P extends RedeemProgressKind> = RedeemOutcomeOf[P]["kind"];

/**
 * A row per progress and an entry per outcome of that progress, each a
 * RedeemStep. A missing outcome, or a kind the progress never reports, fails to
 * compile.
 */
type SuccessorTable<
  T extends {
    readonly [P in RedeemProgressKind]: { readonly [O in RedeemOutcomeKind<P>]: RedeemStep } & {
      readonly [X in Exclude<keyof T[P], RedeemOutcomeKind<P>>]: never;
    };
  },
> = T;

/**
 * The redeem protocol's successor table. decideRedeemStep returns exactly the
 * entry its input names (RedeemSuccessorOf), so a changed entry fails to
 * compile where the custody cell handles it.
 *
 *   - read:   store-failed → unreachable{custody-store}; absent → custody-absent,
 *             or custody-expired once the binding expiry passed; revoked →
 *             refused; held → open that HeldRead
 *   - open:   unopenable → custody-unopenable, logged with the record's kid;
 *             opened → redeem
 *   - redeem: redeemed → grant; redeem-failed → revoke when Entra refused,
 *             otherwise that fault unchanged
 *   - revoke: every outcome → Entra's own refusal; a failed write is logged
 *             custody-revocation-write-failed
 */
export type RedeemSuccessorTable = SuccessorTable<{
  readonly read: {
    readonly "store-failed": RedeemFaulted;
    readonly absent: RedeemFaulted;
    readonly revoked: RedeemFaulted;
    readonly held: RedeemPerformStep<"open">;
  };
  readonly open: {
    readonly unopenable: RedeemFaulted;
    readonly opened: RedeemPerformStep<"redeem">;
  };
  readonly redeem: {
    readonly redeemed: RedeemGranted;
    readonly "redeem-failed": RedeemPerformStep<"revoke"> | RedeemFaulted;
  };
  readonly revoke: {
    readonly revoked: RedeemFaulted;
    readonly "not-current": RedeemFaulted;
    readonly "store-failed": RedeemFaulted;
    readonly "skipped-aborted": RedeemFaulted;
  };
}>;

/** The union of the entries when `O` names several outcomes. */
export type RedeemSuccessorAt<P extends RedeemProgressKind, O> = O extends keyof RedeemSuccessorTable[P] ? RedeemSuccessorTable[P][O] : never;

export type RedeemSuccessorOf<A extends RedeemAwaiting> = A extends RedeemAwaiting
  ? RedeemSuccessorAt<A["progress"]["kind"], A["outcome"]["kind"]>
  : never;

/** The custody cell holds only get and revoke, and no state. */
export type RunCustodyCellDeps = {
  readonly custody: Pick<DelegatedCustodyStore, "get" | "revoke">;
  readonly cipher: CustodyCipher;
  readonly mint: RealmAssertionMint;
  readonly entra: EntraAgentAuthority;
  readonly logger: LogPort;
  readonly now: () => EpochMs;
};

// ── Re-authorization: the fenced commit (AD-13) ──────────────────────────────

/**
 * A re-established authority and its guard-checked custody, nothing written.
 * Built only by parseReestablished, which refuses a held not sealed under
 * custodyBindingOf(bound).
 */
export type Reestablished = Brand<
  { readonly bound: BoundAuthority<UserDelegatedAuthority>; readonly held: HeldFor },
  "Reestablished"
>;

export type RecordVersion = Brand<{ readonly runId: RunId; readonly key: string; readonly raw: string }, "RecordVersion">;

/** The re-authorized record to write in place of `version`, and its TTL. */
export type ReauthorizedRecord = Brand<
  { readonly version: RecordVersion; readonly value: string; readonly ttlSec: number },
  "ReauthorizedRecord"
>;

/**
 * Why the fenced commit wrote nothing (`not-current` is an Ok, not a fault).
 *
 *   - window-closed (IN-13): custodyTtlSecOf(expiry, nowMs) < 1 at the commit's
 *     own clock read, later than reestablishDelegation's guard; answered 410
 *     and the run stays awaiting.
 *   - invariant-violated: a held of another run, or a custody TTL above the
 *     record's: a defect, failed closed.
 *   - store-failed: the transaction did not reach Redis.
 */
export type ReauthorizationCommitFault =
  | { readonly kind: "window-closed" }
  | { readonly kind: "invariant-violated"; readonly check: "run-mismatch" | "custody-outlives-record" }
  | { readonly kind: "store-failed"; readonly error: HostError };

/**
 * One setAllIfValues guarded on record.version.raw, writing the record and the
 * custody from reestablished.held, or nothing → not-current (a concurrent
 * presentation won, or the record ended or was evicted after the read).
 */
export type CommitReauthorization = (
  record: ReauthorizedRecord,
  reestablished: Reestablished,
  nowMs: EpochMs,
) => Promise<Result<"committed" | "not-current", ReauthorizationCommitFault>>;

export type CreateReauthorizationCommitFn = (redis: HitlRedisPort, tenant: TenantId) => CommitReauthorization;

// ── The run-authority lifecycle (INV-4, INV-6 and INV-7 owner) ───────────────

/**
 * How a HITL run ended. A rejected gate settles `failed`; `processing-abandoned`
 * (IN-9) is an executor or queue failure, still released by the owner. A run
 * parked awaiting re-authorization has not ended.
 */
export type HitlRunEnding = {
  readonly outcome: "completed" | "failed" | "cancelled" | "corrupt-checkpoint" | "record-evicted" | "processing-abandoned";
};

export type EstablishmentAbandonment =
  | { readonly path: "sync"; readonly step: "establish" }
  | { readonly path: "hitl"; readonly step: "establish" | "persist" };

/** What the lifecycle owner observed; callers supply only an ending, never a cause. */
export type RunBracketEnding =
  | { readonly kind: "sync-settled"; readonly ending: SyncRunEnding }
  | { readonly kind: "sync-rejected" }
  | { readonly kind: "hitl-ended"; readonly ending: HitlRunEnding }
  | ({ readonly kind: "abandoned" } & EstablishmentAbandonment);

/** Why custody was released; never chosen by a caller. */
export type CustodyReleaseCause =
  | { readonly kind: "sync-ended"; readonly outcome: SyncRunEnding["outcome"] }
  | { readonly kind: "hitl-ended"; readonly outcome: HitlRunEnding["outcome"] }
  | ({ readonly kind: "establishment-abandoned" } & EstablishmentAbandonment);

/** Release never rejects: a failed delete is logged (runId, cause, error kind) and the ciphertext expires at its TTL. */
export type CustodyReleaseOutcome = { readonly kind: "released" } | { readonly kind: "release-failed"; readonly error: HostError };

export type EstablishForRecordFailure =
  | { readonly kind: "refused"; readonly refusal: EstablishmentRefusal }
  | { readonly kind: "persist-failed"; readonly error: HostError };

/**
 * The one owner of a run's authority from establishment to release. The sync
 * bracket is CT-1's; the HITL operations:
 *
 *   - establishForRecord: establish → persist(bound); either failing releases.
 *   - withRecordedAuthority: one HITL slice. checkAdmittedAuthority against the
 *     boot BrokeringNow first (Err → no body), then forRun once iff brokered →
 *     body. Neither establishes nor releases.
 *   - reauthorize: reestablishDelegation under a fresh window ≤ the run
 *     deadline; nothing is written (the run store's fenced commit writes record
 *     and custody together, INV-7).
 *   - endRun: never rejects.
 */
export type RunAuthorityLifecycle = SyncRunBracket & {
  readonly establishForRecord: <T>(
    run: AdmittedRun,
    window: DurationMs,
    persist: (bound: BoundAuthority) => Promise<Result<T, HostError>>,
  ) => Promise<Result<T, EstablishForRecordFailure>>;
  readonly withRecordedAuthority: <T>(
    bound: BoundAuthority,
    requirements: readonly RawCapabilityRequirement[],
    body: (run: AuthorizedRun) => Promise<T>,
  ) => Promise<Result<T, AuthorityChanged>>;
  readonly reauthorize: (
    bound: BoundAuthority<UserDelegatedAuthority>,
    grant: VerifiedDelegationGrant,
  ) => Promise<Result<Reestablished, EstablishmentRefusal>>;
  readonly endRun: (runId: RunId, ending: HitlRunEnding) => Promise<CustodyReleaseOutcome>;
};

/** establishDelegation and reestablishDelegation, partially applied by the wiring (the unwired ones on a non-delegating leg). */
export type EstablishFn = (
  admitted: AdmittedRun<PendingPlan>,
  window: DurationMs,
) => Promise<Result<BoundAuthority<UserDelegatedAuthority>, EstablishmentFault>>;
export type ReestablishFn = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  grant: VerifiedDelegationGrant,
) => Promise<Result<Reestablished, EstablishmentFault>>;

export type RunAuthorityLifecycleDeps = {
  readonly establish: EstablishFn;
  readonly reestablish: ReestablishFn;
  /** For checkAdmittedAuthority only. */
  readonly brokering: BrokeringNow;
  /** The only holder of forRun. */
  readonly capabilityAuthority: CapabilityAuthority;
  readonly custody: Pick<DelegatedCustodyStore, "delete">;
  readonly logger: LogPort;
  readonly now: () => EpochMs;
};

/**
 * The agent's Entra identity resolver plus what gateAdmitted reads (the
 * realm-side assigned scopes and the Dynamics host): the first on-behalf-of
 * exchange is requested for a GatedCapability's audience, which only
 * gateAdmitted builds. The same inputs CapabilityAuthorityDeps takes, so the
 * two paths gate alike.
 */
type EstablishmentGate = {
  readonly identityOf: EntraIdentityResolver;
  readonly assignedScopes: (agent: AgentClientId) => ReadonlySet<string>;
  readonly dynamicsOrgHost?: DynamicsOrgHost;
};

export type EstablishDelegationDeps = EstablishmentGate & {
  readonly mint: RealmAssertionMint;
  readonly entra: EntraAgentAuthority;
  readonly cipher: CustodyCipher;
  readonly custody: Pick<DelegatedCustodyStore, "put">;
  readonly leg: DelegatingEntraLeg;
  readonly now: () => EpochMs;
};

/** reestablishDelegation reads custody (every state permits reestablish) and writes nothing. */
export type ReestablishDelegationDeps = Omit<EstablishDelegationDeps, "custody"> & {
  readonly custody: Pick<DelegatedCustodyStore, "get">;
};

// ── The wiring's continuity view (adapters/run-authority-wiring.ts) ──────────

/** The agent is absent from the directory (authority-legs.ts, the INV-5 owner). */
export type AgentUnmapped = { readonly kind: "agent-unmapped"; readonly agentClientId: AgentClientId };

/**
 * What a re-authorizing initiator's Entra user token must carry, all from the
 * one delegating leg, or the configuration gap that prevents one. A gap names
 * no tenant or scope: the host states them exactly when it can state the
 * audience.
 */
export type DelegatedAudienceAnswer =
  | { readonly kind: "audience"; readonly audience: EntraClientId; readonly tenant: EntraTenantId; readonly scope: DelegatedScope }
  | { readonly kind: "delegation-unconfigured" }
  | AgentUnmapped;

/**
 * AD-13: planReauthorization's static refusals before any JWKS egress, then
 * the Entra user-token verifier and pass 2 unchanged (AS-040's checks
 * included), over the same legs and JWKS resolver as admission (IN-15).
 */
export type VerifyReauthorizationFn = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  identity: RunAuthorityIdentity,
  header: DelegatedHeader,
) => Promise<Result<VerifiedDelegationGrant, ReauthorizationRefusal | PresentationRefusal>>;

/** What the HITL composition takes from the one wiring. */
export type RunContinuityWiring = Omit<RunStartWiring, "lifecycle"> & {
  readonly lifecycle: RunAuthorityLifecycle;
  readonly delegatedAudience: (agent: AgentClientId) => DelegatedAudienceAnswer;
  readonly verifyReauthorization: VerifyReauthorizationFn;
};

export type ComposeContinuityWiringFn = (
  ...input: Parameters<ComposeRunAuthorityWiringFn>
) => Result<RunContinuityWiring, readonly IdentityConfigFault[]>;

// ── The awaiting-re-authorization state, as presented (S2) ───────────────────

type ParkedAt = { readonly kind: "awaiting-reauthorization"; readonly nodeId: NodeId; readonly capability: string };

/**
 * LC-2's parked status. Parked on Entra's refusal it carries the claims
 * challenge Entra named, if any (ADR-0111); a custody reason never does.
 */
export type AwaitingReauthorizationStatus = ParkedAt & ReauthorizationNeed;

/**
 * A parked status as the owner team's notice names it, never with the claims
 * challenge (ADR-0111: the run's view is the one place a client reads it).
 */
export type NoticedReauthorizationStatus = ParkedAt & { readonly reason: ReauthorizationReason; readonly claims?: never };

/**
 * What to present and until when: `until` is the run deadline; closed iff
 * !reauthorizationOpen, and then no audience, header or endpoint is named.
 */
export type ReauthorizationView = { readonly until: EpochMs } & (
  | { readonly window: "closed" }
  | {
      readonly window: "open";
      readonly audience: DelegatedAudienceAnswer;
      readonly header: DelegatedAuthorizationHeaderName;
      /** `/runs/<runId>/delegation`. */
      readonly endpoint: string;
    }
);

/** Every refusal POST /runs/:runId/delegation answers as `run-authority-refused{refusal}`. */
export type ReauthorizeRunRefusal = ReauthorizationRefusal | PresentationRefusal | EstablishmentRefusal;

/**
 * One audit record per call and per expiry settle. No token claim value: a
 * refusal names at most the claims challenge Entra asked for (ADR-0111), never
 * the user's claims.
 */
export type DelegationReauthorizationOutcome =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "refused"; readonly refusal: ReauthorizeRunRefusal | { readonly kind: "run-not-awaiting-reauthorization" } }
  | { readonly outcome: "expired" };

// ── Shell signatures: the establishment, the lifecycle and the custody cell ──

// adapters/delegation-establishment.ts
/**
 * Mint → on-behalf-of; one clock read t; bound = boundFromEstablishment(admitted,
 * t, window, leg.delegation.maxSec); sealed = cipher.seal(custodyBindingOf(bound),
 * refresh); transitionCustody(absent, establish{sealed, t, cap}): Err →
 * establishFaultOf, no put; Ok(held) → put(held, t).
 */
export type EstablishDelegationFn = (
  deps: EstablishDelegationDeps,
  admitted: AdmittedRun<PendingPlan>,
  window: DurationMs,
) => Promise<Result<BoundAuthority<UserDelegatedAuthority>, EstablishmentFault>>;
/**
 * Mint → fresh on-behalf-of; t; bound' = boundFromRenewal(bound, t, maxSec);
 * sealed under custodyBindingOf(bound'); get → transitionCustody(state,
 * reestablish{sealed, t, cap}): Err → establishFaultOf; Ok(held) →
 * parseReestablished(bound', held): a held under another binding is a
 * custody-defect. No store write.
 */
export type ReestablishDelegationFn = (
  deps: ReestablishDelegationDeps,
  bound: BoundAuthority<UserDelegatedAuthority>,
  grant: VerifiedDelegationGrant,
) => Promise<Result<Reestablished, EstablishmentFault>>;

// adapters/run-authority-lifecycle.ts
export type CreateRunAuthorityLifecycleFn = (deps: RunAuthorityLifecycleDeps) => RunAuthorityLifecycle;

// adapters/run-custody-cell.ts (unbound): created only inside forRun, once per user-delegated run.
export type CreateRunCustodyCellFn = (deps: RunCustodyCellDeps, bound: BoundAuthority<UserDelegatedAuthority>) => RunCustodyCell;
