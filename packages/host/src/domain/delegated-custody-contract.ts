/**
 * CT-3 — Run authority continuity across suspension: the custody, redeem,
 * re-authorization and run-authority-lifecycle types.
 *
 * Declarations only: types, sealed unions, the redeem protocol's successor
 * table, and the signatures of the shell's ports, operations and factories; no
 * runtime value. A pure function's signature is declared on the function, in
 * the module that owns it (delegated-custody.ts, custody-release.ts), never
 * twice. Every type here is declared once, in this file. The modules that
 * build or read these values import them from here and never redeclare them.
 * What run start already needs of this contract is declared in CT-1 and never
 * redeclared here: `SyncRunEnding`, `AuthorizedRun`, `SyncRunBracket`
 * (RunAuthorityLifecycle extends it), `CustodySeconds` and `DelegationWindow`.
 * The acquisition-fault vocabulary is CT-2's.
 *
 * A branded type is minted only by the builders its owning module exports, so
 * holding one is a proof of how it was built:
 *
 *   - delegated-custody.ts          CustodyBinding (custodyBindingOf), HeldFor (transitionCustody's
 *                                   establish and reestablish successors), DelegationWindow
 *                                   (openDelegationWindow, renewDelegationWindow, parseDelegationWindow),
 *                                   CustodySeconds (custodySecondsOf, which the leg planner
 *                                   calls), Reestablished
 *                                   (parseReestablished, which reestablishDelegation calls)
 *   - custody-cipher.ts             SealedFor (CustodyCipher.seal: AAD = the binding)
 *   - delegated-custody-store-redis.ts  CustodyVersion (the store's get), CommitReauthorization
 *                                   (createReauthorizationCommit)
 *   - hitl/adapters/run-store.ts    RecordVersion (getRunVersioned), ReauthorizedRecord
 *   - run-authority-lifecycle.ts    createRunAuthorityLifecycle: the INV-4, INV-6 and INV-7 owner
 *
 * Custody is written once (D1): establishment (`put`) and re-establishment (the
 * fenced commit, which writes record and custody together) are the only
 * credential writes, both reached only through the lifecycle; a redeem's one
 * write is the revoke after Entra refuses. The run deadline is fixed at
 * establishment and never extended (INV-8). No credential material is
 * representable below except as a `RedactedSecret` or as ciphertext (FR-022,
 * INV-3).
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
  Brand,
  BrokeringNow,
  ComposeRunAuthorityWiringFn,
  CustodySeconds,
  DelegatedAuthorizationHeaderName,
  DelegatedHeader,
  DelegatedScope,
  DelegatingEntraLeg,
  DurationMs,
  EntraClientId,
  EntraPrincipal,
  EntraTenantId,
  EpochMs,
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
import type { TenantId } from "./tenant-id.js";

// ── The custody binding and its sealing ──────────────────────────────────────

/**
 * What a sealed refresh credential is bound to: the AAD of its seal and the
 * source of its store key and TTL. A DERIVED view, never stored: built only by
 * custodyBindingOf from the bracket's (or the record's) BoundAuthority, so a
 * record replayed under another run, agent or user fails to open and no second
 * copy of run id, expiry or initiator can diverge.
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

/** A sealed credential with the binding it was sealed under. Built only by CustodyCipher.seal. */
export type SealedFor = Brand<
  { readonly binding: CustodyBinding; readonly credential: SealedRefreshCredential },
  "SealedFor"
>;

/**
 * The custody cipher over the deployment's CustodyKeyring: seals under the
 * active kid, opens under the record's kid. `open` answers `unopenable` for an
 * AAD mismatch (another binding) and for a kid the keyring no longer holds; the
 * plaintext never leaves a RedactedSecret.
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
 * (TTL ≥ 1 s, expiry ≤ now + cap). Built only by transitionCustody, so the
 * store's put and the fenced commit can take nothing that skipped the guards;
 * each stores only `sealed.credential` and derives key and TTL from
 * `sealed.binding`.
 */
export type HeldFor = Brand<{ readonly kind: "held"; readonly sealed: SealedFor }, "HeldFor">;

/** What a transition yields and a write carries. */
export type CustodySuccessor = HeldFor | RevokedCustody;

