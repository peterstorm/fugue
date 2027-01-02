/**
 * Framework-level semantic conventions for span attributes and events (ADR-0023):
 * OTel GenAI names (`gen_ai.*`) as `GEN_AI_*` constants, and framework concerns
 * the spec does not address under the framework-owned `ai.*` prefix.
 */

import type { GenAiProvider } from "../types/llm.js";

// --- Framework-owned span attributes (not covered by OTel GenAI semconv) ---

export const AI_NODE_ID = "ai.node.id";
export const AI_NODE_KIND = "ai.node.kind";
export const AI_SPAN_TYPE = "ai.span.type";
export const AI_DAG_ID = "ai.dag.id";
export const AI_RUN_ID = "ai.run.id";

/**
 * What failed, by class, on a failed node or run span (`FailureKind` in
 * `dag-runtime/node-span.ts`). Not `error.type`: the Azure Monitor exporter
 * drops that name.
 */
export const AI_ERROR_KIND = "ai.error.kind";

export const AI_LLM_COST_USD = "ai.llm.cost_usd";
export const AI_LLM_COST_PRICED = "ai.llm.cost_priced";
export const AI_LLM_HAS_THINKING = "ai.llm.has_thinking";
/** True when a node answered from the Response Cache instead of calling a provider. */
export const AI_LLM_CACHE_HIT = "ai.llm.cache_hit";

export const AI_GUARDRAIL_PASSED = "ai.guardrail.passed";

/** How a judge ended (`passed`, `failed`, `skipped-llm-failure`, `crash`) and its score, on the judge's span. */
export const AI_EVAL_JUDGE_OUTCOME = "ai.eval_judge.outcome";
export const AI_EVAL_JUDGE_SCORE = "ai.eval_judge.score";

export const AI_NODE_SIDE_EFFECTS_KIND = "ai.node.side_effects.kind";
export const AI_NODE_SIDE_EFFECTS_RESOURCE = "ai.node.side_effects.resource";
export const AI_NODE_IDEMPOTENCY_KEY = "ai.node.idempotency_key";

export const AI_TOOL_SIDE_EFFECTS_KIND = "ai.tool.side_effects.kind";
export const AI_TOOL_SIDE_EFFECTS_RESOURCE = "ai.tool.side_effects.resource";
export const AI_TOOL_IDEMPOTENCY_KEY = "ai.tool.idempotency_key";

export const AI_ROUTE_CONFIDENCE_BUCKET = "ai.route.confidence_bucket";
export const AI_ROUTE_CONFIDENCE_SOURCE = "ai.route.confidence_source";

export const AI_FRESHNESS_WITNESS_KIND = "ai.freshness.witness_kind";
export const AI_FRESHNESS_WITNESS_RESOURCE = "ai.freshness.witness_resource";
export const AI_FRESHNESS_WITNESS_VALUE = "ai.freshness.witness_value";
export const AI_FRESHNESS_CONDITIONED_ON_VALUE = "ai.freshness.conditioned_on_value";
export const AI_FRESHNESS_VIOLATION = "ai.freshness.violation";

export const AI_HUMAN_ACTION = "ai.human.action";
export const AI_HUMAN_ACTOR = "ai.human.actor";
export const AI_HUMAN_CONFIDENCE_BUCKET = "ai.human.confidence_bucket_at_intervention";
export const AI_HUMAN_CONFIDENCE_SOURCE = "ai.human.confidence_source_at_intervention";

// --- OTel GenAI semantic conventions (mirroring `@opentelemetry/semantic-conventions/incubating`) ---

export const GEN_AI_SYSTEM = "gen_ai.system";
/** Who serves the call (`anthropic`, `openai`, `azure.ai.openai`, `cli`): the name newer GenAI conventions use for `gen_ai.system`. */
export const GEN_AI_PROVIDER_NAME = "gen_ai.provider.name";
/**
 * The agent a span acts for. On the run span both are the DAG id: Azure AI
 * Foundry lists a trace in its Traces view by the root span's
 * `gen_ai.operation.name = invoke_agent` and `gen_ai.agent.id`, matched to
 * the agent registered under that id.
 */
