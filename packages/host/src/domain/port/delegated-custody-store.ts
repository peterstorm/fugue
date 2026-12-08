/**
 * The DelegatedCustodyStore port's shared half. The port type itself is CT-3's
 * (`DelegatedCustodyStore` in delegated-custody-contract.ts, declared once
 * there); this module is what every implementation of it shares, so the Redis
 * store and the in-memory test fake cannot drift apart (D2):
 *
 *   - the key: `fugue:<tenant>:authority:custody:<runId>`, under the tenant's
 *     keyspace, so tenant purge reclaims it;
 *   - the record at rest: `{kind: "held", sealed: {kid, iv, ciphertext}}` or
 *     `{kind: "revoked", reason: "refused"}`. Ciphertext only: no plaintext
 *     and no binding field is stored, the binding being the seal's AAD and the
 *     key's source (FR-017, FR-022);
 *   - the read: stored bytes parsed back to a CustodyRead. The one builder of
 *     CustodyVersion and HeldRead, which every store's get calls, pairing the
 *     bytes read with the binding they were read under (IN-17);
 *   - the two writes, as the store primitives take them: establishment (SET NX
 *     with a whole-second TTL) and revocation (set-if-value on the bytes read,
 *     with a whole-millisecond TTL that ends at or before the binding's expiry);
 *   - the re-authorization commit's decision (decideReauthorizationCommit): the
 *     record and the custody in one write guarded on the record bytes read, or
 *     the refusal that writes nothing.
 *
 * Pure: no I/O, no clock. Each store performs the write atomically itself.
 */

import { err, ok, type Result, type RunId } from "@fuguejs/framework";
import { match } from "ts-pattern";
import { z } from "zod";
import { custodyTtlSecOf } from "../delegated-custody.js";
import type {
  CustodyBinding,
  CustodyRead,
  CustodySuccessor,
  CustodyVersion,
  HeldFor,
  HeldRead,
  ReauthorizationCommitFault,
  ReauthorizedRecord,
  Reestablished,
} from "../delegated-custody-contract.js";
import { internalInvariantViolated, type HostError } from "../host-error.js";
import type { Brand, EpochMs } from "../run-authority-contract.js";
import type { TenantId } from "../tenant-id.js";
import type { RedisGuardedWrite, RedisValueGuard } from "../../ports.js";

