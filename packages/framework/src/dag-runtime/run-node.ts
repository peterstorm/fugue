// runNodeShared — single implementation of per-node execution.
//
// Event shape follows the execution path: checkpoint hits emit `node-skipped`;
// input assembly/validation can fail before `node-start`; dispatched execution
// emits `node-start` followed by `node-end` or `node-error`. After a successful
// run, the output is written through `ctx.checkpointWriter` when one is wired.

import type { Result } from "../types/result.js";
import { ok, err } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import {
  messageOf,
  asNodeFrameworkError,
  PersistedFrameworkErrorSchema,
} from "../types/errors.js";
import { safeErrorMessage } from "../types/safe-error.js";
import type {
  Capability,
  CheckpointWriter,
  NodeContext,
  TypedNodeContext,
  ValidatedNodeContext,
} from "../types/node.js";
import type {
  MintingAuthority,
  ScopedLlmCapability,
  ScopedNonLlmCapability,
} from "../types/capability-broker.js";
import { invocationFor } from "../types/capability-broker.js";
import { mergeScopedCapabilities } from "../shared/make-node-context.js";
import type { NodeId, DagId } from "../types/ids.js";
import { tryLlmModelId } from "../types/llm.js";
import { emit } from "./emit.js";
import { readOwnDataProperty } from "../types/own-data.js";
import { bestEffort } from "./best-effort.js";
import { validateInput, validateOutput } from "../shared/validate.js";
import { buildNodeInput } from "../shared/build-input.js";
import { idempotencyKeyFor } from "../shared/idempotency-key.js";
import { withTracedNodeSpan, EMPTY_OUTCOME, type NodeSpanOutcome } from "./node-span.js";
import { resolveContentFilter } from "../tracing/content-filter.js";
import type { IncomingSources } from "../shared/incoming.js";
import type { DagDef } from "../types/dag.js";
import type { ExecutionScope } from "./execution-scope.js";
import type { FreshnessExecutionEpoch } from "../types/witness.js";
import { runMappedFan } from "./run-mapped-fan.js";

const brokerContractViolation = (
  nodeId: NodeId,
  detail: string,
): FrameworkError => ({
  kind: "node-crash",
  nodeId,
  retriability: "non-retriable",
  message: `broker.mintFor violated the port contract: ${detail}`,
});

/**
 * Parse the untrusted outer capability bag without reading any capability value.
 * Opaque clients stay reference-identical; only their container is rebuilt as a
 * frozen null-prototype record of own string data properties.
 */
type CapabilityBagSnapshot = Readonly<Record<string, unknown>>;

const snapshotScopedCapabilities = (
  value: unknown,
): Result<CapabilityBagSnapshot, string> => {
  if (value === null || typeof value !== "object") {
    return err("ok(value) must contain a non-null object capability bag");
  }

  try {
    if (Array.isArray(value)) {
      return err("ok(value) must not contain an array capability bag");
    }

    const snapshot = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        return err("capability bag keys must be strings");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined) {
        return err(`capability bag property '${key}' disappeared during inspection`);
      }
      if (!Object.hasOwn(descriptor, "value")) {
        return err(`capability bag property '${key}' must be a data property`);
      }
      Object.defineProperty(snapshot, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
    return ok(Object.freeze(snapshot));
  } catch (caught) {
    return err(`capability bag could not be inspected safely: ${safeErrorMessage(caught)}`);
  }
};

