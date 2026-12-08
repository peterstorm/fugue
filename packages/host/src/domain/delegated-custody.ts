/**
 * Delegated custody, pure (CT-3): the LC-1 custody machine, the run's
 * delegation window (the INV-8 owner), the custody binding and its AAD, and
 * the redeem protocol the run's custody cell follows.
 *
 * Nothing here reads a clock, a store or a cipher: every instant arrives as an
 * EpochMs, every stored state as a value. Three rules are held once, here:
 *
 *   - LC-1 (transitionCustody): exactly the declared (state, event) pairs, and
 *     establish and reestablish only for custody with ≥ 1 s of TTL and an expiry
 *     ≤ now + cap, so `put` and the fenced commit can take nothing expired or
 *     over-cap. No rotation (D1): no redeem step writes a credential.
 *   - INV-8: the run deadline is fixed by openDelegationWindow at establishment;
 *     renewDelegationWindow and planReauthorizedRecord keep it, and every
 *     custody expiry is custodyExpiryFor(now, max, deadline). The binders of a
 *     delegated authority (bound-authority.ts's boundFromEstablishment and
 *     boundFromRenewal) take no window: each derives its own through these.
 *   - The window rule (reauthorizationOpen): a run can be re-authorized while a
 *     whole second of its deadline remains.
 */

import { err, ok, type Result } from "@fuguejs/framework";
import { match, P } from "ts-pattern";
import { z } from "zod";
import type { AcquisitionFault, EstablishmentFault, ReauthorizationReason } from "./capability-authority-contract.js";
import type {
  CustodyBinding,
  CustodyEvent,
  CustodyLogEvent,
  CustodyState,
  CustodySuccessor,
  CustodyTransitionFault,
  DelegatedGrantRefusal,
  HeldFor,
  ReauthorizationCommitFault,
  ReauthorizedRecord,
  RecordVersion,
  RedeemAwaiting,
  RedeemBegun,
  RedeemContext,
  RedeemContextOf,
  RedeemFaulted,
  RedeemGranted,
  RedeemOutcomeOf,
  RedeemProgress,
  RedeemProgressKind,
  RedeemSuccessorAt,
  RedeemSuccessorOf,
  RedeemSuccessorTable,
  Reestablished,
  RevokedCustody,
  SuccessorOf,
  UnheldCustody,
} from "./delegated-custody-contract.js";
import { addDuration, durationOfSeconds, epochMsOf, MS_PER_SECOND } from "./duration.js";
import type {
  BoundAuthority,
  Brand,
  CustodySeconds,
  DelegationWindow,
  DurationMs,
  EpochMs,
  IdentityConfigFault,
  UserDelegatedAuthority,
} from "./run-authority-contract.js";

/** DELEGATED_CUSTODY_MAX_SEC when unset, before the HITL_RUN_TTL_SEC bound: seven days. */
const DEFAULT_CUSTODY_MAX_SEC = 604_800;

// ── Custody seconds and time ─────────────────────────────────────────────────

/** A custody max above HITL_RUN_TTL_SEC: custody would outlive the run record it continues. */
type CustodyMaxExceedsRunTtl = Extract<IdentityConfigFault, { readonly kind: "custody-max-exceeds-run-ttl" }>;

/** Zero, negative, fractional or non-finite: custody is never unbounded and never instantaneous. */
export type CustodyMaxInvalid = { readonly kind: "custody-max-invalid"; readonly maxSec: number };

/** Whole, finite and > 0: Number.isInteger refuses NaN, ±Infinity and fractions. The one owner of the rule. */
const isWholePositive = (seconds: number): boolean => Number.isInteger(seconds) && seconds > 0;

/**
 * DELEGATED_CUSTODY_MAX_SEC parsed: whole seconds > 0, not yet bounded by the
 * run TTL. Built only by parseCustodyMaxSeconds, which config's parse of the
 * key calls, so the leg planner holds a max it cannot find invalid.
 */
export type CustodyMaxSeconds = Brand<number, "CustodyMaxSeconds">;

/** The only CustodyMaxSeconds builder: a whole, finite number of seconds > 0, unchanged. */
export const parseCustodyMaxSeconds = (maxSec: number): Result<CustodyMaxSeconds, CustodyMaxInvalid> =>
  isWholePositive(maxSec) ? ok(maxSec as CustodyMaxSeconds) : err({ kind: "custody-max-invalid", maxSec });

