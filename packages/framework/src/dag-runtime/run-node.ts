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
  // Snapshot both sides of the broker claim before the awaited extension seam,
  // so a broker cannot rewrite the requirements or `provides()` answers mid-mint.
  let requiredCapabilities: readonly Capability[];
  let brokerClaims: ReadonlySet<Capability>;
  try {
    requiredCapabilities = Object.freeze([...node.requires]);
    brokerClaims = new Set(
      requiredCapabilities.filter(
        (capability) => minting.broker.provides?.(capability) === true,
      ),
    );
  } catch (caught) {
    return refuse("capability minting refused", brokerContractViolation(
      nodeId,
      `requirements/claims snapshot threw: ${safeErrorMessage(caught)}`,
    ));
  }
  // The broker is a public extension seam, so its Result-only contract is
  // enforced, not assumed. Unfenced, a throw would hit `node-span.ts`'s catch,
  // which classifies it retriable and re-fires the broker (token egress) on
  // every retry. A thrown or malformed result is a deterministic contract
  // violation, hence non-retriable; a transient outage must be returned as
  // typed `infra-unreachable`.
  let minted: Result<CapabilityBagSnapshot, FrameworkError>;
  try {
    minted = parseBrokerResult(
      await minting.broker.mintFor(inv, requiredCapabilities),
      nodeId,
    );
  } catch (caught) {
    minted = err(brokerContractViolation(
      nodeId,
      `call/result inspection threw: ${safeErrorMessage(caught)}`,
    ));
  }
  if (!minted.ok) return refuse("capability minting refused", minted.error);
  // A returned key must be declared by this node and claimed by the snapshotted
  // `provides` view, or the broker could inject authority the DAG never requested.
  const overdelivered = Object.keys(minted.value).filter(
    (key) =>
      !requiredCapabilities.includes(key as Capability) ||
      !brokerClaims.has(key as Capability),
  );
  if (overdelivered.length > 0) {
    return refuse("capability minting refused", brokerContractViolation(
      nodeId,
      `returned undeclared or unclaimed capabilities: ${overdelivered.sort().join(", ")}`,
    ));
  }

  // Check delivery before the merge: a static base client must never satisfy a
  // capability `provides()` promised to mint.
  const [firstUndelivered, ...restUndelivered] = requiredCapabilities.filter(
    (cap) =>
      brokerClaims.has(cap) &&
      (!Object.hasOwn(minted.value, cap) || minted.value[cap] == null),
  );
  if (firstUndelivered !== undefined) {
    return refuse("broker claimed but did not deliver capabilities", {
      kind: "missing-capability" as const,
      missing: [
        { nodeId, capability: firstUndelivered },
        ...restUndelivered.map((capability) => ({ nodeId, capability })),
      ],
    });
  }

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

