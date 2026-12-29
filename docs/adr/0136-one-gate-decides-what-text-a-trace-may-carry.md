# ADR 0136: One gate decides what text a trace may carry

## Status
Accepted (2026-12-29). Amends [0115](0115-the-host-composes-its-observability-backends-from-configuration.md).

## Context

`TRACE_CONTENT` says what spans may carry of prompts, outputs and node data. `redacted`, the default, promises nothing of it. A host with a fake MLflow and a fake Application Insights showed otherwise. With `redacted`, both received the arguments and the result of a tool call, the messages of errors that nodes returned and threw, and a guardrail's warning. An error message often quotes the row or the answer that caused it.

The filter was applied by each piece of code that writes to a span. Prompts, thinking and node input and output did it. Tool calls, failed nodes and runs, judges, `ctx.tracer.withSpan` and traced capabilities did not. Nothing made the omission visible.

## Decision

- **One gate stands between the tail sampler and the exporters.** `initTracing` puts it there (`packages/framework/src/tracing/content-gate.ts`), so every backend gets the same gated spans, whoever wrote them.
- **The gate treats these as content:**
  - the span attributes listed in `CONTENT_ATTRIBUTES`: a tool call's arguments and result, and the values of freshness witnesses;
  - every string in a span event, unless its name is on a short list of metadata (`status`, `exception.type`, a run id);
  - a span's status message.
- **`null` withholds content, a filter lets its result through, and a filter that throws withholds.** Withheld text leaves `<name>_redacted: "true"`, as the prompt events already did.
- **`TracingConfig.contentFilter` is required.** An application that embeds the framework decides once, in code. An untyped caller that leaves it out exports no content.
- **A failure keeps its name.** Failed node and run spans carry `ai.error.kind`, judge spans their outcome and score. The Azure Monitor exporter drops the standard `error.type`, so the framework has its own name. The message is in the host's log, which `TRACE_CONTENT` does not govern.
- **A content filter must be idempotent,** because prompts and node data pass it where they are written and again at the gate. `piiScrubber` was not, and now repeats until nothing changes.

Not chosen:

- **Filtering at each place that was missed.** The next span writer would have the same gap.
- **Removing the filters where spans are written.** They hold for an application that builds its own OpenTelemetry pipeline without `initTracing`.
- **Treating every span attribute as content unless listed.** Attributes are what traces are searched by, and an application sets its own on purpose.

## Consequences

- An attribute that application code sets on a span is exported as it is, also with `redacted`. So are span names. A new framework attribute that quotes data must be added to `CONTENT_ATTRIBUTES`.
- An attribute written to the MLflow exporter's side-channel registry does not pass the gate. The framework writes none.
- `redacted` traces no longer show why a node failed beyond its kind. The run id on the span leads to the log line.
- Traces that were already sent are not changed.
