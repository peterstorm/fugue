import type { z } from "zod";
import { ok, err } from "../types/result.js";
import type { Result } from "../types/result.js";
import type { FrameworkError } from "../types/errors.js";
import { isFrameworkError } from "../types/errors.js";
import { safeErrorMessage } from "../types/safe-error.js";
import { __brandNodeId, type NodeId } from "../types/ids.js";
import type {
  LlmClient,
  LlmRequest,
  LlmResponse,
  SendWithToolsRequest,
} from "../types/llm.js";
import type { TokenUsage } from "../types/token-usage.js";
import { NO_TOKENS, addUsage, tokensOnly, totalTokens } from "../types/token-usage.js";
import type { NodeContext } from "../types/node.js";
import { ensureToolEffects, ensureToolNames } from "./tools.js";
import {
  dispatchToolCallsWithSpans,
  type ToolCall,
  type ToolDispatchResult,
} from "./tool-dispatch.js";
import {
  withLlmSpan,
  setLlmUsageAttributes,
  setLlmResponseAttributes,
} from "./spans.js";

/**
 * Scripted response source for `FakeLlmClient`.
 *
 * Map resolution: `responses.has(req.model) ? responses.get(req.model) :
 * responses.get(req.system)`. Ownership (`has`), not truthiness: a configured
 * `null` under the model key is a legal response and must not fall back to
 * the system-key fixture.
 *
 * The seam is synchronous: an accidentally-`async` function type-checks, and
 * a Promise would stringify to `"{}"`, so thenables are rejected with a typed
 * node-crash.
 */
export type FakeResponseProvider =
  | Map<string, unknown | FrameworkError>
  | ((req: LlmRequest<any>) => unknown | FrameworkError);

/**
 * One scripted turn of `sendWithTools`: tool calls (dispatched and fed back)
 * or a final answer parsed against `req.schema`.
 */
export type FakeToolUseTurn = {
  readonly type: "tool_use";
  readonly calls: readonly ToolCall[];
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** Scripted provider-side cache split for this turn; both default to 0. */
  readonly cacheWriteTokens?: number;
  readonly cacheReadTokens?: number;
  readonly responseId?: string;
  readonly responseModel?: string;
  readonly finishReason?: string;
};

export type FakeFinalTurn = {
  readonly type: "final";
  /** Final answer object — JSON-stringified into `rawText`, parsed by the loop. */
  readonly content: unknown;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** See {@link FakeToolUseTurn.cacheWriteTokens}. */
  readonly cacheWriteTokens?: number;
  readonly cacheReadTokens?: number;
  readonly thinking?: string;
  readonly responseId?: string;
  readonly responseModel?: string;
  readonly finishReason?: string;
};

export type FakeTurn = FakeToolUseTurn | FakeFinalTurn;

interface FakeWithToolsTurnContext {
  readonly turn: number;
  readonly toolResults: readonly ToolDispatchResult[];
}

export type FakeWithToolsScript =
  | readonly FakeTurn[]
  | ((
      req: SendWithToolsRequest<any>,
      ctx: FakeWithToolsTurnContext,
    ) => FakeTurn);

/**
 * Synchronous-seam guard, total on hostile values: only an object whose
 * `then` read succeeds and is a function is thenable. A throwing `then`
 * getter is not a thenable; that value fails at the JSON-serialization guard
 * instead, as a typed node-crash (FR-040).
 */
const isThenable = (value: unknown): boolean => {
  if (value === null || typeof value !== "object") return false;
  try {
    return typeof (value as { then?: unknown }).then === "function";
  } catch {
    // unread-failure: a throwing then getter is not a thenable
    return false;
  }
};

/**
 * Grammar-valid node id for a node-crash whose request's `nodeId` read threw
 * or was missing. The llm_ namespace keeps it out of the real-node id space
 * for metering attribution.
 */
const UNKNOWN_NODE_ID: NodeId = __brandNodeId("llm_unknown_node");

/**
 * Total read of one field of a possibly-hostile request/context object: a
 * throwing getter or Proxy trap, or a missing field, becomes `fallback`,
 * never a raw throw across the LlmClient port (FR-040).
 */
const readHostileField = <T,>(host: object, key: string, fallback: T): T => {
  try {
    const value = Reflect.get(host, key);
    return value === undefined ? fallback : (value as T);
  } catch {
    // unread-failure: a hostile field read falls back to the safe default
    return fallback;
  }
};

/**
 * Total per-turn abort probe over two independently hostile reads (`signal`,
 * `aborted`). An unreadable or absent signal reads as not aborted.
 */