/** The TTL a run-record write sets, in whole seconds > 0; built only by parseRecordTtlSeconds. */
export type RecordTtlSeconds = Brand<number, "RecordTtlSeconds">;

/** Zero, negative, fractional or non-finite: a record TTL is never instantaneous nor unbounded. */
export type RecordTtlSecondsFault = { readonly kind: "record-ttl-invalid"; readonly ttlSec: number };

/** The only RecordTtlSeconds builder: a whole, finite number of seconds > 0. */
export const parseRecordTtlSeconds = (ttlSec: number): Result<RecordTtlSeconds, RecordTtlSecondsFault> =>
  isWholePositive(ttlSec) ? ok(ttlSec as RecordTtlSeconds) : err({ kind: "record-ttl-invalid", ttlSec });

/**
 * DELEGATED_CUSTODY_MAX_SEC when unset: min(604800, the run TTL), whole
 * seconds > 0 as the minimum of two such values. The one owner of the default.
 */
const defaultCustodyMaxOf = (runTtlSec: RecordTtlSeconds): CustodyMaxSeconds =>
  Math.min(DEFAULT_CUSTODY_MAX_SEC, runTtlSec) as CustodyMaxSeconds;

/**
 * The one CustodySeconds builder, total over parsed inputs: the max, or
 * defaultCustodyMaxOf when unset, when it is at most the run TTL, so custody
 * never outlives the run record it continues. Its only fault is a max above
 * the run TTL; an invalid max or run TTL cannot reach it. The leg planner
 * calls it with config's parsed values.
 */
export const custodySecondsOf = (
  max: CustodyMaxSeconds | undefined,
  runTtlSec: RecordTtlSeconds,
): Result<CustodySeconds, CustodyMaxExceedsRunTtl> => {
  const maxSec: number = max ?? defaultCustodyMaxOf(runTtlSec);
  return maxSec > runTtlSec ? err({ kind: "custody-max-exceeds-run-ttl", maxSec, runTtlSec }) : ok(maxSec as CustodySeconds);
};

export const custodySecondsToMs = (seconds: CustodySeconds): DurationMs => durationOfSeconds(seconds);

/**
 * ⌊(expiresAtMs − nowMs) / 1000⌋: Redis TTLs are whole seconds, so a record
 * stored with this TTL never outlives expiresAtMs.
 */
export const custodyTtlSecOf = (expiresAtMs: EpochMs, nowMs: EpochMs): number => Math.floor((expiresAtMs - nowMs) / MS_PER_SECOND);

/** The latest instant custody taken at `nowMs` may reach under `max`: now + max. */
const capEndOf = (nowMs: EpochMs, max: CustodySeconds): EpochMs => addDuration(nowMs, custodySecondsToMs(max));

// ── The delegation window (INV-8 owner) ──────────────────────────────────────

/**
 * The one DelegationWindow constructor (module-private): it clamps the custody
 * expiry to the run deadline, so INV-8's expiry ≤ deadline holds by
 * construction, whatever expiry a builder proposes.
 */
const windowOf = (runDeadlineMs: EpochMs, custodyExpiresAtMs: EpochMs): DelegationWindow =>
  ({ runDeadlineMs, custodyExpiresAtMs: epochMsOf(Math.min(custodyExpiresAtMs, runDeadlineMs)) }) as DelegationWindow;

/** The one custody-expiry rule: min(now + max, the run deadline), the expiry windowOf builds. */
export const custodyExpiryFor = (now: EpochMs, max: CustodySeconds, runDeadline: EpochMs): EpochMs =>
  windowOf(runDeadline, capEndOf(now, max)).custodyExpiresAtMs;

/** Establishment: the run deadline is t + window, set here, once, and never again; the custody expiry is custodyExpiryFor(t, max, deadline). */
export const openDelegationWindow = (t: EpochMs, window: DurationMs, max: CustodySeconds): DelegationWindow =>
  windowOf(addDuration(t, window), capEndOf(t, max));