export const runNodeShared = async (
  node: DagDef["nodes"][number],
  ctx: ValidatedNodeContext,
  dagId: DagId,
  outputs: ReadonlyMap<NodeId, unknown>,
  incoming: IncomingSources,
  execution: Readonly<{ scope: ExecutionScope; executionEpoch: FreshnessExecutionEpoch }>,
  opts: RunNodeOpts = {},
): Promise<{ result: Result<unknown, FrameworkError>; outcome: NodeSpanOutcome }> => {
  const nodeId = node.id;
  const nowFn = opts.now ?? Date.now;
  const stamp = (): Date => new Date(nowFn());

  /**
   * The one `node-error` emission for this node. `sideEffects` rides on every
   * failure event so buffered post-mortems can identify a writer even when
   * input validation failed.
   */
  const emitNodeError = (
    error: string,
    frameworkError: FrameworkError,
    extra?: { readonly stack?: string },
  ): void => {
    // Fenced: a hostile clock in `stamp()` throws before `emit` is entered, and
    // three callers run before `withTracedNodeSpan`'s catch. The typed `Err`
    // returned alongside each call is the authoritative outcome.
    bestEffort("runNodeShared", "node-error emission", () =>
      emit(ctx, {
        type: "node-error",
        runId: ctx.runId,
        dagId,
        nodeId,
        sideEffects: node.sideEffects,
        timestamp: stamp(),
        error,
        ...(extra?.stack !== undefined ? { stack: extra.stack } : {}),
        frameworkError,
      }),
    );
  };

  // Checkpoint resume hit: re-validate and return the cached value without a span.
  if (opts.checkpoint?.has(nodeId)) {
    const cached = opts.checkpoint.get(nodeId);
    const validated = validateOutput(node.outputSchema, cached, nodeId);
    if (!validated.ok) {
      emitNodeError(`checkpoint replay rejected: ${messageOf(validated.error)}`, validated.error);
      return { result: validated, outcome: EMPTY_OUTCOME };
    }
    bestEffort("runNodeShared", "node-skipped emission", () =>
      emit(ctx, {
        type: "node-skipped",
        runId: ctx.runId,
        dagId,
        nodeId,
        timestamp: stamp(),
        reason: "checkpoint",
      }),
    );
    return { result: ok(validated.value), outcome: EMPTY_OUTCOME };
  }

  const nodeInputResult = buildNodeInput(outputs, incoming, nodeId);
  // Pre-span failures still emit node-error, so a buffered observer does not
  // see the node simply disappear.
  if (!nodeInputResult.ok) {
    emitNodeError(`input assembly failed: ${messageOf(nodeInputResult.error)}`, nodeInputResult.error);
    return { result: nodeInputResult, outcome: EMPTY_OUTCOME };
  }
  const nodeInput = nodeInputResult.value;

  const inputResult = validateInput(node.inputSchema, nodeInput, nodeId);
  if (!inputResult.ok) {
    emitNodeError(`input validation failed: ${messageOf(inputResult.error)}`, inputResult.error);
    return { result: inputResult, outcome: EMPTY_OUTCOME };
  }

  const keyed = idempotencyKeyFor(
    { idempotencyNamespace: ctx.idempotencyNamespace, dagId }, nodeId, node.sideEffects, inputResult.value,
  );
  if (!keyed.ok) {
    emitNodeError(messageOf(keyed.error), keyed.error);
    return { result: keyed, outcome: EMPTY_OUTCOME };
  }
  const idempotencyKey = keyed.value;

  return withTracedNodeSpan(nodeId, node.kind, inputResult.value, resolveContentFilter(ctx), node.sideEffects, async () => {
    const nodeStart = nowFn();
    emit(ctx, { type: "node-start", runId: ctx.runId, dagId, nodeId, sideEffects: node.sideEffects, timestamp: stamp() });

    const resolved = await resolveMintedNodeContext({
      ctx,
      node,
      nodeId,
      dagId,
      minting: opts.minting,
      emitNodeError,
    });
    if (!resolved.ok) return err(resolved.error);
    // Sub-span timestamps share the runtime clock with node-start/node-end, not
    // the node-visible ClockCapability (a separate domain-time seam).
    const runCtx: NodeContext = {
      ...resolved.value,
      // A DAG can run with another DAG's context; its tools' keys are scoped by this id.
      dagId,
      eventTimestamp: stamp,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    };

    let runResult: Result<unknown, FrameworkError>;
    try {
      // Capability erasure boundary: `run` is typed against the narrow
      // `EffectNodeContext<R, S>`; the casts are sound because base capabilities
      // were proved at run start, minted ones at dispatch, and the key above.
      if (node.kind === "map") {
        runResult = execution.scope.kind !== "root"
          ? err({ kind: "validation", nodeId, message: "nested mapped execution is unsupported" })
          : await runMappedFan(node, inputResult.value,
              runCtx as TypedNodeContext<readonly ["checkpointer"]>,
              execution.executionEpoch, execution.scope.executeMappedChild, execution.scope.fan, nowFn);
      } else {
        const runFn = node.run as (
          input: unknown,
          ctx: NodeContext,
        ) => Promise<Result<unknown, FrameworkError>>;
        runResult = await runFn(inputResult.value, runCtx);
      }
    } catch (caught) {
      const frameworkError = asNodeFrameworkError(caught, nodeId);
      const message = messageOf(frameworkError);
      const stack = frameworkError.kind === "node-crash" ? frameworkError.stack : undefined;
      emitNodeError(message, frameworkError, { ...(stack !== undefined ? { stack } : {}) });
      return err(frameworkError);
    }

    if (!runResult.ok) {
      const frameworkError = asNodeFrameworkError(runResult.error, nodeId);
      emitNodeError(messageOf(frameworkError), frameworkError);
      return err(frameworkError);
    }

    const outputResult = validateOutput(node.outputSchema, runResult.value, nodeId);
    if (!outputResult.ok) {
      emitNodeError(`output validation failed: ${messageOf(outputResult.error)}`, outputResult.error);
      return outputResult;
    }

    if (ctx.checkpointWriter) {
      try {
        await ctx.checkpointWriter.write(ctx.runId, nodeId, outputResult.value,
          execution.scope.kind === "mapped-child" ? execution.scope.scope : undefined);
      } catch (e) {
        const message = safeErrorMessage(e);
        const cpwError: FrameworkError = {
          kind: "checkpoint-write-failed" as const,
          runId: ctx.runId,
          nodeId,
          message,
        };
        emitNodeError(`checkpoint-write-failed: ${message}`, cpwError);
        return err(cpwError);
      }
    }

    // Duration is read before the timestamp: the clock-call order is observable.
    const duration = nowFn() - nodeStart;
    emit(ctx, {
      type: "node-end",
      runId: ctx.runId,
      dagId,
      nodeId,
      sideEffects: node.sideEffects,
      timestamp: stamp(),
      duration,
      output: outputResult.value,
    });

    return ok(outputResult.value);
  }, idempotencyKey);
};