const signalAborted = (host: object): boolean => {
  let signal: unknown;
  try {
    signal = Reflect.get(host, "signal");
  } catch {
    // unread-failure: an unreadable signal reads as not aborted
    return false;
  }
  if (signal === null || typeof signal !== "object") return false;
  try {
    return Boolean(Reflect.get(signal, "aborted"));
  } catch {
    // unread-failure: an unreadable aborted flag reads as not aborted
    return false;
  }
};

interface FakeLlmClientOpts {
  /**
   * Per-call script for `sendWithTools`. If an array, plays back in order;
   * if a function, called once per turn with the prior tool results.
   */
  readonly withToolsScript?: FakeWithToolsScript;
}

const isTurnArray = (script: FakeWithToolsScript): script is readonly FakeTurn[] => Array.isArray(script);

type Crash = (message: string) => FrameworkError;

const retriableCrashFor = (nodeId: NodeId): Crash => (message) => ({
  kind: "node-crash",
  retriability: "retriable",
  nodeId,
  message,
});

/**
 * Validate a scripted payload against the declared schema (the contract of
 * `O`; the `as O` cast is uncheckable across the `unknown` seam) and record it
 * as `rawText`, the payload as emitted rather than the parsed output. A
 * throwing getter, or cyclic/BigInt content an `unknown` schema arm accepts,
 * becomes a typed node-crash (FR-040).
 */
const parseScripted = <O,>(
  schema: z.ZodType<O>,
  payload: () => unknown,
  nodeId: NodeId,
  crash: Crash,
  labels: { readonly threw: string; readonly serialize: string },
): Result<{ readonly output: O; readonly rawText: string }, FrameworkError> => {
  let output: O;
  try {
    const parsed = schema.safeParse(payload());
    if (!parsed.success) {
      return err({
        kind: "llm-output-invalid",
        nodeId,
        message: `Schema validation failed: ${parsed.error.message}`,
      });
    }
    output = parsed.data as O;
  } catch (error) {
    return err(crash(`FakeLlmClient: ${labels.threw}: ${safeErrorMessage(error)}`));
  }
  try {
    return ok({ output, rawText: JSON.stringify(payload()) });
  } catch (error) {
    return err(crash(`FakeLlmClient: ${labels.serialize}: ${safeErrorMessage(error)}`));
  }
};

export class FakeLlmClient implements LlmClient {
  private readonly responses: FakeResponseProvider;
  private readonly withToolsScript: FakeWithToolsScript | undefined;

  constructor(
    responses: FakeResponseProvider,
    opts?: FakeLlmClientOpts,
  ) {
    this.responses = responses;
    this.withToolsScript = opts?.withToolsScript;
  }

  async sendStructured<O>(
    req: LlmRequest<O>,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    // Hostile-request fields are snapshotted once: the crash builder runs from
    // catch blocks, where a second throw would replace the typed rejection.
    const nodeId = readHostileField(req, "nodeId", UNKNOWN_NODE_ID);
    const model = readHostileField(req, "model", "");
    const crash = retriableCrashFor(nodeId);
    let raw: unknown;
    try {
      raw = this.responses instanceof Map
        ? this.responses.has(model)
          ? this.responses.get(model)
          : this.responses.get(req.system)
        : this.responses(req);
    } catch (error) {
      return err(crash(`FakeLlmClient: response provider threw: ${safeErrorMessage(error)}`));
    }

    if (raw === undefined) {
      return err(crash(`FakeLlmClient: no response configured for model="${model}"`));
    }
    if (isFrameworkError(raw)) {
      return err(raw);
    }
    if (isThenable(raw)) {
      return err(
        crash(
          "FakeLlmClient: response provider returned a Promise — the provider seam is synchronous; return the value directly instead of an async provider",
        ),
      );
    }

    const parsed = parseScripted(req.schema, () => raw, nodeId, crash, {
      threw: "schema validation threw",
      serialize: "response is not JSON-serializable",
    });
    if (!parsed.ok) {
      return parsed.error.kind === "llm-output-invalid"
        ? err({ ...parsed.error, usage: tokensOnly(100, 50) })
        : parsed;
    }
    return ok({ output: parsed.value.output, ...tokensOnly(100, 50), rawText: parsed.value.rawText });
  }

