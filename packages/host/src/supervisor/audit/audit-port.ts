/**
 * The audit trail for tenant lifecycle operations (multi-tenant spec FR-028,
 * SC-008): the record type and the port; sinks live in `audit-sink-log-redis.ts`.
 * A record names exactly one tenant (multi-tenant spec FR-041) and records refused
 * attempts too.
 */

import type { TenantId } from "../../domain/tenant.js";

declare const __rawAttemptedTenantIdBrand: unique symbol;

/**
 * A tenant id attempted at the admin boundary that did not pass `TENANT_ID_REGEX`.
 * Recorded (bounded) for the trail only; it never routes, keys or becomes an ACL
 * pattern, so it is not a `TenantId`.
 */
export type RawAttemptedTenantId = string & { readonly [__rawAttemptedTenantIdBrand]: void };

/** The input is attacker-influenced; unbounded it could bloat the trail or a log line. */
const MAX_RAW_ATTEMPTED_TENANT_ID_LEN = 128;

/** `X-Fugue-Actor` is caller-supplied too: bound it to the same extent as a refused id. */
const MAX_ACTOR_LABEL_LEN = 128;

/**
 * Replace control characters 1:1 with U+FFFD, then bound to `maxLen` code units
 * (the trailing `…` counts toward the bound) without leaving a lone high surrogate.
 */
const boundedSanitizedText = (raw: string, maxLen: number): string => {
  const sanitized = raw.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "\uFFFD");
  if (sanitized.length <= maxLen) return sanitized;
  let end = maxLen - 1;
  const lastRetained = sanitized.charCodeAt(end - 1);
  if (lastRetained >= 0xd800 && lastRetained <= 0xdbff) end -= 1;
  return `${sanitized.slice(0, end)}…`;
};

/** A `RawAttemptedTenantId` only for a refusal logged before the id parsed. */
export type AuditTenantRef = TenantId | RawAttemptedTenantId;

/**
 * The single producer of `RawAttemptedTenantId`. Control characters (C0, DEL, C1:
 * CR, LF, NUL, terminal escapes) each become one U+FFFD so a crafted segment cannot
 * inject a log line or escape sequence. The result is then bounded to at most
 * `MAX_RAW_ATTEMPTED_TENANT_ID_LEN` code units, the trailing `…` counting toward
 * the bound, and a cut never leaves a lone high surrogate.
 */
export const rawAttemptedTenantId = (raw: string): RawAttemptedTenantId =>
  boundedSanitizedText(raw, MAX_RAW_ATTEMPTED_TENANT_ID_LEN) as RawAttemptedTenantId;

/**
 * The audit label from an `X-Fugue-Actor` header, sanitized and bounded (or
 * absent): control characters are replaced and the text is capped so an
 * attacker cannot inject log lines or bloat the trail and Redis stream (#230).
 */
export const auditActorLabelOf = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.length === 0) return undefined;
  return boundedSanitizedText(raw, MAX_ACTOR_LABEL_LEN);
};

export type AuditAction = "register" | "deregister" | "reconfigure";

/**
 * Whether the audited operation took effect.
 *   - `succeeded`: the op completed in full.
 *   - `refused`: an authz denial or fail-closed rejection; the trail records
 *     attempts, not just successes (multi-tenant spec SC-008).
 *   - `partial`: the primary transition landed but a follow-on side effect failed
 *     (e.g. deregister tombstoned but the evict or token-revoke half failed); a
 *     `detail` names the half, never `succeeded` (multi-tenant spec FR-029, SC-008).
 */
export type AuditOutcome = "succeeded" | "refused" | "partial";

/** The admin lifecycle API is admin-token only (multi-tenant spec FR-026). */
export interface AuditActor {
  readonly kind: "admin";
  /** Non-secret operator label (e.g. an `X-Fugue-Actor` header). Never a token. */
  readonly label?: string;
}

/** The four fields multi-tenant spec FR-028 requires are non-optional, so omitting one is unrepresentable. */
export interface AuditRecord {
  readonly actor: AuditActor;
  /** UNIX millis, stamped by the caller from an injected clock. */
  readonly timestamp: number;
  /** The single tenant acted on; names no other tenant. */
  readonly tenant: AuditTenantRef;
  readonly action: AuditAction;
  readonly outcome: AuditOutcome;
  /** Optional non-secret detail (e.g. "non-admin token", "tenant-unknown"). */
  readonly detail?: string;
}

export const auditRecord = (input: {
  readonly actor: AuditActor;
  readonly timestamp: number;
  readonly tenant: AuditTenantRef;
  readonly action: AuditAction;
  readonly outcome: AuditOutcome;
  readonly detail?: string;
}): AuditRecord => {
  const label = auditActorLabelOf(input.actor.label);
  return {
    actor: { kind: input.actor.kind, ...(label !== undefined ? { label } : {}) },
    timestamp: input.timestamp,
    tenant: input.tenant,
    action: input.action,
    outcome: input.outcome,
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
  };
};

/** Must not throw: a failing sink degrades by logging, never by crashing the request path. */
export interface AuditPort {
  readonly record: (rec: AuditRecord) => Promise<void>;
}
