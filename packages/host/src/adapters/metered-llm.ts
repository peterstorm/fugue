/**
 * Narrow run-scoped `LlmClient` decorator: the two standard operations, both
 * through the shared `RunSpendAuthority`. It does not proxy subtype methods: an
 * augmented capability declares aliases in `CapabilityHandle.runScopedOperations`
 * and the host binds them here, so aliases cannot self-call behind the budget gate.
 */

import { match } from "ts-pattern";
import {
  type AnyToolDef,
  EXECUTOR_NODE_ID,
  err,
  ok,
  tryLlmModelId,
  tryNodeId,
  type Capability,
  type FrameworkError,
  type LlmClient,
  type LlmPricingModel,
  type LlmRequest,
  type LlmResponse,
  type NodeContext,
  type Result,
  type SendWithToolsRequest,
  hasExactOwnKeys,
  isObjectLike,
  ownDescriptors,
  snapshotOwnDataArray,
  snapshotOwnDataObject,
  withToolLoopTurnMeter,
} from "@fuguejs/framework";
import {
  type MeteredLlmOperation,
  type MeteredRequest,
  type RunSpendAuthority,
} from "./run-spend-authority.js";

const requestBoundaryError = (message: string): FrameworkError => ({
  kind: "validation",
  nodeId: EXECUTOR_NODE_ID,
  message: `LLM request boundary: ${message}`,
});

// The descriptor walk is `framework/src/types/own-data.ts`; only the wording is local.
const snapshotDataObject = (
  value: unknown,
  label: string,
): Result<Readonly<Record<PropertyKey, unknown>>, FrameworkError> => {
  const snapshot = snapshotOwnDataObject(value);
  if (snapshot.ok) return snapshot;
  return err(requestBoundaryError(match(snapshot.error)
    .with({ kind: "not-an-object" }, () => `${label} must be an object`)
    .with({ kind: "uninspectable" }, () => `${label} could not be inspected safely`)
    .with({ kind: "not-own-data" }, (e) =>
      `${label}.${String(e.key)} must be an own data property`)
    .otherwise(() => `${label} could not be inspected safely`)));
};

const snapshotDataArray = (
  value: unknown,
  label: string,
): Result<readonly unknown[], FrameworkError> => {
  const snapshot = snapshotOwnDataArray(value);
  if (snapshot.ok) return snapshot;
  return err(requestBoundaryError(match(snapshot.error)
    .with({ kind: "not-an-array" }, () => `${label} must be an array`)
    .with({ kind: "bad-length" }, () =>
      `${label}.length must be a non-negative safe integer`)
    .with({ kind: "not-dense" }, () => `${label} must be a dense own-data array`)
    .with({ kind: "not-own-data" }, (e) =>
      `${label}[${String(e.key)}] must be an own data property`)
    .otherwise(() => `${label} could not be inspected safely`)));
};

const requiredData = (
  source: Readonly<Record<PropertyKey, unknown>>,
  key: PropertyKey,
): Result<unknown, FrameworkError> =>
  Object.hasOwn(source, key)
    ? ok(source[key])
    : err(requestBoundaryError(`request.${String(key)} is required`));

/** `label` names the offending path, so a tool schema rejection is not reported as `request.schema`. */
const parseSchema = (
  value: unknown,
  label = "request.schema",
): Result<unknown, FrameworkError> => {
  if (!isObjectLike(value)) {
    return err(requestBoundaryError(`${label} must be a schema object`));
  }
  try {
    return typeof Reflect.get(value, "safeParse") === "function"
      ? ok(value)
      : err(requestBoundaryError(`${label} must expose safeParse`));
  } catch {
    return err(requestBoundaryError(`${label} could not be inspected safely`));
  }
};