/** LC-1's events. The binding comes from the sealed value on every event that needs a time guard. */
export type CustodyEvent =
  /** absent → held; binding = sealed.binding. */
  | { readonly kind: "establish"; readonly sealed: SealedFor; readonly nowMs: EpochMs; readonly cap: CustodySeconds }
  /** held → revoked. */
  | { readonly kind: "refuse" }
  /** absent | held | revoked → held (AD-13); sealed under the FRESH binding. */
  | { readonly kind: "reestablish"; readonly sealed: SealedFor; readonly nowMs: EpochMs; readonly cap: CustodySeconds };

export type CustodyTransitionFault =
  /** Every (state, event) pair LC-1 does not declare. */
  | { readonly kind: "undeclared"; readonly from: CustodyState["kind"]; readonly event: CustodyEvent["kind"] }
  /** establish or reestablish with custodyTtlSecOf(sealed.binding.expiresAtMs, nowMs) < 1. */
  | { readonly kind: "past-expiry" }
  /** establish or reestablish with an expiry beyond nowMs + cap. */
  | { readonly kind: "cap-exceeded" };

/** refuse yields the revoked state; establish and reestablish yield a guard-checked HeldFor. */
export type SuccessorOf<E extends CustodyEvent> = E extends { readonly kind: "refuse" } ? RevokedCustody : HeldFor;

// ── The custody store (key fugue:<tenant>:authority:custody:<runId>; ciphertext only) ──

/** The custody bytes a get read. Built only by the store's get; revoke guards on `raw`, never a re-encoding. */
export type CustodyVersion = Brand<{ readonly runId: RunId; readonly raw: string }, "CustodyVersion">;

/**
 * A held record as read, with its version and the binding it was read under
 * (IN-17). Built only by the store's get, which pairs a version and a binding
 * of the same run: revoke derives key and TTL from `binding` and guards on
 * `version`, so no revoke can pair one run's read with another run's key.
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
  /** The record under binding.runId; a held one returned with its version and this binding. */
  readonly get: (binding: CustodyBinding) => Promise<Result<CustodyRead, HostError>>;
  /** Idempotent; held ONLY by the lifecycle owner (INV-4). */
  readonly delete: (runId: RunId) => Promise<Result<void, HostError>>;
};

// ── The redeem protocol (pure: delegated-custody.ts; performed by the run's custody cell) ──

/**
 * One redeem's fixed inputs, as beginRedeem takes them: the run's binding and
 * the instant the redeem began. The `read` progress is performed under this
 * context; it is the only progress whose context carries a binding.
 */
export type RedeemContext = { readonly binding: CustodyBinding; readonly nowMs: EpochMs };

/** The ONE effect the cell performs next. */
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

/** The redeem protocol's progress kinds: the one name every per-progress table is keyed by. */
export type RedeemProgressKind = RedeemProgress["kind"];

/** Entra's refusal of a delegated grant: `reauthorization-required{refused}`, with any claims challenge it named. */
export type DelegatedGrantRefusal = Extract<DelegatedGrantFault, { readonly kind: "reauthorization-required" }>;

/**
 * Each progress's context. `read` takes the RedeemContext, binding included;
 * every later progress carries the HeldRead the read returned, which holds the
 * binding it was read under (IN-17), so its context is the instant alone. A
 * held progress therefore has exactly one binding source, and no context can
 * name a binding other than the one its HeldRead was read under.
 */
export type RedeemContextOf = {
  readonly read: RedeemContext;
  readonly open: { readonly nowMs: EpochMs };
  readonly redeem: { readonly nowMs: EpochMs };
  readonly revoke: { readonly nowMs: EpochMs };
};

/**
 * Each progress's own outcomes, and no others. A store read failure carries
 * only the closed UnreachableCause it becomes (`unreachable{custody-store}`);
 * a failed revoke write carries only its HostError kind, for the log. The
 * opened plaintext and the redeemed credential stay in the cell.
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

/**
 * A progress to perform, with exactly its own context: what a RedeemStep's
 * `perform` names. The cell performs `progress` under `context` and hands both
 * back in the RedeemAwaiting of the same kind.
 */
export type RedeemPerform = {
  readonly [P in RedeemProgressKind]: {
    readonly context: RedeemContextOf[P];
    readonly progress: Extract<RedeemProgress, { readonly kind: P }>;
  };
}[RedeemProgressKind];

