/**
 * Run context contract: a run's base NodeContext plus the authority it runs
 * under. The authority is handed through by identity; who a node mints as is
 * decided by the minting handle (`mintingAuthorityOf`, INV-6), so no origin is
 * built here (CT-4). Owned by the domain so `RunDagDeps.createContext` needs no
 * `http → adapters` import; implemented by `adapters/node-context-factory.ts`.
 */

import type { NodeContext, ScopedLlmMeter } from "@fuguejs/framework";
import type { RunAuthority } from "./run-authority-contract.js";

export interface NodeContextForDag {
  readonly ctx: NodeContext;
  readonly authority: RunAuthority;
  /** Host-owned decorator for the LLM capability bindings minted under the run's minting authority. */
  readonly meterMintedLlm: ScopedLlmMeter;
}
