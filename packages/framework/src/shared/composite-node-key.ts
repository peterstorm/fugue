// Composite checkpoint node-key codec (ADR-0075, ADR-0085).
//
// Pure, backend-agnostic: every Checkpointer backend keys durable entries by
// these strings, so this module is the single definition of a composite nodeKey.
//
// Invariants (collision-free by construction):
//   - The separator `@` is outside `ID_PATTERN`, so a canonical key (a bare
//     nodeId) never contains it and a composite key always does.
//   - `compositeNodeKey` produces exactly 0 separators (canonical) or exactly 3
//     (`namespace@nodeId@index@attempt`), so `parseCompositeNodeKey` classifies
//     any key by separator count, and `parse(encode(a)) = a`.
//
// Error channels (deliberate):
//   - `parseCompositeNodeKey → … | null` classifies untrusted stored bytes;
//     corrupt-entry callers build their own verdict message around the key.
//   - `compositeNodeKey` throws: a write-side constructor invariant (ADR-0080).
//     Every backend converts the throw to typed `checkpoint-write-failed`.
//   - Every rejection renders untrusted values through `safeDiagnosticRender`, so a
//     hostile `toString` can never trap inside this codec's own message.

import type { NodeId } from "../types/ids.js";
import { ID_PATTERN } from "../types/ids.js";
import { safeDiagnosticRender } from "../types/safe-error.js";

/** Default namespace applied when a composite save omits `namespace`. */
export const DEFAULT_NODE_NAMESPACE = "dag";

type CanonicalNodeKeyOpts = {
  readonly namespace?: undefined;
  readonly index?: undefined;
  readonly attempt?: undefined;
};

type IndexedNodeKeyOpts = {
  /** Defaults to `DEFAULT_NODE_NAMESPACE`. Must match `ID_PATTERN`. */
  readonly namespace?: string | undefined;
  /** Instance index for mapped/fan-out node instances; non-negative safe integer (default 0). */
  readonly index: number;
  /** Retry/attempt counter; non-negative safe integer (default 0). */
  readonly attempt?: number | undefined;
};

type AttemptedNodeKeyOpts = {
  /** Defaults to `DEFAULT_NODE_NAMESPACE`. Must match `ID_PATTERN`. */
  readonly namespace?: string | undefined;
  /** Instance index for mapped/fan-out node instances; non-negative safe integer (default 0). */
  readonly index?: number | undefined;
  /** Retry/attempt counter; non-negative safe integer (default 0). */
  readonly attempt: number;
};

/**
 * Per-call composite addressing on `saveNode` (ADR-0075). Canonical options are
 * empty and store under the bare `nodeId`; composite options carry `index`
 * and/or `attempt`, so mapped instances and retry attempts get distinct entries.
 * A namespace alone is unrepresentable for typed callers and rejected at runtime.
 */
export type CompositeNodeKeyOpts =
  | CanonicalNodeKeyOpts
  | IndexedNodeKeyOpts
  | AttemptedNodeKeyOpts;

/**
 * A namespace without `index`/`attempt` would be silently folded into the bare
 * `nodeId`, and a later composite save with `index: 0` would land on a different
 * entry — so it is rejected rather than folded.
 */
const assertNoNamespaceAlone = (opts: {
  readonly namespace?: string | undefined;
  readonly index?: number | undefined;
  readonly attempt?: number | undefined;
}): void => {
  if (opts.namespace !== undefined && opts.index === undefined && opts.attempt === undefined) {
    throw new Error(
      `Invalid composite node key opts: namespace ${safeDiagnosticRender(opts.namespace)} without index/attempt is ambiguous — ` +
        "a namespace-only address would be silently folded into the canonical nodeId; supply index and/or attempt to address a composite entry",
    );
  }
};

/** `NodeId`'s smart-constructor rule. The typeof guard matters: `RegExp.test` coerces non-strings. */
const isIdComponent = (value: unknown): value is NodeId =>
  typeof value === "string" && ID_PATTERN.test(value);

/**
 * Non-negative safe integer — the one rule for every counted component
 * (composite index/attempt, stored `nodeCount`). Never coerces a hostile value.
 */
