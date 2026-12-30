/**
 * Side-effects taxonomy for node declarations. Freshness extractors sit on
 * the variant they apply to. Closures are safe here: profiles appear only on
 * in-process observer events, never on the durable event log.
 */

import type { Witness, WitnessValue, ResourceName } from "./witness.js";

export type SideEffectKind = "none" | "reads" | "writes" | "external-call";

type WriteFreshnessExtractors<I, O> =
  | {
      readonly extractConditionedOn?: never;
      readonly extractNewWitness?: never;
    }
  | {
      /** The witness this write is conditioned on; a full witness, since it may name another resource. */
      readonly extractConditionedOn: (input: I) => Witness;
      /** The framework stamps the write node's resource onto this value. */
      readonly extractNewWitness: (output: O) => WitnessValue;
    };

type Writes<I, O> = {
  readonly kind: "writes";
  readonly resource: ResourceName;
} & WriteFreshnessExtractors<I, O>;

interface ExternalCall {
  readonly kind: "external-call";
  readonly resource: ResourceName;
}

// A node or a tool can run again after its effect happened: a retry, or a resume
// after a crash. So an effect declares one of these two; neither or both is refused.

interface Keyed<I> {
  /**
   * Names the command, from the input alone, so that a repeat has the same key.
   * The node or tool reads it, scoped by the framework, as `ctx.idempotencyKey` and
   * passes it to the system that deduplicates (ADR-0118). A tool's input is
   * chosen by the model: use what identifies the command, such as an order id,
   * and leave free text out, which a retry can word differently (ADR-0140).
   */
  readonly idempotencyKey: (input: I) => string;
  readonly safeToRepeat?: never;
}

interface SafeToRepeat {
  /** Why performing the effect twice is harmless, e.g. `"upsert by order id"`. */
  readonly safeToRepeat: string;
  readonly idempotencyKey?: never;
}

/** An effect whose node receives `ctx.idempotencyKey`. */
export type KeyedSideEffects<I = unknown, O = unknown> = (Writes<I, O> | ExternalCall) & Keyed<I>;

/** A profile whose node has no `ctx.idempotencyKey`. */
export type UnkeyedSideEffects<I = unknown, O = unknown> =
  | { readonly kind: "none"; readonly resource?: never; readonly idempotencyKey?: never }
  | {
      readonly kind: "reads";
      readonly resource: ResourceName;
      /**
       * The freshness witness of the node's output; the framework stamps this
       * node's `resource`. Absent skips freshness tracking.
       * Example: `(output) => witnessValue("version", String(output.xmin))`
       */
      readonly extractWitness?: (output: O) => WitnessValue;
      readonly idempotencyKey?: never;
    }
  | ((Writes<I, O> | ExternalCall) & SafeToRepeat);

/** A model call: repeating it costs money but changes nothing, so an `llm` node declares neither. */
export type ModelCallSideEffects = ExternalCall & {
  readonly idempotencyKey?: never;
  readonly safeToRepeat?: never;
};

export type SideEffectProfile<I = unknown, O = unknown> =
  | KeyedSideEffects<I, O>
  | UnkeyedSideEffects<I, O>
  | ModelCallSideEffects;

type ToolEffect = { readonly kind: "writes"; readonly resource: ResourceName } | ExternalCall;

/** An effect of a tool that a model calls; the tool receives `ctx.idempotencyKey`. */
export type KeyedToolSideEffects<I = unknown> = ToolEffect & Keyed<I>;

/** A tool's profile without a key: no effect, or one that is harmless to repeat. */
export type UnkeyedToolSideEffects =
  | { readonly kind: "none"; readonly resource?: never; readonly idempotencyKey?: never; readonly safeToRepeat?: never }
  | { readonly kind: "reads"; readonly resource: ResourceName; readonly idempotencyKey?: never; readonly safeToRepeat?: never }
  | (ToolEffect & SafeToRepeat);

/**
 * What a tool that a model calls does outside. A node's profile (ADR-0118)
 * without the freshness extractors: a tool has no place in the run's event log.
 */
export type ToolSideEffects<I = unknown> = KeyedToolSideEffects<I> | UnkeyedToolSideEffects;