/** Re-authorization: the deadline is copied, only the custody expiry is re-derived from `nowMs`. */
export const renewDelegationWindow = (w: DelegationWindow, nowMs: EpochMs, max: CustodySeconds): DelegationWindow =>
  windowOf(w.runDeadlineMs, capEndOf(nowMs, max));

/** zod 4's number() refuses NaN and ±Infinity, so both fields are finite instants. */
const delegationWindowSchema = z
  .object({ runDeadlineMs: z.number().nonnegative(), custodyExpiresAtMs: z.number().nonnegative() })
  .refine((w) => w.custodyExpiresAtMs <= w.runDeadlineMs);

/** The run-store boundary: a persisted window whose expiry is past its deadline is corrupt, refused here, never clamped. */
export const parseDelegationWindow = (raw: unknown): Result<DelegationWindow, "authority-corrupt"> => {
  const parsed = delegationWindowSchema.safeParse(raw);
  return parsed.success
    ? ok(windowOf(epochMsOf(parsed.data.runDeadlineMs), epochMsOf(parsed.data.custodyExpiresAtMs)))
    : err("authority-corrupt");
};

/** THE window rule: open while a whole second of the run deadline remains. */
export const reauthorizationOpen = (w: DelegationWindow, nowMs: EpochMs): boolean => custodyTtlSecOf(w.runDeadlineMs, nowMs) >= 1;

// ── The custody binding and its AAD ──────────────────────────────────────────

/** The AAD and the store key: {runId, agentClientId, initiator.entra, delegation.custodyExpiresAtMs}. */
export const custodyBindingOf = (bound: BoundAuthority<UserDelegatedAuthority>): CustodyBinding =>
  ({
    runId: bound.runId,
    agentClientId: bound.authority.agentClientId,
    entra: bound.authority.initiator.entra,
    expiresAtMs: bound.authority.delegation.custodyExpiresAtMs,
  }) as CustodyBinding;

/** Versions the AAD layout, so a future layout can never open a record sealed under this one. */
const CUSTODY_AAD_TAG = "fugue-custody-aad-v1";

/**
 * The canonical AAD text of a binding: a JSON array in a fixed field order,
 * so equal bindings give equal text whatever their key order, and distinct
 * bindings give distinct text (JSON string encoding is injective).
 */
const custodyAadTextOf = (binding: CustodyBinding): string =>
  JSON.stringify([CUSTODY_AAD_TAG, binding.runId, binding.agentClientId, binding.entra.oid, binding.entra.tid, binding.expiresAtMs]);

/** The canonical AAD bytes of a binding: what the seal authenticates. */
export const custodyAadOf = (binding: CustodyBinding): Uint8Array => new TextEncoder().encode(custodyAadTextOf(binding));

// ── LC-1: the custody machine ────────────────────────────────────────────────

type GuardedEvent = Extract<CustodyEvent, { readonly kind: "establish" | "reestablish" }>;

/** establish's and reestablish's guard over the binding sealed into the event. */
const heldFor = ({ sealed, nowMs, cap }: GuardedEvent): Result<HeldFor, CustodyTransitionFault> => {
  const expiresAtMs = sealed.binding.expiresAtMs;
  if (custodyTtlSecOf(expiresAtMs, nowMs) < 1) return err({ kind: "past-expiry" });
  if (expiresAtMs > capEndOf(nowMs, cap)) return err({ kind: "cap-exceeded" });
  return ok({ kind: "held", sealed } as HeldFor);
};

/** refuse's successor: the sealed bytes are dropped. */
const revoked = (): RevokedCustody => ({ kind: "revoked", reason: "refused" });

/** LC-1's table: the five declared pairs; every other pair is undeclared. */
const transitionOf = (state: CustodyState, event: CustodyEvent): Result<CustodySuccessor, CustodyTransitionFault> =>
  match<[CustodyState, CustodyEvent], Result<CustodySuccessor, CustodyTransitionFault>>([state, event])
    .with([{ kind: "held" }, { kind: "refuse" }], () => ok(revoked()))
    .with([{ kind: "absent" }, { kind: "establish" }], ([, e]) => heldFor(e))
    .with([P._, { kind: "reestablish" }], ([, e]) => heldFor(e))
    .otherwise(([s, e]) => err({ kind: "undeclared", from: s.kind, event: e.kind }));

