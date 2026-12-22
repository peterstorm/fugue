import { z } from "zod";
import type { NodeDef, Capability, EffectNodeContext } from "../types/node.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import type { KeyedSideEffects, UnkeyedSideEffects } from "../types/side-effects.js";
import { resourceName } from "../types/freshness.js";
import { nodeId } from "../types/ids.js";
import type { NodeId } from "../types/ids.js";

type FetchSideEffects<I, O> = KeyedSideEffects<I, O> | UnkeyedSideEffects<I, O>;

export interface FetchNodeConfig<
  I,
  O,
  R extends readonly Capability[] = readonly [],
  S extends FetchSideEffects<I, O> = UnkeyedSideEffects<I, O>,
> {
  readonly id: string;
  readonly inputSchema: z.ZodType<I>;
  readonly outputSchema: z.ZodType<O>;
  readonly fetch: (input: I, ctx: EffectNodeContext<R, S>) => Promise<Result<O, FrameworkError>>;
  /**
   * Side-effect profile. Defaults to `{ kind: "reads", resource: id }`. With an
   * `idempotencyKey`, `fetch` reads the scoped key as `ctx.idempotencyKey`.
   */
  readonly sideEffects?: S;
  /**
   * Capabilities, typed non-null on `fetch`'s `ctx`. Defaults to `[]`.
   *
   * @example
   * ```ts
   * createFetchNode({
   *   id: "lookup-user",
   *   requires: ["db"] as const,
   *   fetch: async (input, ctx) => {
   *     // ctx.db is typed and non-null here
   *     return ctx.db.queryOne(UserSchema, "SELECT * FROM users WHERE id = $1", [input.userId]);
   *   },
   * })
   * ```
   */
  readonly requires?: R;
}

type Declared<C extends { readonly sideEffects?: unknown }> = C & { readonly sideEffects: NonNullable<C["sideEffects"]> };

/** Create a fetch node that retrieves external state (API, database). Defaults to `sideEffects: { kind: "reads", resource: id }`. */
export function createFetchNode<I, O, R extends readonly Capability[] = readonly []>(
  config: Declared<FetchNodeConfig<I, O, R, KeyedSideEffects<I, O>>>,
): NodeDef<I, O, FrameworkError, R, KeyedSideEffects<I, O>> & { readonly id: NodeId };
export function createFetchNode<I, O, R extends readonly Capability[] = readonly []>(
  config: FetchNodeConfig<I, O, R>,
): NodeDef<I, O, FrameworkError, R> & { readonly id: NodeId };
export function createFetchNode<I, O, R extends readonly Capability[] = readonly []>(
  config: Declared<FetchNodeConfig<I, O, R, FetchSideEffects<I, O>>>,
): NodeDef<I, O, FrameworkError, R, FetchSideEffects<I, O>> & { readonly id: NodeId };
export function createFetchNode<I, O, R extends readonly Capability[]>(
  config: FetchNodeConfig<I, O, R, FetchSideEffects<I, O>> | FetchNodeConfig<I, O, R, KeyedSideEffects<I, O>>,
): (NodeDef<I, O, FrameworkError, R, FetchSideEffects<I, O>> | NodeDef<I, O, FrameworkError, R, KeyedSideEffects<I, O>>) & { readonly id: NodeId } {
  return {
    id: nodeId(config.id),
    kind: "fetch",
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    requires: (config.requires ?? ([] as const)) as R,
    sideEffects: config.sideEffects ?? { kind: "reads", resource: resourceName(config.id) },
    confidence: { mode: "none" },
    // The overloads pair a fetch that needs its key with a profile that declares one.
    run: config.fetch as FetchNodeConfig<I, O, R, FetchSideEffects<I, O>>["fetch"],
  };
}

/** A source node (C0): a root fetch that consumes no DAG input, so it has no `inputSchema`. */
export interface SourceNodeConfig<
  O,
  R extends readonly Capability[] = readonly [],
  S extends FetchSideEffects<void, O> = UnkeyedSideEffects<void, O>,
> {
  readonly id: string;
  readonly outputSchema: z.ZodType<O>;
  readonly fetch: (ctx: EffectNodeContext<R, S>) => Promise<Result<O, FrameworkError>>;
  /** Side-effect profile. Defaults to `{ kind: "reads", resource: id }`. */
  readonly sideEffects?: S;
  /** Capabilities this source node requires. Defaults to `[]`. */
  readonly requires?: R;
}

type SourceIdentity = { readonly id: NodeId; readonly isSource: true };

/**
 * Create a source node: a root (zero incoming edges) producing its output from
 * the context alone, marked `isSource: true` with the unit `z.void()` input schema.
 *
 * ```ts
 * const fetchWeights = createSourceNode({
 *   id: "fetch-weights",
 *   outputSchema: WeightsSchema,
 *   requires: ["documents"] as const,
 *   fetch: async (ctx) => readWeights(ctx.documents),
 * });
 * ```
 */
export function createSourceNode<O, R extends readonly Capability[] = readonly []>(
  config: Declared<SourceNodeConfig<O, R, KeyedSideEffects<void, O>>>,
): NodeDef<void, O, FrameworkError, R, KeyedSideEffects<void, O>> & SourceIdentity;
export function createSourceNode<O, R extends readonly Capability[] = readonly []>(
  config: SourceNodeConfig<O, R>,
): NodeDef<void, O, FrameworkError, R> & SourceIdentity;
export function createSourceNode<O, R extends readonly Capability[] = readonly []>(
  config: Declared<SourceNodeConfig<O, R, FetchSideEffects<void, O>>>,
): NodeDef<void, O, FrameworkError, R, FetchSideEffects<void, O>> & SourceIdentity;
export function createSourceNode<O, R extends readonly Capability[]>(
  config: SourceNodeConfig<O, R, FetchSideEffects<void, O>> | SourceNodeConfig<O, R, KeyedSideEffects<void, O>>,
): (NodeDef<void, O, FrameworkError, R, FetchSideEffects<void, O>> | NodeDef<void, O, FrameworkError, R, KeyedSideEffects<void, O>>) & SourceIdentity {
  return {
    id: nodeId(config.id),
    kind: "fetch",
    isSource: true,
    inputSchema: z.void(),
    outputSchema: config.outputSchema,
    requires: (config.requires ?? ([] as const)) as R,
    sideEffects: config.sideEffects ?? { kind: "reads", resource: resourceName(config.id) },
    confidence: { mode: "none" },
    run: (_input: void, ctx: EffectNodeContext<R, FetchSideEffects<void, O>>) => (config.fetch as SourceNodeConfig<O, R, FetchSideEffects<void, O>>["fetch"])(ctx),
  };
}
