// Ergonomic NodeContext constructor: fills `logger`/`tracer`/`observer` with
// no-op defaults; capabilities stay as supplied and are validated at run start.
// Built-in capabilities may be top-level fields or in the `capabilities` record;
// custom ones only in the record (ADR-0051).

import type { NodeContext, NodeContextInit } from "../types/node.js";
import type { Result } from "../types/result.js";
import { err, ok } from "../types/result.js";
import { BUILTIN_CAPABILITY_KEYS, RESERVED_NON_CAPABILITY_KEYS } from "../types/node.js";
import { runId as brandRunId, dagId as brandDagId } from "../types/ids.js";
import { consoleLogger, noopObserver, noopTracer } from "./defaults.js";

// Names a custom capability may not use: a same-named spread would clobber a
// framework-guaranteed context field (built-ins, infrastructure) or the prototype.
const PROTOTYPE_META_KEYS = [
  "__proto__",
  "prototype",
  "constructor",
] as const;

const RESERVED_CONTEXT_KEYS: ReadonlySet<string> = new Set<string>([
  ...BUILTIN_CAPABILITY_KEYS,
  ...RESERVED_NON_CAPABILITY_KEYS,
  ...PROTOTYPE_META_KEYS,
]);

const builtInCapability = <K extends (typeof BUILTIN_CAPABILITY_KEYS)[number]>(
  init: NodeContextInit,
  caps: NonNullable<NodeContextInit["capabilities"]>,
  key: K,
): NodeContext[K] => {
  const direct = Object.hasOwn(init, key) ? init[key] : undefined;
  const bagValue = Object.hasOwn(caps, key) ? caps[key] : null;
  return (direct !== undefined ? direct : bagValue ?? null) as NodeContext[K];
};

/** Create a null-prototype context of own data properties only. */
const contextWithOwnCapabilities = (
  base: NodeContext,
  entries: readonly (readonly [string, unknown])[],
): NodeContext => Object.setPrototypeOf(
  { ...base, ...Object.fromEntries(entries) },
  null,
);

export const makeNodeContext = (init: NodeContextInit): NodeContext => {
  // A present non-undefined top-level value wins, including explicit `null`;
  // absent or `undefined` falls back to the capabilities record.
  const caps = Object.hasOwn(init, "capabilities")
    ? init.capabilities ?? {}
    : {};

  // Brands are erased at runtime, so ids are revalidated at this boundary.
  const base = contextWithOwnCapabilities({
    runId: brandRunId(init.runId),
    dagId: brandDagId(init.dagId),
    logger: init.logger ?? consoleLogger,
    tracer: init.tracer ?? noopTracer,
    observer: init.observer ?? noopObserver,
    cache: builtInCapability(init, caps, "cache"),
    checkpointWriter: init.checkpointWriter ?? null,
    llm: builtInCapability(init, caps, "llm"),
    prompts: builtInCapability(init, caps, "prompts"),
    judgeLlm: builtInCapability(init, caps, "judgeLlm"),
    http: builtInCapability(init, caps, "http"),
    clock: builtInCapability(init, caps, "clock"),
    budget: builtInCapability(init, caps, "budget"),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
    ...(init.contentFilter !== undefined ? { contentFilter: init.contentFilter } : {}),
    ...(init.idempotencyNamespace !== undefined ? { idempotencyNamespace: init.idempotencyNamespace } : {}),
  } as NodeContext, []);

  // Custom capabilities; augmentation could name one like a reserved field.
  const customEntries = Object.entries(caps).filter(
    ([k, v]) => !RESERVED_CONTEXT_KEYS.has(k) && v != null,
  );

  if (customEntries.length === 0) return base;

  return contextWithOwnCapabilities(base, customEntries);
};

export type CapabilityMergeError = {
  readonly kind: "reserved-capability";
  readonly key: string;
};

/**
 * Layer broker-minted per-node handles over the base context's static clients,
 * producing the context a node's `run` receives. A non-null reserved or built-in
 * key is a typed failure (continuing on the static client would hide authority
 * divergence); null entries are dropped, and an empty mint returns `base` itself.
 *
 * Seam contract with `validateCapabilities`, which rejects a broker claiming a
 * built-in: if broker-minted built-ins land (FR-209), change both guards together.
 */
export const mergeScopedCapabilities = (
  base: NodeContext,
  scoped: Readonly<Record<string, unknown>>,
): Result<NodeContext, CapabilityMergeError> => {
  const entries: [string, unknown][] = [];
  for (const [k, v] of Object.entries(scoped)) {
    if (v == null) continue;
    if (RESERVED_CONTEXT_KEYS.has(k)) {
      return err({ kind: "reserved-capability", key: k });
    }
    entries.push([k, v]);
  }
  if (entries.length === 0) return ok(base);
  return ok(contextWithOwnCapabilities(base, entries));
};
