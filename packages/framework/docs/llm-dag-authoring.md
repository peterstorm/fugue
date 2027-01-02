# DAG Authoring Reference (LLM-Optimized)

Minimal, copy-paste-ready reference for generating Fugue DAGs. This file ships
inside `@fuguejs/framework`; the relative links below resolve both in the
monorepo and under node_modules/@fuguejs/ (the packages are siblings either way).

- Type-system deep dive: [`dag-type-system.md`](./dag-type-system.md).
- The `DagRegistration` + `fugue.yaml` + discovery contract: [`writing-dags.md`](../../host/docs/writing-dags.md) (ships in `@fuguejs/host`).
- Reading files (Excel/CSV from disk, SharePoint, OneDrive): [`llm-document-source.md`](../../document-source/docs/llm-document-source.md) (ships in `@fuguejs/document-source`).
- Parsing `.xlsx` bytes → typed rows: `@fuguejs/xlsx` (`parseWorkbook`).
- Writing a capability adapter: [`adapter-authoring.md`](./adapter-authoring.md).
- Runnable, lint-tested examples (one per pattern): [`examples/`](./examples/).

---

## Minimal Complete Example

```ts
// dags/my-team/my-dag/dag.ts
import { z } from "zod";
import type { DagRegistration } from "@fuguejs/host/contract";
import { defineDag, createFetchNode, createLlmNode, createTransformNode, DAG_INPUT, ok } from "@fuguejs/framework";
import type { Result, FrameworkError } from "@fuguejs/framework";

// --- Schemas ---
const InputSchema = z.object({ userId: z.string() });

const UserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

const SummarySchema = z.object({
  summary: z.string(),
  keyPoints: z.array(z.string()),
});

// --- Nodes ---
const fetchUser = createFetchNode({
  id: "fetch-user",
  inputSchema: InputSchema,
  outputSchema: UserSchema,
  fetch: async (input, _ctx): Promise<Result<z.infer<typeof UserSchema>, FrameworkError>> => {
    // Replace with real data source
    return ok({ id: input.userId, name: "Alice", email: "alice@example.com" });
  },
});

const summarize = createLlmNode({
  id: "summarize",
  inputSchema: UserSchema,
  outputSchema: SummarySchema,
  promptName: "user-summary",
  model: "claude-sonnet-5-6",        // a current model id — see "Model ids" below
  buildInput: (input) => ({
    userName: input.name,
    userEmail: input.email,
  }),
});

// --- DAG ---
const dag = defineDag({
  id: "user-summary",
  nodes: {
    "fetch-user": fetchUser,
    "summarize": summarize,
  },
  edges: [
    // The request flows in over an explicit DAG_INPUT edge — no node receives
    // the DAG input implicitly (see "Input Wiring Rules"). `fetch-user` gets the
    // validated request as its bare input.
    { from: DAG_INPUT, to: "fetch-user" },
    { from: "fetch-user", to: "summarize" },
  ],
  outputNodeId: "summarize",
});

// --- Registration ---
const registration: DagRegistration = {
  dag,
  inputSchema: InputSchema,
};

export default registration;
```

---

## Node Factories

### `createFetchNode` — external data retrieval

```ts
createFetchNode<I, O>({
  id: string,
  inputSchema: z.ZodType<I>,
  outputSchema: z.ZodType<O>,
  fetch: (input: I, ctx) => Promise<Result<O, FrameworkError>>,  // ctx has the required capabilities, and idempotencyKey when one is declared
  requires?: readonly Capability[],  // default: [] — capabilities this node needs (see "Capabilities")
  sideEffects?: KeyedSideEffects<I, O> | UnkeyedSideEffects<I, O>,  // default: { kind: "reads", resource: id } — see "Side effects, idempotency & freshness"
})
```

`requires` is how a fetch node declares the I/O capabilities it needs (e.g.
`["http"]`, `["documents"]`, `["db"]`). Each declared name narrows `ctx` so the
matching field is typed non-null — `requires: ["http"] as const` makes
`ctx.http` available without a null check. See the **Capabilities** section.

```ts
// fetch node that calls a JSON API via the built-in `http` capability:
createFetchNode({
  id: "fetch-user",
  inputSchema: z.object({ id: z.string() }),
  outputSchema: UserSchema,
  requires: ["http"] as const,
  fetch: async (input, ctx) =>
    ctx.http.get(`https://api.example.com/users/${input.id}`, { schema: UserSchema }),
})
```

### `createSourceNode` — a root fetch that consumes no DAG input

A **source node** is a root that produces its output from the context alone —
it takes no input, so its `fetch` receives only `ctx`. Use it for the parallel
root fetches of a multi-source DAG (see `defineSources`). No node receives the
DAG input implicitly; a source consumes nothing, and the request reaches
downstream nodes over `DAG_INPUT` edges.

```ts
createSourceNode<O>({
  id: string,
  outputSchema: z.ZodType<O>,
  fetch: (ctx) => Promise<Result<O, FrameworkError>>,  // no input arg; ctx as for createFetchNode
  requires?: readonly Capability[],
  sideEffects?: KeyedSideEffects<void, O> | UnkeyedSideEffects<void, O>,  // default: { kind: "reads", resource: id }
})

// Parallel root fetch — produces from a capability, takes no request:
createSourceNode({
  id: "fetch-weights",
  outputSchema: WeightsSchema,
  requires: ["documents"] as const,
  fetch: async (ctx) => readWeights(ctx.documents),
})
```

A source node is marked `isSource: true` and MUST be a root (zero incoming
edges). `defineDag` rejects a non-source root with `root-expects-input`, and a
source with an incoming edge with `source-has-incoming`.

### `createTransformNode` — pure data transformation (no I/O)

```ts
createTransformNode<I, O>({
  id: string,
  inputSchema: z.ZodType<I>,
  outputSchema: z.ZodType<O>,
  transform: (input: I) => Result<O, FrameworkError>,  // synchronous, pure
})
```

### `createMapNode` — runtime-width fan-out

A map is **one node** in the outer DAG, not a dynamic expansion of its waves.
`createMapNode` returns `MapNodeDef<I, ChildOut, O>` with a visible immutable
`mapping` descriptor and **no `run`**. Put it in a DAG and use `runDag` (or the
host's durable execution path). Ordinary `NodeDef` remains callable;
`DagNodeDef` is the union admitted by DAG constructors.

`MapNodeConfig<I, ChildOut, O>` takes `id`, `inputSchema`, `outputSchema`,
`widthFrom` (an array-valued field of `I`, not a path/expression), `maxWidth` (positive safe
integer), `child: DagDef`, `childOutputSchema`, and
`reduce: (results: readonly ChildOut[]) => Result<O, FrameworkError>`.

Two optional scheduling fields (ADR-0090) do not affect the DAG fingerprint:

- `childConcurrency` — a positive integer, default 1: how many of this fan's
  children may be in flight at once. The host caps it with
  `FAN_CHILD_CONCURRENCY_MAX` (default 8); an authored value above the cap is
  clamped with one warning and a `fan-start` event marked `clamped`. This is a
  per-fan setting and is unrelated to the DAG-level run-concurrency limit.
- `estimator` — `"largest-seen"` (default), `"p50"`, `"p90"` or `"p95"`: the
  per-child cost estimate used for whole-fan budget projection. A percentile
  falls back to `largest-seen` until 5 children have settled.

Any other value for either field is rejected at definition with an error naming
the node and the value.

`createCollectMapNode` is the collect specialization used by deterministic
authored-map codegen. Its config omits `outputSchema` and `reduce`; one
`gather: { kind: "collect", field }` plus `collectedItemSchema` causes the
constructor to issue the keyed-array output schema, ascending-order reducer, and
truthful describe/Mermaid metadata together. `childOutputSchema` adapts a child
DAG result into `ChildOut`; `collectedItemSchema` validates that already-parsed
`ChildOut` in root output/checkpoint data. Keep them separate when the first
schema coerces or transforms (for example, `z.string().transform(Number)` then
`z.number()`). The metadata token is bound to the exact output/child schema and
reducer identities; transplanting it onto a reconstructed map fails DAG validation.

```ts
import { z } from "zod";
import {
  createMapNode, createTransformNode, defineDag, defineLinearDag,
  DAG_INPUT, ok,
} from "@fuguejs/framework";