/** Parse the broker's whole Result envelope once; no hostile object escapes. */
const parseBrokerResult = (
  value: unknown,
  nodeId: NodeId,
): Result<CapabilityBagSnapshot, FrameworkError> => {
  const violation = (detail: string): Result<CapabilityBagSnapshot, FrameworkError> =>
    err(brokerContractViolation(nodeId, detail));

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return violation("return value must be a Result object");
  }

  try {
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) {
      return violation("Result keys must be strings");
    }

    const okRead = readOwnDataProperty(value, "ok");
    if (okRead === undefined) {
      return violation("Result.ok must be an own data property");
    }

    let payloadKey: "value" | "error";
    if (okRead.value === true) payloadKey = "value";
    else if (okRead.value === false) payloadKey = "error";
    else return violation("Result.ok must be exactly true or false");
    if (keys.length !== 2 || !keys.includes("ok") || !keys.includes(payloadKey)) {
      return violation(`Result must contain exactly 'ok' and '${payloadKey}'`);
    }

    const payloadRead = readOwnDataProperty(value, payloadKey);
    if (payloadRead === undefined) {
      return violation(`Result.${payloadKey} must be an own data property`);
    }

    if (payloadKey === "value") {
      const capabilities = snapshotScopedCapabilities(payloadRead.value);
      return capabilities.ok
        ? ok(capabilities.value)
        : violation(capabilities.error);
    }

    const frameworkError = PersistedFrameworkErrorSchema.safeParse(payloadRead.value);
    return frameworkError.success
      ? err(frameworkError.data)
      : violation("err(error) must contain a valid FrameworkError");
  } catch (caught) {
    return violation(`Result could not be inspected safely: ${safeErrorMessage(caught)}`);
  }
};

const ownDataValue = (
  value: object,
  key: PropertyKey,
): Result<unknown, string> => {
  const read = readOwnDataProperty(value, key);
  return read !== undefined
    ? ok(read.value)
    : err(`scoped binding '${String(key)}' must be an own data property`);
};

const parsePricingModel = (
  binding: object,
): Result<ScopedLlmCapability["pricingModel"], string> => {
  const rawPricing = ownDataValue(binding, "pricingModel");
  if (!rawPricing.ok || rawPricing.value === null || typeof rawPricing.value !== "object") {
    return err("LLM binding requires an own pricingModel data property");
  }
  const pricing = rawPricing.value;
  const pricingKind = ownDataValue(pricing, "kind");
  if (!pricingKind.ok) return err("LLM pricingModel requires an own kind data property");
  if (pricingKind.value === "request") return ok({ kind: "request" });
  if (pricingKind.value === "unpriced") return ok({ kind: "unpriced" });
  if (pricingKind.value !== "fixed") return err("LLM pricingModel is malformed");
  const model = ownDataValue(pricing, "model");
  if (!model.ok) return err("fixed LLM pricingModel requires an own model data property");
  const parsedModel = tryLlmModelId(model.value);
  if (!parsedModel.ok) return err("fixed LLM pricingModel requires a non-empty model");
  return ok({ kind: "fixed", model: parsedModel.value });
};

const parseRunScopedOperations = (
  aliases: unknown,
): Result<ScopedLlmCapability["runScopedOperations"], string> => {
  const snapshot = snapshotScopedCapabilities(aliases);
  if (!snapshot.ok) return err(`LLM alias map is malformed: ${snapshot.error}`);
  const runScopedOperations: Record<string, "sendStructured" | "sendWithTools"> =
    Object.create(null);
  for (const [alias, operation] of Object.entries(snapshot.value)) {
    if (alias === "sendStructured" || alias === "sendWithTools") {
      return err(`LLM alias '${alias}' cannot replace a standard operation`);
    }
    if (operation !== "sendStructured" && operation !== "sendWithTools") {
      return err(`LLM alias '${alias}' names an unknown operation`);
    }
    runScopedOperations[alias] = operation;
  }
  return ok(Object.freeze(runScopedOperations));
};

const parseScopedBinding = (
  value: unknown,
): Result<ScopedNonLlmCapability<unknown> | ScopedLlmCapability, string> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return err("scoped capability must be a tagged binding object");
  }
  try {
    const kind = ownDataValue(value, "clientKind");
    if (!kind.ok) return kind;
    const client = ownDataValue(value, "client");
    if (!client.ok || client.value == null) {
      return err("scoped binding requires a non-null own client data property");
    }
    if (kind.value === "non-llm") {
      return ok(Object.freeze({ clientKind: "non-llm", client: client.value }));
    }
    if (kind.value !== "llm") return err("scoped binding clientKind is invalid");

    const pricingModel = parsePricingModel(value);
    if (!pricingModel.ok) return pricingModel;
    const aliases = ownDataValue(value, "runScopedOperations");
    if (!aliases.ok) return err("LLM binding requires an own runScopedOperations map");
    const runScopedOperations = parseRunScopedOperations(aliases.value);
    if (!runScopedOperations.ok) return runScopedOperations;

    return ok(Object.freeze({
      clientKind: "llm",
      client: client.value as ScopedLlmCapability["client"],
      pricingModel: pricingModel.value,
      runScopedOperations: runScopedOperations.value,
    }));
  } catch (caught) {
    return err(`scoped binding could not be inspected safely: ${safeErrorMessage(caught)}`);
  }
};

