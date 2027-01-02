/**
 * DecisionStore adapter (ADR-0060), Redis. Tracks per `(runId, nodeId)` gate
 * whether it is pending (so a resume-then-re-park loop notifies only once) and
 * the human's decision (so a resume resolves the gate).
 *
 * Key layout, tenant-prefixed (AD-4 / FR-013 / SC-001):
 *   fugue:<tenant>:hitl:pending:<runId>␟<nodeId>    →  "notification-required:<opening>" | "notified:<opening>"
 *   fugue:<tenant>:hitl:reviewtext:<runId>␟<nodeId> →  JSON { opening, text } (ADR-0148)
 *   fugue:<tenant>:hitl:decision:<runId>␟<nodeId>   →  JSON HitlDecision (FR-028)
 *
 * The decision is one value written whole by one conditional create guarded
 * on the pending marker (AD-9), so an accepted decision never lacks its approver.
 *
 * Security (AD-4 / FR-013 / SC-001): the store is bound to one `TenantId`;
 * under the per-tenant Redis ACL (`~fugue:<tenant>:*`) it cannot name another
 * tenant's gates.
 */

import { z } from "zod";
import { match } from "ts-pattern";
import { fromJson, ok, err, safeErrorMessage } from "@fuguejs/framework";
import type { Result, RunId, NodeId, HumanAction } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId } from "../../domain/tenant.js";
import type { HitlRedisPort, LogPort } from "../../ports.js";
import type { DecisionStorePort, PendingReview } from "../ports.js";
import { parseReviewOpening } from "../types.js";
import type { DecidedAction, HitlDecision, ResolvePendingResult, ReviewOpening } from "../types.js";
import { logWithoutThrowing } from "../../diagnostic-logging.js";
import { serializeLossless } from "./lossless-json.js";
import { DecidedAtMsSchema, NodeIdSchema, persistedPerChannel } from "./persisted-approval.js";

/**
 * A persisted `HumanAction`, parsed (it drives the exhaustive transition match
 * on resume). Strict and with no `actor` (a `DecidedAction`): the decision's
 * approver (FR-028) is the one statement of who decided, so a stored action
 * naming its own actor is corrupt.
 */
const HumanActionSchemaDefinition = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("approve") }),
  z.strictObject({ kind: z.literal("approve-with-edit"), newOutput: z.unknown() }),
  z.strictObject({ kind: z.literal("reject"), reason: z.string() }),
  z.strictObject({ kind: z.literal("reroute"), targetNodeId: NodeIdSchema, reason: z.string().optional() }),
]);
type MissingHumanActionKind = Exclude<
  HumanAction["kind"],
  z.output<typeof HumanActionSchemaDefinition>["kind"]
>;
type ExhaustiveHumanActionSchema = [MissingHumanActionKind] extends [never]
  ? z.ZodType<DecidedAction>
  : never;
const HumanActionSchema: ExhaustiveHumanActionSchema = HumanActionSchemaDefinition;

/** The persisted decision (FR-028): one strict object per channel. */
const StoredDecisionSchema: z.ZodType<HitlDecision> = persistedPerChannel({ action: HumanActionSchema, decidedAtMs: DecidedAtMsSchema });

/** A stored decision that is not one whole `HitlDecision`: never delivered, never resumed on. */
export type StoredDecisionCorrupt = { readonly kind: "stored-decision-corrupt"; readonly issues: readonly string[] };

export const parseStoredDecision = (raw: unknown): Result<HitlDecision, StoredDecisionCorrupt> => {
  const parsed = StoredDecisionSchema.safeParse(raw);
  return parsed.success
    ? ok(parsed.data)
    : err({ kind: "stored-decision-corrupt", issues: parsed.error.issues.map((issue) => issue.message) });
};

const serializeDecision = (decision: HitlDecision): Result<string, HostError> =>
  serializeLossless(decision, {
    operation: "serializeDecision",
    root: "decision",
    subject: "decision",
    schema: StoredDecisionSchema,
  });

