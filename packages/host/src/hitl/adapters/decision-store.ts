/**
 * DecisionStore adapter (ADR-0060) — Redis (prod).
 *
 * Tracks, per `(runId, nodeId)` human gate: whether it is pending (so a
 * resume-then-re-park loop notifies only once) and the human's decision (so a
 * resume resolves the gate). `preparePending` uses atomic create-once `SET NX
 * EX`; first-writer decision resolution is atomic too.
 *
 * Redis key layout (KEY_SEP between runId/nodeId — see below), tenant-prefixed
 * (AD-4 / FR-013 / SC-001):
 *   fugue:<tenant>:hitl:pending:<runId>␟<nodeId>   →  "notification-required:<marker>"
 *                                                       | "notified:<marker>"
 *   fugue:<tenant>:hitl:decision:<runId>␟<nodeId>  →  JSON HitlDecision (FR-028): the
 *                                                       action, its approver, channel,
 *                                                       decision time and (Teams) activity id
 *
 * The decision is ONE value written whole by one conditional create (SET NX
 * guarded on the pending marker, in one optimistic transaction) (AD-9): an
 * accepted decision can never exist without its approver, and the
 * persisted-decision parser (`parseStoredDecision`) refuses any other shape as
 * corrupt.
 *
 * SECURITY INVARIANT (load-bearing for AD-4 / FR-013 / SC-001): the store is
 * constructed bound to ONE `TenantId`, so a single instance can only ever
 * read/write its own tenant's pending markers & decisions — under the per-tenant
 * Redis ACL (`~fugue:<tenant>:*`) it physically cannot name another tenant's
 * gates, making a flat cross-tenant decision key unrepresentable.
 */

import { z } from "zod";
import { match } from "ts-pattern";
import { fromJson, ok, err, safeErrorMessage, tryNodeId } from "@fuguejs/framework";
import type { Result, RunId, NodeId, HumanAction } from "@fuguejs/framework";
import type { HostError } from "../../domain/host-error.js";
import type { TenantId } from "../../domain/tenant.js";
import type { HitlRedisPort, LogPort } from "../../ports.js";
import type { DecisionStorePort, PendingReview } from "../ports.js";
import type { HitlDecision, ResolvePendingResult } from "../types.js";
import { logWithoutThrowing } from "../diagnostic-logging.js";
import { serializeLossless } from "./lossless-json.js";
import { DecidedAtMsSchema, approvalChannelShapes, brandedId } from "./persisted-approval.js";

const PersistedNodeIdSchema: z.ZodType<NodeId> = brandedId(tryNodeId);

/**
 * Shape validator for a persisted `HumanAction` (ADR-0060). The decision is read
 * back off the wire (Redis) and then drives the exhaustive transition match on
 * resume, so — exactly like the `tryRunId`/`tryNodeId` smart constructors on the
 * HTTP/bot read paths — it must be PARSED, not `as`-cast: a structurally-invalid
 * value (unknown `kind`, an `approve-with-edit` missing `newOutput`, a `reject`
 * missing `reason`) must be rejected here rather than resuming a run with a
 * corrupt decision. `targetNodeId` is refined through the same `tryNodeId` smart
 * constructor the ingress paths use, so a persisted reroute target outside
 * `ID_PATTERN` is rejected rather than flowing in as a branded `NodeId`.
 *
 * Strict, and with no `actor`: the decision names its approver (FR-028), the
 * one statement of who decided, and the action the run resumes with takes its
 * actor from that approver (`approverDisplayOf`). A stored action naming an
 * actor of its own is corrupt, so the two can never disagree.
 */
const HumanActionSchemaDefinition = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("approve") }),
  z.strictObject({ kind: z.literal("approve-with-edit"), newOutput: z.unknown() }),
  z.strictObject({ kind: z.literal("reject"), reason: z.string() }),
  z.strictObject({ kind: z.literal("reroute"), targetNodeId: PersistedNodeIdSchema, reason: z.string().optional() }),
]);
type MissingHumanActionKind = Exclude<
  HumanAction["kind"],
  z.output<typeof HumanActionSchemaDefinition>["kind"]
