/**
 * Azure AI Foundry exporter: wraps the official `AzureMonitorTraceExporter`
 * (Foundry's Tracing tab reads Application Insights). A pure pass-through —
 * Foundry consumes `gen_ai.*` and `ai.*` attributes natively.
 *
 * Content-capture / PII gating (FR-012) is applied upstream in `span-enrich.ts`;
 * this exporter must not re-filter.
 *
 * Auth: an Application Insights connection string (FR-022), or opt-in Entra ID
 * via a `TokenCredential` (FR-023), forwarded alongside the connection string,
 * which still carries the ingestion endpoint.
 */
import { createRequire } from "node:module";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { TokenCredential } from "@azure/identity";
import type { NonEmptyString } from "../types/non-empty-string.js";
import { fwLogger } from "../logger.js";

// ESM-safe synchronous `require`, anchored on `__filename` (resolves in both the
// CJS typecheck and the Bun ESM runtime; `import.meta.url` fails the typecheck).
// Used only to load the Azure SDK lazily, so the MLflow-only path never loads it.
const requireModule = createRequire(__filename);

/** The exact options `@azure/monitor-opentelemetry-exporter` receives, and the `createInner` seam observes. */
export interface AzureMonitorInnerOpts {
  readonly connectionString?: string;
  readonly credential?: TokenCredential;
}

/**
 * At least one of connection string (FR-022) and credential (FR-023); both is
 * valid. Neither, and a blank connection string, are unrepresentable.
 */
export type AzureMonitorAuth =
  | { readonly connectionString: NonEmptyString; readonly credential?: TokenCredential }
  | { readonly credential: TokenCredential; readonly connectionString?: NonEmptyString };

/** Test seam: receives the real assembled {@link AzureMonitorInnerOpts}. */
export type AzureMonitorInnerFactory = (opts: AzureMonitorInnerOpts) => SpanExporter;

/**
 * `{ auth }` for production. A `createInner` beside it receives the options
 * assembled by the real `resolveOpts(auth)` path instead of the live Azure
 * exporter, so auth-shape tests see exactly what Azure would. `{ createInner }`
 * alone is a pure test seam with empty opts.
 */
export type AzureMonitorExporterConfig =
  | { readonly auth: AzureMonitorAuth; readonly createInner?: AzureMonitorInnerFactory }
  | { readonly createInner: AzureMonitorInnerFactory };

/**
 * Thrown at construction when auth has neither field. Unreachable from typed call
 * sites; it guards the dynamic env-derived config boundary, failing fast rather
 * than silently dropping every span.
 */
export class AzureMonitorExporterConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AzureMonitorExporterConfigError";
  }
}

export class AzureMonitorExporter implements SpanExporter {
  private readonly inner: SpanExporter;

  constructor(config: AzureMonitorExporterConfig) {
    this.inner = AzureMonitorExporter.buildInner(config);
  }

  private static buildInner(config: AzureMonitorExporterConfig): SpanExporter {
    const opts: AzureMonitorInnerOpts =
      "auth" in config ? AzureMonitorExporter.resolveOpts(config.auth) : {};
    if (config.createInner) return config.createInner(opts);

    // Lazy: the Azure SDK (a hard dependency, FR-029) loads only on this path.
    const { AzureMonitorTraceExporter } = requireModule("@azure/monitor-opentelemetry-exporter") as {
      AzureMonitorTraceExporter: new (opts: AzureMonitorInnerOpts) => SpanExporter;
    };
    return new AzureMonitorTraceExporter(opts);
  }

  /** Forwards whichever auth inputs are present and no stray keys. */
  private static resolveOpts(auth: AzureMonitorAuth): AzureMonitorInnerOpts {
    const connectionString = auth.connectionString;
    const credential = auth.credential;
    if (!connectionString && !credential) {
      throw new AzureMonitorExporterConfigError(
        "AzureMonitorExporter requires a connectionString (FR-022) or a credential " +
          "(FR-023). The auth object had neither.",
      );
    }
    return {
      ...(connectionString ? { connectionString } : {}),
      ...(credential ? { credential } : {}),
    };
  }

  /** Log-but-propagate: the original result is forwarded so the SDK's retry sees the true outcome. */
  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export([...spans], (result) => {
      if (result.code !== ExportResultCode.SUCCESS) {
        fwLogger().warn(
          `[AzureMonitorExporter] Inner exporter failed for ${spans.length} span(s): ${
            result.error?.message ?? "unknown error"
          }`,
        );
      }
      resultCallback(result);
    });
  }

  /**
   * Log-then-continue: a rejection on the SDK's shutdown chain aborts the
   * remaining exporters and makes a clean stop look like a crash.
   */
  async shutdown(): Promise<void> {
    if (!this.inner.shutdown) return;
    try {
      await this.inner.shutdown();
    } catch (e) {
      fwLogger().warn(
        `[AzureMonitorExporter] Inner exporter shutdown() failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  async forceFlush(): Promise<void> {
    const flush = (this.inner as { forceFlush?: () => Promise<void> }).forceFlush;
    if (flush) await flush.call(this.inner);
  }
}

/** Factory function for creating an Azure AI Foundry (Application Insights) exporter. */
export const createAzureMonitorExporter = (
  config: AzureMonitorExporterConfig,
): SpanExporter => new AzureMonitorExporter(config);