export const GEN_AI_AGENT_ID = "gen_ai.agent.id";
export const GEN_AI_AGENT_NAME = "gen_ai.agent.name";
/** `gen_ai.operation.name` of a span that runs an agent end to end: a DAG run. */
export const GEN_AI_OPERATION_INVOKE_AGENT = "invoke_agent";
export const GEN_AI_OPERATION_NAME = "gen_ai.operation.name";
export const GEN_AI_REQUEST_MODEL = "gen_ai.request.model";
export const GEN_AI_REQUEST_TEMPERATURE = "gen_ai.request.temperature";
export const GEN_AI_REQUEST_TOP_P = "gen_ai.request.top_p";
export const GEN_AI_REQUEST_MAX_TOKENS = "gen_ai.request.max_tokens";
export const GEN_AI_RESPONSE_MODEL = "gen_ai.response.model";
export const GEN_AI_RESPONSE_ID = "gen_ai.response.id";
export const GEN_AI_RESPONSE_FINISH_REASONS = "gen_ai.response.finish_reasons";
export const GEN_AI_USAGE_INPUT_TOKENS = "gen_ai.usage.input_tokens";
export const GEN_AI_USAGE_OUTPUT_TOKENS = "gen_ai.usage.output_tokens";
// Prompt-cache usage: GenAI defines no cache attribute yet, so these follow the
// `gen_ai.usage.*` shape with Anthropic's field names. Framework-owned; re-point
// at the spec names once standardised.
export const GEN_AI_USAGE_CACHE_WRITE_TOKENS = "gen_ai.usage.cache_creation_input_tokens";
export const GEN_AI_USAGE_CACHE_READ_TOKENS = "gen_ai.usage.cache_read_input_tokens";
/** Declared prompt-cache policy for this call: `none` | `static-prefix` | `conversation`. */
export const AI_PROMPT_CACHE_POLICY = "ai.prompt_cache.policy";
/**
 * False when a call declared a cache policy and the provider reported neither a
 * write nor a read (prefix below the minimum cacheable size, or a volatile byte
 * broke the match). Absent when no policy was declared, policy `"none"`, a
 * Response Cache hit, or a provider (OpenAI/Azure/CLI) that caches outside
 * framework control and reports no write figure.
 */
export const AI_PROMPT_CACHE_EFFECTIVE = "ai.prompt_cache.effective";
export const GEN_AI_TOOL_NAME = "gen_ai.tool.name";
export const GEN_AI_TOOL_CALL_ID = "gen_ai.tool.call.id";
export const GEN_AI_TOOL_TYPE = "gen_ai.tool.type";
export const GEN_AI_TOOL_CALL_ARGUMENTS = "gen_ai.tool.call.arguments";
export const GEN_AI_TOOL_CALL_RESULT = "gen_ai.tool.call.result";
export const ERROR_TYPE = "error.type";

/**
 * The span attributes that quote a run's data. The content gate
 * (`content-gate.ts`) filters or withholds these, so a new attribute that
 * carries a prompt, a tool's input or an author's value belongs here. The
 * idempotency key does not: the span carries its digest.
 */
export const CONTENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  GEN_AI_TOOL_CALL_ARGUMENTS,
  GEN_AI_TOOL_CALL_RESULT,
  AI_FRESHNESS_WITNESS_VALUE,
  AI_FRESHNESS_CONDITIONED_ON_VALUE,
]);

/**
 * The `gen_ai.system` value for a `gen_ai.provider.name`: the same name, but
 * Azure OpenAI is `az.ai.openai` under the older convention readers still use.
 */
export const genAiSystemOf = (provider: GenAiProviderName): string =>
  provider === "azure.ai.openai" ? "az.ai.openai" : provider;

/** One of the framework's {@link GenAiProvider}s, or a test double's own name. */
export type GenAiProviderName = GenAiProvider | (string & {});

/**
 * The GenAI attributes naming who served an LLM call, shared by both span
 * writers. An undeclared provider gets only `gen_ai.system = unknown`.
 */
export const genAiProviderAttributes = (provider: GenAiProviderName | undefined): Readonly<Record<string, string>> =>
  provider === undefined
    ? { [GEN_AI_SYSTEM]: "unknown" }
    : { [GEN_AI_PROVIDER_NAME]: provider, [GEN_AI_SYSTEM]: genAiSystemOf(provider) };

// --- Span Event Names ---

export const EVENT_NODE_INPUT = "ai.node.input";
export const EVENT_NODE_OUTPUT = "ai.node.output";
/** Framework-specific cost breakdown event. Not part of the GenAI spec. */
export const EVENT_LLM_COST = "ai.llm.cost";

export const EVENT_GEN_AI_SYSTEM_MESSAGE = "gen_ai.system.message";
export const EVENT_GEN_AI_USER_MESSAGE = "gen_ai.user.message";
export const EVENT_GEN_AI_ASSISTANT_MESSAGE = "gen_ai.assistant.message";

// --- Span Names ---

const NODE_SPAN_PREFIX = "node:";

/** The span of one node attempt: `node:<nodeId>`, opened once per `node-start`, so a repeat is a retry. */
export const nodeSpanName = (nodeId: string): string => `${NODE_SPAN_PREFIX}${nodeId}`;

/** The node id a span name carries, or `null` when the span is not a node attempt's. */
export const nodeIdOfSpanName = (name: string): string | null => {
  if (!name.startsWith(NODE_SPAN_PREFIX)) return null;
  const nodeId = name.slice(NODE_SPAN_PREFIX.length);
  return nodeId === "" ? null : nodeId;
};

// --- Span Type Values ---

export const SPAN_TYPE_CHAIN = "chain";
const SPAN_TYPE_LLM = "llm";
const SPAN_TYPE_RETRIEVER = "retriever";
export const SPAN_TYPE_TOOL = "tool";

export const NODE_KIND_TO_SPAN_TYPE: Record<string, string> = {
  llm: SPAN_TYPE_LLM,
  fetch: SPAN_TYPE_RETRIEVER,
  transform: SPAN_TYPE_CHAIN,
  guardrail: SPAN_TYPE_TOOL,
  "eval-judge": SPAN_TYPE_TOOL,
};