/**
 * A performed progress with exactly its own context and its own outcome:
 * decideRedeemStep's input, so the compiler checks totality. The context is
 * RedeemContextOf's per progress, so the binding is the read's context for
 * `read` and the HeldRead's own for every later progress.
 */
export type RedeemAwaiting = {
  readonly [P in RedeemProgressKind]: {
    readonly context: RedeemContextOf[P];
    readonly progress: Extract<RedeemProgress, { readonly kind: P }>;
    readonly outcome: RedeemOutcomeOf[P];
  };
}[RedeemProgressKind];

/** A progress to perform of kind `P`, with exactly its own context. */
export type RedeemPerformOf<P extends RedeemProgressKind> = Extract<RedeemPerform, { readonly progress: { readonly kind: P } }>;

/** A performed progress of kind `P`, with any of its own outcomes: what row `P` of the successor table decides over. */
export type RedeemAwaitingOf<P extends RedeemProgressKind> = Extract<RedeemAwaiting, { readonly progress: { readonly kind: P } }>;

/** The custody diagnostics a redeem emits: run id, key id and error kind only, never a credential. */
export type CustodyLogEvent =
  | { readonly kind: "custody-unopenable"; readonly runId: RunId; readonly kid: string }
  | { readonly kind: "custody-revocation-write-failed"; readonly runId: RunId; readonly error: HostError["kind"] };

/** How a redeem ends: the cell returns its access credential on `grant`. */
export type RedeemResult = { readonly kind: "grant" } | { readonly kind: "fault"; readonly fault: AcquisitionFault };

/** A redeem's end: its result, and the custody diagnostics the cell emits with it. */
type RedeemFinish<R extends RedeemResult> = { readonly kind: "finish"; readonly result: R; readonly log: readonly CustodyLogEvent[] };

/** The redeem ends granted: the cell answers with the access credential it was granted. */
export type RedeemGranted = RedeemFinish<Extract<RedeemResult, { readonly kind: "grant" }>>;

/** The redeem ends with a fault. */
export type RedeemFaulted = RedeemFinish<Extract<RedeemResult, { readonly kind: "fault" }>>;

/** The cell performs progress `P` next, under exactly that progress's context. */
export type RedeemPerformStep<P extends RedeemProgressKind> = { readonly kind: "perform" } & RedeemPerformOf<P>;

export type RedeemStep = RedeemPerformStep<RedeemProgressKind> | RedeemFinish<RedeemResult>;

/** beginRedeem's two rows: past the binding expiry the redeem ends custody-expired, with no effect; otherwise the store read. */
export type RedeemBegun = RedeemPerformStep<"read"> | RedeemFaulted;

/** The kinds of progress `P`'s own outcomes. */
type RedeemOutcomeKind<P extends RedeemProgressKind> = RedeemOutcomeOf[P]["kind"];

/**
 * The shape every successor table has: a row per progress, an entry per
 * outcome of that progress and for no other kind, each entry a RedeemStep. A
 * row missing an outcome, or naming a kind its progress never reports, fails
 * to compile here.
 */
type SuccessorTable<
  T extends {
    readonly [P in RedeemProgressKind]: { readonly [O in RedeemOutcomeKind<P>]: RedeemStep } & {
      readonly [X in Exclude<keyof T[P], RedeemOutcomeKind<P>>]: never;
    };
  },
> = T;

/**
 * The redeem protocol's successor table: for each progress and each of its
 * own outcomes, the step that follows. decideRedeemStep returns exactly the
 * entry its input names (RedeemSuccessorOf), so the custody cell handles each
 * successor by its type: a changed entry fails to compile where the cell
 * handles it, never as a runtime surprise.
 *
 *   - read:   store-failed → unreachable{custody-store}; absent → custody-absent,
 *             or custody-expired once the binding expiry passed; revoked →
 *             refused; held → open that HeldRead
 *   - open:   unopenable → custody-unopenable (#73), logged custody-unopenable
 *             with the record's kid; opened → redeem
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

/** The table's entry at progress `P` and outcome kind `O`; the union of the entries when `O` names several. */
export type RedeemSuccessorAt<P extends RedeemProgressKind, O> = O extends keyof RedeemSuccessorTable[P] ? RedeemSuccessorTable[P][O] : never;

/** What decideRedeemStep returns for `A`: the entry at A's progress and outcome. */
export type RedeemSuccessorOf<A extends RedeemAwaiting> = A extends RedeemAwaiting
  ? RedeemSuccessorAt<A["progress"]["kind"], A["outcome"]["kind"]>
  : never;

