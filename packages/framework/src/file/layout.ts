// On-disk layout contract for the file-backed durable runtime
// (`@fuguejs/framework/file`).
//
// The single source of truth for the on-disk format: names, the journal schema
// version, and the boundary rules applied before path construction
// (FR-016/FR-029/NFR-010). A raw identifier must pass `isBoundaryId` before
// `join`; digest-addressed values (freshness resources) pass through
// `keyDigest` and only the digest is joined.
//
// ADR-0076: filenames carry the sha256 digest of an identifier, never the
// identifier. A 256-char dedupKey or a composite nodeKey (up to 291 bytes)
// would exceed NAME_MAX, and truncating would conflate keys sharing a prefix.
// Keyed records are addressed by `sha256hex(dedupKey)` (stable across retries,
// so dedup by filename is durable); keyless ones by
// `sha256hex(`${sequence}|${toJson(event)}`)`, so they never dedup. Every read
// verifies the filename digest against the content. Keyed/keyless disjointness
// and the dedupKey charset (FR-015) are enforced in `event-record.ts`.
//
// INV-1: only `node:crypto` among `node:*` modules (`check-imports.ts`).

import { createHash } from "node:crypto";
import { ID_PATTERN } from "../types/ids.js";
import { isNonNegativeSafeInteger } from "../shared/composite-node-key.js";
import { toJson } from "../state-machine/serialize.js";
import { safeDiagnosticRender } from "../types/safe-error.js";
import { fileOperationError } from "./boundary-error.js";

/** Subdirectory holding the immutable event log (`NNNNNN-<sha256hex>.json`). */
export const EVENTS_DIR = "events";
/** Atomic projection of the committed `{ schemaVersion: 1, data: { state, context } }` checkpoint (tmp+rename commit). */
export const CHECKPOINT_FILE = "checkpoint.json";
/** Atomic projection of `{ percent }` (tmp+rename commit). */
export const PROGRESS_FILE = "progress.json";
/** Per-run checkpointer metadata (`{ dagId, startedAt, nodeCount, createdAt, … }`). */
export const META_FILE = "meta.json";
/** Per-run checkpointer node entries (`<sha256hex(nodeKey)>.json`). */
export const NODES_DIR = "nodes";
/** Transient rename-born directory lock serializing appends into one journal. */
export const APPEND_LOCK = "append.lock";

/** Schema version stamped on every journal record file (`event-record.ts`). */
export const JOURNAL_SCHEMA_VERSION = 1;

/**
 * Boundary validator for identifiers that become path components: a string
 * matching `ID_PATTERN`. The `typeof` check is load-bearing (`RegExp.prototype.test`
 * coerces, so `123` would pass). `@`, `.`, `/`, NUL… are rejected, so a valid
 * id never escapes the directory and never collides with a composite key
 * (ADR-0075).
 */
export const isBoundaryId = (value: unknown): boolean =>
  typeof value === "string" && ID_PATTERN.test(value);

/** `isBoundaryId` as a type guard, for the parsing modules. */
export const isBoundaryIdString = (value: unknown): value is string =>
  isBoundaryId(value);

/**
 * An object that is not an array. Deliberately lenient: class instances pass,
 * unlike `isPlainObject` (checkpointer-codec.ts), which configuration objects
 * use.
 */
export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * sha256 hex digest of a key, the identifier form in every on-disk filename.
 *
 * Well-formed strings hash as `sha256(UTF-8(key))`. `Hash.update` would turn
 * a lone surrogate into U+FFFD and conflate distinct keys, so ill-formed
 * strings use an injective encoding instead:
 *
 *   0xff || "FUGUE-UTF16-BE\0\x01" || UTF-16BE(code units)
 *
 * `0xff` never occurs in well-formed UTF-8, so the two domains cannot alias.
 */
const ILL_FORMED_UTF16_DOMAIN = Uint8Array.of(
  0xff,
  0x46, 0x55, 0x47, 0x55, 0x45, 0x2d, 0x55, 0x54, 0x46, 0x31, 0x36, 0x2d, 0x42, 0x45,
  0x00, 0x01,
);

// A lone surrogate is a high surrogate not followed by a low one, or a low
// surrogate not preceded by a high one. No `u` flag: the pattern must see code
// units, not code points.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const isWellFormedUtf16 = (value: string): boolean => !LONE_SURROGATE.test(value);

const encodeIllFormedUtf16 = (value: string): Uint8Array => {
  const encoded = new Uint8Array(ILL_FORMED_UTF16_DOMAIN.length + value.length * 2);
  encoded.set(ILL_FORMED_UTF16_DOMAIN);
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    const offset = ILL_FORMED_UTF16_DOMAIN.length + index * 2;
    encoded[offset] = codeUnit >>> 8;
    encoded[offset + 1] = codeUnit & 0xff;
  }
  return encoded;
};

export const keyDigest = (key: string): string => {
  try {
    return createHash("sha256")
      .update(isWellFormedUtf16(key) ? key : encodeIllFormedUtf16(key))
      .digest("hex");
  } catch (error) {
    // Only an engine-level fault can reach here; it reproduces, so "permanent".
    throw fileOperationError("keyDigest", "digest input", error, "permanent");
  }
};