const double = createTransformNode({
  id: "double",
  inputSchema: z.number(),
  outputSchema: z.number(),
  transform: (value) => ok(value * 2),
});
const child = defineLinearDag({ id: "double-item", nodes: [double] });
const fan = createMapNode({
  id: "fan",
  inputSchema: z.object({ items: z.array(z.number()) }),
  outputSchema: z.array(z.number()),
  widthFrom: "items",
  maxWidth: 75,
  child,
  childOutputSchema: z.number(),
  reduce: (results) => ok([...results]),
});
const dag = defineDag({
  id: "double-items",
  nodes: { fan },
  edges: [{ from: DAG_INPUT, to: "fan" }],
  outputNodeId: "fan",
});
```

**Runtime contract:**

- The map requires only `checkpointer`, the readable `Checkpointer` capability
  registered by the framework's module augmentation. Embedded callers wire it
  through `makeNodeContext({ ..., capabilities: { checkpointer } })`; use a
  durable adapter for restart durability. The host wires its run-bound Redis
  adapter when hash operations are available. Missing capability fails before work.
- Root preparation checks outer **and direct child** requirements before any
  predecessor runs, even at zero width. Each actual child dispatch uses its own
  requirements/NodeId/structural DagId under the original root authority, origin
  and host LLM meter. Child requirements are never hoisted into the map request;
  a parent's scoped grant never becomes the child's base authority. Describe
  capabilities are the sorted, deduplicated union of the same bounded outer/direct-
  child runtime inventory; map `requires` and the outer topology stay unchanged.
- Indices start in ascending order, at most the effective concurrency
  `min(childConcurrency, host cap)` in flight; the reducer receives validated
  outputs in ascending index order whatever order they completed in, including
  `[]` for a live zero-width fan. At effective concurrency 1 an unbudgeted fan's
  trace is the sequential fan's. A budgeted fan still projects the whole fan at
  C=1 (next bullet), so it may refuse earlier than the per-call meter alone would,
  and it then writes a refusal seed.
- On a budgeted run the fan is admitted as a whole. After an unprojected probe
  batch of `min(C, remaining)` children, every dispatch is preceded by a
  projection `settled + remainingChildren × estimate` on each budgeted axis. A
  breach stops dispatch, lets in-flight children finish and save, and returns
  the typed `fan-budget-refused` error without reducing. The refusal is
  persisted, so resuming without a larger budget refuses again before any
  dispatch; redeploying with a larger budget reuses every saved child.
- A terminal child failure also drains: no new dispatch, in-flight children
  finish and save, and the lowest-index failure is the primary error with the
  others attached. Missing/non-array fields,
  revoked-array inputs and over-limit widths fail closed, never truncate.
- Acknowledged completions use map NodeId plus `{ index, attempt: executionEpoch }`
  in `Checkpointer`. The epoch is the **persisted parent `freshnessExecutionEpoch`**:
  same-generation retry/replacement reuses completions; a valid reroute advances it
  before work, even for unchanged inputs. Replayed outputs are schema-checked.
  External effects completed without an acknowledged fan save may repeat.
- Every nonempty loaded `corruptNodeAddresses` refuses mapped-fan work before
  replay/gather, metadata seeding, child execution, saves or reduction, even at
  zero width or for unrelated/old-epoch node keys and opaque digest filenames.
  File/Redis adapters still warn/drop corrupt entries; the stricter fan preserves
  the address ADT in an attributable `checkpoint-corrupt`. Public `runDag` returns
  the existing `retry-exhausted` wrapper with `rootErrorKind: checkpoint-corrupt`
  and the serialized original error in `lastError` (default zero retries: one
  attempt). Configured retries may load again but cannot bypass corrupt-load refusal.
  There is no automatic destructive cleanup: inspect/repair storage, then rerun,
  accounting for acknowledged effects rather than treating corruption as a healthy
  miss. Healthy prefixes are reused; genuinely missing indices execute normally.
- Failed initial checkpoint metadata stops the fan with its original error. Fresh
  child DAG outputs must pass `childOutputSchema` before fan save/gather, even if
  they passed the child DAG's own output schema; failure stops subsequent
  children/reduction. Fan completion persistence retains the pre-adaptation child
  DAG value, so fresh and replayed completions each cross `childOutputSchema`
  exactly once. A collect map's separately supplied `collectedItemSchema` validates
  the resulting `ChildOut` values in final/root-checkpoint output.
- Children share root RunId, signal, clock/RNG/FreshnessIndex, original clients,
  host cache/prompt closures and spend authority, but have private local jobs.
  They do not inherit root durable JobLike, replay map, retry overrides,
  human/commit/trace/classification hooks or background ownership. Child judges
  finish in the foreground before fan save. Child node/domain events and spans
  remain; observer root run-start/run-end belong only to the root.
- Actual child output writes receive `CheckpointWriter.write`'s fourth argument,
  frozen `MappedChildScope { mapNodeId, index, executionEpoch }`. Root writes omit
  it. The host wires no `CheckpointWriter`; a library caller may bring one. It is
  **not** the fan's readable completion store; see [host addresses](../../host/docs/writing-dags.md#mapped-execution-and-durable-addresses).
- Cancellation stops further indices and reduction (including empty/final-index
  success). A child that completed during cancellation can still have its
  successful completion saved; cancellation cannot undo delegated effects.

**Construction and limits:** the descriptor captures child/schema/reducer/width
configuration once. Invalid constructor configuration throws at definition time;
`validateDagShape` returns typed refusals and `defineDag` raises `DagDefinitionError`.
Both construction and DAG parsing refuse nested maps, child
`humanReview`, and child read/write freshness extractors **on the actual owned
execution snapshot**, not just an earlier caller observation. Ordinary reads/writes
without extractors remain supported. Gather, then review at root level (including
`withHumanReview(fan, { prompt })`). Evaluator entries/configs, criteria arrays and
rubric records are owned frozen snapshots, so alias mutation cannot replace the
captured evaluator definition. Opaque schema/function references and closure state
are not recursively cloned, and caller-owned values are not frozen. This adds no
indexed broker audit
dimension, or root aggregation of child judge/guardrail summaries. Whole-fan budget
projection is described above (ADR-0090); `defineFanOut` remains author-time
parallel sibling width.

#### Closed authored maps (`fugue new --from` / `fugue compose`)

`map` is an authored **node kind** placed where the static role supplies one direct
input schema: linear positions, fan-out/diamond source or branch positions, and
router case/default handlers. Collect-only v1 maps cannot be fan-in joins, any
`sources` role, or a router classifier (routing requires a direct enum output field).
It is not a `DAG_SHAPES` member and does not add `fugue new --shape map` or a
`defineMap` helper.

```json
{
  "fugueAuthored": 1,
  "name": "score-batch",
  "team": "risk",
  "description": "Scope and score records",
  "input": {
    "fields": [{
      "name": "items",
      "type": {
        "kind": "array",
        "element": {
          "fields": [
            { "name": "recordId", "type": { "kind": "string" } },
            { "name": "amount", "type": { "kind": "number" } }
          ]
        }
      }
    }]
  },
  "nodes": [{
    "id": "score-items",
    "kind": "map",
    "purpose": "Score every record",
    "widthFrom": "items",
    "maxWidth": 25,
    "child": {
      "id": "score-item-child",
      "nodes": [{
        "id": "score-item",
        "kind": "transform",
        "purpose": "Score one record",
        "output": {
          "fields": [{ "name": "score", "type": { "kind": "number" } }]
        }
      }],
      "structure": { "shape": "linear", "order": ["score-item"] }
    },
    "gather": { "kind": "collect", "field": "results" }
  }, {
    "id": "finish",
    "kind": "transform",
    "purpose": "Summarize collected scores",
    "output": {
      "fields": [{ "name": "count", "type": { "kind": "number" } }]
    }
  }],
  "structure": { "shape": "linear", "order": ["score-items", "finish"] }
}
```

The important closed contracts are:

- `widthFrom` is one field identifier, not a path/expression, and must name an
  array field in the map's derived direct input. Literal keys passed by typed
  `createMapNode` callers are restricted to array-valued input fields; dynamic
  strings and parsed `WidthFrom` proofs retain runtime checks.
- `maxWidth` is a positive safe integer.
- The inline child reuses `linear`, `fan-out`, `diamond`, `router`, or `sources`.
  Child maps and human review are rejected; child fan-out requires a join; router
  terminals must expose equivalent output field names/types (field and enum order
  do not change schema meaning).
- Authored wire values are bounded to 64 nested JSON containers before recursive
  schema parsing; deeper or cyclic programmatic values return structured parse
  problems rather than exhausting the JavaScript call stack.
- A successfully parsed `AuthoredDag` is an owned, recursively frozen value;
  its brand remains a valid codegen proof after it crosses the parse boundary.
  DAG names, child DAG ids, node ids, and structure references are kebab-case,
  start with a letter, and share the runtime identifier limit of 128 characters.
- Generated fetch/source/transform bodies are deliberately unimplemented and
  return `$fugue.err($fugue.frameworkError.validation(...))` until replaced
  inside their `@fugue-body` regions. The integrity-hashed `$fugue` namespace
  also owns their factory calls, so replacing every body with documented
  `$fugue.ok(value)` success code neither changes imports nor leaves dead ones.
  An untouched scaffold imports and lints but cannot report fabricated data.
- Authored maps omit `output`. `{ "kind": "collect", "field": "results" }`
  makes codegen call `createCollectMapNode`, supplying the structural child schema
  explicitly for both raw-child adaptation and already-parsed collect validation.
  The constructor derives the field schema, schema-output hardening transform,
  reducer, and truthful describe metadata as one invariant. Reducer values,
  successful schema parses, and final `runDag` outputs are frozen plain objects
  with frozen result arrays, equal to what a checkpoint restores.
  No authored reducer source or expression is accepted or evaluated.
- Child LLM prompts normally use `<dag>-<map>@<child>`, keeping them disjoint
  from ordinary prompt names. If an ordinary or child logical prompt name would
  make `<name>.txt` exceed the portable 255-byte component bound, codegen keeps
  a readable prefix and appends `~<full-sha256>` of the complete logical name.
  Short names stay byte-identical; long names remain deterministic and
  collision-resistant.
- Describe/Mermaid keep the child out of outer nodes, edges and waves. One map
  plate shows the symbolic width and inclusive `0..maxWidth` bound.

### `createLlmNode` — structured LLM call with prompt template

```ts
createLlmNode<I, O>({
  id: string,
  inputSchema: z.ZodType<I>,
  outputSchema: z.ZodType<O>,
  promptName: string,              // loads template from ctx.prompts
  model: string,                   // a provider model id — see "Model ids" below
  buildInput: (input: I) => Record<string, unknown>,  // fills {{placeholders}}
  system?: string,                 // override system prompt
  thinking?: { type: "enabled"; budgetTokens: number },
  skipWhen?: (input: I) => boolean,  // must pair with skipDefault
  skipDefault?: O,
  computeCacheKey?: (input: I) => string,
})
```

The provider holds the model to `outputSchema` while it writes, and Zod checks the
answer. With Claude this covers objects, arrays, enums, unions and nullable or
optional fields. A range, length or pattern is told to the model, and only Zod
checks it. A schema that converts is asked for as what it takes in: the string
of a string-to-boolean codec. With Claude, a schema that cannot be enforced is written into the
prompt as a whole. The OpenAI client has no such fallback. This is so for:

- `z.record`, `z.looseObject` and `.catchall`: use an array of `{ key, value }`;
- `z.date`, `z.unknown` and `z.any`: use `z.iso.date()`, or a real type;
- `z.tuple`, recursive schemas and schemas with a `.meta({ id })`;
- an intersection that Zod cannot merge into one object: use `.extend`.

Prefer a required `.nullable()` field to an optional one: a model can leave out an
optional field although it had a value for it. Write enum values in lower case:
Claude models up to 5.5 can change the capitals of a value with several words.
A schema that is too complex for the API works too, but costs an extra request
each time; look for the warning `llm.output-format-refused`.

### `createLlmWithToolsNode` — LLM with tool-use loop

```ts
createLlmWithToolsNode<I, O>({
  id: string,
  inputSchema: z.ZodType<I>,
  outputSchema: z.ZodType<O>,
  model: string,
  tools: readonly AnyToolDef[],          // built with `tool({ … })`
  buildUser: (input: I) => string,       // user message builder
  system?: string,
  promptName?: string,                   // optional registry lookup
  toolChoice?: "auto" | "any" | "none",  // current Claude models refuse "any"
  maxIterations?: number,                // default: 10
  thinking?: { type: "enabled"; budgetTokens: number },
  skipWhen?: (input: I) => boolean,
  skipDefault?: O,
  computeCacheKey?: (input: I) => string, // not with a tool that writes or makes an external call
})
```

A tool says what it does outside, and `run` returns the plain output. An error it
throws goes back to the model.

```ts
import { resourceName, tool } from "@fuguejs/framework";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Read an order by its id.",
  inputSchema: z.object({ orderId: z.string() }),
  outputSchema: OrderSchema,
  sideEffects: { kind: "reads", resource: resourceName("shop:orders") },
  run: async ({ orderId }) => shop.order(orderId),
});
```

`kind` is `none`, `reads`, `writes` or `external-call`; for the last two see
[Tools with an effect](#tools-with-an-effect).

### `createGuardrailNode` — pure validation (never blocks pipeline)

```ts
createGuardrailNode<I, T>({
  id: string,
  inputSchema: z.ZodType<I>,
  outputSchema: z.ZodType<GuardrailResult<T>>,
  validate: (input: I) => GuardrailResult<T>,  // pure, no I/O
})
```

### `createEvalJudgeNode` — LLM quality gate (runs after the pipeline)

Eval judges score the DAG's output against a rubric. They are **not** placed in
`nodes`/`edges` — pass them to `defineDag`'s `evalJudges` array. A judge uses the
`judgeLlm` capability (kept separate from `llm`), so it never takes a `requires`.

```ts
createEvalJudgeNode({
  id: string,
  criteria: readonly string[],          // dimensions to score, e.g. ["factuality", "relevance"]
  threshold?: number,                   // pass mark, default 0.8
  rubric?:                              // omit to auto-generate from `criteria`
    | { source: "template"; templateId: string }
    | { source: "inline"; text: string },
  model?: string,                       // judge model; default is a small/cheap model
})
```

> **Note — LLM node capabilities are automatic.** Unlike `createFetchNode`,
> `createLlmNode` and `createLlmWithToolsNode` declare their own `requires`
> (`["llm","prompts"]` and `["llm"]` respectively) — you don't pass `requires`
> to them. Only fetch nodes (which do arbitrary I/O) take an author-set
> `requires`.

### Model ids

`model` is a provider model-id string passed through to the configured LLM
client — the framework does not validate it (`fugue capabilities` lists
*capabilities*, not models). Use a **current** id; ids carrying an explicit
release date (e.g. `claude-sonnet-4-20250514`) are usually the stale form and get
retired. As of this writing the current Claude ids are `claude-opus-5-6`
(the one to start with) and `claude-sonnet-5-6` (faster and cheaper); the
authoritative list lives in the host's LLM-provider configuration, not in
this doc.

Two conventions:

- **Pin a literal** id when the DAG always wants the same model — but surface
  it as a factory option so tests and environments can override it (see *DAG
  factory with injected seams*), rather than hardcoding it at module scope.
- **`<MODEL>` placeholder** — the `fugue new` scaffold writes the current id
  into generated `dag.ts`; when copying an example by hand, treat a literal
  id as a value to confirm, not gospel.

### Emitting confidence from a node

`Confidence` is a semantic bucket with provenance (`{high|medium|low|unknown}`
+ source) — never a raw number. Factories default to `confidence: { mode:
"none" }`; to emit, override the `NodeDef` field by spreading the factory
result (the same pattern as `humanReview`). Have the LLM pick a **bucket** in
its output schema and extract it:

```ts
import { confidence } from "@fuguejs/framework";
import type { LlmNodeDef } from "@fuguejs/framework";