export const custodyKeyOf = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:authority:custody:${runId}`;

/** The at-rest bytes of a custody successor: the sealed credential's fields alone, or the revoked marker. */
export const encodeCustody = (successor: CustodySuccessor): string =>
  match(successor)
    .with({ kind: "held" }, ({ sealed: { credential } }) =>
      JSON.stringify({ kind: "held", sealed: { kid: credential.kid, iv: credential.iv, ciphertext: credential.ciphertext } }),
    )
    .with({ kind: "revoked" }, ({ reason }) => JSON.stringify({ kind: "revoked", reason }))
    .exhaustive();

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

const custodyAtRestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("held"),
    sealed: z.strictObject({ kid: z.string().min(1), iv: base64url, ciphertext: base64url }),
  }),
  z.strictObject({ kind: z.literal("revoked"), reason: z.literal("refused") }),
]);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * The record under binding.runId as a store read it: no bytes → absent (a
 * missing key, or one past its TTL); a held record carries the exact bytes
 * read as its version, never a re-encoding. Bytes of any other shape are a
 * defect named by run id alone.
 */
export const readCustody = (binding: CustodyBinding, raw: string | undefined): Result<CustodyRead, HostError> => {
  if (raw === undefined) return ok({ kind: "absent" });
  const parsed = custodyAtRestSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    return err(internalInvariantViolated("custody record at rest is not a sealed credential or a revoked marker", { runId: binding.runId }));
  }
  return match(parsed.data)
    .with({ kind: "revoked" }, ({ reason }): Result<CustodyRead, HostError> => ok({ kind: "revoked", reason }))
    .with({ kind: "held" }, ({ sealed }) => {
      const version = { runId: binding.runId, raw } as CustodyVersion;
      return ok({ kind: "held", sealed, version, binding } as HeldRead);
    })
    .exhaustive();
};

/** Establishment's SET NX: the sealed bytes under the binding's run key, for custodyTtlSecOf whole seconds. */
export type CustodyEstablishment = { readonly key: string; readonly value: string; readonly expiresInSec: number };

/**
 * What `put(held, nowMs)` writes. Under one second to the binding expiry is a
 * defect, not a write: transitionCustody's guard already refused it at the
 * establishment instant, which is the instant put is given.
 */
export const establishmentOf = (tenant: TenantId, held: HeldFor, nowMs: EpochMs): Result<CustodyEstablishment, HostError> => {
  const { binding } = held.sealed;
  const expiresInSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  return expiresInSec < 1
    ? err(internalInvariantViolated("custody establishment past its binding expiry", { runId: binding.runId }))
    : ok({ key: custodyKeyOf(tenant, binding.runId), value: encodeCustody(held), expiresInSec });
};

/** The revoked marker's TTL: a whole number of milliseconds, at least 1, as Redis's PX takes it. Built only by revocationOf. */
type RevocationTtlMs = Brand<number, "RevocationTtlMs">;

/** Revocation's set-if-value: the revoked marker in place of exactly the bytes read, expiring by the binding's expiry. */
export type CustodyRevocation = {
  readonly key: string;
  readonly expected: string;
  readonly value: string;
  readonly expiresInMs: RevocationTtlMs;
};

/**
 * What `revoke(read, nowMs)` writes, key and expiry from the read's own
 * binding. The one revoke expiry rule every store shares: the time left to the
 * binding expiry, floored to whole milliseconds (an expiry may fall between
 * them, a JWT NumericDate's), so the marker never outlives the binding. Under
 * one whole millisecond left is not-current, nothing written: the record read
 * has expired by then or is in its last millisecond (its whole-second TTL never
 * outlives the binding), and a redeem reads not-current as it reads revoked.
 * A remainder that is not a finite whole number of at least 1 (a NaN or an
 * infinity forged past epochMsOf) fails closed the same way: no marker that
 * never expires, no TTL Redis would refuse.
 */
export const revocationOf = (tenant: TenantId, read: HeldRead, nowMs: EpochMs): Result<CustodyRevocation, "not-current"> => {
  const expiresInMs = Math.floor(read.binding.expiresAtMs - nowMs);
  return Number.isFinite(expiresInMs) && expiresInMs >= 1
    ? ok({
        key: custodyKeyOf(tenant, read.binding.runId),
        expected: read.version.raw,
        value: encodeCustody({ kind: "revoked", reason: "refused" }),
        expiresInMs: expiresInMs as RevocationTtlMs,
      })
    : err("not-current");
};

/** The re-authorization commit's one guarded write, as setAllIfValues takes it: the record bytes read, then the record and the custody. */
export type ReauthorizationCommitWrite = {
  readonly guards: readonly [RedisValueGuard, ...RedisValueGuard[]];
  readonly writes: readonly [RedisGuardedWrite, ...RedisGuardedWrite[]];
};

/** Why the commit writes nothing before asking the store anything: every ReauthorizationCommitFault but store-failed. */
export type ReauthorizationCommitRefusal = Exclude<ReauthorizationCommitFault, { readonly kind: "store-failed" }>;

/**
 * What the commit's decision reads of a Reestablished: the re-established
 * authority's run id and its guard-checked custody, nothing else. Derived from
 * CT-3's Reestablished, so a Reestablished is one as it stands and the commit
 * hands its proof over unchanged.
 */
export type ReestablishedCustody = {
  readonly bound: Pick<Reestablished["bound"], "runId">;
  readonly held: Reestablished["held"];
};

/**
 * What the re-authorization commit (createReauthorizationCommit) writes, or
 * why it writes nothing. A held or a bound of another run than the record's
 * is run-mismatch; under one second of custody left at `nowMs` is
 * window-closed (IN-13); custody outliving the record is
 * custody-outlives-record. Otherwise the one write: guarded on the record
 * bytes read (never a re-encoding), the re-authorized record at its TTL, then
 * the re-established custody at custodyTtlSecOf(binding expiry, nowMs).
 */
export const decideReauthorizationCommit = (
  tenant: TenantId,
  record: ReauthorizedRecord,
  { bound, held }: ReestablishedCustody,
  nowMs: EpochMs,
): Result<ReauthorizationCommitWrite, ReauthorizationCommitRefusal> => {
  const { runId, key, raw } = record.version;
  const { binding } = held.sealed;
  if (bound.runId !== runId || binding.runId !== runId) return err({ kind: "invariant-violated", check: "run-mismatch" });
  const custodyTtlSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  if (custodyTtlSec < 1) return err({ kind: "window-closed" });
  if (custodyTtlSec > record.ttlSec) return err({ kind: "invariant-violated", check: "custody-outlives-record" });
  return ok({
    guards: [{ key, expectedValue: raw }],
    writes: [
      { key, value: record.value, opts: { expiresInSec: record.ttlSec } },
      { key: custodyKeyOf(tenant, runId), value: encodeCustody(held), opts: { expiresInSec: custodyTtlSec } },
    ],
  });
};