const meterScopedLlmCapabilities = (
  scoped: CapabilityBagSnapshot,
  minting: MintingAuthority,
  nodeId: NodeId,
): Result<Readonly<Record<string, unknown>>, FrameworkError> => {
  const resolved: Record<string, unknown> = Object.create(null);
  try {
    for (const [key, value] of Object.entries(scoped)) {
      const parsed = parseScopedBinding(value);
      if (!parsed.ok) return err(brokerContractViolation(nodeId, parsed.error));
      if (parsed.value.clientKind === "non-llm") {
        resolved[key] = parsed.value.client;
        continue;
      }
      const decorated = minting.meterLlm(
        key as Capability,
        parsed.value,
        nodeId,
      );
      if (!decorated.ok) return decorated;
      resolved[key] = decorated.value;
    }
    return ok(Object.freeze(resolved));
  } catch (caught) {
    return err(brokerContractViolation(
      nodeId,
      `LLM metering failed across the authority boundary: ${safeErrorMessage(caught)}`,
    ));
  }
};

interface RunNodeOpts {
  /**
   * Listed nodes skip execution; the cached value is re-validated against
   * `outputSchema` (a deploy may have tightened it since the checkpoint).
   */
  readonly checkpoint?: Map<string, unknown> | undefined;
  /** Clock for event timestamps and node duration; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * When wired, the node's `requires` are minted at dispatch — after
   * `node-start`, only when the node actually runs — and merged over the base
   * context for this node only. A refusal fails the node closed before `run`.
   */
  readonly minting?: MintingAuthority | undefined;
}

/** What a node requires, and which of it the broker says it mints. */
interface BrokerClaims {
  readonly required: readonly Capability[];
  readonly claimed: ReadonlySet<Capability>;
}

/**
 * Snapshot both sides of the broker claim before the awaited extension seam, so
 * a broker cannot rewrite the requirements or `provides()` answers mid-mint.
 */
const snapshotClaims = (
  node: DagDef["nodes"][number],
  { broker }: MintingAuthority,
): Result<BrokerClaims, FrameworkError> => {
  try {
    const required: readonly Capability[] = Object.freeze([...node.requires]);
    return ok({ required, claimed: new Set(required.filter((capability) => broker.provides?.(capability) === true)) });
  } catch (caught) {
    return err(brokerContractViolation(node.id, `requirements/claims snapshot threw: ${safeErrorMessage(caught)}`));
  }
};

/**
 * The broker is a public extension seam, so its Result-only contract is
 * enforced, not assumed. Unfenced, a throw would hit `node-span.ts`'s catch,
 * which classifies it retriable and re-fires the broker (token egress) on
 * every retry. A thrown or malformed result is a deterministic contract
 * violation, hence non-retriable; a transient outage must be returned as
 * typed `infra-unreachable`.
 */
const mintFenced = async (
  { broker }: MintingAuthority,
  invocation: Parameters<MintingAuthority["broker"]["mintFor"]>[0],
  nodeId: NodeId,
  required: readonly Capability[],
): Promise<Result<CapabilityBagSnapshot, FrameworkError>> => {
  try {
    return parseBrokerResult(await broker.mintFor(invocation, required), nodeId);
  } catch (caught) {
    return err(brokerContractViolation(nodeId, `call/result inspection threw: ${safeErrorMessage(caught)}`));
  }
};

/**
 * The capabilities `provides()` promised and `mintFor` left out. Checked before
 * the merge: a static base client must never satisfy a promised one.
 */
