/**
 * Side-channel registry for object-valued span attributes, keyed by spanId.
 *
 * The OTel JS SDK drops non-primitive attribute values by design (attributes
 * are a flat primitive bag), while MLflow expects structured objects (e.g.
 * `mlflow.llm.cost`) round-tripped as protobuf `kvlist_value`. The MLflow
 * exporter pops entries here and injects them onto `ReadableSpan.attributes`
 * before serialization. Keep the indirection unless the spec itself changes.
 *
 * Instance-scoped per exporter, so parallel exporters cannot cross-corrupt state.
 */

export interface SpanAttributes {
  readonly [key: string]: unknown;
}

export interface SpanAttributeRegistry {
  /** Register object attributes for a span. Merges with existing if any. */
  set(spanId: string, attrs: SpanAttributes): void;
  get(spanId: string): SpanAttributes | undefined;
  /** Remove and return attributes for a span (used during export). */
  pop(spanId: string): SpanAttributes | undefined;
  /** Remove all attributes for spans in a trace (used on discard). */
  deleteAll(spanIds: Iterable<string>): void;
  /** Current entry count (for monitoring/testing). */
  readonly size: number;
  /** Clear all entries (for testing). */
  clear(): void;
}

export const createSpanAttributeRegistry = (): SpanAttributeRegistry => {
  const store = new Map<string, SpanAttributes>();

  return {
    set(spanId, attrs) {
      const existing = store.get(spanId);
      store.set(spanId, existing ? { ...existing, ...attrs } : attrs);
    },
    get(spanId) {
      return store.get(spanId);
    },
    pop(spanId) {
      const attrs = store.get(spanId);
      if (attrs) store.delete(spanId);
      return attrs;
    },
    deleteAll(spanIds) {
      for (const id of spanIds) store.delete(id);
    },
    get size() {
      return store.size;
    },
    clear() {
      store.clear();
    },
  };
};