const node = createLlmNode<In, Out>({ /* …, output schema includes
  confidence: z.enum(["high", "medium", "low"]) — a bucket, never a number */ });

// Annotate the widened type explicitly — under `composite: true` the inferred
// spread type trips TS4023 (unexportable NodeId brand) without it.
export const withConfidence: LlmNodeDef<In, Out> = {
  ...node,
  confidence: {
    mode: "value",
    extract: (output: Out) => confidence(output.confidence, "self-reported-bucket"),
  },
};
```

Downstream predicates can then gate on it via `minConfidence` (see "Predicate
shape").

---

## Capabilities

A capability is a typed client the runtime injects into a node's `ctx`. A node
names what it needs with `requires`; at run start — **before any node runs** —
the runtime validates the wired context satisfies every declared capability,
failing fast with `Err({ kind: "missing-capability", missing: [...] })` if not.
Each declared name is also narrowed to non-null in `ctx`, so `requires: ["http"]
as const` lets you write `ctx.http.get(...)` with no null check.

Only **`createFetchNode`** takes an author-set `requires` (fetch nodes do the
I/O). LLM nodes declare their own; transforms and guardrails are pure and
require nothing.

### Built-in capabilities (ship with the framework)

Run `fugue capabilities` for the authoritative, machine-readable list. As of now:

| Name | Client type | Notes |
|---|---|---|
| `llm` | `LlmClient` | Auto-declared by `createLlmNode` / `createLlmWithToolsNode`. |
| `prompts` | `PromptAccess` | Auto-declared by `createLlmNode`. |
| `judgeLlm` | `LlmClient` | Used by `createEvalJudgeNode`; separate from `llm`. |
| `cache` | `ContextCacheAdapter` | Result/context cache. |
| `http` | `HttpCapability` | Schema-validated JSON HTTP. Declare `requires: ["http"]` on a fetch node. |
| `clock` | `ClockCapability` | Injectable wall clock — `ctx.clock.now(): Date`. Declare `requires: ["clock"]` instead of calling `new Date()`/`Date.now()` directly, so a time-dependent node is deterministic in tests (`fixedClock(at)`) without monkey-patching globals. Only fetch/source nodes may require it; pure transforms stay clock-free. |

### Custom capabilities (adapter-provided)

Anything beyond HTTP — files, databases, queues — is a custom capability added
by an adapter package that augments `CapabilityRegistry` (TypeScript module
augmentation) and ships a `CapabilityHandle` the host wires at boot. The DAG
never names the provider; only the capability:

```ts
import { localPathRef } from "@fuguejs/document-source"; // brings the `documents` capability into scope

createFetchNode({
  id: "fetch-report",
  inputSchema: z.object({ period: z.string() }),
  outputSchema: ReportSchema,
  requires: ["documents"] as const,   // ctx.documents is now typed non-null
  fetch: async (input, ctx) => {
    const bytes = await ctx.documents.getContent(localPathRef(`${input.period}.xlsx`));
    if (!bytes.ok) return bytes;       // capabilities return Result — never throw
    return parseWorkbook(bytes.value, RowSchema);
  },
})
```

- Reading files (Excel/CSV from disk, SharePoint, OneDrive): [**`llm-document-source.md`**](../../document-source/docs/llm-document-source.md).
- Writing your own adapter (`db`, S3, …): [**`adapter-authoring.md`**](./adapter-authoring.md).
- `fugue describe <dag>` reports the capabilities a specific DAG requires; the
  set actually *available* is a deployment choice (which handles the host wired).

---

## Side effects, idempotency & freshness

Every node carries a `sideEffects: SideEffectProfile` declaring how it touches
the outside world. The factories set a sensible default, so you only specify it
when a node **writes** or makes an **external call that has an effect**.

| Factory | Default profile | How to override |
|---|---|---|
| `createTransformNode`, `createGuardrailNode` | `{ kind: "none" }` | — (pure, cannot carry extractors) |
| `createFetchNode` | `{ kind: "reads", resource: id }` | pass a `sideEffects` field |
| `createLlmNode`, `createLlmWithToolsNode` | `{ kind: "external-call", resource: "llm:<model>" }` | — (a repeated model call changes nothing) |

The four kinds, and what each may carry:

- **`none`** — pure compute. No resource, no extractors.
- **`reads`** — fetches external state. May carry `extractWitness`.
- **`writes`** — mutates a resource you own. **Must** carry `idempotencyKey` or `safeToRepeat`; may carry freshness witnesses.
- **`external-call`** — calls someone else's API with an effect (a pure lookup is `reads`). **Must** carry `idempotencyKey` or `safeToRepeat`, except on LLM nodes.

`SideEffectKind`, `SideEffectProfile`, `Witness`, `WitnessValue`,
`ResourceName`, plus the `witness`, `witnessValue`, and `resourceName` smart
constructors, all import from `@fuguejs/framework`.

### Effects that may run twice: `idempotencyKey` or `safeToRepeat`

A node can run again after its effect already happened: a retry after a timeout,
or a resume after a crash. Every `writes` and `external-call` node therefore
declares exactly one of:

| Declare | When | The node must |
|---|---|---|
| `idempotencyKey: (input) => string` | a repeat does harm: a charge, an email, a row insert | pass `ctx.idempotencyKey` to the system that deduplicates |
| `safeToRepeat: "<why>"` | a repeat changes nothing: an upsert, a `PUT` of the whole record | nothing |

With neither or both, it does not compile and `defineDag` throws.

```ts
import { createFetchNode, resourceName } from "@fuguejs/framework";

createFetchNode({
  id: "charge-customer",
  inputSchema: ChargeSchema,
  outputSchema: ReceiptSchema,
  requires: ["http"] as const,
  sideEffects: {
    kind: "external-call",
    resource: resourceName("payments:charges"),
    idempotencyKey: (input) => `charge:${input.invoiceId}`, // names the command
  },
  fetch: async (input, ctx) =>
    ctx.http.post("https://payments.example.com/charges", { amount: input.amount }, {
      schema: ReceiptSchema,
      headers: { "Idempotency-Key": ctx.idempotencyKey }, // the scoped key
    }),
})

// Harmless to repeat: say why.
sideEffects: {
  kind: "writes",
  resource: resourceName("postgres:orders"),
  safeToRepeat: "upsert by order id",
}
```

- **The framework does not deduplicate.** It gives the node the same key every
  time; the receiving system must honour it: an `Idempotency-Key` header,
  `INSERT … ON CONFLICT DO NOTHING` on a key column. Declaring a key and not
  sending it protects nothing.
- **Pass `ctx.idempotencyKey`, not your own string.** It is a 64-character digest
  of your string with the tenant, the DAG id, the node id and, inside a map, the
  map node and item index. `ctx.idempotencyKey` exists only on a node that
  declares a key.
- **Test it.** [`crashMatrix`](#testing-that-a-dag-survives-a-crash) finds a key
  that changes or is never read and, through your `check` on the fakes, one that
  is not sent and a wrong `safeToRepeat`.
- **Name the command, not the attempt.** Return the same string for the same
  input: no clock, no random value. A second *run* with the same input also gets
  the same key, so asking twice charges once. If each run should act, put
  something that names the request in the node's input and in the key.
- **Inside a map the item's position counts.** Two items with the same input get
  different keys, so both take effect. An item that moves to another position in
  a later run, or after a reroute, gets a new key.
- A key function that throws, or returns anything but a non-empty string, fails
  the node before it runs. The key is also the `ai.node.idempotency_key` span
  attribute.
- A hand-written `NodeDef` that declares a key says so in its type:
  `NodeDef<In, Out, FrameworkError, readonly [], KeyedSideEffects<In, Out>>`.
  In a node written inline in `defineDag` the key may be `undefined` and the
  capabilities `null`; prefer a factory.
- Changing the DAG id, the node id or the key function changes the key. Let runs
  in flight finish first.

### Tools with an effect

A tool loop is one node. When that node is retried, everything its tools did is
done again: after an answer that does not fit the schema, a rate limit in a late
turn, or a crash. Prefer to let the model answer with *what* to do, and do it in
a node after it. When a tool must act itself, it declares the same as a node:

```ts
import { resourceName, tool } from "@fuguejs/framework";

const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full.",
  inputSchema: z.object({ orderId: z.string(), note: z.string() }),
  outputSchema: z.object({ refundId: z.string() }),
  sideEffects: {
    kind: "external-call",
    resource: resourceName("psp:refunds"),
    idempotencyKey: ({ orderId }) => orderId,
  },
  run: async ({ orderId, note }, ctx) => psp.refund(orderId, note, { idempotencyKey: ctx.idempotencyKey }),
});
```

- **Leave free text out of the key.** The model chooses the input, and can word
  `note` differently on a retry. A key made from it would refund twice.
- The key is scoped like a node's, and also to the tool's name. Renaming a tool
  changes its keys, so let runs in flight finish first.
- With a key that is empty, or a key function that throws, the tool does not run
  and the model is told why.
- A node with such a tool does not use the Response Cache, since a cached answer
  would say that the refund was made. `computeCacheKey` is refused there.

### Freshness witnesses — optimistic concurrency for read-then-write

Trigger: two runs can **read the same resource, then write it** — the classic
lost-update race (e.g. two agents updating the same record). A `reads` node
emits a **witness** (a version token); the `writes` node declares which witness
it is *conditioned on* and the new witness its write produced. If an intervening
write superseded the conditioned-on witness, the framework emits a
`FreshnessViolationEvent` the operator sees and the node can route on.
Fail-closed: an extractor that throws aborts the wave rather than writing blind.

```ts
import { witness, witnessValue, resourceName } from "@fuguejs/framework";

