/**
 * The content gate: the one place that decides what text leaves the process on
 * a span (ADR-0136). `initTracing` puts it in front of every exporter, so a
 * span writer that forgets the content filter leaks nothing.
 *
 * Content is: the span attributes in {@link CONTENT_ATTRIBUTES}, every string
 * in a span event that is not known metadata, and the status message. With no
 * filter it is withheld, else it goes through the filter. Any other span
 * attribute passes: it is set to be searched by, and its author chose it.
 */
import type { AttributeValue, Attributes, SpanStatus } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { ContentFilter } from "../types/content-filter.js";
import { AI_DAG_ID, AI_RUN_ID, CONTENT_ATTRIBUTES } from "./semantic-conventions.js";
import { viewSpan } from "./span-view.js";

/** String attributes of span events that name or classify and never quote a run's data. */
const EVENT_METADATA: ReadonlySet<string> = new Set([
  AI_DAG_ID,
  AI_RUN_ID,
  "ai.prompt_name",
  "criteria",
  "evalJudgeFailed",
  "exception.type",
  "role",
  "status",
]);

const REDACTED_SUFFIX = "_redacted";

const isEventContent = (key: string, value: AttributeValue): boolean =>
  !EVENT_METADATA.has(key) && !(key.endsWith(REDACTED_SUFFIX) && value === "true");

/** The filtered text, or `null` when it must stay here: no filter, or a filter that failed. */
const releasable = (filter: ContentFilter | null, text: string): string | null => {
  if (filter === null) return null;
  try {
    return filter(text);
  } catch {
    return null;
  }
};

/** Numbers and booleans carry no text. A list is withheld whole when one of its strings is. */
const releasableValue = (filter: ContentFilter | null, value: AttributeValue): AttributeValue | null => {
  if (typeof value === "string") return releasable(filter, value);
  if (!Array.isArray(value)) return value;
  const items = value.map((item: unknown) => (typeof item === "string" ? releasable(filter, item) : item));
  return value.some((item: unknown, i) => typeof item === "string" && items[i] === null) ? null : (items as AttributeValue);
};

const gateAttributes = (
  attributes: Attributes,
  isContent: (key: string, value: AttributeValue) => boolean,
  filter: ContentFilter | null,
): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => {
      if (value === undefined || !isContent(key, value)) return [key, value];
      const released = releasableValue(filter, value);
      return released === null ? [`${key}${REDACTED_SUFFIX}`, "true"] : [key, released];
    }),
  );

const gateStatus = (status: SpanStatus, filter: ContentFilter | null): SpanStatus => {
  if (status.message === undefined) return status;
  const message = releasable(filter, status.message);
  return message === null ? { code: status.code } : { code: status.code, message };
};

/** What an exporter may see of `span`. Withheld text leaves a `<key>_redacted` mark; the span itself is unchanged. */
export const gateSpanContent = (span: ReadableSpan, filter: ContentFilter | null): ReadableSpan =>
  viewSpan(span, {
    attributes: gateAttributes(span.attributes, (key) => CONTENT_ATTRIBUTES.has(key), filter),
    events: span.events.map((event) =>
      event.attributes === undefined
        ? event
        : { ...event, attributes: gateAttributes(event.attributes, isEventContent, filter) },
    ),
    status: gateStatus(span.status, filter),
  });

/** `exporter`, seeing only what {@link gateSpanContent} lets through. */
export const withContentGate = (exporter: SpanExporter, filter: ContentFilter | null): SpanExporter => ({
  export: (spans, done) => exporter.export(spans.map((span) => gateSpanContent(span, filter)), done),
  shutdown: () => exporter.shutdown(),
  forceFlush: async () => exporter.forceFlush?.(),
});
