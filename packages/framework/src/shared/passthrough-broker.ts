// Pass-through CapabilityBroker — an optional embedder convenience. It hands
// back the configured clients by reference, ignoring origin and `requires`, so
// it is observably equivalent to omitting the broker (which is what `runDag`
// does without `minting`). Mints nothing, references no identity provider.
//
// @satisfies FR-202, FR-203, FR-204, SC-005 (same client references), SC-008 (zero token requests)

import { ok } from "../types/result.js";
import type {
  CapabilityBroker,
  ScopedCapabilityHandle,
} from "../types/capability-broker.js";

/** `mintFor` resolves to `ok(clients)` — the same object — for every invocation. */
export const createPassthroughBroker = (
  clients: ScopedCapabilityHandle,
): CapabilityBroker => ({
  mintFor: (_inv, _requires) => Promise.resolve(ok(clients)),
});