// reads → emit the version it saw. Resource-free: the framework stamps
// `resource` from the profile, so the witness can't name a different resource.
sideEffects: {
  kind: "reads",
  resource: resourceName("postgres:customers:123"),
  extractWitness: (out) => witnessValue("version", String(out.xmin)),
}

// writes → declare what it's conditioned on + the new version it produced
sideEffects: {
  kind: "writes",
  resource: resourceName("postgres:customers:123"),
  safeToRepeat: "updates only the version it read",
  // conditionedOn returns a FULL witness — a write may condition on a different
  // resource it read upstream, so you name that resource explicitly.
  extractConditionedOn: (input) => witness("version", resourceName("postgres:customers:123"), String(input.customerVersion)),
  // newWitness is this node's own resource → resource-free, framework-stamped.
  extractNewWitness:    (out)   => witnessValue("version", String(out.newXmin)),
}
```

Rules:

- `extractWitness` (reads) and `extractNewWitness` (writes) return a resource-free `witnessValue(kind, value)` — they always witness the node's *own* resource, which the framework stamps. A profile↔witness resource mismatch is therefore unrepresentable, not a thing you can get wrong.
- `extractConditionedOn` (writes) returns a full `witness(kind, resourceName(...), value)` — its resource is a genuine free variable (you may condition on a resource read upstream), so you name it explicitly with a branded `resourceName(...)`.
- A `writes` node declares **both** `extractConditionedOn` and `extractNewWitness`, or **neither** — one without the other fails `fugue lint` at load time.
- Witness `kind` is one of `version | etag | timestamp | lsn | idempotency-key | custom`.

Note: freshness witnesses are **independent** of `idempotencyKey` / `safeToRepeat`:
a write always declares one of those two, and may add witnesses. They solve different problems (dedupe one
logical operation vs. detect a concurrent overwrite), and neither allocates work
across callers; that's an application-level concern (e.g. a claims table).

Deep dive + rationale: the freshness-witness ADR (ADR-0025) and `features.md` §9
in the `fugue` monorepo — the contract above is the shipped summary.

---

## DAG constructors

Six constructors, in order of preference. Each delegates to the same
module-load validator and produces the same branded `DagDef`. Every single-entry
helper (`defineLinearDag`, `defineFanOut`, `defineDiamond`, `defineRouter`) wires
the request to its entry node automatically with a `DAG_INPUT` edge — you don't
add it. `defineSources` adds a `DAG_INPUT` edge to a join/assemble node only when
that node's fan-in schema declares a `"$input"` key.

| Constructor | Use when |
|---|---|
| `defineLinearDag` | Sequential pipeline A→B→C. Edges inferred from array order. |
| `defineSources` | **N parallel source roots → keyed fan-in join → optional assemble.** The most common real shape; the entry roots are source nodes. |
| `defineFanOut` | One source, N parallel branches, optional join. |
| `defineDiamond` | One source, N parallel branches, **required** join. |
| `defineRouter` | Classifier with predicate-driven cases plus a **required** default, or exhaustive `z.enum` cases with no default. |
| `defineDag` | Anything else — fallback when no shape helper fits. |

Examples for each are in "Common Patterns" below.

### `defineDag` — the manual fallback

```ts
defineDag({
  id: string,                    // must match [A-Za-z0-9_-]{1,128}
  nodes: {                       // record keyed by node id
    [nodeId]: DagNodeDef,        // ordinary NodeDef or MapNodeDef; key MUST match node.id
  },
  edges: [                       // array of edge objects
    { from: DAG_INPUT, to: "nodeA" },                         // request → entry node
    { from: "nodeA", to: "nodeB" },                           // unconditional
    { from: "nodeA", to: "nodeC", when: predicate },          // conditional
    { from: "nodeA", to: "nodeD", kind: "default" },          // else/fallback
  ],
  outputNodeId?: string,         // which node's output is the DAG result
  evalJudges?: EvalJudgeNodeDef[],
  defaultRetryLimit?: number,    // 0 = no retry (default)
  retryLimits?: { [nodeId]: number },
})
```

### Edge rules

- `from`/`to` must reference keys in `nodes` — TypeScript catches typos at edit time
- Wire the request in with `{ from: DAG_INPUT, to: "<entry>" }` — every non-source
  node that needs the DAG input gets it over an explicit `DAG_INPUT` edge.
  `DAG_INPUT` is never a `to`, and a `DAG_INPUT` edge is always unconditional.
- Simple DAGs only need `{ from, to }` (unconditional)
- Conditional edges need a `when: Predicate<T>` object
- If any conditional edges leave a node, a `kind: "default"` edge is required (else-totality), unless the node is an exhaustive router whose cases cover its classifier `z.enum` values
- `outputNodeId` must be reachable via *unconditional or default* edges only —
  a conditional-only branch is never a valid explicit output (use a join node
  downstream of all branches instead, or omit `outputNodeId` for
  last-active-node fallback)

### Predicate shape (for conditional edges)

```ts
{
  label: string,                           // human-readable, for observability
  version: number,                         // bump when logic changes
  check: (value: T, confidence) => boolean,
  minConfidence?: ConfidenceBucket,        // optional short-circuit
}
```

---

## DagRegistration (for host deployment)

```ts
const registration: DagRegistration = {
  dag: DagDef,                             // from defineDag()
  inputSchema: z.ZodType<unknown>,         // validates HTTP request body

  // Everything below is optional:
  route?: string,                          // default: `/dags/${dag.id}/run`
  config?: {
    timeoutMs?: number,                    // default: 30_000 (clamped to host MAX_DAG_TIMEOUT_MS)
    maxConcurrent?: number,                // default: 10 (enforced per-DAG)
    cacheTtlMs?: number,                   // default: host DEFAULT_CACHE_TTL_MS
    checkpointTtlMs?: number,              // default: host DEFAULT_CHECKPOINT_TTL_MS
    circuitBreaker?: {                     // optional per-DAG override
      failureThreshold?: number,           //   default: host CIRCUIT_BREAKER_THRESHOLD
      resetTimeoutMs?: number,             //   default: 30_000 (half-open cooldown)
    },
  },
  meta?: {
    description?: string,
    version?: string,                      // semver
  },
};

export default registration;
```

### Configuration & environment

Two kinds of configuration, two homes:

- **Required env vars → `fugue.yaml` `env:`.** List the names a DAG cannot run
  without (API keys, connection strings). The host checks them at load time and
  **refuses to register the DAG** if any are unset — fail-closed, before a
  single request. Read them inside the node (`ctx`/process env) knowing the host
  already guaranteed their presence.
- **Optional, defaulted config → a factory option.** A value with a safe default
  (a model id, a brand string, a feature flag) may be read once at module scope
  from `process.env` — but **surface it as a `create…Dag(opts)` option** so tests
  and alternate environments can override it without mutating `process.env`:

  ```ts
  export const OPENER_MODEL = process.env.OPENER_MODEL ?? "claude-sonnet-5-6";
  export const createOpenerDag = (opts: { model?: string } = {}) =>
    defineDag({ /* … uses opts.model ?? OPENER_MODEL … */ });
  ```

  A bare module-scope `process.env` read with no factory seam is the smell: it
  can't be overridden in a test and isn't declared anywhere a deployer can see.

---

## Common Patterns

> **Prefer shape helpers over manual `defineDag` whenever a pattern matches.**
> The helpers enforce the shape at the type level (e.g. `defineRouter` makes
> the `default` branch *required*, or in exhaustive mode makes one case per
> enum value required and a `default` impossible), and
> they delegate to `defineDag`'s validator so all checks still run.
>
> Use raw `defineDag` only when no helper matches your topology.

### Linear pipeline (A → B → C) — `defineLinearDag`

```ts
import { defineLinearDag } from "@fuguejs/framework";

const dag = defineLinearDag({
  id: "pipeline",
  nodes: [nodeA, nodeB, nodeC],
  // Edges inferred: A→B→C. outputNodeId: nodeC.
  // The request is wired to nodeA automatically via a DAG_INPUT edge.
});
```

### Multi-source join (N roots → fan-in → assemble) — `defineSources`

The most common real-world shape: several independent **source nodes** fetched
in parallel, a `join` that fans them in (an object keyed by source id), and an
optional `assemble` stage. The request reaches `join`/`assemble` *only* when that
node declares a `"$input"` key in its fan-in schema — then `defineSources` adds
the `DAG_INPUT` edge for you. No pass-through "read-request" node, no
`inputSchema: z.unknown()` roots.

```ts
import { defineSources, createSourceNode, createTransformNode, ok } from "@fuguejs/framework";

// Parallel roots are SOURCE nodes — no inputSchema; fetch is (ctx) => …
const fetchWeights = createSourceNode({ id: "fetch-weights", outputSchema: WeightsSchema,
  requires: ["documents"] as const, fetch: async (ctx) => readWeights(ctx.documents) });
const fetchBranches = createSourceNode({ id: "fetch-branches", outputSchema: BranchesSchema,
  requires: ["documents"] as const, fetch: async (ctx) => readBranches(ctx.documents) });

// join: fan-in keyed EXACTLY by the source node ids (fugue lint checks this).
const ScoreFanIn = z.object({ "fetch-weights": WeightsSchema, "fetch-branches": BranchesSchema });
const score = createTransformNode({ id: "score", inputSchema: ScoreFanIn, outputSchema: ScoredSchema,
  transform: (i) => ok(scoreLeads(i["fetch-weights"], i["fetch-branches"])) });

// assemble: declares "$input" → defineSources wires { from: DAG_INPUT, to: "assemble" }.
const AssembleFanIn = z.object({ score: ScoredSchema, $input: RequestSchema });
const assemble = createTransformNode({ id: "assemble", inputSchema: AssembleFanIn, outputSchema: ScoredSchema,
  transform: (i) => ok(applyRequest(i.score, i.$input)) });

const dag = defineSources({
  id: "lead-scoring",
  sources: [fetchWeights, fetchBranches],   // run concurrently in wave 0
  join: score,                              // fan-in keyed by source ids
  assemble,                                 // optional second stage = output node
});
```

### Fan-out (parallel siblings) — `defineFanOut`

```ts
import { defineFanOut } from "@fuguejs/framework";

// One source → N parallel branches → optional join
const dag = defineFanOut({
  id: "enrich-customer",
  source: triggerNode,
  branches: [fetchCrm, fetchBilling, fetchSupport],
  join: mergeNode,   // optional — omit to leave branches unjoined
});
// With join: edges source→{crm,billing,support}, then {crm,billing,support}→merge.
//            outputNodeId: merge. merge receives a fan-in object keyed by
//            each branch's id (see "Input Wiring Rules" below).
// Without join: outputNodeId is the last branch in the array.
```

### Diamond (fan-out + fan-in) — `defineDiamond`

```ts
import { defineDiamond } from "@fuguejs/framework";

