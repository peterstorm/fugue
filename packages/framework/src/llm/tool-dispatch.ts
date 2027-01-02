import type { NodeContext } from "../types/node.js";
import type { AnyToolDef, ToolContext } from "../types/llm.js";
import type { ToolSideEffects } from "../types/side-effects.js";
import { nodeId, type NodeId } from "../types/ids.js";
import { formatFrameworkError } from "../types/errors.js";
import { toolIdempotencyKeyFor } from "../shared/idempotency-key.js";
import { withToolSpan, setToolEffectAttributes, setToolIoAttributes } from "./spans.js";
import { dispatchEvent } from "../observer/dispatch.js";

/**
 * Tools are typed against `ToolContext` but the client hands over a wide
 * `NodeContext`; the cast is sound only when the node declares
 * `requires: ["llm"]`, so a null `ctx.llm` fails here with a clear message
 * instead of as a `null.method()` crash deep inside a tool. The key replaces the
 * one a hand-written node may hold for its own effect: two effects with one key
 * would be taken for the same command. That key is not read here, because
 * `crashMatrix` reports a node that never reads its own.
 */
const asToolContext = (
  ctx: NodeContext,
  idempotencyKey: string | undefined,
  signal?: AbortSignal | undefined,
): ToolContext<ToolSideEffects<never>> => {
  if (!ctx.llm) {
    throw new Error(
      `dispatchToolCallsWithSpans: ctx.llm is null for run '${ctx.runId}'. ` +
        `The LLM-with-tools node must declare requires: ["llm"].`,
    );
  }
  const fields = Object.getOwnPropertyDescriptors(ctx);
  return Object.create(Object.getPrototypeOf(ctx), {
    ...fields,
    idempotencyKey: { value: idempotencyKey, enumerable: true },
    ...(signal === undefined
      ? {}
      : { signal: { value: signal, enumerable: true, configurable: false, writable: false } }),
  }) as ToolContext<ToolSideEffects<never>>;
};

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ToolDispatchResult {
  readonly id: string;
  readonly name: string;
  readonly content: unknown;
  readonly isError: boolean;
}

const errResult = (
  call: ToolCall,
  message: string,
): ToolDispatchResult => ({
  id: call.id,
  name: call.name,
  content: { error: message },
  isError: true,
});

/** Tell the run's observer that a tool did not do what the model asked. */
const reportToolError = (call: ToolCall, ctx: NodeContext, message: string): void =>
  // dispatchEvent isolates observer failures from the original tool error.
  dispatchEvent(ctx.observer, {
    type: "sub-span",
    runId: ctx.runId,
    dagId: ctx.dagId,
    nodeId: nodeId(`tool:${call.name}`),
    parentSpanId: call.id,
    kind: "CHAIN",
    timestamp: ctx.eventTimestamp?.() ?? new Date(),
    duration: 0,
    attributes: {
      "tool.error": true,
      "tool.name": call.name,
      "tool.error_message": message,
    },
  });

/**
 * Run a single tool call through Zod input validation, its idempotency key,
 * execution, and Zod output validation. Failures at any stage become an
 * `is_error` result rather than aborting the run, so the model can recover or
 * apologize. That includes an unusable key: the model chose the input it is
 * made from, and the effect is not performed.
 */
export async function dispatchToolCall(
  call: ToolCall,
  tools: readonly AnyToolDef[],
  ctx: NodeContext,
  caller: NodeId,
  signal?: AbortSignal | undefined,
): Promise<ToolDispatchResult> {
  const tool = tools.find((t) => t.name === call.name);
  if (!tool) return errResult(call, `unknown_tool: ${call.name}`);

  const inputParse = tool.inputSchema.safeParse(call.input);
  if (!inputParse.success) {
    return errResult(call, `invalid_input: ${inputParse.error.message}`);
  }

  // The tool's own schema parsed it, so it is the input its functions take.
  const input = inputParse.data as never;

  const keyed = toolIdempotencyKeyFor(ctx, ctx.nodeId ?? caller, tool, input);
  if (!keyed.ok) {
    const message = formatFrameworkError(keyed.error);
    ctx.logger.warn(`[tool-dispatch] Tool '${call.name}' was not run: ${message}`);
    reportToolError(call, ctx, message);
    return errResult(call, `invalid_idempotency_key: ${message}`);
  }
  setToolEffectAttributes(tool.sideEffects, keyed.value);

  // Outside the try: a null `ctx.llm` is an authoring error that must
  // propagate, not an is_error result the model would try to recover from.
  const toolCtx = asToolContext(ctx, keyed.value, signal);

  try {
    const output = await tool.run(input, toolCtx as never);
    const outputParse = tool.outputSchema.safeParse(output);
    if (!outputParse.success) {
      return errResult(call, `invalid_output: ${outputParse.error.message}`);
    }
    return {
      id: call.id,
      name: call.name,
      content: outputParse.data,
      isError: false,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    ctx.logger.warn(`[tool-dispatch] Tool '${call.name}' threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    reportToolError(call, ctx, message);
    return errResult(call, message);
  }
}

/**
 * Dispatch a batch of tool calls in parallel, each under a TOOL span carrying
 * its I/O. An `LlmClient` of your own runs its tools with this: it parses the
 * input and gives each tool its scoped key. `opts.nodeId` scopes the keys only
 * when `ctx` comes from outside a DAG.
 */
export async function dispatchToolCallsWithSpans(
  calls: readonly ToolCall[],
  tools: readonly AnyToolDef[],
  ctx: NodeContext,
  opts: { readonly nodeId: NodeId; readonly model?: string; readonly signal?: AbortSignal | undefined },
): Promise<ToolDispatchResult[]> {
  return Promise.all(
    calls.map((call) =>
      withToolSpan(
        ctx.tracer ?? null,
        { toolName: call.name, toolCallId: call.id, model: opts.model },
        async () => {
          const result = await dispatchToolCall(call, tools, ctx, opts.nodeId, opts.signal);
          setToolIoAttributes(call.input, result.content, result.isError);
          return result;
        },
      ),
    ),
  );
}
