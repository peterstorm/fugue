/**
 * The run record codec: the run metadata's stored encoding and its one parse,
 * shared by both run stores (run-store.ts's in-memory double and Redis
 * store). Pure: no store, clock or logger.
 *
 * It owns CT-1's RecordedRun brand, and so hitl's RunMetadata and RunRecord,
 * which carry it: the module-private parseRecordedMeta is the one cast to
 * RecordedRun (what the brand proves is RecordedRun's doc in
 * run-authority-contract.ts), reached only through the parses this module
 * exports. Every RecordedRun a run store holds is one of their values: a
 * store's read of its bytes (parseStoredMeta), a recoverable creation
 * intent's metadata (parseRunCreationIntent), and the readback that proves a
 * write's encoding (serializeRunMeta, serializeRunCreationIntent), which is how
 * the in-memory store's records are parsed values too.
 *
 * Parse, don't validate, across the store boundary. The metadata read back
 * drives status projections and exhaustive matches on resume, so it is parsed
 * whole: a value that is JSON but structurally wrong (an unknown status or
 * authority kind, a missing field) is refused, never cast. Branded ids are
 * refined through the same smart constructors the HTTP and bot ingress use
 * (tryRunId, tryNodeId, tryDagId), so a stored node id outside the id alphabet
 * is refused here rather than flowing in as a NodeId its own pattern rejects. A
 * `failed` status parses the complete current FrameworkError shape: a missing
 * required field is refused, an additive one kept across rolling upgrades.
 */

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  asNonEmptyString,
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
import type { NonEmptyString, Result } from "@fuguejs/framework";
import { markTeam } from "../../domain/auth.js";
import { parseDelegationWindow } from "../../domain/delegated-custody.js";
import type { HostError } from "../../domain/host-error.js";
import { parseRunAccess, parseRunAuthority, serializeRunAuthority, type RunAuthorityWire } from "../../domain/run-authority.js";
import type { RecordedRun, RunAuthority } from "../../domain/run-authority-contract.js";
import { isJsonObject } from "../json-object.js";
import type { RunStatus } from "../run-status.js";
import { tryRunTimestampMs, type RunMetadata, type RunMetadataFields, type RunTimestampMs } from "../types.js";
import { serializeLossless } from "./lossless-json.js";
import { brandedId, NodeIdSchema } from "./persisted-approval.js";

// ── The metadata schema ──────────────────────────────────────────────────────

/**
 * Which part of a stored authority refused (IN-30): a field or an invariant,
 * never a value. `parseRunAuthority` answers one `authority-corrupt` for every
 * rejection; this names where, so a delegation window breaking INV-8 (custody
 * expiry past the run deadline) reads apart from a malformed principal.
 */
const corruptAuthorityPartOf = (raw: unknown): string => {
  if (!isJsonObject(raw)) return "authority: not an object";
  if (!parseRunAccess(raw.access).ok) return "authority.access: malformed admitted access";
  if (raw.kind === "user-delegated" && !parseDelegationWindow(raw.delegation).ok) {
    return "authority.delegation: malformed window, or custody expiry past the run deadline";
  }
  return "authority: kind, agent client, initiator, or an access kind the authority kind cannot hold";
};

/**
 * A run's stored authority, through its one parser (`parseRunAuthority`, IN-40):
 * every record no admission could build is refused, its issue naming the part
 * that failed and never a value (IN-30).
 */
const StoredAuthoritySchema: z.ZodType<RunAuthority> = z.unknown().transform((raw, context) => {
  const authority = parseRunAuthority(raw);
  if (authority.ok) return authority.value;
  context.addIssue({ code: "custom", message: `authority-corrupt at ${corruptAuthorityPartOf(raw)}` });
  return z.NEVER;
});

const NonEmptyStringSchema: z.ZodType<NonEmptyString> = z.string().transform((value, context) => {
  const parsed = asNonEmptyString(value);
  if (parsed !== undefined) return parsed;
  context.addIssue({ code: "custom", message: "prompt must be non-empty" });
  return z.NEVER;
});

const parkedAt = { kind: z.literal("awaiting-reauthorization"), nodeId: NodeIdSchema, capability: z.string() } as const;

