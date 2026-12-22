/**
 * Application Insights-backed {@link FoundryTelemetrySink}; the only host module
 * that loads `applicationinsights` (ADR-0047, ADR-0048).
 *
 * Both auth modes use an isolated `TelemetryClient` (`useGlobalProviders:
 * false`), so the sink never races the framework's tracing pipeline
 * (`initTracing`) for the one process-global OpenTelemetry provider. Under
 * entra-id the credential is attached via `config.aadTokenCredential`; the
 * connection string still names the ingestion endpoint.
 *
 * Track-call fault isolation lives in the framework observers; `flush()` may
 * reject and the observability shell guards it.
 */
import { createRequire } from "node:module";
import type { TokenCredential } from "@azure/identity";
import {
  otelResourceOf,
  type FoundryTelemetrySink,
  type FiniteNumber,
  type NonEmptyString,
  type TracingResource,
} from "@fuguejs/framework";

const requireModule = createRequire(__filename);

type OtelResource = ReturnType<typeof otelResourceOf>;

/**
 * The `TelemetryClient` surface this sink uses, so tests inject a fake (FR-028).
 * Numbers are {@link FiniteNumber} to carry `mapEventToFoundry`'s finiteness
 * proof through this last hop.
 */
export interface AppInsightsClient {
  trackEvent(t: { name: string; properties?: Record<string, string>; measurements?: Record<string, FiniteNumber> }): void;
  trackMetric(t: { name: string; value: FiniteNumber; properties?: Record<string, string> }): void;
  flush(): Promise<void> | void;
}

export const foundrySinkOver = (client: AppInsightsClient): FoundryTelemetrySink => ({
  trackEvent: (e) => {
    client.trackEvent({
      name: e.name,
      ...(e.properties ? { properties: e.properties } : {}),
      ...(e.measurements ? { measurements: e.measurements } : {}),
    });
  },
  trackMetric: (m) => {
    client.trackMetric({
      name: m.name,
      value: m.value,
      ...(m.properties ? { properties: m.properties } : {}),
    });
  },
  flush: async () => {
    await client.flush();
  },
});

export type AppInsightsConnection =
  | Readonly<{ auth: "connection-string"; connectionString: NonEmptyString }>
  | Readonly<{ auth: "entra-id"; connectionString: NonEmptyString; credential: TokenCredential }>;

export type AppInsightsClientOptions = Readonly<{
  useGlobalProviders: false;
  /** The resource its spans carry, so events and metrics share the role. */
  resource: OtelResource;
  credential: TokenCredential | undefined;
}>;

/**
 * The shim `TelemetryClient`'s writable config (`applicationinsights@3.x`). Its
 * lazy `initialize()` reads both fields; without `resource` the service is named
 * `unknown_service:<runtime>`.
 */
export interface ShimClientConfig {
  aadTokenCredential?: TokenCredential;
  azureMonitorOpenTelemetryOptions?: Record<string, unknown>;
}

/** Must run before the first track call, which triggers the lazy `initialize()`. */
export const configureShimClient = (config: ShimClientConfig, options: AppInsightsClientOptions): void => {
  config.azureMonitorOpenTelemetryOptions = { ...config.azureMonitorOpenTelemetryOptions, resource: options.resource };
  if (options.credential !== undefined) config.aadTokenCredential = options.credential;
};

/** Loads the SDK on the first Foundry target, not with the module: with `@azure/identity` it costs a host about 35 MB (ADR-0115). */
const newShimClient = (connectionString: string, options: AppInsightsClientOptions): AppInsightsClient => {
  const { TelemetryClient } = requireModule("applicationinsights") as typeof import("applicationinsights");
  const client = new TelemetryClient(connectionString, { useGlobalProviders: options.useGlobalProviders });
  // The one cast to the shim's shape: its `config` is public but untyped for these fields.
  configureShimClient((client as unknown as { config: ShimClientConfig }).config, options);
  return client as unknown as AppInsightsClient;
};

export interface AppInsightsClientSeams {
  readonly newClient: (connectionString: string, options: AppInsightsClientOptions) => AppInsightsClient;
}

export const createAppInsightsClient = (
  connection: AppInsightsConnection,
  resource: TracingResource,
  seams: Partial<AppInsightsClientSeams> = {},
): AppInsightsClient =>
  (seams.newClient ?? newShimClient)(connection.connectionString, {
    useGlobalProviders: false,
    resource: otelResourceOf(resource),
    credential: connection.auth === "entra-id" ? connection.credential : undefined,
  });

export const createAppInsightsSink = (
  connection: AppInsightsConnection,
  resource: TracingResource,
  seams?: Partial<AppInsightsClientSeams>,
): FoundryTelemetrySink => foundrySinkOver(createAppInsightsClient(connection, resource, seams));