/**
 * transitionOf yields a revoked successor only for refuse and a HeldFor only
 * for establish and reestablish, which is SuccessorOf<E>; the compiler cannot
 * follow a conditional type through a match, so the one cast is here.
 */
export const transitionCustody = <E extends CustodyEvent>(state: CustodyState, event: E): Result<SuccessorOf<E>, CustodyTransitionFault> =>
  transitionOf(state, event) as Result<SuccessorOf<E>, CustodyTransitionFault>;

/** IN-19: the window closed before custody could be written (past-expiry → window-closed); the other guard faults are custody-defect{fault}. */
export const establishFaultOf = (
  fault: CustodyTransitionFault,
): Extract<EstablishmentFault, { readonly kind: "window-closed" | "custody-defect" }> =>
  match(fault)
    .with({ kind: "past-expiry" }, () => ({ kind: "window-closed" }) as const)
    .with({ kind: "cap-exceeded" }, { kind: "undeclared" }, ({ kind }) => ({ kind: "custody-defect", fault: kind }) as const)
    .exhaustive();

/** Why a run whose custody cannot be opened needs its initiator again: absent → custody-absent, or custody-expired once the binding expiry passed; revoked → refused. */
export const reauthorizationReasonOf = (state: UnheldCustody, binding: CustodyBinding, nowMs: EpochMs): ReauthorizationReason =>
  match(state)
    .with({ kind: "revoked" }, () => "refused" as const)
    .with({ kind: "absent" }, () => (nowMs >= binding.expiresAtMs ? "custody-expired" : "custody-absent"))
    .exhaustive();

// ── The redeem protocol ──────────────────────────────────────────────────────

/** The empty log every finish without diagnostics shares: frozen, so no holder can append to another's. */
const NO_LOG: readonly CustodyLogEvent[] = Object.freeze([]);

/** The one grant every granting redeem answers: frozen through its result, as NO_LOG is. */
const GRANTED: RedeemGranted = Object.freeze({ kind: "finish", result: Object.freeze({ kind: "grant" }), log: NO_LOG });

const faulted = (fault: AcquisitionFault, log: readonly CustodyLogEvent[] = NO_LOG): RedeemFaulted => ({
  kind: "finish",
  result: { kind: "fault", fault },
  log,
});

/**
 * A re-authorization the custody state decides, with no Entra answer to carry:
 * an expired, absent or unopenable custody, or one Entra refused at an earlier
 * redeem. Custody stores no claims challenge, so a revoked custody read later
 * names none; the redeem Entra refused carries it (the revoke row).
 */
const reauthorizationRequired = (reason: ReauthorizationReason, log?: readonly CustodyLogEvent[]): RedeemFaulted =>
  faulted({ kind: "reauthorization-required", reason }, log);

/** Past the binding expiry nothing is read; otherwise the one next effect is the store read. */
export const beginRedeem = (context: RedeemContext): RedeemBegun =>
  context.nowMs >= context.binding.expiresAtMs
    ? reauthorizationRequired("custody-expired")
    : { kind: "perform", context, progress: { kind: "read" } };

/** Progress `P` performed, its outcome the one of kind `O`: what the table's entry at (P, O) decides over. */
type AwaitingAt<P extends RedeemProgressKind, O> = {
  readonly context: RedeemContextOf[P];
  readonly progress: Extract<RedeemProgress, { readonly kind: P }>;
  readonly outcome: Extract<RedeemOutcomeOf[P], { readonly kind: O }>;
};

/**
 * One rule per entry of RedeemSuccessorTable, keyed by the table itself and
 * each typed by its own entry. Total and exact: every key is required, and
 * REDEEM_RULES is an object literal under this annotation, so a missing
 * (progress, outcome) pair fails to compile there and an extra one fails its
 * excess-property check. A rule naming another successor does not compile.
 */
type RedeemRules = {
  readonly [P in RedeemProgressKind]: {
    readonly [O in keyof RedeemSuccessorTable[P]]: (awaiting: AwaitingAt<P, O>) => RedeemSuccessorTable[P][O];
  };
};

/** absent and revoked read alike: the reason the custody state names. */
const unheld = ({ context, outcome }: { readonly context: RedeemContext; readonly outcome: UnheldCustody }): RedeemFaulted =>
  reauthorizationRequired(reauthorizationReasonOf(outcome, context.binding, context.nowMs));

