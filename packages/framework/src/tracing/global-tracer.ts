// Framework-level OTel Tracer seam: the kernel's spans resolve one reference the
// host can replace (alongside `initTracing`, or a recording tracer in tests).

import { trace, type Tracer } from "@opentelemetry/api";

const defaultTracer = (): Tracer => trace.getTracer("fugue-framework");

let _tracer: Tracer | null = null;

/** Install a host-provided OTel tracer for the framework's internal spans. */
export const setFrameworkTracer = (tracer: Tracer): void => {
  _tracer = tracer;
};

/** Test-only: reset to the OTel default. */
export const __resetFrameworkTracer = (): void => {
  _tracer = null;
};

/** The current framework tracer; the default resolves lazily so module load order does not matter. */
export const fwTracer = (): Tracer => _tracer ?? defaultTracer();