  async sendWithTools<O>(
    req: SendWithToolsRequest<O>,
    ctx: NodeContext,
  ): Promise<Result<LlmResponse<O>, FrameworkError>> {
    // Snapshotted once for the same reason as in `sendStructured`; an
    // unreadable limit keeps the default.
    const nodeId = readHostileField(req, "nodeId", UNKNOWN_NODE_ID);
    const maxIterations = readHostileField(req, "maxIterations", undefined) ?? 10;
    const crash = retriableCrashFor(nodeId);
    const script = this.withToolsScript;
    if (script === undefined) {
      return err(crash("FakeLlmClient: no withToolsScript configured"));
    }

    try {
      ensureToolNames(req.tools);
      ensureToolEffects(req.tools);
    } catch (e) {
      return err({ kind: "validation", nodeId, message: safeErrorMessage(e) });
    }

    let accumulated: TokenUsage = NO_TOKENS;
    let lastThinking: string | undefined;
    let lastToolResults: readonly ToolDispatchResult[] = [];

    for (let turn = 0; turn < maxIterations; turn++) {
      if (signalAborted(req) || signalAborted(ctx)) {
        return err({ kind: "aborted", reason: "signal" });
      }

      let turnSpec: FakeTurn | undefined;
      try {
        turnSpec = isTurnArray(script) ? script[turn] : script(req, { turn, toolResults: lastToolResults });
      } catch (error) {
        return err(
          crash(`FakeLlmClient: withToolsScript threw at turn ${turn}: ${safeErrorMessage(error)}`),
        );
      }

      if (!turnSpec) {
        return err(crash(`FakeLlmClient: script ran out at turn ${turn}`));
      }

      // A Promise would fall through as a truthy turn with no `type` and
      // misattribute the failure deep in tool dispatch.
      if (isThenable(turnSpec)) {
        return err(
          crash(
            `FakeLlmClient: withToolsScript returned a Promise at turn ${turn} — the script seam is synchronous; return the turn directly instead of an async function`,
          ),
        );
      }

      // The returned turn is caller data: its field reads are guarded (FR-040).
      let turnType: FakeTurn["type"] | undefined;
      let turnThinking: string | undefined;
      let turnUsage: TokenUsage;
      try {
        turnType = turnSpec.type;
        turnThinking = (turnSpec as { thinking?: string }).thinking;
        turnUsage = {
          tokensIn: turnSpec.tokensIn ?? 10,
          tokensOut: turnSpec.tokensOut ?? 5,
          cacheWriteTokens: turnSpec.cacheWriteTokens ?? 0,
          cacheReadTokens: turnSpec.cacheReadTokens ?? 0,
        };
      } catch (error) {
        return err(
          crash(
            `FakeLlmClient: withToolsScript returned a turn with unreadable fields at turn ${turn}: ${safeErrorMessage(error)}`,
          ),
        );
      }

      const spec = turnSpec;
      try {
        await withLlmSpan(
          ctx.tracer ?? null,
          { provider: "fake", model: req.model, operation: "chat" },
          async () => {
            accumulated = addUsage(accumulated, turnUsage);
            setLlmUsageAttributes(turnUsage);
            if (spec.responseId || spec.responseModel || spec.finishReason) {
              setLlmResponseAttributes({
                model: spec.responseModel,
                id: spec.responseId,
                finishReasons: spec.finishReason ? [spec.finishReason] : undefined,
              });
            }
          },
        );
      } catch (error) {
        return err(crash(`FakeLlmClient: span/tracer threw at turn ${turn}: ${safeErrorMessage(error)}`));
      }

      if (turnType === "final") {
        const finalTurn = spec as FakeFinalTurn;
        if (turnThinking !== undefined) lastThinking = turnThinking;
        const parsed = parseScripted(req.schema, () => finalTurn.content, nodeId, crash, {
          threw: "schema validation threw at final turn",
          serialize: "final content is not JSON-serializable",
        });
        if (!parsed.ok) {
          return parsed.error.kind === "llm-output-invalid"
            ? err({
                ...parsed.error,
                ...(totalTokens(accumulated) === 0 ? {} : { usage: accumulated }),
              })
            : parsed;
        }
        return ok({
          output: parsed.value.output,
          ...accumulated,
          thinking: lastThinking,
          rawText: parsed.value.rawText,
        });
      }

      if (readHostileField(req, "toolChoice", undefined) === "none") {
        return err(crash("FakeLlmClient: tool_use turn emitted while toolChoice='none'"));
      }

      try {
        lastToolResults = await dispatchToolCallsWithSpans(
          (spec as FakeToolUseTurn).calls,
          req.tools,
          ctx,
          { nodeId, model: req.model },
        );
      } catch (error) {
        // Tool execution failures are already per-call is_error results;
        // anything thrown here (dispatch seam, tracer) stays typed.
        return err(crash(`FakeLlmClient: tool dispatch threw at turn ${turn}: ${safeErrorMessage(error)}`));
      }
    }

    return err({
      kind: "node-crash",
      retriability: "non-retriable",
      nodeId,
      message: `Tool-call iteration limit (${maxIterations}) reached`,
    });
  }
}