const parseThinking = (value: unknown): Result<unknown, FrameworkError> => {
  const parsed = snapshotDataObject(value, "request.thinking");
  if (!parsed.ok) return parsed;
  const thinking = parsed.value;
  return Reflect.ownKeys(thinking).length === 2 &&
      thinking.type === "enabled" &&
      Number.isSafeInteger(thinking.budgetTokens) &&
      (thinking.budgetTokens as number) > 0
    ? parsed
    : err(requestBoundaryError(
        "request.thinking must be exactly enabled with positive safe-integer budgetTokens",
      ));
};

const parseCache = (
  value: unknown,
  allowConversation: boolean,
): Result<unknown, FrameworkError> => {
  const parsed = snapshotDataObject(value, "request.cache");
  if (!parsed.ok) return parsed;
  const cache = parsed.value;
  const keys = Reflect.ownKeys(cache);
  if (cache.kind === "none" && keys.length === 1) return parsed;
  const allowedKind = cache.kind === "static-prefix" ||
    (allowConversation && cache.kind === "conversation");
  return allowedKind && keys.length === 2 && (cache.ttl === "5m" || cache.ttl === "1h")
    ? parsed
    : err(requestBoundaryError("request.cache is not a valid cache policy"));
};

/** The fields a tool has. A new one fails to compile until it is listed here; parse it in `parseTool` too. */
const TOOL_FIELDS: Readonly<Record<keyof AnyToolDef, true>> = {
  name: true, description: true, inputSchema: true, outputSchema: true, sideEffects: true, run: true,
};

const parseTool = (value: unknown, index: number): Result<unknown, FrameworkError> => {
  const label = `request.tools[${index}]`;
  const parsed = snapshotDataObject(value, label);
  if (!parsed.ok) return parsed;
  const tool = parsed.value;
  const expected = Object.keys(TOOL_FIELDS);
  const keys = Reflect.ownKeys(tool);
  if (keys.length !== expected.length || keys.some((key) => !Object.hasOwn(TOOL_FIELDS, key))) {
    return err(requestBoundaryError(`${label} must contain exactly ${expected.join(", ")}`));
  }
  if (typeof tool.name !== "string" || tool.name.length === 0) {
    return err(requestBoundaryError(`${label}.name must be a non-empty string`));
  }
  if (typeof tool.description !== "string" || typeof tool.run !== "function") {
    return err(requestBoundaryError(`${label} requires a string description and function run`));
  }
  const inputSchema = parseSchema(tool.inputSchema, `${label}.inputSchema`);
  if (!inputSchema.ok) return inputSchema;
  const outputSchema = parseSchema(tool.outputSchema, `${label}.outputSchema`);
  if (!outputSchema.ok) return outputSchema;
  // What they declare is the tool loop's to check; here they only become a snapshot.
  const sideEffects = snapshotDataObject(tool.sideEffects, `${label}.sideEffects`);
  return sideEffects.ok ? ok(Object.freeze({ ...tool, sideEffects: sideEffects.value })) : sideEffects;
};

type RequestKind = "structured" | "tools";

type RequestFields = Readonly<Record<PropertyKey, unknown>>;

/** Fields whose parsed value replaces the caller's in the snapshot. */
type Replacements = ReadonlyMap<PropertyKey, unknown>;

const checkTextFields = (source: RequestFields): FrameworkError | undefined => {
  for (const key of ["system", "user", "model"] as const) {
    const value = requiredData(source, key);
    if (!value.ok) return value.error;
    if (typeof value.value !== "string" || (key === "model" && value.value.length === 0)) {
      return requestBoundaryError(
        `request.${key} must be ${key === "model" ? "a non-empty string" : "a string"}`,
      );
    }
  }
  return undefined;
};

const parseRequestNodeId = (source: RequestFields): Result<unknown, FrameworkError> => {
  const raw = requiredData(source, "nodeId");
  if (!raw.ok) return raw;
  if (typeof raw.value !== "string") return err(requestBoundaryError("request.nodeId must be a string"));
  const parsed = tryNodeId(raw.value);
  return parsed.ok ? parsed : err(requestBoundaryError(`request.nodeId invalid: ${parsed.error}`));
};

