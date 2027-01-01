/**
 * The tenant-scoped wakeup queue's data (ADR-0145): where a queue's wakeups are
 * kept, what one is, and when a failed one is tried again. Pure: the Redis
 * commands are `redis-wakeup-queue.ts`'s.
 *
 * Both keys are under `fugue:<tenant>:`, so a worker's per-tenant ACL
 * (`buildAclSpec`) covers its queue and `purgeTenantKeyspace` reclaims it.
 */

import { z } from "zod";
import { ok, err } from "@fuguejs/framework";
import type { Result } from "@fuguejs/framework";
import type { TenantId } from "../../domain/tenant.js";

/** `ready`: a list, taken from the right. `delayed`: a sorted set, scored by when each is due (epoch ms). */
export type WakeupQueueKeys = { readonly ready: string; readonly delayed: string };

export const wakeupQueueKeys = (tenant: TenantId, queueName: string): WakeupQueueKeys => {
  const base = `fugue:${tenant}:hitl:wakeup:${queueName}`;
  return { ready: `${base}:ready`, delayed: `${base}:delayed` };
};

/** One wakeup: the producer's data, and which of its attempts this is. */
export type WakeupEnvelope = {
  readonly jobId: string;
  readonly data: { readonly state: unknown; readonly context: unknown };
  readonly attempt: number;
  readonly maxAttempts: number;
};

const attemptCount = z.number().int().min(1);

const WakeupEnvelopeSchema = z
  .object({
    jobId: z.string().min(1),
    data: z.object({ state: z.unknown(), context: z.unknown() }).strict(),
    attempt: attemptCount,
    maxAttempts: attemptCount,
  })
  .strict()
  .refine((envelope) => envelope.attempt <= envelope.maxAttempts, { message: "attempt exceeds maxAttempts" });

export const encodeWakeupEnvelope = (envelope: WakeupEnvelope): string => JSON.stringify(envelope);

/** A stored wakeup, or why it is not one. The reason names no data. */
export const parseWakeupEnvelope = (raw: string): Result<WakeupEnvelope, string> => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return err("a stored wakeup is not JSON");
  }
  const parsed = WakeupEnvelopeSchema.safeParse(json);
  if (!parsed.success) return err(`a stored wakeup is malformed: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const { jobId, data, attempt, maxAttempts } = parsed.data;
  return ok({ jobId, data: { state: data.state, context: data.context }, attempt, maxAttempts });
};

/** The same wakeup, one attempt later. */
export const nextAttemptOf = (envelope: WakeupEnvelope): WakeupEnvelope => ({ ...envelope, attempt: envelope.attempt + 1 });

const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 15_000;

/** How long after a failed attempt the next is tried: doubling from half a second, at most fifteen. */
export const retryBackoffMs = (failedAttempt: number): number =>
  Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failedAttempt - 1), MAX_RETRY_MS);
