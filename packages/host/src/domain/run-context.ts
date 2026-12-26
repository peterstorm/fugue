/**
 * Run context contract: a run's base NodeContext and its LLM meter. The run's
 * authority is not part of it: who a node mints as is decided by the minting
 * handle (`mintingAuthorityOf`, INV-6). Owned by the domain so
 * `RunDagDeps.createContext` needs no `http → adapters` import; implemented by
 * `adapters/node-context-factory.ts`.
 */

import type { NodeContext, ScopedLlmMeter } from "@fuguejs/framework";

export interface NodeContextForDag {
  readonly ctx: NodeContext;
  /** Host-owned decorator for the LLM capability bindings minted under the run's minting authority. */
  readonly meterMintedLlm: ScopedLlmMeter;
}
