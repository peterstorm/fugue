/**
 * The content gate: the one place that decides what text an exporter may see on
 * a span (ADR-0136). `initTracing` puts it in front of every exporter.
 *
 * Content is: the span attributes in {@link CONTENT_ATTRIBUTES}, the status
 * message, and every string on a span event or link that is not listed as
 * metadata. With no filter it is withheld, else it goes through the filter. So a
 * writer that puts text in one of these places need not filter it. Any other
 * span attribute passes, and so do names: they are set to be searched by.
 */
import type { AttributeValue, Attributes, SpanStatus } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { ContentFilter } from "../types/content-filter.js";
import { logFrameworkWithoutThrowing } from "../logger.js";
import {
  AI_DAG_ID,
  AI_RUN_ID,
  CONTENT_ATTRIBUTES,
  EVENT_GEN_AI_ASSISTANT_MESSAGE,
  EVENT_GEN_AI_SYSTEM_MESSAGE,
  EVENT_GEN_AI_USER_MESSAGE,
  EVENT_NODE_INPUT,
  EVENT_NODE_OUTPUT,
} from "./semantic-conventions.js";

/** The strings of the framework's own events that name or classify and never quote a run's data. */
const EVENT_METADATA: ReadonlyMap<string, readonly string[]> = new Map([
  [EVENT_NODE_INPUT, [AI_DAG_ID, AI_RUN_ID, "criteria"]],
  [EVENT_NODE_OUTPUT, ["status", "evalJudgeFailed"]],
  [EVENT_GEN_AI_SYSTEM_MESSAGE, ["role", "ai.prompt_name"]],
  [EVENT_GEN_AI_USER_MESSAGE, ["role"]],
  [EVENT_GEN_AI_ASSISTANT_MESSAGE, ["role"]],
  ["exception", ["exception.type"]],
]);

const REDACTED_SUFFIX = "_redacted";
const EXCEPTION_PREFIX = "exception.";

type IsContent = (key: string, value: AttributeValue) => boolean;

const isContentAttribute: IsContent = (key) => CONTENT_ATTRIBUTES.has(key);

const isContentBeside = (metadata: readonly string[]): IsContent => (key, value) =>
  !metadata.includes(key) && !(key.endsWith(REDACTED_SUFFIX) && value === "true");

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

/** An exception keeps its keys: the Azure Monitor exporter reports a missing stack as the text "undefined". */
const withheldEntry = (key: string): [string, string] =>
  key.startsWith(EXCEPTION_PREFIX) ? [key, "[redacted]"] : [`${key}${REDACTED_SUFFIX}`, "true"];

const gateAttributes = (attributes: Attributes, isContent: IsContent, filter: ContentFilter | null): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => {
      if (value === undefined || !isContent(key, value)) return [key, value];
      const released = releasableValue(filter, value);
      return released === null ? withheldEntry(key) : [key, released];
    }),
  );

const gateStatus = (status: SpanStatus, filter: ContentFilter | null): SpanStatus => {
  if (status.message === undefined) return status;
  const message = releasable(filter, status.message);
  return message === null ? { code: status.code } : { code: status.code, message };
};

/** `part` with its attributes gated; an event or link without attributes stays without. */
const gatePart = <T extends { readonly attributes?: Attributes }>(
  part: T,
  metadata: readonly string[],
  filter: ContentFilter | null,
): T =>
  part.attributes === undefined
    ? part
    : { ...part, attributes: gateAttributes(part.attributes, isContentBeside(metadata), filter) };

/**
 * What an exporter may see of `span`. A new object that names every field, not a
 * view: an exporter that prints its spans cannot reach the withheld text, and a
 * field OpenTelemetry adds later stays here until it is listed.
 */
export const gateSpanContent = (span: ReadableSpan, filter: ContentFilter | null): ReadableSpan => ({
  name: span.name,
  kind: span.kind,
  spanContext: () => span.spanContext(),
  ...(span.parentSpanContext === undefined ? {} : { parentSpanContext: span.parentSpanContext }),
  startTime: span.startTime,
  endTime: span.endTime,
  duration: span.duration,
  ended: span.ended,
  status: gateStatus(span.status, filter),
  attributes: gateAttributes(span.attributes, isContentAttribute, filter),
  events: span.events.map((event) => gatePart(event, EVENT_METADATA.get(event.name) ?? [], filter)),
  links: span.links.map((link) => gatePart(link, [], filter)),
  resource: span.resource,
  instrumentationScope: span.instrumentationScope,
  droppedAttributesCount: span.droppedAttributesCount,
  droppedEventsCount: span.droppedEventsCount,
  droppedLinksCount: span.droppedLinksCount,
});

/** `filter`, warning the first time it throws: what the gate then withholds looks like chosen redaction. */
const reportingFirstFailure = (filter: ContentFilter): ContentFilter => {
  let reported = false;
  return (text) => {
    try {
      return filter(text);
    } catch (error) {
      if (!reported) {
        reported = true;
        // Not the error's message, which may quote the text.
        logFrameworkWithoutThrowing("warn", "[contentGate] the content filter threw; text it fails on is withheld from traces");
      }
      throw error;
    }
  };
};

/**
 * `exporter`, seeing only what {@link gateSpanContent} lets through.
 * `initTracing` applies it; a pipeline built without `initTracing` must do so itself.
 */
export const withContentGate = (exporter: SpanExporter, filter: ContentFilter | null): SpanExporter => {
  const reporting = filter === null ? null : reportingFirstFailure(filter);
  return {
    export: (spans, done) => exporter.export(spans.map((span) => gateSpanContent(span, reporting)), done),
    shutdown: () => exporter.shutdown(),
    forceFlush: async () => exporter.forceFlush?.(),
  };
};