const undeliveredCapabilities = (
  { required, claimed }: BrokerClaims,
  minted: CapabilityBagSnapshot,
  nodeId: NodeId,
): FrameworkError | undefined => {
  const [first, ...rest] = required
    .filter((capability) => claimed.has(capability) && (!Object.hasOwn(minted, capability) || minted[capability] == null))
    .map((capability) => ({ nodeId, capability }));
  return first === undefined ? undefined : { kind: "missing-capability", missing: [first, ...rest] };
};

/**
 * Resolve the node context this invocation runs with: identity on `ctx` with no
 * broker; otherwise the node's `requires` minted against an `Invocation` carrying
 * the real `nodeId` and merged over the base context. Every failure is emitted
 * and fail-closed before `run`.
 */
const resolveMintedNodeContext = async (args: {
  readonly ctx: NodeContext;
  readonly node: DagDef["nodes"][number];
  readonly nodeId: NodeId;
  readonly dagId: DagId;
  readonly minting: MintingAuthority | undefined;
  readonly emitNodeError: (message: string, error: FrameworkError) => void;
}): Promise<Result<NodeContext, FrameworkError>> => {
  const { ctx, node, nodeId, dagId, minting, emitNodeError } = args;
  if (!minting) return ok(ctx);
  const refuse = (prefix: string, error: FrameworkError): Result<never, FrameworkError> => {
    emitNodeError(`${prefix}: ${messageOf(error)}`, error);
    return err(error);
  };

  const inv = invocationFor(minting, { runId: ctx.runId, dagId, nodeId });
  const claims = snapshotClaims(node, minting);
  if (!claims.ok) return refuse("capability minting refused", claims.error);
  const minted = await mintFenced(minting, inv, nodeId, claims.value.required);
  if (!minted.ok) return refuse("capability minting refused", minted.error);
  const { required, claimed } = claims.value;

  // A returned key must be declared by this node and claimed by the snapshotted
  // `provides` view, or the broker could inject authority the DAG never requested.
  const overdelivered = Object.keys(minted.value).filter(
    (key) => !required.includes(key as Capability) || !claimed.has(key as Capability),
  );
  if (overdelivered.length > 0) {
    return refuse("capability minting refused", brokerContractViolation(
      nodeId,
      `returned undeclared or unclaimed capabilities: ${overdelivered.sort().join(", ")}`,
    ));
  }
  const undelivered = undeliveredCapabilities(claims.value, minted.value, nodeId);
  if (undelivered !== undefined) return refuse("broker claimed but did not deliver capabilities", undelivered);

  const metered = meterScopedLlmCapabilities(minted.value, minting, nodeId);
  if (!metered.ok) return refuse("capability metering refused", metered.error);

  const merged = mergeScopedCapabilities(ctx, metered.value);
  if (!merged.ok) {
    return refuse("capability merge refused", {
      kind: "validation",
      nodeId,
      message:
        `capability broker returned non-null reserved/built-in key ` +
        `'${merged.error.key}'; static built-in authority remains authoritative`,
    });
  }
  return ok(merged.value);
};

type EmitNodeError = (error: string, frameworkError: FrameworkError, extra?: { readonly stack?: string }) => void;

type NodeExecution = Readonly<{ scope: ExecutionScope; executionEpoch: FreshnessExecutionEpoch }>;

/** What every step of one node's run works with. */
interface NodeCall {
  readonly node: DagDef["nodes"][number];
  readonly ctx: ValidatedNodeContext;
  readonly dagId: DagId;
  readonly execution: NodeExecution;
  readonly nowFn: () => number;
  readonly stamp: () => Date;
  readonly emitNodeError: EmitNodeError;
}

/**
 * The one `node-error` emission for a node. `sideEffects` rides on every
 * failure event so buffered post-mortems can identify a writer even when
 * input validation failed.
 */
const nodeErrorEmission = (
  { node, ctx, dagId, stamp }: Pick<NodeCall, "node" | "ctx" | "dagId" | "stamp">,
): EmitNodeError => (error, frameworkError, extra) => {
  // Fenced: a hostile clock in `stamp()` throws before `emit` is entered, and
  // three callers run before `withTracedNodeSpan`'s catch. The typed `Err`
  // returned alongside each call is the authoritative outcome.
  bestEffort("runNodeShared", "node-error emission", () =>
    emit(ctx, {
      type: "node-error",
      runId: ctx.runId,
      dagId,
      nodeId: node.id,
      sideEffects: node.sideEffects,
      timestamp: stamp(),
      error,
      ...(extra?.stack !== undefined ? { stack: extra.stack } : {}),
      frameworkError,
    }),
  );
};

