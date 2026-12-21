import type { ObserverEvent } from "../types/events.js";

export type { Observer } from "../types/observer.js";
export { NoopObserver } from "../types/observer.js";
import type { Observer } from "../types/observer.js";

// Dual channels, intentionally separate: the Observer carries domain events
// (lifecycle, routing, freshness, human interventions); OTel spans in `tracing/`
// carry infrastructure telemetry. Cost lives only on spans, so
// `RunSummary.totalCostUsd` is set only by the TailSamplingProcessor.

export class RecordingObserver implements Observer {
  readonly events: ObserverEvent[] = [];

  observe(event: ObserverEvent): void {
    this.events.push(event);
  }
}

/** Handlers keyed by event type, each receiving the narrowed event. */
type EventHandlers = {
  readonly [K in ObserverEvent["type"]]?: (
    event: Extract<ObserverEvent, { type: K }>,
  ) => void;
};

/**
 * An Observer from per-event-type handlers; unspecified event types are ignored.
 *
 * ```ts
 * const obs = createObserver({
 *   "run-end": (e) => log(`Run ${e.runId} finished: ${e.status}`),
 *   "node-error": (e) => metrics.increment('node.errors'),
 * });
 * ```
 */
export function createObserver(handlers: EventHandlers): Observer {
  return {
    observe(event: ObserverEvent): void {
      const handler = handlers[event.type] as
        | ((e: ObserverEvent) => void)
        | undefined;
      if (handler) handler(event);
    },
  };
}

type ExhaustiveEventHandlers = {
  readonly [K in ObserverEvent["type"]]: (
    event: Extract<ObserverEvent, { type: K }>,
  ) => void;
};

/**
 * An Observer requiring a handler for every event type: omitting one, or adding
 * an event variant, is a compile error.
 *
 * ```ts
 * const obs = createExhaustiveObserver({
 *   "run-start": (e) => { ... },
 *   "node-start": (e) => { ... },
 *   // ... handler required for every ObserverEvent type (compiler-enforced)
 * });
 * ```
 */
export function createExhaustiveObserver(handlers: ExhaustiveEventHandlers): Observer {
  return {
    observe(event: ObserverEvent): void {
      const handler = handlers[event.type] as (e: ObserverEvent) => void;
      handler(event);
    },
  };
}