/** The fields both operations have. */
const parseCommonFields = (source: RequestFields, kind: RequestKind): Result<Replacements, FrameworkError> => {
  const textProblem = checkTextFields(source);
  if (textProblem !== undefined) return err(textProblem);
  const nodeId = parseRequestNodeId(source);
  if (!nodeId.ok) return nodeId;
  const rawSchema = requiredData(source, "schema");
  if (!rawSchema.ok) return rawSchema;
  const schema = parseSchema(rawSchema.value);
  if (!schema.ok) return schema;

  const replacements = new Map<PropertyKey, unknown>([["nodeId", nodeId.value]]);
  if (source.thinking !== undefined) {
    const thinking = parseThinking(source.thinking);
    if (!thinking.ok) return thinking;
    replacements.set("thinking", thinking.value);
  }
  if (source.cache !== undefined) {
    const cache = parseCache(source.cache, kind === "tools");
    if (!cache.ok) return cache;
    replacements.set("cache", cache.value);
  }
  return source.signal !== undefined && (typeof source.signal !== "object" || source.signal === null)
    ? err(requestBoundaryError("request.signal must be an object when present"))
    : ok(replacements);
};

const parseStructuredFields = (source: RequestFields): Result<Replacements, FrameworkError> => {
  if (source.temperature !== undefined &&
      (typeof source.temperature !== "number" ||
        !Number.isFinite(source.temperature) ||
        source.temperature < 0 ||
        source.temperature > 1)) {
    return err(requestBoundaryError("request.temperature must be finite and between 0 and 1"));
  }
  if (source.tracer !== undefined && source.tracer !== null && typeof source.tracer !== "object") {
    return err(requestBoundaryError("request.tracer must be an object or null when present"));
  }
  return ok(new Map());
};

const parseTools = (source: RequestFields): Result<readonly unknown[], FrameworkError> => {
  const raw = requiredData(source, "tools");
  if (!raw.ok) return raw;
  const tools = snapshotDataArray(raw.value, "request.tools");
  if (!tools.ok) return tools;
  const parsedTools: unknown[] = [];
  for (const [index, tool] of tools.value.entries()) {
    const parsed = parseTool(tool, index);
    if (!parsed.ok) return parsed;
    parsedTools.push(parsed.value);
  }
  return ok(Object.freeze(parsedTools));
};

const parseToolLoopFields = (source: RequestFields): Result<Replacements, FrameworkError> => {
  const tools = parseTools(source);
  if (!tools.ok) return tools;
  if (source.maxIterations !== undefined &&
      (!Number.isSafeInteger(source.maxIterations) || (source.maxIterations as number) <= 0)) {
    return err(requestBoundaryError("request.maxIterations must be a positive safe integer"));
  }
  if (source.deadlineMs !== undefined &&
      (typeof source.deadlineMs !== "number" ||
        !Number.isFinite(source.deadlineMs) ||
        source.deadlineMs <= 0)) {
    return err(requestBoundaryError("request.deadlineMs must be a positive finite number"));
  }
  if (source.toolChoice !== undefined &&
      source.toolChoice !== "auto" && source.toolChoice !== "any" && source.toolChoice !== "none") {
    return err(requestBoundaryError("request.toolChoice must be auto, any, or none"));
  }
  return ok(new Map([["tools", tools.value]]));
};

const snapshotRequest = <T extends LlmRequest<unknown> | SendWithToolsRequest<unknown>>(
  request: T,
  kind: RequestKind,
): Result<T, FrameworkError> => {
  const outer = snapshotDataObject(request, "request");
  if (!outer.ok) return outer;
  const source = outer.value;
  const common = parseCommonFields(source, kind);
  if (!common.ok) return common;
  const own = kind === "structured" ? parseStructuredFields(source) : parseToolLoopFields(source);
  if (!own.ok) return own;

  const replacements: Replacements = new Map([...common.value, ...own.value]);
  const snapshot: Record<PropertyKey, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(source)) {
    Object.defineProperty(snapshot, key, {
      value: replacements.has(key) ? replacements.get(key) : source[key],
      enumerable: Object.prototype.propertyIsEnumerable.call(source, key),
      configurable: false,
      writable: false,
    });
  }
  return ok(Object.freeze(snapshot) as T);
};