const dag = defineDiamond({
  id: "diamond",
  source: sourceNode,
  branches: [branchA, branchB],
  join: joinNode,           // required (vs optional in defineFanOut)
});
// outputNodeId: joinNode. join receives { "branch-a": ..., "branch-b": ... }.
```

### Conditional routing — `defineRouter`

```ts
import { defineRouter } from "@fuguejs/framework";

const dag = defineRouter({
  id: "intent-router",
  classifier: classifyIntent,
  cases: {
    "simple-category": {
      when: (out) => (out as { category: string }).category === "simple",
      to: simpleHandler,
    },
    "complex-category": {
      // Advanced form: provide a full Predicate when you need explicit
      // version, label, or `minConfidence` control.
      whenPredicate: {
        label: "complex-route",
        version: 2,
        check: (out) => (out as { category: string }).category === "complex",
        minConfidence: "medium",
      },
      to: complexHandler,
    },
  },
  default: fallbackHandler,   // REQUIRED — eliminates else-totality errors
  // outputNodeId is optional. If set, it must be the default branch or a
  // descendant — conditional-only branches are unreachable via the
  // unconditional/default edge graph used for output reachability.
});
```

When the classifier's output is a `z.enum`, exhaustive mode maps every value
straight to a target. Every enum value is required in `cases` at the type level
and at validation; an extra or missing case, a `default`, a predicate on a case,
or a non-enum classifier is refused.

```ts
const dag = defineRouter({
  id: "triage-router",
  classifier: classifyTriage,   // outputSchema: z.enum(["billing", "support"])
  exhaustive: true,
  cases: {
    billing: { to: billingHandler },
    support: { to: supportHandler },
  },
});
// 3 nodes, 3 edges: $input→classifier plus one conditional edge per enum value;
// no default edge is emitted.
```

### Conditional routing — manual `defineDag` form

When `defineRouter` is too restrictive (e.g. routes that fan out to multiple
targets, or non-classifier-shaped topologies), drop down to `defineDag`:

```ts
const dag = defineDag({
  id: "router-manual",
  nodes: {
    "classify": classifier,
    "handle-simple": simpleHandler,
    "handle-complex": complexHandler,
  },
  edges: [
    { from: DAG_INPUT, to: "classify" },
    {
      from: "classify",
      to: "handle-simple",
      when: {
        label: "simple-category",
        version: 1,
        check: (output) => output.category === "simple",
      },
    },
    { from: "classify", to: "handle-complex", kind: "default" },
  ],
  outputNodeId: "handle-complex",  // or omit for last-active-node
});
```

### With guardrail

```ts
const dag = defineDag({
  id: "guarded",
  nodes: {
    "fetch": fetchNode,
    "synthesize": llmNode,
    "check-facts": guardrailNode,   // validates synthesize output
    "assemble": assembleNode,
  },
  edges: [
    { from: DAG_INPUT, to: "fetch" },
    { from: "fetch", to: "synthesize" },
    { from: "synthesize", to: "check-facts" },
    { from: "fetch", to: "check-facts" },          // guardrail gets source data too
    { from: "check-facts", to: "assemble" },
    { from: "synthesize", to: "assemble" },         // assemble gets both
  ],
  outputNodeId: "assemble",
});
```

### With retries and human review

A **human-review gate** (ADR-0060) pauses a run until a human decides
(approve / reject / approve-with-edit / reroute). Use the first-class helpers:
`createHumanReviewNode` for a typed passthrough gate, or
`withHumanReview(node, { prompt })` to gate a node that *also* does work (e.g. an
LLM draft you want approved before it ships). Setting the gate routes the run to
the durable state machine; the host wires the resume machinery
(`RunOptions.onHumanReview`) — the DAG only declares the gate. See
[`examples/10-human-review.ts`](./examples/10-human-review.ts), or scaffold one
with `fugue new <team>/<name> --shape linear --review`.

```ts
import {
  createHumanReviewNode,
  createTransformNode,
  DAG_INPUT,
  defineDag,
  ok,
} from "@fuguejs/framework";

const dag = defineDag({
  id: "durable",
  nodes: {
    "fetch": fetchNode,
    "process": createTransformNode({
      id: "process",
      inputSchema: FetchOutputSchema,
      outputSchema: ProcessedSchema,
      transform: (input) => ok(processData(input)),
    }),
    // Typed passthrough gate: the run pauses here; the reviewer sees `process`'s
    // output (and may edit it via approve-with-edit).
    "review": createHumanReviewNode({
      id: "review",
      schema: ProcessedSchema,
      prompt: "Please review the processed data",
    }),
  },
  edges: [
    { from: DAG_INPUT, to: "fetch" },
    { from: "fetch", to: "process" },
    { from: "process", to: "review" },
  ],
  outputNodeId: "review",
  defaultRetryLimit: 3,
  retryLimits: { "fetch": 5 },   // fetch gets more retries
});
```

To gate a node that performs work — rather than inserting a separate passthrough —
wrap it with `withHumanReview`, which preserves the node's input/output types:

```ts
"process": withHumanReview(
  createTransformNode({ id: "process", inputSchema, outputSchema, transform }),
  { prompt: "Approve the processed data before continuing" },
),
```

#### The text the reviewer reads

By default a review shows the gated node's output as JSON. To let the reviewer read
something made for people, give the gate a pure `show` from its output to text:

```ts
"draft": withHumanReview(draftNode, {
  prompt: "Send this reply?",
  show: (output) => `To: ${output.to}\nSubject: ${output.subject}\n\n${output.body}`,
}),
```

`show` runs once, when the gate parks, and the host stores that text with the review's
opening (ADR-0148). Every transport, the review page and `GET /runs/:runId/review` show
the same words, even after a deploy changes `show`; a reroute opens a new review and
makes new text. The whole output stays reachable beside the text, so `show` is a reading
of the output, never a replacement for it: an `approve-with-edit` still edits the output.
A `show` that throws or returns a non-string falls back to JSON and never fails the park.
Text over 4,000 characters (`HUMAN_REVIEW_TEXT_LIMIT`) is cut for the card with a note
saying how much is missing and where to read the rest and the whole output; the full
text and output remain on the review route and page. Write the text as prose, not as
markup: cards escape Markdown links and mentions, Telegram sends plain text, and the
page sets it as text.

#### A deadline for the review

A review is open for as long as the host allows, seven days by default. When the
answer is worth less time than that, give the gate its own deadline:

```ts
"review": createHumanReviewNode({
  id: "review",
  schema: OfferSchema,
  prompt: "Send this offer?",
  decideWithinMs: 4 * 60 * 60 * 1000,   // four hours, from when the run starts to wait
}),
```

When nobody decides in time, the run fails with `review-expired` and nothing after
the review runs (ADR-0137, ADR-0144). It is a whole number of milliseconds, at least
1000; anything else throws when the DAG is defined. The host ends the run at its next
sweep, up to 30 seconds late by default, and a decision made before that still counts.
So it is a deadline for people, not a guard for a later step.

It can only shorten the wait. The host's `HITL_RUN_TTL_SEC` still applies when it is
shorter, and the host then logs a warning. `runResumableDagJob` on its own does not
enforce the deadline; the host does.

Per-node `NodeDef` fields that have *no* factory option (e.g. `retry`) are still
applied by spreading the factory result: `{ ...node, retry: { /* … */ } }`.

### DAG factory with injected seams (testability)

A module-scope `const dag = defineDag(...)` is untestable the moment a node
depends on a non-deterministic seam — a model id, a brand, anything a test needs
to pin. The fix is a **factory** that takes the seams as options and threads them
into the nodes; production calls it with no args, tests pass fakes.

```ts
export const createOpenerDag = (opts: { model?: string; brand?: string } = {}) =>
  defineSources({
    id: "lead-opener",
    sources: [fetchWeights, fetchBranches],
    join: scoreLead,
    assemble: createDraftOpener(opts.model ?? DEFAULT_MODEL, opts.brand ?? DEFAULT_BRAND),
  });

// prod:  createOpenerDag()
// test:  createOpenerDag({ model: "fake-model" })  // wired to a FakeLlmClient
```

The **clock** is no longer a factory seam: a node that needs the time declares
`requires: ["clock"]` and reads `ctx.clock.now()`; tests inject `fixedClock(at)`
via `makeNodeContext`, so the run is deterministic without a `now` option. Use a
factory for the seams that remain capability-shaped (model, brand). Module-scope
`defineDag` is fine for a DAG with no seams.

### Sharing nodes across DAGs

When several DAGs read the same sources, define the shared **source nodes**, row
schemas, and the fan-in schema fragment ONCE in a shared module (e.g. lib/) and
import them — don't duplicate per `dag.ts`. Source nodes (no `inputSchema`) are
inherently reusable because they carry no per-DAG request shape. Export the
fan-in fragment next to the nodes so each DAG's join schema spreads it:

```ts
// lib/sources.ts
export const fetchWeights = createSourceNode({ id: "fetch-weights", /* … */ });
export const fetchBranches = createSourceNode({ id: "fetch-branches", /* … */ });
export const SourceFanInSchemas = {
  "fetch-weights": WeightsSchema,
  "fetch-branches": BranchesSchema,
} as const;

// dags/leads/lead-scoring/dag.ts
const ScoreFanIn = z.object(SourceFanInSchemas);   // keys = the shared source ids
```

---

## Input Wiring Rules

No node receives the DAG input implicitly. The request enters the graph only over
edges from the reserved virtual source `DAG_INPUT` (spelled `"$input"`); it is
seeded at run start and then behaves like any other source. How a node receives
its input depends on its incoming edges:

| Incoming edges | Node receives as input |
|---|---|
| 0 edges | **Nothing** — the node must be a *source* (`createSourceNode`); `fetch` takes only `ctx`. A non-source root is a `root-expects-input` error. |
| 1 edge | The upstream node's output directly. A single `{ from: DAG_INPUT, to: n }` edge delivers the validated request to `n` as its bare input. |
| 2+ edges | Object keyed by source node id: `{ "node-a": outputA, "node-b": outputB }`. `DAG_INPUT` participates as the `"$input"` key: a fan-in that also wants the request declares `$input` in its `z.object({...})` schema. |

`DAG_INPUT` is a source like any other: a bare value on a single edge, the
`"$input"` slot in a fan-in. It is never an edge *target*, and a `DAG_INPUT` edge
is always unconditional (no `when`, no `kind: "default"`). Design your node's
`inputSchema` accordingly — and remember `fugue lint` checks that a fan-in's
object keys equal its incoming source ids (including `"$input"`), and that each
edge's output schema fits the input schema it arrives at.

---

## Prompt Templates

Place `.txt` files alongside `dag.ts` in a prompts/ directory:

```
prompts/user-summary.txt
```

Template syntax: `{{placeholder}}` — replaced by keys from `buildInput()`.

```
User: {{userName}} ({{userEmail}})

