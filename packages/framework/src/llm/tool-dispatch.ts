import type { NodeContext } from "../types/node.js";
import type { ToolDef, ToolContext } from "../types/llm.js";
import { nodeId } from "../types/ids.js";
import { withToolSpan, setToolIoAttributes } from "./spans.js";
import { dispatchEvent } from "../observer/dispatch.js";

/**
 * Tools are typed against `ToolContext` (`TypedNodeContext<["llm"]>`) but the
 * client hands over a wide `NodeContext`; the cast is sound only when the node
 * declares `requires: ["llm"]`, so a null `ctx.llm` fails here with a clear
 * message instead of as a `null.method()` crash deep inside a tool.
 */
const asToolContext = (ctx: NodeContext): ToolContext => {
  if (!ctx.llm) {
    throw new Error(
      `dispatchToolCallsWithSpans: ctx.llm is null for run '${ctx.runId}'. ` +
        `The LLM-with-tools node must declare requires: ["llm"].`,
    );
  }
  return ctx as ToolContext;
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

/**
 * Run a single tool call through Zod input validation, execution, and Zod
 * output validation. Failures at any stage become an `is_error` result rather
 * than aborting the run, so the model can recover or apologize.
 */
export async function dispatchToolCall(
  call: ToolCall,
  tools: readonly ToolDef<any, any>[],
  ctx: NodeContext,
): Promise<ToolDispatchResult> {
  const tool = tools.find((t) => t.name === call.name);
  if (!tool) return errResult(call, `unknown_tool: ${call.name}`);

  const inputParse = tool.inputSchema.safeParse(call.input);
  if (!inputParse.success) {
    return errResult(call, `invalid_input: ${inputParse.error.message}`);
  }

  // Outside the try: a null `ctx.llm` is an authoring error that must
  // propagate, not an is_error result the model would try to recover from.
  const toolCtx = asToolContext(ctx);

  try {
    const output = await tool.run(inputParse.data, toolCtx);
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
    // dispatchEvent isolates observer failures from the original tool error.
    dispatchEvent(ctx.observer, {
      type: "sub-span",
      runId: ctx.runId,
      dagId: ctx.dagId,
      nodeId: nodeId(`tool:${call.name}`),
      parentSpanId: call.id,
      kind: "CHAIN",
      timestamp: new Date(),
      duration: 0,
      attributes: {
        "tool.error": true,
        "tool.name": call.name,
        "tool.error_message": message,
      },
    });
    return errResult(call, message);
  }
}

/** Dispatch a batch of tool calls in parallel, each under a TOOL span carrying its I/O. */
export async function dispatchToolCallsWithSpans(
  calls: readonly ToolCall[],
  tools: readonly ToolDef<any, any>[],
  ctx: NodeContext,
  opts?: { readonly model?: string },
): Promise<ToolDispatchResult[]> {
  return Promise.all(
    calls.map((call) =>
      withToolSpan(
        ctx.tracer ?? null,
        { toolName: call.name, toolCallId: call.id, model: opts?.model },
        async () => {
          const result = await dispatchToolCall(call, tools, ctx);
          setToolIoAttributes(call.input, result.content, result.isError);
          return result;
        },
      ),
    ),
  );
}
