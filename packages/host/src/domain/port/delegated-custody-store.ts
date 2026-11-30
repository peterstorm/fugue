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
 *     expiring at the binding's expiry).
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
} from "../delegated-custody-contract.js";
import { internalInvariantViolated, type HostError } from "../host-error.js";
import type { EpochMs } from "../run-authority-contract.js";
import type { TenantId } from "../tenant-id.js";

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

/** Revocation's set-if-value: the revoked marker in place of exactly the bytes read, expiring at the binding's expiry. */
export type CustodyRevocation = {
  readonly key: string;
  readonly expected: string;
  readonly value: string;
  readonly expiresInMs: number;
};

/**
 * What `revoke(read, nowMs)` writes, key and expiry from the read's own
 * binding. Once the binding expiry has passed, the record read cannot still be
 * live (its TTL never outlives the binding), so there is nothing current to
 * revoke.
 */
export const revocationOf = (tenant: TenantId, read: HeldRead, nowMs: EpochMs): Result<CustodyRevocation, "not-current"> => {
  const expiresInMs = read.binding.expiresAtMs - nowMs;
  return expiresInMs <= 0
    ? err("not-current")
    : ok({
        key: custodyKeyOf(tenant, read.binding.runId),
        expected: read.version.raw,
        value: encodeCustody({ kind: "revoked", reason: "refused" }),
        expiresInMs,
      });
};