Generate a summary with key points.
```

Loaded by the host at discovery time. Accessed via `promptName` in `createLlmNode`.

### Changing a DAG while runs are parked

A checkpoint stores what it assumes about each node, and a resume compares that
with the deployed DAG (ADR-0116):

| Changed | A parked run |
|---|---|
| Nodes, edges, output node, a predicate's `label`, `version` or `minConfidence` | is refused |
| `inputSchema` or `outputSchema` | is refused, unless the run is [past them](#schemas-a-run-is-past) |
| Node kind, confidence mode, side-effect kind, read or written resource | is refused |
| `humanReview` added or removed | is refused |
| A map's `widthFrom` or `childOutputSchema`, or any of the above in its child | is refused |
| Model, prompt, thinking budget, tools, tool choice, iteration limit | continues, and records the change |
| The reviewer's prompt, an external call's resource, a map's `maxWidth` | continues, and records the change |
| `retry`, `childConcurrency`, provider `cache`, judges, a review's `decideWithinMs` or `show` | continues; a waiting review keeps its deadline and the text made when it parked |
| The code of `run`, `buildInput`, `buildUser`, `reduce`, a refinement or a transform; the value of a schema's `.default()` or `.catch()`; the class of a `z.instanceof` | continues, **undetected** |

A pure enum widening (at the top level or nested inside an object or array) is recorded with `widening: "enum"` instead of refused once both the stored manifest and the live schema carry `widenable` trees: the run continues and stored outputs are not marked outdated (ADR-0149). Narrowing, a new field or any structural change still refuses, and a manifest before the `widenable` trees proves nothing.

A refusal is `checkpoint-version-mismatch`, whose `changes` name each node and
field. A recorded change is kept in the checkpoint and emitted as a
`behaviour-changed` observer event; the framework log names the fields once per
resume. Rewording a schema's `.describe()` never
refuses a run. A changed reviewer prompt is shown at gates the run has not
reached; a gate already waiting keeps the question it asked and the review text stored
with its opening. To ship a refused change, let the parked runs finish or start
them again. [`fugue diff`](#fugue-diff) says which of these happens before you deploy.

#### Schemas a run is past

A run that waits at a review has often finished with the step you changed. It
then continues and records the change (ADR-0143):

- a changed `inputSchema`, once the node ran;
- a changed `outputSchema`, once every node that reads the output ran too. The
  output node, and a node that nothing reads, never count: they are the result.

Only whole waves count. A node with a waiting review has run, but the nodes that
read it have not, so its own output still refuses. A map's `widthFrom`,
`childOutputSchema` and child refuse as before. A pure enum widening in an
input or output schema (at the top level or nested) also continues, with
`widening: "enum"` recorded, and does not mark a stored output outdated: an old
literal is still valid in the wider enum (ADR-0149).

A reviewer can still **reroute** the run. A reroute keeps the outputs from before
the wave it goes to. When a node or a predicate would then read one from before
the change, the run fails for good, and the message names the node that returned
it. A reroute far enough back is fine, because that node runs again. A node that
runs again checks its input as always, so after a changed `inputSchema` the run's
stored request may no longer fit. An eval judge gets every output of the run as it
was stored, old ones included.

### Prompt versioning

Three layers, two automatic and one opt-in:

1. **Cache safety (automatic).** Every LLM cache key gets the call's behaviour
   appended, even with a custom `computeCacheKey`: model, prompt, thinking
   budget and output schema (descriptions included), and for
   `createLlmWithToolsNode` the tools, tool choice and iteration limit.
   Changing any of them misses the old cache. An edit the table above calls
   undetected, such as the body of a refinement or the value of a `.default()`,
   does not. The prompt is the system prompt,
   plus the un-interpolated user template for `createLlmNode`. The code of
   `buildInput` and `buildUser` is not covered. An edit to `buildInput` keeps
   returning cached answers until they expire, under the default key too, which
   hashes the raw input. An edit to `buildUser` misses under the default key,
   which hashes the message; a custom `computeCacheKey` must change with it.
2. **Trace attribution (automatic).** LLM spans carry `ai.prompt_hash`, so a
   trace identifies exactly which prompt version produced an output.
3. **Explicit versions (opt-in).** Add prompts/registry.json next to the
   prompt files:

   ```json
   { "user-summary": { "version": "1.0.0", "hash": "<sha256/16>" } }
   ```

   When this file exists, the host validates every prompt's hash against it
   at load time and REFUSES to register the DAG on any drift (hash mismatch,
   unregistered prompt, registered-but-missing file) — "prompt edited without
   version bump" becomes a deploy failure, not a silent change. Without the
   file, prompts are versioned implicitly by git only.

Authoring workflow — never hand-edit hashes:

```bash
# after editing any prompts/*.txt (new prompt → 1.0.0, edited → patch bump):
bunx fugue prompts sync  dags/<team>/<name>
# CI / pre-merge (exit 1 on drift):
bunx fugue prompts check dags/<team>/<name>
```

---

## Result Type

All node functions return `Result<T, FrameworkError>` — `ok(value)` on success,
`err(...)` on failure. Generated AuthoredDag scaffolds expose the same helpers
as `$fugue.ok`, `$fugue.err`, and `$fugue.frameworkError` inside editable body
regions; use those bindings without changing integrity-hashed imports.
**Build errors with the `frameworkError.*` factories** in ordinary modules,
not raw object literals: the factories brand the `nodeId`, fill required fields,
and keep call sites stable as the error types evolve. The kinds an author
typically constructs are `request-rejected`, `validation`, `transient`, and
`node-crash` — all carry the (branded) `nodeId`. There is **no** `permanent`
kind: a deterministic failure is `node-crash` with
`retriability: "non-retriable"`.

**`request-rejected` vs `validation`.** Whose fault is it?

- `frameworkError.requestRejected(nodeId, field, message)` — the **caller's
  request is wrong**. It passed the DAG's `inputSchema`, but your logic refuses
  it: a CVR that does not exist, a date range the data does not cover. `field`
  names the request field at fault and must not be blank (the factory throws on
  an empty or whitespace-only field); `message` **reaches the caller**, so write
  it for them and keep internal state out of it (no node names, upstream
  responses, internal ids). Non-retriable: the same request gets the same answer.
- `frameworkError.validation(nodeId, message, path?)` — a fault in the **DAG's
  own data flow**: bad upstream data, a bad config sheet, a value your own code
  should never have produced. A server-side fault; the framework raises it too
  (schema mismatch between nodes, for example).

```ts
import { ok, err, frameworkError } from "@fuguejs/framework";
import type { Result, FrameworkError } from "@fuguejs/framework";

// Success
return ok(value);

// The caller's request is wrong — names the field; the message reaches the caller
return err(frameworkError.requestRejected("score", "cvr", "CVR 123 not found"));

// Bad upstream data / config — a fault in the DAG's own data flow, optional path
return err(frameworkError.validation("score", "usage weight must be positive", "weights.usage"));

// Retriable failure — the runtime applies the node's retry budget
return err(frameworkError.transient("fetch-user", "API timeout"));

// Deterministic failure — fast-fails without consuming the retry budget
return err(frameworkError.nodeCrash("fetch-config", "config sheet is missing required rows", {
  retriability: "non-retriable",
}));
```

`frameworkError` also carries the structural factories the framework itself
emits (`missingCapability`, `retryExhausted`, `duplicateEdge`, …) — you rarely
construct those, but they're the same namespace.

<details><summary>Desugared form (what a factory produces)</summary>

A factory call is exactly a branded object literal — this is equivalent to the
`validation` line above, kept only to show the shape. Prefer the factory:

```ts
import { err, nodeId } from "@fuguejs/framework";
return err({ kind: "validation", nodeId: nodeId("score"), message: "usage weight must be positive", path: "weights.usage" });
```

</details>

### Operational Result APIs do not throw expected failures

Capabilities (`ctx.documents.getContent`, `ctx.http.get`, …), `parseWorkbook`
from `@fuguejs/xlsx`, and documented operational APIs that return `Result`
signal expected failure with `err(...)` — including a missing file or worksheet.
A defensive try/catch wrapped around one of those Result calls is a smell: it
hides the real control flow. Branch on `.ok` instead:

```ts
const parsed = await parseWorkbook(bytes, RowSchema, { sheet: "Data" });
if (!parsed.ok) return parsed;        // propagate — no try/catch
// … use parsed.value
```

Construction and caller-invariant gateways are intentionally different:
invalid `createMapNode` configuration throws at definition time, `defineDag`
raises `DagDefinitionError`, and malformed programmatic compose round budgets
throw before effects. Genuinely throwing third-party code at the edge of a
fetch node should be caught there and converted straight into an
`err(frameworkError.*)`.

---

## Checklist for a Valid DAG

- [ ] Every node key in `nodes` matches that node's `id`
- [ ] Every `edges[].to` and every non-`DAG_INPUT` `edges[].from` references a key in `nodes`
- [ ] No duplicate edges (same `from`+`to` pair)
- [ ] Output node is reachable via unconditional/default edges from roots
- [ ] If conditional edges leave a node, a `kind: "default"` edge exists (else-totality), unless the node is an exhaustive router whose cases cover its classifier `z.enum` values
- [ ] `inputSchema` of downstream nodes matches what upstream produces, including `null` and `undefined` (`fugue lint` checks it)
- [ ] Roots are **source nodes** (`createSourceNode`, no `inputSchema`); the request is consumed only via `DAG_INPUT` edges (a single `$input` edge for a bare consumer, the `"$input"` key for a fan-in)
- [ ] A fan-in node's `z.object` keys equal its incoming source ids (including `"$input"` when it has a `DAG_INPUT` edge)
- [ ] Errors are built with `frameworkError.*`, not raw `err({ kind, … })` literals
- [ ] No defensive try/catch around capabilities, `parseWorkbook`, or other documented operational `Result` APIs — branch on `.ok` (construction gateways may throw as documented above)
- [ ] A DAG with an effect, a map or a human gate has a `crashMatrix` test
- [ ] Required env vars are listed in `fugue.yaml` `env:`; optional defaulted config is a factory option, not a hidden `process.env` read
- [ ] `export default` a `DagRegistration` object

`defineDag()` validates node/edge identities, source roles, routing totality,
reachability, and that no edge carries only values its consumer refuses, at
module load, and throws `DagDefinitionError` immediately. Run `fugue lint` for
fan-in keys and for edges where some values are refused. Refinements, bounds and
transforms can only be judged by a parse, so cover those with execution tests.

---

## Testing that a DAG survives a crash

`crashMatrix` runs the DAG once, then kills it before and after each write to
durable storage, resumes it from what was saved, and reports what went wrong.
Use it for every DAG with a `writes` or `external-call` node, a map or a human
gate.

```ts
import { expect, it } from "bun:test";
import { ok, type HttpCapability } from "@fuguejs/framework";
import { crashMatrix, createFakeHttpCapability } from "@fuguejs/framework/testing";
import { dag } from "../dag.js";

