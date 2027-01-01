/**
 * The `X-Fugue-Tenant` header contract: how the supervisor signs a routed
 * tenant onto a proxied request and how a worker may verify it. Both sides
 * import these functions so they cannot drift.
 *
 *   header value : `<tenantId>.<hmacHex>`
 *   hmacHex      : hex( HMAC-SHA256( key = workerKey, message = tenantId ) )
 *   workerKey    : hex( HMAC-SHA256( key = FUGUE_SUPERVISOR_HMAC_KEY, message = "fugue-worker-hmac|" + tenantId ) )
 *
 * The supervisor holds `FUGUE_SUPERVISOR_HMAC_KEY` and gives each worker only
 * its own `workerKey` (`deriveWorkerHmacKey`), so a worker that is taken over
 * cannot sign a header another tenant's worker accepts (#229).
 *
 * Security (FR-007, defense-in-depth): the primary per-tenant boundary is the
 * worker's 0600 Unix socket. This header is a secondary check — fail-closed on
 * mismatch, but optional: with no HMAC key configured the worker relies on
 * socket isolation alone.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { TenantId } from "./tenant.js";

export const TENANT_HEADER_NAME = "X-Fugue-Tenant" as const;

/** The key one tenant's worker verifies with, derived from the supervisor's. */
export const deriveWorkerHmacKey = (supervisorKey: string, tenantId: TenantId): string =>
  createHmac("sha256", supervisorKey).update(`fugue-worker-hmac|${tenantId}`, "utf8").digest("hex");

const tenantHmacHex = (hmacKey: string, tenantId: TenantId): string =>
  createHmac("sha256", hmacKey).update(tenantId, "utf8").digest("hex");

/**
 * Supervisor side. Takes a branded `TenantId` because the verifier splits on the
 * first `.`, which is unambiguous only because `TENANT_ID_REGEX` forbids `.`.
 */
export const signTenantHeader = (hmacKey: string, tenantId: TenantId): string =>
  `${tenantId}.${tenantHmacHex(hmacKey, tenantId)}`;

/** Every non-`ok` case is fail-closed; the kinds keep the reasons apart. */
export type TenantHeaderVerification =
  | { readonly kind: "ok" }
  | { readonly kind: "absent" }
  /** No `.` separator, or an empty id or hmac. */
  | { readonly kind: "malformed" }
  | { readonly kind: "tenant-mismatch" }
  | { readonly kind: "bad-signature" };

/**
 * Worker side: verify a presented header against the worker's bound tenant. The
 * explicit tenant-id check is belt-and-braces over the HMAC (which signs the id)
 * and gives a precise reason.
 */
export const verifyTenantHeader = (
  hmacKey: string,
  boundTenantId: TenantId,
  headerValue: string | undefined,
): TenantHeaderVerification => {
  if (headerValue === undefined) return { kind: "absent" };

  const dot = headerValue.indexOf(".");
  if (dot <= 0 || dot === headerValue.length - 1) return { kind: "malformed" };

  const presentedId = headerValue.slice(0, dot);
  const presentedHmac = headerValue.slice(dot + 1);

  if (presentedId !== boundTenantId) return { kind: "tenant-mismatch" };

  const expectedHmac = tenantHmacHex(hmacKey, boundTenantId);
  // Constant-time compare; timingSafeEqual needs equal lengths.
  const a = Buffer.from(presentedHmac, "utf8");
  const b = Buffer.from(expectedHmac, "utf8");
  if (a.length !== b.length) return { kind: "bad-signature" };
  return timingSafeEqual(a, b) ? { kind: "ok" } : { kind: "bad-signature" };
};