/**
 * Composite-key separator: U+001F is outside the id alphabet (`:` is inside
 * it), so the two-part key is injective; unlike NUL it keeps keys grep-friendly.
 */
const KEY_SEP = "\x1f";

const pendingKey = (tenant: TenantId, runId: RunId, nodeId: NodeId): string => `fugue:${tenant}:hitl:pending:${runId}${KEY_SEP}${nodeId}`;
const reviewTextKey = (tenant: TenantId, runId: RunId, nodeId: NodeId): string => `fugue:${tenant}:hitl:reviewtext:${runId}${KEY_SEP}${nodeId}`;
const decisionKey = (tenant: TenantId, runId: RunId, nodeId: NodeId): string => `fugue:${tenant}:hitl:decision:${runId}${KEY_SEP}${nodeId}`;

interface RedisDecisionStoreConfig {
  /** TTL applied to pending/decision keys, in seconds: at least the run's own (`runRetentionSecOf`). */
  readonly ttlSec: number;
}

const PENDING_KINDS = ["notification-required", "notified"] as const satisfies readonly PendingReview["kind"][];

const markerOf = (kind: PendingReview["kind"], opening: ReviewOpening): string => `${kind}:${opening}`;

const parsePendingReview = (raw: string, runId: RunId, nodeId: NodeId): Result<PendingReview, HostError> => {
  const kind = PENDING_KINDS.find((candidate) => raw.startsWith(`${candidate}:`));
  const opening = parseReviewOpening(kind === undefined ? undefined : raw.slice(kind.length + 1));
  return kind !== undefined && opening.ok
    ? ok({ kind, opening: opening.value })
    : err({ kind: "internal-invariant-violated", message: `corrupt pending-review marker for '${runId}/${nodeId}'`, context: { runId, nodeId } });
};

interface GateKeyspace {
  readonly redis: HitlRedisPort;
  readonly tenant: TenantId;
  readonly expiry: { readonly expiresInSec: number };
  readonly logger: LogPort | undefined;
}

const corruptDecision = (
  { logger }: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  diagnostic: string,
  error: string,
): Result<never, HostError> => {
  logWithoutThrowing(logger, "error", diagnostic, { runId, nodeId, error });
  return err({ kind: "internal-invariant-violated", message: `corrupt decision for '${runId}/${nodeId}'`, context: {} });
};

const StoredReviewTextSchema = z.strictObject({ opening: z.string().min(1), text: z.string() });

const corruptReviewText = (
  { logger }: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  diagnostic: string,
  error: string,
): Result<never, HostError> => {
  logWithoutThrowing(logger, "error", diagnostic, { runId, nodeId, error });
  return err({ kind: "internal-invariant-violated", message: `corrupt review text for '${runId}/${nodeId}'`, context: {} });
};

/** The reviewer's text for `opening`, parsed; `ok(null)` when none is stored for that opening. */
const readReviewText = async (
  keyspace: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  opening: ReviewOpening,
): Promise<Result<string | null, HostError>> => {
  const res = await keyspace.redis.get(reviewTextKey(keyspace.tenant, runId, nodeId));
  if (!res.ok) return err(res.error);
  if (res.value === null) return ok(null);
  let raw: unknown;
  try {
    raw = fromJson(res.value);
  } catch (e) {
    return corruptReviewText(keyspace, runId, nodeId, "hitl: corrupt review text in store (malformed or non-canonical serialization)", safeErrorMessage(e));
  }
  const parsed = StoredReviewTextSchema.safeParse(raw);
  const parsedOpening = parsed.success ? parseReviewOpening(parsed.data.opening) : undefined;
  if (!parsed.success || !parsedOpening?.ok) {
    return corruptReviewText(
      keyspace, runId, nodeId, "hitl: corrupt review text in store (invalid shape)",
      parsed.success ? "opening is invalid" : parsed.error.issues.map((issue) => issue.message).join("; "),
    );
  }
  return ok(parsedOpening.value === opening ? parsed.data.text : null);
};

