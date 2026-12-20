// CapabilityBroker — the per-invocation authority seam (FR-201).
//
// `CapabilityHandle` owns lifecycle (connect/close/healthCheck, pools) and
// stays boot-scoped (FR-205); the broker owns authority: given one node
// `Invocation` and its `requires`, the scoped client set it may use. Wiring no
// broker skips per-node minting entirely (US3, FR-202/203, SC-005); see also
// `../shared/passthrough-broker.ts`. The minting broker lives in the host
// (FR-206); nothing here names an identity provider (FR-204).

import type { Result } from "./result.js";
import type { FrameworkError } from "./errors.js";
import type { Capability, CapabilityRegistry } from "./node.js";
import type { LlmClient, LlmPricingModel } from "./llm.js";
import type {
  HasNoExtraSymbolMembers,
  RunScopedLlmOperations,
} from "./capability-handle.js";
import type { RunId, DagId, NodeId } from "./ids.js";

/**
 * Tagged dispatch bindings resolved for one invocation: dispatch meters every
 * `llm` binding and unwraps each `client` before merging it into a context.
 */
export type ScopedLlmCapability<T extends LlmClient = LlmClient> =
  HasNoExtraSymbolMembers<T> extends true
    ? {
        readonly clientKind: "llm";
        readonly client: T;
        readonly pricingModel: LlmPricingModel;
        readonly runScopedOperations: RunScopedLlmOperations<T>;
      }
    : never;

export type ScopedNonLlmCapability<T> = {
  readonly clientKind: "non-llm";
  readonly client: T;
};

type ScopedCapabilityValue<T> =
  [Extract<T, LlmClient>] extends [never]
    ? ScopedNonLlmCapability<T>
    : [Exclude<T, LlmClient>] extends [never]
      ? ScopedLlmCapability<Extract<T, LlmClient>>
      : never;

export type ScopedCapabilityHandle = Partial<{
  readonly [K in Capability]: ScopedCapabilityValue<CapabilityRegistry[K]>;
}>;

/** Host-owned decorator for a broker-delivered LLM binding. */
export type ScopedLlmMeter = (
  capability: Capability,
  binding: ScopedLlmCapability,
  nodeId: NodeId,
) => Result<LlmClient, FrameworkError>;

/** Agent or user authority; the discriminant makes ambiguous blends unrepresentable. */
export type InvocationOrigin =
  | { readonly kind: "agent"; readonly agentClientId: string }
  | { readonly kind: "user"; readonly sub: string; readonly agentClientId: string };

/**
 * One complete per-node authority. Broker, origin, and LLM meter travel
 * together because run-start exemptions are valid only when dispatch can mint
 * and safely materialize every advertised binding.
 */
export interface MintingAuthority {
  readonly broker: CapabilityBroker;
  readonly origin: InvocationOrigin;
  readonly meterLlm: ScopedLlmMeter;
}

/** Authority identity plus the correlation triple for one node dispatch. */
export interface Invocation {
  readonly origin: InvocationOrigin;
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
}

/** Correlation data supplied beside the authority-owned origin. */
export interface InvocationCorrelation {
  readonly runId: RunId;
  readonly dagId: DagId;
  readonly nodeId: NodeId;
}

/** Derive origin from the authority so dispatch cannot claim another identity. */
export const invocationFor = (
  authority: MintingAuthority,
  correlation: InvocationCorrelation,
): Invocation => ({
  origin: authority.origin,
  runId: correlation.runId,
  dagId: correlation.dagId,
  nodeId: correlation.nodeId,
});

/**
 * The per-invocation authority seam. Errors flow on the `Result` channel,
 * never thrown. Custom registry LLMs are metered before merge, so broker
 * authority cannot create an unmetered provider path (FR-209); built-in keys
 * stay static.
 */
export type CapabilityBroker = {
  // A function property, not method shorthand, so parameters are checked contravariantly.
  readonly mintFor: (
    inv: Invocation,
    requires: readonly Capability[],
  ) => Promise<Result<ScopedCapabilityHandle, FrameworkError>>;

  /**
   * Whether this broker mints `cap` at dispatch, so `validateCapabilities`
   * does not require it on the base context. Absent means it provides nothing.
   */

  readonly provides?: (cap: Capability) => boolean;
};