>;
type ExhaustiveHumanActionSchema = [MissingHumanActionKind] extends [never]
  ? z.ZodType<HumanAction>
  : never;
const HumanActionSchema: ExhaustiveHumanActionSchema = HumanActionSchemaDefinition;

/**
 * The persisted decision (FR-028): one strict object per channel, so an HTTP
 * decision cannot name a Teams approver or carry an activity id, a Teams
 * decision cannot lack its activity id, and no decision lacks its approver or
 * its decision time.
 */
const StoredDecisionSchema: z.ZodType<HitlDecision> = z.discriminatedUnion("channel", [
  z.strictObject({ ...approvalChannelShapes.http, action: HumanActionSchema, decidedAtMs: DecidedAtMsSchema }),
  z.strictObject({ ...approvalChannelShapes.teams, action: HumanActionSchema, decidedAtMs: DecidedAtMsSchema }),
]);

/** A stored decision that is not one whole `HitlDecision`: never delivered, never resumed on. */
export type StoredDecisionCorrupt = { readonly kind: "stored-decision-corrupt"; readonly issues: readonly string[] };

/** The persisted-decision parser: one whole `HitlDecision`, or corrupt (a bare action, a mismatched channel, no approver). */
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
 * Composite-key separator between `runId` and `nodeId`. The unit separator
 * (U+001F) is chosen deliberately: it is OUTSIDE the id alphabet
 * (`ID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/`) so the two-part key is injective — unlike
 * a `:` separator, which collides because `:` is a legal id character
 * (`(runId="a:b", nodeId="c")` and `(runId="a", nodeId="b:c")` would otherwise
 * map to the same key). Unlike a NUL byte (also outside the alphabet) it keeps
 * the source/keys git-text and grep-friendly rather than classifying the file
 * as binary.
 */
const KEY_SEP = "\x1f";

// ── Redis Adapter (production) ───────────────────────────────────────────────

// The prefixes are derived from the bound `TenantId`, so every key a store
// instance emits is forced under `fugue:<tenant>:hitl:`. There is no code path
// that builds a pending/decision key without a tenant.
const pendingKey = (tenant: TenantId, runId: RunId, nodeId: NodeId): string => `fugue:${tenant}:hitl:pending:${runId}${KEY_SEP}${nodeId}`;
const decisionKey = (tenant: TenantId, runId: RunId, nodeId: NodeId): string => `fugue:${tenant}:hitl:decision:${runId}${KEY_SEP}${nodeId}`;

interface RedisDecisionStoreConfig {
  /** TTL applied to pending/decision keys, in seconds. Should exceed the run TTL. */
  readonly ttlSec: number;
  /** Fresh marker token for notification-delivery CAS. Defaults to randomUUID. */
  readonly newPendingMarker?: () => string;
}

const NOTIFICATION_REQUIRED_PREFIX = "notification-required:";
const NOTIFIED_PREFIX = "notified:";

const notificationRequired = (marker: string): string => `${NOTIFICATION_REQUIRED_PREFIX}${marker}`;
const notified = (marker: string): string => `${NOTIFIED_PREFIX}${marker}`;

const parsePendingReview = (raw: string): Result<PendingReview, HostError> => {
  if (raw.startsWith(NOTIFICATION_REQUIRED_PREFIX) && raw.length > NOTIFICATION_REQUIRED_PREFIX.length) {
    return ok({ kind: "notification-required", marker: raw.slice(NOTIFICATION_REQUIRED_PREFIX.length) });
  }
  if (raw.startsWith(NOTIFIED_PREFIX) && raw.length > NOTIFIED_PREFIX.length) {
    return ok({ kind: "notified" });
  }
  return err({
    kind: "internal-invariant-violated",
    message: "corrupt pending-review notification state",
    context: {},
  });
};

/** One tenant's gate keyspace: the Redis port, the bound tenant, and the TTL every write applies. */
interface GateKeyspace {
  readonly redis: HitlRedisPort;
  readonly tenant: TenantId;
  readonly expiry: { readonly expiresInSec: number };
  readonly logger: LogPort | undefined;
}