/** Store the text under the gate, only while its pending marker is still in `opening`. */
const writeReviewText = async (
  keyspace: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  opening: ReviewOpening,
  text: string,
): Promise<Result<void, HostError>> => {
  const encoded = serializeLossless(
    { opening: opening as string, text },
    { operation: "serializeReviewText", root: "reviewText", subject: "review text", schema: StoredReviewTextSchema },
  );
  if (!encoded.ok) return encoded;
  const written = await keyspace.redis.setIfValue(
    pendingKey(keyspace.tenant, runId, nodeId),
    markerOf("notification-required", opening),
    reviewTextKey(keyspace.tenant, runId, nodeId),
    encoded.value,
    keyspace.expiry,
  );
  if (!written.ok) return err(written.error);
  return written.value
    ? ok(undefined)
    : err({ kind: "internal-invariant-violated", message: `review text store lost its opening for '${runId}/${nodeId}'`, context: { runId, nodeId } });
};

/** The gate's stored decision, parsed whole; `ok(null)` when none is recorded. */
const readDecision = async (
  keyspace: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
): Promise<Result<HitlDecision | null, HostError>> => {
  const res = await keyspace.redis.get(decisionKey(keyspace.tenant, runId, nodeId));
  if (!res.ok) return err(res.error);
  if (res.value === null) return ok(null);
  let raw: unknown;
  try {
    raw = fromJson(res.value);
  } catch (e) {
    return corruptDecision(keyspace, runId, nodeId, "hitl: corrupt decision in store (malformed or non-canonical serialization)", safeErrorMessage(e));
  }
  const parsed = parseStoredDecision(raw);
  if (!parsed.ok) return corruptDecision(keyspace, runId, nodeId, "hitl: corrupt decision in store (invalid shape)", parsed.error.issues.join("; "));
  return ok(parsed.value);
};

/** Create the gate's pending marker once (`SET NX`), or read the one already there. */
const preparePending = async (
  { redis, tenant, expiry }: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
): Promise<Result<PendingReview, HostError>> => {
  const key = pendingKey(tenant, runId, nodeId);
  for (;;) {
    const opening = crypto.randomUUID() as string as ReviewOpening;
    const created = await redis.setNx(key, markerOf("notification-required", opening), expiry);
    if (!created.ok) return err(created.error);
    if (created.value) return ok({ kind: "notification-required", opening });

    const existing = await redis.get(key);
    if (!existing.ok) return err(existing.error);
    // A concurrent post-commit clear can remove the marker between SET NX
    // and GET. Retry creation rather than returning an impossible state.
    if (existing.value === null) continue;
    return parsePendingReview(existing.value, runId, nodeId);
  }
};

const getOpening = async ({ redis, tenant }: GateKeyspace, runId: RunId, nodeId: NodeId): Promise<Result<ReviewOpening | null, HostError>> => {
  const marker = await redis.get(pendingKey(tenant, runId, nodeId));
  if (!marker.ok) return err(marker.error);
  if (marker.value === null) return ok(null);
  const pending = parsePendingReview(marker.value, runId, nodeId);
  return pending.ok ? ok(pending.value.opening) : pending;
};

/** Mark the gate notified, only while it is still in `opening` (compare-and-set). */
const markNotified = (
  { redis, tenant, expiry }: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  opening: ReviewOpening,
): Promise<Result<boolean, HostError>> => {
  const key = pendingKey(tenant, runId, nodeId);
  return redis.setIfValue(key, markerOf("notification-required", opening), key, markerOf("notified", opening), expiry);
};

