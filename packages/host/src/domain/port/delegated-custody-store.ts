/**
 * What every DelegatedCustodyStore implementation shares, so the Redis store
 * and the in-memory fake cannot drift apart (D2): the key (under the tenant's
 * keyspace, so tenant purge reclaims it), the record at rest, the read, the two
 * writes and the re-authorization commit's decision. Ciphertext only at rest:
 * the binding is the seal's AAD and the key's source (FR-017, FR-022). Each
 * store performs the write atomically itself.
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
  RecordVersion,
  Reestablished,
} from "../delegated-custody-contract.js";
import { internalInvariantViolated, type HostError } from "../host-error.js";
import type { Brand, EpochMs } from "../primitives.js";
import type { TenantId } from "../tenant-id.js";

export const custodyKeyOf = (tenant: TenantId, runId: RunId): string => `fugue:${tenant}:authority:custody:${runId}`;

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
 * The one builder of CustodyVersion and HeldRead (IN-17). A held record carries
 * the exact bytes read as its version, never a re-encoding; bytes of any other
 * shape are a defect named by run id alone.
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

/** Establishment's SET NX. */
export type CustodyEstablishment = { readonly key: string; readonly value: string; readonly expiresInSec: number };

/**
 * Under one second to the binding expiry is a defect: transitionCustody's guard
 * already refused it at the same instant.
 */
export const establishmentOf = (tenant: TenantId, held: HeldFor, nowMs: EpochMs): Result<CustodyEstablishment, HostError> => {
  const { binding } = held.sealed;
  const expiresInSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  return expiresInSec < 1
    ? err(internalInvariantViolated("custody establishment past its binding expiry", { runId: binding.runId }))
    : ok({ key: custodyKeyOf(tenant, binding.runId), value: encodeCustody(held), expiresInSec });
};

/** Whole milliseconds ≥ 1, as Redis's PX takes it. */
type RevocationTtlMs = Brand<number, "RevocationTtlMs">;

/** The revoked marker in place of exactly the bytes read, expiring by the binding's expiry. */
export type CustodyRevocation = {
  readonly key: string;
  readonly expected: string;
  readonly value: string;
  readonly expiresInMs: RevocationTtlMs;
};

/**
 * Key and expiry from the read's own binding: the time left to the binding
 * expiry, floored to whole milliseconds (an expiry may fall between them), so
 * the marker never outlives the binding. Under one millisecond left is
 * not-current, nothing written: the record has expired by then, and a redeem
 * reads not-current as it reads revoked. A non-finite remainder fails closed
 * the same way: no marker that never expires, no TTL Redis would refuse.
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

/** Bytes at rest and how long the store keeps them. */
export type ExpiringBytes = { readonly value: string; readonly expiresInSec: number };

/**
 * The commit's one write, all or nothing: the record in place of exactly the
 * bytes `replaces` read, and the run's custody beside it. Each store names its
 * own keys and performs it atomically.
 */
export type ReauthorizationCommit = {
  readonly replaces: RecordVersion;
  readonly record: ExpiringBytes;
  readonly custody: ExpiringBytes;
};

/** Why the commit writes nothing before asking the store anything. */
export type ReauthorizationCommitRefusal = Exclude<ReauthorizationCommitFault, { readonly kind: "store-failed" }>;

/** What the commit's decision reads of a Reestablished; a Reestablished is one as it stands. */
export type ReestablishedCustody = {
  readonly bound: Pick<Reestablished["bound"], "runId">;
  readonly held: Reestablished["held"];
};

/**
 * The one write is guarded on the record bytes read (never a re-encoding): the
 * re-authorized record at its TTL, then the custody. Under one second of
 * custody left is window-closed (IN-13).
 */
export const decideReauthorizationCommit = (
  record: ReauthorizedRecord,
  { bound, held }: ReestablishedCustody,
  nowMs: EpochMs,
): Result<ReauthorizationCommit, ReauthorizationCommitRefusal> => {
  const { runId } = record.version;
  const { binding } = held.sealed;
  if (bound.runId !== runId || binding.runId !== runId) return err({ kind: "invariant-violated", check: "run-mismatch" });
  const custodyTtlSec = custodyTtlSecOf(binding.expiresAtMs, nowMs);
  if (custodyTtlSec < 1) return err({ kind: "window-closed" });
  if (custodyTtlSec > record.ttlSec) return err({ kind: "invariant-violated", check: "custody-outlives-record" });
  return ok({
    replaces: record.version,
    record: { value: record.value, expiresInSec: record.ttlSec },
    custody: { value: encodeCustody(held), expiresInSec: custodyTtlSec },
  });
};
