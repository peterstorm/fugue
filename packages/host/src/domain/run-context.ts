/**
 * Run context contract: the domain-owned shape of "a run's base NodeContext
 * plus the authority it runs under".
 *
 * The authority is the run's admitted `RunAuthority`, handed through by
 * identity: the context factory derives nothing from it. Who a node mints as
 * is decided once, by the run-authority lifecycle's minting handle
 * (`mintingAuthorityOf`, INV-6), whose origin is `originOf` that same
 * authority; no origin is built here (CT-4).
 *
 * Lives in `domain/` (not the adapter that implements it) so the HTTP layer's
 * `RunDagDeps.createContext` port names its contract without an inward-pointing
 * `http → adapters` import: the port type is owned by the consumer/domain and
 * IMPLEMENTED by `adapters/node-context-factory.ts`.
 */

import type { NodeContext, ScopedLlmMeter } from "@fuguejs/framework";
import type { RunAuthority } from "./run-authority-contract.js";

/** The base NodeContext for a run, the authority it runs under, and the LLM meter for minted bindings. */
export interface NodeContextForDag {
  readonly ctx: NodeContext;
  /** The run's authority, the very value the factory was handed. */
  readonly authority: RunAuthority;
  /** Host-owned decorator for the LLM capability bindings minted under the run's minting authority. */
  readonly meterMintedLlm: ScopedLlmMeter;
}
