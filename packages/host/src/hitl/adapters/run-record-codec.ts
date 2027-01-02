/**
 * The run record codec: the run metadata's stored encoding and its one parse,
 * shared by both run stores. Pure.
 *
 * It owns CT-1's RecordedRun brand (and so RunMetadata and RunRecord): the
 * module-private parseRecordedMeta is the one cast to RecordedRun, reached
 * only through the parses this module exports, so every RecordedRun a store
 * holds is a parsed value.
 *
 * Metadata read back drives exhaustive matches on resume, so it is parsed
 * whole, branded ids through the same smart constructors the ingress uses. A
 * `failed` status parses the complete current FrameworkError shape: a missing
 * required field is refused, an additive one kept across rolling upgrades.
 */

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  asNonEmptyString,
  asReviewWindowMs,
  claimsChallengeSchema,
  CUSTODY_REAUTHORIZATION_REASONS,
  err,
  fromJson,
  ok,
  PersistedFrameworkErrorSchema,
  safeErrorMessage,
  tryDagId,
  tryRunId,
} from "@fuguejs/framework";
import type { NonEmptyString, Result, ReviewWindowMs } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { parseDelegationWindow } from "../../domain/delegated-custody.js";
import type { HostError } from "../../domain/host-error.js";
import { parseRunAccess } from "../../domain/run-access.js";
import { parseRunAuthority, serializeRunAuthority, type RunAuthorityWire } from "../../domain/run-authority-wire.js";
import type { RecordedRun, RunAuthority } from "../../domain/run-authority-contract.js";
import { isJsonObject } from "../json-object.js";
import type { RunStatus } from "../run-status.js";
import { tryRunTimestampMs, type RunMetadata, type RunMetadataFields, type RunTimestampMs } from "../types.js";
import { serializeLossless } from "./lossless-json.js";
import { brandedId, NodeIdSchema } from "./persisted-approval.js";

/**
 * Which part of a stored authority refused (IN-30): a field or an invariant,
 * never a value. `parseRunAuthority` answers one `authority-corrupt` for every
 * rejection; this names where.
 */
const corruptAuthorityPartOf = (raw: unknown): string => {
  if (!isJsonObject(raw)) return "authority: not an object";
  if (!parseRunAccess(raw.access).ok) return "authority.access: malformed admitted access";
  if (raw.kind === "user-delegated" && !parseDelegationWindow(raw.delegation).ok) {
    return "authority.delegation: malformed window, or custody expiry past the run deadline";
  }
  return "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold";
};

/** A run's stored authority, through its one parser (`parseRunAuthority`, IN-40). */
const StoredAuthoritySchema: z.ZodType<RunAuthority> = z.unknown().transform((raw, context) => {
  const authority = parseRunAuthority(raw);
  if (authority.ok) return authority.value; // unread-failure: corruptAuthorityPartOf names the refusal without echoing a value
  context.addIssue({ code: "custom", message: `authority-corrupt at ${corruptAuthorityPartOf(raw)}` });
  return z.NEVER;
});

const NonEmptyStringSchema: z.ZodType<NonEmptyString> = z.string().transform((value, context) => {
  const parsed = asNonEmptyString(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "prompt must be non-empty" });
  return z.NEVER;
});

const ReviewWindowMsSchema: z.ZodType<ReviewWindowMs> = z.number().transform((value, context) => {
  const parsed = asReviewWindowMs(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "a review's deadline must be whole milliseconds, at least a second" });
  return z.NEVER;
});

const parkedAt = { kind: z.literal("awaiting-reauthorization"), nodeId: NodeIdSchema, capability: z.string() } as const;

/**
 * A parked status, by reason: a refusal may carry its claims challenge, parsed
 * again on every read (ADR-0111); a custody reason never carries one, so one
 * stored with a `claims` key is corrupt.
 */
const AwaitingReauthorizationSchema = z.discriminatedUnion("reason", [
  z.object({ ...parkedAt, reason: z.literal("refused"), claims: claimsChallengeSchema.exactOptional() }),
  z.object({ ...parkedAt, reason: z.enum(CUSTODY_REAUTHORIZATION_REASONS), claims: z.never().exactOptional() }),
]);

/** LC-2's statuses as persisted (`run-status.ts`); an unknown kind or reason is corrupt. */
const RunStatusSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued") }),
  z.object({ kind: z.literal("running") }),
  z.object({
    kind: z.literal("suspended"),
    nodeId: NodeIdSchema,
    prompt: NonEmptyStringSchema,
    decideWithinMs: ReviewWindowMsSchema.exactOptional(),
    reviewWindowMs: ReviewWindowMsSchema.exactOptional(),
  }),
  AwaitingReauthorizationSchema,
  z.object({ kind: z.literal("reauthorized"), nodeId: NodeIdSchema }),
  z.object({ kind: z.literal("completed"), output: z.unknown() }),
  z.object({ kind: z.literal("failed"), error: PersistedFrameworkErrorSchema }),
  z.object({ kind: z.literal("cancelled") }),
]) satisfies z.ZodType<RunStatus>;