/** The custody cell's dependencies; it holds only get and revoke, and no state. */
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
 * A re-established authority and its guard-checked custody, NOTHING written.
 * Built only by parseReestablished (delegated-custody.ts), which refuses a held
 * not sealed under custodyBindingOf(bound); reestablishDelegation calls it with
 * bound = boundFromRenewal(old, t, max).
 */
export type Reestablished = Brand<
  { readonly bound: BoundAuthority<UserDelegatedAuthority>; readonly held: HeldFor },
  "Reestablished"
>;

/** The run record bytes read. Built only by the run store's getRunVersioned. */
export type RecordVersion = Brand<{ readonly runId: RunId; readonly key: string; readonly raw: string }, "RecordVersion">;

/** The re-authorized record to write in place of `version`, and its TTL. Built only by the run store. */
export type ReauthorizedRecord = Brand<
  { readonly version: RecordVersion; readonly value: string; readonly ttlSec: number },
  "ReauthorizedRecord"
>;

/**
 * Why the fenced commit wrote nothing, short of a guard that no longer holds
 * (`not-current`, an Ok): every case writes zero keys.
 *
 *   - window-closed (IN-13): custodyTtlSecOf(expiry, nowMs) < 1 at the commit's
 *     own clock read, later than reestablishDelegation's guard; the endpoint
 *     answers reauthorization-window-closed (410) and the run stays awaiting.
 *   - invariant-violated: a held of another run, or a custody TTL above the
 *     record's: a defect, failed closed.
 *   - store-failed: the transaction did not reach Redis.
 */
export type ReauthorizationCommitFault =
  | { readonly kind: "window-closed" }
  | { readonly kind: "invariant-violated"; readonly check: "run-mismatch" | "custody-outlives-record" }
  | { readonly kind: "store-failed"; readonly error: HostError };

/**
 * ONE setAllIfValues guarded on record.version.raw, writing record.value (its
 * ttlSec) AND the custody encoded from reestablished.held (custodyTtlSecOf at
 * nowMs), or nothing → not-current: a concurrent presentation won, or the
 * record ended or was evicted after the read. The only writer of custody and
 * record together.
 */
export type CommitReauthorization = (
  record: ReauthorizedRecord,
  reestablished: Reestablished,
  nowMs: EpochMs,
) => Promise<Result<"committed" | "not-current", ReauthorizationCommitFault>>;

/** delegated-custody-store-redis.ts, over the tenant's Redis; the run store's markReauthorized holds it. */
export type CreateReauthorizationCommitFn = (redis: HitlRedisPort, tenant: TenantId) => CommitReauthorization;

// ── The run-authority lifecycle (INV-4, INV-6 and INV-7 owner) ───────────────

/**
 * How a HITL run ended, as processRun folds it. A rejected gate settles
 * `failed`; `processing-abandoned` (IN-9) is an executor or queue failure that
 * is not a settled outcome, so custody is still released by the owner. A run
 * parked awaiting re-authorization has not ended.
 */
export type HitlRunEnding = {
  readonly outcome: "completed" | "failed" | "corrupt-checkpoint" | "record-evicted" | "processing-abandoned";
};

/**
 * Where an establishment can be abandoned: a sync run only at establishment, a
 * HITL run at establishment or at the record's persist.
 */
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
 *   - establishForRecord: establish → persist(bound); either failing releases
 *     (abandoned{hitl, establish | persist}); no handle.
 *   - withRecordedAuthority: one HITL slice. checkAdmittedAuthority against the
 *     boot BrokeringNow FIRST (Err → no handle, no body), then forRun once iff
 *     brokered → body. Neither establishes nor releases.
 *   - reauthorize: reestablishDelegation under a fresh window ≤ the run
 *     deadline; Ok carries the Reestablished and NOTHING is written (the run
 *     store's fenced commit writes record and custody together, INV-7).
 *   - endRun: release(releaseCauseOf(hitl-ended{ending})); never rejects.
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
  /** The boot brokering state, for checkAdmittedAuthority only. */
  readonly brokering: BrokeringNow;
  /** The ONLY holder of forRun. */
  readonly capabilityAuthority: CapabilityAuthority;
  readonly custody: Pick<DelegatedCustodyStore, "delete">;
  readonly logger: LogPort;
  /** composeRunAuthorityWiring's own clock, passed through. */
  readonly now: () => EpochMs;
};

