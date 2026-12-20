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

export type SideEffectProfile<I = unknown, O = unknown> =
  | { readonly kind: "none"; readonly resource?: never }
  | {
      readonly kind: "reads";
      readonly resource: ResourceName;
      /**
       * The freshness witness of the node's output; the framework stamps this
       * node's `resource`. Absent skips freshness tracking.
       * Example: `(output) => witnessValue("version", String(output.xmin))`
       */

      readonly extractWitness?: (output: O) => WitnessValue;
    }
  | ({
      readonly kind: "writes";
      readonly resource: ResourceName;
      readonly idempotencyKey?: (input: I) => string;
    } & WriteFreshnessExtractors<I, O>)
  | {
      readonly kind: "external-call";
      readonly resource: ResourceName;
      readonly idempotencyKey?: (input: I) => string;
    };