it("charges once, whenever the worker dies", async () => {
  const { failures } = await crashMatrix(() => {
    const charges = new Set<unknown>(); // one per key, and one for every request without
    const http = {
      ...createFakeHttpCapability({}).client,
      post: async (_url, _body, opts) => {
        charges.add(opts.headers?.["Idempotency-Key"] ?? Symbol("no key"));
        return ok(opts.schema.parse({ receiptId: "r-1" }));
      },
    } satisfies HttpCapability;
    return {
      dag,
      input: { invoiceId: "inv-1", amount: 100 },
      capabilities: { http },
      check: () => expect(charges.size).toBe(1),
    };
  });
  expect(failures).toEqual([]);
});
```

| `kind` | Meaning | Usual cause |
|---|---|---|
| `run-failed` | the run fails without any crash | a missing fake or `onHumanReview` |
| `crash-missed` | a run ended before its crash | a fake or a DAG that differs from one call of the callback to the next |
| `call-unsettled` | a node call was still running a second after the crash, so it overlapped the resumed run | a slow fake |
| `resume-failed` | the resumed run fails | a map item's output has a `Date`, which the store returns as a string |
| `output-changed` | it returns something else | a fake or a node that answers differently each time |
| `key-changed` | a node ran again under another key, so its effect happened twice | a clock or random value in the key; in a map, a key made from a model's answer |
| `key-unused` | a node declares a key and never reads `ctx.idempotencyKey` | the key is not sent |
| `check-failed` | your `check` threw | a key that is read and not sent, or a wrong `safeToRepeat` |

`at` names the crash: `{ when: "before", write: 3, step: "event" }` died just
before the third write, which would have logged an event.

- **Build the fakes inside the callback.** It is called for every run, and a fake
  shared between runs carries effects over.
- **Let the fakes answer the same every time**, and deduplicate as the real system
  does. A fake that ignores the key hides a missing one.
- **Assert on the fakes in `check`.** Without it a key that is read and not sent,
  or a wrong `safeToRepeat`, goes unnoticed. Copying the context
  (`{ ...ctx }`) counts as reading the key.
- Pass `logger` to see what the runtime and the nodes log.
- With a human gate, pass `onHumanReview: () => ({ kind: "approve" })`. The
  reviewer is asked again if the process died before the answer was saved.
- Retry delays are skipped. The number of runs is twice the number of durable
  writes, so keep maps in the input small: two or three items show the same
  faults as a hundred.
- It tries one crash per run. It does not cover the queue or two workers on one run.

---

## Trying a changed prompt or model on recorded runs

`replayRun` runs a changed DAG on a run that completed before, and gives you the
old and the new output (ADR-0121). It asks a model again only where its settings,
its prompt or its input changed. Code runs. Reads, writes and every other external
call answer from the recording and are never made.

```ts
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "bun:test";
import { parseRunRecording, replayRun } from "@fuguejs/framework/testing";
import { dag } from "../dag.js";
import { llm, prompts } from "./live-model.js"; // your own client and prompts/

for (const file of readdirSync("recorded")) {
  it(`still names the customer: ${file}`, async () => {
    const run = parseRunRecording(readFileSync(`recorded/${file}`, "utf8"));
    if (!run.ok) throw new Error(`${file} ${run.error}`);
    const replay = await replayRun(run.value, { dag, capabilities: { llm, prompts } });
    expect(replay).toMatchObject({ kind: "completed", outdated: [] });
    if (replay.kind !== "completed") return;
    expect(replay.output).toMatchObject({ customer: (replay.recordedOutput as { customer: string }).customer });
  }, 60_000);
}
```

A recorded run is the `checkpoint.json` of the file runtime, or the value the host
keeps under `fugue:<tenant>:hitl:ckpt:<run>` until it expires. Only durable runs
have one. It holds everything the run did, so do not commit real customers' data.

| `kind` | Meaning |
|---|---|
| `completed` | `output`, `recordedOutput` and `sameOutput`. The DAG's own judges are asked too: `judges` is `passed`, `failed`, `not-evaluated` or `none`, and `judgeResults` has their reasons. |
| `unrecorded` | The replay needed an answer the recording does not have; `node` and `reason` say which. |
| `failed` | The run failed; `message` says why. |

Each result also has `nodes`, with who answered each node (`code`, `model` or
`recording`), and `outdated`: the nodes whose recorded answer was used although
their input is different now. For a last write that is expected. For a read it
means that the nodes after it worked with the answer to another question.

- **After changing `buildInput`, `buildUser` or another function of an LLM node,
  name the node in `rerun`.** That is code, and a change to it is not seen.
- **`rerun` runs a node for real**, with its reads, tools and effects. A tool loop
  whose model, prompt or input changed needs it, since its tool calls are not in
  the recording. Point its tools at something harmless.
- A map whose child only calls models is always run again. One whose child reads,
  writes or uses tools answers from the recording as a whole, and the replay stops
  if a step inside it changed. A change in the code of such a step is not seen.
- A hand-written node that declares a read or write is never run, also when it
  asks a model. One with an `external-call` and `llmBehaviour` is asked again like
  any model node, so do not let it call anything else.
- A checkpoint from before Fugue kept a behaviour manifest does not say what its
  nodes reached: a replay stops at the first read, write or other external call.
- Gates are approved; pass `onHumanReview` to decide otherwise.
- A model does not answer the same every time. Replay a few times before you
  trust a difference, and compare what matters instead of the whole text.
- Check that your test can fail: replay with a prompt that must do badly.

---

## Verifying with the `fugue` CLI

The `fugue` binary (`packages/framework/bin/fugue.ts`) validates and
introspects a DAG file without needing to start the host. Output is JSON on
stdout for machine consumption, except `fugue visualize --raw`, which emits
bare Mermaid text for piping into documentation.

> Run `bunx fugue …` from a directory whose package depends on
> `@fuguejs/framework` (bun links the bin per dependent). From an unrelated
> directory `bunx` falls through to the npm registry — and rewrites the
> lockfile while failing. Equivalent direct form:
> `bun node_modules/@fuguejs/framework/bin/fugue.ts lint <path>`.

### `fugue new <team>/<name> --shape <shape>`

Scaffolds a **compliant DAG directory** so you start from a lint-clean file
rather than a blank one. The generated `dag.ts` is a parameterized copy of the
golden example for the shape — current model id, `frameworkError.*`, correctly
keyed fan-in schemas, `$input` edges — so it passes `fugue lint` immediately;
you replace the placeholder schemas and node bodies. Exits `0` on success, `1`
on bad arguments or a non-empty target dir.

```bash
$ bunx fugue new leads/lead-opener --shape sources --llm
{
  "ok": true,
  "dir": "/abs/path/dags/leads/lead-opener",
  "shape": "sources",
  "team": "leads",
  "name": "lead-opener",
  "llm": true,
  "files": [
    "dags/leads/lead-opener/dag.ts",
    "dags/leads/lead-opener/fugue.yaml",
    "dags/leads/lead-opener/README.md",
    "dags/leads/lead-opener/prompts/lead-opener.txt",
    "dags/leads/lead-opener/prompts/registry.json"
  ],
  "nextSteps": ["...", "bun ...fugue.ts lint ...", "bun test", "..."]
}
```

Writes under `dags/<team>/<name>/` (relative to the cwd, or `--dir <root>`):
`dag.ts`, `fugue.yaml` (team taken from the path), `README.md`, and — with
`--llm` — a `prompts/<name>.txt` plus a synced prompts/registry.json.

| Flag | Effect |
|---|---|
| `--shape <shape>` | **Required.** One of `linear`, `fan-out`, `diamond`, `router`, `sources`. |
| `--llm` | Add an LLM node (bucketed confidence) + prompts/ + synced `registry.json`. The DAG becomes a factory (`create<Name>Dag({ model })`) so a test can pin the model seam. |
| `--review` | Add a human-review gate (ADR-0060) — a `createHumanReviewNode` that pauses the run for an approve/reject decision. **`--shape linear` only**; for other shapes, gate a node by hand with `withHumanReview`. |
| `--owner <owner>` | Set `fugue.yaml`'s `owner`. |
| `--dir <root>` | Root that contains dags/. Defaults to the current directory. |
| `--force` | Overwrite a non-empty target directory. |

`--shape sources` (and source nodes / `$input` edges generally) is the **0.2.0
shape**; scaffolding it requires `@fuguejs/framework` ≥ 0.2.0. The other shapes
emit only pre-0.2.0 APIs.

On bad input the command returns `{ ok: false, problems: [...] }` listing
*every* problem at once (missing `--shape`, a non-kebab name, an unknown flag),
so you fix them in one pass.

### `fugue lint <path>`

Imports a `dag.ts`, runs `defineDag()`'s validator, and prints a structured
diagnostic. Exits `0` on success, `1` on failure, `2` on bad CLI usage.

```bash
$ bunx fugue lint dags/cx/customer-summary/dag.ts
{
  "ok": true,
  "path": "/abs/path/to/dag.ts",
  "advisories": [],
  "edgeSchemas": { "compatible": 3, "unknown": 1 }
}
```

Failure example (edge endpoint typo):

```bash
$ bunx fugue lint dags/cx/broken/dag.ts
{
  "ok": false,
  "path": "/abs/path/to/dag.ts",
  "errors": [
    {
      "kind": "dag-definition-error",
      "dagId": "broken",
      "message": "[defineDag] DAG 'broken' is unsound: edge endpoint 'c' is not a node...",
      "detail": { "kind": "edge-endpoint-missing", "...": "..." }
    }
  ]
}
```

Possible `errors[].kind` values:

| Kind | Meaning |
|---|---|
| `import-failed` | The module failed to import (syntax error, missing dep, etc.). |
| `no-default-export` | The module compiled but has no default export. |
| `missing-dag-field` | Default export exists but doesn't have a `.dag` field. |
| `dag-definition-error` | `defineDag()` rejected the DAG. The typed `FrameworkError` is on `errors[].detail`. |
| `describe-failed` | `defineDag` accepted the DAG but the describe step failed to assemble — usually a framework invariant bug. The `FrameworkError` is on `errors[].detail`. |
| `fan-in-key-mismatch` | A fan-in node (≥2 incoming edges) has a `z.object` input schema whose keys don't equal the set of incoming node ids. Carries `nodeId`, `missingKeys`, `extraKeys`. This compiles but fails at runtime — the single most likely wiring mistake. |
| `edge-schema-mismatch` | A producer can return a value its consumer's `inputSchema` refuses: a wrong type, a missing key, a possible `null`/`undefined`, a value outside an enum. Carries `nodeId` (the consumer, or the map node), `sources`, `sourcesInside` (the maps whose child DAG holds those sources, else empty), `path` and `rejects` (`"some"` or `"every"`). When every value is refused, `defineDag` throws first, so you see `dag-definition-error`; the exceptions are `DAG_INPUT` edges and boundaries inside a map. |
| `analyzer-failed` | `defineDag` accepted the DAG but a structural lint check (`analyzeDag`) threw while inspecting it — a framework/analyzer bug, not an authoring error. Surfaced (never swallowed) so a real `fan-in-key-mismatch` can't silently pass behind a crashed analyzer. |

**Edge schemas.** On success `edgeSchemas` counts the edges found `compatible`
and those it could not decide (`unknown`). Usual causes: a refinement, bound,
format, transform or coercion that only a parse can judge; `z.custom`,
`z.instanceof` or an intersection; a `DAG_INPUT` edge when the registration has
no Zod 4 `inputSchema`; a map child without a single output. A fan-in counts once
per source, or once in all when its input schema is not one plain object; a map
also counts its item, child output and gather.

In a fan-in, the key of a node that may be skipped must accept `undefined`. That
is a node behind a router, over any kind of edge, unless it always runs when the
fan-in does. The router itself always arrives.

**Advisories.** Lint may also attach a non-fatal `advisories` array (it never
flips `ok` to `false`). Two kinds today:
- `shape-helper-hint` — emitted when a manual `defineDag` is edge-for-edge
  isomorphic to a shape helper (`defineLinearDag`/`defineFanOut`/`defineDiamond`),
  naming the helper to adopt. A DAG already built with a helper never triggers it.
- `redundant-passthrough` — emitted for the legacy request-carrier idiom: a
  transform whose sole input is `DAG_INPUT` and whose input/output schemas are
  identical. Delete it and wire its consumer directly with a `DAG_INPUT` edge.

### `fugue check [dir]`

The directory counterpart of `fugue lint`: it finds every `dag.ts` under `dir`
(default: the current directory), skipping `node_modules`, `.git`, `.hg` and
`.svn`, lints each one, and prints a single JSON report. It never stops at the
first failure. Exits `0` when every DAG passed, `1` when any failed or the
directory could not be checked, and `2` on bad CLI usage.

```bash
$ bunx fugue check dags
{
  "ok": false,
  "root": "/abs/path/to/dags",
  "checked": 2,
  "failed": 1,
  "dags": [
    { "path": "/abs/path/to/dags/broken/dag.ts", "relativePath": "broken/dag.ts", "result": { "ok": false, "errors": [ /* as in fugue lint */ ] } },
    { "path": "/abs/path/to/dags/good/dag.ts", "relativePath": "good/dag.ts", "result": { "ok": true, "advisories": [], "edgeSchemas": { "compatible": 2, "unknown": 0 } } }
  ]
}
```

When the directory is missing, is not a directory, or holds no `dag.ts`, `ok`
is `false`, `checked` and `failed` are `0`, `dags` is empty, and `problem` says
why. Use `fugue lint <file>` for one file.

### `fugue describe <path>`

Prints a structured summary of a valid DAG: input/output JSON Schemas, wave
plan, prompts referenced, capabilities required. Exits 0/1/2 like `lint`.

```bash
$ bunx fugue describe dags/cx/customer-summary/dag.ts
{
  "ok": true,
  "path": "/abs/path/to/dag.ts",
  "dag": {
    "id": "customer-summary",
    "route": "/dags/customer-summary/run",
    "description": "...",
    "version": "1.0.0",
    "inputSchema": { "type": "object", "properties": { ... } },
    "outputSchema": { "type": "object", "properties": { ... } },
    "outputNodeId": "synthesize",
    "nodes": [
      { "id": "fetch-data", "kind": "fetch", "sideEffects": "reads",
        "requires": ["cache"], "humanReview": false },
      { "id": "synthesize", "kind": "llm", "sideEffects": "external-call",
        "requires": ["llm","prompts","cache"], "humanReview": false }
    ],
    "edges": [{ "from": "fetch-data", "to": "synthesize", "kind": "unconditional" }],
    "waves": [["fetch-data"], ["synthesize"]],
    "prompts": ["synthesis"],
    "capabilities": ["cache","llm","prompts"]
  }
}
```

On lint failure, `describe` returns the same `errors[]` array as `lint`.

`sideEffects` is summarized here to its `kind` string only; the full profile
(idempotency key or `safeToRepeat`, freshness witnesses) is set in `dag.ts` — see "Side effects,
idempotency & freshness".

### `fugue diff`

Says what deploying `<after>` does to the runs parked under `<before>` and to
its cached LLM answers (ADR-0120). Each version is a `dag.ts`, or a snapshot
saved when that version was deployed:

```bash
bunx fugue snapshot dags/cx/letters/dag.ts > letters.deployed.json   # at each deploy
bunx fugue diff letters.deployed.json dags/cx/letters/dag.ts         # before the next one
```

```json
{
  "ok": true,
  "before": { "dagId": "letters", "unresolvedPrompts": [] },
  "after": { "dagId": "letters", "unresolvedPrompts": [] },
  "safe": false,
  "parkedRun": "refused",
  "changes": {
    "refused": [{ "nodeId": "draft", "field": "gate", "from": "true", "to": "false" }],
    "recorded": [{ "nodeId": "polish", "field": "llm.model", "from": "m1", "to": "m2" }]
  },
  "cache": { "missed": [{ "node": "polish", "fields": ["model"] }], "unknown": [] },
  "runs": null
}
```

| Field | Meaning |
|---|---|
| `parkedRun` | What happens to a run parked under `<before>`: `refused` or `continues`. It assumes a run that may still read everything; one that is [past a changed schema](#schemas-a-run-is-past) can continue, and `--runs` tells. A changed DAG id refuses too, and shows only in `dagId`. |
| `changes` | What refuses a resume, and what the run continues across and records. See [the table](#changing-a-dag-while-runs-are-parked). |
| `cache.missed` | LLM nodes that will not find their stored answers, so each call is paid again. On the host a changed DAG id misses them all, and is not listed here. |
| `cache.unknown` | LLM nodes for which this cannot be told, usually because a prompt is unresolved. |
| `unresolvedPrompts` | Nodes whose prompt is not in the prompts/ directory beside the `dag.ts`, so a prompt change there is not seen. A tool-loop node is never listed: without its file it is compared by its `system` text, also where the host has a shared prompt for it. |
| `safe` | No parked run is refused; with `--runs`, none is unreadable either. A cache miss does not count. |

Add `--check` in CI to exit `1` when `safe` is false. Without it, the exit code
is `1` only when the versions could not be compared.

**Checking the actual runs.** `--runs <dir>` holds every stored run to `<after>`,
each by the version it was written under, and `safe` is then about those runs.
The directory holds the run directories of the file runtime, or checkpoints
saved from the host's Redis as `<run>.json`:

```bash
set -euo pipefail                       # a lookup that fails must not leave a run out
mkdir runs
active=$(redis-cli -e SMEMBERS "fugue:${TENANT:?}:hitl:active")
for run in $active; do
  dag=$(redis-cli -e GET "fugue:$TENANT:hitl:run:$run" | jq -er .dagId)
  if [ "$dag" = letters ]; then
    redis-cli -e GET "fugue:$TENANT:hitl:ckpt:$run" > "runs/$run.json"
  fi