/** Checkpoint resume hit: re-validate and return the cached value without a span. */
const replayedOutput = ({ node, ctx, dagId, stamp, emitNodeError }: NodeCall, cached: unknown): Result<unknown, FrameworkError> => {
  const validated = validateOutput(node.outputSchema, cached, node.id);
  if (!validated.ok) {
    emitNodeError(`checkpoint replay rejected: ${messageOf(validated.error)}`, validated.error);
    return validated;
  }
  bestEffort("runNodeShared", "node-skipped emission", () =>
    emit(ctx, {
      type: "node-skipped",
      runId: ctx.runId,
      dagId,
      nodeId: node.id,
      timestamp: stamp(),
      reason: "checkpoint",
    }),
  );
  return ok(validated.value);
};

/**
 * The node's parsed input and its idempotency key. Failures here come before the
 * span and still emit node-error, so a buffered observer does not see the node
 * simply disappear.
 */
const prepareInput = (
  { node, ctx, dagId, emitNodeError }: NodeCall,
  outputs: ReadonlyMap<NodeId, unknown>,
  incoming: IncomingSources,
): Result<{ readonly input: unknown; readonly idempotencyKey: string | undefined }, FrameworkError> => {
  const assembled = buildNodeInput(outputs, incoming, node.id);
  if (!assembled.ok) {
    emitNodeError(`input assembly failed: ${messageOf(assembled.error)}`, assembled.error);
    return assembled;
  }
  const input = validateInput(node.inputSchema, assembled.value, node.id);
  if (!input.ok) {
    emitNodeError(`input validation failed: ${messageOf(input.error)}`, input.error);
    return input;
  }
  const keyed = idempotencyKeyFor(
    { idempotencyNamespace: ctx.idempotencyNamespace, dagId }, node.id, node.sideEffects, input.value,
  );
  if (!keyed.ok) {
    emitNodeError(messageOf(keyed.error), keyed.error);
    return keyed;
  }
  return ok({ input: input.value, idempotencyKey: keyed.value });
};

/**
 * Call the node's own code. Capability erasure boundary: `run` is typed against
 * the narrow `EffectNodeContext<R, S>`; the casts are sound because base
 * capabilities were proved at run start, minted ones at dispatch, and the key
 * by `prepareInput`.
 */
const invokeNode = async (
  { node, execution, nowFn }: NodeCall,
  input: unknown,
  runCtx: NodeContext,
): Promise<Result<unknown, FrameworkError>> => {
  if (node.kind !== "map") {
    const runFn = node.run as (input: unknown, ctx: NodeContext) => Promise<Result<unknown, FrameworkError>>;
    return runFn(input, runCtx);
  }
  return execution.scope.kind !== "root"
    ? err({ kind: "validation", nodeId: node.id, message: "nested mapped execution is unsupported" })
    : runMappedFan(node, input, runCtx as TypedNodeContext<readonly ["checkpointer"]>,
        execution.executionEpoch, execution.scope.executeMappedChild, execution.scope.fan, nowFn);
};

/** The node's validated output; a thrown, returned or invalid one is emitted and comes back typed. */
const nodeOutput = async (
  call: NodeCall,
  input: unknown,
  runCtx: NodeContext,
): Promise<Result<unknown, FrameworkError>> => {
  const { node, emitNodeError } = call;
  let runResult: Result<unknown, FrameworkError>;
  try {
    runResult = await invokeNode(call, input, runCtx);
  } catch (caught) {
    const frameworkError = asNodeFrameworkError(caught, node.id);
    const stack = frameworkError.kind === "node-crash" ? frameworkError.stack : undefined;
    emitNodeError(messageOf(frameworkError), frameworkError, { ...(stack !== undefined ? { stack } : {}) });
    return err(frameworkError);
  }
  if (!runResult.ok) {
    const frameworkError = asNodeFrameworkError(runResult.error, node.id);
    emitNodeError(messageOf(frameworkError), frameworkError);
    return err(frameworkError);
  }
  const output = validateOutput(node.outputSchema, runResult.value, node.id);
  if (!output.ok) emitNodeError(`output validation failed: ${messageOf(output.error)}`, output.error);
  return output;
};