export const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const assertIdComponent = (kind: string, value: string): void => {
  if (!isIdComponent(value)) {
    throw new Error(
      `Invalid composite node key ${kind} ${safeDiagnosticRender(value)}: must match ${ID_PATTERN.source} (no "@" — the composite separator)`,
    );
  }
};

const assertIndexOrAttempt = (kind: "index" | "attempt", value: number): void => {
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(
      `Invalid composite node key ${kind}: expected a non-negative safe integer, got ${safeDiagnosticRender(value)}`,
    );
  }
};

/**
 * Encode a nodeId (+ optional composite address) into its stored checkpoint key:
 * the bare `nodeId` when `index` and `attempt` are both absent, otherwise
 * `${namespace ?? "dag"}@${nodeId}@${index ?? 0}@${attempt ?? 0}`. The output
 * contract is enforced at runtime too, so a bypassed brand cannot mint an
 * unparseable key.
 *
 * @throws when `nodeId` or a supplied `namespace` is not `ID_PATTERN`-valid, when
 *         a namespace comes without index/attempt, or when a supplied
 *         `index`/`attempt` is not a non-negative safe integer.
 */
export const compositeNodeKey = (nodeId: NodeId, opts?: CompositeNodeKeyOpts): string => {
  // Validated even on the folded path: a canonical key containing "@" would collide.
  assertIdComponent("nodeId", nodeId);

  if (opts !== undefined) assertNoNamespaceAlone(opts);

  if (opts?.index === undefined && opts?.attempt === undefined) {
    return nodeId;
  }

  // `=== undefined`, not `??`: a forged `null` namespace must reach the assert and
  // be rejected, as `index`/`attempt` are, rather than silently take the default.
  // The in-memory and Redis backends pass `opts` straight here.
  const namespace = opts.namespace === undefined ? DEFAULT_NODE_NAMESPACE : opts.namespace;
  assertIdComponent("namespace", namespace);
  if (opts.index !== undefined) assertIndexOrAttempt("index", opts.index);
  if (opts.attempt !== undefined) assertIndexOrAttempt("attempt", opts.attempt);

  return `${namespace}@${nodeId}@${opts.index ?? 0}@${opts.attempt ?? 0}`;
};

/** Successful parse of a stored checkpoint nodeKey (see `parseCompositeNodeKey`). */
export type ParsedCompositeNodeKey =
  | { readonly form: "canonical"; readonly nodeId: NodeId }
  | {
      readonly form: "composite";
      // Validated by `ID_PATTERN` but deliberately not branded `NodeId`: it names a
      // keyspace, and a brand would make it assignable wherever a node id is expected.
      readonly namespace: string;
      readonly nodeId: NodeId;
      readonly index: number;
      readonly attempt: number;
    };

// The exact surface `String(n)` produces: no signs, no leading zeros.
const DECIMAL_FORM = /^(0|[1-9][0-9]*)$/;

const parseDecimalComponent = (raw: string): number | null => {
  if (!DECIMAL_FORM.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
};

/**
 * Parse a stored checkpoint nodeKey by separator count: 0 ⇒ canonical, exactly
 * 3 ⇒ composite with every component re-validated, anything else ⇒ `null`.
 * Fail-closed: an out-of-contract key (invalid nodeId, `@01@` index) is `null`,
 * never half-interpreted. Round-trips to the normalized address (defaults materialized).
 */
export const parseCompositeNodeKey = (key: string): ParsedCompositeNodeKey | null => {
  if (typeof key !== "string") return null;

  if (!key.includes("@")) {
    return isIdComponent(key) ? { form: "canonical", nodeId: key } : null;
  }

  const [namespace, nodeId, indexRaw, attemptRaw, ...extra] = key.split("@");
  if (indexRaw === undefined || attemptRaw === undefined || extra.length > 0) return null;
  if (!isIdComponent(namespace) || !isIdComponent(nodeId)) return null;
  const index = parseDecimalComponent(indexRaw);
  if (index === null) return null;
  const attempt = parseDecimalComponent(attemptRaw);
  if (attempt === null) return null;

  return { form: "composite", namespace, nodeId, index, attempt };
};