done
echo "$(ls runs | wc -l) runs of letters, of $(wc -w <<< "$active") active"
bunx fugue diff letters.deployed.json dags/cx/letters/dag.ts --runs runs --check
```

`runs.checked` has each unfinished run with its `verdict`, its `changes` and the
`phase` it stopped in. No checkpoint is written for a failure, so a failed run
shows the phase before it. `recognised: false` means the run has the topology of
neither version: it is from an older one, of another DAG, or unstamped. Give only
this DAG's runs. `against: "topology"` means the checkpoint has no comparable
manifest, and a changed schema or gate would go unseen. `against: "nothing"`
means it carries no stamp at all, so nothing was compared. `unreadable` and
`ignored` list what was not checked. An unreadable run is not safe, nor is a
directory with only ignored entries, which is most likely the wrong one. An empty
directory is safe: it says there are no parked runs.

The saved checkpoints hold everything the runs do, inputs and outputs included.
Delete them when you are done.

The diff sees what a resume sees, so a change the table calls **undetected** is
not reported here either. A model read from the environment is compared as set
where you run the command.

### `fugue capabilities`

Lists the framework's **built-in** capabilities (the legal names for a fetch
node's `requires`) plus how to obtain custom, adapter-provided ones. Takes no
path — it is static framework data. Exits `0`.

```bash
$ bunx fugue capabilities
{
  "ok": true,
  "builtin": [
    { "name": "llm",      "clientType": "LlmClient",            "description": "...", "reference": "createLlmNode / createLlmWithToolsNode" },
    { "name": "cache",    "clientType": "ContextCacheAdapter",  "description": "...", "reference": "computeCacheKey on createLlmNode" },
    { "name": "prompts",  "clientType": "PromptAccess",         "description": "...", "reference": "promptName on createLlmNode" },
    { "name": "judgeLlm", "clientType": "LlmClient",            "description": "...", "reference": "createEvalJudgeNode (DagDef.evalJudges)" },
    { "name": "http",     "clientType": "HttpCapability",       "description": "...", "reference": "createFetchNode with requires: ['http']" },
    { "name": "clock",    "clientType": "ClockCapability",      "description": "...", "reference": "createFetchNode with requires: ['clock']" }
  ],
  "custom": {
    "mechanism": "Adapter packages augment CapabilityRegistry and ship a CapabilityHandle the host wires at boot.",
    "howToDeclare": "Add the name to a node's `requires: [...] as const`; ctx.<name> is then typed non-null.",
    "discover": "Run `fugue describe <dag>` to see what a specific DAG requires.",
    "seeAlso": ["@fuguejs/document-source/docs/llm-document-source.md", "@fuguejs/framework/docs/adapter-authoring.md"]
  }
}
```

Use this to learn which capability names are valid before writing `requires` —
the `builtin` list is generated from the framework's registry, so it never drifts.

### Typical LLM authoring loop

1. Generate `dag.ts` from a template.
2. Run `bunx fugue lint dag.ts`. If `ok: false`, switch on `errors[0].kind`
   and `errors[0].detail.kind` to decide what to fix.
3. Once lint is green, run `bunx fugue describe dag.ts` to confirm the input
   schema, wave plan, and prompts match the intent.

---

## Discovering existing DAGs

When composing a *new* DAG against DAGs that are already deployed, you don't
need to read their source — the host exposes machine-readable endpoints.

### `GET /dags` — list

```bash
curl http://host:3000/dags \
  -H "Authorization: Bearer fug_team-token"
```

Returns `{ dags: [{ id, route, description, version, healthy }], count }`.
A team token sees only DAGs belonging to its team; admin tokens see all.
Without an auth identity the endpoint returns 401.

### `GET /dags/:id/manifest` — full schema

```bash
curl http://host:3000/dags/customer-summary/manifest \
  -H "Authorization: Bearer fug_team-token"
```

Returns the per-DAG fields `fugue describe` emits under its `dag` key,
hoisted to the top level, with host deployment metadata (`team`, `healthy`,
`sha`, `loadedAt`) appended:

```jsonc
{
  "id": "customer-summary",
  "route": "/dags/customer-summary/run",
  "team": "cx",
  "healthy": true,
  "sha": "a1b2c3d...",
  "loadedAt": 1716700000000,
  "inputSchema": { /* JSON Schema for the request body */ },
  "outputSchema": { /* JSON Schema for the response data */ },
  "nodes": [ ... ],
  "edges": [ ... ],
  "waves": [ ... ],
  "prompts": [ ... ],
  "capabilities": [ ... ]
}
```

Auth: same team-isolation rules as `POST /dags/:id/run`. Schemas can leak
PII field names and internal model identifiers, so a team token cannot
manifest another team's DAG.

### When to use which

| Goal | Use |
|---|---|
| Local file (pre-deploy) | `fugue describe path/to/dag.ts` |
| Deployed DAG (live host) | `GET /dags/:id/manifest` |
| Just enumerate what's live | `GET /dags` |
