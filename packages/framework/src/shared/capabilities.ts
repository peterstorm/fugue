// Run-start capability validation: every required capability must be satisfied
// by the wired NodeContext before any `node.run` is called. Lookup is dynamic
// (`ctx[cap]`) so `CapabilityRegistry` augmentations work (ADR-0051).

import type { DagDef } from "../types/dag.js";
import type {
  BaseNodeContext,
  Capability,
  ValidatedNodeContext,
} from "../types/node.js";
import {
  brandAsValidatedNodeContext,
  BUILTIN_CAPABILITY_KEYS,
  RESERVED_NON_CAPABILITY_KEYS,
} from "../types/node.js";
import type { FrameworkError, MissingCapability } from "../types/errors.js";
import type { CapabilityBroker } from "../types/capability-broker.js";
import { type Result, ok, err } from "../types/result.js";

/**
 * Verify every capability in `union(node.requires)` resolves to a non-null value
 * on `ctx`, reporting all gaps in one Err. On success returns the phantom-branded
 * `ValidatedNodeContext` downstream code requires.
 *
 * A capability a wired minting `broker` `provides()` is resolved at node dispatch,
 * so it is not required on the boot-scoped `ctx` here.
 */
export const validateCapabilities = (
  dag: Pick<DagDef, "nodes">,
  ctx: BaseNodeContext,
  broker?: CapabilityBroker,
): Result<ValidatedNodeContext, FrameworkError> => {
  const missing: MissingCapability[] = [];
  // `== null` covers both an unwired custom capability (absent) and an unwired built-in (null).
  const dynamicCtx = ctx as Partial<Record<Capability, unknown>>;
  // A capability named like a reserved infrastructure field (e.g. `logger`) can
  // never be wired — `makeNodeContext` refuses to spread it — so `ctx[cap]` would
  // resolve to the infra value. Fail closed: treat it as missing, even if a broker claims it.
  const reservedNonCapabilityKeys: ReadonlySet<string> = new Set(RESERVED_NON_CAPABILITY_KEYS);
  const builtinCapabilityKeys: ReadonlySet<string> = new Set(BUILTIN_CAPABILITY_KEYS);
  for (const node of dag.nodes) {
    for (const cap of node.requires) {
      if (reservedNonCapabilityKeys.has(cap)) {
        missing.push({ nodeId: node.id, capability: cap });
        continue;
      }
      if (broker?.provides?.(cap)) {
        // Seam contract with `mergeScopedCapabilities`: every capability exempted
        // here must survive the dispatch-time merge, which refuses built-in keys.
        // A broker claiming a built-in would silently widen authority (the node
        // runs on the static client), so fail loudly. If broker-minted built-ins
        // land (FR-209), change both guards together.
        if (builtinCapabilityKeys.has(cap)) {
          return err({
            kind: "validation" as const,
            nodeId: node.id,
            message:
              `broker claims provides("${cap}") but "${cap}" is a built-in capability key the ` +
              `dispatch-time merge never overlays — wire it statically or extend the merge first`,
          });
        }
        continue;
      }
      if (dynamicCtx[cap] == null) {
        missing.push({ nodeId: node.id, capability: cap });
      }
    }
  }
  // Destructure to prove the non-empty `missing` tuple without a cast.
  const [first, ...rest] = missing;
  if (first !== undefined) {
    return err({
      kind: "missing-capability" as const,
      missing: [first, ...rest],
    });
  }
  return ok(brandAsValidatedNodeContext(ctx));
};