/** Publish the whole decision, first writer wins, at a gate still pending (AD-9), in `opening` when one is named. */
const resolvePending = async (
  keyspace: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  decision: HitlDecision,
  opening: ReviewOpening | undefined,
): Promise<Result<ResolvePendingResult, HostError>> => {
  const encoded = serializeDecision(decision);
  if (!encoded.ok) return encoded;
  // Guard check and first-writer publication share one optimistic transaction:
  // a concurrent clear invalidates EXEC, so a resolver cannot recreate a
  // decision after its gate has closed.
  const resolved = await keyspace.redis.setNxIfPresent(
    pendingKey(keyspace.tenant, runId, nodeId),
    decisionKey(keyspace.tenant, runId, nodeId),
    encoded.value,
    { ...keyspace.expiry, ...(opening === undefined ? {} : { guardIn: PENDING_KINDS.map((kind) => markerOf(kind, opening)) }) },
  );
  if (!resolved.ok) return err(resolved.error);
  // Another writer won: answer with its decision as stored. A gate consumed
  // (and cleared) since that write has nothing pending.
  if (resolved.value === "exists") {
    const stored = await readDecision(keyspace, runId, nodeId);
    if (!stored.ok) return stored;
    return ok(stored.value === null ? { kind: "not-pending" } : { kind: "already-resolved", stored: stored.value });
  }
  return match(resolved.value)
    .returnType<Result<ResolvePendingResult, HostError>>()
    .with("created", () => ok({ kind: "accepted" }))
    .with("not-present", () => ok({ kind: "not-pending" }))
    .exhaustive();
};

/** Remove the gate's pending marker, its review text and its decision together. */
const clearGate = async ({ redis, tenant }: GateKeyspace, runId: RunId, nodeId: NodeId): Promise<Result<void, HostError>> => {
  // Redis DEL over multiple keys is one atomic command: a consumed gate can
  // never retain its decision after its pending marker has disappeared.
  const cleared = await redis.del(pendingKey(tenant, runId, nodeId), reviewTextKey(tenant, runId, nodeId), decisionKey(tenant, runId, nodeId));
  return cleared.ok ? ok(undefined) : err(cleared.error);
};

/**
 * The marker goes first: `resolvePending` writes only while it stands, so once it
 * is gone the decision read here is the gate's last word.
 */
const closeGate = async (keyspace: GateKeyspace, runId: RunId, nodeId: NodeId): Promise<Result<"decided" | "undecided", HostError>> => {
  const closed = await keyspace.redis.del(pendingKey(keyspace.tenant, runId, nodeId), reviewTextKey(keyspace.tenant, runId, nodeId));
  if (!closed.ok) return err(closed.error);
  const decision = await readDecision(keyspace, runId, nodeId);
  return decision.ok ? ok(decision.value === null ? "undecided" : "decided") : decision;
};

export const createRedisDecisionStore = (
  redis: HitlRedisPort,
  tenant: TenantId,
  config: RedisDecisionStoreConfig,
  logger?: LogPort,
): DecisionStorePort => {
  const keyspace: GateKeyspace = { redis, tenant, expiry: { expiresInSec: config.ttlSec }, logger };
  return {
    preparePending: (runId, nodeId) => preparePending(keyspace, runId, nodeId),
    markNotified: (runId, nodeId, opening) => markNotified(keyspace, runId, nodeId, opening),
    resolvePending: (runId, nodeId, decision, opening) => resolvePending(keyspace, runId, nodeId, decision, opening),
    getOpening: (runId, nodeId) => getOpening(keyspace, runId, nodeId),
    getReviewText: (runId, nodeId, opening) => readReviewText(keyspace, runId, nodeId, opening),
    putReviewText: (runId, nodeId, opening, text) => writeReviewText(keyspace, runId, nodeId, opening, text),
    getDecision: (runId, nodeId) => readDecision(keyspace, runId, nodeId),
    clear: (runId, nodeId) => clearGate(keyspace, runId, nodeId),
    close: (runId, nodeId) => closeGate(keyspace, runId, nodeId),
  };
};