/** Whatever the revoke answered, the redeem finishes with Entra's own refusal: its claims challenge is never dropped (ADR-0111). */
const refused = ({ progress: { refusal } }: { readonly progress: { readonly refusal: DelegatedGrantRefusal } }): RedeemFaulted =>
  faulted(refusal);

const REDEEM_RULES: RedeemRules = {
  read: {
    "store-failed": ({ outcome: { cause } }) => faulted({ kind: "unreachable", hop: "custody-store", cause }),
    absent: unheld,
    revoked: unheld,
    held: ({ context, outcome }) => ({ kind: "perform", context: { nowMs: context.nowMs }, progress: { kind: "open", held: outcome } }),
  },
  open: {
    unopenable: ({ progress: { held } }) =>
      // #73: the reason says what happened (a record is here, it cannot be opened); the log adds the kid it names, for the operator.
      reauthorizationRequired("custody-unopenable", [{ kind: "custody-unopenable", runId: held.binding.runId, kid: held.sealed.kid }]),
    opened: ({ context, progress: { held } }) => ({ kind: "perform", context, progress: { kind: "redeem", held } }),
  },
  redeem: {
    redeemed: () => GRANTED,
    "redeem-failed": ({ context, progress: { held }, outcome: { fault } }) =>
      match(fault)
        .returnType<RedeemSuccessorAt<"redeem", "redeem-failed">>()
        .with({ kind: "reauthorization-required", reason: "refused" }, (refusal) => ({
          kind: "perform",
          context,
          progress: { kind: "revoke", read: held, refusal },
        }))
        .otherwise((other) => faulted(other)),
  },
  revoke: {
    revoked: refused,
    "not-current": refused,
    "skipped-aborted": refused,
    "store-failed": ({ progress: { read, refusal }, outcome: { error } }) =>
      faulted(refusal, [{ kind: "custody-revocation-write-failed", runId: read.binding.runId, error }]),
  },
};

/** A performed progress `P` with any of its own outcomes: what row `P` decides over. */
type RowAwaiting<P extends RedeemProgressKind> = Extract<RedeemAwaiting, { readonly progress: { readonly kind: P } }>;

/** Row `P` as one function: any of P's own outcomes in, one of row P's entries out. */
type RedeemRow<P extends RedeemProgressKind> = (awaiting: RowAwaiting<P>) => RedeemSuccessorAt<P, RowAwaiting<P>["outcome"]["kind"]>;

/**
 * Row `P` of REDEEM_RULES, its rule looked up by the awaiting's outcome. The
 * one cast, on the outcome index alone: RedeemRules checks the row total and
 * exact, each rule typed by its own entry, and a RowAwaiting<P> carries only
 * P's own outcomes, so the lookup always lands on the rule for that outcome.
 * The compiler cannot correlate the outcome's kind with the one rule that
 * takes it (a correlated union), and widens a generic row's outcome kind to
 * every progress's, so the row is viewed as one function per outcome kind, keyed by
 * every kind; a RowAwaiting<P> only ever names one of P's own. The progress
 * needs no cast: decideRedeemStep matches it.
 */
const rowOf =
  <P extends RedeemProgressKind>(rules: RedeemRules[P]): RedeemRow<P> =>
  (awaiting) =>
    (rules as unknown as Readonly<Record<RedeemAwaiting["outcome"]["kind"], RedeemRow<P>>>)[awaiting.outcome.kind](awaiting);

const READ_ROW = rowOf<"read">(REDEEM_RULES.read);
const OPEN_ROW = rowOf<"open">(REDEEM_RULES.open);
const REDEEM_ROW = rowOf<"redeem">(REDEEM_RULES.redeem);
const REVOKE_ROW = rowOf<"revoke">(REDEEM_RULES.revoke);

/**
 * The outcome table: the row at the awaiting's progress, matched exhaustively,
 * then the rule at its outcome, so the answer is exactly RedeemSuccessorTable's
 * entry for them. The overload states that per awaiting (RedeemSuccessorOf);
 * the implementation answers the union of the rows' entries, which the
 * compiler cannot narrow by a generic awaiting, as transitionCustody cannot
 * for LC-1.
 */