const pad6 = (sequence: number): string => String(sequence).padStart(6, "0");

/**
 * The 6-digit sequence ceiling shared by the naming layer and the codec:
 * `"1000000-…"` would sort before `"999999-…"` and break sorted-listing =
 * append order (ADR-0076).
 */
export const MAX_LEXICOGRAPHIC_SEQUENCE = 999_999;

/**
 * The journal's durable sequence-domain rule (FR-009/ADR-0076): `null` when
 * valid, else which clause fired plus a hostile-safe rendering. Each consumer
 * words its own message around the verdict.
 */
export const sequenceDomainError = (value: unknown):
  | { readonly clause: "not-a-safe-integer"; readonly rendered: string }
  | { readonly clause: "exceeds-ceiling"; readonly rendered: string }
  | null => {
  if (!isNonNegativeSafeInteger(value)) {
    return { clause: "not-a-safe-integer", rendered: safeDiagnosticRender(value) };
  }
  if (value > MAX_LEXICOGRAPHIC_SEQUENCE) {
    return { clause: "exceeds-ceiling", rendered: safeDiagnosticRender(value) };
  }
  return null;
};

/**
 * Event-record filename `${pad6(sequence)}-${digest}.json` (always 76 bytes):
 * sorted listing equals append order within the 6-digit ceiling. Guards are
 * constructor invariants.
 */
const eventFileNameUnchecked = (sequence: number, digest: string): string => {
  const violation = sequenceDomainError(sequence);
  if (violation !== null) {
    throw new Error(
      violation.clause === "not-a-safe-integer"
        ? `eventFileName: sequence must be a non-negative safe integer, got ${violation.rendered}`
        : `eventFileName: sequence ${violation.rendered} exceeds the 6-digit lexicographic ceiling ${MAX_LEXICOGRAPHIC_SEQUENCE} — a 7-digit prefix would sort before "999999-" and break sorted-listing = append order`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(
      `eventFileName: digest must be 64 lowercase hex chars, got "${digest}"`,
    );
  }
  return `${pad6(sequence)}-${digest}.json`;
};

export const eventFileName = (sequence: number, digest: string): string => {
  try {
    return eventFileNameUnchecked(sequence, digest);
  } catch (error) {
    throw fileOperationError("eventFileName", "event filename", error, "permanent");
  }
};

const EVENT_FILE_NAME_PATTERN = /^(\d{6})-([0-9a-f]{64})\.json$/;

/**
 * The inverse of `eventFileName`, shared by the writer's listing gate and the
 * strict reader. `null` for a name `eventFileName` cannot have produced.
 */
export const parseEventFileName = (
  name: string,
): Readonly<{ readonly sequence: number; readonly digest: string }> | null => {
  const [, sequence, digest] = EVENT_FILE_NAME_PATTERN.exec(name) ?? [];
  if (sequence === undefined || digest === undefined) return null;
  return { sequence: Number(sequence), digest };
};

/**
 * Content digest of an event record: `sha256hex(dedupKey)` when keyed (stable
 * across retries), else `sha256hex(`${sequence}|${toJson(event)}`)`. The
 * domains are disjoint because `|` is outside the FR-015 charset.
 */
const eventDigestOfUnchecked = (record: {
  readonly dedupKey: string;
  readonly sequence: number;
  readonly event: unknown;
}): string => {
  const violation = sequenceDomainError(record.sequence);
  if (violation !== null) {
    throw new Error(
      violation.clause === "not-a-safe-integer"
        ? `eventDigestOf: sequence must be a non-negative safe integer — the same domain guard as eventFileName — got ${violation.rendered}`
        : `eventDigestOf: sequence ${violation.rendered} exceeds the 6-digit lexicographic ceiling ${MAX_LEXICOGRAPHIC_SEQUENCE} — the digest and filename layers share one durable sequence domain`,
    );
  }
  return record.dedupKey !== ""
    ? keyDigest(record.dedupKey)
    : keyDigest(`${record.sequence}|${toJson(record.event)}`);
};

export const eventDigestOf = (record: {
  readonly dedupKey: string;
  readonly sequence: number;
  readonly event: unknown;
}): string => {
  try {
    return eventDigestOfUnchecked(record);
  } catch (error) {
    // The inner throw is a plain `Error`, so the class must be pinned here.
    throw fileOperationError("eventDigestOf", "event digest", error, "permanent");
  }
};

/**
 * The first own key not in `supported`, or `undefined`. A symbol key is always
 * unsupported, so a symbol-keyed option is rejected rather than ignored.
 */
export const findUnsupportedKey = (
  ownKeys: readonly PropertyKey[],
  supported: ReadonlySet<string> | readonly string[],
): PropertyKey | undefined => {
  const isSupported = (key: string): boolean =>
    supported instanceof Set ? supported.has(key) : (supported as readonly string[]).includes(key);
  return ownKeys.find((key) => typeof key !== "string" || !isSupported(key));
};
