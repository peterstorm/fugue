// Identifier types — hard-branded strings minted by validating smart
// constructors (`runId`, `nodeId`, `dagId`, and the internal `__brandXxx`).
// The only unchecked bypasses are the `*Unchecked` variants.

import type { Result } from "./result.js";
import { ok, err } from "./result.js";

declare const __runIdBrand: unique symbol;
declare const __nodeIdBrand: unique symbol;
declare const __dagIdBrand: unique symbol;
declare const __gitShaBrand: unique symbol;
declare const __dagInputBrand: unique symbol;

export type RunId = string & { readonly [__runIdBrand]: void };
export type NodeId = string & { readonly [__nodeIdBrand]: void };
export type DagId = string & { readonly [__dagIdBrand]: void };

// DAG_INPUT — the reserved virtual edge source carrying the DAG's request,
// seeded into the outputs map at run start. `$` is outside `ID_PATTERN`, so it
// never collides with a real node id. A subtype of `NodeId`, so it flows
// through every `NodeId` field; the distinct brand lets `EdgeDefInput.from`
// admit it without widening literal checking.

export type DagInputId = NodeId & { readonly [__dagInputBrand]: void };

/** The reserved virtual source id for a DAG's request input. */
export const DAG_INPUT = "$input" as DagInputId;

/** Narrow a string/NodeId to the `DAG_INPUT` virtual source. */
export const isDagInput = (id: string): id is DagInputId => id === DAG_INPUT;

/** Maximum for RunId, NodeId, DagId, and authored DAG/node identifier proofs. */
export const ID_MAX_LENGTH = 128;

/** General RunId/NodeId grammar (`:` allowed for namespacing); DagId is stricter. */
export const ID_PATTERN = new RegExp(`^[A-Za-z0-9_:-]{1,${ID_MAX_LENGTH}}$`);

if (ID_PATTERN.test(DAG_INPUT)) {
  throw new Error(
    `Framework invariant violated: DAG_INPUT ("${DAG_INPUT}") must not match ID_PATTERN (${ID_PATTERN.source}); it would collide with a real node id`,
  );
}

const validate = (kind: string, s: string): void => {
  if (typeof s !== "string" || !ID_PATTERN.test(s)) {
    throw new Error(
      `Invalid ${kind} "${s}": must match ${ID_PATTERN.source}`,
    );
  }
};

/** Smart constructor for `RunId`. Validates the string against `ID_PATTERN`. */
export const runId = (s: string): RunId => {
  validate("runId", s);
  return s as RunId;
};

/** Smart constructor for `NodeId`. Validates the string against `ID_PATTERN`. */
export const nodeId = (s: string): NodeId => {
  validate("nodeId", s);
  return s as NodeId;
};

/**
 * Pattern for DagId — stricter than the general ID_PATTERN.
 * Disallows `:` to prevent Redis key namespace escape (keys use `:` as delimiter).
 */
const DAG_ID_REGEX = new RegExp(`^[A-Za-z0-9_-]{1,${ID_MAX_LENGTH}}$`);

/** Smart constructor for `DagId`. Validates against `DAG_ID_REGEX` (no colons). */
export const dagId = (s: string): DagId => {
  if (typeof s !== "string" || !DAG_ID_REGEX.test(s)) {
    throw new Error(
      `Invalid dagId "${s}": must match ${DAG_ID_REGEX.source} (colons not allowed in DAG IDs)`,
    );
  }
  return s as DagId;
};

/**
 * @internal Brand for trusted internal entry points; still validates, since
 * an unvalidated id corrupts every downstream lookup. Not public API.
 */
export const __brandRunId = (s: string): RunId => runId(s);
/** @internal See `__brandRunId`. */
export const __brandNodeId = (s: string): NodeId => nodeId(s);
/** @internal See `__brandRunId`. */
export const __brandDagId = (s: string): DagId => dagId(s);


/**
 * @internal Unchecked widening cast — bypasses `ID_PATTERN`. ONLY for profiled
 * hot deserialization/replay paths where id provenance is already guaranteed.
 * Prefer `__brandRunId` everywhere else.
 */
export const __brandRunIdUnchecked = (s: string): RunId => s as RunId;
/** @internal See `__brandRunIdUnchecked`. */
export const __brandNodeIdUnchecked = (s: string): NodeId => s as NodeId;
/** @internal See `__brandRunIdUnchecked`. */
export const __brandDagIdUnchecked = (s: string): DagId => s as DagId;

// Result-returning variants, for parse boundaries. `typeof` first: `RegExp.test`
// coerces non-strings.
const matchesIdPattern = (s: string): boolean =>
  typeof s === "string" && ID_PATTERN.test(s);

/** Parse a string into a RunId, returning a Result instead of throwing. */
export const tryRunId = (s: string): Result<RunId, string> =>
  matchesIdPattern(s)
    ? ok(s as RunId)
    : err(`Invalid runId "${s}": must match ${ID_PATTERN.source}`);

/** Parse a string into a NodeId, returning a Result instead of throwing. */
export const tryNodeId = (s: string): Result<NodeId, string> =>
  matchesIdPattern(s)
    ? ok(s as NodeId)
    : err(`Invalid nodeId "${s}": must match ${ID_PATTERN.source}`);

/** Parse a string into a DagId, returning a Result instead of throwing. */
export const tryDagId = (s: string): Result<DagId, string> =>
  typeof s === "string" && DAG_ID_REGEX.test(s)
    ? ok(s as DagId)
    : err(`Invalid dagId "${s}": must match ${DAG_ID_REGEX.source} (colons not allowed)`);

/**
 * Branded git SHA: any non-empty string ("never synced" is `null` at use
 * sites, never `""`).
 */
export type GitSha = string & { readonly [__gitShaBrand]: void };

/** Brand a string as a GitSha; throws on the empty string. */
export const gitSha = (s: string): GitSha => {
  if (typeof s !== "string" || s.length === 0) {
    throw new Error('Invalid gitSha: must be a non-empty string (use null for "never synced")');
  }
  return s as unknown as GitSha;
};

/** Parse a string into a GitSha, returning a Result instead of throwing. */

export const tryGitSha = (s: string): Result<GitSha, string> =>
  typeof s === "string" && s.length > 0
    ? ok(s as unknown as GitSha)
    : err('Invalid gitSha "": must be a non-empty string (use null for "never synced")');