/** Hand the output to the caller's own `checkpointWriter`; the run fails when it cannot be written. */
const writeOutput = async (
  { node, ctx, execution, emitNodeError }: NodeCall,
  writer: CheckpointWriter,
  output: unknown,
): Promise<Result<void, FrameworkError>> => {
  try {
    await writer.write(ctx.runId, node.id, output,
      execution.scope.kind === "mapped-child" ? execution.scope.scope : undefined);
    return ok(undefined);
  } catch (e) {
    const message = safeErrorMessage(e);
    const error: FrameworkError = { kind: "checkpoint-write-failed", runId: ctx.runId, nodeId: node.id, message };
    emitNodeError(`checkpoint-write-failed: ${message}`, error);
    return err(error);
  }
};

/** Everything that happens inside the node's span, from node-start to node-end. */
const executeNode = async (
  call: NodeCall,
  input: unknown,
  idempotencyKey: string | undefined,
  minting: MintingAuthority | undefined,
): Promise<Result<unknown, FrameworkError>> => {
  const { node, ctx, dagId, nowFn, stamp, emitNodeError } = call;
  const nodeId = node.id;
  const event = { runId: ctx.runId, dagId, nodeId, sideEffects: node.sideEffects };
  const nodeStart = nowFn();
  emit(ctx, { type: "node-start", ...event, timestamp: stamp() });

  const resolved = await resolveMintedNodeContext({ ctx, node, nodeId, dagId, minting, emitNodeError });
  if (!resolved.ok) return err(resolved.error);
  const runCtx: NodeContext = {
    ...resolved.value,
    // A DAG can run with another DAG's context; its tools' keys are scoped by these.
    dagId,
    nodeId,
    // Sub-span timestamps share the runtime clock with node-start/node-end, not
    // the node-visible ClockCapability (a separate domain-time seam).
    eventTimestamp: stamp,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };

  const output = await nodeOutput(call, input, runCtx);
  if (!output.ok) return output;
  if (ctx.checkpointWriter) {
    const written = await writeOutput(call, ctx.checkpointWriter, output.value);
    if (!written.ok) return written;
  }

  // Duration is read before the timestamp: the clock-call order is observable.
  const duration = nowFn() - nodeStart;
  emit(ctx, { type: "node-end", ...event, timestamp: stamp(), duration, output: output.value });
  return ok(output.value);
};

export const runNodeShared = async (
  node: DagDef["nodes"][number],
  ctx: ValidatedNodeContext,
  dagId: DagId,
  outputs: ReadonlyMap<NodeId, unknown>,
  incoming: IncomingSources,
  execution: NodeExecution,
  opts: RunNodeOpts = {},
): Promise<{ result: Result<unknown, FrameworkError>; outcome: NodeSpanOutcome }> => {
  const nowFn = opts.now ?? Date.now;
  const stamp = (): Date => new Date(nowFn());
  const call: NodeCall = {
    node, ctx, dagId, execution, nowFn, stamp, emitNodeError: nodeErrorEmission({ node, ctx, dagId, stamp }),
  };

  // A resume checkpoint belongs to the first logical execution: after a
  // reroute (epoch 1) the stored values are from a branch the run left behind,
  // so replaying them would resurrect stale work.
  if (Number(execution.executionEpoch) === 0 && opts.checkpoint?.has(node.id)) {
    return { result: replayedOutput(call, opts.checkpoint.get(node.id)), outcome: EMPTY_OUTCOME };
  }
  const prepared = prepareInput(call, outputs, incoming);
  if (!prepared.ok) return { result: prepared, outcome: EMPTY_OUTCOME };
  const { input, idempotencyKey } = prepared.value;

  return withTracedNodeSpan(
    node.id, node.kind, input, resolveContentFilter(ctx), node.sideEffects,
    () => executeNode(call, input, idempotencyKey, opts.minting), idempotencyKey,
  );
};