/**
 * What establishment needs beyond the plan's mint, entra, cipher, custody, leg
 * and clock: the agent's Entra identity (EntraIdentityRef is built only by the
 * wiring's resolver) and the realm-side scope assignment and Dataverse host
 * gateAdmitted reads, since the first on-behalf-of exchange is requested for a
 * GatedCapability's audience, which only gateAdmitted builds. The same inputs
 * CapabilityAuthorityDeps takes, so the two paths gate alike. The host is the
 * DynamicsOrgHost config parsed at boot (#73), never a string read again.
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

/** delegatedAudienceFor's Err (authority-legs.ts, the INV-5 owner): the agent is absent from the directory. */
export type AgentUnmapped = { readonly kind: "agent-unmapped"; readonly agentClientId: AgentClientId };

/**
 * What a re-authorizing initiator's Entra user token must carry, or the
 * configuration gap that prevents one. `audience` is everything a token for
 * this agent must carry, all from the one delegating leg: the agent's
 * audience in its directory, the directory's tenant and the leg's delegated
 * scope, as the manifest's `required` block names them. A gap names no tenant
 * or scope: the host states them exactly when it can state the audience.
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

/**
 * What the HITL composition takes from the one wiring: run start, the whole
 * lifecycle, the awaiting view's audience and the re-authorization verifier.
 * The production RunAuthorityWiring is assignable to it.
 */
export type RunContinuityWiring = Omit<RunStartWiring, "lifecycle"> & {
  readonly lifecycle: RunAuthorityLifecycle;
  readonly delegatedAudience: (agent: AgentClientId) => DelegatedAudienceAnswer;
  readonly verifyReauthorization: VerifyReauthorizationFn;
};

/** composeRunAuthorityWiring's continuity answer; the same input as CT-1's ComposeRunAuthorityWiringFn. */
export type ComposeContinuityWiringFn = (
  ...input: Parameters<ComposeRunAuthorityWiringFn>
) => Result<RunContinuityWiring, readonly IdentityConfigFault[]>;

// ── The awaiting-re-authorization state, as presented (S2) ───────────────────

/** Where a run parked: the node and the parked error's capability. */
type ParkedAt = { readonly kind: "awaiting-reauthorization"; readonly nodeId: NodeId; readonly capability: string };

/**
 * LC-2's parked status: the node, the parked error's capability and the
 * accurate reason. Parked on Entra's refusal it carries the claims challenge
 * Entra named, if any (ADR-0111), which the run's view presents while the
 * window is open; a custody reason never carries one, by type.
 */
export type AwaitingReauthorizationStatus = ParkedAt & ReauthorizationNeed;

/**
 * A parked status as the owner team's notice names it: the node, capability
 * and reason, never the claims challenge (ADR-0111: the notice links the run,
 * and the run's view is the one place a client reads what to present).
 */
export type NoticedReauthorizationStatus = ParkedAt & { readonly reason: ReauthorizationReason; readonly claims?: never };

/**
 * What to present and until when: `until` is the run deadline; closed iff
 * !reauthorizationOpen, and then no audience (nor its tenant and scope), header
 * or endpoint is named. A gap answer (delegation-unconfigured, agent-unmapped)
 * is presented as such.
 * No credential material is representable.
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
 * One delegation-reauthorization audit record per call, and one per expiry
 * settle. No token claim value: a refusal names at most the claims challenge
 * Entra asked for (ADR-0111), which holds policy ids and authentication
 * contexts, never the user's claims.
 */
export type DelegationReauthorizationOutcome =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "refused"; readonly refusal: ReauthorizeRunRefusal | { readonly kind: "run-not-awaiting-reauthorization" } }
  | { readonly outcome: "expired" };

// ── Shell signatures: the establishment, the lifecycle and the custody cell ──
//
// A pure function's signature is its own module's (delegated-custody.ts,
// custody-release.ts), declared on the function itself; only the shell's
// operations and factories are declared here.

// adapters/delegation-establishment.ts
/**
 * Mint → on-behalf-of; ONE clock read t; bound = boundFromEstablishment(admitted,
 * t, window, leg.delegation.maxSec), whose window is openDelegationWindow over
 * those three; sealed = cipher.seal(custodyBindingOf(bound),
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
