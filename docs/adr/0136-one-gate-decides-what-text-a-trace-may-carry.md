# ADR 0136: One gate decides what text a trace may carry

## Status
Accepted (2026-12-29). Amends [0115](0115-the-host-composes-its-observability-backends-from-configuration.md). Amended 2027-01-02 (#236): operator log fields that could quote upstream bodies, SQL, repository credentials or corrupted cache bytes are redacted at their source.

## Context

`TRACE_CONTENT` says what spans may carry of prompts, outputs and node data. `redacted`, the default, promises nothing of it. A host with a fake MLflow and a fake Application Insights showed otherwise. With `redacted`, both received the arguments and the result of a tool call, the messages of errors that nodes returned and threw, and a guardrail's warning. An error message often quotes the row or the answer that caused it.

The filter was applied by each piece of code that writes to a span. Prompts, thinking and node input and output did it. Tool calls, failed nodes and runs, judges, `ctx.tracer.withSpan` and traced capabilities did not. Nothing made the omission visible.

## Decision

- **One gate stands between the tail sampler and the exporters.** `initTracing` puts it there (`packages/framework/src/tracing/content-gate.ts`), so every backend gets the same gated spans, whoever wrote them.
- **The gate treats these as content:**
  - the span attributes listed in `CONTENT_ATTRIBUTES`: a tool call's arguments and result, and the values of freshness witnesses;
  - every string on a span event or link, except the few metadata strings of the framework's own events (`status`, `exception.type`, a run id);
  - a span's status message.
- **`null` withholds content, a filter lets its result through, and a filter that throws withholds.** Withheld text leaves `<name>_redacted: "true"`, as the prompt events already did. An exception's message and stack keep their names and read `[redacted]`, because the Azure Monitor exporter reports a missing stack as the text "undefined".
- **An exporter gets a new object, not a view of the span.** One that prints its spans cannot print the withheld text.
- **`TracingConfig.contentFilter` is required.** An application that embeds the framework decides once, in code. An untyped caller that leaves it out exports no content.
- **A failure keeps its name.** Failed node and run spans carry `ai.error.kind`, judge spans their outcome and score. The Azure Monitor exporter drops the standard `error.type`, so the framework has its own name.
- **A content filter must be idempotent,** because prompts and node data pass it where they are written and again at the gate. `piiScrubber` was not, and now repeats until nothing changes. It also leaves the digits of a fraction such as 0.8571428571428571 alone, which it took for a card number and so broke the JSON of a judge's result.

Not chosen:

- **Filtering at each place that was missed.** The next span writer would have the same gap.
- **Removing the filters where spans are written.** They also mark what was withheld with its length. An application that builds its own pipeline without `initTracing` wraps its exporter in `withContentGate`.
- **Treating every span attribute as content unless listed.** Attributes are what traces are searched by, and an application sets its own on purpose.

## Consequences

- An attribute that application code sets on a span is exported as it is, also with `redacted`. So are span names. A new framework attribute that quotes data must be added to `CONTENT_ATTRIBUTES`.
- An attribute written to the MLflow exporter's side-channel registry does not pass the gate. The framework writes none.
- `redacted` traces no longer show why a node failed beyond its kind. The host logs the message of a run that ends in a server fault, under the run id. A guardrail's warnings, a judge's reason and an attempt that a retry made good are not logged, so with `redacted` their text is not kept. Logging it was not chosen: the log would then hold the data that the setting keeps out of the traces.
- Traces that were already sent are not changed.

## Amendment — the same discipline for the operator log (2027-01-02, #236)

The trace gate governs spans, not log records; the host's log sites that could
quote untrusted payloads now drop them at the source instead: the Graph
transport logs only method, path, status and a bounded code; Git errors strip
URL userinfo; PG and Oracle errors omit SQL text; corrupted cache entries log
`rawLength` and `invalid JSON` only. A server fault still logs its formatted
detail, as ADR-0112 requires, through the same redacted disclosure boundary.