const snapshotStructuredRequest = <O>(
  request: LlmRequest<O>,
): Result<LlmRequest<O>, FrameworkError> =>
  snapshotRequest(request, "structured") as Result<LlmRequest<O>, FrameworkError>;

const snapshotToolsRequest = <O>(
  request: SendWithToolsRequest<O>,
): Result<SendWithToolsRequest<O>, FrameworkError> =>
  snapshotRequest(request, "tools") as Result<SendWithToolsRequest<O>, FrameworkError>;

/** Own the deployment's pricing identity before issuing a run-scoped client. */
const snapshotPricingModel = (pricingModel: LlmPricingModel): LlmPricingModel => {
  const read = ownDescriptors(pricingModel);
  if (!read.ok) throw new TypeError("LLM pricing model could not be inspected safely");
  const descriptors = read.value;

  const hasExactly = (expected: readonly string[]): boolean =>
    hasExactOwnKeys(descriptors, expected);
  const dataValue = (key: string): unknown => {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`LLM pricing model ${key} must be an own data property`);
    }
    return descriptor.value;
  };

  const kind = dataValue("kind");
  if (kind === "request" && hasExactly(["kind"])) {
    return Object.freeze({ kind: "request" });
  }
  if (kind === "unpriced" && hasExactly(["kind"])) {
    return Object.freeze({ kind: "unpriced" });
  }
  if (kind === "fixed" && hasExactly(["kind", "model"])) {
    const model = tryLlmModelId(dataValue("model"));
    // unread-failure: the throw below names the shapes that are accepted
    if (model.ok) return Object.freeze({ kind: "fixed", model: model.value });
  }
  throw new TypeError("LLM pricing model must be exactly request, unpriced, or fixed with a non-empty model");
};

export const createMeteredLlm = (
  inner: LlmClient,
  clientKey: Capability,
  authority: RunSpendAuthority,
  pricingModel: LlmPricingModel,
): LlmClient => {
  const boundPricingModel = snapshotPricingModel(pricingModel);

  /** The one path to `inner`: the snapshot, never the caller's request, through the authority; a failed snapshot short-circuits. */
  const dispatch = <O, Req extends MeteredRequest<O>>(
    operation: MeteredLlmOperation,
    snapshot: Result<Req, FrameworkError>,
    call: (request: Req) => Promise<Result<LlmResponse<O>, FrameworkError>>,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> =>
    snapshot.ok
      ? authority.execute({
          clientKey,
          operation,
          pricingModel: boundPricingModel,
          request: snapshot.value,
          call: () => call(snapshot.value),
        })
      : Promise.resolve(snapshot);

  return Object.freeze({
    // LLM nodes stamp the provider on their spans; the decorator must not hide it.
    ...(inner.provider === undefined ? {} : { provider: inner.provider }),
    sendStructured: <O>(
      req: LlmRequest<O>,
    ): Promise<Result<LlmResponse<O>, FrameworkError>> =>
      dispatch(
        "sendStructured",
        snapshotStructuredRequest(req),
        (request) => inner.sendStructured(request),
      ),

    sendWithTools: <O>(
      req: SendWithToolsRequest<O>,
      ctx: NodeContext,
    ): Promise<Result<LlmResponse<O>, FrameworkError>> => {
      const snapshot = snapshotToolsRequest(req);
      if (!snapshot.ok) return Promise.resolve(snapshot);
      return authority.executeToolLoop({
        clientKey,
        operation: "sendWithTools",
        pricingModel: boundPricingModel,
        request: snapshot.value,
        call: (meter) => inner.sendWithTools(
          snapshot.value,
          withToolLoopTurnMeter(ctx, meter),
        ),
      });
    },
  });
};