const RunTimestampMsSchema: z.ZodType<RunTimestampMs> = z.unknown().transform((value, context) => {
  const parsed = tryRunTimestampMs(value);
  if (parsed.ok) return parsed.value;
  context.addIssue({ code: "custom", message: parsed.error });
  return z.NEVER;
});

const RunMetaSchema = z.object({
  runId: brandedId(tryRunId),
  dagId: brandedId(tryDagId),
  ownerTeam: z.string().transform(markTeam),
  input: z.unknown(),
  authority: StoredAuthoritySchema,
  status: RunStatusSchema,
  createdAtMs: RunTimestampMsSchema,
  updatedAtMs: RunTimestampMsSchema,
});

/** The one minter of CT-1's RecordedRun brand (#73). Module-private. */
const parseRecordedMeta = (raw: unknown): Result<RunMetadata, string> => {
  const parsed = RunMetaSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data as RecordedRun & typeof parsed.data) : err(parsed.error.message);
};

/** Why stored metadata bytes did not parse: the stage that refused and the parser's message, never the bytes. */
export type StoredMetaFault =
  | { readonly kind: "unreadable"; readonly error: string }
  | { readonly kind: "invalid-shape"; readonly error: string };

export const parseStoredMeta = (stored: string): Result<RunMetadata, StoredMetaFault> => {
  let raw: unknown;
  try {
    raw = fromJson(stored);
  } catch (e) {
    return err({ kind: "unreadable", error: safeErrorMessage(e) });
  }
  const parsed = parseRecordedMeta(raw);
  return parsed.ok ? parsed : err({ kind: "invalid-shape", error: parsed.error });
};

const RunCreationIntentFrameSchema = z.object({
  kind: z.enum(["run-creation-preparation", "run-creation-intent"]),
  metadata: z.unknown(),
  checkpoint: z.string(),
});

/** A stored creation intent: a prepared create, or a recoverable intent carrying the run's metadata. */
export type RunCreationIntent = Omit<z.output<typeof RunCreationIntentFrameSchema>, "metadata"> & { readonly metadata: RunMetadata };

export const parseRunCreationIntent = (raw: unknown): Result<RunCreationIntent, string> => {
  const frame = RunCreationIntentFrameSchema.safeParse(raw);
  if (!frame.success) return err(frame.error.message);
  const metadata = parseRecordedMeta(frame.data.metadata);
  return metadata.ok ? ok({ ...frame.data, metadata: metadata.value }) : metadata;
};

/** Run metadata as a store writes it: the authority in its stored form (IN-40). */
type StoredRunMeta = Omit<RunMetadataFields, "authority"> & { readonly authority: RunAuthorityWire };

const storedMetaOf = (meta: RunMetadataFields): StoredRunMeta => ({ ...meta, authority: serializeRunAuthority(meta.authority) });

export type EncodeSubject = { readonly operation: string; readonly root: string; readonly subject: string };

/**
 * Encode `stored` losslessly, then prove the store's own reader parses it back
 * to exactly `written`: a record the store would refuse or alter on read (an
 * authority `parseRunAuthority` rejects, say) is never written.
 */
export const encodeReadable = <S, W>(
  stored: S,
  written: W,
  reader: (raw: unknown) => Result<W, string>,
  subject: EncodeSubject,
): Result<string, HostError> => {
  const encoded = serializeLossless(stored, subject);
  if (!encoded.ok) return encoded;
  const read = reader(fromJson(encoded.value));
  return read.ok && isDeepStrictEqual(read.value, written)
    ? encoded
    : err({ kind: "internal-invariant-violated", message: `${subject.subject} does not read back as written`, context: {} });
};

export const serializeRunMeta = (meta: RunMetadataFields): Result<string, HostError> =>
  encodeReadable(storedMetaOf(meta), meta, parseRecordedMeta, {
    operation: "serializeRunMeta",
    root: "metadata",
    subject: "run metadata",
  });

export const serializeRunCreationIntent = (
  kind: RunCreationIntent["kind"],
  metadata: RunMetadataFields,
  checkpoint: string,
): Result<string, HostError> => {
  const intent: Omit<RunCreationIntent, "metadata"> & { readonly metadata: RunMetadataFields } = { kind, metadata, checkpoint };
  return encodeReadable({ kind, metadata: storedMetaOf(metadata), checkpoint }, intent, parseRunCreationIntent, {
    operation: "serializeRunCreationIntent",
    root: "intent",
    subject: "run creation intent",
  });
};
