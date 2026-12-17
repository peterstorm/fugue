/**
 * Application Insights-backed {@link FoundryTelemetrySink} adapter — the thin
 * imperative shell the framework's vendor-neutral observers
 * (`AiFoundryObserver`, `FoundryRunSummaryObserver`) write domain events and
 * metrics to. The only module in the host that imports `applicationinsights`
 * (ADR-0047, ADR-0048). It translates the port's three methods onto an
 * Application Insights `TelemetryClient`:
 *   - `trackEvent`  → `client.trackEvent`  (customEvents)
 *   - `trackMetric` → `client.trackMetric` (customMetrics, one data point)
 *   - `flush`       → `client.flush`       (graceful-shutdown drain)
 *
 * Both auth modes use an ISOLATED `TelemetryClient` (`useGlobalProviders:
 * false`): manual track calls only, with NO global Azure Monitor distro and NO
 * global OpenTelemetry provider, so the sink never races the framework's own
 * tracing pipeline (`initTracing`) for the one process-global provider.
 *   - connection-string: the connection string governs auth.
 *   - entra-id: the same isolated client plus the target's credential,
 *     attached via `config.aadTokenCredential`; the connection string still
 *     names the ingestion endpoint.
 *
 * Track-call fault isolation lives in the framework observers, which wrap every
 * emission; this adapter is a thin pass-through. `flush()` may reject; the
 * observability shell guards and logs it at shutdown.
 */
import { TelemetryClient } from "applicationinsights";
import type { TokenCredential } from "@azure/identity";
import {
  otelResourceOf,
  type FoundryTelemetrySink,
  type FiniteNumber,
  type NonEmptyString,
  type TracingResource,
} from "@fuguejs/framework";

/** An OpenTelemetry resource, as the framework builds it. */
type OtelResource = ReturnType<typeof otelResourceOf>;

/**
 * Minimal structural view of the Application Insights `TelemetryClient` surface
 * this sink uses. Declaring it lets tests inject a fake client WITHOUT touching
 * `applicationinsights` or any global pipeline (no live Azure, FR-028 test
 * isolation) while keeping the production path strongly typed.
 *
 * Numeric channels are {@link FiniteNumber} (not bare `number`) so the
 * NaN/Infinity-unrepresentable invariant proven by `mapEventToFoundry` is
 * preserved through this last hop into the real client (the real
 * `TelemetryClient` accepts plain numbers; the cast in `newShimClient`
 * narrows it to this stricter view, and we only ever feed it finite values).
 */
export interface AppInsightsClient {
  trackEvent(t: { name: string; properties?: Record<string, string>; measurements?: Record<string, FiniteNumber> }): void;
  trackMetric(t: { name: string; value: FiniteNumber; properties?: Record<string, string> }): void;
  flush(): Promise<void> | void;
}

/**
 * Wrap an Application Insights client in the framework's `FoundryTelemetrySink`
 * port. PURE over its argument — no construction, no I/O at call time — so it is
 * trivially testable with a fake client. Thin pass-through — track-call fault
 * isolation lives in the observer wrappers; `flush()` may reject and is guarded
 * by its caller.
 */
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

/**
 * Where the sink sends and how it authenticates: the connection string alone,
 * or, under entra-id, with the credential the observability shell builds once
 * per Foundry target. A credential cannot be present without entra-id, nor
 * missing under it.
 */
export type AppInsightsConnection =
  | Readonly<{ auth: "connection-string"; connectionString: NonEmptyString }>
  | Readonly<{ auth: "entra-id"; connectionString: NonEmptyString; credential: TokenCredential }>;

/** Everything the isolated client is configured with before its first use. */
export type AppInsightsClientOptions = Readonly<{
  /** Always false: no process-global provider, so the sink never races the tracing pipeline. */
  useGlobalProviders: false;
  /** Who this process is: the resource its spans carry, so events and metrics share the role. */
  resource: OtelResource;
  credential: TokenCredential | undefined;
}>;

/**
 * The writable configuration of the shim `TelemetryClient`
 * (`applicationinsights@3.x`). Its lazy `initialize()` reads both fields via
 * parseConfig(): `aadTokenCredential` becomes the Azure Monitor exporter's
 * credential, and `azureMonitorOpenTelemetryOptions.resource` names the service
 * (otherwise the SDK default, `unknown_service:<runtime>`).
 */
export interface ShimClientConfig {
  aadTokenCredential?: TokenCredential;
  azureMonitorOpenTelemetryOptions?: Record<string, unknown>;
}

/**
 * Configure a shim client from `options`. It must run before the client's first
 * track call, which triggers the lazy `initialize()` that reads the config.
 * Other Azure Monitor options already present are kept.
 */
export const configureShimClient = (config: ShimClientConfig, options: AppInsightsClientOptions): void => {
  config.azureMonitorOpenTelemetryOptions = { ...config.azureMonitorOpenTelemetryOptions, resource: options.resource };
  if (options.credential !== undefined) config.aadTokenCredential = options.credential;
};

/** The real isolated client: constructed, then configured before anything can use it. */
const newShimClient = (connectionString: string, options: AppInsightsClientOptions): AppInsightsClient => {
  const client = new TelemetryClient(connectionString, { useGlobalProviders: options.useGlobalProviders });
  // The one cast to the shim's shape: its `config` is public but untyped for these fields.
  configureShimClient((client as unknown as { config: ShimClientConfig }).config, options);
  return client as unknown as AppInsightsClient;
};

/** The one effectful constructor, replaceable so tests need no `applicationinsights` and no live Azure. */
export interface AppInsightsClientSeams {
  readonly newClient: (connectionString: string, options: AppInsightsClientOptions) => AppInsightsClient;
}

/**
 * The isolated Application Insights client for `connection`, naming the
 * service as `resource`. Both auth modes build the same isolated client
 * (`useGlobalProviders: false`); entra-id differs only by the credential.
 */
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

/** Build the production sink for a Foundry connection. */
export const createAppInsightsSink = (
  connection: AppInsightsConnection,
  resource: TracingResource,
  seams?: Partial<AppInsightsClientSeams>,
): FoundryTelemetrySink => foundrySinkOver(createAppInsightsClient(connection, resource, seams));
