/**
 * A function that scrubs/transforms content before it is written to a span.
 * Must be pure and side-effect free (called in hot path), and idempotent: text
 * can pass it twice, where the span is written and at the exporters' content gate.
 *
 * Lives in `types/` so the type layer is self-contained.
 * Runtime helpers (`piiScrubber`, `IDENTITY_FILTER`, etc.) live in
 * `tracing/content-filter.ts`.
 */
export type ContentFilter = (content: string) => string;
