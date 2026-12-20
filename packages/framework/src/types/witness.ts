/**
 * Witness primitives — the branded resource identity and the witness values
 * built on it. A leaf beneath both `freshness.ts` and `side-effects.ts`, which
 * keeps them out of an import cycle.
 */

import type { RunId, NodeId } from "./ids.js";


declare const __freshnessExecutionEpochBrand: unique symbol;

/**
 * Non-negative generation of freshness-producing node executions within one
 * run. Ordinary bookkeeping retries preserve it; every valid HITL reroute
 * increments it before replacement work executes.
 */
export type FreshnessExecutionEpoch = number & {
  readonly [__freshnessExecutionEpochBrand]: void;
};

/** Smart constructor for the durable execution epoch. */
export const freshnessExecutionEpoch = (value: number): FreshnessExecutionEpoch => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("FreshnessExecutionEpoch must be a non-negative safe integer");
  }
  return value as FreshnessExecutionEpoch;
};

/** @internal — use only after a persistence boundary validated the number. */
export const __brandFreshnessExecutionEpoch = (value: number): FreshnessExecutionEpoch =>
  value as FreshnessExecutionEpoch;

export type WitnessKind =
  | "version"          // monotonic integer (Hibernate @Version, Mongo __v)
  | "etag"             // hash-based (HTTP, S3, DynamoDB)
  | "timestamp"        // ms-precision timestamp (poor man's version)
  | "lsn"              // log sequence number (Postgres WAL)
  | "idempotency-key"  // request-scoped (Stripe, Plaid)
  | "custom";

// Enforced at mint time and on persisted bytes, so a cast or plain-JS caller
// cannot mint an off-contract witness.
const WITNESS_KIND_ALLOW_LIST = {
  version: true,
  etag: true,
  timestamp: true,
  lsn: true,
  "idempotency-key": true,
  custom: true,
} as const satisfies Readonly<Record<WitnessKind, true>>;

export const isWitnessKind = (value: unknown): value is WitnessKind =>
  typeof value === "string" && Object.hasOwn(WITNESS_KIND_ALLOW_LIST, value);

const assertWitnessKind = (kind: WitnessKind): void => {
  if (!isWitnessKind(kind)) {
    // Deterministic: an off-contract kind fails identically on every retry.
    throw new TypeError(
      `Witness kind must be one of ${Object.keys(WITNESS_KIND_ALLOW_LIST).join(", ")}; got ${typeof kind === "string" ? `"${kind}"` : typeof kind}`,
    );
  }
};


declare const __resourceNameBrand: unique symbol;

/**
 * Branded resource identifier shared between `SideEffectProfile.resource` and
 * `Witness.resource`. Non-empty; `system:entity[:id]` is a convention only.
 */
export type ResourceName = string & { readonly [__resourceNameBrand]: void };

/** Smart constructor for ResourceName. Validates non-empty. */
export const resourceName = (name: string): ResourceName => {
  if (!name) {
    throw new Error("ResourceName must be non-empty");
  }
  return name as ResourceName;
};

/** @internal — bypass validation for deserialization/test fixtures. */
export const __brandResourceName = (name: string): ResourceName => name as ResourceName;

declare const __witnessBrand: unique symbol;

export type Witness = {
  readonly kind: WitnessKind;
  /** Must match `NodeDef.sideEffects.resource` for framework cross-referencing. */
  readonly resource: ResourceName;
  /** Opaque to the framework — never parsed or compared beyond string equality. */
  readonly value: string;
} & { readonly [__witnessBrand]: void };

/**
 * The resource-free part of a witness, returned by the self-referential
 * extractors (`extractWitness`, `extractNewWitness`); the framework stamps the
 * node's own resource at emission, so a mismatch is unrepresentable.
 * `extractConditionedOn` returns a full `Witness` because a write may be
 * conditioned on a different resource. Unbranded: `stampWitness` re-validates.
 */
export type WitnessValue = {
  readonly kind: WitnessKind;
  /** Opaque to the framework — never parsed or compared beyond string equality. */
  readonly value: string;
  /** Always absent — the framework stamps the resource. Makes a full `Witness` unassignable here. */
  readonly resource?: never;
};

// A closed kind and a non-empty value. `freshness-emission.ts` converts the
// throw to a typed `node-crash`.
const assertWitnessFields = (kind: WitnessKind, value: string): void => {
  assertWitnessKind(kind);
  if (!value) {
    throw new Error("Witness value must be non-empty");
  }
};

/** Smart constructor for a resource-free witness value. Validates non-empty value and closed kind. */
export const witnessValue = (kind: WitnessKind, value: string): WitnessValue => {
  assertWitnessFields(kind, value);
  return { kind, value };
};

/** Smart constructor for a full `Witness`; the branded `ResourceName` cannot be swapped with `value`. */
export const witness = (
  kind: WitnessKind,
  resource: ResourceName,
  value: string,
): Witness => {
  assertWitnessFields(kind, value);
  return { kind, resource, value } as Witness;
};

/**
 * Stamp a `WitnessValue` with the node's own resource.
 *
 * @internal — called only by `dag-runtime/freshness-emission.ts`.
 */
export const stampWitness = (resource: ResourceName, wv: WitnessValue): Witness => {
  // Name the authoring mistake (an extractor that returned nothing) instead
  // of an opaque TypeError.
  if (!wv || typeof wv !== "object") {
    throw new Error("witness extractor returned no WitnessValue (expected { kind, value })");
  }
  // A `resource` smuggled onto `wv` at runtime is ignored.
  return witness(wv.kind, resource, wv.value);
};

/**
 * @internal — Bypass validation for trusted internal code (deserialization,
 * replay, test fixtures). NOT part of the public API.
 */
export const __brandWitness = (w: {
  kind: WitnessKind;
  resource: string;
  value: string;
}): Witness => w as Witness;

/**
 * One successful write to a resource: the conflicting-write record of
 * freshness conflicts and violations, and the freshness index lookup result.
 */
export interface WriteEntry {
  readonly runId: RunId;
  readonly nodeId: NodeId;
  /** Distinguishes a replacement execution from a retry of its bookkeeping. */
  readonly executionEpoch: FreshnessExecutionEpoch;
  readonly newWitness: Witness;
  readonly succeededAtMs: number;
}

/**
 * Project a `WriteEntry` out of any value carrying its fields. A fresh object,
 * so an observer event never aliases an index's internal entry.

 */
export const writeEntryOf = (source: WriteEntry): WriteEntry => ({
  runId: source.runId,
  nodeId: source.nodeId,
  executionEpoch: source.executionEpoch,
  newWitness: source.newWitness,
  succeededAtMs: source.succeededAtMs,
});

