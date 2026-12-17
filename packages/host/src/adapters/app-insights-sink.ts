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
 *   - entra-id: the same isolated client plus a `DefaultAzureCredential`
 *     attached via `config.aadTokenCredential`; the connection string still
 *     names the ingestion endpoint.
 *
 * Track-call fault isolation lives in the framework observers, which wrap every
 * emission; this adapter is a thin pass-through. `flush()` may reject; the
 * observability shell guards and logs it at shutdown.
 */
import { TelemetryClient } from "applicationinsights";
import { DefaultAzureCredential } from "@azure/identity";
import type { TokenCredential } from "@azure/identity";
import { otelResourceOf, type FoundryTelemetrySink, type FiniteNumber, type TracingResource } from "@fuguejs/framework";
import type { TraceTarget } from "../domain/observability-plan.js";

/** The planned Foundry target. */
type FoundryTarget = Extract<TraceTarget, { kind: "foundry" }>;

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
 * `TelemetryClient` accepts plain numbers; the cast in `defaultSeams.newClient`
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
 * The mutable AAD-auth surface of the shim `TelemetryClient`. `applicationinsights@3.x`
 * exposes `client.config.aadTokenCredential`; the lazy `initialize()` reads it
 * via parseConfig() into the isolated client's Azure Monitor exporter
 * credential. Narrowed here so {@link applyCredential} can set it without the
 * whole `Config` surface, and so the cast lives in exactly one place.
 */
interface AadConfigurableClient {
  config: { aadTokenCredential?: TokenCredential };
}

/**
 * The resource surface of the shim `TelemetryClient`: its parseConfig() merges
 * `config.azureMonitorOpenTelemetryOptions` into the isolated client's options,
 * and its provider uses `options.resource` (else the SDK default,
 * `unknown_service:<runtime>`). Narrowed so {@link applyResource} sets only it.
 */
interface ResourceConfigurableClient {
  config: { azureMonitorOpenTelemetryOptions?: Record<string, unknown> };
}

/**
 * Injectable seams for {@link createAppInsightsClient}. The defaults bind the
 * real `applicationinsights` surface; tests supply fakes so BOTH auth branches
 * are exercisable WITHOUT a live Azure pipeline or global Application Insights
 * init:
 *   - `credentialFactory` — defaults to `DefaultAzureCredential`.
 *   - `newClient` — constructs the (structurally typed) ISOLATED `TelemetryClient`.
 *     The `useGlobalProviders: false` isolation flag is ALWAYS passed (both auth
 *     modes), so a regression dropping it is observable in tests.
 *   - `applyCredential` — attaches the entra-id credential to the isolated
 *     client (`config.aadTokenCredential`). Tests fake it to assert the entra-id
 *     branch wires the credential without touching `applicationinsights`.
 *   - `applyResource` — names the service on the isolated client's events and
 *     metrics (`config.azureMonitorOpenTelemetryOptions.resource`), the same
 *     resource the spans carry, so Foundry shows one service, not two.
 */
export interface AppInsightsClientSeams {
  readonly credentialFactory: () => TokenCredential;
  readonly newClient: (connectionString: string, options: { useGlobalProviders: boolean }) => AppInsightsClient;
  readonly applyCredential: (client: AppInsightsClient, credential: TokenCredential) => void;
  readonly applyResource: (client: AppInsightsClient, resource: OtelResource) => void;
}

const defaultSeams: AppInsightsClientSeams = {
  credentialFactory: () => new DefaultAzureCredential(),
  newClient: (connectionString, options) =>
    new TelemetryClient(connectionString, options) as unknown as AppInsightsClient,
  applyCredential: (client, credential) => {
    // The single sanctioned cast to the real shim shape: an ISOLATED client
    // (useGlobalProviders:false) still authenticates via AAD by setting
    // config.aadTokenCredential, which the shim's lazy initialize()/parseConfig()
    // forwards to the Azure Monitor exporter — no global useAzureMonitor distro.
    (client as unknown as AadConfigurableClient).config.aadTokenCredential = credential;
  },
  applyResource: (client, resource) => {
    // Set before the shim's lazy initialize() reads its options.
    const config = (client as unknown as ResourceConfigurableClient).config;
    config.azureMonitorOpenTelemetryOptions = { ...config.azureMonitorOpenTelemetryOptions, resource };
  },
};

/**
 * Construct the production Application Insights `TelemetryClient` for the
 * planned target's auth. This is the IMPERATIVE boundary (touches `applicationinsights`).
 * BOTH auth modes build an ISOLATED client (`useGlobalProviders: false`) so the
 * sink never registers a process-global OpenTelemetry provider — entra-id differs
 * ONLY by attaching the credential. Tests inject {@link AppInsightsClientSeams}
 * fakes to exercise both branches with no live Azure, and {@link foundrySinkOver}
 * bypasses it entirely with a fake client.
 *
 * @param target   the planned Foundry target: connection string and auth mode.
 * @param resource who this process is: the same resource its spans carry.
 * @param seams    injectable for tests; defaults bind the real surface.
 */
export const createAppInsightsClient = (
  target: FoundryTarget,
  resource: TracingResource,
  seams: Partial<AppInsightsClientSeams> = {},
): AppInsightsClient => {
  const { credentialFactory, newClient, applyCredential, applyResource } = { ...defaultSeams, ...seams };

  // Isolated client for BOTH modes: manual track calls only, no global pipeline.
  const client = newClient(target.connectionString, { useGlobalProviders: false });
  applyResource(client, otelResourceOf(resource));

  if (target.auth === "entra-id") {
    // Entra ID: attach the credential to the isolated client (the connection
    // string still carries the ingestion endpoint). No global distro needed.
    applyCredential(client, credentialFactory());
  }
  return client;
};

/** Build the production sink for the planned Foundry target. */
export const createAppInsightsSink = (
  target: FoundryTarget,
  resource: TracingResource,
  seams?: Partial<AppInsightsClientSeams>,
): FoundryTelemetrySink => foundrySinkOver(createAppInsightsClient(target, resource, seams));