/** A corrupt stored decision: one diagnostic line, then the typed error (never a throw, never a delivery). */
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
  // Parses as JSON but is not one whole HitlDecision (a bare action, a
  // mismatched channel, no approver): never resume a run on it.
  const parsed = parseStoredDecision(raw);
  if (!parsed.ok) return corruptDecision(keyspace, runId, nodeId, "hitl: corrupt decision in store (invalid shape)", parsed.error.issues.join("; "));
  return ok(parsed.value);
};

/** Create the gate's pending marker once (`SET NX`), or read the one already there. */
const preparePending = async (
  { redis, tenant, expiry }: GateKeyspace,
  newPendingMarker: () => string,
  runId: RunId,
  nodeId: NodeId,
): Promise<Result<PendingReview, HostError>> => {
  const key = pendingKey(tenant, runId, nodeId);
  for (;;) {
    const marker = newPendingMarker();
    const created = await redis.setNx(key, notificationRequired(marker), expiry);
    if (!created.ok) return err(created.error);
    if (created.value) return ok({ kind: "notification-required", marker });

    const existing = await redis.get(key);
    if (!existing.ok) return err(existing.error);
    // A concurrent post-commit clear can remove the marker between SET NX
    // and GET. Retry creation rather than returning an impossible state.
    if (existing.value === null) continue;
    return parsePendingReview(existing.value);
  }
};

/** Mark the gate notified, only while it still holds `marker` (compare-and-set). */
const markNotified = (
  { redis, tenant, expiry }: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  marker: string,
): Promise<Result<boolean, HostError>> => {
  const key = pendingKey(tenant, runId, nodeId);
  return redis.setIfValue(key, notificationRequired(marker), key, notified(marker), expiry);
};

/** Publish the WHOLE decision, first writer wins, at a gate still pending (AD-9). */
const resolvePending = async (
  keyspace: GateKeyspace,
  runId: RunId,
  nodeId: NodeId,
  decision: HitlDecision,
): Promise<Result<ResolvePendingResult, HostError>> => {
  const encoded = serializeDecision(decision);
  if (!encoded.ok) return encoded;
  // The guard check and first-writer publication of the WHOLE decision
  // share one Redis optimistic transaction. A concurrent clear invalidates
  // EXEC and retries, so a resolver cannot recreate a decision after its
  // gate has closed.
  const resolved = await keyspace.redis.setNxIfPresent(
    pendingKey(keyspace.tenant, runId, nodeId),
    decisionKey(keyspace.tenant, runId, nodeId),
    encoded.value,
    keyspace.expiry,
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

/** Remove the gate's pending marker and its decision together. */
const clearGate = async ({ redis, tenant }: GateKeyspace, runId: RunId, nodeId: NodeId): Promise<Result<void, HostError>> => {
  // Redis DEL over multiple keys is one atomic command: a consumed gate can
  // never retain its decision after its pending marker has disappeared.
  const cleared = await redis.del(pendingKey(tenant, runId, nodeId), decisionKey(tenant, runId, nodeId));
  return cleared.ok ? ok(undefined) : err(cleared.error);
};

export const createRedisDecisionStore = (
  redis: HitlRedisPort,
  tenant: TenantId,
  config: RedisDecisionStoreConfig,
  logger?: LogPort,
): DecisionStorePort => {
  const keyspace: GateKeyspace = { redis, tenant, expiry: { expiresInSec: config.ttlSec }, logger };
  const newPendingMarker = config.newPendingMarker ?? (() => crypto.randomUUID());
  return {
    preparePending: (runId, nodeId) => preparePending(keyspace, newPendingMarker, runId, nodeId),
    markNotified: (runId, nodeId, marker) => markNotified(keyspace, runId, nodeId, marker),
    resolvePending: (runId, nodeId, decision) => resolvePending(keyspace, runId, nodeId, decision),
    getDecision: (runId, nodeId) => readDecision(keyspace, runId, nodeId),
    clear: (runId, nodeId) => clearGate(keyspace, runId, nodeId),
  };
};