/**
 * A parked status, by reason: a refusal may carry its claims challenge, parsed
 * again on every read (`claimsChallengeSchema`, ADR-0111), so a stored value
 * the parser refuses makes the record corrupt, never a challenge presented; a
 * custody reason (the framework's one list of them, checked complete against
 * the cause) never carries one, so one stored with a `claims` key is corrupt.
 */
const AwaitingReauthorizationSchema = z.discriminatedUnion("reason", [
  z.object({ ...parkedAt, reason: z.literal("refused"), claims: claimsChallengeSchema.optional() }),
  z.object({ ...parkedAt, reason: z.enum(CUSTODY_REAUTHORIZATION_REASONS), claims: z.never().optional() }),
]);

/** LC-2's statuses as persisted (`run-status.ts`); an unknown kind or reason is corrupt. */
const RunStatusSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued") }),
  z.object({ kind: z.literal("running") }),
  z.object({
    kind: z.literal("suspended"),
    nodeId: NodeIdSchema,
    prompt: NonEmptyStringSchema,
  }),
  AwaitingReauthorizationSchema,
  z.object({ kind: z.literal("reauthorized"), nodeId: NodeIdSchema }),
  z.object({ kind: z.literal("completed"), output: z.unknown() }),
  z.object({ kind: z.literal("failed"), error: PersistedFrameworkErrorSchema }),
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

/**
 * THE one minter of CT-1's RecordedRun brand (#73), and so of RunMetadata and
 * RunRecord: the run metadata schema's parse. Module-private: a store reaches
 * it only through this module's parses of its own encoding.
 */
const parseRecordedMeta = (raw: unknown): Result<RunMetadata, string> => {
  const parsed = RunMetaSchema.safeParse(raw);
  return parsed.success ? ok(parsed.data as RecordedRun & typeof parsed.data) : err(parsed.error.message);
};

// ── Reading stored bytes ─────────────────────────────────────────────────────

/** Why stored metadata bytes did not parse: the stage that refused and the parser's own message, never the bytes. */
export type StoredMetaFault =
  /** Malformed or non-canonical serialization: not the encoding's JSON. */
  | { readonly kind: "unreadable"; readonly error: string }
  /** JSON, but not run metadata: the schema refused it. */
  | { readonly kind: "invalid-shape"; readonly error: string };

/** The run metadata key's bytes, parsed whole: anything malformed or of another shape is a fault naming the stage. */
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

/** A creation intent's frame: its metadata is left to parseRecordedMeta. */
const RunCreationIntentFrameSchema = z.object({
  kind: z.enum(["run-creation-preparation", "run-creation-intent"]),
  metadata: z.unknown(),
  checkpoint: z.string(),
});

/** A stored creation intent: a prepared create, or a recoverable intent carrying the run's metadata. */
export type RunCreationIntent = Omit<z.output<typeof RunCreationIntentFrameSchema>, "metadata"> & { readonly metadata: RunMetadata };

/** A stored creation intent, parsed: its frame, then its metadata through parseRecordedMeta. */
export const parseRunCreationIntent = (raw: unknown): Result<RunCreationIntent, string> => {
  const frame = RunCreationIntentFrameSchema.safeParse(raw);
  if (!frame.success) return err(frame.error.message);
  const metadata = parseRecordedMeta(frame.data.metadata);
  return metadata.ok ? ok({ ...frame.data, metadata: metadata.value }) : metadata;
};

// ── Writing: every encoding proved to read back ──────────────────────────────

/** Run metadata as a store writes it: the authority in its stored form (`serializeRunAuthority`, IN-40). */
type StoredRunMeta = Omit<RunMetadataFields, "authority"> & { readonly authority: RunAuthorityWire };

const storedMetaOf = (meta: RunMetadataFields): StoredRunMeta => ({ ...meta, authority: serializeRunAuthority(meta.authority) });

/** What an encoding names in its diagnostics: the operation, the value's root and its subject. */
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

/** Run metadata as stored, refused when parseRecordedMeta would not read it back exactly. */
export const serializeRunMeta = (meta: RunMetadataFields): Result<string, HostError> =>
  encodeReadable(storedMetaOf(meta), meta, parseRecordedMeta, {
    operation: "serializeRunMeta",
    root: "metadata",
    subject: "run metadata",
  });

/** A creation intent of `kind` as stored, refused when parseRunCreationIntent would not read it back exactly. */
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
