// ai-foundry-observer.ts — imperative shell over the pure foundry mapping. It
// never throws: a misbehaving sink or mapping bug must not break a run.
//
// Vendor-neutral (depends only on the `FoundryTelemetrySink` port) and does no
// policy gating: the app wraps it in a `BufferedObserver` sharing the tracing
// policy, so discarded traces produce no orphaned domain events (FR-021, SC-010).

import type { Observer } from "../types/observer.js";
import type { ObserverEvent } from "../types/events.js";
import { fwLogger } from "../logger.js";
import { mapEventToFoundry, type FoundryEmission, type FiniteNumber } from "./foundry-event-mapping.js";

/**
 * Port for a Foundry / Application Insights telemetry client, supplied by the
 * app. Numeric channels are {@link FiniteNumber} so the "rejects NaN/Infinity"
 * invariant reaches the ingestion call.
 */
export interface FoundryTelemetrySink {
  trackEvent(e: {
    name: string;
    properties?: Record<string, string>;
    measurements?: Record<string, FiniteNumber>;
  }): void;
  trackMetric(m: {
    name: string;
    value: FiniteNumber;
    properties?: Record<string, string>;
  }): void;
  flush(): Promise<void>;
}

/**
 * Forward one emission to the sink: the single place an emission becomes a sink
 * call. Does not catch, so each caller logs the swallow with its own context.
 */
export const forwardEmission = (sink: FoundryTelemetrySink, emission: FoundryEmission): void => {
  if (emission.kind === "event") {
    sink.trackEvent({
      name: emission.name,
      properties: emission.properties,
      ...(emission.measurements ? { measurements: emission.measurements } : {}),
    });
  } else {
    sink.trackMetric({
      name: emission.name,
      value: emission.value,
      ...(emission.properties ? { properties: emission.properties } : {}),
    });
  }
};

/** Records DAG events to a Foundry telemetry sink (FR-018/FR-019/FR-020). */
export class AiFoundryObserver implements Observer {
  constructor(private readonly sink: FoundryTelemetrySink) {}

  observe(event: ObserverEvent): void {
    // Each emission is forwarded independently, so one throwing call does not drop the rest.
    let emissions: readonly FoundryEmission[];
    try {
      emissions = mapEventToFoundry(event);
    } catch (err) {
      fwLogger().warn(
        `[AiFoundryObserver] mapEventToFoundry threw for ${event.type} — skipping:`,
        err instanceof Error ? err.message : err,
      );
      return;
    }

    for (const emission of emissions) {
      try {
        forwardEmission(this.sink, emission);
      } catch (err) {
        fwLogger().warn(
          `[AiFoundryObserver] sink.${emission.kind === "event" ? "trackEvent" : "trackMetric"} threw for '${emission.name}' (event ${event.type}) — swallowed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }
}