export function decideRedeemStep<A extends RedeemAwaiting>(awaiting: A): RedeemSuccessorOf<A>;
export function decideRedeemStep(awaiting: RedeemAwaiting): RedeemSuccessorOf<RedeemAwaiting> {
  return match(awaiting)
    .with({ progress: { kind: "read" } }, READ_ROW)
    .with({ progress: { kind: "open" } }, OPEN_ROW)
    .with({ progress: { kind: "redeem" } }, REDEEM_ROW)
    .with({ progress: { kind: "revoke" } }, REVOKE_ROW)
    .exhaustive();
}

// ── Re-authorization: the Reestablished and the record rules of the fenced commit (IN-23) ──

/**
 * The held was sealed under another binding than custodyBindingOf(bound):
 * another run, agent, initiator or expiry. Its AAD is not the one the bound
 * authority derives, so the custody could never be opened under it.
 */
export type CustodyBindingMismatch = { readonly kind: "custody-binding-mismatch" };

/** The held's AAD is exactly the one `binding` derives: it opens under that binding and no other. */
const sealedUnder = (held: HeldFor, binding: CustodyBinding): boolean =>
  custodyAadTextOf(held.sealed.binding) === custodyAadTextOf(binding);

/**
 * The only Reestablished builder: a re-established authority and its
 * guard-checked custody, when that custody is sealed under the authority's own
 * binding. reestablishDelegation calls it over boundFromRenewal's bound and
 * transitionCustody's reestablish successor; nothing is written either way.
 */
export const parseReestablished = (
  bound: BoundAuthority<UserDelegatedAuthority>,
  held: HeldFor,
): Result<Reestablished, CustodyBindingMismatch> =>
  sealedUnder(held, custodyBindingOf(bound)) ? ok({ bound, held } as Reestablished) : err({ kind: "custody-binding-mismatch" });

/**
 * The run record markReauthorized read and parsed: the version the commit is
 * guarded on, the record's own authority (whose deadline the re-established
 * one must keep), the TTL every record write sets, and the run store's pure
 * encoding of the record under an authority.
 */
export type ReauthorizingRecord = {
  readonly version: RecordVersion;
  readonly authority: UserDelegatedAuthority;
  readonly ttlSec: RecordTtlSeconds;
  readonly encodeWith: (authority: UserDelegatedAuthority) => string;
};

/** Why a re-established authority cannot replace the record: every case writes nothing. */
export type ReauthorizedRecordRefusal =
  | Extract<ReauthorizationCommitFault, { readonly kind: "window-closed" | "invariant-violated" }>
  /** INV-8: the re-established authority names another run deadline than the record's. */
  | { readonly kind: "deadline-changed" };

/**
 * The re-authorized record to commit in place of `record.version`: the same
 * run, the same run deadline (INV-8), with ≥ 1 s of custody TTL at `nowMs`
 * and never outliving the record. That the custody is sealed under the
 * re-established authority's own binding is the Reestablished brand's
 * (parseReestablished, its only builder), not re-checked here.
 */
export const planReauthorizedRecord = (
  record: ReauthorizingRecord,
  reestablished: Reestablished,
  nowMs: EpochMs,
): Result<ReauthorizedRecord, ReauthorizedRecordRefusal> => {
  const { bound, held } = reestablished;
  const runId = record.version.runId;
  if (bound.runId !== runId || held.sealed.binding.runId !== runId) {
    return err({ kind: "invariant-violated", check: "run-mismatch" });
  }
  if (bound.authority.delegation.runDeadlineMs !== record.authority.delegation.runDeadlineMs) {
    return err({ kind: "deadline-changed" });
  }
  const custodyTtlSec = custodyTtlSecOf(held.sealed.binding.expiresAtMs, nowMs);
  if (custodyTtlSec < 1) return err({ kind: "window-closed" });
  if (custodyTtlSec > record.ttlSec) return err({ kind: "invariant-violated", check: "custody-outlives-record" });
  /** The frozen ReauthorizedRecord carries the TTL unbranded. */
  const ttlSec: number = record.ttlSec;
  return ok({ version: record.version, value: record.encodeWith(bound.authority), ttlSec } as ReauthorizedRecord);
};
